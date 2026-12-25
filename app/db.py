"""Postgres storage.

Privacy rule: courses.user_id is the owner of everything below it (tests, questions, attempts).
Every function here takes user_id and joins up to courses, so nobody can reach another person's rows
by guessing an id.
"""
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    google_sub text NOT NULL UNIQUE,  -- Google's permanent id; an email address can change
    email      text NOT NULL,
    name       text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS courses (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title         text NOT NULL,
    certification text NOT NULL,
    url           text NOT NULL,
    outline       text NOT NULL,
    UNIQUE (user_id, title, certification)
);
CREATE TABLE IF NOT EXISTS tests (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    course_id        bigint NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    status           text NOT NULL DEFAULT 'writing' CHECK (status IN ('writing', 'checking', 'ready')),
    note             text NOT NULL DEFAULT '',
    exam_format      text NOT NULL,
    question_count   int NOT NULL,
    duration_minutes int NOT NULL,
    guide_url        text NOT NULL DEFAULT '',
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tests_course ON tests (course_id);
CREATE TABLE IF NOT EXISTS questions (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    test_id     bigint NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
    position    int NOT NULL,
    domain      text NOT NULL,
    stem        text NOT NULL,
    options     jsonb NOT NULL,  -- list of strings
    correct     jsonb NOT NULL,  -- list of option indexes
    explanation text NOT NULL
);
CREATE INDEX IF NOT EXISTS questions_test ON questions (test_id);
CREATE TABLE IF NOT EXISTS attempts (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    test_id      bigint NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
    started_at   timestamptz NOT NULL DEFAULT now(),
    submitted_at timestamptz
);
CREATE INDEX IF NOT EXISTS attempts_test ON attempts (test_id);
CREATE TABLE IF NOT EXISTS attempt_answers (
    attempt_id  bigint NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
    question_id bigint NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    selected    jsonb NOT NULL,
    is_correct  boolean NOT NULL,
    PRIMARY KEY (attempt_id, question_id)
);
CREATE INDEX IF NOT EXISTS answers_question ON attempt_answers (question_id);

-- Columns added after the site went live. Existing rows keep working: courses get a 70% pass mark,
-- and difficulty stays empty because those tests were written before levels existed.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS pass_percent int NOT NULL DEFAULT 70 CHECK (pass_percent BETWEEN 1 AND 100);
ALTER TABLE tests ADD COLUMN IF NOT EXISTS difficulty text;
"""

MAX_TESTS_PER_USER = 50
MAX_ATTEMPTS_PER_TEST = 20


class LimitError(Exception):
    """A usage limit was reached. The message is shown to the user."""


class Database:
    def __init__(self, url: str):
        # min_size=0 and a short idle time let a free database go to sleep.
        # prepare_threshold=None is needed for hosted databases that share connections (pgbouncer).
        self.pool = ConnectionPool(
            url, min_size=0, max_size=5, max_idle=60, open=True, check=ConnectionPool.check_connection,
            kwargs={"row_factory": dict_row, "prepare_threshold": None},
        )
        with self.pool.connection() as con:
            con.execute("SELECT pg_advisory_xact_lock(4211)")  # two servers starting together take turns
            con.execute(SCHEMA)

    def close(self) -> None:
        self.pool.close()

    # ---- Users ----

    def sign_in(self, google_sub: str, email: str, name: str) -> int:
        with self.pool.connection() as con:
            return con.execute(
                """INSERT INTO users (google_sub, email, name) VALUES (%s, %s, %s)
                   ON CONFLICT (google_sub) DO UPDATE SET email = excluded.email, name = excluded.name
                   RETURNING id""",
                (google_sub, email, name),
            ).fetchone()["id"]

    def get_user(self, user_id: int) -> dict | None:
        with self.pool.connection() as con:
            return con.execute("SELECT id, email, name FROM users WHERE id = %s", (user_id,)).fetchone()

    def delete_user(self, user_id: int) -> None:
        with self.pool.connection() as con:
            con.execute("DELETE FROM users WHERE id = %s", (user_id,))  # everything they own cascades

    # ---- Tests ----

    def create_test(self, user_id: int, course: dict, exam_format: str, question_count: int, duration_minutes: int,
                    difficulty: str) -> int:
        with self.pool.connection() as con:
            # Locking the user row makes simultaneous requests count one after the other.
            con.execute("SELECT 1 FROM users WHERE id = %s FOR UPDATE", (user_id,))
            existing = con.execute(
                "SELECT count(*) AS n FROM tests t JOIN courses c ON c.id = t.course_id WHERE c.user_id = %s", (user_id,)
            ).fetchone()["n"]
            if existing >= MAX_TESTS_PER_USER:
                raise LimitError(f"You have {MAX_TESTS_PER_USER} tests, which is the limit. Delete one to make room.")
            course_id = con.execute(
                """INSERT INTO courses (user_id, title, certification, url, outline, pass_percent)
                   VALUES (%(user_id)s, %(title)s, %(certification)s, %(url)s, %(outline)s, %(pass_percent)s)
                   ON CONFLICT (user_id, title, certification)
                   DO UPDATE SET url = excluded.url, outline = excluded.outline, pass_percent = excluded.pass_percent
                   RETURNING id""",
                course | {"user_id": user_id},
            ).fetchone()["id"]
            return con.execute(
                """INSERT INTO tests (course_id, exam_format, question_count, duration_minutes, difficulty)
                   VALUES (%s, %s, %s, %s, %s) RETURNING id""",
                (course_id, exam_format, question_count, duration_minutes, difficulty),
            ).fetchone()["id"]

    def list_tests(self, user_id: int) -> list[dict]:
        with self.pool.connection() as con:
            return con.execute(
                """WITH scores AS (
                       SELECT a.test_id, a.id, count(*) FILTER (WHERE x.is_correct) AS correct
                       FROM attempts a JOIN attempt_answers x ON x.attempt_id = a.id
                       GROUP BY a.id
                   )
                   SELECT t.id, t.status, t.question_count, t.created_at, t.difficulty, c.title, c.certification, c.pass_percent,
                          (SELECT max(s.correct) FROM scores s WHERE s.test_id = t.id) AS best_correct,
                          EXISTS (SELECT 1 FROM attempts a WHERE a.test_id = t.id AND a.submitted_at IS NULL) AS in_progress
                   FROM tests t JOIN courses c ON c.id = t.course_id
                   WHERE c.user_id = %s ORDER BY t.id DESC""",
                (user_id,),
            ).fetchall()

    def get_test(self, user_id: int, test_id: int) -> dict | None:
        with self.pool.connection() as con:
            test = con.execute(
                """SELECT t.id, t.status, t.note, t.exam_format, t.question_count, t.duration_minutes, t.guide_url,
                          t.created_at, t.difficulty, c.title, c.certification, c.url, c.outline, c.pass_percent
                   FROM tests t JOIN courses c ON c.id = t.course_id
                   WHERE t.id = %s AND c.user_id = %s""",
                (test_id, user_id),
            ).fetchone()
            if test:
                test["attempts"] = con.execute(
                    """SELECT a.id, a.started_at, a.submitted_at, count(*) FILTER (WHERE x.is_correct) AS correct
                       FROM attempts a LEFT JOIN attempt_answers x ON x.attempt_id = a.id
                       WHERE a.test_id = %s GROUP BY a.id ORDER BY a.id DESC""",
                    (test_id,),
                ).fetchall()
            return test

    def set_pass_percent(self, user_id: int, test_id: int, pass_percent: int) -> bool:
        """The pass mark belongs to the course, so this changes it for every test of the same course."""
        with self.pool.connection() as con:
            return con.execute(
                """UPDATE courses c SET pass_percent = %s FROM tests t
                   WHERE t.course_id = c.id AND t.id = %s AND c.user_id = %s RETURNING c.id""",
                (pass_percent, test_id, user_id),
            ).fetchone() is not None

    def delete_test(self, user_id: int, test_id: int) -> bool:
        with self.pool.connection() as con:
            deleted = con.execute(
                """DELETE FROM tests t USING courses c
                   WHERE c.id = t.course_id AND t.id = %s AND c.user_id = %s RETURNING t.course_id""",
                (test_id, user_id),
            ).fetchone()
            if deleted:  # don't keep a course nobody can see any more
                con.execute(
                    "DELETE FROM courses c WHERE c.id = %s AND NOT EXISTS (SELECT 1 FROM tests t WHERE t.course_id = c.id)",
                    (deleted["course_id"],),
                )
            return deleted is not None

    # ---- Copy and paste steps ----

    def get_questions(self, user_id: int, test_id: int) -> list[dict]:
        with self.pool.connection() as con:
            return con.execute(
                """SELECT q.* FROM questions q
                   JOIN tests t ON t.id = q.test_id JOIN courses c ON c.id = t.course_id
                   WHERE t.id = %s AND c.user_id = %s ORDER BY q.position""",
                (test_id, user_id),
            ).fetchall()

    def save_drafts(self, user_id: int, test_id: int, questions: list[dict], outline: str, guide_url: str, note: str) -> None:
        """First reply accepted. Testing the old status stops a double click from saving twice."""
        with self.pool.connection() as con:
            moved = con.execute(
                """UPDATE tests t SET status = 'checking', question_count = %s, guide_url = %s, note = %s
                   FROM courses c
                   WHERE c.id = t.course_id AND t.id = %s AND c.user_id = %s AND t.status = 'writing'
                   RETURNING t.course_id""",
                (len(questions), guide_url, note, test_id, user_id),
            ).fetchone()
            if not moved:
                return
            # If the user gave only a link, keep the topics Claude found there.
            con.execute("UPDATE courses SET outline = %s WHERE id = %s AND outline = ''", (outline, moved["course_id"]))
            with con.cursor() as cur:
                cur.executemany(
                    """INSERT INTO questions (test_id, position, domain, stem, options, correct, explanation)
                       VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                    [(test_id, i, q["domain"], q["stem"], Jsonb(q["options"]), Jsonb(q["correct"]), q["explanation"])
                     for i, q in enumerate(questions, start=1)],
                )

    def finish_check(self, user_id: int, test_id: int, keep: set[int], note: str) -> None:
        """Second reply accepted: remove the questions that failed. `keep` holds positions."""
        with self.pool.connection() as con:
            moved = con.execute(
                """UPDATE tests t SET status = 'ready', question_count = %s, note = trim(t.note || ' ' || %s)
                   FROM courses c
                   WHERE c.id = t.course_id AND t.id = %s AND c.user_id = %s AND t.status = 'checking'
                   RETURNING t.id""",
                (len(keep), note, test_id, user_id),
            ).fetchone()
            if moved:
                con.execute("DELETE FROM questions WHERE test_id = %s AND NOT position = ANY(%s)", (test_id, list(keep)))

    # ---- Attempts ----

    def start_attempt(self, user_id: int, test_id: int) -> int | None:
        """Returns None if the test isn't theirs or isn't ready. Reuses an unfinished attempt."""
        with self.pool.connection() as con:
            ready = con.execute(
                """SELECT t.id FROM tests t JOIN courses c ON c.id = t.course_id
                   WHERE t.id = %s AND c.user_id = %s AND t.status = 'ready' FOR UPDATE OF t""",
                (test_id, user_id),
            ).fetchone()
            if not ready:
                return None
            attempts = con.execute("SELECT id, submitted_at FROM attempts WHERE test_id = %s", (test_id,)).fetchall()
            for a in attempts:
                if a["submitted_at"] is None:
                    return a["id"]
            if len(attempts) >= MAX_ATTEMPTS_PER_TEST:
                raise LimitError(f"You've taken this test {MAX_ATTEMPTS_PER_TEST} times, which is the limit. Create a new one.")
            return con.execute("INSERT INTO attempts (test_id) VALUES (%s) RETURNING id", (test_id,)).fetchone()["id"]

    def get_attempt(self, user_id: int, attempt_id: int) -> dict | None:
        """The attempt with its questions. Answers are included only once it is submitted."""
        with self.pool.connection() as con:
            attempt = con.execute(
                """SELECT a.id, a.test_id, a.started_at, a.submitted_at, t.duration_minutes, t.difficulty,
                          c.title, c.certification, c.pass_percent
                   FROM attempts a JOIN tests t ON t.id = a.test_id JOIN courses c ON c.id = t.course_id
                   WHERE a.id = %s AND c.user_id = %s""",
                (attempt_id, user_id),
            ).fetchone()
            if attempt is None:
                return None
            rows = con.execute(
                """SELECT q.*, x.selected, x.is_correct
                   FROM questions q LEFT JOIN attempt_answers x ON x.question_id = q.id AND x.attempt_id = %s
                   WHERE q.test_id = %s ORDER BY q.position""",
                (attempt_id, attempt["test_id"]),
            ).fetchall()
            submitted = attempt["submitted_at"] is not None
            shown = ["id", "domain", "stem", "options"] + (["correct", "explanation", "selected", "is_correct"] if submitted else [])
            attempt["questions"] = [{k: r[k] for k in shown} | {"choose": len(r["correct"])} for r in rows]
            if submitted:
                attempt["domains"] = con.execute(
                    """SELECT q.domain, count(*) AS total, count(*) FILTER (WHERE x.is_correct) AS correct
                       FROM attempt_answers x JOIN questions q ON q.id = x.question_id
                       WHERE x.attempt_id = %s GROUP BY q.domain
                       ORDER BY avg(x.is_correct::int), count(*) DESC, q.domain""",
                    (attempt_id,),
                ).fetchall()
            return attempt

    def submit_attempt(self, user_id: int, attempt_id: int, answers: dict[int, list[int]]) -> bool:
        """Grade and store. Returns False if there is no unfinished attempt of theirs with this id."""
        with self.pool.connection() as con:
            claimed = con.execute(
                """UPDATE attempts a SET submitted_at = now()
                   FROM tests t JOIN courses c ON c.id = t.course_id
                   WHERE t.id = a.test_id AND a.id = %s AND c.user_id = %s AND a.submitted_at IS NULL
                   RETURNING a.test_id""",
                (attempt_id, user_id),
            ).fetchone()
            if claimed is None:
                return False
            rows = con.execute(
                "SELECT id, options, correct FROM questions WHERE test_id = %s", (claimed["test_id"],)
            ).fetchall()
            graded = []
            for r in rows:
                selected = sorted({i for i in answers.get(r["id"], []) if 0 <= i < len(r["options"])})
                # All-or-nothing on "choose two" questions.
                graded.append((attempt_id, r["id"], Jsonb(selected), selected == sorted(r["correct"])))
            with con.cursor() as cur:
                cur.executemany("INSERT INTO attempt_answers VALUES (%s, %s, %s, %s)", graded)
            return True
