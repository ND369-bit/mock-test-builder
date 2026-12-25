# Mock Test Builder

A website where anyone can turn a course into a timed mock exam. People sign in with Google, get their own private
space, and are guided through copying prompts to and from their own Claude chat. The site itself never calls Claude, so
visitors cost nothing in AI fees.

## Try it on your PC

From the `mock-test-site` folder:

```powershell
.\.venv\Scripts\python.exe run_local.py
```

Open http://localhost:8002 and sign in as test person A or B. No Google account is needed locally.

Run the tests:

```powershell
.\.venv\Scripts\python.exe -m unittest discover tests
```

On a new PC, first run `python -m venv .venv` and `.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt`.

## Put it online

Do these in order. Keep the database address and Google secret out of chats, code and GitHub; paste them only into Render.

1. **GitHub**: push this folder to a new repository. A private one works.
2. **Neon** (https://neon.com): create a project in the region closest to Render's, then copy its connection string.
   This is `DATABASE_URL`. The tables are created when the site first starts.
3. **Google sign-in ID** (https://console.cloud.google.com):
   - Create a project, then open **Google Auth Platform** and fill in the app name and contact address. Audience: **External**.
   - Under **Clients**, create a **Web application** client. Add this authorised redirect URI, using your real address:
     `https://YOUR-SITE.onrender.com/auth/callback`
   - Copy the client ID and secret. These are `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
   - Under **Audience**, choose **Publish app** so anyone can sign in.
4. **Render** (https://render.com): choose **New > Blueprint**, pick the repository and fill in the values it asks for.
   `CONTACT_EMAIL` is shown publicly on the privacy page.
5. If Render gives the site a different address from the one you used in step 3, correct the redirect URI in Google.

For your own domain, add it in Render, set `PUBLIC_URL` to `https://your-domain`, and add its `/auth/callback` address in Google.

## Files

| File | What it does |
|---|---|
| `app/main.py` | Sign-in, the web addresses (API) and settings |
| `app/db.py` | Postgres tables and queries. Every query checks the owner |
| `app/prompts.py` | The two prompts, the difficulty levels, and reading pasted replies |
| `static/app.js` | Pages, including the six guided steps |
| `static/exam.js` | Taking a test, and results |
| `static/theme.js` | Light and dark |
| `tests/` | Tests for privacy between people, sign-in and the full flow |
| `render.yaml` | How Render runs the site |

## Good to know

- Difficulty levels are in `LEVELS` in `app/prompts.py`: the name, the share of scenario questions, and the sample shown
  under the slider. The site reads them from there, so change them in that one place.
- The pass mark belongs to a course, so changing it changes "Passed" for all of that person's tests for the course.
- On Render's free plan the site sleeps when nobody uses it, and the next visit takes about a minute to load.
- Each person can keep 50 tests and take each one 20 times. Change the limits at the top of `app/db.py`.
- Answers to an unfinished test are saved in the browser, so finish a test on the device where you started it.
