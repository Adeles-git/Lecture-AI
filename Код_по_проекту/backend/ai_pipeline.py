import asyncio
import hashlib
import json
import os
import re
import time
import xml.etree.ElementTree as ET

from .config import (
    GEMINI_API_KEY,
    GEMINI_FALLBACK_MODELS,
    GEMINI_PRO_MODEL,
    MAX_INPUT_CHARS,
    SKILLS_DIR,
    SSL_CONTEXT,
)
from .tts_service import run_async

try:
    import aiohttp
except ImportError:
    aiohttp = None

LANG_LABELS = {
    "ru": "Russian (русский язык)",
    "kk": "Kazakh (қазақ тілі)",
    "en": "English",
}

VALID_TEMPLATES = {
    # v3 Procedural Visual Explainer Tools
    "hook_spotlight",
    "mechanism_flow",
    "anatomy_cutaway",
    "spatial_constellation",
    "versus_balance",
    "dynamic_scale",
    "cause_wave",
    "synthesis_orbit",
    # Backward compatibility with saved v2 history records
    "title_thesis",
    "step_flow",
    "comparison_split",
    "metric_chart",
    "architecture_layers",
    "summary_takeaways",
}

LEGACY_TO_V3_TEMPLATE = {
    "title_thesis": "hook_spotlight",
    "step_flow": "mechanism_flow",
    "comparison_split": "versus_balance",
    "metric_chart": "dynamic_scale",
    "architecture_layers": "anatomy_cutaway",
    "summary_takeaways": "synthesis_orbit",
}

VALID_ICONS = {
    "token", "brain", "network", "wave", "shield", "gear", "chart", "layers",
    "spark", "scale", "cycle", "target", "doc", "code", "atom", "building",
}


def _extract_highlight_keyword(beat, glossary_terms):
    b_str = str(beat or "").strip()
    if not b_str:
        return ""
    b_low = b_str.lower()
    for term in glossary_terms:
        t = str(term or "").strip()
        if len(t) >= 3 and t.lower() in b_low:
            idx = b_low.find(t.lower())
            return b_str[idx : idx + len(t)]
    # Fallback: pick longest meaningful content word (>=5 chars)
    words = re.findall(r"[A-Za-zА-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ0-9-]{5,}", b_str)
    if words:
        words.sort(key=len, reverse=True)
        return words[0]
    return ""


def load_skill_prompt(filename, target_lang="ru"):
    path = os.path.join(SKILLS_DIR, filename)
    with open(path, "r", encoding="utf-8") as f:
        raw = f.read()
    lang_label = LANG_LABELS.get(str(target_lang or "ru").lower()[:2], LANG_LABELS["ru"])
    return raw.replace("{TARGET_LANGUAGE}", lang_label)


def _extract_json_from_text(raw_text):
    txt = str(raw_text or "").strip()
    if txt.startswith("```"):
        txt = re.sub(r"^```(?:json)?\s*", "", txt, flags=re.IGNORECASE)
        txt = re.sub(r"\s*```$", "", txt)
    try:
        return json.loads(txt)
    except Exception:
        start = txt.find("{")
        end = txt.rfind("}")
        if start != -1 and end > start:
            return json.loads(txt[start : end + 1])
        raise


_DISCOVERED_MODELS = None
_DISCOVERED_AT = 0.0
_QUOTA_SKIP_UNTIL = {}  # model_id -> unix ts


async def _discover_available_models(session):
    """Queries live Gemini API /v1beta/models once per 10 min so we never waste time hitting 404 models."""
    global _DISCOVERED_MODELS, _DISCOVERED_AT
    now = time.time()
    if _DISCOVERED_MODELS and (now - _DISCOVERED_AT) < 600:
        return _DISCOVERED_MODELS
    try:
        url = f"https://generativelanguage.googleapis.com/v1beta/models?key={GEMINI_API_KEY}&pageSize=100"
        async with session.get(url, timeout=aiohttp.ClientTimeout(total=10)) as resp:
            if resp.status == 200:
                data = await resp.json()
                avail = []
                for m in data.get("models") or []:
                    name = str(m.get("name") or "").replace("models/", "")
                    methods = m.get("supportedGenerationMethods") or []
                    if name and "generateContent" in methods:
                        avail.append(name)
                if avail:
                    _DISCOVERED_MODELS = avail
                    _DISCOVERED_AT = now
                    return avail
    except Exception as err:
        print(f"[Model discovery warn] {err}")
    return None


async def _resolve_model_candidates(session, fast_only=False, preferred_model=None):
    """Builds a balanced Pro -> Flash -> Flash-Lite chain (prioritizing proven working model when provided)."""
    avail = await _discover_available_models(session)

    def _is_text_llm(mid):
        low = mid.lower()
        return (
            "gemini" in low
            and "tts" not in low
            and "image" not in low
            and "embedding" not in low
            and "aqa" not in low
            and "vision" not in low
            and "audio" not in low
            and "robotics" not in low
            and "computer-use" not in low
            and "deep-research" not in low
        )

    now = time.time()
    chosen = []
    if preferred_model and _is_text_llm(preferred_model) and _QUOTA_SKIP_UNTIL.get(preferred_model, 0) <= now:
        chosen.append(preferred_model)

    if avail:
        avail_set = set(avail)
        text_models = [m for m in avail if _is_text_llm(m)]

        if not fast_only:
            if GEMINI_PRO_MODEL in avail_set and GEMINI_PRO_MODEL not in chosen:
                chosen.append(GEMINI_PRO_MODEL)
            for m in text_models:
                if ("pro" in m.lower() or "carbon" in m.lower()) and m not in chosen:
                    chosen.append(m)
                    break
        flash_models = sorted(
            [m for m in text_models if "flash" in m.lower() and "lite" not in m.lower() and m not in chosen],
            reverse=True,
        )
        for m in flash_models[:3]:
            chosen.append(m)
        lite_models = sorted(
            [m for m in text_models if "lite" in m.lower() and m not in chosen],
            reverse=True,
        )
        for m in lite_models[:2]:
            chosen.append(m)
    else:
        pool = list(GEMINI_FALLBACK_MODELS) if fast_only else ([GEMINI_PRO_MODEL] + list(GEMINI_FALLBACK_MODELS))
        for m in pool:
            if m and m not in chosen:
                chosen.append(m)

    fresh = [m for m in chosen if _QUOTA_SKIP_UNTIL.get(m, 0) <= now]
    skipped = [m for m in chosen if _QUOTA_SKIP_UNTIL.get(m, 0) > now]
    return (fresh + skipped)[:6]


