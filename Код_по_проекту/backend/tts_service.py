import asyncio
import base64
import hashlib
import json
import os
import re
import struct
import threading
import time
from collections import OrderedDict
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .config import (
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


def run_async(coro, timeout=90):
    loop = _get_async_loop()
    fut = asyncio.run_coroutine_threadsafe(coro, loop)
    return fut.result(timeout=timeout)


def clean_tts_text(raw_text, lang="ru"):
    text = str(raw_text or "")
    l = str(lang or "ru").lower()
    text = re.sub(r"[\u200b-\u200f\ufeff]", "", text)

    # Keep target language pure so the single studio voice never trips over parenthetical translations
    if l.startswith("ru"):
        text = re.sub(r"\([^)]*[әіңғүұқөһӘІҢҒҮҰҚӨҺ][^)]*\)", " ", text)
        text = re.sub(r"\([^)]*[A-Za-z]{4,}[^)]*\)", " ", text)
    elif l.startswith("kk"):
        text = re.sub(
            r"\([^)]*[А-Яа-яЁё]{3,}[^)]*\)",
            lambda m: m.group(0) if re.search(r"[әіңғүұқөһӘІҢҒҮҰҚӨҺ]", m.group(0)) else " ",
            text,
        )
        text = re.sub(r"\([^)]*[A-Za-z]{3,}[^)]*\)", " ", text)
    elif l.startswith("en"):
        text = re.sub(r"\([^)]*[А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]{2,}[^)]*\)", " ", text)
        text = re.sub(r"\b[А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]+\b", " ", text)

    text = text.replace("[", " ").replace("]", " ").replace('"', " ").replace("«", " ").replace("»", " ")
    text = text.replace("—", " — ").replace("–", " — ")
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
    # Rough fallback for MP3 (~48 kbps = 6000 bytes/sec for Edge TTS, ~32 kbps = 4000 for Google TTS)
    if audio_bytes:
        est = len(audio_bytes) / 6000.0
        char_est = max(2.0, len(text) / 13.5)
        return round(max(1.8, min(est * 1.4, char_est * 1.35) if est > 1.2 else char_est), 3)
    return round(max(2.5, len(text) / 13.0), 3)


def compute_beat_timings_proportional(beats, total_dur_sec, word_timings=None):
    if not isinstance(beats, list) or not beats:
        return None
    clean_beats = [str(b or "").strip() for b in beats if str(b or "").strip()]
    if not clean_beats:
        return None

    # If exact word timings exist (e.g. fallback Edge TTS), align tightly
    if word_timings and len(word_timings) >= len(clean_beats):
        counts = [max(1, len(re.findall(r"[0-9A-Za-zА-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]+", b))) for b in clean_beats]
        tot_b = sum(counts) or 1
        tot_w = len(word_timings)
        cursor = 0
        out = []
        for idx, cnt in enumerate(counts):
            s_i = min(tot_w - 1, cursor)
            if idx == len(counts) - 1:
                e_i = tot_w - 1
            else:
                share = round((cnt / tot_b) * tot_w)
                e_i = min(tot_w - 1, max(s_i, s_i + share - 1))
            cursor = e_i + 1
            s_sec = word_timings[s_i]["s"]
            e_sec = word_timings[e_i]["s"] + max(0.15, word_timings[e_i]["d"])
            out.append({"start": round(s_sec, 3), "end": round(e_sec, 3), "dur": round(max(0.45, e_sec - s_sec), 3)})
        return out

    # Proportional timing based on exact WAV duration & character length
    weights = [max(8, len(b)) for b in clean_beats]
    tot_w = float(sum(weights) or 1)
    cursor = 0.0
    out = []
    for idx, w in enumerate(weights):
        dur = (total_dur_sec - cursor) if idx == len(weights) - 1 else (total_dur_sec * (w / tot_w))
        dur = max(0.6, dur)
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


def _cache_key(text, lang, voice):
    provider_tag = f"gemini::{GEMINI_TTS_MODEL}::{voice}" if GEMINI_API_KEY else f"fallback::{voice}"
    return hashlib.sha256(f"v5::{provider_tag}::{lang}::{text}".encode("utf-8")).hexdigest()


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
                        "mimeType": meta.get("mimeType", "audio/wav"),
                        "durationSec": float(meta.get("durationSec") or 0),
                        "words": meta.get("words") or [],
                        "provider": meta.get("provider", "gemini_tts"),
                        "tokensUsed": 0,  # cached hit costs 0 tokens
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
                    "mimeType": entry.get("mimeType", "audio/wav"),
                    "durationSec": entry.get("durationSec", 0),
                    "words": entry.get("words") or [],
                    "provider": entry.get("provider", "gemini_tts"),
                },
                fm,
                ensure_ascii=False,
            )
        _prune_disk_cache()
    except Exception:
        pass


