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

# ---- Motion Scene Graph v5 Schema & Validator ----
VALID_SG_ENGINES = {
    "token_pipeline",
    "attention_arcs",
    "world_duel",
    "flow_blueprint",
    "cutaway_inspector",
    "probability_race",
    "wave_dynamics",
    "concept_constellation",
    "scale_fulcrum",
    "hero_dissection",
}
VALID_SG_ROLES = {"burg", "teal", "indigo", "amber", "risk", "neutral", "muted", "good"}
VALID_SG_ART_FILLS = {
    "burg", "burg_soft", "teal", "teal_soft", "indigo", "indigo_soft",
    "amber", "amber_soft", "risk", "risk_soft", "surface", "soft", "ink", "muted", "none",
}
VALID_SG_KINETICS = {
    "spring_pop", "trim_draw", "packet_flow", "vox_highlight",
    "counter_roll", "physics_motion", "spotlight_dim",
}
VALID_SG_PROPS = {
    "brain_neural", "microchip", "token_blocks", "database_rag", "shield_lock",
    "building_isolated", "building_cracked", "seismic_wave", "prism_light",
    "server_rack", "network_globe", "dna_helix", "heart_organ", "molecule",
    "atom_orbit", "balance_gavel", "coin_stack", "chart_growth", "funnel_flow",
    "gear_system", "rocket_orbit", "book_knowledge", "compass_target",
    "magnifying_glass", "spark_idea", "warning_alert", "clock_cycle",
    "layers_stack", "factory_pipeline", "leaf_eco", "bridge_truss",
    "microphone_wave", "eye_vision", "key_access", "cloud_compute", "document_page",
}
_SAFE_SVG_PATH_RE = re.compile(r"^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+\-]+$")


def _sg_beat(val, max_beat=4, default=0):
    try:
        return max(0, min(max_beat, int(val)))
    except Exception:
        return max(0, min(max_beat, default))


def _sg_role(val, default="neutral"):
    r = str(val or "").strip().lower()
    return r if r in VALID_SG_ROLES else default


def _sg_prop(val, default="spark_idea"):
    p = str(val or "").strip().lower()
    return p if p in VALID_SG_PROPS else default


def _sg_num(val, lo, hi, default):
    try:
        n = float(val)
        return max(lo, min(hi, n))
    except Exception:
        return default


def _sanitize_custom_art(raw_art):
    if not isinstance(raw_art, dict):
        return None
    raw_paths = raw_art.get("paths")
    if not isinstance(raw_paths, list) or not raw_paths:
        return None
    clean_paths = []
    for item in raw_paths[:10]:
        if not isinstance(item, dict):
            continue
        d = re.sub(r"\s+", " ", str(item.get("d") or "").strip())
        if len(d) < 4 or len(d) > 600 or not _SAFE_SVG_PATH_RE.match(d):
            continue
        fill = str(item.get("fill") or "teal_soft").strip().lower()
        stroke = str(item.get("stroke") or "teal").strip().lower()
        clean_paths.append({
            "d": d,
            "fill": fill if fill in VALID_SG_ART_FILLS else "none",
            "stroke": stroke if stroke in VALID_SG_ART_FILLS else "ink",
            "strokeWidth": round(_sg_num(item.get("strokeWidth"), 1.0, 8.0, 2.5), 1),
        })
    return {"paths": clean_paths} if clean_paths else None