def _thinking_config_for(model_id, no_thinking=False):
    if no_thinking:
        low = model_id.lower()
        if "gemini-2.5" in low:
            return {"thinkingBudget": 0}
        return None
    low = model_id.lower()
    if "gemini-3" in low or "gemini-4" in low:
        return {"thinkingLevel": "low"}
    if "gemini-2.5" in low:
        return {"thinkingBudget": 1024}
    return None


async def _call_gemini_json(
    session,
    system_prompt,
    user_prompt,
    temperature=0.35,
    max_output_tokens=6144,
    fast_only=False,
    no_thinking=False,
    req_timeout=36,
    raw_text=False,
    preferred_model=None,
):
    if not GEMINI_API_KEY:
        raise RuntimeError("GEMINI_API_KEY is not configured")
    if aiohttp is None:
        raise RuntimeError("aiohttp is required for Gemini API calls")

    candidates = await _resolve_model_candidates(session, fast_only=fast_only, preferred_model=preferred_model)
    errors = []

    for model_id in candidates:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent?key={GEMINI_API_KEY}"
        t_cfg = _thinking_config_for(model_id, no_thinking=no_thinking)
        for attempt in range(2):
            gen_cfg = {
                "temperature": temperature,
                "maxOutputTokens": max_output_tokens,
            }
            if not raw_text:
                gen_cfg["responseMimeType"] = "application/json"
            if t_cfg is not None and attempt == 0:
                gen_cfg["thinkingConfig"] = t_cfg

            body = {
                "systemInstruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"parts": [{"text": user_prompt}]}],
                "generationConfig": gen_cfg,
            }
            try:
                async with session.post(url, json=body, timeout=aiohttp.ClientTimeout(total=req_timeout)) as resp:
                    raw = await resp.text()
                    if resp.status == 404:
                        errors.append(f"{model_id}: 404")
                        break
                    if resp.status == 400 and "thinking" in raw.lower() and attempt == 0:
                        t_cfg = None
                        continue
                    if resp.status == 429:
                        msg = raw[:160].replace("\n", " ")
                        errors.append(f"{model_id}: 429 quota")
                        # Instantly mark as quota-limited for 3 min & jump straight to next available model!
                        _QUOTA_SKIP_UNTIL[model_id] = time.time() + 180
                        break
                    if resp.status >= 400:
                        msg = raw[:180].replace("\n", " ")
                        errors.append(f"{model_id}: HTTP {resp.status} ({msg})")
                        if attempt == 0 and resp.status in (500, 502, 503):
                            await asyncio.sleep(0.8)
                            continue
                        break
                    data = json.loads(raw)
                    cand = (data.get("candidates") or [{}])[0]
                    parts = (cand.get("content") or {}).get("parts") or []
                    text_out = "".join(
                        p.get("text", "")
                        for p in parts
                        if isinstance(p, dict) and not p.get("thought")
                    )
                    if not text_out.strip():
                        text_out = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
                    usage = data.get("usageMetadata") or {}
                    tok_in = int(usage.get("promptTokenCount") or 0)
                    tok_out = int(usage.get("candidatesTokenCount") or 0)
                    tok_tot = int(usage.get("totalTokenCount") or (tok_in + tok_out))
                    usage_info = {"input": tok_in, "output": tok_out, "total": tok_tot, "model": model_id}
                    if raw_text:
                        if not text_out.strip():
                            raise RuntimeError("Empty raw text output")
                        return text_out, usage_info
                    parsed = _extract_json_from_text(text_out)
                    return parsed, usage_info
            except Exception as err:
                err_txt = str(err).strip() or type(err).__name__
                errors.append(f"{model_id}: {err_txt}")
                if isinstance(err, (asyncio.TimeoutError, TimeoutError)):
                    _QUOTA_SKIP_UNTIL[model_id] = time.time() + 120
                    break
                if attempt == 0:
                    await asyncio.sleep(0.4)
    raise RuntimeError(" | ".join(errors[:4]) or "All Gemini models failed")


# ---- Hardened Allowlist SVG Sanitizer (Anti Prompt-Injection / Stored XSS) ----
_SVG_ALLOWED_TAGS = {
    "svg", "g", "defs", "lineargradient", "radialgradient", "stop",
    "marker", "clippath", "rect", "circle", "ellipse", "line",
    "polyline", "polygon", "path", "text", "tspan",
}
_SVG_SHAPE_TAGS = {"rect", "circle", "ellipse", "line", "polyline", "polygon", "path"}
_SVG_CANONICAL_TAGS = {
    "lineargradient": "linearGradient",
    "radialgradient": "radialGradient",
    "clippath": "clipPath",
}
_SVG_ALLOWED_ATTRS = {
    "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "dx", "dy",
    "width", "height", "d", "points", "viewbox", "transform", "preserveaspectratio",
    "fill", "stroke", "stroke-width", "stroke-dasharray", "stroke-dashoffset",
    "stroke-linecap", "stroke-linejoin", "opacity", "fill-opacity", "stroke-opacity",
    "font-size", "font-weight", "font-family", "text-anchor", "dominant-baseline",
    "letter-spacing", "offset", "stop-color", "stop-opacity",
    "marker-end", "marker-start", "clip-path",
    "markerwidth", "markerheight", "refx", "refy", "orient", "gradientunits",
    "id", "class", "data-beat",
}
_SVG_CANONICAL_ATTRS = {
    "viewbox": "viewBox",
    "preserveaspectratio": "preserveAspectRatio",
    "markerwidth": "markerWidth",
    "markerheight": "markerHeight",
    "refx": "refX",
    "refy": "refY",
    "gradientunits": "gradientUnits",
}
_SAFE_URL_REF_RE = re.compile(r"^url\(#([A-Za-z][A-Za-z0-9_-]{0,40})\)$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,40}$")
_SAFE_CLASS_RE = re.compile(r"^lai-[a-z0-9-]+$")
_SAFE_COLOR_OR_VAL_RE = re.compile(r"^[#(),.%A-Za-z0-9_\s\-+'\"/]+$")
_BARE_AMP_RE = re.compile(r"&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9A-Fa-f]+);)")


