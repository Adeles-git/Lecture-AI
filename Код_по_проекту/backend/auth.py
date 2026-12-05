import datetime
import hashlib
import hmac
import json
import re
import secrets
import threading
import time
import uuid
from collections import defaultdict, deque
from http.cookies import SimpleCookie
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .config import (
    APP_BASE_URL,
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    IP_RATE_LIMIT_PER_MIN,
    SESSION_SECRET,
    SSL_CONTEXT,
    USER_FREE_GENERATIONS,
)
from .db import (
    adjust_user_credits,
    db_execute,
    db_query,
    get_ip_quota,
    migrate_guest_lectures_to_user,
    utc_now_iso,
)

SESSION_COOKIE = "lai_session"
GUEST_COOKIE = "lai_guest"
OAUTH_STATE_COOKIE = "lai_oauth_state"
SESSION_TTL_DAYS = 30

EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")

_RATE_LOCK = threading.Lock()
_RATE_BUCKETS = defaultdict(deque)


def check_rate_limit(bucket_key, max_requests=None, window_sec=60):
    limit = max_requests if max_requests is not None else IP_RATE_LIMIT_PER_MIN
    now = time.time()
    with _RATE_LOCK:
        dq = _RATE_BUCKETS[bucket_key]
        while dq and now - dq[0] > window_sec:
            dq.popleft()
        if len(dq) >= limit:
            return False
        dq.append(now)
        return True


def hash_password(password):
    salt = secrets.token_bytes(16)
    iterations = 260000
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)
    return f"pbkdf2_sha256${iterations}${salt.hex()}${dk.hex()}"


def verify_password(password, stored_hash):
    if not stored_hash:
        return False
    try:
        if stored_hash.startswith("pbkdf2_sha256$"):
            _, iter_s, salt_hex, hash_hex = stored_hash.split("$", 3)
            salt = bytes.fromhex(salt_hex)
            expected = bytes.fromhex(hash_hex)
            actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iter_s), dklen=32)
            return hmac.compare_digest(actual, expected)
        if stored_hash.startswith("scrypt$") and hasattr(hashlib, "scrypt"):
            _, salt_hex, hash_hex = stored_hash.split("$", 2)
            salt = bytes.fromhex(salt_hex)
            expected = bytes.fromhex(hash_hex)
            actual = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
            return hmac.compare_digest(actual, expected)
        return False
    except Exception:
        return False


def _sign_value(raw_val):
    sig = hmac.new(SESSION_SECRET.encode("utf-8"), raw_val.encode("utf-8"), hashlib.sha256).hexdigest()[:24]
    return f"{raw_val}.{sig}"


def _verify_signed(signed_val):
    if not signed_val or "." not in signed_val:
        return None
    raw_val, sig = signed_val.rsplit(".", 1)
    expected = hmac.new(SESSION_SECRET.encode("utf-8"), raw_val.encode("utf-8"), hashlib.sha256).hexdigest()[:24]
    if hmac.compare_digest(sig, expected):
        return raw_val
    return None


def parse_cookies(handler):
    header = handler.headers.get("Cookie", "")
    jar = SimpleCookie()
    if header:
        try:
            jar.load(header)
        except Exception:
            pass
    return {k: m.value for k, m in jar.items()}


def is_https_request(handler):
    proto = (handler.headers.get("X-Forwarded-Proto") or "").lower()
    return proto == "https" or APP_BASE_URL.startswith("https://")


def format_set_cookie(name, value, max_age=None, http_only=True, secure=False, same_site="Lax"):
    parts = [f"{name}={value}", "Path=/", f"SameSite={same_site}"]
    if max_age is not None:
        parts.append(f"Max-Age={int(max_age)}")
    if http_only:
        parts.append("HttpOnly")
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def get_client_ip(handler):
    xff = handler.headers.get("X-Forwarded-For", "").strip()
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first
    xri = handler.headers.get("X-Real-IP", "").strip()
    if xri:
        return xri
    return handler.client_address[0] if handler.client_address else "127.0.0.1"


def hash_ip(ip_str):
    return hmac.new(SESSION_SECRET.encode("utf-8"), f"ip::{ip_str}".encode("utf-8"), hashlib.sha256).hexdigest()


def ensure_guest_id(handler):
    cookies = parse_cookies(handler)
    signed = cookies.get(GUEST_COOKIE)
    guest_id = _verify_signed(signed)
    new_cookie = None
    if not guest_id:
        guest_id = f"g_{secrets.token_hex(12)}"
        new_cookie = format_set_cookie(
            GUEST_COOKIE,
            _sign_value(guest_id),
            max_age=365 * 86400,
            http_only=True,
            secure=is_https_request(handler),
        )
    return guest_id, new_cookie


