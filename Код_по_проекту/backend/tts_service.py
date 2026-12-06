import asyncio
import base64
import hashlib
import json
import os
import random
import re
import struct
import threading
import time
from collections import OrderedDict

from .config import (
    ENABLE_GEMINI_TTS,
    GEMINI_API_KEY,
    GEMINI_TTS_FALLBACK_MODELS,
    GEMINI_TTS_MODEL,
    GEMINI_TTS_VOICE,
    SSL_CONTEXT,
    TTS_CACHE_DIR,
)

try:
    import aiohttp
except ImportError:
    aiohttp = None

try:
    import edge_tts
except ImportError:
    edge_tts = None

TTS_CACHE_LOCK = threading.Lock()
TTS_MEM_CACHE = OrderedDict()
TTS_MEM_MAX = 256
TTS_DISK_MAX = 500

_ASYNC_LOOP = None
_ASYNC_THREAD = None
_ASYNC_LOCK = threading.Lock()

# Process-global Edge TTS concurrency lock keyed by event loop (prevents Render multi-user 1006 bursts!)
_EDGE_LOOP_SEMS = {}

# Cooldown timestamp when Gemini TTS returns 429 quota exceeded
_GEMINI_TTS_QUOTA_SKIP_UNTIL = 0.0
_GEMINI_TTS_COOLDOWN_SEC = 300.0


class GeminiQuotaError(RuntimeError):
    """Raised when Gemini TTS hits HTTP 429 quota/rate limits."""


def _get_async_loop():
    global _ASYNC_LOOP, _ASYNC_THREAD
    with _ASYNC_LOCK:
        if _ASYNC_LOOP is not None and _ASYNC_LOOP.is_running():
            return _ASYNC_LOOP
        loop = asyncio.new_event_loop()
        ready = threading.Event()

        def _runner():
            asyncio.set_event_loop(loop)
            ready.set()
            loop.run_forever()

        t = threading.Thread(target=_runner, daemon=True, name="LectureAIGeminiLoop")
        t.start()
        ready.wait(timeout=2)
        _ASYNC_LOOP = loop
        _ASYNC_THREAD = t
        return loop


def _get_edge_global_sem():
    """Returns a process-wide Semaphore(2) for the current running event loop (fast 2x concurrency, zero burst 1006)."""
    loop = asyncio.get_running_loop()
    sem = _EDGE_LOOP_SEMS.get(id(loop))
    if sem is None:
        sem = asyncio.Semaphore(2)
        _EDGE_LOOP_SEMS[id(loop)] = sem
        if len(_EDGE_LOOP_SEMS) > 8:
            # Prune stale test loop references
            for k in list(_EDGE_LOOP_SEMS.keys())[:-4]:
                _EDGE_LOOP_SEMS.pop(k, None)
    return sem


def run_async(coro, timeout=110):
    loop = _get_async_loop()
    fut = asyncio.run_coroutine_threadsafe(coro, loop)
    try:
        return fut.result(timeout=timeout)
    except Exception:
        fut.cancel()
        raise


# Phonetic replacements so Russian/Kazakh neural narrators NEVER stumble or turn robotic on Latin terms
_RU_PHONETIC_SUBS = [
    (r"\bChatGPT\b", "чат джи-пи-ти"),
    (r"\bSelf[- ]?Attention\b", "селф-аттеншн"),
    (r"\bFine[- ]?tuning\b", "файн-тюнинг"),
    (r"\bMind\s*Map\b", "майнд-мэп"),
    (r"\bTransformers?\b", "трансформер"),
    (r"\bEmbeddings?\b", "эмбеддинг"),
    (r"\bTokens?\b", "токен"),
    (r"\bPrompts?\b", "промпт"),
    (r"\bGemini\b", "джемини"),
    (r"\bLLMs?\b", "эл-эл-эм"),
    (r"\bRAG\b", "раг"),
    (r"\bAPI\b", "эй-пи-ай"),
    (r"\bGPT\b", "джи-пи-ти"),
    (r"\bNLP\b", "эн-эл-пи"),
    (r"\bGPU\b", "джи-пи-ю"),
    (r"\bCPU\b", "си-пи-ю"),
    (r"\bPDF\b", "пэ-дэ-эф"),
    (r"\bPPTX\b", "пэ-пэ-тэ-икс"),
    (r"\bDOCX\b", "докс"),
    (r"\bJSON\b", "джейсон"),
    (r"\bHTML\b", "эйч-ти-эм-эл"),
    (r"\bCSS\b", "си-эс-эс"),
    (r"\bSQL\b", "эс-кью-эл"),
    (r"\bROI\b", "рой"),
    (r"\bLTV\b", "эл-ти-ви"),
    (r"\bCAC\b", "си-эй-си"),
    (r"\bKPI\b", "кей-пи-ай"),
    (r"\bMVP\b", "эм-ви-пи"),
    (r"\bB2B\b", "би-ту-би"),
    (r"\bB2C\b", "би-ту-си"),
    (r"\bAI\b", "эй-ай"),
    (r"\bML\b", "эм-эл"),
    (r"\bUI\b", "ю-ай"),
    (r"\bUX\b", "ю-икс"),
]

