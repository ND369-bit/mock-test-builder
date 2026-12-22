"""Try the site on this PC, with a private Postgres and no Google account:  python run_local.py

Never used online: the host runs create_app_from_env, which has no local sign-in."""
import argparse
import secrets
from pathlib import Path

import pixeltable_pgserver
import uvicorn

from app.main import Settings, create_app

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8002)
    port = parser.parse_args().port

    data = Path(__file__).parent / "data"
    data.mkdir(exist_ok=True)
    postgres = pixeltable_pgserver.get_server(data / "postgres")  # stops by itself when this program ends
    app = create_app(Settings(
        database_url=postgres.get_uri(),
        session_secret=secrets.token_hex(32),  # new each start, so you sign in again after a restart
        public_url=f"http://localhost:{port}",
        local_sign_in=True,
    ))
    uvicorn.run(app, host="127.0.0.1", port=port)
