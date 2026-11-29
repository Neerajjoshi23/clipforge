"""Configure the developer's local files without printing credentials."""

import os
from pathlib import Path

from dotenv import dotenv_values, set_key


root = Path(__file__).resolve().parents[1]
backend_file = root / "backend" / ".env"
values = dotenv_values(backend_file)
required = ("SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY")
missing = [name for name in required if not values.get(name)]
if missing:
    raise SystemExit("Missing backend configuration: " + ", ".join(missing))

url = values["SUPABASE_URL"].rstrip("/")
if not url.startswith("https://") or not url.endswith(".supabase.co"):
    raise SystemExit("SUPABASE_URL must be the HTTPS project URL.")

if not values.get("GROQ_KEY"):
    groq = os.environ.get("GROQ_KEY")
    if not groq and os.name == "nt":
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
            try:
                groq = winreg.QueryValueEx(key, "GROQ_KEY")[0]
            except FileNotFoundError:
                groq = None
    if not groq:
        raise SystemExit("GROQ_KEY is missing from the local or Windows environment.")
    set_key(str(backend_file), "GROQ_KEY", groq)

if not values.get("GEMINI_API_KEY"):
    source = os.environ.get("CLIPFORGE_GEMINI_ENV")
    if not source:
        raise SystemExit("Set CLIPFORGE_GEMINI_ENV to the existing Gemini .env path.")
    gemini = dotenv_values(source).get("GEMINI_API_KEY")
    if not gemini:
        raise SystemExit("The selected file has no GEMINI_API_KEY.")
    set_key(str(backend_file), "GEMINI_API_KEY", gemini)

frontend_file = root / "frontend" / ".env.local"
frontend_file.touch(exist_ok=True)
for name, value in {
    "VITE_SUPABASE_URL": url,
    "VITE_SUPABASE_PUBLISHABLE_KEY": values["SUPABASE_PUBLISHABLE_KEY"],
    "VITE_API_URL": "http://127.0.0.1:8000",
}.items():
    set_key(str(frontend_file), name, value)

print("Local frontend/public and backend/private configuration prepared; values hidden.")