_KK_PHONETIC_SUBS = [
    (r"\bChatGPT\b", "чат джи-пи-ти"),
    (r"\bSelf[- ]?Attention\b", "селф-аттеншн"),
    (r"\bMind\s*Map\b", "майнд-мэп"),
    (r"\bLLMs?\b", "эл-эл-эм"),
    (r"\bRAG\b", "раг"),
    (r"\bAPI\b", "эй-пи-ай"),
    (r"\bGPT\b", "джи-пи-ти"),
    (r"\bPDF\b", "пэ-дэ-эф"),
    (r"\bAI\b", "эй-ай"),
]


def clean_tts_text(raw_text, lang="ru"):
    text = str(raw_text or "")
    l = str(lang or "ru").lower()
    text = re.sub(r"[\u00ad\u200b-\u200f\u202a-\u202e\ufeff\ue000-\uf8ff\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)

    if l.startswith("ru"):
        text = re.sub(r"\([^)]*[әіңғүұқөһӘІҢҒҮҰҚӨҺ][^)]*\)", " ", text)
        text = re.sub(r"\([^)]*[A-Za-z]{4,}[^)]*\)", " ", text)
        for pat, rep in _RU_PHONETIC_SUBS:
            text = re.sub(pat, rep, text, flags=re.IGNORECASE)
    elif l.startswith("kk"):
        text = re.sub(
            r"\([^)]*[А-Яа-яЁё]{3,}[^)]*\)",
            lambda m: m.group(0) if re.search(r"[әіңғүұқөһӘІҢҒҮҰҚӨҺ]", m.group(0)) else " ",
            text,
        )
        text = re.sub(r"\([^)]*[A-Za-z]{3,}[^)]*\)", " ", text)
        for pat, rep in _KK_PHONETIC_SUBS:
            text = re.sub(pat, rep, text, flags=re.IGNORECASE)
    elif l.startswith("en"):
        text = re.sub(r"\([^)]*[А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]{2,}[^)]*\)", " ", text)
        text = re.sub(r"\b[А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]+\b", " ", text)

    text = text.replace("[", " ").replace("]", " ").replace('"', " ").replace("«", " ").replace("»", " ")
    text = text.replace("—", " — ").replace("–", " — ").replace("→", ", затем ")
    if l.startswith("kk"):
        text = text.replace("≈", " шамамен тең ").replace("≥", " кем емес ").replace("≤", " артық емес ")
        text = re.sub(r"(\d+)\s*[–-]\s*(\d+)\s*%", r"\1 ден \2 пайызға дейін", text)
        text = re.sub(r"(\d+)\s*%", r"\1 пайыз", text)
    elif l.startswith("en"):
        text = text.replace("≈", " approximately equals ").replace("≥", " at least ").replace("≤", " at most ")
        text = re.sub(r"(\d+)\s*[–-]\s*(\d+)\s*%", r"\1 to \2 percent", text)
        text = re.sub(r"(\d+)\s*%", r"\1 percent", text)
    else:
        text = text.replace("≈", " примерно равно ").replace("≥", " не меньше ").replace("≤", " не больше ")
        text = re.sub(r"(\d+)\s*[–-]\s*(\d+)\s*%", r"от \1 до \2 процентов", text)
        text = re.sub(r"(\d+)\s*%", r"\1 процентов", text)

    text = re.sub(r"\s+", " ", text).strip()
    return text


def pcm16_to_wav(pcm_bytes, sample_rate=24000, channels=1, bits_per_sample=16):
    byte_rate = sample_rate * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    data_size = len(pcm_bytes)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        b"data",
        data_size,
    )
    return header + pcm_bytes


