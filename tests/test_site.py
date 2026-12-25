"""Run from mock-test-site:  .venv\\Scripts\\python -m unittest discover tests

Uses a throwaway Postgres and a fake Google. Nothing here touches the internet."""
import json
import re
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import pixeltable_pgserver
import psycopg
from fastapi.testclient import TestClient
from joserfc import jwt
from joserfc.jwk import RSAKey

from app import db as db_module
from app import prompts
from app.main import Settings, create_app

COURSE = {"title": "GCP course", "certification": "Associate Cloud Engineer", "outline": "Storage\nIAM\nBigQuery basics",
          "question_count": 5, "duration_minutes": 30}


def setUpModule():
    global folder, postgres, url
    folder = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
    postgres = pixeltable_pgserver.get_server(Path(folder.name) / "pg", cleanup_mode="delete")
    url = postgres.get_uri()


def tearDownModule():
    postgres.cleanup()
    folder.cleanup()


def sql(query):
    with psycopg.connect(url) as con:
        return con.execute(query).fetchall()


class SiteTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = create_app(Settings(url, "test-secret", "http://localhost", local_sign_in=True))

    def person(self, name=None):
        client = TestClient(self.app, base_url="http://localhost", follow_redirects=False)
        if name:
            self.assertEqual(client.post(f"/auth/local/{self.id()}-{name}").status_code, 200)
        return client

    def create(self, client, **changes):
        response = client.post("/api/tests", json=COURSE | changes)
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()["id"]

    def write(self, client, test_id, **extra):
        questions = [{"domain": "A" if i < 3 else "B", "stem": f"stem {i}", "options": ["right", "x", "y", "z"], "correct": [0],
                      "explanation": "SECRET"} for i in range(5)]
        reply = "Sure!\n```json\n" + json.dumps({"guide_url": "https://example.com/g", "questions": questions} | extra) + "\n```"
        return client.post(f"/api/tests/{test_id}/reply", json={"reply": reply})

    def check(self, client, test_id, flawed=()):
        prompt = client.get(f"/api/tests/{test_id}/prompt").json()["prompt"]
        self.assertNotIn("SECRET", prompt)
        checks = []
        for block in re.split(r"\n(?=Question \d+ \(choose)", prompt)[1:]:
            number = int(block.split()[1])
            checks.append({"question_number": number, "selected": [int(re.search(r"\[(\d)\] right", block)[1])],
                           "fits_course": True, "problem": "vague" if number in flawed else ""})
        return client.post(f"/api/tests/{test_id}/reply", json={"reply": json.dumps({"checks": checks})})

    def ready_test(self, client):
        test_id = self.create(client)
        self.assertEqual(self.write(client, test_id).status_code, 200)
        self.assertEqual(self.check(client, test_id).status_code, 200)
        return test_id

    # ---- Privacy ----

    def test_every_api_address_needs_sign_in(self):
        anonymous, checked = self.person(), 0
        for route in self.app.routes:
            path = getattr(route, "path", "")
            if path.startswith("/api/") and path != "/api/site":
                for method in route.methods - {"HEAD"}:
                    response = anonymous.request(method, re.sub(r"\{.*?\}", "1", path), json={})
                    self.assertEqual(response.status_code, 401, f"{method} {path}")
                    checked += 1
        self.assertGreaterEqual(checked, 12)

    def test_nobody_can_reach_another_persons_data(self):
        owner, stranger = self.person("owner"), self.person("stranger")
        ready, writing, checking = self.ready_test(owner), self.create(owner, title="w"), self.create(owner, title="c")
        self.write(owner, checking)
        attempt = owner.post(f"/api/tests/{ready}/attempts").json()["id"]
        before = [owner.get(p).json() for p in ("/api/tests", f"/api/tests/{ready}", f"/api/attempts/{attempt}", f"/api/tests/{checking}/prompt")]

        self.assertEqual(stranger.get("/api/tests").json(), [])
        for test_id in (ready, writing, checking):
            for method, path, body in (("GET", "", None), ("DELETE", "", None), ("GET", "/prompt", None), ("POST", "/reply", {"reply": "{}"}),
                                       ("POST", "/skip-check", None), ("POST", "/attempts", None),
                                       ("PUT", "/pass-mark", {"pass_percent": 1})):
                self.assertEqual(stranger.request(method, f"/api/tests/{test_id}{path}", json=body).status_code, 404, (method, path))
        self.assertEqual(stranger.get(f"/api/attempts/{attempt}").status_code, 404)
        self.assertEqual(stranger.post(f"/api/attempts/{attempt}/submit", json={"answers": {}}).status_code, 404)
        stranger.delete("/api/me")

        after = [owner.get(p).json() for p in ("/api/tests", f"/api/tests/{ready}", f"/api/attempts/{attempt}", f"/api/tests/{checking}/prompt")]
        self.assertEqual(before, after)

    def test_database_functions_refuse_strangers_themselves(self):
        """A second lock behind the API's own check."""
        owner = self.person("owner")
        test_id = self.create(owner)
        self.write(owner, test_id)
        db = db_module.Database(url)
        self.addCleanup(db.close)
        stranger = db.sign_in(self.id(), "s@example.com", "s")
        db.finish_check(stranger, test_id, {1}, "")
        db.save_drafts(stranger, test_id, [], "", "", "")
        self.assertEqual(db.get_questions(stranger, test_id), [])
        self.assertFalse(db.delete_test(stranger, test_id))
        self.assertFalse(db.set_pass_percent(stranger, test_id, 1))
        self.assertEqual((owner.get(f"/api/tests/{test_id}").json()["status"]), "checking")

    def test_altered_cookie_is_refused(self):
        client = self.person("a")
        value = client.cookies["session"]
        client.cookies.clear()
        client.cookies.set("session", ("B" if value[0] != "B" else "C") + value[1:])
        self.assertEqual(client.get("/api/me").status_code, 401)

    def test_deleting_an_account_removes_everything(self):
        client, other = self.person("gone"), self.person("stays")
        self.ready_test(other)
        tables = ("users", "courses", "tests", "questions", "attempts", "attempt_answers")
        count = lambda: [sql(f"SELECT count(*) FROM {t}")[0][0] for t in tables]
        before = count()
        client.post("/auth/local/temp-to-delete")
        attempt = client.post(f"/api/tests/{self.ready_test(client)}/attempts").json()["id"]
        client.post(f"/api/attempts/{attempt}/submit", json={"answers": {}})
        self.assertEqual(client.delete("/api/me").status_code, 200)
        self.assertEqual(count(), before)
        self.assertEqual(client.get("/api/me").status_code, 401)

    # ---- The flow ----

    def test_full_flow(self):
        client = self.person("a")
        test_id = self.create(client)
        self.assertIn("Write exactly 5 questions", client.get(f"/api/tests/{test_id}/prompt").json()["prompt"])
        self.assertEqual(self.write(client, test_id).status_code, 200)
        self.assertEqual(self.check(client, test_id, flawed={2}).status_code, 200)
        test = client.get(f"/api/tests/{test_id}").json()
        self.assertEqual((test["status"], test["question_count"], test["guide_url"]), ("ready", 4, "https://example.com/g"))
        self.assertIn("1 question was left out", test["note"])

        attempt_id = client.post(f"/api/tests/{test_id}/attempts").json()["id"]
        self.assertEqual(client.post(f"/api/tests/{test_id}/attempts").json()["id"], attempt_id)  # resumes
        attempt = client.get(f"/api/attempts/{attempt_id}").json()
        self.assertNotIn("SECRET", json.dumps(attempt))
        self.assertFalse(any("correct" in q for q in attempt["questions"]))
        q = attempt["questions"][0]
        answers = {q["id"]: [q["options"].index("right")], attempt["questions"][1]["id"]: [99, -1]}
        result = client.post(f"/api/attempts/{attempt_id}/submit", json={"answers": answers}).json()
        self.assertEqual(sum(q["is_correct"] for q in result["questions"]), 1)
        self.assertEqual(result["questions"][1]["selected"], [])
        self.assertEqual(sum(d["total"] for d in result["domains"]), 4)
        self.assertEqual(client.post(f"/api/attempts/{attempt_id}/submit", json={"answers": {}}).status_code, 409)
        self.assertEqual(client.get("/api/tests").json()[0]["best_correct"], 1)

    def test_link_only_course_keeps_topics_from_claude(self):
        client = self.person("a")
        self.assertEqual(client.post("/api/tests", json=COURSE | {"outline": ""}).status_code, 422)
        self.assertEqual(client.post("/api/tests", json=COURSE | {"url": "javascript:alert(1)"}).status_code, 422)
        test_id = self.create(client, outline="", url="https://example.com/course")
        self.assertIn("https://example.com/course", client.get(f"/api/tests/{test_id}/prompt").json()["prompt"])
        self.write(client, test_id, course_topics=["Topic from page"])
        self.assertIn("Topic from page", client.get(f"/api/tests/{test_id}/prompt").json()["prompt"])
        self.assertEqual(client.post(f"/api/tests/{test_id}/skip-check").status_code, 200)
        self.assertIn("skipped", client.get(f"/api/tests/{test_id}").json()["note"])

    def test_difficulty_sets_the_scenario_mix(self):
        client = self.person("a")
        self.assertEqual(client.post("/api/tests", json=COURSE | {"difficulty": "impossible"}).status_code, 422)
        for level, scenarios in {"easy": 1, "medium": 3, "hard": 7, "advanced": 11, "professional": 17}.items():
            test_id = self.create(client, title=level, difficulty=level, question_count=20)
            prompt = client.get(f"/api/tests/{test_id}/prompt").json()["prompt"]
            self.assertIn(f"exactly {scenarios} of the 20 questions are scenario questions, and the other {20 - scenarios} are direct", prompt)
            self.assertIn(f"Difficulty: {level.capitalize()}.", prompt)
            share, info = 100 * scenarios / 20, prompts.LEVELS[level]
            self.assertTrue(info["low"] <= share <= info["high"], level)
        self.assertEqual(client.get(f"/api/tests/{self.create(client)}").json()["difficulty"], "medium")
        site = client.get("/api/site").json()
        self.assertEqual([level["label"] for level in site["levels"]], ["Easy", "Medium", "Hard", "Advanced", "Professional"])

    def test_wrong_scenario_mix_is_reported(self):
        client = self.person("a")
        questions = [{"domain": "A", "stem": f"stem {i}", "scenario": True, "options": ["right", "x", "y", "z"], "correct": [0],
                      "explanation": "e"} for i in range(5)]
        for level, reported in {"easy": True, "professional": False}.items():
            test_id = self.create(client, title=level, difficulty=level)
            self.assertEqual(self.write(client, test_id, questions=questions).status_code, 200)
            self.assertEqual("Claude wrote 5" in client.get(f"/api/tests/{test_id}").json()["note"], reported, level)

    def test_pass_mark_belongs_to_the_course(self):
        client = self.person("a")
        first, second = self.create(client), self.create(client, pass_percent=80)
        other = self.create(client, title="Another course")
        mark = lambda test_id: client.get(f"/api/tests/{test_id}").json()["pass_percent"]
        self.assertEqual([mark(first), mark(second), mark(other)], [80, 80, 70])
        self.assertEqual(client.put(f"/api/tests/{first}/pass-mark", json={"pass_percent": 65}).status_code, 200)
        self.assertEqual([mark(first), mark(second), mark(other)], [65, 65, 70])
        for wrong in (0, 101, "high", None):
            self.assertEqual(client.put(f"/api/tests/{first}/pass-mark", json={"pass_percent": wrong}).status_code, 422)
        ready = self.ready_test(client)
        attempt = client.post(f"/api/tests/{ready}/attempts").json()["id"]
        self.assertEqual(client.get(f"/api/attempts/{attempt}").json()["pass_percent"], 70)

    def test_unusable_replies_change_nothing(self):
        client = self.person("a")
        test_id = self.create(client)
        for bad in ("Sorry, I can't.", '{"questions": [{"stem": "cut o', '{"questions": []}', "{" * 100_000 + "}"):
            self.assertEqual(client.post(f"/api/tests/{test_id}/reply", json={"reply": bad}).status_code, 422, bad[:30])
        self.assertEqual(client.get(f"/api/tests/{test_id}").json()["status"], "writing")

    def test_odd_characters_are_survived(self):
        client = self.person("a")
        self.assertEqual(client.post("/api/tests", json=COURSE | {"title": "a\x00b"}).status_code, 422)
        test_id = self.create(client, title="తెలుగు 😀")
        self.assertEqual(self.write(client, test_id, course_topics=["nul \x00 here"]).status_code, 200)

    def test_limits(self):
        client = self.person("a")
        with patch.object(db_module, "MAX_TESTS_PER_USER", 1), patch.object(db_module, "MAX_ATTEMPTS_PER_TEST", 1):
            test_id = self.ready_test(client)
            self.assertEqual(client.post("/api/tests", json=COURSE).status_code, 409)
            attempt = client.post(f"/api/tests/{test_id}/attempts").json()["id"]
            client.post(f"/api/attempts/{attempt}/submit", json={"answers": {}})
            self.assertEqual(client.post(f"/api/tests/{test_id}/attempts").status_code, 409)
            self.assertEqual(client.delete(f"/api/tests/{test_id}").status_code, 200)
            self.create(client)
        self.assertEqual(client.post("/api/tests", content=b"x" * 1_000_001).status_code, 413)

    def test_page_headers(self):
        response = self.person().get("/api/site")
        self.assertIn("frame-ancestors 'none'", response.headers["content-security-policy"])
        self.assertEqual(self.person().get("/api/site", headers={"host": "evil.example"}).status_code, 400)


