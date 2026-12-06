#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Lecture AI v2 — Многопоточный сервер (Google AI Studio Full-Stack: Gemini Pro + Gemini TTS + Auth + PostgreSQL/SQLite)
Команда ArchAI · АЖиОЗ 25–30
"""

import base64
import http.server
import json
import os
import posixpath
import socket
from urllib.parse import parse_qs, unquote, urlparse

from backend.ai_pipeline import compute_content_hash, generate_study_package_sync, regenerate_quiz_sync
from backend.auth import (
    build_google_oauth_redirect,
    check_rate_limit,
    clear_session,
    complete_google_oauth,
    google_oauth_enabled,
    login_with_email,
    register_with_email,
    resolve_actor,
    serialize_user,
)
from backend.config import (
    AZURE_SPEECH_KEY,
    AZURE_SPEECH_REGION,
    BASE_DIR,
    GEMINI_API_KEY,
    GEMINI_PRO_MODEL,
    GEMINI_TTS_MODEL,
    GEMINI_TTS_VOICE,
    GUEST_FREE_GENERATIONS,
    PACKAGES,
    PORT,
)
from backend.db import (
    USE_POSTGRES,
    add_ip_quota_credits,
    adjust_user_credits,
    db_execute,
    db_query,
    delete_lecture_for_owner,
    get_course_cache,
    get_lecture_for_owner,
    get_user_ledger,
    increment_ip_quota,
    init_db,
    list_lectures_for_owner,
    save_course_cache,
    save_user_lecture,
    update_lecture_payload_for_owner,
    utc_now_iso,
)
from backend.extractors import extract_uploaded_part, parse_multipart
from backend.tts_service import synthesize_batch_sync, synthesize_single_sync

BLOCKED_PREFIXES = (
    "/backend",
    "/ai_skills",
    "/data",
    "/api/index.py",
    "/server.py",
    "/.env",
    "/requirements.txt",
    "/render.yaml",
    "/vercel.json",
    "/readme.md",
)


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


class LectureAIHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def setup(self):
        super().setup()
        try:
            self.connection.settimeout(150)
        except Exception:
            pass

    def log_message(self, format, *args):
        return

    def _read_json_body(self, max_bytes=25 * 1024 * 1024):
        content_len = int(self.headers.get("Content-Length", 0))
        if content_len > max_bytes:
            return None, "Payload too large"
        raw = self.rfile.read(content_len) if content_len > 0 else b""
        if not raw:
            return {}, None
        try:
            return json.loads(raw.decode("utf-8")), None
        except Exception:
            return None, "Invalid JSON"

    def send_json(self, status_code, payload, cookies=None):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            for ck in (cookies or []):
                if ck:
                    self.send_header("Set-Cookie", ck)
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_redirect(self, location, cookies=None):
        try:
            self.send_response(302)
            self.send_header("Location", location)
            for ck in (cookies or []):
                if ck:
                    self.send_header("Set-Cookie", ck)
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        norm_path = posixpath.normpath(unquote(path)).lower()

        # Protect secrets, skills, backend source, and DB files
        if any(norm_path == bp or norm_path.startswith(bp + "/") for bp in BLOCKED_PREFIXES) or ".env" in norm_path:
            return self.send_json(403, {"error": "Access forbidden"})

        if path == "/api/health":
            return self.send_json(200, {
                "status": "ok",
                "version": 5,
                "pipelineRev": "v5.4",
                "dbEngine": "postgres" if USE_POSTGRES else "sqlite",
                "aiConfigured": bool(GEMINI_API_KEY),
                "azureTtsConfigured": bool(AZURE_SPEECH_KEY),
                "azureTtsRegion": AZURE_SPEECH_REGION if AZURE_SPEECH_KEY else "",
                "proModel": GEMINI_PRO_MODEL,
                "ttsModel": GEMINI_TTS_MODEL,
                "ttsVoice": GEMINI_TTS_VOICE,
                "googleOAuthEnabled": google_oauth_enabled(),
                "guestFreeLimit": GUEST_FREE_GENERATIONS,
                "lanIp": get_lan_ip(),
                "port": PORT,
            })

        if path == "/api/auth/me":
            actor = resolve_actor(self)
            cookies = [actor["guestCookie"]] if actor["guestCookie"] else []
            return self.send_json(200, {
                "authenticated": bool(actor["user"]),
                "user": serialize_user(actor["user"]),
                "guestQuota": actor["ipQuota"],
                "googleOAuthEnabled": google_oauth_enabled(),
                "aiConfigured": bool(GEMINI_API_KEY),
                "proModel": GEMINI_PRO_MODEL,
                "ttsVoice": GEMINI_TTS_VOICE,
            }, cookies=cookies)

        if path == "/api/auth/google/login":
            if not google_oauth_enabled():
                return self.send_redirect("/?auth_notice=google_not_configured")
            url, state_ck = build_google_oauth_redirect(self)
            return self.send_redirect(url, cookies=[state_ck])

        if path == "/api/auth/google/callback":
            qs = parse_qs(parsed.query)
            code = (qs.get("code") or [""])[0]
            state_param = (qs.get("state") or [""])[0]
            err_param = (qs.get("error") or [""])[0]
            if err_param or not code:
                return self.send_redirect("/?auth_notice=google_cancelled")
            try:
                res, err = complete_google_oauth(self, code, state_param)
                if err or not res:
                    return self.send_redirect("/?auth_notice=google_error")
                _, sess_ck, clear_state_ck = res
                return self.send_redirect("/?auth_notice=google_ok", cookies=[sess_ck, clear_state_ck])
            except Exception as e:
                print(f"[Google OAuth error] {e}")
                return self.send_redirect("/?auth_notice=google_error")

        if path == "/api/billing/packages":
            return self.send_json(200, {"packages": list(PACKAGES.values())})

        if path == "/api/billing/ledger":
            actor = resolve_actor(self)
            if not actor["user"]:
                return self.send_json(200, {"ledger": [], "credits": actor["ipQuota"]["remaining"], "guest": True})
            return self.send_json(200, {
                "ledger": get_user_ledger(actor["user"]["id"]),
                "credits": int(actor["user"]["credits"] or 0),
                "guest": False,
            })

        if path == "/api/lectures":
            actor = resolve_actor(self)
            cookies = [actor["guestCookie"]] if actor["guestCookie"] else []
            items = list_lectures_for_owner(actor["ownerKey"])
            return self.send_json(200, {"lectures": items}, cookies=cookies)

        if path.startswith("/api/lectures/"):
            actor = resolve_actor(self)
            lec_id = unquote(path.split("/api/lectures/", 1)[1]).strip()
            payload = get_lecture_for_owner(lec_id, actor["ownerKey"])
            if not payload:
                return self.send_json(404, {"error": "Лекция не найдена"})
            return self.send_json(200, {"lecture": payload})

        if path == "/api/feedback":
            rows = db_query(
                "SELECT id, tester_name, university, user_group, clarity_score, terms_score, animation_score, nps_score, comment, course_title, created_at FROM feedback ORDER BY id DESC LIMIT 100",
                fetch="all",
            )
            items = [
                {
                    "id": r["id"],
                    "testerName": r.get("tester_name") or "",
                    "university": r.get("university") or "",
                    "userGroup": r.get("user_group") or "",
                    "clarityScore": int(r.get("clarity_score") or 5),
                    "termsScore": int(r.get("terms_score") or 5),
                    "animationScore": int(r.get("animation_score") or 5),
                    "npsScore": int(r.get("nps_score") or 10),
                    "comment": r.get("comment") or "",
                    "courseTitle": r.get("course_title") or "",
                    "createdAt": r.get("created_at") or "",
                }
                for r in rows
            ]
            return self.send_json(200, {"feedback": items})

        return super().do_GET()

    def do_DELETE(self):
        path = urlparse(self.path).path
        if path.startswith("/api/lectures/"):
            actor = resolve_actor(self)
            lec_id = unquote(path.split("/api/lectures/", 1)[1]).strip()
            delete_lecture_for_owner(lec_id, actor["ownerKey"])
            return self.send_json(200, {"status": "deleted", "id": lec_id})
        return self.send_json(404, {"error": "Endpoint not found"})

    def do_POST(self):
        path = urlparse(self.path).path

        # ---- File text extraction ----
        if path == "/api/extract-text":
            content_len = int(self.headers.get("Content-Length", 0))
            if content_len > 30 * 1024 * 1024:
                return self.send_json(413, {"error": "Файл слишком большой (лимит 30 МБ)."})
            body = self.rfile.read(content_len) if content_len > 0 else b""
            parts = parse_multipart(self.headers.get("Content-Type", ""), body)
            extracted_files = []
            combined = []
            warnings = []
            for p in parts:
                fn = p["filename"] or "document.txt"
                data = p["data"]
                if not data:
                    continue
                try:
                    txt, warn = extract_uploaded_part(fn, data)
                    if warn:
                        warnings.append(warn)
                    extracted_files.append({"filename": fn, "chars": len(txt), "ok": len(txt) > 0})
                    if txt:
                        combined.append(txt)
                except Exception as err:
                    warnings.append(f"Ошибка чтения {fn}: {err}")
                    extracted_files.append({"filename": fn, "chars": 0, "ok": False})
            return self.send_json(200, {
                "files": extracted_files,
                "combinedText": "\n\n".join(combined).strip(),
                "warnings": warnings,
            })

        data, err = self._read_json_body()
        if err:
            return self.send_json(400, {"error": err})

        # ---- Auth endpoints ----
        if path == "/api/auth/register":
            actor = resolve_actor(self)
            if not check_rate_limit(f"auth:{actor['ipHash']}", max_requests=10, window_sec=60):
                return self.send_json(429, {"error": "Слишком много попыток. Подождите минуту."})
            res, reg_err = register_with_email(self, data.get("email"), data.get("password"), data.get("name"))
            if reg_err:
                return self.send_json(400, {"error": reg_err})
            user, sess_ck = res
            return self.send_json(201, {"authenticated": True, "user": serialize_user(user)}, cookies=[sess_ck])

        if path == "/api/auth/login":
            actor = resolve_actor(self)
            if not check_rate_limit(f"auth:{actor['ipHash']}", max_requests=12, window_sec=60):
                return self.send_json(429, {"error": "Слишком много попыток входа. Подождите минуту."})
            res, log_err = login_with_email(self, data.get("email"), data.get("password"))
            if log_err:
                return self.send_json(401, {"error": log_err})
            user, sess_ck = res
            return self.send_json(200, {"authenticated": True, "user": serialize_user(user)}, cookies=[sess_ck])

        if path == "/api/auth/logout":
            clr_ck = clear_session(self)
            return self.send_json(200, {"authenticated": False}, cookies=[clr_ck])

        # ---- Billing endpoints (1-click Demo Top-Up works for BOTH guests and signed-in accounts!) ----
        if path == "/api/billing/demo-topup":
            actor = resolve_actor(self)
            cookies = [actor["guestCookie"]] if actor["guestCookie"] else []
            pack_id = str(data.get("packageId") or "session_5")
            pack = PACKAGES.get(pack_id)
            if not pack:
                return self.send_json(400, {"error": "Неизвестный тарифный пакет"}, cookies=cookies)
            if actor["user"]:
                new_bal = adjust_user_credits(
                    actor["user"]["id"],
                    pack["credits"],
                    "pack_purchase_demo",
                    f"{pack['name']} (+{pack['credits']} ген., {pack['price_kzt']} ₸ · демо)",
                )
                return self.send_json(200, {
                    "status": "ok",
                    "authenticated": True,
                    "credits": new_bal,
                    "package": pack,
                    "ledger": get_user_ledger(actor["user"]["id"]),
                }, cookies=cookies)
            if not check_rate_limit(f"demo_topup:{actor['ipHash']}", max_requests=12, window_sec=3600):
                return self.send_json(429, {"error": "Слишком много демо-пополнений за час. Попробуйте позже."}, cookies=cookies)
            new_guest = add_ip_quota_credits(actor["ipHash"], pack["credits"])
            return self.send_json(200, {
                "status": "ok",
                "authenticated": False,
                "guestDemo": True,
                "credits": new_guest["remaining"],
                "guestQuota": new_guest,
                "package": pack,
                "ledger": [],
            }, cookies=cookies)

        # ---- Main v2 Generation Pipeline (4 Gemini Pro Skills + IP/User Quota + Course Cache) ----
        if path == "/api/generate":
            actor = resolve_actor(self)
            cookies = [actor["guestCookie"]] if actor["guestCookie"] else []

            if not check_rate_limit(f"gen:{actor['ipHash']}", max_requests=6, window_sec=60):
                return self.send_json(429, {"error": "Слишком частые запросы. Подождите немного и попробуйте снова."}, cookies=cookies)

            course_title = str(data.get("courseTitle") or "").strip()
            lecture_text = str(data.get("lectureText") or "").strip()
            glossary_text = str(data.get("glossaryText") or "").strip()
            output_lang = str(data.get("outputLang") or "ru").lower()[:2]
            if output_lang not in ("ru", "kk", "en"):
                output_lang = "ru"

            if len(lecture_text) < 30:
                return self.send_json(400, {"error": "Добавьте текст лекции (минимум 30 символов) или загрузите файл."}, cookies=cookies)

            content_hash = compute_content_hash(course_title, lecture_text, glossary_text, output_lang)

            # 1. Shared Course Cache check (0 credits & 0 API cost!)
            cached_course = get_course_cache(content_hash)
            if cached_course and cached_course.get("payload"):
                pkg = cached_course["payload"]
                pkg.setdefault("meta", {})["cacheHit"] = True
                lec_id = save_user_lecture(
                    actor["ownerKey"],
                    actor["user"]["id"] if actor["user"] else None,
                    actor["guestId"],
                    content_hash,
                    output_lang,
                    pkg,
                )
                pkg["lectureId"] = lec_id
                return self.send_json(200, {
                    "package": pkg,
                    "cacheHit": True,
                    "quota": {
                        "authenticated": bool(actor["user"]),
                        "credits": int(actor["user"]["credits"]) if actor["user"] else actor["ipQuota"]["remaining"],
                        "guestQuota": actor["ipQuota"],
                    },
                }, cookies=cookies)

            # 2. Enforce Server Quota (User credits OR Guest IP quota = 5 free)
            user = actor["user"]
            if user:
                if int(user.get("credits") or 0) <= 0:
                    return self.send_json(402, {
                        "error": "Генерации на вашем аккаунте закончились. Выберите пакет генераций, чтобы продолжить.",
                        "quotaExceeded": True,
                        "needsTopup": True,
                    }, cookies=cookies)
            else:
                if actor["ipQuota"]["remaining"] <= 0:
                    return self.send_json(402, {
                        "error": f"Бесплатный гостевой лимит ({GUEST_FREE_GENERATIONS} генераций с этого IP) исчерпан. Войдите через Google или Email — вы получите личный аккаунт и доступ к пакетам.",
                        "quotaExceeded": True,
                        "loginRequired": True,
                    }, cookies=cookies)

            # 3. Execute 4-Skill Gemini Pro Pipeline
            try:
                pkg = generate_study_package_sync(course_title, lecture_text, glossary_text, output_lang)
            except Exception as gen_err:
                err_msg = str(gen_err).strip() or type(gen_err).__name__
                print(f"[Generate error] {err_msg}")
                return self.send_json(502, {"error": f"Ошибка генерации ИИ: {err_msg}"}, cookies=cookies)

            # 4. Charge quota ONLY after successful generation
            new_guest_quota = actor["ipQuota"]
            new_credits = 0
            if user:
                new_credits = adjust_user_credits(
                    user["id"],
                    -1,
                    "lecture_generation",
                    f"{pkg.get('courseTitle', 'Лекция')[:100]} ({pkg.get('meta', {}).get('tokensTotal', 0)} ток.)",
                )
                if new_credits is None:
                    new_credits = 0
            else:
                new_guest_quota = increment_ip_quota(actor["ipHash"])
                new_credits = new_guest_quota["remaining"]

            # 5. Persist in shared course_cache (if generated by real Gemini Pro/v4/v5) and user's personal history
            meta = pkg.get("meta") or {}
            if meta.get("engineMode") in ("gemini_pro_skills", "gemini_v4_svg_skills", "gemini_v5_scene_graph"):
                save_course_cache(
                    content_hash,
                    pkg.get("courseTitle") or course_title,
                    output_lang,
                    meta.get("modelUsed") or GEMINI_PRO_MODEL,
                    meta.get("tokensInput") or 0,
                    meta.get("tokensOutput") or 0,
                    meta.get("tokensTotal") or 0,
                    pkg,
                )

            lec_id = save_user_lecture(
                actor["ownerKey"],
                user["id"] if user else None,
                actor["guestId"],
                content_hash,
                output_lang,
                pkg,
            )
            pkg["lectureId"] = lec_id

            return self.send_json(200, {
                "package": pkg,
                "cacheHit": False,
                "quota": {
                    "authenticated": bool(user),
                    "credits": new_credits,
                    "guestQuota": new_guest_quota,
                },
            }, cookies=cookies)

        # ---- Free Anti-Spam Quiz Regeneration (Skill 04 Flash, 0 credits, updates owner lecture only) ----
        if path == "/api/quiz/regenerate":
            actor = resolve_actor(self)
            cookies = [actor["guestCookie"]] if actor["guestCookie"] else []

            if not check_rate_limit(f"quiz_regen_min:{actor['ipHash']}", max_requests=5, window_sec=60):
                return self.send_json(429, {"error": "Слишком частые запросы на обновление теста. Подождите минуту."}, cookies=cookies)
            if not check_rate_limit(f"quiz_regen_hr:{actor['ipHash']}", max_requests=20, window_sec=3600):
                return self.send_json(429, {"error": "Достигнут часовой лимит обновления вопросов (20/час). Попробуйте позже."}, cookies=cookies)

            lec_id = str(data.get("lectureId") or "").strip()
            exclude_qs = data.get("excludeQuestions") if isinstance(data.get("excludeQuestions"), list) else []
            try:
                seed = int(data.get("seed") or 1)
            except Exception:
                seed = 1

            pkg = get_lecture_for_owner(lec_id, actor["ownerKey"]) if lec_id else None
            owned_in_db = pkg is not None
            if not isinstance(pkg, dict):
                raw_notes = data.get("notes") if isinstance(data.get("notes"), dict) else {}
                raw_gloss = data.get("glossary") if isinstance(data.get("glossary"), list) else []
                raw_scenes = data.get("scenes") if isinstance(data.get("scenes"), list) else []
                if not raw_notes.get("sections") and not raw_gloss:
                    return self.send_json(400, {"error": "Недостаточно данных лекции для составления новых вопросов."}, cookies=cookies)
                pkg = {
                    "courseTitle": str(data.get("courseTitle") or "Лекция")[:200],
                    "outputLang": str(data.get("outputLang") or "ru").lower()[:2],
                    "notes": raw_notes,
                    "glossary": raw_gloss[:12],
                    "scenes": [{"id": s.get("id"), "sectionId": s.get("sectionId")} for s in raw_scenes[:8] if isinstance(s, dict)],
                }

            try:
                new_quiz, model_used = regenerate_quiz_sync(pkg, exclude_questions=exclude_qs, seed=seed)
            except Exception as err:
                print(f"[Quiz regenerate error] {err}")
                return self.send_json(502, {"error": f"Не удалось составить новые вопросы: {err}"}, cookies=cookies)

            if not new_quiz:
                return self.send_json(502, {"error": "Не удалось сформировать новые вопросы по материалу."}, cookies=cookies)

            if owned_in_db and lec_id:
                pkg["quiz"] = new_quiz
                update_lecture_payload_for_owner(lec_id, actor["ownerKey"], pkg)

            return self.send_json(200, {
                "quiz": new_quiz,
                "count": len(new_quiz),
                "modelUsed": model_used,
            }, cookies=cookies)

        # ---- Parallel Full-Batch Native Gemini TTS (ALL scenes at once -> ZERO pauses mid-video!) ----
        if path == "/api/tts/batch":
            scenes = data.get("scenes")
            lang = str(data.get("lang") or "ru").lower()[:2]
            if not isinstance(scenes, list) or not scenes:
                return self.send_json(400, {"error": "scenes must be a non-empty array"})
            try:
                results, total_tts_tokens = synthesize_batch_sync(scenes[:12], lang)
                return self.send_json(200, {
                    "scenes": results,
                    "ttsTokens": total_tts_tokens,
                    "voice": GEMINI_TTS_VOICE,
                })
            except Exception as err:
                print(f"[TTS batch error] {err}")
                return self.send_json(502, {"error": f"Ошибка озвучки: {err}"})

        # ---- Single-scene TTS endpoint ----
        if path == "/api/tts":
            raw_text = str(data.get("text") or "").strip()
            lang = str(data.get("lang") or "ru").lower()[:2]
            beats = data.get("beats") if isinstance(data.get("beats"), list) else None
            force_provider = str(data.get("provider") or "").strip() or None
            if not raw_text:
                return self.send_json(400, {"error": "Empty text"})
            try:
                res = synthesize_single_sync(raw_text, lang, beats, force_provider=force_provider)
            except Exception as err:
                return self.send_json(502, {"error": f"TTS failed: {err}"})

            timings_payload = json.dumps(
                {"words": (res.get("words") or [])[:240], "beats": res.get("beats"), "durationSec": res.get("durationSec")},
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")
            timings_b64 = base64.b64encode(timings_payload).decode("ascii")
            try:
                self.send_response(200)
                self.send_header("Content-Type", res.get("mimeType") or "audio/wav")
                self.send_header("Content-Length", str(len(res["audio"])))
                self.send_header("Cache-Control", "public, max-age=604800, immutable")
                self.send_header("X-TTS-Provider", res.get("provider") or "gemini_tts")
                self.send_header("X-TTS-Timings", timings_b64)
                self.end_headers()
                self.wfile.write(res["audio"])
            except (BrokenPipeError, ConnectionResetError):
                pass
            return

        # ---- Feedback endpoint (preserved for KT4 testing) ----
        if path == "/api/feedback":
            try:
                def clamp_i(v, lo, hi, d):
                    try:
                        return max(lo, min(hi, int(v)))
                    except Exception:
                        return d
                db_execute(
                    """
                    INSERT INTO feedback (tester_name, university, user_group, clarity_score, terms_score, animation_score, nps_score, comment, course_title, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(data.get("testerName") or "Студент")[:120],
                        str(data.get("university") or "Вуз РК")[:120],
                        str(data.get("userGroup") or "Студент")[:120],
                        clamp_i(data.get("clarityScore"), 1, 5, 5),
                        clamp_i(data.get("termsScore"), 1, 5, 5),
                        clamp_i(data.get("animationScore"), 1, 5, 5),
                        clamp_i(data.get("npsScore"), 0, 10, 10),
                        str(data.get("comment") or "")[:1000],
                        str(data.get("courseTitle") or "Lecture AI")[:240],
                        utc_now_iso(),
                    ),
                )
                return self.send_json(201, {"status": "ok"})
            except Exception as e:
                return self.send_json(400, {"error": str(e)})

        return self.send_json(404, {"error": "Endpoint not found"})


if __name__ == "__main__":
    init_db()
    http.server.ThreadingHTTPServer.allow_reuse_address = True
    http.server.ThreadingHTTPServer.daemon_threads = True
    with http.server.ThreadingHTTPServer(("", PORT), LectureAIHandler) as httpd:
        lan_ip = get_lan_ip()
        db_mode = "PostgreSQL" if USE_POSTGRES else "SQLite (local)"
        ai_mode = f"Gemini Pro ({GEMINI_PRO_MODEL}) + Gemini TTS ({GEMINI_TTS_VOICE})" if GEMINI_API_KEY else "Local Demo Fallback (укажите GEMINI_API_KEY в .env)"
        print(f"Lecture AI v2 запущен: http://localhost:{PORT} | DB: {db_mode} | AI: {ai_mode}")
        if lan_ip != "127.0.0.1":
            print(f"Вход с телефона (Wi-Fi): http://{lan_ip}:{PORT}")
        httpd.serve_forever()