def sanitize_scene_graph(raw_sg, max_beat=4):
    """Validates and normalizes a Skill-05 v5 Motion Scene Graph JSON object (zero raw pixel guessing, XSS-proof)."""
    if not isinstance(raw_sg, dict):
        return None
    eng = str(raw_sg.get("engine") or "").strip().lower()
    if eng not in VALID_SG_ENGINES:
        return None

    kinetics = [str(k).strip().lower() for k in (raw_sg.get("kinetics") or []) if str(k).strip().lower() in VALID_SG_KINETICS][:4]
    if not kinetics:
        kinetics = ["spring_pop", "trim_draw", "packet_flow"]

    out = {"engine": eng, "kinetics": kinetics}

    tk = raw_sg.get("takeaway")
    if isinstance(tk, dict) and str(tk.get("text") or "").strip():
        out["takeaway"] = {
            "text": _clip_word_safe(tk.get("text"), 62),
            "highlight": _clip_word_safe(tk.get("highlight") or "", 24),
            "beat": _sg_beat(tk.get("beat"), max_beat, max(0, max_beat - 1)),
        }

    if eng == "token_pipeline":
        tokens = []
        for idx, t in enumerate((raw_sg.get("tokens") or [])[:5]):
            if isinstance(t, dict) and str(t.get("label") or "").strip():
                tokens.append({
                    "label": _clip_word_safe(t.get("label"), 18),
                    "sub": _clip_word_safe(t.get("sub") or "", 14),
                    "role": _sg_role(t.get("role"), ["burg", "teal", "indigo", "amber"][idx % 4]),
                    "beat": _sg_beat(t.get("beat"), max_beat, 1),
                })
        cells = []
        for idx, c in enumerate((raw_sg.get("outputCells") or [])[:6]):
            if isinstance(c, dict) and str(c.get("label") or "").strip():
                cells.append({
                    "label": _clip_word_safe(c.get("label"), 14),
                    "role": _sg_role(c.get("role"), ["teal", "indigo", "burg"][idx % 3]),
                    "beat": _sg_beat(c.get("beat"), max_beat, 2),
                })
        if len(tokens) < 2:
            return None
        out["inputLabel"] = _clip_word_safe(raw_sg.get("inputLabel") or "Входные данные", 24)
        out["inputBar"] = _clip_word_safe(raw_sg.get("inputBar") or " ".join(t["label"] for t in tokens), 44)
        out["tokens"] = tokens
        out["outputTitle"] = _clip_word_safe(raw_sg.get("outputTitle") or "Результат обработки", 26)
        out["outputCells"] = cells or [{"label": "0.84", "role": "teal", "beat": 2}, {"label": "−0.21", "role": "indigo", "beat": 2}, {"label": "0.95", "role": "burg", "beat": 2}, {"label": "0.42", "role": "amber", "beat": 2}]
        out["flowNote"] = _clip_word_safe(raw_sg.get("flowNote") or "", 24)

    elif eng == "attention_arcs":
        items = []
        item_ids = set()
        for idx, it in enumerate((raw_sg.get("items") or [])[:6]):
            if isinstance(it, dict) and str(it.get("label") or "").strip():
                iid = str(it.get("id") or f"w{idx+1}")[:16]
                item_ids.add(iid)
                items.append({
                    "id": iid,
                    "label": _clip_word_safe(it.get("label"), 18),
                    "sub": _clip_word_safe(it.get("sub") or "", 16),
                    "role": _sg_role(it.get("role"), "burg" if idx == 0 else "neutral"),
                    "beat": _sg_beat(it.get("beat"), max_beat, 0 if idx < 3 else 1),
                })
        links = []
        for lk in (raw_sg.get("links") or [])[:4]:
            if isinstance(lk, dict):
                fr = str(lk.get("from") or "")
                to = str(lk.get("to") or "")
                if fr in item_ids and to in item_ids and fr != to:
                    links.append({
                        "from": fr,
                        "to": to,
                        "weight": round(_sg_num(lk.get("weight"), 0.15, 1.0, 0.8), 2),
                        "label": _clip_word_safe(lk.get("label") or "", 14),
                        "role": _sg_role(lk.get("role"), "burg"),
                        "beat": _sg_beat(lk.get("beat"), max_beat, 2),
                        "pulse": bool(lk.get("pulse", True)),
                    })
        if len(items) < 3:
            return None
        if not links:
            links.append({"from": items[-1]["id"], "to": items[0]["id"], "weight": 0.9, "label": "связь", "role": "burg", "beat": 2, "pulse": True})
        out["items"] = items
        out["links"] = links

    elif eng == "world_duel":
        def _clean_side(side, def_title, def_prop, def_mood, def_beat):
            s = side if isinstance(side, dict) else {}
            pts = [_clip_word_safe(p, 38) for p in (s.get("points") or [])[:3] if str(p or "").strip()]
            return {
                "title": _clip_word_safe(s.get("title") or def_title, 26),
                "prop": _sg_prop(s.get("prop"), def_prop),
                "mood": str(s.get("mood") or def_mood).lower() if str(s.get("mood") or "").lower() in ("risk", "muted", "good", "burg") else def_mood,
                "metric": _clip_word_safe(s.get("metric") or "", 18),
                "points": pts or [def_title],
                "beat": _sg_beat(s.get("beat"), max_beat, def_beat),
            }
        out["left"] = _clean_side(raw_sg.get("left"), "До подхода", "warning_alert", "risk", 0)
        out["right"] = _clean_side(raw_sg.get("right"), "Новый подход", "shield_lock", "good", 1)

    elif eng == "token_pipeline":
        toks = out.get("tokens") or []
        min_tok = min((int(t.get("beat", 0)) for t in toks if isinstance(t, dict)), default=0)
        for c in (out.get("outputCells") or []):
            if isinstance(c, dict):
                c["beat"] = min(max_beat, max(int(c.get("beat", min_tok)), min_tok))
    elif eng == "attention_arcs":
        item_beats = {it["id"]: int(it.get("beat", 0)) for it in (out.get("items") or []) if isinstance(it, dict)}
        for lk in (out.get("links") or []):
            if isinstance(lk, dict):
                fb = item_beats.get(lk.get("from"), 0)
                tb = item_beats.get(lk.get("to"), 0)
                lk["beat"] = min(max_beat, max(int(lk.get("beat", 0)), fb, tb))
    elif eng == "concept_constellation":
        node_beats = {nd["id"]: int(nd.get("beat", 0)) for nd in (out.get("nodes") or []) if isinstance(nd, dict)}
        for lk in (out.get("links") or []):
            if isinstance(lk, dict):
                fb = node_beats.get(lk.get("from"), 0)
                tb = node_beats.get(lk.get("to"), 0)
                lk["beat"] = min(max_beat, max(int(lk.get("beat", 0)), fb, tb))
    elif eng == "wave_dynamics":
        s0_b = int((out.get("series") or [{}])[0].get("beat", 0))
        for mk in (out.get("markers") or []):
            if isinstance(mk, dict):
                mk["beat"] = min(max_beat, max(int(mk.get("beat", 0)), s0_b))
    elif eng == "flow_blueprint":
        nodes = []
        node_ids = set()
        for idx, nd in enumerate((raw_sg.get("nodes") or [])[:6]):
            if isinstance(nd, dict) and str(nd.get("label") or "").strip():
                nid = str(nd.get("id") or f"n{idx+1}")[:16]
                node_ids.add(nid)
                nodes.append({
                    "id": nid,
                    "label": _clip_word_safe(nd.get("label"), 22),
                    "sub": _clip_word_safe(nd.get("sub") or "", 28),
                    "prop": _sg_prop(nd.get("prop"), "gear_system"),
                    "col": int(_sg_num(nd.get("col"), 0, 3, idx % 4)),
                    "row": int(_sg_num(nd.get("row"), 0, 1, idx // 4)),
                    "role": _sg_role(nd.get("role"), ["burg", "teal", "indigo", "amber"][idx % 4]),
                    "beat": _sg_beat(nd.get("beat"), max_beat, min(max_beat, idx)),
                })
        if len(nodes) < 2:
            return None
        edges = []
        for ed in (raw_sg.get("edges") or [])[:6]:
            if isinstance(ed, dict):
                fr = str(ed.get("from") or "")
                to = str(ed.get("to") or "")
                if fr in node_ids and to in node_ids and fr != to:
                    st = str(ed.get("style") or "flow").lower()
                    edges.append({
                        "from": fr,
                        "to": to,
                        "label": _clip_word_safe(ed.get("label") or "", 18),
                        "style": st if st in ("flow", "feedback", "branch") else "flow",
                        "role": _sg_role(ed.get("role"), "teal"),
                        "beat": _sg_beat(ed.get("beat"), max_beat, 1),
                    })
        if not edges:
            for i in range(len(nodes) - 1):
                edges.append({"from": nodes[i]["id"], "to": nodes[i + 1]["id"], "label": "", "style": "flow", "role": "burg", "beat": min(max_beat, i + 1)})
        zones = []
        for z in (raw_sg.get("zones") or [])[:2]:
            if isinstance(z, dict) and str(z.get("label") or "").strip():
                cols = z.get("cols") if isinstance(z.get("cols"), list) and len(z.get("cols")) >= 2 else [0, 1]
                c0 = int(_sg_num(cols[0], 0, 3, 0))
                c1 = int(_sg_num(cols[1], c0, 3, c0))
                zones.append({"label": _clip_word_safe(z.get("label"), 24), "cols": [c0, c1], "role": _sg_role(z.get("role"), "teal")})
        out["nodes"] = nodes
        out["edges"] = edges
        out["zones"] = zones

    elif eng == "cutaway_inspector":
        layers = []
        for idx, ly in enumerate((raw_sg.get("layers") or [])[:4]):
            if isinstance(ly, dict) and str(ly.get("label") or "").strip():
                layers.append({
                    "label": _clip_word_safe(ly.get("label"), 24),
                    "sub": _clip_word_safe(ly.get("sub") or "", 36),
                    "role": _sg_role(ly.get("role"), ["burg", "teal", "indigo", "amber"][idx % 4]),
                    "beat": _sg_beat(ly.get("beat"), max_beat, idx),
                })
        if len(layers) < 2:
            return None
        mode = str(raw_sg.get("mode") or "layers").lower()
        out["mode"] = mode if mode in ("layers", "concentric") else "layers"
        out["coreProp"] = _sg_prop(raw_sg.get("coreProp"), "layers_stack")
        out["coreLabel"] = _clip_word_safe(raw_sg.get("coreLabel") or layers[0]["label"], 22)
        out["layers"] = layers

    elif eng == "probability_race":
        bars = []
        for idx, br in enumerate((raw_sg.get("bars") or [])[:5]):
            if isinstance(br, dict) and str(br.get("label") or "").strip():
                val = _sg_num(br.get("value"), 1, 1000000, 50)
                bars.append({
                    "label": _clip_word_safe(br.get("label"), 24),
                    "value": val,
                    "display": _clip_word_safe(br.get("display") or str(round(val)), 14),
                    "role": _sg_role(br.get("role"), "burg" if idx == 0 else "teal"),
                    "winner": bool(br.get("winner", idx == 0)),
                    "beat": _sg_beat(br.get("beat"), max_beat, min(max_beat, idx)),
                })
        if len(bars) < 2:
            return None
        out["subtitle"] = _clip_word_safe(raw_sg.get("subtitle") or "", 38)
        out["unit"] = _clip_word_safe(raw_sg.get("unit") or "", 8)
        out["bars"] = bars
        out["formula"] = _clip_word_safe(raw_sg.get("formula") or "", 40)

    elif eng == "wave_dynamics":
        series = []
        for idx, sr in enumerate((raw_sg.get("series") or [])[:2]):
            if isinstance(sr, dict) and isinstance(sr.get("points"), list) and len(sr["points"]) >= 4:
                pts = [round(_sg_num(p, 5, 95, 40), 1) for p in sr["points"][:10]]
                series.append({
                    "label": _clip_word_safe(sr.get("label") or f"Кривая {idx+1}", 22),
                    "role": _sg_role(sr.get("role"), "burg" if idx == 0 else "teal"),
                    "points": pts,
                    "fill": bool(sr.get("fill", idx == 0)),
                    "beat": _sg_beat(sr.get("beat"), max_beat, idx),
                })
        if not series:
            return None
        markers = []
        for mk in (raw_sg.get("markers") or [])[:3]:
            if isinstance(mk, dict) and str(mk.get("label") or "").strip():
                markers.append({
                    "xPct": round(_sg_num(mk.get("xPct"), 0.08, 0.92, 0.5), 2),
                    "label": _clip_word_safe(mk.get("label"), 22),
                    "role": _sg_role(mk.get("role"), "burg"),
                    "beat": _sg_beat(mk.get("beat"), max_beat, 2),
                })
        out["xLabel"] = _clip_word_safe(raw_sg.get("xLabel") or "Время / Этап", 24)
        out["yLabel"] = _clip_word_safe(raw_sg.get("yLabel") or "Уровень", 24)
        out["series"] = series
        out["markers"] = markers
        th = raw_sg.get("threshold")
        if isinstance(th, dict) and th.get("y") is not None:
            out["threshold"] = {"y": round(_sg_num(th.get("y"), 10, 90, 50), 1), "label": _clip_word_safe(th.get("label") or "Порог", 20)}

    elif eng == "concept_constellation":
        nodes = []
        nids = set()
        for idx, nd in enumerate((raw_sg.get("nodes") or [])[:6]):
            if isinstance(nd, dict) and str(nd.get("label") or "").strip():
                nid = str(nd.get("id") or f"c{idx+1}")[:16]
                nids.add(nid)
                nodes.append({
                    "id": nid,
                    "label": _clip_word_safe(nd.get("label"), 20),
                    "x": round(_sg_num(nd.get("x"), 14, 86, 20 + (idx * 13) % 66), 1),
                    "y": round(_sg_num(nd.get("y"), 16, 84, 28 + (idx * 21) % 52), 1),
                    "size": int(_sg_num(nd.get("size"), 1, 3, 2)),
                    "role": _sg_role(nd.get("role"), ["burg", "teal", "indigo", "amber"][idx % 4]),
                    "beat": _sg_beat(nd.get("beat"), max_beat, min(max_beat, idx // 2)),
                })
        if len(nodes) < 3:
            return None
        clusters = []
        for cl in (raw_sg.get("clusters") or [])[:3]:
            if isinstance(cl, dict) and str(cl.get("label") or "").strip():
                clusters.append({
                    "label": _clip_word_safe(cl.get("label"), 20),
                    "role": _sg_role(cl.get("role"), "teal"),
                    "cx": round(_sg_num(cl.get("cx"), 18, 82, 35), 1),
                    "cy": round(_sg_num(cl.get("cy"), 20, 80, 50), 1),
                    "r": round(_sg_num(cl.get("r"), 14, 32, 22), 1),
                })
        links = []
        for lk in (raw_sg.get("links") or [])[:5]:
            if isinstance(lk, dict):
                fr, to = str(lk.get("from") or ""), str(lk.get("to") or "")
                if fr in nids and to in nids and fr != to:
                    links.append({
                        "from": fr,
                        "to": to,
                        "label": _clip_word_safe(lk.get("label") or "", 12),
                        "weight": round(_sg_num(lk.get("weight"), 0.2, 1.0, 0.8), 2),
                        "beat": _sg_beat(lk.get("beat"), max_beat, 2),
                    })
        out["xLabel"] = _clip_word_safe(raw_sg.get("xLabel") or "Семантика", 24)
        out["yLabel"] = _clip_word_safe(raw_sg.get("yLabel") or "Контекст", 24)
        out["clusters"] = clusters
        out["nodes"] = nodes
        out["links"] = links

    elif eng == "scale_fulcrum":
        def _clean_w(arr, def_role, def_beat):
            res = []
            for idx, w in enumerate((arr or [])[:3]):
                if isinstance(w, dict) and str(w.get("label") or "").strip():
                    res.append({
                        "label": _clip_word_safe(w.get("label"), 20),
                        "weight": round(_sg_num(w.get("weight"), 1, 5, 2), 1),
                        "role": _sg_role(w.get("role"), def_role),
                        "beat": _sg_beat(w.get("beat"), max_beat, def_beat + idx),
                    })
            return res
        lw = _clean_w(raw_sg.get("leftWeights"), "risk", 0)
        rw = _clean_w(raw_sg.get("rightWeights"), "teal", 1)
        if not lw or not rw:
            return None
        out["leftTitle"] = _clip_word_safe(raw_sg.get("leftTitle") or "Издержки / Риск", 22)
        out["rightTitle"] = _clip_word_safe(raw_sg.get("rightTitle") or "Польза / Эффект", 22)
        out["tilt"] = round(_sg_num(raw_sg.get("tilt"), -0.8, 0.8, 0.35), 2)
        out["leftWeights"] = lw
        out["rightWeights"] = rw

    elif eng == "hero_dissection":
        callouts = []
        for idx, c in enumerate((raw_sg.get("callouts") or [])[:4]):
            if isinstance(c, dict) and str(c.get("term") or "").strip():
                side = str(c.get("side") or ("left" if idx % 2 == 0 else "right")).lower()
                callouts.append({
                    "side": side if side in ("left", "right") else ("left" if idx % 2 == 0 else "right"),
                    "term": _clip_word_safe(c.get("term"), 22),
                    "detail": _clip_word_safe(c.get("detail") or "", 34),
                    "role": _sg_role(c.get("role"), ["burg", "teal", "indigo", "amber"][idx % 4]),
                    "beat": _sg_beat(c.get("beat"), max_beat, min(max_beat, idx + 1)),
                })
        if len(callouts) < 2:
            return None
        out["heroProp"] = _sg_prop(raw_sg.get("heroProp"), "brain_neural")
        custom_art = _sanitize_custom_art(raw_sg.get("customArt"))
        if custom_art:
            out["customArt"] = custom_art
        out["heroLabel"] = _clip_word_safe(raw_sg.get("heroLabel") or "Главный объект", 24)
        out["heroSub"] = _clip_word_safe(raw_sg.get("heroSub") or "", 32)
        out["callouts"] = callouts

    return _normalize_scene_graph_beats(out, max_beat)


def _normalize_scene_graph_beats(out, max_beat=4):
    """Guarantees every sceneGraph starts animating immediately on Beat 0 (never blank at 00:00 or delayed to mid-scene)."""
    if not isinstance(out, dict):
        return out
    eng = out.get("engine")

    def _primary_items():
        if eng == "token_pipeline":
            return out.get("tokens") or []
        if eng == "attention_arcs":
            return out.get("items") or []
        if eng == "world_duel":
            return [x for x in (out.get("left"), out.get("right")) if isinstance(x, dict)]
        if eng in ("flow_blueprint", "concept_constellation"):
            return out.get("nodes") or []
        if eng == "cutaway_inspector":
            return out.get("layers") or []
        if eng == "probability_race":
            return out.get("bars") or []
        if eng == "wave_dynamics":
            return out.get("series") or []
        if eng == "scale_fulcrum":
            return (out.get("leftWeights") or []) + (out.get("rightWeights") or [])
        if eng == "hero_dissection":
            return out.get("callouts") or []
        return []

    def _all_timed_items():
        items = list(_primary_items())
        for key in ("outputCells", "links", "edges", "markers"):
            arr = out.get(key)
            if isinstance(arr, list):
                items.extend(x for x in arr if isinstance(x, dict))
        if isinstance(out.get("takeaway"), dict):
            items.append(out["takeaway"])
        return items

    primaries = _primary_items()
    if primaries:
        min_b = min(int(x.get("beat", 0)) for x in primaries if isinstance(x, dict))
        # For token_pipeline, inputBar is already visible on beat 0; only rebase if tokens start >= 2
        if (eng == "token_pipeline" and min_b >= 2) or (eng != "token_pipeline" and min_b > 0):
            shift = min_b - 1 if eng == "token_pipeline" else min_b
            for it in _all_timed_items():
                if "beat" in it:
                    it["beat"] = max(0, min(max_beat, int(it["beat"]) - shift))

    if eng == "probability_race":
        bars = out.get("bars") or []
        if bars:
            bars[0]["beat"] = 0
            if len(bars) >= 3 and int(bars[1].get("beat", 1)) > 1:
                bars[1]["beat"] = 0
    elif eng == "world_duel":
        if isinstance(out.get("left"), dict):
            out["left"]["beat"] = 0
        if isinstance(out.get("right"), dict) and int(out["right"].get("beat", 1)) > 1:
            out["right"]["beat"] = 1
    elif eng == "token_pipeline":
        toks = out.get("tokens") or []
        min_tok = min((int(t.get("beat", 0)) for t in toks if isinstance(t, dict)), default=0)
        for c in (out.get("outputCells") or []):
            if isinstance(c, dict):
                c["beat"] = min(max_beat, max(int(c.get("beat", min_tok)), min_tok))
    elif eng == "attention_arcs":
        item_beats = {it["id"]: int(it.get("beat", 0)) for it in (out.get("items") or []) if isinstance(it, dict)}
        for lk in (out.get("links") or []):
            if isinstance(lk, dict):
                fb = item_beats.get(lk.get("from"), 0)
                tb = item_beats.get(lk.get("to"), 0)
                lk["beat"] = min(max_beat, max(int(lk.get("beat", 0)), fb, tb))
    elif eng == "concept_constellation":
        node_beats = {nd["id"]: int(nd.get("beat", 0)) for nd in (out.get("nodes") or []) if isinstance(nd, dict)}
        for lk in (out.get("links") or []):
            if isinstance(lk, dict):
                fb = node_beats.get(lk.get("from"), 0)
                tb = node_beats.get(lk.get("to"), 0)
                lk["beat"] = min(max_beat, max(int(lk.get("beat", 0)), fb, tb))
    elif eng == "wave_dynamics":
        s0_b = int((out.get("series") or [{}])[0].get("beat", 0))
        for mk in (out.get("markers") or []):
            if isinstance(mk, dict):
                mk["beat"] = min(max_beat, max(int(mk.get("beat", 0)), s0_b))
    elif eng == "flow_blueprint":
        node_beats = {nd["id"]: int(nd.get("beat", 0)) for nd in (out.get("nodes") or []) if isinstance(nd, dict)}
        for ed in (out.get("edges") or []):
            if isinstance(ed, dict):
                fb = node_beats.get(ed.get("from"), 0)
                tb = node_beats.get(ed.get("to"), 0)
                ed["beat"] = max(int(ed.get("beat", 0)), fb, tb)
                ed["beat"] = min(max_beat, ed["beat"])
    elif eng == "hero_dissection":
        callouts = out.get("callouts") or []
        # Auto-balance left/right so renderer (max 2 per side) never silently drops callouts
        left_cnt = sum(1 for c in callouts if c.get("side") == "left")
        right_cnt = len(callouts) - left_cnt
        if left_cnt > 2 or right_cnt > 2:
            for idx, c in enumerate(callouts):
                c["side"] = "left" if idx % 2 == 0 else "right"
        if callouts:
            callouts[0]["beat"] = 0

    return out


def _build_local_scene_graph(sc, idx, glossary):
    """Synthesizes rich v5 sceneGraph objects in local/offline fallback mode so SceneCompiler always runs."""
    title = _clip_word_safe(sc.get("title") or f"Тема {idx+1}", 26)
    beats = sc.get("beats") or [title]
    g_list = glossary or []
    engines = ["attention_arcs", "token_pipeline", "world_duel", "flow_blueprint", "probability_race", "hero_dissection"]
    eng = engines[idx % len(engines)]

    if eng == "attention_arcs":
        words = [g["term"] for g in g_list[:4]] or ["Вход", "Контекст", "Анализ", "Вывод"]
        while len(words) < 4:
            words.append(f"Узел {len(words)+1}")
        return sanitize_scene_graph({
            "engine": "attention_arcs",
            "kinetics": ["spring_pop", "trim_draw", "packet_flow"],
            "items": [
                {"id": f"w{i+1}", "label": _clip_word_safe(w, 16), "sub": "фокус" if i == 0 else "", "role": ["burg", "teal", "indigo", "amber"][i % 4], "beat": 0 if i < 2 else 1}
                for i, w in enumerate(words[:5])
            ],
            "links": [
                {"from": "w4", "to": "w1", "weight": 0.94, "label": "94%", "role": "burg", "beat": 1, "pulse": True},
                {"from": "w3", "to": "w2", "weight": 0.68, "label": "68%", "role": "teal", "beat": 2, "pulse": True},
            ],
            "takeaway": {"text": _clip_word_safe(beats[-1], 56), "highlight": _clip_word_safe(words[0], 18), "beat": 2},
        }, max_beat=max(2, len(beats) - 1))

    if eng == "token_pipeline":
        toks = [g["term"] for g in g_list[:4]]
        while len(toks) < 3:
            toks.append(f"Блок {len(toks)+1}")
        return sanitize_scene_graph({
            "engine": "token_pipeline",
            "kinetics": ["spring_pop", "trim_draw", "packet_flow"],
            "inputLabel": "Входной поток",
            "inputBar": _clip_word_safe(title, 38),
            "tokens": [
                {"label": _clip_word_safe(t, 15), "sub": f"#{1024 + i * 37}", "role": ["burg", "teal", "indigo", "amber"][i % 4], "beat": 1}
                for i, t in enumerate(toks[:4])
            ],
            "outputTitle": "Векторное представление",
            "outputCells": [
                {"label": "0.92", "role": "burg", "beat": 2},
                {"label": "0.41", "role": "teal", "beat": 2},
                {"label": "−0.18", "role": "indigo", "beat": 2},
                {"label": "0.87", "role": "amber", "beat": 2},
            ],
            "flowNote": "Кодирование",
            "takeaway": {"text": _clip_word_safe(beats[-1], 56), "highlight": _clip_word_safe(toks[0], 18), "beat": 2},
        }, max_beat=max(2, len(beats) - 1))

    if eng == "world_duel":
        return sanitize_scene_graph({
            "engine": "world_duel",
            "kinetics": ["spring_pop", "physics_motion", "vox_highlight"],
            "left": {
                "title": "Классический подход",
                "prop": "warning_alert",
                "mood": "risk",
                "metric": "Высокий риск",
                "points": [_clip_word_safe(beats[0], 34), "Ограниченный контекст"],
                "beat": 0,
            },
            "right": {
                "title": _clip_word_safe(title, 24),
                "prop": "shield_lock",
                "mood": "good",
                "metric": "+85% точность",
                "points": [_clip_word_safe(beats[-1], 34), "Проверенный системный результат"],
                "beat": 1,
            },
            "takeaway": {"text": _clip_word_safe(beats[-1], 56), "highlight": "точность", "beat": 2},
        }, max_beat=max(2, len(beats) - 1))

    if eng == "flow_blueprint":
        return sanitize_scene_graph({
            "engine": "flow_blueprint",
            "kinetics": ["spring_pop", "trim_draw", "packet_flow"],
            "nodes": [
                {"id": "n1", "label": "Источник", "sub": "Материалы курса", "prop": "document_page", "col": 0, "row": 0, "role": "indigo", "beat": 0},
                {"id": "n2", "label": _clip_word_safe(g_list[0]["term"] if g_list else "Анализ", 18), "sub": "Поиск и отбор", "prop": "database_rag", "col": 1, "row": 0, "role": "teal", "beat": 1},
                {"id": "n3", "label": "Синтез", "sub": "Точный ответ", "prop": "brain_neural", "col": 2, "row": 0, "role": "burg", "beat": 2},
            ],
            "edges": [
                {"from": "n1", "to": "n2", "label": "индекс", "style": "flow", "role": "teal", "beat": 1},
                {"from": "n2", "to": "n3", "label": "факты", "style": "flow", "role": "burg", "beat": 2},
            ],
            "takeaway": {"text": _clip_word_safe(beats[-1], 56), "highlight": "", "beat": 2},
        }, max_beat=max(2, len(beats) - 1))

    if eng == "probability_race":
        labels = [g["term"] for g in g_list[:4]] or ["Ключевой фактор", "Поддержка", "Контекст", "Фон"]
        vals = [86, 64, 42, 24]
        return sanitize_scene_graph({
            "engine": "probability_race",
            "kinetics": ["spring_pop", "counter_roll", "vox_highlight"],
            "subtitle": _clip_word_safe(title, 34),
            "unit": "%",
            "bars": [
                {"label": _clip_word_safe(lbl, 20), "value": vals[i], "display": f"{vals[i]}%", "role": ["burg", "teal", "indigo", "amber"][i % 4], "winner": i == 0, "beat": min(2, i)}
                for i, lbl in enumerate(labels[:4])
            ],
            "formula": _clip_word_safe(beats[0], 38),
        }, max_beat=max(2, len(beats) - 1))

    return sanitize_scene_graph({
        "engine": "hero_dissection",
        "kinetics": ["spring_pop", "trim_draw", "vox_highlight"],
        "heroProp": "brain_neural",
        "heroLabel": title,
        "heroSub": "Ключевая модель темы",
        "callouts": [
            {"side": "left" if i % 2 == 0 else "right", "term": _clip_word_safe(g["term"], 18), "detail": _clip_word_safe(g["plain"], 30), "role": ["burg", "teal", "indigo", "amber"][i % 4], "beat": min(2, i)}
            for i, g in enumerate(g_list[:4])
        ] or [
            {"side": "left", "term": "Структура", "detail": _clip_word_safe(beats[0], 28), "role": "burg", "beat": 0},
            {"side": "right", "term": "Практика", "detail": _clip_word_safe(beats[-1], 28), "role": "teal", "beat": 1},
        ],
    }, max_beat=max(2, len(beats) - 1))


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


def _coerce_dict_output(obj, list_key=None):
    """Safely unwraps Gemini JSON responses that return a top-level list instead of an object."""
    if isinstance(obj, dict):
        return obj
    if isinstance(obj, list):
        if len(obj) == 1 and isinstance(obj[0], dict):
            if not list_key or list_key in obj[0]:
                return obj[0]
        if list_key:
            return {list_key: obj}
        if obj and isinstance(obj[0], dict):
            return obj[0]
    return {}


def _extract_json_from_text(raw_text):
    txt = str(raw_text or "").strip()
    if txt.startswith("```"):
        txt = re.sub(r"^```(?:json)?\s*", "", txt, flags=re.IGNORECASE)
        txt = re.sub(r"\s*```$", "", txt)
    try:
        return json.loads(txt)
    except Exception:
        start_obj = txt.find("{")
        start_arr = txt.find("[")
        if start_obj != -1 and (start_arr == -1 or start_obj < start_arr):
            end = txt.rfind("}")
            if end > start_obj:
                return json.loads(txt[start_obj : end + 1])
        if start_arr != -1:
            end = txt.rfind("]")
            if end > start_arr:
                return json.loads(txt[start_arr : end + 1])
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
            and "omni" not in low
            and "live" not in low
            and "-exp" not in low
        )

    now = time.time()
    chosen = []
    if preferred_model and _is_text_llm(preferred_model) and _QUOTA_SKIP_UNTIL.get(preferred_model, 0) <= now:
        chosen.append(preferred_model)

    if avail:
        avail_set = set(avail)
        text_models = [m for m in avail if _is_text_llm(m)]

        if not fast_only:
            for pro_m in (GEMINI_PRO_MODEL, "gemini-2.5-pro"):
                if pro_m in avail_set and pro_m not in chosen:
                    chosen.append(pro_m)

        priority_flash = [
            "gemini-2.5-flash",
            "gemini-3-flash-preview",
            "gemini-flash-latest",
            "gemini-2.0-flash",
        ]
        priority_lite = [
            "gemini-2.5-flash-lite",
            "gemini-3.1-flash-lite-preview",
            "gemini-flash-lite-latest",
            "gemini-2.0-flash-lite",
        ]
        for m in priority_flash + priority_lite:
            if m in avail_set and m not in chosen:
                chosen.append(m)

        remaining_flash = sorted(
            [m for m in text_models if "flash" in m.lower() and "lite" not in m.lower() and m not in chosen],
            reverse=True,
        )
        for m in remaining_flash[:2]:
            chosen.append(m)
        remaining_lite = sorted(
            [m for m in text_models if "lite" in m.lower() and m not in chosen],
            reverse=True,
        )
        for m in remaining_lite[:2]:
            chosen.append(m)
    else:
        pool = list(GEMINI_FALLBACK_MODELS) if fast_only else ([GEMINI_PRO_MODEL] + list(GEMINI_FALLBACK_MODELS))
        for m in pool:
            if m and m not in chosen:
                chosen.append(m)

    fresh = [m for m in chosen if _QUOTA_SKIP_UNTIL.get(m, 0) <= now]
    skipped = [m for m in chosen if _QUOTA_SKIP_UNTIL.get(m, 0) > now]
    return (fresh + skipped)[:12]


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
    print(f"[Gemini all models failed] tried={candidates} errors={errors}")
    raise RuntimeError(" | ".join(errors[:8]) or "All Gemini models failed")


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
    kg = _coerce_dict_output(kg)
    notes_mm = _coerce_dict_output(notes_mm)
    video_out = _coerce_dict_output(video_out, "scenes")
    quiz_out = _coerce_dict_output(quiz_out, "questions")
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
        joined_beats = " ".join(beats).strip()
        # Keep spoken narration strictly 1:1 with visible DHH beats so subtitles & voice NEVER drift!
        narration = joined_beats or str(sc.get("narration") or "").strip()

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

        sg_clean = sanitize_scene_graph(sc.get("sceneGraph"), max_beat=max(1, len(beats) - 1))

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
            "sceneGraph": sg_clean,
            "svgMarkup": svg_clean,
            "visual": vis,
        })

    # Link sections to scene indices
    sec_to_scene = {sc["sectionId"]: idx for idx, sc in enumerate(scenes)}
    for i, sec in enumerate(sections):
        sec["linkedSceneIndex"] = sec_to_scene.get(sec["id"], min(max(0, len(scenes) - 1), i))

    # Quiz (meaningful questions + 4 balanced options)
    raw_qs = quiz_out.get("questions") if isinstance(quiz_out.get("questions"), list) else []
    quiz = _normalize_quiz_questions(raw_qs, scenes)

    return {
        "version": 5,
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
                "05_motion_scene_graph.md",
            ],
            "sceneGraphsGenerated": sum(1 for sc in scenes if sc.get("sceneGraph")),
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

    for i, sc in enumerate(scenes):
        sc["sceneGraph"] = _build_local_scene_graph(sc, i, glossary)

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


async def _generate_scene_graphs_chunked(session, raw_scenes, lang="ru", preferred_model=None):
    """
    STAGE 3 (v5): Skill 05 Motion Scene Graph Art Director in 1 call (<=4 scenes) or 2 parallel chunks (5-6 scenes).
    Compact strict JSON (~500 tokens/scene) on the already-proven fast model -> 6-10s total, 0% overlap!
    """
    if not isinstance(raw_scenes, list) or not raw_scenes:
        return {}, {"input": 0, "output": 0, "total": 0}

    sys_05 = load_skill_prompt("05_motion_scene_graph.md", lang)
    trimmed = raw_scenes[:6]
    if len(trimmed) <= 4:
        chunks = [list(enumerate(trimmed))]
    else:
        mid = (len(trimmed) + 1) // 2
        chunks = [list(enumerate(trimmed[:mid])), list(enumerate(trimmed[mid:], start=mid))]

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
            f"Design {len(payload)} varied, subject-specific Motion Scene Graphs (NEVER repeat the same engine on adjacent scenes!).\n"
            f"{json.dumps(payload, ensure_ascii=False)}"
        )
        parsed, u = await _call_gemini_json(
            session,
            sys_05,
            user_p,
            temperature=0.42,
            max_output_tokens=6144,
            fast_only=True,
            no_thinking=True,
            req_timeout=22,
            preferred_model=preferred_model,
        )
        return expected_ids, parsed, u

    sg_map = {}
    tok = {"input": 0, "output": 0, "total": 0}
    try:
        tasks = [_run_chunk(ch, delay_sec=i * 0.15) for i, ch in enumerate(chunks)]
        results = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=26.0)
        for res in results:
            if isinstance(res, Exception) or not isinstance(res, tuple):
                print(f"[Skill 05 SceneGraph chunk fallback] {res}")
                continue
            expected_ids, parsed, u = res
            tok["input"] += int(u.get("input") or 0)
            tok["output"] += int(u.get("output") or 0)
            tok["total"] += int(u.get("total") or 0)
            parsed_dict = _coerce_dict_output(parsed, "sceneGraphs")
            items = parsed_dict.get("sceneGraphs") or parsed_dict.get("scenes") or []
            if not isinstance(items, list):
                items = []
            for pos, item in enumerate(items):
                if not isinstance(item, dict):
                    continue
                try:
                    s_idx = int(item.get("sceneIndex"))
                except Exception:
                    s_idx = expected_ids[pos] if pos < len(expected_ids) else pos
                beats_n = len((raw_scenes[s_idx].get("beats") or [])) if 0 <= s_idx < len(raw_scenes) else 5
                clean = sanitize_scene_graph(item, max_beat=max(1, beats_n - 1))
                if clean:
                    sg_map[s_idx] = clean
    except Exception as err:
        print(f"[Skill 05 SceneGraph stage timeout/fallback] {err}")

    return sg_map, tok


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
        kg = _coerce_dict_output(kg)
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
        notes_mm = _coerce_dict_output(notes_mm)
        video_out = _coerce_dict_output(video_out, "scenes")
        quiz_out = _coerce_dict_output(quiz_out, "questions")

        # STAGE 3 (v5): Pre-normalize DHH beats so Skill 05 sees exact final beat counts!
        raw_scenes = video_out.get("scenes") if isinstance(video_out.get("scenes"), list) else []
        for sc in raw_scenes:
            if isinstance(sc, dict):
                sc["beats"] = _split_dhh_beats(sc.get("beats"), sc.get("narration"), max_beats=5)
        sg_map, u5 = await _generate_scene_graphs_chunked(session, raw_scenes, lang, preferred_model=u3.get("model") or proven_model)
        glossary_list = kg.get("glossary") if isinstance(kg.get("glossary"), list) else []
        for s_idx, sc in enumerate(raw_scenes):
            if isinstance(sc, dict):
                if s_idx in sg_map:
                    sc["sceneGraph"] = sg_map[s_idx]
                else:
                    sc["sceneGraph"] = _build_local_scene_graph(sc, s_idx, glossary_list)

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
            "gemini_v5_scene_graph",
            clean_text,
        )