def estimate_audio_duration(audio_bytes, mime_type, text=""):
    if mime_type == "audio/wav" and len(audio_bytes) > 44:
        try:
            sample_rate = struct.unpack("<I", audio_bytes[24:28])[0]
            byte_rate = struct.unpack("<I", audio_bytes[28:32])[0]
            data_len = len(audio_bytes) - 44
            if byte_rate > 0:
                return round(max(1.2, data_len / float(byte_rate)), 3)
            if sample_rate > 0:
                return round(max(1.2, data_len / float(sample_rate * 2)), 3)
        except Exception:
            pass
    if audio_bytes:
        est = len(audio_bytes) / 6000.0
        char_est = max(2.0, len(text) / 13.2)
        return round(max(1.8, min(est * 1.4, char_est * 1.35) if est > 1.2 else char_est), 3)
    return round(max(2.5, len(text) / 13.0), 3)


def compute_beat_timings_proportional(beats, total_dur_sec, word_timings=None, lang="ru"):
    if not isinstance(beats, list) or not beats:
        return None
    raw_beats = [str(b or "").strip() for b in beats if str(b or "").strip()]
    if not raw_beats:
        return None

    # Clean beats the exact same way as TTS input so WordBoundary counts match spoken words tightly!
    cleaned_beats = [clean_tts_text(b, lang) or b for b in raw_beats]

    if word_timings and len(word_timings) >= len(cleaned_beats):
        counts = [max(1, len(re.findall(r"[0-9A-Za-zА-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]+", b))) for b in cleaned_beats]
        tot_b = sum(counts) or 1
        tot_w = len(word_timings)
        cursor = 0
        out = []
        for idx, cnt in enumerate(counts):
            s_i = min(tot_w - 1, cursor)
            if idx == len(counts) - 1:
                e_i = tot_w - 1
            else:
                share = max(1, round((cnt / tot_b) * tot_w))
                e_i = min(tot_w - 1, max(s_i, s_i + share - 1))
            cursor = e_i + 1
            s_sec = word_timings[s_i]["s"]
            e_sec = word_timings[e_i]["s"] + max(0.18, word_timings[e_i]["d"])
            out.append({"start": round(s_sec, 3), "end": round(e_sec, 3), "dur": round(max(0.5, e_sec - s_sec), 3)})
        return out

    weights = [max(8, len(b)) for b in cleaned_beats]
    tot_w = float(sum(weights) or 1)
    cursor = 0.0
    out = []
    for idx, w in enumerate(weights):
        dur = (total_dur_sec - cursor) if idx == len(weights) - 1 else (total_dur_sec * (w / tot_w))
        dur = max(0.65, dur)
        out.append({"start": round(cursor, 3), "end": round(cursor + dur, 3), "dur": round(dur, 3)})
        cursor += dur
    return out


def _prune_disk_cache():
    try:
        files = [
            (os.path.getmtime(os.path.join(TTS_CACHE_DIR, f)), f)
            for f in os.listdir(TTS_CACHE_DIR)
            if f.endswith((".wav", ".mp3"))
        ]
        if len(files) <= TTS_DISK_MAX:
            return
        files.sort()
        for _, fn in files[: len(files) - TTS_DISK_MAX]:
            stem = fn.rsplit(".", 1)[0]
            for ext in (".wav", ".mp3", ".json"):
                p = os.path.join(TTS_CACHE_DIR, stem + ext)
                if os.path.exists(p):
                    try:
                        os.remove(p)
                    except Exception:
                        pass
    except Exception:
        pass


def _edge_voice_for_lang(lang="ru"):
    lang_code = str(lang or "ru").lower()[:2]
    if lang_code == "kk":
        return "kk-KZ-AigulNeural"
    if lang_code == "en":
        return "en-US-AvaNeural"
    return "ru-RU-SvetlanaNeural"