def sanitize_svg_markup(raw_svg, scene_idx=0):
    """
    Strict XML allowlist sanitizer for Skill-05 LLM-generated SVGs.
    Blocks <script>, <style>, <use>, <animate*>, <image>, <a>, <foreignObject>, href, style='', <!DOCTYPE>,
    external URLs, and namespaces all IDs per scene to prevent collisions and Stored XSS.
    Returns sanitized SVG string or None if invalid/unsafe/empty.
    """
    if not isinstance(raw_svg, str):
        return None
    s = raw_svg.strip()
    if not s or len(s) > 28000:
        return None
    low = s.lower()
    if "<!doctype" in low or "<!entity" in low or "<?" in low:
        return None
    start_i = low.find("<svg")
    end_i = low.rfind("</svg>")
    if start_i == -1 or end_i == -1 or end_i <= start_i:
        return None
    s = s[start_i : end_i + 6]
    # Auto-repair unescaped bare '&' (common in Cyrillic/math text like 'LTV & CAC')
    s = _BARE_AMP_RE.sub("&amp;", s)

    try:
        root = ET.fromstring(s)
    except Exception:
        return None

    def _local_name(tag_str):
        if "}" in tag_str:
            return tag_str.split("}", 1)[1]
        return tag_str

    if _local_name(root.tag).lower() != "svg":
        return None

    prefix = f"s{int(scene_idx)}_"
    stats = {"nodes": 0, "shapes": 0, "has_beat": False}

    def _clean_elem(elem):
        if stats["nodes"] >= 250:
            return None
        lname = _local_name(elem.tag).lower()
        if lname not in _SVG_ALLOWED_TAGS:
            return None
        stats["nodes"] += 1
        if lname in _SVG_SHAPE_TAGS:
            stats["shapes"] += 1

        out_tag = _SVG_CANONICAL_TAGS.get(lname, lname)
        new_el = ET.Element(out_tag)

        for ak, av in (elem.attrib or {}).items():
            a_local = _local_name(ak).lower()
            if a_local.startswith("on") or a_local in ("href", "xlink:href", "style"):
                continue
            if a_local not in _SVG_ALLOWED_ATTRS:
                continue
            val = str(av or "").strip()
            val_low = val.lower()
            if not val or "javascript:" in val_low or "data:" in val_low or "expression(" in val_low:
                continue

            if a_local == "id":
                if not _SAFE_ID_RE.match(val):
                    continue
                val = f"{prefix}{val}"
            elif a_local == "class":
                safe_cls = [c for c in val.split() if _SAFE_CLASS_RE.match(c)]
                if not safe_cls:
                    continue
                val = " ".join(safe_cls)
            elif a_local == "data-beat":
                if not re.match(r"^[0-6]$", val):
                    continue
                stats["has_beat"] = True
            elif a_local in ("fill", "stroke", "clip-path", "marker-end", "marker-start"):
                if "url(" in val_low:
                    m = _SAFE_URL_REF_RE.match(val)
                    if not m:
                        continue
                    val = f"url(#{prefix}{m.group(1)})"
                elif not _SAFE_COLOR_OR_VAL_RE.match(val):
                    continue
            else:
                if "url(" in val_low:
                    continue

            new_el.set(_SVG_CANONICAL_ATTRS.get(a_local, a_local), val)

        if elem.text and lname in ("text", "tspan"):
            new_el.text = elem.text[:96]
        if elem.tail and lname == "tspan":
            new_el.tail = elem.tail[:40]

        for child in elem:
            c_clean = _clean_elem(child)
            if c_clean is not None:
                new_el.append(c_clean)
        return new_el

    cleaned_root = _clean_elem(root)
    if cleaned_root is None or stats["shapes"] < 3:
        return None

    # Enforce canonical root geometry & XML namespace
    cleaned_root.set("xmlns", "http://www.w3.org/2000/svg")
    cleaned_root.set("viewBox", "0 0 1280 528")
    cleaned_root.set("width", "1280")
    cleaned_root.set("height", "528")
    cleaned_root.set("preserveAspectRatio", "xMidYMid meet")

    # If animator forgot data-beat groups, auto-tag top-level <g> children sequentially
    if not stats["has_beat"]:
        top_groups = [ch for ch in cleaned_root if ch.tag == "g"]
        for gi, grp in enumerate(top_groups[:5]):
            grp.set("data-beat", str(gi))

    return ET.tostring(cleaned_root, encoding="unicode")


def _split_dhh_beats(raw_beats, narration, max_beats=5):
    """Ensures 4-5 calm, readable DHH subtitle beats (<= 86 chars each, never mid-sentence truncated!)."""
    items = [re.sub(r"\s+", " ", str(b or "")).strip() for b in (raw_beats or []) if str(b or "").strip()]
    if not items and narration:
        items = [p.strip() for p in re.split(r"(?<=[.!?])\s+", str(narration).strip()) if p.strip()]

    out = []
    for bt in items:
        if len(bt) <= 86:
            out.append(bt)
        else:
            # Cleanly split long beat at punctuation or midpoint space so nothing is lost with '...'
            mid = len(bt) // 2
            split_idx = -1
            for sep in (" — ", "; ", ", "):
                pos = bt.find(sep, max(24, mid - 26), min(len(bt) - 18, mid + 26))
                if pos != -1:
                    split_idx = pos + len(sep)
                    break
            if split_idx == -1:
                sp = bt.rfind(" ", 28, min(len(bt) - 14, 82))
                split_idx = sp + 1 if sp != -1 else 82
            p1 = bt[:split_idx].strip()
            p2 = bt[split_idx:].strip()
            if p1:
                out.append(p1)
            if p2:
                out.append(p2)
    return out[:max_beats] if out else [str(narration or "")[:82]]


def _clip_word_safe(text, limit=92):
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(s) <= limit:
        return s
    if " / " in s:
        first = s.split(" / ", 1)[0].strip()
        if len(first) >= 3:
            if len(first) <= limit:
                return first
            s = first
    cut = s[:limit].rsplit(" ", 1)[0].rstrip(" ,;:-–—/")
    return (cut if len(cut) >= 10 else s[:limit].rstrip()) + "…"


def _strip_slide_markers(text):
    s = str(text or "").strip()
    s = re.sub(r"^\s*\[?\s*(?:Слайд|Slide|Раздел|Section|Бөлім)\s*\d+\s*[:.\-—–\]]*\s*", "", s, flags=re.IGNORECASE)
    s = re.sub(r"^\s*\d+\s*-\s*(?:слайд|бөлім)\s*[:.\-—–\]]*\s*", "", s, flags=re.IGNORECASE)
    return s.strip()


