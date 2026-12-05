import asyncio
import hashlib
import json
import os
import re
import time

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
    "title_thesis",
    "step_flow",
    "comparison_split",
    "metric_chart",
    "architecture_layers",
    "summary_takeaways",
}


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


def _models_priority_list():
    models = []
    for m in [GEMINI_PRO_MODEL] + list(GEMINI_FALLBACK_MODELS):
        if m and m not in models:
            models.append(m)
    return models


async def _call_gemini_json(session, system_prompt, user_prompt, temperature=0.35, max_output_tokens=8192):
    if not GEMINI_API_KEY:
        raise RuntimeError("GEMINI_API_KEY is not configured")
    if aiohttp is None:
        raise RuntimeError("aiohttp is required for Gemini API calls")

    body = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"parts": [{"text": user_prompt}]}],
        "generationConfig": {
            "temperature": temperature,
            "maxOutputTokens": max_output_tokens,
            "responseMimeType": "application/json",
        },
    }

    last_err = None
    for model_id in _models_priority_list():
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent?key={GEMINI_API_KEY}"
        for attempt in range(2):
            try:
                async with session.post(url, json=body, timeout=aiohttp.ClientTimeout(total=75)) as resp:
                    raw = await resp.text()
                    if resp.status == 404:
                        last_err = f"Model {model_id} not available (404)"
                        break
                    if resp.status >= 400:
                        last_err = f"Gemini HTTP {resp.status} ({model_id}): {raw[:260]}"
                        if attempt == 0 and resp.status in (429, 500, 502, 503):
                            await asyncio.sleep(1.0)
                            continue
                        break
                    data = json.loads(raw)
                    cand = (data.get("candidates") or [{}])[0]
                    parts = (cand.get("content") or {}).get("parts") or []
                    text_out = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
                    parsed = _extract_json_from_text(text_out)
                    usage = data.get("usageMetadata") or {}
                    tok_in = int(usage.get("promptTokenCount") or 0)
                    tok_out = int(usage.get("candidatesTokenCount") or 0)
                    tok_tot = int(usage.get("totalTokenCount") or (tok_in + tok_out))
                    return parsed, {"input": tok_in, "output": tok_out, "total": tok_tot, "model": model_id}
            except Exception as err:
                last_err = f"{model_id}: {err}"
                if attempt == 0:
                    await asyncio.sleep(0.8)
    raise RuntimeError(last_err or "All Gemini models failed")