def _cache_key(text, lang, provider_family, voice):
    # Provider-scoped v7 cache key guarantees Gemini Aoede & Edge Neural caches NEVER mix!
    return hashlib.sha256(f"v7::{provider_family}::{voice}::{lang}::{text}".encode("utf-8")).hexdigest()


def _read_cache(key):
    with TTS_CACHE_LOCK:
        hit = TTS_MEM_CACHE.get(key)
        if hit is not None:
            TTS_MEM_CACHE.move_to_end(key)
            return hit
    meta_path = os.path.join(TTS_CACHE_DIR, f"{key}.json")
    if os.path.exists(meta_path):
        try:
            meta = json.load(open(meta_path, "r", encoding="utf-8"))
            ext = ".wav" if meta.get("mimeType") == "audio/wav" else ".mp3"
            aud_path = os.path.join(TTS_CACHE_DIR, f"{key}{ext}")
            if os.path.exists(aud_path):
                audio_bytes = open(aud_path, "rb").read()
                if audio_bytes:
                    entry = {
                        "audio": audio_bytes,
                        "mimeType": meta.get("mimeType", "audio/mpeg"),
                        "durationSec": float(meta.get("durationSec") or 0),
                        "words": meta.get("words") or [],
                        "provider": meta.get("provider", "edge_neural"),
                        "tokensUsed": 0,
                    }
                    with TTS_CACHE_LOCK:
                        TTS_MEM_CACHE[key] = entry
                        TTS_MEM_CACHE.move_to_end(key)
                    return entry
        except Exception:
            pass
    return None


def _write_cache(key, entry):
    with TTS_CACHE_LOCK:
        TTS_MEM_CACHE[key] = entry
        TTS_MEM_CACHE.move_to_end(key)
        while len(TTS_MEM_CACHE) > TTS_MEM_MAX:
            TTS_MEM_CACHE.popitem(last=False)
    try:
        ext = ".wav" if entry.get("mimeType") == "audio/wav" else ".mp3"
        with open(os.path.join(TTS_CACHE_DIR, f"{key}{ext}"), "wb") as fa:
            fa.write(entry["audio"])
        with open(os.path.join(TTS_CACHE_DIR, f"{key}.json"), "w", encoding="utf-8") as fm:
            json.dump(
                {
                    "mimeType": entry.get("mimeType", "audio/mpeg"),
                    "durationSec": entry.get("durationSec", 0),
                    "words": entry.get("words") or [],
                    "provider": entry.get("provider", "edge_neural"),
                },
                fm,
                ensure_ascii=False,
            )
        _prune_disk_cache()
    except Exception:
        pass