def _normalize_quiz_questions(raw_qs, scenes):
    """Normalizes raw Skill-04 questions into the canonical v5 schema with linkedSceneIndex."""
    scenes_list = scenes if isinstance(scenes, list) else []
    sec_to_scene = {
        str(sc.get("sectionId") or ""): idx
        for idx, sc in enumerate(scenes_list)
        if isinstance(sc, dict) and sc.get("sectionId")
    }
    quiz = []
    seen_norm = set()
    for q_idx, q in enumerate((raw_qs or [])[:12]):
        if not isinstance(q, dict):
            continue
        q_text = str(q.get("question") or "").strip()
        opts = [str(o).strip() for o in (q.get("options") or []) if str(o).strip()]
        if not q_text or len(opts) < 4:
            continue
        norm_key = re.sub(r"\s+", " ", q_text.lower())[:90]
        if norm_key in seen_norm:
            continue
        seen_norm.add(norm_key)
        opts = opts[:4]
        raw_c = q.get("correctIndex")
        try:
            c_idx = int(raw_c) if isinstance(raw_c, (int, float, str)) and str(raw_c).strip() != "" else 0
        except Exception:
            c_idx = 0
        if c_idx < 0 or c_idx >= 4:
            c_idx = 0
        sec_id = str(q.get("sectionId") or "")
        quiz.append({
            "id": str(q.get("id") or f"q_{len(quiz)+1}"),
            "number": len(quiz) + 1,
            "sectionId": sec_id,
            "category": str(q.get("category") or "Понимание").strip(),
            "question": q_text,
            "options": opts,
            "correctIndex": c_idx,
            "explanation": str(q.get("explanation") or "").strip(),
            "hint": str(q.get("hint") or "").strip(),
            "linkedSceneIndex": sec_to_scene.get(
                sec_id,
                min(max(0, len(scenes_list) - 1), q_idx % max(1, len(scenes_list))),
            ),
        })
    return quiz


