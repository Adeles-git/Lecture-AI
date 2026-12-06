// Lecture AI v5 — Deterministic Editorial Layout & Geometry Compiler
// Compiles Skill-05 Motion Scene Graphs into collision-free, 84%-framed 2.5D Kurzgesagt/Vox/Keynote motion graphics
// 100% live <-> .webm export parity (native 30-60fps Canvas rendering, exact Cyrillic widths, exact edge-to-edge Béziers)

(function () {
  "use strict";

  const STAGE = { x: 52, y: 112, w: 1176, h: 452 };

  function clamp(v, lo = 0, hi = 1) {
    return Math.max(lo, Math.min(hi, v));
  }

  function easeOutCubic(t) {
    const x = clamp(t);
    return 1 - Math.pow(1 - x, 3);
  }

  function springPop(t, reduced = false) {
    const x = clamp(t);
    if (reduced) return easeOutCubic(x);
    if (x === 0 || x === 1) return x;
    return 1 + Math.pow(2, -9 * x) * Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) * -1;
  }

  function getPalette(hc = false) {
    if (hc) {
      return {
        hc: true,
        cardBg: "#121318",
        cardBg2: "#191B22",
        well: "#1C1E26",
        ink: "#FFFFFF",
        slate: "#E5E7EB",
        muted: "#A1A7B3",
        border: "rgba(255,255,255,0.26)",
        shadow: "rgba(0,0,0,0.55)",
        burg: "#FB7185",
        burgDeep: "#E11D48",
        burgSoft: "rgba(251, 113, 133, 0.16)",
        teal: "#2DD4BF",
        tealDeep: "#0D9488",
        tealSoft: "rgba(45, 212, 191, 0.15)",
        indigo: "#A5B4FC",
        indigoDeep: "#6366F1",
        indigoSoft: "rgba(165, 180, 252, 0.15)",
        amber: "#FDE047",
        amberDeep: "#CA8A04",
        amberSoft: "rgba(253, 224, 71, 0.18)",
        risk: "#F87171",
        riskDeep: "#DC2626",
        riskSoft: "rgba(248, 113, 113, 0.16)",
        voxBg: "#FDE047",
        voxInk: "#09090B",
      };
    }
    return {
      hc: false,
      cardBg: "#FFFFFF",
      cardBg2: "#F6F8FB",
      well: "#EEF0F4",
      ink: "#16181D",
      slate: "#333A47",
      muted: "#646C7C",
      border: "rgba(15, 35, 75, 0.11)",
      shadow: "rgba(15, 35, 75, 0.09)",
      burg: "#6E1D2E",
      burgDeep: "#4E1320",
      burgSoft: "#FBECEF",
      teal: "#0F766E",
      tealDeep: "#0B534D",
      tealSoft: "#E6F6F4",
      indigo: "#3730A3",
      indigoDeep: "#251F75",
      indigoSoft: "#ECEEFE",
      amber: "#D97706",
      amberDeep: "#9A5204",
      amberSoft: "#FEF3C7",
      risk: "#DC2626",
      riskDeep: "#991B1B",
      riskSoft: "#FEE2E2",
      voxBg: "#FEF3C7",
      voxInk: "#581123",
    };
  }

  function roleStyle(pal, role) {
    const map = {
      burg: { main: pal.burg, soft: pal.burgSoft, deep: pal.burgDeep, onMain: pal.hc ? "#09090B" : "#FFFFFF" },
      teal: { main: pal.teal, soft: pal.tealSoft, deep: pal.tealDeep, onMain: pal.hc ? "#09090B" : "#FFFFFF" },
      good: { main: pal.teal, soft: pal.tealSoft, deep: pal.tealDeep, onMain: pal.hc ? "#09090B" : "#FFFFFF" },
      indigo: { main: pal.indigo, soft: pal.indigoSoft, deep: pal.indigoDeep, onMain: pal.hc ? "#09090B" : "#FFFFFF" },
      amber: { main: pal.amber, soft: pal.amberSoft, deep: pal.amberDeep, onMain: "#16181D" },
      risk: { main: pal.risk, soft: pal.riskSoft, deep: pal.riskDeep, onMain: "#FFFFFF" },
      neutral: { main: pal.slate, soft: pal.well, deep: pal.ink, onMain: "#FFFFFF" },
      muted: { main: pal.muted, soft: pal.well, deep: pal.slate, onMain: "#FFFFFF" },
    };
    return map[role] || map.burg;
  }

  function rr(ctx, x, y, w, h, r) {
    const rad = Math.min(r, Math.max(0, w / 2), Math.max(0, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function wrapLines(ctx, text, maxW, maxLines = 2) {
    const clean = String(text || "").trim();
    if (!clean) return [];
    const words = clean.split(/\s+/);
    const lines = [];
    let cur = "";
    for (const w of words) {
      const test = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(test).width <= maxW || !cur) {
        cur = test;
      } else {
        lines.push(cur);
        cur = w;
        if (lines.length >= maxLines) break;
      }
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    return lines;
  }

  // Computes exact reveal progress (0..1) for an element tagged with `itemBeat`
  function getBeatReveal(state, itemBeat, durationSec = 0.65) {
    const b = Number(itemBeat || 0);
    if (state.isPoster && b === 0) return 1;
    if (state.activeBeat < b) return 0;
    if (state.activeBeat > b) return 1;
    // On Beat 0, use max(beatElapsed, localTime) so animation starts immediately even during MP3 leading silence!
    const effElapsed = b === 0 ? Math.max(state.beatElapsed || 0, state.localTime || 0) : (state.beatElapsed || 0);
    return clamp(effElapsed / Math.max(0.18, durationSec));
  }

  // Defensive client-side beat normalization so even previously cached DB scenes never start blank at 00:00!
  function _ensureNormalizedBeats(sg) {
    if (!sg || sg._beatsNormV51) return sg;
    sg._beatsNormV51 = true;
    const eng = sg.engine;
    const primaries =
      eng === "token_pipeline" ? (sg.tokens || []) :
      eng === "attention_arcs" ? (sg.items || []) :
      eng === "world_duel" ? [sg.left, sg.right].filter(Boolean) :
      (eng === "flow_blueprint" || eng === "concept_constellation") ? (sg.nodes || []) :
      eng === "cutaway_inspector" ? (sg.layers || []) :
      eng === "probability_race" ? (sg.bars || []) :
      eng === "wave_dynamics" ? (sg.series || []) :
      eng === "scale_fulcrum" ? [...(sg.leftWeights || []), ...(sg.rightWeights || [])] :
      eng === "hero_dissection" ? (sg.callouts || []) : [];

    if (primaries.length) {
      const minB = Math.min(...primaries.map((x) => Number(x?.beat ?? 0)));
      const shouldShift = eng === "token_pipeline" ? minB >= 2 : minB > 0;
      if (shouldShift) {
        const shift = eng === "token_pipeline" ? minB - 1 : minB;
        const allItems = [
          ...primaries,
          ...(sg.outputCells || []),
          ...(sg.links || []),
          ...(sg.edges || []),
          ...(sg.markers || []),
          ...(sg.takeaway ? [sg.takeaway] : []),
        ];
        allItems.forEach((it) => {
          if (it && typeof it.beat === "number") it.beat = Math.max(0, it.beat - shift);
        });
      }
    }
    if (eng === "token_pipeline" && Array.isArray(sg.tokens) && Array.isArray(sg.outputCells)) {
      const minTok = Math.min(...sg.tokens.map((t) => Number(t?.beat ?? 0)));
      sg.outputCells.forEach((c) => {
        if (c && Number(c.beat ?? 0) < minTok) c.beat = minTok;
      });
    } else if (eng === "attention_arcs" && Array.isArray(sg.items) && Array.isArray(sg.links)) {
      const ib = {};
      sg.items.forEach((it) => { ib[it.id] = Number(it.beat ?? 0); });
      sg.links.forEach((lk) => {
        const minLk = Math.max(ib[lk.from] ?? 0, ib[lk.to] ?? 0);
        if (Number(lk.beat ?? 0) < minLk) lk.beat = minLk;
      });
    } else if (eng === "concept_constellation" && Array.isArray(sg.nodes) && Array.isArray(sg.links)) {
      const nb = {};
      sg.nodes.forEach((nd) => { nb[nd.id] = Number(nd.beat ?? 0); });
      sg.links.forEach((lk) => {
        const minLk = Math.max(nb[lk.from] ?? 0, nb[lk.to] ?? 0);
        if (Number(lk.beat ?? 0) < minLk) lk.beat = minLk;
      });
    } else if (eng === "wave_dynamics" && Array.isArray(sg.series) && sg.series.length && Array.isArray(sg.markers)) {
      const s0b = Number(sg.series[0]?.beat ?? 0);
      sg.markers.forEach((mk) => {
        if (mk && Number(mk.beat ?? 0) < s0b) mk.beat = s0b;
      });
    } else if (eng === "probability_race" && Array.isArray(sg.bars) && sg.bars.length) {
      sg.bars[0].beat = 0;
      if (sg.bars.length >= 3 && Number(sg.bars[1].beat ?? 1) > 1) sg.bars[1].beat = 0;
    } else if (eng === "world_duel") {
      if (sg.left) sg.left.beat = 0;
      if (sg.right && Number(sg.right.beat ?? 1) > 1) sg.right.beat = 1;
    } else if (eng === "flow_blueprint" && Array.isArray(sg.nodes) && Array.isArray(sg.edges)) {
      const nb = {};
      sg.nodes.forEach((n) => { nb[n.id] = Number(n.beat ?? 0); });
      sg.edges.forEach((e) => {
        const minEd = Math.max(nb[e.from] ?? 0, nb[e.to] ?? 0);
        if (Number(e.beat ?? 0) < minEd) e.beat = minEd;
      });
    } else if (eng === "hero_dissection" && Array.isArray(sg.callouts) && sg.callouts.length) {
      const lCnt = sg.callouts.filter((c) => c.side === "left").length;
      if (lCnt > 2 || sg.callouts.length - lCnt > 2) {
        sg.callouts.forEach((c, idx) => { c.side = idx % 2 === 0 ? "left" : "right"; });
      }
      sg.callouts[0].beat = 0;
    }
    return sg;
  }

  function isBeatActive(state, itemBeat) {
    return state.activeBeat === Number(itemBeat || 0);
  }

  function drawCard25D(ctx, x, y, w, h, pal, opts = {}) {
    const r = opts.radius ?? 16;
    const rs = roleStyle(pal, opts.role || "neutral");
    const filled = Boolean(opts.filled);
    const active = Boolean(opts.active);
    const dimmed = Boolean(opts.dimmed);
    const scale = opts.scale ?? 1;

    ctx.save();
    if (dimmed) ctx.globalAlpha *= 0.84;
    if (scale !== 1) {
      const cx = x + w / 2;
      const cy = y + h / 2;
      ctx.translate(cx, cy);
      ctx.scale(scale, scale);
      ctx.translate(-cx, -cy);
    }

    // 3-layer soft elevation shadow
    if (!pal.hc) {
      ctx.save();
      ctx.shadowColor = active ? "rgba(110, 29, 46, 0.16)" : pal.shadow;
      ctx.shadowBlur = active ? 26 : 18;
      ctx.shadowOffsetY = active ? 10 : 7;
      ctx.fillStyle = filled ? rs.main : pal.cardBg;
      rr(ctx, x, y, w, h, r);
      ctx.fill();
      ctx.restore();
    }

    // Main vertical tonal gradient body
    const g = ctx.createLinearGradient(x, y, x, y + h);
    if (filled) {
      g.addColorStop(0, rs.main);
      g.addColorStop(1, rs.deep);
    } else if (opts.tinted) {
      g.addColorStop(0, pal.cardBg);
      g.addColorStop(1, rs.soft);
    } else {
      g.addColorStop(0, pal.cardBg);
      g.addColorStop(1, pal.cardBg2);
    }
    ctx.fillStyle = g;
    rr(ctx, x, y, w, h, r);
    ctx.fill();

    // Crisp hairline or active role stroke
    ctx.strokeStyle = active || opts.accentStroke ? rs.main : pal.border;
    ctx.lineWidth = active ? 2.2 : (opts.accentStroke ? 1.8 : 1.2);
    rr(ctx, x, y, w, h, r);
    ctx.stroke();

    // Subtle specular top bevel highlight (Apple Keynote / Cal.com finish!)
    if (!pal.hc && !filled) {
      ctx.strokeStyle = "rgba(255,255,255,0.88)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x + r, y + 1.2);
      ctx.lineTo(x + w - r, y + 1.2);
      ctx.stroke();
    }

    // Optional left accent bar
    if (opts.leftSpine && !filled) {
      ctx.fillStyle = rs.main;
      rr(ctx, x + 6, y + 10, 4.5, h - 20, 3);
      ctx.fill();
    }

    ctx.restore();
  }

  // Exact ray-box boundary point from rect center toward target point (tx, ty)
  function clipRectEdge(rect, tx, ty, standoff = 5) {
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const dx = tx - cx;
    const dy = ty - cy;
    if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: cx, y: cy };
    const hw = rect.w / 2 + standoff;
    const hh = rect.h / 2 + standoff;
    const sx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : 1e9;
    const sy = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : 1e9;
    const s = Math.min(sx, sy);
    return { x: cx + dx * s, y: cy + dy * s };
  }

  function cubicPoint(p0, c1, c2, p1, u) {
    const mu = 1 - u;
    const x = mu * mu * mu * p0.x + 3 * mu * mu * u * c1.x + 3 * mu * u * u * c2.x + u * u * u * p1.x;
    const y = mu * mu * mu * p0.y + 3 * mu * mu * u * c1.y + 3 * mu * u * u * c2.y + u * u * u * p1.y;
    return { x, y };
  }

  function cubicTangent(p0, c1, c2, p1, u) {
    const mu = 1 - u;
    const dx = 3 * mu * mu * (c1.x - p0.x) + 6 * mu * u * (c2.x - c1.x) + 3 * u * u * (p1.x - c2.x);
    const dy = 3 * mu * mu * (c1.y - p0.y) + 6 * mu * u * (c2.y - c1.y) + 3 * u * u * (p1.y - c2.y);
    return Math.atan2(dy, dx);
  }

  function drawBezierConnector(ctx, p0, c1, c2, p1, pal, opts = {}) {
    const reveal = clamp(opts.reveal ?? 1);
    if (reveal <= 0.01) return;
    const rs = roleStyle(pal, opts.role || "burg");
    const lineW = opts.width || 2.8;
    const steps = 36;
    const maxStep = Math.max(2, Math.floor(steps * easeOutCubic(reveal)));

    ctx.save();
    ctx.strokeStyle = rs.main;
    ctx.lineWidth = lineW;
    ctx.lineCap = "round";
    if (opts.dashed) ctx.setLineDash([8, 6]);
    if (opts.alpha != null) ctx.globalAlpha = opts.alpha;

    ctx.beginPath();
    for (let i = 0; i <= maxStep; i++) {
      const u = i / steps;
      const pt = cubicPoint(p0, c1, c2, p1, u);
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Tangent-aligned arrowhead at exact curve tip
    const endU = maxStep / steps;
    const tip = cubicPoint(p0, c1, c2, p1, endU);
    const ang = cubicTangent(p0, c1, c2, p1, Math.max(0.02, endU - 0.01));
    if (opts.arrow !== false && reveal > 0.2) {
      const al = 10 + lineW * 0.6;
      ctx.fillStyle = rs.main;
      ctx.beginPath();
      ctx.moveTo(tip.x, tip.y);
      ctx.lineTo(tip.x - Math.cos(ang - 0.44) * al, tip.y - Math.sin(ang - 0.44) * al);
      ctx.lineTo(tip.x - Math.cos(ang + 0.44) * al, tip.y - Math.sin(ang + 0.44) * al);
      ctx.closePath();
      ctx.fill();
    }

    // Start anchor ring
    ctx.fillStyle = rs.main;
    ctx.strokeStyle = pal.cardBg;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(p0.x, p0.y, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Animated traveling light bead along curve (packet_flow!)
    if (opts.pulse && !opts.reduced && reveal >= 0.95) {
      const pu = (opts.t * 0.55 + (opts.phase || 0)) % 1;
      const bp = cubicPoint(p0, c1, c2, p1, pu);
      ctx.save();
      ctx.fillStyle = rs.main;
      ctx.shadowColor = rs.main;
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(bp.x, bp.y, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.beginPath();
      ctx.arc(bp.x, bp.y, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Crisp centered pill label on curve midpoint
    if (opts.label && reveal >= 0.65) {
      const mp = cubicPoint(p0, c1, c2, p1, 0.5);
      ctx.font = "700 14px 'Inter', sans-serif";
      const tw = ctx.measureText(opts.label).width;
      const pw = tw + 22;
      const ph = 28;
      const lx = mp.x - pw / 2;
      const ly = mp.y - ph / 2 + (opts.labelDy || 0);
      drawCard25D(ctx, lx, ly, pw, ph, pal, {
        radius: 14,
        role: opts.role || "burg",
        filled: Boolean(opts.filledLabel),
        accentStroke: !opts.filledLabel,
      });
      ctx.fillStyle = opts.filledLabel ? rs.onMain : rs.main;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(opts.label, mp.x, ly + ph / 2 + 0.5);
    }

    ctx.restore();
  }

  function drawVoxTakeaway(ctx, takeaway, pal, state, yCenter = 532) {
    if (!takeaway || !takeaway.text) return;
    const rev = getBeatReveal(state, takeaway.beat, 0.55);
    if (rev <= 0.01) return;
    const u = easeOutCubic(rev);
    const txt = String(takeaway.text);
    const hl = String(takeaway.highlight || "").trim();

    ctx.save();
    ctx.globalAlpha = u;
    ctx.font = "700 17px 'Inter', 'Manrope', sans-serif";
    const tw = ctx.measureText(txt).width;
    const pw = Math.min(STAGE.w - 40, tw + 56);
    const ph = 44;
    const px = STAGE.x + (STAGE.w - pw) / 2;
    const py = yCenter - ph / 2 + (1 - u) * 10;

    drawCard25D(ctx, px, py, pw, ph, pal, { radius: 22, role: "burg", tinted: true, accentStroke: true });

    // Animated Vox highlighter sweep behind the keyword!
    const textX = px + (pw - tw) / 2;
    if (hl.length >= 2) {
      const idx = txt.toLowerCase().indexOf(hl.toLowerCase());
      if (idx !== -1) {
        const beforeW = ctx.measureText(txt.slice(0, idx)).width;
        const hlW = ctx.measureText(txt.slice(idx, idx + hl.length)).width;
        const sweep = easeOutCubic(clamp((rev - 0.2) / 0.8));
        ctx.fillStyle = pal.voxBg;
        rr(ctx, textX + beforeW - 5, py + 8, (hlW + 10) * sweep, ph - 16, 7);
        ctx.fill();
      }
    }

    ctx.fillStyle = pal.ink;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(txt, px + pw / 2, py + ph / 2 + 0.5, pw - 28);
    ctx.restore();
  }

  // =========================================================================
  // ENGINE 1: token_pipeline (Phrase -> Slicing Tokens -> Structured Matrix)
  // =========================================================================
  function renderTokenPipeline(ctx, sg, pal, state) {
    const hasTake = Boolean(sg.takeaway?.text);
    const topY = STAGE.y + 8;
    const midY = topY + 132;
    const botY = midY + 150;
    const rev0 = getBeatReveal(state, 0, 0.55);

    // Row 1: Concrete Input Phrase Bar (centered hero strip)
    if (rev0 > 0.01) {
      const bw = Math.min(820, STAGE.w - 80);
      const bh = 74;
      const bx = STAGE.x + (STAGE.w - bw) / 2;
      const sc = 0.92 + 0.08 * springPop(rev0, state.reduced);
      drawCard25D(ctx, bx, topY, bw, bh, pal, { radius: 18, role: "indigo", active: isBeatActive(state, 0), scale: sc });
      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev0);
      ctx.font = "700 12px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.indigo;
      ctx.textAlign = "center";
      ctx.fillText(String(sg.inputLabel || "ВХОДНОЙ ПОТОК").toUpperCase(), bx + bw / 2, topY + 23);
      ctx.font = "700 22px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.fillText(`«${sg.inputBar || ""}»`, bx + bw / 2, topY + 53, bw - 48);
      ctx.restore();
    }

    // Row 2: Sculpted 2.5D Token Tiles with exact spacing
    const tokens = (sg.tokens || []).slice(0, 5);
    const n = tokens.length;
    const gap = 22;
    const tw = Math.min(200, Math.floor((STAGE.w - 80 - gap * (n - 1)) / Math.max(1, n)));
    const th = 88;
    const totalW = n * tw + (n - 1) * gap;
    const startX = STAGE.x + (STAGE.w - totalW) / 2;
    const inputRect = { x: STAGE.x + (STAGE.w - Math.min(820, STAGE.w - 80)) / 2, y: topY, w: Math.min(820, STAGE.w - 80), h: 74 };
    const tokenRects = [];
    const tokenRevs = [];

    tokens.forEach((tk, i) => {
      const tx = startX + i * (tw + gap);
      const rect = { x: tx, y: midY, w: tw, h: th };
      tokenRects.push(rect);
      const rev = getBeatReveal(state, tk.beat, 0.55);
      tokenRevs.push(rev);
      if (rev <= 0.01) return;

      // Connector from input bar down to each token (strictly gated by BOTH inputBar & token reveal!)
      const topConnRev = Math.min(rev0, rev);
      if (topConnRev > 0.01) {
        const p0 = { x: tx + tw / 2, y: inputRect.y + inputRect.h + 4 };
        const p1 = { x: tx + tw / 2, y: midY - 4 };
        drawBezierConnector(ctx, p0, { x: p0.x, y: p0.y + 20 }, { x: p1.x, y: p1.y - 20 }, p1, pal, {
          role: tk.role, reveal: topConnRev, width: 2.2, dashed: true, t: state.t, reduced: state.reduced,
        });
      }

      const sc = 0.86 + 0.14 * springPop(rev, state.reduced);
      const rs = roleStyle(pal, tk.role);
      drawCard25D(ctx, tx, midY, tw, th, pal, {
        radius: 16, role: tk.role, tinted: true, accentStroke: true, active: isBeatActive(state, tk.beat), scale: sc,
      });
      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev);
      ctx.font = "800 20px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(tk.label, tx + tw / 2, midY + (tk.sub ? 35 : 44), tw - 20);
      if (tk.sub) {
        ctx.font = "700 13px 'JetBrains Mono', monospace";
        ctx.fillStyle = rs.main;
        ctx.fillText(tk.sub, tx + tw / 2, midY + 64, tw - 16);
      }
      ctx.restore();
    });

    // Row 3: Structured Output Vector Grid
    const cells = (sg.outputCells || []).slice(0, 6);
    const anyTokenVisible = tokenRevs.some((r) => r > 0.01);
    const revOut = anyTokenVisible ? getBeatReveal(state, cells[0]?.beat ?? 2, 0.6) : 0;
    if (revOut > 0.01 && cells.length) {
      const outW = Math.min(880, STAGE.w - 60);
      const outH = hasTake ? 92 : 112;
      const outX = STAGE.x + (STAGE.w - outW) / 2;

      // Flowing fan-in curves ONLY from tokens that have ALREADY appeared (zero floating arrows from empty space!)
      const visibleIndices = tokenRevs.map((r, i) => (r > 0.08 ? i : -1)).filter((i) => i !== -1);
      const labelTargetIdx = visibleIndices.length
        ? visibleIndices[Math.floor((visibleIndices.length - 1) / 2)]
        : -1;
      tokenRects.forEach((r, i) => {
        const edgeRev = Math.min(clamp((tokenRevs[i] - 0.14) / 0.86), revOut);
        if (edgeRev <= 0.01) return;
        const p0 = { x: r.x + r.w / 2, y: r.y + r.h + 4 };
        const p1 = { x: outX + (outW * (i + 1)) / (tokenRects.length + 1), y: botY - 4 };
        drawBezierConnector(ctx, p0, { x: p0.x, y: p0.y + 26 }, { x: p1.x, y: p1.y - 26 }, p1, pal, {
          role: tokens[i].role, reveal: edgeRev, width: 2.2, pulse: true, phase: i * 0.2, t: state.t, reduced: state.reduced,
          label: i === labelTargetIdx ? sg.flowNote : "",
        });
      });

      drawCard25D(ctx, outX, botY, outW, outH, pal, { radius: 18, role: "teal", active: isBeatActive(state, cells[0]?.beat ?? 2) });
      ctx.save();
      ctx.globalAlpha = easeOutCubic(revOut);
      ctx.font = "700 12px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.teal;
      ctx.textAlign = "center";
      ctx.fillText(String(sg.outputTitle || "ВЕКТОРНЫЙ РЕЗУЛЬТАТ").toUpperCase(), outX + outW / 2, botY + 23);

      const cg = 14;
      const cw = Math.min(126, (outW - 48 - cg * (cells.length - 1)) / cells.length);
      const ch = 44;
      const cStart = outX + (outW - (cells.length * cw + (cells.length - 1) * cg)) / 2;
      cells.forEach((c, ci) => {
        const cRev = getBeatReveal(state, c.beat ?? cells[0]?.beat ?? 2, 0.52);
        if (cRev <= 0.01) return;
        const cx = cStart + ci * (cw + cg);
        const cy = botY + 36;
        const rs = roleStyle(pal, c.role);
        ctx.save();
        ctx.globalAlpha *= easeOutCubic(cRev);
        ctx.fillStyle = rs.soft;
        ctx.strokeStyle = rs.main;
        ctx.lineWidth = 1.5;
        rr(ctx, cx, cy, cw, ch, 10);
        ctx.fill();
        ctx.stroke();
        ctx.font = "700 16px 'JetBrains Mono', monospace";
        ctx.fillStyle = rs.deep;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(c.label, cx + cw / 2, cy + ch / 2 + 1, cw - 12);
        ctx.restore();
      });
      ctx.restore();
    }

    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 536);
  }

  // =========================================================================
  // ENGINE 2: attention_arcs (Concrete Words + Weighted Cubic Bézier Arches!)
  // =========================================================================
  function renderAttentionArcs(ctx, sg, pal, state) {
    const items = (sg.items || []).slice(0, 6);
    const n = items.length;
    const gap = 20;
    const maxW = Math.min(210, Math.floor((STAGE.w - 40 - gap * (n - 1)) / Math.max(1, n)));
    const cardH = 88;
    const cardY = 362;
    const totalW = n * maxW + (n - 1) * gap;
    const startX = STAGE.x + (STAGE.w - totalW) / 2;

    const idRect = {};
    items.forEach((it, i) => {
      idRect[it.id] = { x: startX + i * (maxW + gap), y: cardY, w: maxW, h: cardH, item: it };
    });

    // Draw weighted Bezier arches ABOVE the cards (zero overlap, sorted by span so tall arcs clear short ones!)
    const links = (sg.links || []).slice(0, 4).map((lk, idx) => {
      const a = idRect[lk.from];
      const b = idRect[lk.to];
      const span = a && b ? Math.abs(a.x - b.x) : 0;
      return { lk, a, b, span, idx };
    }).filter((x) => x.a && x.b).sort((x, y) => x.span - y.span);

    links.forEach(({ lk, a, b, span, idx }, rank) => {
      const revA = getBeatReveal(state, a.item.beat, 0.55);
      const revB = getBeatReveal(state, b.item.beat, 0.55);
      const rawLk = getBeatReveal(state, lk.beat, 0.72);
      const rev = Math.min(clamp((revA - 0.14) / 0.86), clamp((revB - 0.14) / 0.86), rawLk);
      if (rev <= 0.01) return;
      const p0 = { x: a.x + a.w / 2, y: a.y - 6 };
      const p1 = { x: b.x + b.w / 2, y: b.y - 6 };
      const archH = Math.min(235, 88 + rank * 56 + span * 0.14);
      const c1 = { x: p0.x, y: p0.y - archH };
      const c2 = { x: p1.x, y: p1.y - archH };
      drawBezierConnector(ctx, p0, c1, c2, p1, pal, {
        role: lk.role || "burg",
        width: 2 + lk.weight * 3.2,
        reveal: rev,
        pulse: lk.pulse !== false,
        phase: idx * 0.28,
        t: state.t,
        reduced: state.reduced,
        label: lk.label,
        filledLabel: lk.weight >= 0.7,
        alpha: lk.weight < 0.35 ? 0.65 : 1,
      });
    });

    // Draw sculpted word cards
    items.forEach((it) => {
      const r = idRect[it.id];
      const rev = getBeatReveal(state, it.beat, 0.55);
      if (rev <= 0.01) return;
      const isStrong = it.role === "burg";
      const sc = 0.88 + 0.12 * springPop(rev, state.reduced);
      const rs = roleStyle(pal, it.role);
      drawCard25D(ctx, r.x, r.y, r.w, r.h, pal, {
        radius: 16,
        role: it.role,
        filled: isStrong,
        tinted: it.role === "teal" || it.role === "indigo" || it.role === "amber",
        accentStroke: it.role !== "neutral",
        active: isBeatActive(state, it.beat),
        scale: sc,
      });
      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = "800 20px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = isStrong ? rs.onMain : pal.ink;
      ctx.fillText(it.label, r.x + r.w / 2, r.y + (it.sub ? 35 : r.h / 2), r.w - 22);
      if (it.sub) {
        ctx.font = "600 13px 'Inter', sans-serif";
        ctx.fillStyle = isStrong ? "rgba(255,255,255,0.85)" : rs.main;
        ctx.fillText(it.sub, r.x + r.w / 2, r.y + 64, r.w - 18);
      }
      ctx.restore();
    });

    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 526);
  }

  // =========================================================================
  // ENGINE 3: world_duel (Two Illustrated 2.5D Mini-Worlds Side-by-Side!)
  // =========================================================================
  function renderWorldDuel(ctx, sg, pal, state) {
    const gap = 36;
    const cardW = (STAGE.w - gap) / 2;
    const cardH = sg.takeaway?.text ? 378 : 426;
    const cardY = STAGE.y + 8;

    const sides = [
      { data: sg.left, x: STAGE.x, role: sg.left?.mood === "muted" ? "neutral" : "risk" },
      { data: sg.right, x: STAGE.x + cardW + gap, role: sg.right?.mood === "burg" ? "burg" : "teal" },
    ];

    sides.forEach(({ data, x, role }) => {
      if (!data) return;
      const rev = getBeatReveal(state, data.beat, 0.6);
      if (rev <= 0.01) return;
      const rs = roleStyle(pal, role);
      const sc = 0.92 + 0.08 * springPop(rev, state.reduced);
      drawCard25D(ctx, x, cardY, cardW, cardH, pal, {
        radius: 22, role, tinted: true, accentStroke: true, active: isBeatActive(state, data.beat), scale: sc,
      });

      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev);
      // Header + metric badge
      ctx.font = "800 22px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(data.title, x + 28, cardY + 38, cardW - 180);

      if (data.metric) {
        ctx.font = "700 14px 'JetBrains Mono', monospace";
        const mw = Math.min(165, ctx.measureText(data.metric).width + 24);
        ctx.fillStyle = rs.main;
        rr(ctx, x + cardW - mw - 24, cardY + 22, mw, 32, 16);
        ctx.fill();
        ctx.fillStyle = rs.onMain;
        ctx.textAlign = "center";
        ctx.fillText(data.metric, x + cardW - mw / 2 - 24, cardY + 39, mw - 12);
      }

      // Large sculpted 2.5D illustrated prop in center stage of each world!
      if (window.LecturePropLibrary) {
        window.LecturePropLibrary.drawProp(ctx, data.prop, x + cardW / 2, cardY + 158, 152, pal, role, state.t, state.reduced);
      }

      // 2-3 clean compact points below illustration
      const pts = (data.points || []).slice(0, 3);
      pts.forEach((pt, pi) => {
        const py = cardY + 266 + pi * 36;
        ctx.fillStyle = rs.main;
        ctx.beginPath();
        ctx.arc(x + 34, py, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = "600 16px 'Inter', sans-serif";
        ctx.fillStyle = pal.slate;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(pt, x + 48, py, cardW - 76);
      });
      ctx.restore();
    });

    // Center VS badge between the two worlds (only once BOTH sides are visible!)
    const revL = sg.left ? getBeatReveal(state, sg.left.beat ?? 0, 0.5) : 0;
    const revR = sg.right ? getBeatReveal(state, sg.right.beat ?? 1, 0.5) : 0;
    const revVs = Math.min(revL, revR);
    if (revVs > 0.1) {
      const cx = STAGE.x + STAGE.w / 2;
      const cy = cardY + 158;
      ctx.save();
      ctx.globalAlpha = easeOutCubic(revVs);
      drawCard25D(ctx, cx - 26, cy - 26, 52, 52, pal, { radius: 26, role: "burg", filled: true });
      ctx.font = "800 15px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.hc ? "#09090B" : "#FFFFFF";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("VS", cx, cy + 1);
      ctx.restore();
    }

    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 534);
  }

  // =========================================================================
  // ENGINE 4: flow_blueprint (Semantic DAG + Exact Edge-to-Edge Connectors!)
  // =========================================================================
  function renderFlowBlueprint(ctx, sg, pal, state) {
    const nodes = (sg.nodes || []).slice(0, 6);
    const maxCol = Math.max(1, ...nodes.map((n) => n.col || 0));
    const maxRow = Math.max(0, ...nodes.map((n) => n.row || 0));
    const cols = maxCol + 1;
    const rows = maxRow + 1;

    const hasTake = Boolean(sg.takeaway?.text);
    const areaY = STAGE.y + 34;
    const areaH = (hasTake ? 350 : 400);
    const colGap = 44;
    const rowGap = 44;
    const nodeW = Math.min(270, Math.floor((STAGE.w - 40 - colGap * (cols - 1)) / cols));
    const nodeH = rows === 1 ? 156 : Math.min(144, Math.floor((areaH - rowGap) / 2));
    const gridW = cols * nodeW + (cols - 1) * colGap;
    const gridH = rows * nodeH + (rows - 1) * rowGap;
    const originX = STAGE.x + (STAGE.w - gridW) / 2;
    const originY = areaY + (areaH - gridH) / 2;

    // Optional shaded semantic zones behind columns (reveal smoothly with their first node!)
    (sg.zones || []).forEach((z) => {
      const c0 = clamp(z.cols[0], 0, maxCol);
      const c1 = clamp(z.cols[1], c0, maxCol);
      const zoneNodes = nodes.filter((n) => (n.col || 0) >= c0 && (n.col || 0) <= c1);
      const zoneBeat = zoneNodes.length ? Math.min(...zoneNodes.map((n) => Number(n.beat ?? 0))) : 0;
      const zRev = getBeatReveal(state, zoneBeat, 0.55);
      if (zRev <= 0.01) return;
      const zx = originX + c0 * (nodeW + colGap) - 16;
      const zw = (c1 - c0 + 1) * nodeW + (c1 - c0) * colGap + 32;
      const zy = originY - 34;
      const zh = gridH + 50;
      const rs = roleStyle(pal, z.role);
      ctx.save();
      ctx.globalAlpha = easeOutCubic(zRev) * (pal.hc ? 0.35 : 0.65);
      ctx.fillStyle = rs.soft;
      rr(ctx, zx, zy, zw, zh, 22);
      ctx.fill();
      ctx.globalAlpha = easeOutCubic(zRev) * 0.6;
      ctx.strokeStyle = rs.main;
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = easeOutCubic(zRev);
      ctx.font = "700 12px 'JetBrains Mono', monospace";
      ctx.fillStyle = rs.main;
      ctx.textAlign = "left";
      ctx.fillText(z.label.toUpperCase(), zx + 16, zy + 20);
      ctx.restore();
    });

    // Compute exact node rects
    const rectById = {};
    nodes.forEach((nd) => {
      const x = originX + (nd.col || 0) * (nodeW + colGap);
      const y = originY + (nd.row || 0) * (nodeH + rowGap);
      rectById[nd.id] = { x, y, w: nodeW, h: nodeH, node: nd };
    });

    // Render exact edge-to-edge Bézier arrows ONLY once both endpoint nodes are visible!
    (sg.edges || []).forEach((ed, ei) => {
      const a = rectById[ed.from];
      const b = rectById[ed.to];
      if (!a || !b) return;
      const revA = getBeatReveal(state, a.node.beat, 0.55);
      const revB = getBeatReveal(state, b.node.beat, 0.55);
      const rawEd = getBeatReveal(state, ed.beat, 0.65);
      const rev = Math.min(clamp((revA - 0.14) / 0.86), clamp((revB - 0.14) / 0.86), rawEd);
      if (rev <= 0.01) return;

      const ax = a.x + a.w / 2, ay = a.y + a.h / 2;
      const bx = b.x + b.w / 2, by = b.y + b.h / 2;

      if (ed.style === "feedback" || bx < ax - 10) {
        // Overhead feedback loop arch (NEVER collides with nodes!)
        const p0 = { x: ax, y: a.y - 5 };
        const p1 = { x: bx, y: b.y - 5 };
        const lift = 72 + ei * 18;
        drawBezierConnector(ctx, p0, { x: p0.x, y: p0.y - lift }, { x: p1.x, y: p1.y - lift }, p1, pal, {
          role: ed.role || "amber", reveal: rev, dashed: true, pulse: true, phase: ei * 0.25, t: state.t, reduced: state.reduced, label: ed.label,
        });
      } else {
        const p0 = clipRectEdge(a, bx, by, 5);
        const p1 = clipRectEdge(b, ax, ay, 5);
        const mx = (p0.x + p1.x) / 2;
        const c1 = { x: mx, y: p0.y };
        const c2 = { x: mx, y: p1.y };
        drawBezierConnector(ctx, p0, c1, c2, p1, pal, {
          role: ed.role || "teal", reveal: rev, pulse: true, phase: ei * 0.22, t: state.t, reduced: state.reduced, label: ed.label, labelDy: -18,
        });
      }
    });

    // Render 2.5D sculpted nodes
    nodes.forEach((nd) => {
      const r = rectById[nd.id];
      const rev = getBeatReveal(state, nd.beat, 0.55);
      if (rev <= 0.01) return;
      const sc = 0.88 + 0.12 * springPop(rev, state.reduced);
      drawCard25D(ctx, r.x, r.y, r.w, r.h, pal, {
        radius: 18, role: nd.role, tinted: true, accentStroke: true, leftSpine: true, active: isBeatActive(state, nd.beat), scale: sc,
      });

      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev);
      if (window.LecturePropLibrary) {
        window.LecturePropLibrary.drawProp(ctx, nd.prop, r.x + r.w / 2, r.y + 44, 52, pal, nd.role, state.t, state.reduced);
      }
      ctx.font = "800 18px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(nd.label, r.x + r.w / 2, r.y + 92, r.w - 28);
      if (nd.sub) {
        ctx.font = "500 13.5px 'Inter', sans-serif";
        ctx.fillStyle = pal.muted;
        const lines = wrapLines(ctx, nd.sub, r.w - 30, 2);
        lines.forEach((ln, li) => ctx.fillText(ln, r.x + r.w / 2, r.y + 116 + li * 18, r.w - 28));
      }
      ctx.restore();
    });

    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 534);
  }

  // =========================================================================
  // ENGINE 5: cutaway_inspector (2.5D Isometric Layers + Precision Callouts!)
  // =========================================================================
  function renderCutawayInspector(ctx, sg, pal, state) {
    const layers = (sg.layers || []).slice(0, 4);
    const leftX = STAGE.x + 250;
    const rightX = STAGE.x + 560;
    const rightW = STAGE.w - 580;
    const rowH = Math.min(88, Math.floor(360 / Math.max(2, layers.length)));
    const rowGap = 16;
    const totalH = layers.length * rowH + (layers.length - 1) * rowGap;
    const startY = STAGE.y + (396 - totalH) / 2;

    if (sg.mode === "concentric") {
      // Concentric cutaway rings on the left
      const cx = leftX + 20;
      const cy = STAGE.y + 200;
      for (let i = layers.length - 1; i >= 0; i--) {
        const ly = layers[i];
        const rev = getBeatReveal(state, ly.beat, 0.6);
        if (rev <= 0.01) continue;
        const rad = 64 + i * 38;
        const rs = roleStyle(pal, ly.role);
        ctx.save();
        ctx.globalAlpha = easeOutCubic(rev);
        ctx.fillStyle = rs.soft;
        ctx.strokeStyle = rs.main;
        ctx.lineWidth = isBeatActive(state, ly.beat) ? 3 : 2;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
      const coreRev = layers.length ? getBeatReveal(state, Math.min(...layers.map((l) => Number(l.beat ?? 0))), 0.6) : 1;
      if (window.LecturePropLibrary && coreRev > 0.01) {
        ctx.save();
        ctx.globalAlpha = easeOutCubic(coreRev);
        window.LecturePropLibrary.drawProp(ctx, sg.coreProp, cx, cy, 74, pal, "burg", state.t, state.reduced);
        ctx.restore();
      }
    } else {
      // Sculpted isometric stacked strata on the left
      for (let i = layers.length - 1; i >= 0; i--) {
        const ly = layers[i];
        const rev = getBeatReveal(state, ly.beat, 0.6);
        if (rev <= 0.01) continue;
        const cy = startY + i * (rowH + rowGap) + rowH / 2;
        const rs = roleStyle(pal, ly.role);
        const w2 = 175;
        const h2 = 34;
        ctx.save();
        ctx.globalAlpha = easeOutCubic(rev);
        const lift = isBeatActive(state, ly.beat) ? -5 : 0;
        ctx.translate(0, lift);
        ctx.fillStyle = rs.main;
        ctx.beginPath();
        ctx.moveTo(leftX, cy - h2);
        ctx.lineTo(leftX + w2, cy);
        ctx.lineTo(leftX, cy + h2);
        ctx.lineTo(leftX - w2, cy);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.font = "800 15px 'Manrope', sans-serif";
        ctx.fillStyle = rs.onMain;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`0${i + 1}`, leftX, cy + 1);
        ctx.restore();
      }
    }

    // Precision outer-margin HUD callout cards on the right with zero-collision horizontal leaders
    layers.forEach((ly, i) => {
      const rev = getBeatReveal(state, ly.beat, 0.6);
      if (rev <= 0.01) return;
      const cy = startY + i * (rowH + rowGap);
      const rs = roleStyle(pal, ly.role);
      const activeLift = (sg.mode !== "concentric" && isBeatActive(state, ly.beat)) ? -5 : 0;
      const anchorX = sg.mode === "concentric" ? (leftX + 20 + 64 + i * 34) : (leftX + 175);
      const anchorY = sg.mode === "concentric" ? (STAGE.y + 200 - (layers.length - 1 - i * 2) * 28) : (cy + rowH / 2 + activeLift);
      const leaderRev = clamp((rev - 0.12) / 0.88);

      if (leaderRev > 0.01) {
        drawBezierConnector(
          ctx,
          { x: anchorX, y: anchorY },
          { x: anchorX + 55, y: anchorY },
          { x: rightX - 55, y: cy + rowH / 2 },
          { x: rightX - 6, y: cy + rowH / 2 },
          pal,
          { role: ly.role, reveal: leaderRev, width: 2.2, t: state.t, reduced: state.reduced }
        );
      }

      drawCard25D(ctx, rightX, cy, rightW, rowH, pal, {
        radius: 15, role: ly.role, leftSpine: true, tinted: isBeatActive(state, ly.beat), active: isBeatActive(state, ly.beat),
      });
      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev);
      ctx.font = "800 18px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(ly.label, rightX + 24, cy + (ly.sub ? 30 : rowH / 2), rightW - 44);
      if (ly.sub) {
        ctx.font = "500 14.5px 'Inter', sans-serif";
        ctx.fillStyle = pal.muted;
        ctx.fillText(ly.sub, rightX + 24, cy + 58, rightW - 44);
      }
      ctx.restore();
    });

    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 536);
  }

  // =========================================================================
  // ENGINE 6: probability_race (Sculptural Bars + Live Counter Roll!)
  // =========================================================================
  function renderProbabilityRace(ctx, sg, pal, state) {
    const bars = (sg.bars || []).slice(0, 5);
    const maxVal = Math.max(1, ...bars.map((b) => Number(b.value) || 1));
    const boxX = STAGE.x + 36;
    const boxW = STAGE.w - 72;
    const boxY = STAGE.y + 10;
    const boxH = sg.formula || sg.takeaway?.text ? 378 : 422;

    drawCard25D(ctx, boxX, boxY, boxW, boxH, pal, { radius: 22, role: "neutral" });

    if (sg.subtitle) {
      ctx.font = "700 14px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.muted;
      ctx.textAlign = "left";
      ctx.fillText(sg.subtitle.toUpperCase(), boxX + 32, boxY + 34);
    }

    const labelW = 240;
    const valW = 120;
    const trackX = boxX + 32 + labelW;
    const trackW = boxW - 64 - labelW - valW;
    const topPad = sg.subtitle ? 64 : 36;
    const rowH = Math.min(62, Math.floor((boxH - topPad - 24) / Math.max(1, bars.length)));

    bars.forEach((b, i) => {
      const rev = getBeatReveal(state, b.beat, 0.72);
      if (rev <= 0.01) return;
      const u = easeOutCubic(rev);
      const y = boxY + topPad + i * rowH;
      const barH = Math.min(42, rowH - 14);
      const rs = roleStyle(pal, b.role || (b.winner ? "burg" : "teal"));

      ctx.save();
      ctx.globalAlpha = u;
      ctx.font = b.winner ? "800 18px 'Manrope', sans-serif" : "600 16.5px 'Inter', sans-serif";
      ctx.fillStyle = b.winner ? pal.ink : pal.slate;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(b.label, boxX + 32, y + barH / 2, labelW - 18);

      // Recessed pearl track
      ctx.fillStyle = pal.well;
      rr(ctx, trackX, y, trackW, barH, barH / 2);
      ctx.fill();

      // Animated sculptural gradient bar
      const fillW = Math.max(barH, trackW * (b.value / maxVal) * u);
      const g = ctx.createLinearGradient(trackX, y, trackX + fillW, y);
      g.addColorStop(0, rs.main);
      g.addColorStop(1, b.winner ? pal.amber : rs.deep);
      ctx.fillStyle = g;
      rr(ctx, trackX, y, fillW, barH, barH / 2);
      ctx.fill();

      // Tabular counter roll readout
      const numeric = Number(b.value) || 0;
      const shown = u < 0.96 ? `${Math.round(numeric * u)}${sg.unit || ""}` : b.display;
      ctx.font = "800 18px 'JetBrains Mono', monospace";
      ctx.fillStyle = b.winner ? rs.main : pal.ink;
      ctx.textAlign = "right";
      ctx.fillText(shown, boxX + boxW - 32, y + barH / 2);
      ctx.restore();
    });

    if (sg.formula) {
      drawVoxTakeaway(ctx, { text: sg.formula, highlight: sg.formula.split(" ")[0], beat: 0 }, pal, state, 532);
    } else {
      drawVoxTakeaway(ctx, sg.takeaway, pal, state, 532);
    }
  }

  // =========================================================================
  // ENGINE 7: wave_dynamics (Smooth Area Spline + Animated Rider + Threshold!)
  // =========================================================================
  function renderWaveDynamics(ctx, sg, pal, state) {
    const boxX = STAGE.x + 30;
    const boxW = STAGE.w - 60;
    const boxY = STAGE.y + 8;
    const boxH = sg.takeaway?.text ? 378 : 426;
    drawCard25D(ctx, boxX, boxY, boxW, boxH, pal, { radius: 22, role: "neutral" });

    const plot = { x: boxX + 86, y: boxY + 42, w: boxW - 126, h: boxH - 96 };

    // Subtle horizontal gridlines
    ctx.save();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const gy = plot.y + (plot.h * g) / 4;
      ctx.beginPath(); ctx.moveTo(plot.x, gy); ctx.lineTo(plot.x + plot.w, gy); ctx.stroke();
    }
    ctx.font = "700 12px 'JetBrains Mono', monospace";
    ctx.fillStyle = pal.muted;
    ctx.textAlign = "center";
    ctx.fillText(sg.xLabel || "ЭТАП", plot.x + plot.w / 2, plot.y + plot.h + 32);
    ctx.save();
    ctx.translate(boxX + 34, plot.y + plot.h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(sg.yLabel || "УРОВЕНЬ", 0, 0);
    ctx.restore();

    // Optional threshold line
    if (sg.threshold) {
      const ty = plot.y + plot.h * (1 - sg.threshold.y / 100);
      ctx.strokeStyle = pal.risk;
      ctx.setLineDash([7, 5]);
      ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.moveTo(plot.x, ty); ctx.lineTo(plot.x + plot.w, ty); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = pal.risk;
      ctx.textAlign = "right";
      ctx.fillText(sg.threshold.label, plot.x + plot.w, ty - 8);
    }

    // Smooth spline series
    (sg.series || []).forEach((sr, si) => {
      const rev = getBeatReveal(state, sr.beat, 0.9);
      if (rev <= 0.01) return;
      const u = easeOutCubic(rev);
      const rs = roleStyle(pal, sr.role);
      const pts = sr.points.map((val, pi) => ({
        x: plot.x + (plot.w * pi) / Math.max(1, sr.points.length - 1),
        y: plot.y + plot.h * (1 - val / 100),
      }));

      ctx.save();
      ctx.beginPath();
      ctx.rect(plot.x - 4, plot.y - 12, (plot.w + 8) * u, plot.h + 24);
      ctx.clip();

      ctx.beginPath();
      pts.forEach((p, pi) => {
        if (pi === 0) ctx.moveTo(p.x, p.y);
        else {
          const prev = pts[pi - 1];
          const mx = (prev.x + p.x) / 2;
          ctx.bezierCurveTo(mx, prev.y, mx, p.y, p.x, p.y);
        }
      });
      ctx.strokeStyle = rs.main;
      ctx.lineWidth = 3.6;
      ctx.stroke();

      if (sr.fill) {
        ctx.lineTo(pts[pts.length - 1].x, plot.y + plot.h);
        ctx.lineTo(pts[0].x, plot.y + plot.h);
        ctx.closePath();
        const ag = ctx.createLinearGradient(0, plot.y, 0, plot.y + plot.h);
        ag.addColorStop(0, rs.soft);
        ag.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = ag;
        ctx.fill();
      }
      ctx.restore();

      // Legend badge top-right
      const lx = plot.x + plot.w - si * 190;
      ctx.fillStyle = rs.main;
      ctx.beginPath(); ctx.arc(lx - 130, boxY + 24, 5, 0, Math.PI * 2); ctx.fill();
      ctx.font = "700 13px 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.fillText(sr.label, lx - 120, boxY + 28, 120);
    });

    // Markers (appear ONLY after primary curve has swept past mk.xPct!)
    const baseSeries = sg.series?.[0];
    const basePts = baseSeries?.points || [50, 50];
    const s0Reach = easeOutCubic(getBeatReveal(state, baseSeries?.beat ?? 0, 0.9));
    (sg.markers || []).forEach((mk) => {
      if (s0Reach < mk.xPct * 0.88) return;
      const rev = Math.min(getBeatReveal(state, mk.beat, 0.55), clamp((s0Reach - mk.xPct * 0.88) / 0.14));
      if (rev <= 0.01) return;
      const mx = plot.x + plot.w * mk.xPct;
      const fIdx = mk.xPct * (basePts.length - 1);
      const i0 = Math.floor(fIdx);
      const i1 = Math.min(basePts.length - 1, i0 + 1);
      const val = basePts[i0] + (basePts[i1] - basePts[i0]) * (fIdx - i0);
      const my = plot.y + plot.h * (1 - val / 100);
      const rs = roleStyle(pal, mk.role);

      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev);
      ctx.fillStyle = rs.main;
      ctx.beginPath(); ctx.arc(mx, my, 7, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#FFFFFF"; ctx.lineWidth = 2.5; ctx.stroke();
      ctx.font = "700 13.5px 'Inter', sans-serif";
      const pw = ctx.measureText(mk.label).width + 24;
      const py = Math.max(plot.y + 6, my - 46);
      drawCard25D(ctx, clamp(mx - pw / 2, plot.x, plot.x + plot.w - pw), py, pw, 30, pal, { radius: 15, role: mk.role, accentStroke: true });
      ctx.fillStyle = rs.main;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(mk.label, clamp(mx, plot.x + pw / 2, plot.x + plot.w - pw / 2), py + 15.5);
      ctx.restore();
    });

    ctx.restore();
    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 534);
  }

  // =========================================================================
  // ENGINE 8: concept_constellation (Clusters + Auto-Repelled Concept Pills!)
  // =========================================================================
  function renderConceptConstellation(ctx, sg, pal, state) {
    const box = { x: STAGE.x + 24, y: STAGE.y + 8, w: STAGE.w - 48, h: sg.takeaway?.text ? 378 : 426 };
    drawCard25D(ctx, box.x, box.y, box.w, box.h, pal, { radius: 22, role: "neutral" });

    // Soft cluster clouds
    (sg.clusters || []).forEach((cl) => {
      const cx = box.x + (box.w * cl.cx) / 100;
      const cy = box.y + (box.h * cl.cy) / 100;
      const r = (Math.min(box.w, box.h) * cl.r) / 100;
      const rs = roleStyle(pal, cl.role);
      ctx.save();
      ctx.fillStyle = rs.soft;
      ctx.globalAlpha = pal.hc ? 0.35 : 0.7;
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
      ctx.font = "700 12px 'JetBrains Mono', monospace";
      ctx.fillStyle = rs.main;
      ctx.globalAlpha = 0.85;
      ctx.textAlign = "center";
      ctx.fillText(cl.label.toUpperCase(), cx, cy - r + 18);
      ctx.restore();
    });

    // Measure & collision-resolve node pill positions (6-pass AABB separation -> 0% overlap!)
    ctx.font = "700 16px 'Manrope', 'Inter', sans-serif";
    const placed = (sg.nodes || []).slice(0, 6).map((nd) => {
      const w = Math.max(122, Math.min(210, ctx.measureText(nd.label).width + 38));
      const h = nd.size >= 3 ? 52 : 44;
      const x = clamp(box.x + (box.w * nd.x) / 100 - w / 2, box.x + 24, box.x + box.w - w - 24);
      const y = clamp(box.y + (box.h * nd.y) / 100 - h / 2, box.y + 32, box.y + box.h - h - 32);
      return { nd, x, y, w, h };
    });

    for (let iter = 0; iter < 6; iter++) {
      for (let i = 0; i < placed.length; i++) {
        for (let j = i + 1; j < placed.length; j++) {
          const a = placed[i], b = placed[j];
          const pad = 16;
          const ox = Math.min(a.x + a.w + pad, b.x + b.w + pad) - Math.max(a.x, b.x);
          const oy = Math.min(a.y + a.h + pad, b.y + b.h + pad) - Math.max(a.y, b.y);
          if (ox > 0 && oy > 0) {
            if (oy < ox) {
              const push = oy / 2 + 2;
              if (a.y <= b.y) { a.y -= push; b.y += push; } else { a.y += push; b.y -= push; }
            } else {
              const push = ox / 2 + 2;
              if (a.x <= b.x) { a.x -= push; b.x += push; } else { a.x += push; b.x -= push; }
            }
            a.x = clamp(a.x, box.x + 20, box.x + box.w - a.w - 20);
            a.y = clamp(a.y, box.y + 28, box.y + box.h - a.h - 28);
            b.x = clamp(b.x, box.x + 20, box.x + box.w - b.w - 20);
            b.y = clamp(b.y, box.y + 28, box.y + box.h - b.h - 28);
          }
        }
      }
    }

    const byId = {};
    placed.forEach((p) => { byId[p.nd.id] = p; });

    // Links (strictly gated by BOTH endpoint nodes so zero floating connectors!)
    (sg.links || []).forEach((lk, li) => {
      const a = byId[lk.from], b = byId[lk.to];
      if (!a || !b) return;
      const revA = getBeatReveal(state, a.nd.beat, 0.55);
      const revB = getBeatReveal(state, b.nd.beat, 0.55);
      const rawLk = getBeatReveal(state, lk.beat, 0.65);
      const rev = Math.min(clamp((revA - 0.14) / 0.86), clamp((revB - 0.14) / 0.86), rawLk);
      if (rev <= 0.01) return;
      const p0 = clipRectEdge(a, b.x + b.w / 2, b.y + b.h / 2, 4);
      const p1 = clipRectEdge(b, a.x + a.w / 2, a.y + a.h / 2, 4);
      const mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2 - 24;
      drawBezierConnector(ctx, p0, { x: mx, y: my }, { x: mx, y: my }, p1, pal, {
        role: "burg", reveal: rev, dashed: true, arrow: false, pulse: true, phase: li * 0.25, t: state.t, reduced: state.reduced, label: lk.label,
      });
    });

    // Nodes
    placed.forEach(({ nd, x, y, w, h }) => {
      const rev = getBeatReveal(state, nd.beat, 0.55);
      if (rev <= 0.01) return;
      const filled = nd.size >= 3;
      const rs = roleStyle(pal, nd.role);
      drawCard25D(ctx, x, y, w, h, pal, {
        radius: h / 2, role: nd.role, filled, tinted: !filled, accentStroke: true, active: isBeatActive(state, nd.beat),
        scale: 0.88 + 0.12 * springPop(rev, state.reduced),
      });
      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev);
      ctx.font = "700 16px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = filled ? rs.onMain : pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(nd.label, x + w / 2, y + h / 2 + 0.5, w - 24);
      ctx.restore();
    });

    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 534);
  }

  // =========================================================================
  // ENGINE 9: scale_fulcrum (Damped-Spring Balance Beam + Stacked Weights!)
  // =========================================================================
  function renderScaleFulcrum(ctx, sg, pal, state) {
    const cx = STAGE.x + STAGE.w / 2;
    const baseY = 468;
    const pivotY = 338;
    const beamHalf = 340;
    // Drive tilt dynamically from actual revealed left vs right weights (never tilts toward an empty pan!)
    const sortedLeft = [...(sg.leftWeights || [])].sort((a, b) => Number(a.beat ?? 0) - Number(b.beat ?? 0));
    const sortedRight = [...(sg.rightWeights || [])].sort((a, b) => Number(a.beat ?? 0) - Number(b.beat ?? 0));
    const leftMass = sortedLeft.reduce((sum, w) => sum + (Number(w.weight) || 2) * easeOutCubic(getBeatReveal(state, w.beat, 0.55)), 0);
    const rightMass = sortedRight.reduce((sum, w) => sum + (Number(w.weight) || 2) * easeOutCubic(getBeatReveal(state, w.beat, 0.55)), 0);
    const totalMass = leftMass + rightMass;
    const dynamicNorm = totalMass > 0.01 ? ((rightMass - leftMass) / Math.max(2, totalMass)) : 0;
    const targetTilt = totalMass > 0.01 ? (0.55 * (Number(sg.tilt) || 0.3) * clamp(totalMass / 4, 0, 1) + 0.45 * dynamicNorm) : 0;
    const tiltRad = targetTilt * 0.16 + (state.reduced ? 0 : Math.sin(state.t * 1.8) * 0.010);

    // Fulcrum pedestal
    ctx.save();
    const pg = ctx.createLinearGradient(cx, pivotY, cx, baseY);
    pg.addColorStop(0, pal.burg);
    pg.addColorStop(1, pal.burgDeep);
    ctx.fillStyle = pg;
    ctx.beginPath();
    ctx.moveTo(cx, pivotY);
    ctx.lineTo(cx + 46, baseY);
    ctx.lineTo(cx - 46, baseY);
    ctx.closePath();
    ctx.fill();
    rr(ctx, cx - 120, baseY - 10, 240, 14, 7);
    ctx.fill();

    // Tilted beam
    const lx = cx - Math.cos(tiltRad) * beamHalf;
    const ly = pivotY - Math.sin(tiltRad) * beamHalf;
    const rx = cx + Math.cos(tiltRad) * beamHalf;
    const ry = pivotY + Math.sin(tiltRad) * beamHalf;

    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 8;
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(rx, ry); ctx.stroke();

    ctx.fillStyle = pal.cardBg;
    ctx.strokeStyle = pal.burg;
    ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(cx, pivotY, 12, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

    // Pan titles & stacked weights on each side
    const drawPan = (px, py, title, weights, role) => {
      const pw = 290;
      ctx.fillStyle = roleStyle(pal, role).main;
      rr(ctx, px - pw / 2, py + 4, pw, 10, 5);
      ctx.fill();
      ctx.font = "800 17px 'Manrope', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.fillText(title, px, py + 38, pw);

      let stackY = py - 8;
      (weights || []).forEach((w) => {
        const rev = getBeatReveal(state, w.beat, 0.55);
        if (rev <= 0.01) return;
        const bh = 46;
        const bw = Math.min(256, 170 + (w.weight || 2) * 18);
        const drop = (1 - springPop(rev, state.reduced)) * -44;
        const y = stackY - bh + drop;
        drawCard25D(ctx, px - bw / 2, y, bw, bh, pal, {
          radius: 12, role: w.role, tinted: true, accentStroke: true, active: isBeatActive(state, w.beat),
        });
        ctx.font = "700 15.5px 'Inter', sans-serif";
        ctx.fillStyle = pal.ink;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(w.label, px, y + bh / 2, bw - 20);
        stackY -= bh + 10;
      });
    };

    drawPan(lx, ly, sg.leftTitle || "Издержки", sortedLeft, "risk");
    drawPan(rx, ry, sg.rightTitle || "Эффект", sortedRight, "teal");
    ctx.restore();

    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 534);
  }

  // =========================================================================
  // ENGINE 10: hero_dissection (Sculpted 2.5D Hero OR Unconstrained customArt!)
  // =========================================================================
  function renderHeroDissection(ctx, sg, pal, state) {
    const cx = STAGE.x + STAGE.w / 2;
    const cy = STAGE.y + 196;
    const rev0 = getBeatReveal(state, 0, 0.6);

    // Center elevated hero disc + sculpted prop (or Skill-05 customArt!)
    if (rev0 > 0.01) {
      const sc = 0.88 + 0.12 * springPop(rev0, state.reduced);
      drawCard25D(ctx, cx - 148, cy - 144, 296, 288, pal, {
        radius: 36, role: "burg", tinted: true, accentStroke: true, active: isBeatActive(state, 0), scale: sc,
      });
      ctx.save();
      ctx.globalAlpha = easeOutCubic(rev0);
      let drewCustom = false;
      if (sg.customArt && window.LecturePropLibrary) {
        drewCustom = window.LecturePropLibrary.drawCustomArt(ctx, sg.customArt, cx, cy - 26, 152, pal);
      }
      if (!drewCustom && window.LecturePropLibrary) {
        window.LecturePropLibrary.drawProp(ctx, sg.heroProp, cx, cy - 26, 148, pal, "burg", state.t, state.reduced);
      }
      ctx.font = "800 20px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.fillText(sg.heroLabel || "", cx, cy + 88, 260);
      if (sg.heroSub) {
        ctx.font = "500 14px 'Inter', sans-serif";
        ctx.fillStyle = pal.muted;
        ctx.fillText(sg.heroSub, cx, cy + 114, 260);
      }
      ctx.restore();
    }

    // Balanced left & right precision HUD callouts (0% collision guaranteed!)
    const lefts = (sg.callouts || []).filter((c) => c.side === "left").slice(0, 2);
    const rights = (sg.callouts || []).filter((c) => c.side !== "left").slice(0, 2);
    const cardW = 340;
    const cardH = 98;

    const drawSide = (arr, isLeft) => {
      const x = isLeft ? STAGE.x + 12 : STAGE.x + STAGE.w - cardW - 12;
      const ys = arr.length === 1 ? [cy - cardH / 2] : [cy - cardH - 22, cy + 22];
      arr.forEach((c, i) => {
        const rev = getBeatReveal(state, c.beat, 0.58);
        if (rev <= 0.01) return;
        const y = ys[i];
        const anchorX = isLeft ? cx - 152 : cx + 152;
        const anchorY = cy + (arr.length === 1 ? 0 : (i === 0 ? -48 : 48));
        const endX = isLeft ? x + cardW + 6 : x - 6;
        const endY = y + cardH / 2;
        const connRev = Math.min(clamp((rev0 - 0.12) / 0.88), clamp((rev - 0.12) / 0.88));

        if (connRev > 0.01) {
          drawBezierConnector(
            ctx,
            { x: anchorX, y: anchorY },
            { x: (anchorX + endX) / 2, y: anchorY },
            { x: (anchorX + endX) / 2, y: endY },
            { x: endX, y: endY },
            pal,
            { role: c.role, reveal: connRev, width: 2.3, t: state.t, reduced: state.reduced }
          );
        }

        drawCard25D(ctx, x, y, cardW, cardH, pal, {
          radius: 16, role: c.role, leftSpine: true, tinted: isBeatActive(state, c.beat), active: isBeatActive(state, c.beat),
          scale: 0.9 + 0.1 * springPop(rev, state.reduced),
        });
        ctx.save();
        ctx.globalAlpha = easeOutCubic(rev);
        ctx.font = "800 18px 'Manrope', 'Inter', sans-serif";
        ctx.fillStyle = roleStyle(pal, c.role).main;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(c.term, x + 22, y + 32, cardW - 36);
        if (c.detail) {
          ctx.font = "500 14.5px 'Inter', sans-serif";
          ctx.fillStyle = pal.slate;
          const lines = wrapLines(ctx, c.detail, cardW - 38, 2);
          lines.forEach((ln, li) => ctx.fillText(ln, x + 22, y + 58 + li * 19, cardW - 36));
        }
        ctx.restore();
      });
    };

    drawSide(lefts, true);
    drawSide(rights, false);
    drawVoxTakeaway(ctx, sg.takeaway, pal, state, 534);
  }

  // =========================================================================
  // MASTER DISPATCHER
  // =========================================================================
  function renderSceneGraph(ctx, scene, state) {
    const sg = _ensureNormalizedBeats(scene?.sceneGraph);
    if (!sg || !sg.engine) return false;
    const pal = getPalette(Boolean(state.highContrast));

    // Subtle editorial scene title header (y: 54..104)
    ctx.save();
    ctx.font = "800 30px 'Manrope', 'Inter', sans-serif";
    ctx.fillStyle = pal.ink;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(scene.title || "", STAGE.x, 86, STAGE.w - 80);
    ctx.fillStyle = pal.burg;
    rr(ctx, STAGE.x, 96, 62, 4, 2);
    ctx.fill();
    ctx.restore();

    switch (sg.engine) {
      case "token_pipeline": renderTokenPipeline(ctx, sg, pal, state); return true;
      case "attention_arcs": renderAttentionArcs(ctx, sg, pal, state); return true;
      case "world_duel": renderWorldDuel(ctx, sg, pal, state); return true;
      case "flow_blueprint": renderFlowBlueprint(ctx, sg, pal, state); return true;
      case "cutaway_inspector": renderCutawayInspector(ctx, sg, pal, state); return true;
      case "probability_race": renderProbabilityRace(ctx, sg, pal, state); return true;
      case "wave_dynamics": renderWaveDynamics(ctx, sg, pal, state); return true;
      case "concept_constellation": renderConceptConstellation(ctx, sg, pal, state); return true;
      case "scale_fulcrum": renderScaleFulcrum(ctx, sg, pal, state); return true;
      case "hero_dissection": renderHeroDissection(ctx, sg, pal, state); return true;
      default: return false;
    }
  }

  window.LectureSceneCompiler = { renderSceneGraph, getPalette };
})();