def _normalize_package(course_title_hint, output_lang, kg, notes_mm, video_out, quiz_out, usage_totals, model_used, engine_mode, raw_text):
    lang = str(output_lang or "ru").lower()[:2]
    course_title = _strip_slide_markers(kg.get("courseTitle") or course_title_hint or "Учебная лекция")
    domain = str(kg.get("domain") or "general")

    # Glossary
    glossary = []
    for i, g in enumerate(kg.get("glossary") or []):
        if not isinstance(g, dict):
            continue
        term = _strip_slide_markers(g.get("term") or "").strip()
        plain = str(g.get("plain") or "").strip()
        if len(term) < 2 or not plain:
            continue
        glossary.append({
            "id": str(g.get("id") or f"term_{i+1}"),
            "term": term,
            "plain": plain,
            "academic": str(g.get("academic") or plain).strip(),
        })

    # Notes (strictly NO 'analogy' / Пример из жизни)
    raw_notes = notes_mm.get("notes") if isinstance(notes_mm.get("notes"), dict) else {}
    kg_sec_map = {str(s.get("id") or f"sec_{i+1}"): s for i, s in enumerate(kg.get("sections") or []) if isinstance(s, dict)}
    sections = []
    src_sections = raw_notes.get("sections") or kg.get("sections") or []
    for idx, sec in enumerate(src_sections):
        if not isinstance(sec, dict):
            continue
        sid = str(sec.get("id") or f"sec_{idx+1}")
        kg_sec = kg_sec_map.get(sid) or {}
        title = _strip_slide_markers(sec.get("title") or kg_sec.get("title") or f"Тема {idx+1}")
        summary = str(sec.get("summary") or kg_sec.get("sourceExcerpt") or "").strip()
        kpts = [str(x).strip() for x in (sec.get("keyPoints") or kg_sec.get("coreFacts") or []) if str(x).strip()]
        tids = [str(x) for x in (sec.get("termIds") or kg_sec.get("termIds") or []) if x]
        sections.append({
            "id": sid,
            "title": title,
            "summary": summary,
            "keyPoints": kpts[:5],
            "termIds": tids,
            "academicOriginal": str(kg_sec.get("sourceExcerpt") or summary),
            "linkedSceneIndex": idx,
        })

    tldr = str(raw_notes.get("tldr") or "").strip()
    if not tldr and sections:
        tldr = sections[0]["summary"]
    exam_checklist = [str(x).strip() for x in (raw_notes.get("examChecklist") or []) if str(x).strip()][:6]

    # Mind Map (strictly NO slide numbers or file references)
    raw_mm = notes_mm.get("mindMap") if isinstance(notes_mm.get("mindMap"), dict) else {}
    mm_branches = []
    for b_idx, br in enumerate(raw_mm.get("branches") or []):
        if not isinstance(br, dict):
            continue
        children = []
        for c_idx, ch in enumerate(br.get("children") or []):
            if not isinstance(ch, dict):
                continue
            clbl = _strip_slide_markers(ch.get("label") or "")
            if not clbl:
                continue
            children.append({
                "id": str(ch.get("id") or f"ch_{b_idx+1}_{c_idx+1}"),
                "label": clbl,
                "detail": str(ch.get("detail") or "").strip(),
            })
        blbl = _strip_slide_markers(br.get("label") or "")
        if not blbl:
            continue
        mm_branches.append({
            "id": str(br.get("id") or f"br_{b_idx+1}"),
            "label": blbl,
            "summary": str(br.get("summary") or "").strip(),
            "children": children[:3],
        })
    if not mm_branches and sections:
        for b_idx, sec in enumerate(sections[:6]):
            sec_terms = [g for g in glossary if g["id"] in sec["termIds"]][:3]
            mm_branches.append({
                "id": f"br_{b_idx+1}",
                "label": sec["title"],
                "summary": sec["summary"],
                "children": [{"id": g["id"], "label": g["term"], "detail": g["plain"]} for g in sec_terms],
            })

    mind_map = {
        "centralTopic": _strip_slide_markers(raw_mm.get("centralTopic") or course_title),
        "centralSummary": str(raw_mm.get("centralSummary") or tldr).strip(),
        "branches": mm_branches[:6],
    }

    # Video Scenes (Motion Graphics v3 — 8 Procedural Visual Explainer Tools)
    scenes = []
    glossary_terms = [g["term"] for g in glossary]
    template_cycle = [
        "hook_spotlight",
        "mechanism_flow",
        "spatial_constellation",
        "anatomy_cutaway",
        "versus_balance",
        "synthesis_orbit",
    ]
    raw_scenes = video_out.get("scenes") if isinstance(video_out.get("scenes"), list) else []
    total_raw = min(6, len(raw_scenes))
    for s_idx, sc in enumerate(raw_scenes[:6]):
        if not isinstance(sc, dict):
            continue
        raw_tpl = str(sc.get("template") or "").strip()
        tpl = LEGACY_TO_V3_TEMPLATE.get(raw_tpl, raw_tpl)
        if tpl not in VALID_TEMPLATES:
            if s_idx == 0:
                tpl = "hook_spotlight"
            elif s_idx == total_raw - 1 and total_raw >= 3:
                tpl = "synthesis_orbit"
            else:
                tpl = template_cycle[s_idx % len(template_cycle)]

        beats = _split_dhh_beats(sc.get("beats"), sc.get("narration"), max_beats=5)
        narration = str(sc.get("narration") or " ".join(beats)).strip()
        if not narration and beats:
            narration = " ".join(beats)

        # Normalize per-beat highlightKeywords (synchronized caption <-> visual anchor for DHH learners)
        raw_kws = sc.get("highlightKeywords") if isinstance(sc.get("highlightKeywords"), list) else []
        hl_keywords = []
        for bi, bt in enumerate(beats):
            kw = str(raw_kws[bi]).strip() if bi < len(raw_kws) and raw_kws[bi] else ""
            if not kw or kw.lower() not in bt.lower():
                kw = _extract_highlight_keyword(bt, glossary_terms)
            hl_keywords.append(kw)

        vis = sc.get("visual") if isinstance(sc.get("visual"), dict) else {}
        if vis.get("coreIcon") and vis["coreIcon"] not in VALID_ICONS:
            vis["coreIcon"] = "spark"

        raw_callouts = sc.get("termCallouts") if isinstance(sc.get("termCallouts"), list) else []
        term_callouts = []
        for tc in raw_callouts[:3]:
            if isinstance(tc, dict) and tc.get("term"):
                term_callouts.append({
                    "term": _clip_word_safe(tc.get("term"), 18),
                    "tag": _clip_word_safe(tc.get("tag") or "", 22),
                    "beat": max(0, min(len(beats) - 1, int(tc.get("beat") or 0))),
                })

        if sc.get("_svgSanitized") and isinstance(sc.get("svgMarkup"), str):
            svg_clean = sc["svgMarkup"]
        else:
            svg_clean = sanitize_svg_markup(sc.get("svgMarkup") or sc.get("svg"), s_idx)

        dur_est = round(max(10.0, min(34.0, len(narration) / 13.0 + 1.6)), 1)
        scenes.append({
            "id": str(sc.get("id") or f"scene_{s_idx+1}"),
            "sectionId": str(sc.get("sectionId") or f"sec_{min(len(sections), s_idx+1)}"),
            "template": tpl,
            "kicker": _strip_slide_markers(sc.get("kicker") or (course_title.split()[0] if course_title else "ТЕМА")),
            "title": _strip_slide_markers(sc.get("title") or f"Часть {s_idx+1}"),
            "beats": beats,
            "highlightKeywords": hl_keywords,
            "narration": narration,
            "caption": narration,
            "durationSec": dur_est,
            "visualBrief": str(sc.get("visualBrief") or "").strip()[:600],
            "termCallouts": term_callouts,
            "svgMarkup": svg_clean,
            "visual": vis,
        })

    # Link sections to scene indices
    sec_to_scene = {sc["sectionId"]: idx for idx, sc in enumerate(scenes)}
    for i, sec in enumerate(sections):
        sec["linkedSceneIndex"] = sec_to_scene.get(sec["id"], min(max(0, len(scenes) - 1), i))

    # Quiz (meaningful questions + 4 balanced options)
    quiz = []
    raw_qs = quiz_out.get("questions") if isinstance(quiz_out.get("questions"), list) else []
    for q_idx, q in enumerate(raw_qs[:12]):
        if not isinstance(q, dict):
            continue
        q_text = str(q.get("question") or "").strip()
        opts = [str(o).strip() for o in (q.get("options") or []) if str(o).strip()]
        if not q_text or len(opts) < 4:
            continue
        opts = opts[:4]
        c_idx = int(q.get("correctIndex") if isinstance(q.get("correctIndex"), int) else 0)
        if c_idx < 0 or c_idx >= 4:
            c_idx = 0
        sec_id = str(q.get("sectionId") or "")
        quiz.append({
            "id": str(q.get("id") or f"q_{q_idx+1}"),
            "number": len(quiz) + 1,
            "sectionId": sec_id,
            "category": str(q.get("category") or "Понимание").strip(),
            "question": q_text,
            "options": opts,
            "correctIndex": c_idx,
            "explanation": str(q.get("explanation") or "").strip(),
            "hint": str(q.get("hint") or "").strip(),
            "linkedSceneIndex": sec_to_scene.get(sec_id, min(max(0, len(scenes) - 1), q_idx % max(1, len(scenes)))),
        })

    return {
        "version": 4,
        "courseTitle": course_title,
        "domain": domain,
        "outputLang": lang,
        "glossary": glossary,
        "notes": {
            "tldr": tldr,
            "sections": sections,
            "examChecklist": exam_checklist,
        },
        "mindMap": mind_map,
        "scenes": scenes,
        "quiz": quiz,
        "originalText": raw_text[:18000],
        "meta": {
            "engineMode": engine_mode,
            "modelUsed": model_used,
            "skillsUsed": [
                "01_lecture_analyst.md",
                "02_notes_mindmap.md",
                "03_video_director.md",
                "04_quiz_master.md",
                "05_svg_animator.md",
            ],
            "svgScenesGenerated": sum(1 for sc in scenes if sc.get("svgMarkup")),
            "tokensInput": int(usage_totals.get("input", 0)),
            "tokensOutput": int(usage_totals.get("output", 0)),
            "tokensTotal": int(usage_totals.get("total", 0)),
            "ttsTokens": int(usage_totals.get("ttsTokens", 0)),
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        },
    }