def _build_local_fallback_quiz(pkg, lang="ru", exclude_questions=None, seed=0):
    """Generates varied non-repeating fallback MCQs from existing notes & glossary if Gemini is unavailable."""
    excl = {re.sub(r"\s+", " ", str(x or "").strip().lower())[:72] for x in (exclude_questions or []) if x}
    glossary = [g for g in (pkg.get("glossary") or []) if isinstance(g, dict) and g.get("term") and g.get("plain")]
    notes = pkg.get("notes") if isinstance(pkg.get("notes"), dict) else {}
    sections = [s for s in (notes.get("sections") or []) if isinstance(s, dict) and s.get("title")]
    scenes = pkg.get("scenes") if isinstance(pkg.get("scenes"), list) else []
    seed_i = abs(int(seed or 0))
    candidates = []

    is_en = str(lang).startswith("en")
    is_kk = str(lang).startswith("kk")

    # Angle 1: Term -> Plain definition
    for idx, g in enumerate(glossary):
        others = [x["plain"] for j, x in enumerate(glossary) if j != idx]
        while len(others) < 3:
            others.append(
                "Auxiliary visual decoration unrelated to the core mechanism." if is_en else
                "Негізгі механизмге қатысы жоқ қосалқы элемент." if is_kk else
                "Вспомогательная настройка, не влияющая на основной принцип работы."
            )
        rot = (idx + seed_i) % 4
        opts = others[:3]
        opts.insert(rot, g["plain"])
        q_txt = (
            f"What does the concept «{g['term']}» mean in this lecture?" if is_en else
            f"Бұл дәрісте «{g['term']}» ұғымы нені білдіреді?" if is_kk else
            f"Какую роль выполняет понятие «{g['term']}» в контексте лекции?"
        )
        candidates.append({
            "id": f"rq_t_{idx+1}_{seed_i}",
            "sectionId": sections[idx % len(sections)]["id"] if sections else "sec_1",
            "category": "Термины" if not is_en else "Terms",
            "question": q_txt,
            "options": opts,
            "correctIndex": rot,
            "explanation": f"{g['term']} — {g['plain']}",
            "hint": f"Вспомните определение термина «{g['term']}» в словаре лекции." if not is_en else f"Check the glossary entry for {g['term']}.",
        })

    # Angle 2: Reverse (Definition -> Term)
    if len(glossary) >= 4:
        for idx, g in enumerate(glossary):
            other_terms = [x["term"] for j, x in enumerate(glossary) if j != idx]
            rot = (idx + seed_i + 1) % 4
            opts = other_terms[:3]
            opts.insert(rot, g["term"])
            q_txt = (
                f"Which term corresponds to: «{_clip_word_safe(g['plain'], 96)}»?" if is_en else
                f"Қай термин келесі сипаттамаға сәйкес келеді: «{_clip_word_safe(g['plain'], 96)}»?" if is_kk else
                f"Какой термин соответствует описанию: «{_clip_word_safe(g['plain'], 96)}»?"
            )
            candidates.append({
                "id": f"rq_r_{idx+1}_{seed_i}",
                "sectionId": sections[idx % len(sections)]["id"] if sections else "sec_1",
                "category": "Применение" if not is_en else "Application",
                "question": q_txt,
                "options": opts,
                "correctIndex": rot,
                "explanation": f"Правильный термин — {g['term']}: {g['plain']}",
                "hint": f"Обратите внимание на ключевое действие в определении." if not is_en else "Focus on the primary action described.",
            })

    # Angle 3: Section key takeaways
    for idx, sec in enumerate(sections):
        kpts = [str(k).strip() for k in (sec.get("keyPoints") or []) if len(str(k).strip()) >= 16]
        if not kpts:
            continue
        ans = _clip_word_safe(kpts[seed_i % len(kpts)], 115)
        other_pts = [
            _clip_word_safe(str(s.get("summary") or s.get("title")), 115)
            for j, s in enumerate(sections)
            if j != idx and (s.get("summary") or s.get("title"))
        ]
        while len(other_pts) < 3:
            other_pts.append(
                "Полный отказ от анализа исходных данных и переход к случайному выбору."
                if not is_en else "Ignoring source data completely in favor of random guessing."
            )
        rot = (idx + seed_i + 2) % 4
        opts = other_pts[:3]
        opts.insert(rot, ans)
        q_txt = (
            f"Which statement accurately reflects «{sec['title']}»?" if is_en else
            f"«{sec['title']}» бөлімі бойынша қай тұжырым дұрыс?" if is_kk else
            f"Какое утверждение точнее всего раскрывает раздел «{sec['title']}»?"
        )
        candidates.append({
            "id": f"rq_s_{idx+1}_{seed_i}",
            "sectionId": str(sec.get("id") or f"sec_{idx+1}"),
            "category": "Понимание" if not is_en else "Comprehension",
            "question": q_txt,
            "options": opts,
            "correctIndex": rot,
            "explanation": str(sec.get("summary") or ans),
            "hint": f"Перечитайте ключевой тезис раздела «{sec['title']}»." if not is_en else f"Review section «{sec['title']}».",
        })

    fresh = [c for c in candidates if re.sub(r"\s+", " ", c["question"].lower())[:72] not in excl]
    ordered = (fresh + [c for c in candidates if c not in fresh])[:8]
    return _normalize_quiz_questions(ordered, scenes)


