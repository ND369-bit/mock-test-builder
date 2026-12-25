"""Web server: Google sign-in, a JSON API where everything belongs to the signed-in person, and the pages."""
import logging
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

import httpx2
from authlib.integrations.base_client import OAuthError
from authlib.integrations.starlette_client import OAuth
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StringConstraints
from starlette.middleware.sessions import SessionMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import prompts
from .db import Database, LimitError

log = logging.getLogger("mock-test-site")
STATIC = Path(__file__).parent.parent / "static"
MAX_BODY_BYTES = 1_000_000
BIGINT_MAX = 2**63 - 1
GOOGLE = "https://accounts.google.com/.well-known/openid-configuration"

SECURITY_HEADERS = {
    # Only this site's own scripts and styles may run, and no other site may embed it.
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
}


@dataclass
class Settings:
    database_url: str
    session_secret: str
    public_url: str
    google_client_id: str = ""
    google_client_secret: str = ""
    google_metadata_url: str = GOOGLE
    contact_email: str = ""
    # Local testing only: sign in without Google. create_app_from_env never turns this on.
    local_sign_in: bool = False


# ---- Request shapes ----

def text(min_length: int, max_length: int):
    # The pattern refuses the NUL character, which Postgres can't store.
    return Annotated[str, StringConstraints(strip_whitespace=True, min_length=min_length, max_length=max_length, pattern=r"^[^\x00]*$")]


Id = Annotated[int, Field(ge=1, le=BIGINT_MAX)]
PassPercent = Annotated[int, Field(ge=1, le=100)]


class TestRequest(BaseModel):
    title: text(1, 200)
    certification: text(1, 200)
    url: text(0, 2000) = ""
    outline: text(0, 20_000) = ""
    exam_format: text(0, 1000) = ""
    question_count: int = Field(ge=5, le=60)
    duration_minutes: int = Field(ge=5, le=300)
    difficulty: Literal[tuple(prompts.LEVELS)] = prompts.DEFAULT_LEVEL
    pass_percent: PassPercent = 70


class PassMarkRequest(BaseModel):
    pass_percent: PassPercent


class ReplyRequest(BaseModel):
    reply: str = Field(min_length=1, max_length=500_000)


class SubmitRequest(BaseModel):
    answers: dict[int, list[int]] = Field(max_length=100)  # question id -> chosen option positions


# ---- The app ----