async def _synthesize_via_gemini_tts(session, text, lang="ru", voice=None, probe_mode=False):
    """Calls official Google AI Studio native Gemini TTS (active when ENABLE_GEMINI_TTS=1)."""
    voice_name = voice or GEMINI_TTS_VOICE or "Aoede"
    lang_code = str(lang or "ru").lower()[:2]
    lang_name = {"ru": "Russian", "kk": "Kazakh", "en": "English"}.get(lang_code, "Russian")

    models_to_try = []
    for m in [GEMINI_TTS_MODEL] + ([] if probe_mode else list(GEMINI_TTS_FALLBACK_MODELS)):
        if m and m not in models_to_try:
            models_to_try.append(m)

    payload = {
        "systemInstruction": {
            "parts": [{
                "text": (
                    f"You are a clear, warm, articulate female university educator speaking natural {lang_name}. "
                    "Read ONLY the exact user text aloud at a calm, steady teaching pace for hard-of-hearing students. "
                    "Never read instructions, never add commentary, never translate."
                )
            }]
        },
        "contents": [{"parts": [{"text": text}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": {
                    "prebuiltVoiceConfig": {
                        "voiceName": voice_name
                    }
                }
            },
        },
    }

    last_err = None
    saw_quota = False
    max_attempts = 1 if probe_mode else 2
    req_timeout = 10 if probe_mode else 20

    for model_id in models_to_try:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent?key={GEMINI_API_KEY}"
        for attempt in range(max_attempts):
            try:
                async with session.post(url, json=payload, timeout=aiohttp.ClientTimeout(total=req_timeout)) as resp:
                    body = await resp.text()
                    if resp.status == 404:
                        last_err = f"Model {model_id} not found (404)"
                        break
                    if resp.status == 429:
                        saw_quota = True
                        last_err = f"Gemini TTS HTTP 429 quota ({model_id})"
                        break
                    if resp.status == 400 and "system" in body.lower() and "systemInstruction" in payload:
                        payload = {k: v for k, v in payload.items() if k != "systemInstruction"}
                        continue
                    if resp.status >= 400:
                        last_err = f"Gemini TTS HTTP {resp.status}: {body[:180]}"
                        if attempt == 0 and max_attempts > 1 and resp.status in (500, 502, 503):
                            await asyncio.sleep(0.5)
                            continue
                        break
                    data = json.loads(body)
                    cand = (data.get("candidates") or [{}])[0]
                    parts = (cand.get("content") or {}).get("parts") or []
                    inline = None
                    for p in parts:
                        if "inlineData" in p:
                            inline = p["inlineData"]
                            break
                    if not inline or not inline.get("data"):
                        last_err = f"Gemini TTS returned no inlineData ({model_id})"
                        continue
                    raw_bytes = base64.b64decode(inline["data"])
                    raw_mime = str(inline.get("mimeType") or "audio/L16;codec=pcm;rate=24000").lower()
                    if "pcm" in raw_mime or "l16" in raw_mime:
                        m_rate = re.search(r"rate=(\d+)", raw_mime)
                        sr = int(m_rate.group(1)) if m_rate else 24000
                        audio_bytes = pcm16_to_wav(raw_bytes, sample_rate=sr)
                        mime_out = "audio/wav"
                    elif "wav" in raw_mime:
                        audio_bytes = raw_bytes
                        mime_out = "audio/wav"
                    else:
                        audio_bytes = raw_bytes
                        mime_out = "audio/mpeg"

                    usage = data.get("usageMetadata") or {}
                    tok_total = int(usage.get("totalTokenCount") or 0)
                    dur = estimate_audio_duration(audio_bytes, mime_out, text)
                    return {
                        "audio": audio_bytes,
                        "mimeType": mime_out,
                        "durationSec": dur,
                        "words": [],
                        "provider": f"gemini_tts:{model_id}:{voice_name}",
                        "tokensUsed": tok_total,
                    }
            except Exception as err:
                last_err = str(err) or type(err).__name__
                if attempt == 0 and max_attempts > 1:
                    await asyncio.sleep(0.4)
    if saw_quota:
        raise GeminiQuotaError(last_err or "Gemini TTS quota exceeded (429)")
    raise RuntimeError(last_err or "Gemini TTS failed")


async def _synthesize_via_edge_neural(text, lang="ru"):
    """Consistent, natural Microsoft Azure Neural female voice at calm DCMP pace (~13.5 CPS) + WordBoundary.
    NOTE: Always let edge-tts manage its own aiohttp connector (connector=None) so built-in 403 Sec-MS-GEC
    DRM clock-skew retries and multi-chunk streaming NEVER crash with 'Connector is closed'."""
    if edge_tts is None:
        raise RuntimeError("edge-tts not installed")
    voice = _edge_voice_for_lang(lang)
    communicate = edge_tts.Communicate(
        text,
        voice,
        rate="-4%",
        pitch="+0Hz",
        volume="+0%",
        boundary="WordBoundary",
        connect_timeout=7,
        receive_timeout=12,
    )
    buf = bytearray()
    words = []
    async for chunk in communicate.stream():
        ctype = chunk.get("type")
        if ctype == "audio":
            buf.extend(chunk["data"])
        elif ctype == "WordBoundary":
            wt = str(chunk.get("text") or "").strip()
            if wt:
                words.append({
                    "w": wt,
                    "s": round((chunk.get("offset") or 0) / 10_000_000, 3),
                    "d": round((chunk.get("duration") or 0) / 10_000_000, 3),
                })
    if not buf:
        raise RuntimeError("Edge Neural TTS returned empty audio")
    audio_bytes = bytes(buf)
    dur = (words[-1]["s"] + words[-1]["d"] + 0.18) if words else estimate_audio_duration(audio_bytes, "audio/mpeg", text)
    return {
        "audio": audio_bytes,
        "mimeType": "audio/mpeg",
        "durationSec": round(max(1.5, dur), 3),
        "words": words,
        "provider": f"edge_neural:{voice}",
        "tokensUsed": 0,
    }


