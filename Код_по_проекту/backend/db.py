import datetime
import json
import sqlite3
import threading
import uuid

from .config import DATABASE_URL, DB_PATH, GUEST_FREE_GENERATIONS

try:
    import psycopg
    from psycopg.rows import dict_row
    _PG_DRIVER = "psycopg3"
except ImportError:
    psycopg = None
    dict_row = None
    try:
        import psycopg2
        import psycopg2.extras
        _PG_DRIVER = "psycopg2"
    except ImportError:
        psycopg2 = None
        _PG_DRIVER = None

USE_POSTGRES = bool(DATABASE_URL and DATABASE_URL.startswith(("postgres://", "postgresql://")) and _PG_DRIVER)
DB_LOCK = threading.Lock()


def utc_now_iso():
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _adapt_sql(sql):
    if USE_POSTGRES:
        return sql.replace("?", "%s")
    return sql


def _open_conn():
    if USE_POSTGRES:
        if _PG_DRIVER == "psycopg3":
            return psycopg.connect(DATABASE_URL, row_factory=dict_row)
        return psycopg2.connect(DATABASE_URL)
    conn = sqlite3.connect(DB_PATH, timeout=15.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
    except Exception:
        pass
    return conn


def _rows_to_dicts(cur, rows):
    if not rows:
        return []
    if isinstance(rows[0], dict):
        return list(rows)
    if isinstance(rows[0], sqlite3.Row):
        return [dict(r) for r in rows]
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, r)) for r in rows]


def db_query(sql, params=(), fetch="all"):
    adapted = _adapt_sql(sql)
    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            cur.execute(adapted, params)
            if fetch == "one":
                row = cur.fetchone()
                if row is None:
                    return None
                return _rows_to_dicts(cur, [row])[0]
            if fetch == "all":
                return _rows_to_dicts(cur, cur.fetchall())
            conn.commit()
            return cur.rowcount
        finally:
            conn.close()


def db_execute(sql, params=()):
    adapted = _adapt_sql(sql)
    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            cur.execute(adapted, params)
            conn.commit()
            return cur.rowcount
        finally:
            conn.close()


def init_db():
    serial_pk = "SERIAL PRIMARY KEY" if USE_POSTGRES else "INTEGER PRIMARY KEY AUTOINCREMENT"
    statements = [
        """
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            avatar_url TEXT DEFAULT '',
            password_hash TEXT DEFAULT '',
            google_sub TEXT UNIQUE,
            plan TEXT DEFAULT 'free',
            credits INTEGER DEFAULT 5,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS ip_quotas (
            ip_hash TEXT PRIMARY KEY,
            used_count INTEGER DEFAULT 0,
            max_free INTEGER DEFAULT 5,
            last_used_at TEXT,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS lectures (
            id TEXT PRIMARY KEY,
            owner_key TEXT NOT NULL DEFAULT 'guest',
            user_id TEXT,
            guest_id TEXT,
            content_hash TEXT,
            output_lang TEXT DEFAULT 'ru',
            course_title TEXT,
            domain_id TEXT,
            terms_count INTEGER DEFAULT 0,
            scenes_count INTEGER DEFAULT 0,
            tokens_input INTEGER DEFAULT 0,
            tokens_output INTEGER DEFAULT 0,
            tokens_total INTEGER DEFAULT 0,
            model_used TEXT DEFAULT '',
            payload_json TEXT,
            created_at TEXT
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS course_cache (
            cache_key TEXT PRIMARY KEY,
            course_title TEXT,
            output_lang TEXT,
            model_used TEXT,
            tokens_input INTEGER DEFAULT 0,
            tokens_output INTEGER DEFAULT 0,
            tokens_total INTEGER DEFAULT 0,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS credit_ledger (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            action TEXT NOT NULL,
            delta INTEGER NOT NULL,
            balance_after INTEGER NOT NULL,
            note TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS feedback (
            id {serial_pk},
            tester_name TEXT,
            university TEXT,
            user_group TEXT,
            clarity_score INTEGER,
            terms_score INTEGER,
            animation_score INTEGER,
            nps_score INTEGER,
            comment TEXT,
            course_title TEXT,
            created_at TEXT
        )
        """,
    ]

    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            for stmt in statements:
                cur.execute(stmt)

            # Backward-compatible SQLite migration if an older lectures table already exists
            if not USE_POSTGRES:
                cur.execute("PRAGMA table_info(lectures)")
                existing_cols = {row[1] for row in cur.fetchall()}
                migrations = [
                    ("owner_key", "TEXT NOT NULL DEFAULT 'guest'"),
                    ("user_id", "TEXT"),
                    ("guest_id", "TEXT"),
                    ("output_lang", "TEXT DEFAULT 'ru'"),
                    ("tokens_input", "INTEGER DEFAULT 0"),
                    ("tokens_output", "INTEGER DEFAULT 0"),
                    ("tokens_total", "INTEGER DEFAULT 0"),
                    ("model_used", "TEXT DEFAULT ''"),
                ]
                for col, col_def in migrations:
                    if col not in existing_cols:
                        cur.execute(f"ALTER TABLE lectures ADD COLUMN {col} {col_def}")
            conn.commit()
        finally:
            conn.close()


