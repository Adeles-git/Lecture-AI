import os
import secrets
import ssl

try:
    import certifi
    SSL_CONTEXT = ssl.create_default_context(cafile=certifi.where())
except Exception:
    SSL_CONTEXT = ssl.create_default_context()

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKILLS_DIR = os.path.join(BASE_DIR, "ai_skills")


def _load_dotenv_file(path):
    if not os.path.isfile(path):
        return
    try:
        with open(path, "r", encoding="utf-8") as f:
            for raw_line in f:
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and k not in os.environ:
                    os.environ[k] = v
    except Exception:
        pass


# Load .env from project code dir or repo root (never committed to git)
_load_dotenv_file(os.path.join(BASE_DIR, ".env"))
_load_dotenv_file(os.path.join(os.path.dirname(BASE_DIR), ".env"))


def resolve_data_dir():
    env_dir = os.environ.get("LECTURE_AI_DATA_DIR")
    if env_dir:
        try:
            os.makedirs(env_dir, exist_ok=True)
            return env_dir
        except Exception:
            pass
    local_dir = os.path.join(BASE_DIR, "data")
    try:
        os.makedirs(local_dir, exist_ok=True)
        probe = os.path.join(local_dir, ".rw_probe")
        with open(probe, "w", encoding="utf-8") as f:
            f.write("ok")
        os.remove(probe)
        return local_dir
    except Exception:
        tmp_dir = "/tmp/lecture_ai_data"
        os.makedirs(tmp_dir, exist_ok=True)
        return tmp_dir


DATA_DIR = resolve_data_dir()
DB_PATH = os.path.join(DATA_DIR, "lecture_ai.db")
TTS_CACHE_DIR = os.path.join(DATA_DIR, "tts_cache")
os.makedirs(TTS_CACHE_DIR, exist_ok=True)


def _resolve_session_secret():
    env_secret = os.environ.get("SESSION_SECRET", "").strip()
    if env_secret:
        return env_secret
    secret_file = os.path.join(DATA_DIR, ".session_secret")
    if os.path.isfile(secret_file):
        try:
            s = open(secret_file, "r", encoding="utf-8").read().strip()
            if len(s) >= 32:
                return s
        except Exception:
            pass
    s = secrets.token_hex(32)
    try:
        with open(secret_file, "w", encoding="utf-8") as f:
            f.write(s)
    except Exception:
        pass
    return s


SESSION_SECRET = _resolve_session_secret()
DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()

# Google AI Studio unified stack
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
GEMINI_PRO_MODEL = os.environ.get("GEMINI_PRO_MODEL", "gemini-3.1-pro-preview").strip()
GEMINI_FALLBACK_MODELS = [
    m.strip()
    for m in os.environ.get(
        "GEMINI_FALLBACK_MODELS",
        "gemini-2.5-pro,gemini-2.5-flash,gemini-3-flash-preview,gemini-flash-latest,gemini-2.5-flash-lite,gemini-3.1-flash-lite-preview,gemini-flash-lite-latest,gemini-2.0-flash,gemini-2.0-flash-lite"
    ).split(",")
    if m.strip()
]
GEMINI_TTS_MODEL = os.environ.get("GEMINI_TTS_MODEL", "gemini-3.8-flash-tts").strip()
GEMINI_TTS_FALLBACK_MODELS = [
    m.strip()
    for m in os.environ.get(
        "GEMINI_TTS_FALLBACK_MODELS",
        "gemini-2.5-flash-preview-tts"
    ).split(",")
    if m.strip()
]
GEMINI_TTS_VOICE = os.environ.get("GEMINI_TTS_VOICE", "Aoede").strip() or "Aoede"
# Free Tier Gemini TTS has ~3 RPM / 10 RPD and aborts mid-batch on 5+ scene lectures.
# Keep unified Edge Neural / Azure Speech as fast 100%-consistent default; set ENABLE_GEMINI_TTS=1 on Paid Tier.
ENABLE_GEMINI_TTS = os.environ.get("ENABLE_GEMINI_TTS", "0").strip().lower() in ("1", "true", "yes")

# Official Microsoft Azure AI Speech Neural TTS (Free F0: 500,000 chars/mo forever, 99.9% SLA, SSML)
AZURE_SPEECH_KEY = os.environ.get("AZURE_SPEECH_KEY", "").strip()
AZURE_SPEECH_REGION = os.environ.get("AZURE_SPEECH_REGION", "westeurope").strip() or "westeurope"

# Google OAuth 2.0
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
GOOGLE_CLIENT_SECRET = os.environ.get("GOOGLE_CLIENT_SECRET", "").strip()
APP_BASE_URL = os.environ.get("APP_BASE_URL", "").strip().rstrip("/")

# Quotas & guardrails
GUEST_FREE_GENERATIONS = max(1, int(os.environ.get("GUEST_FREE_GENERATIONS", "5")))
USER_FREE_GENERATIONS = max(1, int(os.environ.get("USER_FREE_GENERATIONS", "5")))
MAX_INPUT_CHARS = max(2000, int(os.environ.get("MAX_INPUT_CHARS", "45000")))
IP_RATE_LIMIT_PER_MIN = max(2, int(os.environ.get("IP_RATE_LIMIT_PER_MIN", "6")))
PORT = int(os.environ.get("PORT", "8080"))

# Packages (priced for Pro LLM + Gemini TTS unit economics)
PACKAGES = {
    "session_5": {"id": "session_5", "name": "Пакет «Сессия»", "credits": 5, "price_kzt": 790},
    "semester_15": {"id": "semester_15", "name": "Пакет «Семестр»", "credits": 15, "price_kzt": 1990},
    "pro_35": {"id": "pro_35", "name": "Pro Студент (мес.)", "credits": 35, "price_kzt": 3990},
}