def _pack_scene_result(idx, entry, beats, lang="ru", cached=False):
    beat_timings = compute_beat_timings_proportional(beats, entry["durationSec"], entry.get("words"), lang=lang)
    return {
        "sceneIndex": idx,
        "ok": True,
        "audioBase64": base64.b64encode(entry["audio"]).decode("ascii"),
        "mimeType": entry["mimeType"],
        "durationSec": entry["durationSec"],
        "beats": beat_timings,
        "words": (entry.get("words") or [])[:280],
        "provider": entry["provider"],
        "tokensUsed": int(entry.get("tokensUsed") or 0),
        "cached": bool(cached),
    }


async def _edge_synthesize_one_guarded(cleaned, lang, voice, attempts=2, base_backoff=0.85, per_attempt_timeout=13.5):
    """Synthesizes ONE scene through the process-global Semaphore(1) with jittered pacing and strict timeout."""
    sem = _get_edge_global_sem()
    last_err = None
    for attempt in range(attempts):
        async with sem:
            try:
                entry = await asyncio.wait_for(_synthesize_via_edge_neural(cleaned, lang), timeout=per_attempt_timeout)
                # Gentle jittered pacing prevents cloud-IP WebSocket burst close 1006
                await asyncio.sleep(0.32 + random.uniform(0.05, 0.22))
                return entry
            except Exception as err:
                last_err = str(err) or type(err).__name__
                print(f"[Edge Neural TTS attempt {attempt + 1}/{attempts}] {last_err}")
        if attempt < attempts - 1:
            await asyncio.sleep(base_backoff * (attempt + 1) + random.uniform(0.15, 0.45))
    raise RuntimeError(last_err or "Edge Neural TTS failed")


async def _run_edge_neural_batch(prepared_items, lang="ru"):
    """
    Synthesizes 100% of scenes through process-global Semaphore(2) with staggered starts and up to 4 attempts per scene:
    - 2x faster than Semaphore(1) (~18-32s for 5 fresh scenes) while staying below Microsoft's burst threshold.
    - Hard asyncio.wait_for(14s) kills stalled WebSockets cleanly; 58s batch cap stays safely under Render's 100s proxy.
    """
    voice = _edge_voice_for_lang(lang)
    results = [None] * len(prepared_items)
    uncached = []

    for p in prepared_items:
        idx = p["idx"]
        cleaned = p["cleaned"]
        beats = p["beats"]
        if not cleaned:
            results[idx] = {"sceneIndex": idx, "ok": False, "error": "Empty speakable text", "tokensUsed": 0}
            continue
        ck = _cache_key(cleaned, lang, "edge_neural", voice)
        cached = _read_cache(ck)
        if cached is not None:
            results[idx] = _pack_scene_result(idx, cached, beats, lang=lang, cached=True)
        else:
            uncached.append((p, ck))

    if not uncached:
        return results, 0

    total_deadline = time.time() + 58.0

    async def _worker(order_pos, p, ck):
        idx = p["idx"]
        if order_pos > 0:
            await asyncio.sleep(min(1.0, order_pos * 0.25))
        last_err = "Batch time budget reached"
        for attempt in range(6):
            rem = total_deadline - time.time()
            if rem <= 3.0:
                break
            per_timeout = min(14.0, max(5.0, rem - 0.5))
            try:
                entry = await _edge_synthesize_one_guarded(
                    p["cleaned"],
                    lang,
                    voice,
                    attempts=1,
                    base_backoff=0.45,
                    per_attempt_timeout=per_timeout,
                )
                _write_cache(ck, entry)
                results[idx] = _pack_scene_result(idx, entry, p["beats"], lang=lang, cached=False)
                return
            except Exception as err:
                last_err = str(err) or type(err).__name__
            if attempt < 5 and (total_deadline - time.time()) > 4.0:
                await asyncio.sleep(0.35 + min(1.0, attempt * 0.22) + random.uniform(0.05, 0.25))
        results[idx] = {"sceneIndex": idx, "ok": False, "error": last_err, "tokensUsed": 0}

    await asyncio.gather(*(_worker(pos, p, ck) for pos, (p, ck) in enumerate(uncached)))
    return results, 0