async def _regenerate_quiz_async(pkg, exclude_questions=None, seed=0):
    """Generates a brand-new set of non-repeating quiz questions for an existing lecture via Skill 04 (Flash)."""
    lang = str(pkg.get("outputLang") or "ru").lower()[:2]
    notes = pkg.get("notes") if isinstance(pkg.get("notes"), dict) else {}
    sections = notes.get("sections") if isinstance(notes.get("sections"), list) else []
    glossary = pkg.get("glossary") if isinstance(pkg.get("glossary"), list) else []
    scenes = pkg.get("scenes") if isinstance(pkg.get("scenes"), list) else []
    excl_clean = [str(x).strip()[:160] for x in (exclude_questions or []) if str(x or "").strip()][:24]

    if not GEMINI_API_KEY or aiohttp is None:
        return _build_local_fallback_quiz(pkg, lang, excl_clean, seed), "local_fallback"

    digest = {
        "courseTitle": str(pkg.get("courseTitle") or "Лекция")[:180],
        "tldr": str(notes.get("tldr") or "")[:400],
        "examChecklist": [str(x)[:160] for x in (notes.get("examChecklist") or [])[:6]],
        "glossary": [
            {"id": g.get("id"), "term": g.get("term"), "plain": g.get("plain")}
            for g in glossary[:10]
            if isinstance(g, dict)
        ],
        "sections": [
            {
                "id": s.get("id") or f"sec_{i+1}",
                "title": s.get("title"),
                "summary": str(s.get("summary") or "")[:360],
                "keyPoints": [str(k)[:180] for k in (s.get("keyPoints") or [])[:4]],
            }
            for i, s in enumerate(sections[:6])
            if isinstance(s, dict)
        ],
    }

    sys_04 = load_skill_prompt("04_quiz_master.md", lang)
    excl_block = "\n".join(f"- {q}" for q in excl_clean) if excl_clean else "(none)"
    user_p = (
        f"Verified Lecture Digest JSON:\n{json.dumps(digest, ensure_ascii=False)}\n\n"
        f"Variation Seed: {int(seed or 1)}\n"
        f"PREVIOUSLY ASKED QUESTIONS — DO NOT REPEAT, REUSE, OR MERELY REWORD THESE:\n{excl_block}\n\n"
        f"Generate 6 to 8 BRAND-NEW, fresh multiple-choice questions testing different angles, practical scenarios, "
        f"cause-effect relationships, and edge cases from the lecture. Keep exact sectionId values from sections above."
    )

    connector = aiohttp.TCPConnector(ssl=SSL_CONTEXT, limit=2)
    try:
        async with aiohttp.ClientSession(connector=connector) as session:
            quiz_out, u = await _call_gemini_json(
                session,
                sys_04,
                user_p,
                temperature=0.68,
                max_output_tokens=3072,
                fast_only=True,
                req_timeout=22,
            )
        quiz_dict = _coerce_dict_output(quiz_out, "questions")
        raw_qs = quiz_dict.get("questions") if isinstance(quiz_dict.get("questions"), list) else []
        norm = _normalize_quiz_questions(raw_qs, scenes)
        if len(norm) >= 3:
            return norm, str(u.get("model") or "gemini-flash")
    except Exception as err:
        print(f"[Quiz regenerate Gemini fallback] {err}")

    return _build_local_fallback_quiz(pkg, lang, excl_clean, seed), "local_fallback"


def regenerate_quiz_sync(pkg, exclude_questions=None, seed=0):
    return run_async(_regenerate_quiz_async(pkg, exclude_questions=exclude_questions, seed=seed), timeout=30)


def compute_content_hash(course_title, lecture_text, glossary_text, output_lang):
    raw = f"v5::{output_lang}::{str(course_title or '').strip()}::{str(glossary_text or '').strip()}::{str(lecture_text or '').strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_study_package_sync(course_title, lecture_text, glossary_text="", output_lang="ru"):
    return run_async(
        _generate_package_async(course_title, lecture_text, glossary_text, output_lang),
        timeout=140,
    )