def _build_local_fallback_package(course_title, lecture_text, glossary_text, output_lang="ru"):
    """Clean local fallback matching the exact v2 schema when GEMINI_API_KEY is not configured yet."""
    lang = str(output_lang or "ru").lower()[:2]
    raw = str(lecture_text or "").strip()
    blocks = [b.strip() for b in re.split(r"\n{2,}", raw) if len(b.strip()) > 20]
    if not blocks:
        blocks = [raw] if raw else ["Учебный материал лекции."]

    # Parse user-supplied glossary first (clean, genuine terms)
    glossary = []
    if glossary_text:
        for line in str(glossary_text).splitlines():
            line = line.strip()
            if "—" in line or " - " in line:
                sep = "—" if "—" in line else " - "
                left, right = line.split(sep, 1)
                t_name = re.sub(r"\([^)]*\)", "", left).strip(" •-–—")
                t_plain = right.strip()
                if len(t_name) >= 3 and len(t_plain) >= 8:
                    glossary.append({
                        "id": f"term_{len(glossary)+1}",
                        "term": t_name,
                        "plain": t_plain,
                        "academic": t_plain,
                    })

    # If no user glossary, extract genuine capitalized / defined noun phrases (never random stop-fragments)
    if not glossary:
        for m in re.finditer(r"([А-ЯЁӘІҢҒҮҰҚӨҺA-Z][а-яёәіңғүұқөһa-zA-Z0-9-]{3,}(?:\s+[а-яёәіңғүұқөһa-zA-Z-]{3,}){0,2})\s*(?:—|–|это|представляет собой|дегеніміз|is a)\s*([^.!?\n]{18,160})", raw):
            t_name = m.group(1).strip()
            t_def = m.group(2).strip().rstrip(".,;") + "."
            if len(t_name) <= 45 and not any(g["term"].lower() == t_name.lower() for g in glossary):
                glossary.append({
                    "id": f"term_{len(glossary)+1}",
                    "term": t_name,
                    "plain": t_def,
                    "academic": t_def,
                })
            if len(glossary) >= 6:
                break

    sections = []
    for idx, blk in enumerate(blocks[:6]):
        lines = [ln.strip() for ln in blk.splitlines() if ln.strip()]
        first = lines[0]
        if first.startswith("[") and "]" in first:
            heading = _strip_slide_markers(first.strip("[]"))
            body = " ".join(lines[1:]) if len(lines) > 1 else heading
        else:
            heading = _strip_slide_markers(first[:72].rstrip(".:;"))
            body = " ".join(lines)
        sents = [s.strip() for s in re.split(r"(?<=[.!?])\s+", body) if len(s.strip()) > 12]
        summary = " ".join(sents[:2]) if sents else body[:240]
        metrics = re.findall(r"\b\d+(?:[.,–-]\d+)?\s*(?:%|₸|баллов|токенов|раз|с|сек)?\b", body)
        sec_tids = [g["id"] for g in glossary if g["term"].lower()[:5] in body.lower()]
        sections.append({
            "id": f"sec_{idx+1}",
            "title": heading or f"Раздел {idx+1}",
            "coreFacts": sents[:4] or [summary],
            "metrics": [m.strip() for m in metrics if m.strip()][:4],
            "termIds": sec_tids,
            "sourceExcerpt": body[:500],
        })

    kg = {
        "courseTitle": _strip_slide_markers(course_title or (sections[0]["title"] if sections else "Учебная лекция")),
        "domain": "general",
        "glossary": glossary,
        "sections": sections,
    }

    notes_sections = [
        {
            "id": s["id"],
            "title": s["title"],
            "summary": " ".join(s["coreFacts"][:2]),
            "keyPoints": s["coreFacts"][:3],
            "termIds": s["termIds"],
        }
        for s in sections
    ]
    notes_mm = {
        "notes": {
            "tldr": f"Лекция «{kg['courseTitle']}» раскрывает {len(sections)} ключевых направления и {len(glossary)} базовых терминов темы.",
            "sections": notes_sections,
            "examChecklist": [s["coreFacts"][0] for s in sections if s["coreFacts"]][:5],
        },
        "mindMap": {
            "centralTopic": kg["courseTitle"],
            "centralSummary": notes_sections[0]["summary"] if notes_sections else "",
            "branches": [
                {
                    "id": f"br_{i+1}",
                    "label": s["title"],
                    "summary": " ".join(s["coreFacts"][:2]),
                    "children": [
                        {"id": g["id"], "label": g["term"], "detail": g["plain"]}
                        for g in glossary
                        if g["id"] in s["termIds"]
                    ][:3],
                }
                for i, s in enumerate(sections)
            ],
        },
    }

    # Build 4-6 varied Motion Graphics v3 visual explainer scenes
    tpl_order = [
        "hook_spotlight",
        "mechanism_flow",
        "spatial_constellation",
        "anatomy_cutaway",
        "versus_balance",
        "cause_wave",
    ]
    icon_cycle = ["brain", "token", "network", "layers", "shield", "wave", "chart", "target"]
    g_terms = [g["term"] for g in glossary]
    scenes = []
    for i, s in enumerate(sections[:5]):
        tpl = tpl_order[i % len(tpl_order)]
        facts = s["coreFacts"]
        beats = [_clip_word_safe(f, 82) for f in (facts[:3] if len(facts) >= 3 else (facts + [s["title"]])[:3])]
        narration = " ".join(beats)
        visual = {}
        if tpl == "hook_spotlight":
            visual = {
                "highlightPhrase": (g_terms[0] if g_terms else s["title"].split()[0]),
                "coreLabel": _clip_word_safe(s["title"], 22),
                "coreIcon": "brain",
                "orbitNodes": [
                    {"label": _clip_word_safe(g["term"], 20), "sub": _clip_word_safe(g["plain"], 32), "icon": icon_cycle[k % len(icon_cycle)]}
                    for k, g in enumerate(glossary[:3])
                ] or [
                    {"label": "Основа", "sub": _clip_word_safe(s["title"], 28), "icon": "spark"},
                    {"label": "Механизм", "sub": "Принцип действия", "icon": "gear"},
                    {"label": "Результат", "sub": "Применение на практике", "icon": "target"},
                ],
            }
        elif tpl == "mechanism_flow":
            visual = {
                "inputLabel": "Входные данные",
                "outputLabel": "Готовый результат",
                "packetLabel": _clip_word_safe(g_terms[i % len(g_terms)] if g_terms else "Импульс", 14),
                "stages": [
                    {
                        "label": f"Шаг {k+1}",
                        "action": _clip_word_safe(f, 38),
                        "icon": icon_cycle[(k + 1) % len(icon_cycle)],
                        "metric": s["metrics"][k] if k < len(s["metrics"]) else "",
                    }
                    for k, f in enumerate((facts or [s["title"]])[:3])
                ],
            }
        elif tpl == "spatial_constellation":
            base_nodes = glossary[:5] if len(glossary) >= 3 else [{"term": s["title"][:18], "plain": ""}]
            coords = [(24, 34), (50, 26), (76, 38), (34, 68), (68, 66)]
            nodes = [
                {
                    "label": _clip_word_safe(g["term"], 20),
                    "group": k % 3,
                    "x": coords[k % len(coords)][0],
                    "y": coords[k % len(coords)][1],
                    "size": 3 if k == 0 else 2,
                }
                for k, g in enumerate(base_nodes)
            ]
            while len(nodes) < 4:
                k = len(nodes)
                nodes.append({"label": f"Узел {k+1}", "group": k % 3, "x": coords[k][0], "y": coords[k][1], "size": 2})
            visual = {
                "axisX": "Контекст",
                "axisY": "Связь смыслов",
                "nodes": nodes,
                "links": [
                    {"from": 0, "to": 1, "weight": 0.92, "label": "высокая"},
                    {"from": 1, "to": 2, "weight": 0.78, "label": ""},
                    {"from": 0, "to": 3, "weight": 0.65, "label": ""},
                    {"from": 2, "to": min(3, len(nodes) - 1), "weight": 0.55, "label": ""},
                ],
            }
        elif tpl == "anatomy_cutaway":
            zones = ["core", "middle", "outer", "risk"]
            visual = {
                "coreLabel": _clip_word_safe(s["title"], 20),
                "coreIcon": "layers",
                "cutawayMode": "concentric",
                "parts": [
                    {"label": _clip_word_safe(f.split("—")[0], 22), "role": _clip_word_safe(f, 42), "zone": zones[k % len(zones)], "icon": icon_cycle[k % len(icon_cycle)]}
                    for k, f in enumerate((facts or [s["title"]])[:3])
                ],
            }
        elif tpl == "versus_balance":
            visual = {
                "leftTitle": "Без метода",
                "leftIcon": "shield",
                "leftPoints": [_clip_word_safe(facts[0] if facts else "Риск потери смысла", 40), "Разрозненные данные"],
                "leftScore": 36,
                "rightTitle": "Подход лекции",
                "rightIcon": "spark",
                "rightPoints": [_clip_word_safe(facts[-1] if facts else s["title"], 40), "Точный системный результат"],
                "rightScore": 88,
                "verdict": _clip_word_safe(s["title"], 52),
            }
        else:
            visual = {
                "mode": "wave",
                "waveLabel": _clip_word_safe(s["title"], 32),
                "phases": [
                    {"label": f"Фаза {k+1}", "detail": _clip_word_safe(f, 36), "level": min(92, 35 + k * 24), "icon": "wave"}
                    for k, f in enumerate((facts or [s["title"]])[:3])
                ],
            }
        scenes.append({
            "id": f"scene_{i+1}",
            "sectionId": s["id"],
            "template": tpl,
            "kicker": "КЛЮЧЕВАЯ ТЕМА",
            "title": s["title"],
            "beats": beats,
            "highlightKeywords": [_extract_highlight_keyword(bt, g_terms) for bt in beats],
            "narration": narration,
            "visual": visual,
        })

    # Final synthesis scene
    scenes.append({
        "id": f"scene_{len(scenes)+1}",
        "sectionId": sections[-1]["id"] if sections else "sec_1",
        "template": "synthesis_orbit",
        "kicker": "ИТОГИ ЛЕКЦИИ",
        "title": "Главное для экзамена",
        "beats": [_clip_word_safe(s["title"] + ".", 78) for s in sections[:3]],
        "highlightKeywords": [_extract_highlight_keyword(s["title"], g_terms) for s in sections[:3]],
        "narration": "Подведём итог. " + " ".join(s["title"] + "." for s in sections[:3]),
        "visual": {
            "centerLabel": _clip_word_safe(kg["courseTitle"], 20),
            "takeaways": [
                {"label": _clip_word_safe(s["title"], 26), "detail": _clip_word_safe(s["coreFacts"][0] if s["coreFacts"] else "", 48), "icon": icon_cycle[k % len(icon_cycle)]}
                for k, s in enumerate(sections[:4])
            ],
            "closingLine": _clip_word_safe(notes_mm["notes"]["tldr"], 72),
        },
    })

    # Build quiz using real glossary terms + section summaries as balanced distractors
    questions = []
    if len(glossary) >= 2:
        for idx, g in enumerate(glossary[:6]):
            others = [o["plain"] for j, o in enumerate(glossary) if j != idx][:3]
            while len(others) < 3:
                others.append(sections[len(others) % len(sections)]["coreFacts"][0][:110])
            correct_pos = (idx + 1) % 4
            opts = others[:3]
            opts.insert(correct_pos, g["plain"])
            questions.append({
                "id": f"q_{len(questions)+1}",
                "sectionId": sections[idx % len(sections)]["id"],
                "category": "Понимание",
                "question": f"Какое определение наиболее точно раскрывает понятие «{g['term']}»?",
                "options": opts[:4],
                "correctIndex": correct_pos,
                "explanation": f"«{g['term']}» — {g['plain']}",
                "hint": f"Вспомните роль «{g['term']}» в теме «{kg['courseTitle']}».",
            })

    return _normalize_package(
        course_title,
        lang,
        kg,
        notes_mm,
        {"scenes": scenes},
        {"questions": questions},
        {"input": 0, "output": 0, "total": 0, "ttsTokens": 0},
        "local_demo_no_api_key",
        "local_fallback_no_key",
        raw,
    )