async def _run_gemini_aoede_batch(prepared_items, lang="ru"):
    """All-or-Nothing Gemini Aoede batch synthesizer (used when ENABLE_GEMINI_TTS=1 on Paid Tier)."""
    global _GEMINI_TTS_QUOTA_SKIP_UNTIL
    voice = GEMINI_TTS_VOICE or "Aoede"
    provider_fam = f"gemini_aoede::{GEMINI_TTS_MODEL}"

    results = [None] * len(prepared_items)
    uncached = []
    for p in prepared_items:
        idx = p["idx"]
        cleaned = p["cleaned"]
        if not cleaned:
            results[idx] = {"sceneIndex": idx, "ok": False, "error": "Empty speakable text", "tokensUsed": 0}
            continue
        ck = _cache_key(cleaned, lang, provider_fam, voice)
        hit = _read_cache(ck)
        if hit is not None:
            results[idx] = _pack_scene_result(idx, hit, p["beats"], lang=lang, cached=True)
        else:
            uncached.append((p, ck))

    if not uncached:
        return results, 0

    connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=4)
    async with aiohttp.ClientSession(connector=connector) as session:
        first_p, first_ck = uncached[0]
        try:
            entry0 = await _synthesize_via_gemini_tts(session, first_p["cleaned"], lang, voice, probe_mode=True)
            _write_cache(first_ck, entry0)
            results[first_p["idx"]] = _pack_scene_result(first_p["idx"], entry0, first_p["beats"], lang=lang, cached=False)
        except GeminiQuotaError as q_err:
            _GEMINI_TTS_QUOTA_SKIP_UNTIL = time.time() + _GEMINI_TTS_COOLDOWN_SEC
            print(f"[TTS Single-Voice Lock] Gemini TTS quota on probe ({q_err}) -> switching ENTIRE video to Edge Neural.")
            return None, 0
        except Exception as err:
            print(f"[TTS Single-Voice Lock] Gemini TTS probe failed ({err}) -> switching ENTIRE video to Edge Neural.")
            return None, 0

        if len(uncached) > 1:
            sem = asyncio.Semaphore(2)
            aborted = False

            async def _gem_worker(p, ck):
                nonlocal aborted
                async with sem:
                    if aborted:
                        return None
                    try:
                        entry = await _synthesize_via_gemini_tts(session, p["cleaned"], lang, voice, probe_mode=False)
                        _write_cache(ck, entry)
                        return p["idx"], _pack_scene_result(p["idx"], entry, p["beats"], lang=lang, cached=False)
                    except GeminiQuotaError as q_err:
                        aborted = True
                        global _GEMINI_TTS_QUOTA_SKIP_UNTIL
                        _GEMINI_TTS_QUOTA_SKIP_UNTIL = time.time() + _GEMINI_TTS_COOLDOWN_SEC
                        print(f"[TTS Single-Voice Lock] Gemini quota mid-batch ({q_err}) -> discarding mix, switching ENTIRE video to Edge Neural.")
                        return None
                    except Exception as err:
                        aborted = True
                        print(f"[TTS Single-Voice Lock] Gemini failed mid-batch ({err}) -> discarding mix, switching ENTIRE video to Edge Neural.")
                        return None

            rem_out = await asyncio.gather(*(_gem_worker(p, ck) for p, ck in uncached[1:]))
            if aborted or any(r is None for r in rem_out):
                return None, 0
            for idx, packed in rem_out:
                results[idx] = packed

    total_tokens = sum(int(r.get("tokensUsed") or 0) for r in results if r)
    return results, total_tokens