def _clip_word_safe(text, limit=92):
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(s) <= limit:
        return s
    cut = s[:limit].rsplit(" ", 1)[0].rstrip(" ,;:-–—")
    return (cut if len(cut) >= 24 else s[:limit].rstrip()) + "…"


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

    # Video Scenes (Motion Graphics v2)
    scenes = []
    template_cycle = ["title_thesis", "step_flow", "comparison_split", "metric_chart", "architecture_layers", "summary_takeaways"]
    raw_scenes = video_out.get("scenes") if isinstance(video_out.get("scenes"), list) else []
    for s_idx, sc in enumerate(raw_scenes[:6]):
        if not isinstance(sc, dict):
            continue
        tpl = str(sc.get("template") or template_cycle[s_idx % len(template_cycle)]).strip()
        if tpl not in VALID_TEMPLATES:
            tpl = template_cycle[s_idx % len(template_cycle)]
        beats = [str(b).strip() for b in (sc.get("beats") or []) if str(b).strip()][:3]
        narration = str(sc.get("narration") or " ".join(beats)).strip()
        if not beats and narration:
            parts = [p.strip() for p in re.split(r"(?<=[.!?])\s+", narration) if p.strip()]
            beats = parts[:3] or [narration[:95]]
        dur_est = round(max(9.0, min(20.0, len(narration) / 13.0 + 1.4)), 1)
        scenes.append({
            "id": str(sc.get("id") or f"scene_{s_idx+1}"),
            "sectionId": str(sc.get("sectionId") or f"sec_{min(len(sections), s_idx+1)}"),
            "template": tpl,
            "kicker": _strip_slide_markers(sc.get("kicker") or (course_title.split()[0] if course_title else "ТЕМА")),
            "title": _strip_slide_markers(sc.get("title") or f"Часть {s_idx+1}"),
            "beats": beats,
            "narration": narration,
            "caption": narration,
            "durationSec": dur_est,
            "visual": sc.get("visual") if isinstance(sc.get("visual"), dict) else {},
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
        "version": 2,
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
            ],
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

    # Build 4-6 varied Motion Graphics v2 scenes
    tpl_order = ["title_thesis", "step_flow", "comparison_split", "metric_chart", "architecture_layers", "summary_takeaways"]
    scenes = []
    for i, s in enumerate(sections[:5]):
        tpl = tpl_order[i % (len(tpl_order) - 1)]
        facts = s["coreFacts"]
        beats = [_clip_word_safe(f, 92) for f in (facts[:3] if len(facts) >= 3 else (facts + [s["title"]])[:3])]
        narration = " ".join(beats)
        visual = {}
        if tpl == "title_thesis":
            visual = {
                "thesis": facts[0] if facts else s["title"],
                "tags": [g["term"] for g in glossary[:3]] or [s["title"]],
            }
        elif tpl == "step_flow":
            visual = {
                "steps": [
                    {"title": f"Этап {k+1}", "detail": f[:64], "badge": s["metrics"][k] if k < len(s["metrics"]) else ""}
                    for k, f in enumerate((facts or [s["title"]])[:3])
                ]
            }
        elif tpl == "comparison_split":
            visual = {
                "comparison": {
                    "leftTitle": "Без системного подхода",
                    "leftItems": [facts[0][:56] if facts else "Повышенный риск ошибок", "Неравномерная нагрузка"],
                    "rightTitle": "Решение из лекции",
                    "rightItems": [facts[-1][:56] if facts else s["title"], "Устойчивый предсказуемый результат"],
                    "verdict": s["title"],
                }
            }
        elif tpl == "metric_chart":
            visual = {
                "metrics": [
                    {"label": f"Параметр {k+1}", "displayValue": m, "percent": min(95, 40 + k * 20), "note": s["title"][:36]}
                    for k, m in enumerate((s["metrics"] or ["75%", "60%", "90%"])[:3])
                ],
                "formula": s["title"],
            }
        else:
            visual = {
                "layers": [
                    {"title": f"Уровень {k+1}", "detail": f[:64], "accent": k == 0}
                    for k, f in enumerate((facts or [s["title"]])[:3])
                ]
            }
        scenes.append({
            "id": f"scene_{i+1}",
            "sectionId": s["id"],
            "template": tpl,
            "kicker": "КЛЮЧЕВАЯ ТЕМА",
            "title": s["title"],
            "beats": beats,
            "narration": narration,
            "visual": visual,
        })

    # Add summary scene
    scenes.append({
        "id": f"scene_{len(scenes)+1}",
        "sectionId": sections[-1]["id"] if sections else "sec_1",
        "template": "summary_takeaways",
        "kicker": "ИТОГИ ЛЕКЦИИ",
        "title": "Главное для экзамена",
        "beats": [s["title"][:85] + "." for s in sections[:3]],
        "narration": "Подведём итог. " + " ".join(s["title"] + "." for s in sections[:3]),
        "visual": {
            "takeaways": [{"title": s["title"][:44], "detail": (s["coreFacts"][0] if s["coreFacts"] else "")[:75]} for s in sections[:4]]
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


async def _generate_package_async(course_title, lecture_text, glossary_text="", output_lang="ru"):
    clean_text = str(lecture_text or "").strip()[:MAX_INPUT_CHARS]
    clean_gloss = str(glossary_text or "").strip()[:6000]
    lang = str(output_lang or "ru").lower()[:2]

    if not GEMINI_API_KEY:
        return _build_local_fallback_package(course_title, clean_text, clean_gloss, lang)

    connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=6)
    async with aiohttp.ClientSession(connector=connector) as session:
        # STAGE 1: Skill 01 — Lecture Analyst (Gemini Pro)
        sys_01 = load_skill_prompt("01_lecture_analyst.md", lang)
        user_01 = (
            f"Course / Topic Hint: {course_title or '(detect automatically)'}\n\n"
            f"Optional Glossary Provided by User:\n{clean_gloss or '(none)'}\n\n"
            f"Raw Lecture Material:\n{clean_text}"
        )
        kg, u1 = await _call_gemini_json(session, sys_01, user_01, temperature=0.25, max_output_tokens=6144)
        kg_compact = json.dumps(kg, ensure_ascii=False)

        # STAGE 2: Parallel Fan-Out — Skills 02, 03, 04 simultaneously (Gemini Pro)
        sys_02 = load_skill_prompt("02_notes_mindmap.md", lang)
        sys_03 = load_skill_prompt("03_video_director.md", lang)
        sys_04 = load_skill_prompt("04_quiz_master.md", lang)

        user_kg_prompt = f"Verified Core Knowledge Graph JSON:\n{kg_compact}"

        res_02, res_03, res_04 = await asyncio.gather(
            _call_gemini_json(session, sys_02, user_kg_prompt, temperature=0.35, max_output_tokens=6144),
            _call_gemini_json(session, sys_03, user_kg_prompt, temperature=0.45, max_output_tokens=6144),
            _call_gemini_json(session, sys_04, user_kg_prompt, temperature=0.40, max_output_tokens=6144),
        )
        notes_mm, u2 = res_02
        video_out, u3 = res_03
        quiz_out, u4 = res_04

        usage_totals = {
            "input": u1["input"] + u2["input"] + u3["input"] + u4["input"],
            "output": u1["output"] + u2["output"] + u3["output"] + u4["output"],
            "total": u1["total"] + u2["total"] + u3["total"] + u4["total"],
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
            "gemini_pro_skills",
            clean_text,
        )


def compute_content_hash(course_title, lecture_text, glossary_text, output_lang):
    raw = f"v2::{output_lang}::{str(course_title or '').strip()}::{str(glossary_text or '').strip()}::{str(lecture_text or '').strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_study_package_sync(course_title, lecture_text, glossary_text="", output_lang="ru"):
    return run_async(
        _generate_package_async(course_title, lecture_text, glossary_text, output_lang),
        timeout=150,
    )