def _extract_svg_blocks_from_output(raw_output, expected_indices):
    """
    Resilient parser for Skill-05 output: supports raw <!-- SCENE N --> <svg>...</svg> blocks,
    positional <svg>...</svg> blocks, OR JSON {sceneSvgs|scenes:[...]} if a model returns JSON.
    """
    out = {}
    if isinstance(raw_output, dict):
        items = raw_output.get("sceneSvgs") or raw_output.get("scenes") or []
        for pos, item in enumerate(items):
            if not isinstance(item, dict):
                continue
            raw_svg = item.get("svg") or item.get("svgMarkup")
            if not isinstance(raw_svg, str):
                continue
            try:
                s_idx = int(item.get("sceneIndex"))
            except Exception:
                s_idx = expected_indices[pos] if pos < len(expected_indices) else pos
            out[s_idx] = raw_svg
        return out

    txt = str(raw_output or "")
    if not txt.strip():
        return out

    marker_pat = re.compile(r"<!--\s*SCENE\s*(\d+)\s*-->[\s\S]*?(<svg\b[\s\S]*?</svg>)", re.IGNORECASE)
    for m in marker_pat.finditer(txt):
        s_idx = int(m.group(1))
        out[s_idx] = m.group(2)
    if out:
        return out

    blocks = re.findall(r"<svg\b[\s\S]*?</svg>", txt, flags=re.IGNORECASE)
    if blocks:
        for pos, blk in enumerate(blocks):
            if pos < len(expected_indices):
                out[expected_indices[pos]] = blk
        return out

    try:
        parsed = _extract_json_from_text(txt)
        if isinstance(parsed, dict):
            return _extract_svg_blocks_from_output(parsed, expected_indices)
    except Exception:
        pass
    return out