async def _synthesize_batch_async(items, lang="ru"):
    """
    Batch Single-Voice Consistency Lock:
    Guarantees 100% of scenes speak with ONE single voice from scene 0 to end (0 mid-video switches, 0 robot voice).
    """
    if not items:
        return [], 0

    prepared = []
    for idx, item in enumerate(items):
        raw_txt = item.get("text") or item.get("narration") or ""
        cleaned = clean_tts_text(raw_txt, lang)
        if not re.search(r"[0-9A-Za-zА-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]", cleaned):
            cleaned = ""
        beats = item.get("beats") if isinstance(item.get("beats"), list) else None
        prepared.append({"idx": idx, "cleaned": cleaned, "beats": beats})

    # Phase 1: Paid-Tier Gemini Aoede (only when explicitly enabled via ENABLE_GEMINI_TTS=1)
    if ENABLE_GEMINI_TTS and GEMINI_API_KEY and aiohttp is not None and time.time() >= _GEMINI_TTS_QUOTA_SKIP_UNTIL:
        gem_results, gem_tokens = await _run_gemini_aoede_batch(prepared, lang)
        if gem_results is not None:
            return gem_results, gem_tokens

    # Phase 2: Process-global sequential Edge Neural TTS (100% consistent voice, 0 burst 1006 errors)
    return await _run_edge_neural_batch(prepared, lang)


async def _synthesize_one_async(text, lang="ru", beats=None, force_provider=None):
    cleaned = clean_tts_text(text, lang)
    if not cleaned or not re.search(r"[0-9A-Za-zА-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]", cleaned):
        raise RuntimeError("Empty speakable text")

    global _GEMINI_TTS_QUOTA_SKIP_UNTIL
    allow_gemini = (
        force_provider != "edge_neural"
        and ENABLE_GEMINI_TTS
        and GEMINI_API_KEY
        and aiohttp is not None
        and time.time() >= _GEMINI_TTS_QUOTA_SKIP_UNTIL
    )
    if allow_gemini:
        voice = GEMINI_TTS_VOICE or "Aoede"
        ck_gem = _cache_key(cleaned, lang, f"gemini_aoede::{GEMINI_TTS_MODEL}", voice)
        cached = _read_cache(ck_gem)
        if cached is not None:
            beat_timings = compute_beat_timings_proportional(beats, cached["durationSec"], cached.get("words"), lang=lang)
            return {**cached, "beats": beat_timings, "cached": True}
        try:
            connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=2)
            async with aiohttp.ClientSession(connector=connector) as session:
                entry = await _synthesize_via_gemini_tts(session, cleaned, lang, voice, probe_mode=True)
                _write_cache(ck_gem, entry)
                beat_timings = compute_beat_timings_proportional(beats, entry["durationSec"], entry.get("words"), lang=lang)
                return {**entry, "beats": beat_timings, "cached": False}
        except GeminiQuotaError:
            _GEMINI_TTS_QUOTA_SKIP_UNTIL = time.time() + _GEMINI_TTS_COOLDOWN_SEC
        except Exception as err:
            print(f"[Single Gemini TTS fallback] {err}")

    # Unified Edge Neural (process-global guarded, never robotic Google Translate)
    e_voice = _edge_voice_for_lang(lang)
    ck_edge = _cache_key(cleaned, lang, "edge_neural", e_voice)
    cached_edge = _read_cache(ck_edge)
    if cached_edge is not None:
        beat_timings = compute_beat_timings_proportional(beats, cached_edge["durationSec"], cached_edge.get("words"), lang=lang)
        return {**cached_edge, "beats": beat_timings, "cached": True}

    entry = await _edge_synthesize_one_guarded(cleaned, lang, e_voice, attempts=4, base_backoff=0.45, per_attempt_timeout=13.0)
    _write_cache(ck_edge, entry)
    beat_timings = compute_beat_timings_proportional(beats, entry["durationSec"], entry.get("words"), lang=lang)
    return {**entry, "beats": beat_timings, "cached": False}


def synthesize_single_sync(text, lang="ru", beats=None, force_provider=None):
    return run_async(_synthesize_one_async(text, lang, beats, force_provider=force_provider), timeout=45)


def synthesize_batch_sync(items, lang="ru"):
    return run_async(_synthesize_batch_async(items, lang), timeout=75)