def create_session(user_id, secure=False):
    raw_token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
    now = utc_now_iso()
    expires = (
        datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=SESSION_TTL_DAYS)
    ).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    db_execute(
        "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (token_hash, user_id, expires, now),
    )
    cookie_hdr = format_set_cookie(
        SESSION_COOKIE,
        raw_token,
        max_age=SESSION_TTL_DAYS * 86400,
        http_only=True,
        secure=secure,
    )
    return cookie_hdr


def clear_session(handler):
    cookies = parse_cookies(handler)
    raw_token = cookies.get(SESSION_COOKIE)
    if raw_token:
        token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
        db_execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
    return format_set_cookie(SESSION_COOKIE, "", max_age=0, http_only=True, secure=is_https_request(handler))


def get_current_user(handler):
    cookies = parse_cookies(handler)
    raw_token = cookies.get(SESSION_COOKIE)
    if not raw_token:
        return None
    token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
    sess = db_query("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?", (token_hash,), fetch="one")
    if not sess:
        return None
    if sess["expires_at"] < utc_now_iso():
        db_execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
        return None
    user = db_query(
        "SELECT id, email, name, avatar_url, plan, credits, created_at FROM users WHERE id = ?",
        (sess["user_id"],),
        fetch="one",
    )
    return user


def resolve_actor(handler):
    """Returns unified identity context for both authenticated users and IP-tracked guests."""
    user = get_current_user(handler)
    guest_id, guest_cookie = ensure_guest_id(handler)
    ip = get_client_ip(handler)
    ip_h = hash_ip(ip)
    ip_quota = get_ip_quota(ip_h)
    owner_key = f"user:{user['id']}" if user else f"guest:{guest_id}"
    return {
        "user": user,
        "guestId": guest_id,
        "guestCookie": guest_cookie,
        "ownerKey": owner_key,
        "ipHash": ip_h,
        "ipQuota": ip_quota,
    }


def serialize_user(user):
    if not user:
        return None
    return {
        "id": user["id"],
        "email": user["email"],
        "name": user["name"],
        "avatarUrl": user.get("avatar_url") or "",
        "plan": user.get("plan") or "free",
        "credits": int(user.get("credits") or 0),
        "createdAt": user.get("created_at") or "",
    }


def register_with_email(handler, email, password, name):
    clean_email = str(email or "").strip().lower()
    clean_name = str(name or "").strip()[:80]
    pw = str(password or "")
    if not EMAIL_RE.match(clean_email):
        return None, "Введите корректный адрес электронной почты."
    if len(pw) < 6:
        return None, "Пароль должен содержать минимум 6 символов."
    if not clean_name:
        clean_name = clean_email.split("@")[0].capitalize()[:40]

    existing = db_query("SELECT id FROM users WHERE email = ?", (clean_email,), fetch="one")
    if existing:
        return None, "Аккаунт с такой почтой уже зарегистрирован. Попробуйте войти."

    uid = f"usr_{uuid.uuid4().hex[:12]}"
    now = utc_now_iso()
    db_execute(
        """
        INSERT INTO users (id, email, name, avatar_url, password_hash, plan, credits, created_at, updated_at)
        VALUES (?, ?, ?, '', ?, 'free', 0, ?, ?)
        """,
        (uid, clean_email, clean_name, hash_password(pw), now, now),
    )
    adjust_user_credits(uid, USER_FREE_GENERATIONS, "welcome_bonus", f"Стартовый пакет ({USER_FREE_GENERATIONS} бесплатных генераций)")

    guest_id, _ = ensure_guest_id(handler)
    migrate_guest_lectures_to_user(f"guest:{guest_id}", uid)

    user = db_query("SELECT id, email, name, avatar_url, plan, credits, created_at FROM users WHERE id = ?", (uid,), fetch="one")
    cookie_hdr = create_session(uid, secure=is_https_request(handler))
    return (user, cookie_hdr), None


def login_with_email(handler, email, password):
    clean_email = str(email or "").strip().lower()
    pw = str(password or "")
    row = db_query(
        "SELECT id, email, name, avatar_url, password_hash, plan, credits, created_at FROM users WHERE email = ?",
        (clean_email,),
        fetch="one",
    )
    if not row:
        return None, "Неверная почта или пароль."
    if not row.get("password_hash"):
        return None, "Этот аккаунт создан через Google. Нажмите «Войти через Google»."
    if not verify_password(pw, row["password_hash"]):
        return None, "Неверная почта или пароль."

    guest_id, _ = ensure_guest_id(handler)
    migrate_guest_lectures_to_user(f"guest:{guest_id}", row["id"])

    cookie_hdr = create_session(row["id"], secure=is_https_request(handler))
    return (row, cookie_hdr), None