async def _generate_scene_svgs_chunked(session, raw_scenes, lang="ru", preferred_model=None):
    """
    STAGE 3: Skill 05 (Vector SVG Animator) in parallel 2-scene chunks using raw XML output
    (ZERO JSON quote-escaping failures!) on the already-proven fast Flash/Lite model.
    Never fails the main study package — any scene without valid SVG falls back silently to v3 Canvas!
    """
    if not isinstance(raw_scenes, list) or not raw_scenes:
        return {}, {"input": 0, "output": 0, "total": 0}

    sys_05 = load_skill_prompt("05_svg_animator.md", lang)
    trimmed = raw_scenes[:6]
    chunks = [list(enumerate(trimmed[i : i + 2], start=i)) for i in range(0, len(trimmed), 2)]

    async def _run_chunk(chunk_items, delay_sec=0.0):
        if delay_sec > 0:
            await asyncio.sleep(delay_sec)
        expected_ids = [idx for idx, _ in chunk_items]
        payload = [
            {
                "sceneIndex": idx,
                "title": str(sc.get("title") or f"Сцена {idx+1}")[:60],
                "beats": [str(b)[:84] for b in (sc.get("beats") or [])[:5]],
                "visualBrief": str(sc.get("visualBrief") or sc.get("title") or "")[:450],
                "termCallouts": (sc.get("termCallouts") or [])[:3],
            }
            for idx, sc in chunk_items
        ]
        user_p = (
            f"Draw {len(payload)} unique subject-specific animated SVG illustrations (viewBox 0 0 1280 528). "
            f"Output raw <!-- SCENE N --> followed by <svg>...</svg> blocks ONLY:\n"
            f"{json.dumps(payload, ensure_ascii=False)}"
        )
        raw_out, u = await _call_gemini_json(
            session,
            sys_05,
            user_p,
            temperature=0.4,
            max_output_tokens=8192,
            fast_only=True,
            no_thinking=True,
            req_timeout=26,
            raw_text=True,
            preferred_model=preferred_model,
        )
        return expected_ids, raw_out, u

    svg_map = {}
    tok = {"input": 0, "output": 0, "total": 0}
    try:
        tasks = [_run_chunk(ch, delay_sec=i * 0.15) for i, ch in enumerate(chunks)]
        results = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=34.0)
        for res in results:
            if isinstance(res, Exception) or not isinstance(res, tuple):
                print(f"[Skill 05 SVG chunk fallback] {res}")
                continue
            expected_ids, raw_out, u = res
            tok["input"] += int(u.get("input") or 0)
            tok["output"] += int(u.get("output") or 0)
            tok["total"] += int(u.get("total") or 0)
            extracted = _extract_svg_blocks_from_output(raw_out, expected_ids)
            for s_idx, raw_svg in extracted.items():
                clean = sanitize_svg_markup(raw_svg, s_idx)
                if clean:
                    svg_map[s_idx] = clean
    except Exception as err:
        print(f"[Skill 05 SVG stage timeout/fallback] {err}")

    return svg_map, tok