async def _synthesize_via_gemini_tts(session, text, lang="ru", voice=None):
    """Calls official Google AI Studio native Gemini TTS with one consistent warm female voice."""
    voice_name = voice or GEMINI_TTS_VOICE or "Aoede"
    lang_code = str(lang or "ru").lower()[:2]
    lang_name = {"ru": "Russian", "kk": "Kazakh", "en": "English"}.get(lang_code, "Russian")

    models_to_try = []
    for m in [GEMINI_TTS_MODEL] + list(GEMINI_TTS_FALLBACK_MODELS):
        if m and m not in models_to_try:
            models_to_try.append(m)

    payload = {
        "systemInstruction": {
            "parts": [{
                "text": (
                    f"You are a clear, warm, lively female university narrator speaking natural {lang_name}. "
                    "Read ONLY the exact user text aloud at a crisp, steady teaching pace. "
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
    for model_id in models_to_try:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent?key={GEMINI_API_KEY}"
        for attempt in range(2):
            try:
                async with session.post(url, json=payload, timeout=aiohttp.ClientTimeout(total=28)) as resp:
                    body = await resp.text()
                    if resp.status == 404:
                        last_err = f"Model {model_id} not found (404)"
                        break
                    if resp.status == 400 and "system" in body.lower() and "systemInstruction" in payload:
                        payload = {k: v for k, v in payload.items() if k != "systemInstruction"}
                        continue
                    if resp.status >= 400:
                        last_err = f"Gemini TTS HTTP {resp.status}: {body[:200]}"
                        if attempt == 0 and resp.status in (429, 500, 502, 503):
                            await asyncio.sleep(0.8)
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
                last_err = str(err)
                if attempt == 0:
                    await asyncio.sleep(0.6)
    raise RuntimeError(last_err or "Gemini TTS failed")


async def _synthesize_via_edge_fallback(text, lang="ru", connector=None):
    """Fallback ONLY when GEMINI_API_KEY is unset or Gemini TTS temporarily fails."""
    if edge_tts is None:
        raise RuntimeError("edge-tts not installed")
    lang_code = str(lang or "ru").lower()[:2]
    # Single consistent female educator voice per language
    voice = "kk-KZ-AigulNeural" if lang_code == "kk" else ("en-US-AvaNeural" if lang_code == "en" else "ru-RU-SvetlanaNeural")
    communicate = edge_tts.Communicate(
        text,
        voice,
        rate="+0%",
        pitch="+0Hz",
        volume="+0%",
        boundary="WordBoundary",
        connector=connector,
        connect_timeout=8,
        receive_timeout=18,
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
        raise RuntimeError("Edge fallback returned empty audio")
    audio_bytes = bytes(buf)
    dur = (words[-1]["s"] + words[-1]["d"] + 0.15) if words else estimate_audio_duration(audio_bytes, "audio/mpeg", text)
    return {
        "audio": audio_bytes,
        "mimeType": "audio/mpeg",
        "durationSec": round(max(1.5, dur), 3),
        "words": words,
        "provider": f"edge_fallback:{voice}",
        "tokensUsed": 0,
    }


def _google_translate_mp3_emergency(text, lang="ru"):
    """Last-resort MP3 voice fallback so users never encounter a 502 TTS failure."""
    tl = "kk" if str(lang).lower().startswith("kk") else ("en" if str(lang).lower().startswith("en") else "ru")
    sents = re.split(r"(?<=[.!?…])\s+", text.strip())
    chunks = []
    cur = ""
    for s in sents:
        if cur and len(cur) + len(s) + 1 > 180:
            chunks.append(cur)
            cur = s[:180]
        else:
            cur = f"{cur} {s}".strip() if cur else s[:180]
    if cur:
        chunks.append(cur)
    parts = []
    for ch in chunks or [text[:180]]:
        qs = urlencode({"ie": "UTF-8", "client": "tw-ob", "tl": tl, "q": ch})
        req = Request(
            f"https://translate.googleapis.com/translate_tts?{qs}",
            headers={"User-Agent": "Mozilla/5.0", "Referer": "https://translate.google.com/"},
        )
        with urlopen(req, timeout=8, context=SSL_CONTEXT) as resp:
            chunk_b = resp.read()
        if chunk_b and len(chunk_b) > 100:
            parts.append(chunk_b)
    audio_bytes = b"".join(parts)
    if not audio_bytes:
        raise RuntimeError("Emergency MP3 TTS returned empty")
    dur = estimate_audio_duration(audio_bytes, "audio/mpeg", text)
    return {
        "audio": audio_bytes,
        "mimeType": "audio/mpeg",
        "durationSec": dur,
        "words": [],
        "provider": "emergency_mp3",
        "tokensUsed": 0,
    }


async def _synthesize_one_async(session, edge_conn, text, lang="ru", beats=None):
    cleaned = clean_tts_text(text, lang)
    if not cleaned or not re.search(r"[0-9A-Za-zА-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]", cleaned):
        raise RuntimeError("Empty speakable text")

    ck = _cache_key(cleaned, lang, GEMINI_TTS_VOICE)
    cached = _read_cache(ck)
    if cached is not None:
        beat_timings = compute_beat_timings_proportional(beats, cached["durationSec"], cached.get("words"))
        return {**cached, "beats": beat_timings, "cached": True}

    entry = None
    # 1. Primary: Google AI Studio Native Gemini TTS (same studio female voice across RU/KK/EN)
    if GEMINI_API_KEY and session is not None:
        try:
            entry = await _synthesize_via_gemini_tts(session, cleaned, lang, GEMINI_TTS_VOICE)
        except Exception as g_err:
            print(f"[Gemini TTS fallback trigger] {g_err}")

    # 2. Fallback 1: Parallel Edge Neural TTS (female voice)
    if entry is None and edge_tts is not None:
        for attempt in range(2):
            try:
                entry = await _synthesize_via_edge_fallback(cleaned, lang, connector=edge_conn)
                break
            except Exception as e_err:
                print(f"[Edge TTS fallback {attempt+1}/2] {e_err}")
                await asyncio.sleep(0.35)

    # 3. Fallback 2: Emergency Cloud MP3 (guarantees 0 user-facing 502 errors)
    if entry is None:
        loop = asyncio.get_running_loop()
        entry = await loop.run_in_executor(None, _google_translate_mp3_emergency, cleaned, lang)

    if entry and not entry["provider"].startswith("emergency"):
        _write_cache(ck, entry)

    beat_timings = compute_beat_timings_proportional(beats, entry["durationSec"], entry.get("words"))
    return {**entry, "beats": beat_timings, "cached": False}


async def _synthesize_batch_async(items, lang="ru"):
    """Synthesizes ALL scenes concurrently in one parallel pass so video plays smoothly with ZERO mid-video pauses."""
    if not items:
        return [], 0
    sem = asyncio.Semaphore(4)
    connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=8) if aiohttp is not None else None
    edge_conn = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=6) if aiohttp is not None else None

    async def _worker(idx, item):
        async with sem:
            txt = item.get("text") or item.get("narration") or ""
            beats = item.get("beats") if isinstance(item.get("beats"), list) else None
            try:
                res = await _synthesize_one_async(session, edge_conn, txt, lang, beats)
                return {
                    "sceneIndex": idx,
                    "ok": True,
                    "audioBase64": base64.b64encode(res["audio"]).decode("ascii"),
                    "mimeType": res["mimeType"],
                    "durationSec": res["durationSec"],
                    "beats": res["beats"],
                    "words": (res.get("words") or [])[:240],
                    "provider": res["provider"],
                    "tokensUsed": int(res.get("tokensUsed") or 0),
                    "cached": bool(res.get("cached")),
                }
            except Exception as err:
                return {
                    "sceneIndex": idx,
                    "ok": False,
                    "error": str(err),
                    "tokensUsed": 0,
                }

    try:
        if aiohttp is not None:
            async with aiohttp.ClientSession(connector=connector) as session:
                results = await asyncio.gather(*(_worker(i, it) for i, it in enumerate(items)))
        else:
            session = None
            results = await asyncio.gather(*(_worker(i, it) for i, it in enumerate(items)))
    finally:
        if edge_conn is not None and not edge_conn.closed:
            try:
                await edge_conn.close()
            except Exception:
                pass

    total_tts_tokens = sum(int(r.get("tokensUsed") or 0) for r in results)
    return list(results), total_tts_tokens


def synthesize_single_sync(text, lang="ru", beats=None):
    async def _run():
        connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=4) if aiohttp is not None else None
        edge_conn = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=4) if aiohttp is not None else None
        try:
            if aiohttp is not None:
                async with aiohttp.ClientSession(connector=connector) as session:
                    return await _synthesize_one_async(session, edge_conn, text, lang, beats)
            return await _synthesize_one_async(None, None, text, lang, beats)
        finally:
            if edge_conn is not None and not edge_conn.closed:
                try:
                    await edge_conn.close()
                except Exception:
                    pass

    return run_async(_run(), timeout=45)


def synthesize_batch_sync(items, lang="ru"):
    return run_async(_synthesize_batch_async(items, lang), timeout=110)