# ---- Quota & Credit Helpers ----

def get_ip_quota(ip_hash):
    row = db_query("SELECT ip_hash, used_count, max_free, last_used_at FROM ip_quotas WHERE ip_hash = ?", (ip_hash,), fetch="one")
    if row is None:
        return {"used": 0, "limit": GUEST_FREE_GENERATIONS, "remaining": GUEST_FREE_GENERATIONS}
    limit = max(GUEST_FREE_GENERATIONS, int(row.get("max_free") or GUEST_FREE_GENERATIONS))
    used = int(row.get("used_count") or 0)
    return {"used": used, "limit": limit, "remaining": max(0, limit - used)}


def increment_ip_quota(ip_hash):
    now = utc_now_iso()
    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            cur.execute(_adapt_sql("SELECT used_count, max_free FROM ip_quotas WHERE ip_hash = ?"), (ip_hash,))
            row = cur.fetchone()
            if row is None:
                limit = GUEST_FREE_GENERATIONS
                used = 1
                cur.execute(
                    _adapt_sql("INSERT INTO ip_quotas (ip_hash, used_count, max_free, last_used_at, created_at) VALUES (?, ?, ?, ?, ?)"),
                    (ip_hash, used, limit, now, now),
                )
            else:
                prev_used = row["used_count"] if isinstance(row, dict) else row[0]
                prev_max = row["max_free"] if isinstance(row, dict) else row[1]
                limit = max(GUEST_FREE_GENERATIONS, int(prev_max or GUEST_FREE_GENERATIONS))
                used = int(prev_used or 0) + 1
                cur.execute(
                    _adapt_sql("UPDATE ip_quotas SET used_count = ?, max_free = ?, last_used_at = ? WHERE ip_hash = ?"),
                    (used, limit, now, ip_hash),
                )
            conn.commit()
            return {"used": used, "limit": limit, "remaining": max(0, limit - used)}
        finally:
            conn.close()


def add_ip_quota_credits(ip_hash, delta):
    """Adds demo test generations to a guest IP quota cleanly without resetting used_count."""
    now = utc_now_iso()
    add_n = max(1, min(50, int(delta or 5)))
    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            cur.execute(_adapt_sql("SELECT used_count, max_free FROM ip_quotas WHERE ip_hash = ?"), (ip_hash,))
            row = cur.fetchone()
            if row is None:
                used = 0
                limit = GUEST_FREE_GENERATIONS + add_n
                cur.execute(
                    _adapt_sql("INSERT INTO ip_quotas (ip_hash, used_count, max_free, last_used_at, created_at) VALUES (?, ?, ?, ?, ?)"),
                    (ip_hash, used, limit, now, now),
                )
            else:
                prev_used = row["used_count"] if isinstance(row, dict) else row[0]
                prev_max = row["max_free"] if isinstance(row, dict) else row[1]
                used = int(prev_used or 0)
                base_lim = max(GUEST_FREE_GENERATIONS, int(prev_max or GUEST_FREE_GENERATIONS), used)
                limit = base_lim + add_n
                cur.execute(
                    _adapt_sql("UPDATE ip_quotas SET max_free = ?, last_used_at = ? WHERE ip_hash = ?"),
                    (limit, now, ip_hash),
                )
            conn.commit()
            return {"used": used, "limit": limit, "remaining": max(0, limit - used)}
        finally:
            conn.close()


def adjust_user_credits(user_id, delta, action, note=""):
    now = utc_now_iso()
    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            cur.execute(_adapt_sql("SELECT credits FROM users WHERE id = ?"), (user_id,))
            row = cur.fetchone()
            if row is None:
                return None
            cur_credits = int((row["credits"] if isinstance(row, dict) else row[0]) or 0)
            new_balance = cur_credits + int(delta)
            if delta < 0 and new_balance < 0:
                return None
            cur.execute(
                _adapt_sql("UPDATE users SET credits = ?, updated_at = ? WHERE id = ?"),
                (new_balance, now, user_id),
            )
            cur.execute(
                _adapt_sql("INSERT INTO credit_ledger (id, user_id, action, delta, balance_after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"),
                (f"led_{uuid.uuid4().hex[:12]}", user_id, action, int(delta), new_balance, str(note)[:240], now),
            )
            conn.commit()
            return new_balance
        finally:
            conn.close()


def get_user_ledger(user_id, limit=30):
    return db_query(
        "SELECT id, action, delta, balance_after, note, created_at FROM credit_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
        (user_id, int(limit)),
        fetch="all",
    )


# ---- Lectures & Course Cache Helpers ----

def get_course_cache(cache_key):
    row = db_query(
        "SELECT cache_key, course_title, output_lang, model_used, tokens_input, tokens_output, tokens_total, payload_json, created_at FROM course_cache WHERE cache_key = ?",
        (cache_key,),
        fetch="one",
    )
    if not row:
        return None
    try:
        row["payload"] = json.loads(row["payload_json"])
    except Exception:
        return None
    return row