async def _generate_package_async(course_title, lecture_text, glossary_text="", output_lang="ru"):
    clean_text = str(lecture_text or "").strip()[:MAX_INPUT_CHARS]
    clean_gloss = str(glossary_text or "").strip()[:6000]
    lang = str(output_lang or "ru").lower()[:2]

    if not GEMINI_API_KEY:
        return _build_local_fallback_package(course_title, clean_text, clean_gloss, lang)

    connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=6)
    async with aiohttp.ClientSession(connector=connector) as session:
        # STAGE 1: Skill 01 — Lecture Analyst & DHH Terminology Extractor
        sys_01 = load_skill_prompt("01_lecture_analyst.md", lang)
        user_01 = (
            f"Course / Topic Hint: {course_title or '(detect automatically)'}\n\n"
            f"Optional Glossary Provided by User:\n{clean_gloss or '(none)'}\n\n"
            f"Raw Lecture Material:\n{clean_text}"
        )
        kg, u1 = await _call_gemini_json(session, sys_01, user_01, temperature=0.25, max_output_tokens=6144, req_timeout=26)
        kg_compact = json.dumps(kg, ensure_ascii=False)
        proven_model = u1.get("model")

        # STAGE 2: Parallel Fan-Out — Skills 02, 03 (DHH Scriptwriter), 04 (uses proven working model first!)
        sys_02 = load_skill_prompt("02_notes_mindmap.md", lang)
        sys_03 = load_skill_prompt("03_video_director.md", lang)
        sys_04 = load_skill_prompt("04_quiz_master.md", lang)

        user_kg_prompt = f"Verified Core Knowledge Graph JSON:\n{kg_compact}"

        async def _staggered(delay, sys_p, temp):
            if delay > 0:
                await asyncio.sleep(delay)
            return await _call_gemini_json(
                session,
                sys_p,
                user_kg_prompt,
                temperature=temp,
                max_output_tokens=6144,
                req_timeout=30,
                preferred_model=proven_model,
            )

        res_02, res_03, res_04 = await asyncio.gather(
            _staggered(0.0, sys_02, 0.35),
            _staggered(0.12, sys_03, 0.45),
            _staggered(0.24, sys_04, 0.40),
        )
        notes_mm, u2 = res_02
        video_out, u3 = res_03
        quiz_out, u4 = res_04

        # STAGE 3: Skill 05 — Parallel 2-Scene Raw-SVG Animator on proven fast model (hard 34s cap, graceful Canvas fallback)
        raw_scenes = video_out.get("scenes") if isinstance(video_out.get("scenes"), list) else []
        svg_map, u5 = await _generate_scene_svgs_chunked(session, raw_scenes, lang, preferred_model=u3.get("model") or proven_model)
        for s_idx, sc in enumerate(raw_scenes):
            if isinstance(sc, dict) and s_idx in svg_map:
                sc["svgMarkup"] = svg_map[s_idx]
                sc["_svgSanitized"] = True

        usage_totals = {
            "input": u1["input"] + u2["input"] + u3["input"] + u4["input"] + u5["input"],
            "output": u1["output"] + u2["output"] + u3["output"] + u4["output"] + u5["output"],
            "total": u1["total"] + u2["total"] + u3["total"] + u4["total"] + u5["total"],
            "ttsTokens": 0,
        }
        return _normalize_package(
            course_title,
            lang,
            kg,
            notes_mm,
            video_out,
            quiz_out,
            usage_totals,
            u1["model"],
            "gemini_v4_svg_skills",
            clean_text,
        )


def compute_content_hash(course_title, lecture_text, glossary_text, output_lang):
    raw = f"v4s::{output_lang}::{str(course_title or '').strip()}::{str(glossary_text or '').strip()}::{str(lecture_text or '').strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_study_package_sync(course_title, lecture_text, glossary_text="", output_lang="ru"):
    return run_async(
        _generate_package_async(course_title, lecture_text, glossary_text, output_lang),
        timeout=140,
    )