class UpgradeTest(unittest.TestCase):
    def test_data_from_before_levels_and_pass_marks_keeps_working(self):
        db = db_module.Database(url)
        user = db.sign_in("upgrade", "u@example.com", "u")
        course = {"title": "old", "certification": "old", "url": "", "outline": "topics", "pass_percent": 90}
        test_id = db.create_test(user, course, "", 5, 30, "hard")
        db.close()
        with psycopg.connect(url) as con:  # back to how the tables looked before
            con.execute("ALTER TABLE courses DROP COLUMN pass_percent; ALTER TABLE tests DROP COLUMN difficulty")
        for _ in range(2):  # the second start must not change anything either
            db = db_module.Database(url)
            test = db.get_test(user, test_id)
            self.assertEqual((test["outline"], test["pass_percent"], test["difficulty"]), ("topics", 70, None))
            self.assertIn("Difficulty: Medium.", prompts.write_prompt(test))
            db.close()


class GoogleSignInTest(unittest.TestCase):
    """The real sign-in code against a fake Google."""

    @classmethod
    def setUpClass(cls):
        cls.key, cls.other_key = RSAKey.generate_key(2048, {"kid": "k"}), RSAKey.generate_key(2048, {"kid": "k"})
        cls.claims, cls.sign_with = {}, cls.key
        test = cls

        class FakeGoogle(BaseHTTPRequestHandler):
            def log_message(self, *args): pass

            def send(self, data):
                body = json.dumps(data).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if "openid" in self.path:
                    self.send({"issuer": test.google, "authorization_endpoint": test.google + "/auth", "token_endpoint": test.google + "/token",
                               "jwks_uri": test.google + "/keys", "id_token_signing_alg_values_supported": ["RS256"]})
                else:
                    self.send({"keys": [test.key.as_dict(private=False)]})

            def do_POST(self):
                self.rfile.read(int(self.headers["content-length"]))
                now = int(time.time())
                claims = {"iss": test.google, "aud": "client-id", "sub": "123", "email": "a@example.com", "name": "Asha",
                          "iat": now, "exp": now + 600} | test.claims
                self.send({"access_token": "t", "token_type": "Bearer", "id_token": jwt.encode({"alg": "RS256", "kid": "k"}, claims, test.sign_with)})

        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeGoogle)
        cls.google = f"http://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)
        cls.app = create_app(Settings(url, "test-secret", "http://localhost", "client-id", "client-secret", cls.google + "/openid"))

    def sign_in(self, claims=None, sign_with=None, state=None):
        client = TestClient(self.app, base_url="http://localhost", follow_redirects=False)
        query = parse_qs(urlsplit(client.get("/auth/login").headers["location"]).query)
        self.assertEqual(query["redirect_uri"], ["http://localhost/auth/callback"])
        self.assertEqual(query["scope"], ["openid email profile"])
        type(self).claims = {"nonce": query["nonce"][0]} | (claims or {})
        type(self).sign_with = sign_with or self.key
        response = client.get("/auth/callback", params={"code": "c", "state": state or query["state"][0]})
        return client, response

    def test_success(self):
        client, response = self.sign_in()
        self.assertEqual(response.headers["location"], "/")
        self.assertEqual(client.get("/api/me").json(), {"name": "Asha", "email": "a@example.com"})
        client.post("/auth/logout")
        self.assertEqual(client.get("/api/me").status_code, 401)

    def test_same_person_after_changing_email(self):
        self.sign_in({"sub": "777", "email": "old@example.com"})
        self.sign_in({"sub": "777", "email": "new@example.com"})
        self.assertEqual(sql("SELECT email FROM users WHERE google_sub = '777'"), [("new@example.com",)])

    def test_forged_replies_are_refused(self):
        for name, kwargs in {"wrong state": {"state": "forged"}, "wrong nonce": {"claims": {"nonce": "forged"}},
                             "other app": {"claims": {"aud": "someone-else"}}, "expired": {"claims": {"exp": 1}},
                             "other issuer": {"claims": {"iss": "https://evil.example"}}, "wrong key": {"sign_with": self.other_key}}.items():
            with self.subTest(name):
                client, response = self.sign_in(**kwargs)
                self.assertEqual(response.headers.get("location"), "/#/signin-failed")
                self.assertEqual(client.get("/api/me").status_code, 401)

    def test_person_cancels(self):
        client = TestClient(self.app, base_url="http://localhost", follow_redirects=False)
        self.assertEqual(client.get("/auth/callback?error=access_denied").headers["location"], "/#/signin-failed")

    def test_no_local_sign_in_online(self):
        client = TestClient(self.app, base_url="http://localhost")
        self.assertIn(client.post("/auth/local/anyone").status_code, (404, 405))
        self.assertEqual(client.get("/api/me").status_code, 401)


if __name__ == "__main__":
    unittest.main()