# ---- Google OAuth 2.0 ----

def google_oauth_enabled():
    return bool(GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)


def resolve_base_url(handler):
    if APP_BASE_URL:
        return APP_BASE_URL
    proto = handler.headers.get("X-Forwarded-Proto") or "http"
    host = handler.headers.get("Host") or "localhost:8080"
    return f"{proto}://{host}"


def build_google_oauth_redirect(handler):
    if not google_oauth_enabled():
        return None, None
    state = secrets.token_urlsafe(24)
    redirect_uri = f"{resolve_base_url(handler)}/api/auth/google/callback"
    params = urlencode({
        "client_id": GOOGLE_CLIENT_ID,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": "openid email profile",
        "state": state,
        "prompt": "select_account",
    })
    url = f"https://accounts.google.com/o/oauth2/v2/auth?{params}"
    state_cookie = format_set_cookie(
        OAUTH_STATE_COOKIE,
        _sign_value(state),
        max_age=600,
        http_only=True,
        secure=is_https_request(handler),
    )
    return url, state_cookie


def complete_google_oauth(handler, code, state_param):
    cookies = parse_cookies(handler)
    stored_state = _verify_signed(cookies.get(OAUTH_STATE_COOKIE))
    if not stored_state or not state_param or not hmac.compare_digest(stored_state, state_param):
        return None, "Ошибка проверки безопасности OAuth (state). Попробуйте войти ещё раз."

    redirect_uri = f"{resolve_base_url(handler)}/api/auth/google/callback"
    token_body = urlencode({
        "code": code,
        "client_id": GOOGLE_CLIENT_ID,
        "client_secret": GOOGLE_CLIENT_SECRET,
        "redirect_uri": redirect_uri,
        "grant_type": "authorization_code",
    }).encode("utf-8")
    req = Request(
        "https://oauth2.googleapis.com/token",
        data=token_body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    with urlopen(req, timeout=12, context=SSL_CONTEXT) as resp:
        token_data = json.loads(resp.read().decode("utf-8"))

    access_token = token_data.get("access_token")
    if not access_token:
        return None, "Google не вернул токен доступа."

    u_req = Request(
        "https://openidconnect.googleapis.com/v1/userinfo",
        headers={"Authorization": f"Bearer {access_token}"},
    )
    with urlopen(u_req, timeout=12, context=SSL_CONTEXT) as u_resp:
        profile = json.loads(u_resp.read().decode("utf-8"))

    google_sub = str(profile.get("sub") or "").strip()
    email = str(profile.get("email") or "").strip().lower()
    name = str(profile.get("name") or email.split("@")[0]).strip()[:80]
    picture = str(profile.get("picture") or "").strip()
    if not google_sub or not email:
        return None, "Не удалось получить email из Google-аккаунта."

    now = utc_now_iso()
    user = db_query("SELECT id, email, name, avatar_url, plan, credits, created_at FROM users WHERE google_sub = ?", (google_sub,), fetch="one")
    if not user:
        user = db_query("SELECT id, email, name, avatar_url, plan, credits, created_at FROM users WHERE email = ?", (email,), fetch="one")
        if user:
            db_execute(
                "UPDATE users SET google_sub = ?, avatar_url = ?, updated_at = ? WHERE id = ?",
                (google_sub, picture or user.get("avatar_url") or "", now, user["id"]),
            )
        else:
            uid = f"usr_{uuid.uuid4().hex[:12]}"
            db_execute(
                """
                INSERT INTO users (id, email, name, avatar_url, password_hash, google_sub, plan, credits, created_at, updated_at)
                VALUES (?, ?, ?, ?, '', ?, 'free', 0, ?, ?)
                """,
                (uid, email, name, picture, google_sub, now, now),
            )
            adjust_user_credits(uid, USER_FREE_GENERATIONS, "welcome_bonus", f"Стартовый пакет ({USER_FREE_GENERATIONS} бесплатных генераций)")
            user = db_query("SELECT id, email, name, avatar_url, plan, credits, created_at FROM users WHERE id = ?", (uid,), fetch="one")

    guest_id, _ = ensure_guest_id(handler)
    migrate_guest_lectures_to_user(f"guest:{guest_id}", user["id"])

    cookie_hdr = create_session(user["id"], secure=is_https_request(handler))
    clear_state = format_set_cookie(OAUTH_STATE_COOKIE, "", max_age=0, http_only=True, secure=is_https_request(handler))
    return (user, cookie_hdr, clear_state), None