def create_app(settings: Settings) -> FastAPI:
    db = Database(settings.database_url)

    @asynccontextmanager
    async def lifespan(_):
        yield
        db.close()

    app = FastAPI(title="Mock test site", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    secure = settings.public_url.startswith("https://")

    @app.middleware("http")
    async def guard(request: Request, call_next):
        size = request.headers.get("content-length", "0")
        if "transfer-encoding" in request.headers or not size.isdigit() or int(size) > MAX_BODY_BYTES:
            response = JSONResponse({"detail": "That's too large to send."}, 413)
        else:
            response = await call_next(request)
        response.headers.update(SECURITY_HEADERS)
        if request.url.path.startswith(("/api", "/auth")):
            response.headers["Cache-Control"] = "no-store"  # personal data must not be cached
        else:
            response.headers["Cache-Control"] = "no-cache"  # check for a newer page each visit
        if secure:
            response.headers["Strict-Transport-Security"] = "max-age=31536000"
        return response

    # The cookie holds only a user id, signed so it can't be altered. SameSite=Lax stops other
    # websites from sending changes on a signed-in person's behalf.
    app.add_middleware(SessionMiddleware, secret_key=settings.session_secret, https_only=secure,
                       same_site="lax", max_age=30 * 24 * 3600)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=[urlsplit(settings.public_url).hostname])

    oauth = OAuth()
    oauth.register("google", client_id=settings.google_client_id, client_secret=settings.google_client_secret,
                   server_metadata_url=settings.google_metadata_url,
                   client_kwargs={"scope": "openid email profile", "code_challenge_method": "S256"})

    # ---- Sign-in ----

    def remember(request: Request, user_id: int) -> None:
        request.session.clear()
        request.session["user_id"] = user_id

    @app.get("/auth/login")
    async def login(request: Request):
        if settings.local_sign_in:
            raise HTTPException(404)
        return await oauth.google.authorize_redirect(request, settings.public_url + "/auth/callback", prompt="select_account")

    @app.get("/auth/callback")
    async def callback(request: Request):
        try:
            token = await oauth.google.authorize_access_token(request)  # also verifies Google's signature
        except (OAuthError, httpx2.HTTPError) as e:
            log.warning("Sign-in failed: %s", e)
            return RedirectResponse("/#/signin-failed")
        person = token["userinfo"]
        remember(request, db.sign_in(person["sub"], person.get("email", ""), person.get("name") or person.get("email", "")))
        return RedirectResponse("/")

    @app.post("/auth/logout")
    def logout(request: Request):
        request.session.clear()
        return {}

    if settings.local_sign_in:
        @app.post("/auth/local/{name}")
        def local_login(request: Request, name: str):
            remember(request, db.sign_in(f"local-{name}", f"{name}@example.com", name))
            return {}

    def signed_in(request: Request) -> int:
        user_id = request.session.get("user_id")
        if user_id is None or db.get_user(user_id) is None:
            request.session.clear()
            raise HTTPException(401, "Please sign in.")
        return user_id

    User = Annotated[int, Depends(signed_in)]

    def found(row):
        # The same answer for "doesn't exist" and "isn't yours", so ids reveal nothing.
        if not row:
            raise HTTPException(404, "That page doesn't exist any more.")
        return row

    @app.exception_handler(LimitError)
    def limit_reached(_, error: LimitError):
        return JSONResponse({"detail": str(error)}, 409)

    # ---- API ----

    @app.get("/api/site")
    def site():
        levels = [{"id": key} | {k: v for k, v in level.items() if k != "rule"} for key, level in prompts.LEVELS.items()]
        return {"local_sign_in": settings.local_sign_in, "contact": settings.contact_email,
                "levels": levels, "default_level": prompts.DEFAULT_LEVEL}

    @app.get("/api/me")
    def me(user: User):
        person = db.get_user(user)
        return {"name": person["name"], "email": person["email"]}

    @app.delete("/api/me")
    def delete_me(request: Request, user: User):
        db.delete_user(user)
        request.session.clear()
        return {}

    @app.get("/api/tests")
    def tests(user: User):
        return db.list_tests(user)

    @app.post("/api/tests", status_code=201)
    def create_test(user: User, body: TestRequest):
        if body.url and urlsplit(body.url).scheme not in ("http", "https"):
            raise HTTPException(422, "The course link should start with https://")
        if len(body.outline) < 20 and not body.url:
            raise HTTPException(422, "Add the course link or a few section headings, so Claude knows what to cover.")
        course = body.model_dump(include={"title", "certification", "url", "outline", "pass_percent"})
        return {"id": db.create_test(user, course, body.exam_format, body.question_count,
                                     body.duration_minutes, body.difficulty)}

    @app.get("/api/tests/{test_id}")
    def test(user: User, test_id: Id):
        row = found(db.get_test(user, test_id))
        return {k: v for k, v in row.items() if k not in ("outline", "url", "exam_format")}

    @app.put("/api/tests/{test_id}/pass-mark")
    def set_pass_mark(user: User, test_id: Id, body: PassMarkRequest):
        found(db.set_pass_percent(user, test_id, body.pass_percent))
        return {}

    @app.delete("/api/tests/{test_id}")
    def delete_test(user: User, test_id: Id):
        found(db.delete_test(user, test_id))
        return {}

    def drafts(user: int, test_id: int) -> list[prompts.Question]:
        return [prompts.Question(**q) for q in db.get_questions(user, test_id)]

    def in_progress(user: int, test_id: int, *statuses: str) -> dict:
        row = found(db.get_test(user, test_id))
        if row["status"] not in statuses:
            raise HTTPException(409, "This step is already done.")
        return row

    @app.get("/api/tests/{test_id}/prompt")
    def prompt(user: User, test_id: Id):
        row = in_progress(user, test_id, "writing", "checking")
        if row["status"] == "writing":
            return {"prompt": prompts.write_prompt(row)}
        return {"prompt": prompts.check_prompt(row, drafts(user, test_id))}

    @app.post("/api/tests/{test_id}/reply")
    def reply(user: User, test_id: Id, body: ReplyRequest):
        row = in_progress(user, test_id, "writing", "checking")
        content = body.reply.replace("\x00", "")
        try:
            if row["status"] == "writing":
                questions, topics, guide_url, note = prompts.read_write_reply(
                    content, row["question_count"], bool(row["outline"]), row["difficulty"])
                db.save_drafts(user, test_id, [q.model_dump() for q in questions], topics, guide_url, note)
            else:
                passed, note = prompts.read_check_reply(content, drafts(user, test_id))
                db.finish_check(user, test_id, passed, note)
        except prompts.ReplyError as e:
            raise HTTPException(422, str(e)) from None
        return {}

    @app.post("/api/tests/{test_id}/skip-check")
    def skip_check(user: User, test_id: Id):
        row = in_progress(user, test_id, "checking")
        db.finish_check(user, test_id, set(range(1, row["question_count"] + 1)),
                        "The accuracy check was skipped, so some answers may be wrong.")
        return {}

    @app.post("/api/tests/{test_id}/attempts", status_code=201)
    def start_attempt(user: User, test_id: Id):
        return {"id": found(db.start_attempt(user, test_id))}

    @app.get("/api/attempts/{attempt_id}")
    def attempt(user: User, attempt_id: Id):
        return found(db.get_attempt(user, attempt_id))

    @app.post("/api/attempts/{attempt_id}/submit")
    def submit(user: User, attempt_id: Id, body: SubmitRequest):
        found(db.get_attempt(user, attempt_id))
        if not db.submit_attempt(user, attempt_id, body.answers):
            raise HTTPException(409, "This attempt was already submitted.")
        return db.get_attempt(user, attempt_id)

    app.mount("/", StaticFiles(directory=STATIC, html=True))
    return app


def create_app_from_env() -> FastAPI:
    """Used online. Every secret comes from the host's settings, never from the code."""
    def need(name: str) -> str:
        value = os.environ.get(name, "")
        if not value:
            raise SystemExit(f"Missing setting: {name}")
        return value

    return create_app(Settings(
        database_url=need("DATABASE_URL"),
        session_secret=need("SESSION_SECRET"),
        # Render fills in RENDER_EXTERNAL_URL by itself; PUBLIC_URL overrides it for your own domain.
        public_url=(os.environ.get("PUBLIC_URL") or need("RENDER_EXTERNAL_URL")).rstrip("/"),
        google_client_id=need("GOOGLE_CLIENT_ID"),
        google_client_secret=need("GOOGLE_CLIENT_SECRET"),
        contact_email=os.environ.get("CONTACT_EMAIL", ""),
    ))