def save_course_cache(cache_key, course_title, output_lang, model_used, tokens_in, tokens_out, tokens_total, payload_obj):
    now = utc_now_iso()
    payload_str = json.dumps(payload_obj, ensure_ascii=False)
    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            cur.execute(_adapt_sql("DELETE FROM course_cache WHERE cache_key = ?"), (cache_key,))
            cur.execute(
                _adapt_sql("""
                    INSERT INTO course_cache (cache_key, course_title, output_lang, model_used, tokens_input, tokens_output, tokens_total, payload_json, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """),
                (cache_key, str(course_title)[:240], output_lang, str(model_used)[:80], int(tokens_in), int(tokens_out), int(tokens_total), payload_str, now),
            )
            conn.commit()
        finally:
            conn.close()


def save_user_lecture(owner_key, user_id, guest_id, content_hash, output_lang, payload_obj):
    now = utc_now_iso()
    lec_id = payload_obj.get("lectureId") or f"lec_{uuid.uuid4().hex[:10]}"
    payload_obj["lectureId"] = lec_id
    meta = payload_obj.get("meta") or {}
    tokens_in = int(meta.get("tokensInput") or 0)
    tokens_out = int(meta.get("tokensOutput") or 0)
    tokens_tot = int(meta.get("tokensTotal") or 0)
    model_used = str(meta.get("modelUsed") or "")
    course_title = str(payload_obj.get("courseTitle") or "Лекция")[:240]
    domain_id = str(payload_obj.get("domain") or "general")[:60]
    terms_cnt = len(payload_obj.get("glossary") or [])
    scenes_cnt = len(payload_obj.get("scenes") or [])
    payload_str = json.dumps(payload_obj, ensure_ascii=False)

    with DB_LOCK:
        conn = _open_conn()
        try:
            cur = conn.cursor()
            cur.execute(_adapt_sql("DELETE FROM lectures WHERE id = ?"), (lec_id,))
            cur.execute(
                _adapt_sql("""
                    INSERT INTO lectures (
                        id, owner_key, user_id, guest_id, content_hash, output_lang,
                        course_title, domain_id, terms_count, scenes_count,
                        tokens_input, tokens_output, tokens_total, model_used, payload_json, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """),
                (
                    lec_id, owner_key, user_id, guest_id, content_hash, output_lang,
                    course_title, domain_id, terms_cnt, scenes_cnt,
                    tokens_in, tokens_out, tokens_tot, model_used, payload_str, now,
                ),
            )
            conn.commit()
        finally:
            conn.close()
    return lec_id


def list_lectures_for_owner(owner_key, limit=40):
    rows = db_query(
        """
        SELECT id, content_hash, output_lang, course_title, domain_id, terms_count, scenes_count,
               tokens_input, tokens_output, tokens_total, model_used, created_at
        FROM lectures
        WHERE owner_key = ?
        ORDER BY created_at DESC
        LIMIT ?
        """,
        (owner_key, int(limit)),
        fetch="all",
    )
    return [
        {
            "id": r["id"],
            "contentHash": r.get("content_hash") or "",
            "outputLang": r.get("output_lang") or "ru",
            "courseTitle": r.get("course_title") or "Лекция",
            "domainId": r.get("domain_id") or "general",
            "termsCount": int(r.get("terms_count") or 0),
            "scenesCount": int(r.get("scenes_count") or 0),
            "tokensInput": int(r.get("tokens_input") or 0),
            "tokensOutput": int(r.get("tokens_output") or 0),
            "tokensTotal": int(r.get("tokens_total") or 0),
            "modelUsed": r.get("model_used") or "",
            "createdAt": r.get("created_at") or "",
        }
        for r in rows
    ]


def get_lecture_for_owner(lec_id, owner_key):
    row = db_query(
        "SELECT id, owner_key, payload_json FROM lectures WHERE id = ? AND owner_key = ?",
        (lec_id, owner_key),
        fetch="one",
    )
    if not row:
        return None
    try:
        parsed = json.loads(row["payload_json"])
        if isinstance(parsed, dict):
            parsed.setdefault("lectureId", row["id"])
        return parsed
    except Exception:
        return None


def update_lecture_payload_for_owner(lec_id, owner_key, payload_obj):
    if not lec_id or not owner_key or not isinstance(payload_obj, dict):
        return 0
    payload_obj["lectureId"] = lec_id
    payload_str = json.dumps(payload_obj, ensure_ascii=False)
    return db_execute(
        "UPDATE lectures SET payload_json = ? WHERE id = ? AND owner_key = ?",
        (payload_str, lec_id, owner_key),
    )


def delete_lecture_for_owner(lec_id, owner_key):
    return db_execute("DELETE FROM lectures WHERE id = ? AND owner_key = ?", (lec_id, owner_key))


def migrate_guest_lectures_to_user(guest_owner_key, user_id):
    if not guest_owner_key or not user_id:
        return
    user_owner = f"user:{user_id}"
    db_execute(
        "UPDATE lectures SET owner_key = ?, user_id = ? WHERE owner_key = ?",
        (user_owner, user_id, guest_owner_key),
    )
