// Lecture AI v2 — Editorial Motion Graphics 2D Engine (Vox / 3Blue1Brown / Apple Keynote style)
// Palette: Deep Graphite (#141214) + Warm Burgundy (#7A1C33 / #B83353) + Warm Alabaster (#F4F3F1)
// Audio: 100% preloaded parallel Gemini Native TTS buffers -> ZERO pauses during playback.

window.LectureMotionEngine = class LectureMotionEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.W = canvas.width || 1280;
    this.H = canvas.height || 720;

    this.scenes = [];
    this.courseTitle = "";
    this.isPlaying = false;
    this.playbackSpeed = 1.0;
    this.currentTime = 0;
    this.totalDuration = 0;
    this.lastFrameTs = null;
    this.animFrameId = null;

    // Preloaded WebAudio state (100% ready before playback -> zero mid-video pauses)
    this.audioCtx = null;
    this.ttsEnabled = true;
    this.activeSource = null;
    this.lastSpokenSceneIdx = -1;
    this.isExporting = false;
    this.cancelExportFlag = false;
    this.highContrast = false;

    // Callbacks
    this.onTimeUpdate = null;
    this.onPlayStateChange = null;
    this.onActiveCaptionChange = null;

    this.ambientDots = Array.from({ length: 24 }, (_, i) => ({
      x: ((i * 53 + 17) % 100) / 100,
      y: ((i * 37 + 11) % 100) / 100,
      r: 1.3 + (i % 3) * 0.9,
      speed: 0.004 + (i % 4) * 0.0025,
      phase: i * 0.9,
    }));
  }

  static clamp(v, lo = 0, hi = 1) {
    return Math.max(lo, Math.min(hi, v));
  }

  static easeOutCubic(t) {
    const u = LectureMotionEngine.clamp(t);
    return 1 - Math.pow(1 - u, 3);
  }

  static easeOutQuint(t) {
    const u = LectureMotionEngine.clamp(t);
    return 1 - Math.pow(1 - u, 5);
  }

  static spring(t, stiffness = 170, damping = 20) {
    const u = LectureMotionEngine.clamp(t);
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    const w0 = Math.sqrt(stiffness);
    const zeta = damping / (2 * w0);
    const wd = w0 * Math.sqrt(Math.max(0.02, 1 - zeta * zeta));
    return 1 - Math.exp(-zeta * w0 * u * 1.35) * (Math.cos(wd * u * 1.35) + (zeta / Math.sqrt(Math.max(0.02, 1 - zeta * zeta))) * Math.sin(wd * u * 1.35));
  }

  static stagger(p, idx, step = 0.10, dur = 0.34) {
    return LectureMotionEngine.easeOutCubic((p - idx * step) / dur);
  }

  ensureAudioContext() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.audioCtx = new AC();
    }
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  setScenes(scenes, courseTitle = "") {
    this.pause();
    this.courseTitle = courseTitle || "";
    this.scenes = (Array.isArray(scenes) ? scenes : []).map((sc, idx) => ({
      ...sc,
      index: idx,
      durationSec: Math.max(6, Number(sc.durationSec) || 12),
      audioBuffer: sc.audioBuffer || null,
      beatTimings: sc.beatTimings || null,
    }));
    this.currentTime = 0;
    this.lastSpokenSceneIdx = -1;
    this.recalcTotalDuration();
    this.renderFrame(0);
  }

  async loadBatchAudio(batchResults) {
    const ctx = this.ensureAudioContext();
    if (!ctx || !Array.isArray(batchResults)) return { loadedCount: 0, total: this.scenes.length };
    let loadedCount = 0;

    await Promise.all(
      batchResults.map(async (item) => {
        const idx = item.sceneIndex;
        const sc = this.scenes[idx];
        if (!sc || !item.ok || !item.audioBase64) return;
        try {
          const bin = atob(item.audioBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const decoded = await ctx.decodeAudioData(bytes.buffer.slice(0));
          sc.audioBuffer = decoded;
          sc.audioProvider = item.provider || "gemini_tts";
          sc.beatTimings = Array.isArray(item.beats) && item.beats.length ? item.beats : null;
          // Exact audio-locked scene duration (+0.55s calm breath after speech)
          sc.durationSec = Math.max(4.5, +(decoded.duration + 0.55).toFixed(2));
          loadedCount++;
        } catch (err) {
          console.warn("Audio decode failed for scene", idx, err);
        }
      })
    );

    this.recalcTotalDuration();
    this.renderFrame(this.currentTime);
    return { loadedCount, total: this.scenes.length };
  }

  recalcTotalDuration() {
    let cursor = 0;
    this.scenes.forEach((sc) => {
      sc.startSec = cursor;
      cursor += sc.durationSec;
      sc.endSec = cursor;
    });
    this.totalDuration = Math.max(0.1, cursor);
    if (this.onTimeUpdate) {
      const info = this.getSceneAtTime(this.currentTime);
      this.onTimeUpdate(this.currentTime, this.totalDuration, info.index, this.scenes.length);
    }
  }

  getSceneAtTime(t) {
    if (!this.scenes.length) return { scene: null, index: 0, localTime: 0, progress: 0 };
    const clamped = Math.max(0, Math.min(this.totalDuration - 0.001, t));
    for (let i = 0; i < this.scenes.length; i++) {
      const sc = this.scenes[i];
      if (clamped >= sc.startSec && clamped < sc.endSec) {
        const localTime = clamped - sc.startSec;
        return { scene: sc, index: i, localTime, progress: LectureMotionEngine.clamp(localTime / sc.durationSec) };
      }
    }
    const last = this.scenes[this.scenes.length - 1];
    return { scene: last, index: this.scenes.length - 1, localTime: last.durationSec, progress: 1 };
  }

  getChapterMarks() {
    return this.scenes.map((sc, i) => ({
      index: i,
      title: sc.title || `Глава ${i + 1}`,
      startSec: sc.startSec || 0,
      pct: this.totalDuration > 0 ? ((sc.startSec || 0) / this.totalDuration) * 100 : 0,
    }));
  }

  stopActiveAudio() {
    if (this.activeSource) {
      try {
        this.activeSource.onended = null;
        this.activeSource.stop();
      } catch (_) {}
      this.activeSource = null;
    }
  }

  playSceneAudio(sceneIdx, offsetSec = 0) {
    this.stopActiveAudio();
    if (!this.ttsEnabled || !this.isPlaying) return;
    const sc = this.scenes[sceneIdx];
    if (!sc || !sc.audioBuffer) return;
    const ctx = this.ensureAudioContext();
    if (!ctx) return;
    const safeOffset = Math.max(0, offsetSec - 0.15);
    if (safeOffset >= sc.audioBuffer.duration - 0.08) return;

    const src = ctx.createBufferSource();
    src.buffer = sc.audioBuffer;
    src.playbackRate.value = this.playbackSpeed;
    src.connect(ctx.destination);
    src.start(0, safeOffset);
    this.activeSource = src;
    this.lastSpokenSceneIdx = sceneIdx;
  }

  play() {
    if (!this.scenes.length) return;
    this.ensureAudioContext();
    if (this.currentTime >= this.totalDuration - 0.08) {
      this.currentTime = 0;
    }
    this.isPlaying = true;
    this.lastFrameTs = performance.now();
    const info = this.getSceneAtTime(this.currentTime);
    this.playSceneAudio(info.index, info.localTime);
    if (this.onPlayStateChange) this.onPlayStateChange(true);
    this._loop();
  }

  pause() {
    this.isPlaying = false;
    this.stopActiveAudio();
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    if (this.onPlayStateChange) this.onPlayStateChange(false);
  }

  togglePlay() {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  seekTo(timeSec) {
    this.currentTime = Math.max(0, Math.min(this.totalDuration, Number(timeSec) || 0));
    const info = this.getSceneAtTime(this.currentTime);
    this.lastSpokenSceneIdx = -1;
    if (this.isPlaying) {
      this.playSceneAudio(info.index, info.localTime);
    }
    this.renderFrame(this.currentTime);
    if (this.onTimeUpdate) {
      this.onTimeUpdate(this.currentTime, this.totalDuration, info.index, this.scenes.length);
    }
  }

  jumpToScene(sceneIdx) {
    if (!this.scenes.length) return;
    const idx = Math.max(0, Math.min(this.scenes.length - 1, sceneIdx));
    this.seekTo(this.scenes[idx].startSec || 0);
  }

  setPlaybackSpeed(speed) {
    this.playbackSpeed = Math.max(0.5, Math.min(2.0, Number(speed) || 1.0));
    if (this.isPlaying) {
      const info = this.getSceneAtTime(this.currentTime);
      this.playSceneAudio(info.index, info.localTime);
    }
  }

  setTtsEnabled(enabled) {
    this.ttsEnabled = Boolean(enabled);
    if (!this.ttsEnabled) {
      this.stopActiveAudio();
    } else if (this.isPlaying) {
      const info = this.getSceneAtTime(this.currentTime);
      this.playSceneAudio(info.index, info.localTime);
    }
  }

  _loop() {
    if (!this.isPlaying) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - (this.lastFrameTs || now)) / 1000) * this.playbackSpeed;
    this.lastFrameTs = now;
    this.currentTime += dt;

    if (this.currentTime >= this.totalDuration) {
      this.currentTime = this.totalDuration;
      this.renderFrame(this.currentTime);
      const lastIdx = Math.max(0, this.scenes.length - 1);
      if (this.onTimeUpdate) this.onTimeUpdate(this.totalDuration, this.totalDuration, lastIdx, this.scenes.length);
      this.pause();
      return;
    }

    const info = this.getSceneAtTime(this.currentTime);
    if (info.index !== this.lastSpokenSceneIdx) {
      this.playSceneAudio(info.index, info.localTime);
    }

    this.renderFrame(this.currentTime);
    if (this.onTimeUpdate) {
      this.onTimeUpdate(this.currentTime, this.totalDuration, info.index, this.scenes.length);
    }
    this.animFrameId = requestAnimationFrame(() => this._loop());
  }

  // ---- Typography & Vector Primitives ----

  _palette() {
    if (this.highContrast) {
      return {
        bgTop: "#000000",
        bgBot: "#09090B",
        glow: "rgba(244, 114, 182, 0.22)",
        grid: "rgba(255, 255, 255, 0.08)",
        cardBg: "#111114",
        cardBorder: "rgba(255, 255, 255, 0.28)",
        cardAccentBg: "#3B0A1B",
        cardAccentBorder: "#FB7185",
        ink: "#FFFFFF",
        inkMuted: "#E4E4E7",
        burgundy: "#FB7185",
        burgundySoft: "rgba(251, 113, 133, 0.22)",
        gold: "#FDE047",
        emerald: "#34D399",
        captionBg: "rgba(0, 0, 0, 0.92)",
      };
    }
    return {
      bgTop: "#151315",
      bgBot: "#1E191C",
      glow: "rgba(138, 30, 58, 0.28)",
      grid: "rgba(244, 243, 241, 0.045)",
      cardBg: "rgba(34, 31, 34, 0.92)",
      cardBorder: "rgba(244, 243, 241, 0.11)",
      cardAccentBg: "rgba(122, 28, 51, 0.28)",
      cardAccentBorder: "rgba(196, 69, 99, 0.62)",
      ink: "#F6F5F3",
      inkMuted: "#B8B2B5",
      burgundy: "#B83353",
      burgundyDeep: "#7A1C33",
      burgundySoft: "rgba(184, 51, 83, 0.22)",
      gold: "#DFC394",
      emerald: "#3EA782",
      captionBg: "rgba(14, 12, 14, 0.88)",
    };
  }

  _roundRect(ctx, x, y, w, h, r = 16) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  _wrapText(ctx, text, maxW, maxLines = 3) {
    const words = String(text || "").trim().split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = "";
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const test = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(test).width <= maxW) {
        cur = test;
      } else {
        if (cur) lines.push(cur);
        cur = w;
        if (lines.length >= maxLines) {
          let last = lines[maxLines - 1];
          while (last.length > 4 && ctx.measureText(last + "…").width > maxW) {
            last = last.slice(0, -1).trim();
          }
          lines[maxLines - 1] = last.replace(/[.,;:\-–—]+$/, "") + "…";
          return lines;
        }
      }
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    return lines;
  }

  _drawWrapped(ctx, text, x, y, maxW, lineH, maxLines = 3, align = "left") {
    const lines = this._wrapText(ctx, text, maxW, maxLines);
    ctx.textAlign = align;
    lines.forEach((ln, i) => ctx.fillText(ln, x, y + i * lineH));
    return lines.length;
  }

  _getActiveBeat(sc, localTime) {
    const beats = Array.isArray(sc.beats) && sc.beats.length ? sc.beats : [sc.narration || sc.title || ""];
    if (sc.beatTimings && sc.beatTimings.length === beats.length) {
      for (let i = 0; i < sc.beatTimings.length; i++) {
        if (localTime <= sc.beatTimings[i].end || i === sc.beatTimings.length - 1) {
          const bt = sc.beatTimings[i];
          const bp = LectureMotionEngine.clamp((localTime - bt.start) / Math.max(0.3, bt.dur));
          return { index: i, total: beats.length, text: beats[i], progress: bp };
        }
      }
    }
    const ratio = LectureMotionEngine.clamp(localTime / Math.max(0.5, sc.durationSec));
    const idx = Math.min(beats.length - 1, Math.floor(ratio * beats.length));
    const localP = (ratio * beats.length) - idx;
    return { index: idx, total: beats.length, text: beats[idx], progress: LectureMotionEngine.clamp(localP) };
  }

  // ---- Main Frame Renderer ----

  renderFrame(t) {
    const ctx = this.ctx;
    const W = this.W;
    const H = this.H;
    const pal = this._palette();
    const info = this.getSceneAtTime(t);
    const sc = info.scene;

    // 1. Editorial dark graphite backdrop + subtle burgundy ambient lighting
    const bgGrad = ctx.createLinearGradient(0, 0, W, H);
    bgGrad.addColorStop(0, pal.bgTop);
    bgGrad.addColorStop(1, pal.bgBot);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    const radGrad = ctx.createRadialGradient(W * 0.82, H * 0.14, 20, W * 0.82, H * 0.14, W * 0.56);
    radGrad.addColorStop(0, pal.glow);
    radGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = radGrad;
    ctx.fillRect(0, 0, W, H);

    // Subtle architectural dot grid
    ctx.fillStyle = pal.grid;
    for (let gx = 48; gx < W; gx += 48) {
      for (let gy = 48; gy < H - 110; gy += 48) {
        ctx.fillRect(gx, gy, 2, 2);
      }
    }

    // Gentle moving ambient micro-particles (keeps moving hold alive)
    ctx.save();
    this.ambientDots.forEach((pt) => {
      const px = ((pt.x + t * pt.speed) % 1) * W;
      const py = pt.y * (H - 130) + Math.sin(t * 0.8 + pt.phase) * 7;
      ctx.beginPath();
      ctx.arc(px, py, pt.r, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(244, 243, 241, 0.08)";
      ctx.fill();
    });
    ctx.restore();

    if (!sc) return;

    const p = info.progress;
    const fadeIn = LectureMotionEngine.easeOutCubic(info.localTime / 0.42);
    const fadeOut = LectureMotionEngine.clamp((sc.durationSec - info.localTime) / 0.35, 0, 1);
    const sceneAlpha = Math.min(fadeIn, fadeOut);

    // 2. Top Editorial Header Bar
    ctx.save();
    // Thin global progress hairline at very top
    ctx.fillStyle = "rgba(255,255,255,0.08)";
    ctx.fillRect(0, 0, W, 4);
    ctx.fillStyle = pal.burgundy;
    ctx.fillRect(0, 0, W * LectureMotionEngine.clamp(t / Math.max(0.1, this.totalDuration)), 4);

    // Top kicker pill + scene counter
    const kicker = String(sc.kicker || "ТЕМА").toUpperCase().slice(0, 32);
    ctx.font = "700 13px 'JetBrains Mono', monospace";
    const kw = ctx.measureText(kicker).width + 28;
    this._roundRect(ctx, 56, 30, kw, 28, 14);
    ctx.fillStyle = pal.burgundySoft;
    ctx.fill();
    ctx.strokeStyle = pal.cardAccentBorder;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = "#F5D0D9";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(kicker, 70, 44);

    // Scene counter right
    ctx.font = "600 13px 'JetBrains Mono', monospace";
    ctx.fillStyle = pal.inkMuted;
    ctx.textAlign = "right";
    ctx.fillText(`0${info.index + 1} / 0${this.scenes.length}`, W - 56, 44);
    ctx.restore();

    // 3. Scene Body (6 Distinct Motion Graphics Templates)
    ctx.save();
    ctx.globalAlpha = sceneAlpha;
    const tpl = sc.template || "step_flow";
    if (tpl === "title_thesis") {
      this._renderTitleThesis(ctx, sc, p, pal);
    } else if (tpl === "comparison_split") {
      this._renderComparisonSplit(ctx, sc, p, pal);
    } else if (tpl === "metric_chart") {
      this._renderMetricChart(ctx, sc, p, pal);
    } else if (tpl === "architecture_layers") {
      this._renderArchitectureLayers(ctx, sc, p, pal);
    } else if (tpl === "summary_takeaways") {
      this._renderSummaryTakeaways(ctx, sc, p, pal);
    } else {
      this._renderStepFlow(ctx, sc, p, pal);
    }
    ctx.restore();

    // 4. Crisp Editorial Subtitle Dock (Deaf/HoH optimized, large contrast)
    const beat = this._getActiveBeat(sc, info.localTime);
    this._renderSubtitleDock(ctx, beat, pal);
    if (this.onActiveCaptionChange) {
      this.onActiveCaptionChange(beat);
    }
  }

  _renderSceneTitle(ctx, sc, p, pal, yTop = 94) {
    const enter = LectureMotionEngine.easeOutQuint(p / 0.22);
    ctx.save();
    ctx.globalAlpha *= enter;
    ctx.font = "800 34px 'Manrope', 'Inter', sans-serif";
    ctx.fillStyle = pal.ink;
    ctx.textBaseline = "top";
    this._drawWrapped(ctx, sc.title || "", 56, yTop + (1 - enter) * 14, this.W - 112, 42, 2, "left");
    // Animated burgundy underline bar
    ctx.fillStyle = pal.burgundy;
    ctx.fillRect(56, yTop + 50, 76 * enter, 4);
    ctx.restore();
  }

  // Template 1: Editorial Hero Title & Core Thesis
  _renderTitleThesis(ctx, sc, p, pal) {
    const v = sc.visual || {};
    const e1 = LectureMotionEngine.easeOutQuint(p / 0.25);
    const e2 = LectureMotionEngine.easeOutCubic((p - 0.14) / 0.28);
    const e3 = LectureMotionEngine.easeOutCubic((p - 0.28) / 0.30);

    // Expanding vertical accent bar on left
    ctx.fillStyle = pal.burgundy;
    ctx.fillRect(68, 128, 6, 170 * e1);

    ctx.save();
    ctx.globalAlpha *= e1;
    ctx.font = "800 46px 'Manrope', 'Inter', sans-serif";
    ctx.fillStyle = pal.ink;
    ctx.textBaseline = "top";
    this._drawWrapped(ctx, sc.title || this.courseTitle, 98, 124 + (1 - e1) * 18, this.W - 180, 56, 2, "left");
    ctx.restore();

    // Thesis card
    const thesis = v.thesis || (sc.beats && sc.beats[0]) || sc.narration || "";
    ctx.save();
    ctx.globalAlpha *= e2;
    const cardY = 266 + (1 - e2) * 16;
    this._roundRect(ctx, 98, cardY, this.W - 196, 134, 18);
    ctx.fillStyle = pal.cardBg;
    ctx.fill();
    ctx.strokeStyle = pal.cardAccentBorder;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.font = "500 22px 'Inter', sans-serif";
    ctx.fillStyle = pal.ink;
    ctx.textBaseline = "top";
    this._drawWrapped(ctx, thesis, 128, cardY + 30, this.W - 256, 32, 3, "left");
    ctx.restore();

    // 3 Anchor concept tags
    const tags = (Array.isArray(v.tags) && v.tags.length ? v.tags : ["Ключевая идея", "Структура", "Практика"]).slice(0, 4);
    ctx.save();
    ctx.globalAlpha *= e3;
    let tx = 98;
    const ty = 432 + (1 - e3) * 12;
    ctx.font = "700 15px 'Inter', sans-serif";
    tags.forEach((tag) => {
      const label = String(tag).slice(0, 30);
      const tw = ctx.measureText(label).width + 38;
      if (tx + tw > this.W - 70) return;
      this._roundRect(ctx, tx, ty, tw, 42, 21);
      ctx.fillStyle = pal.cardAccentBg;
      ctx.fill();
      ctx.strokeStyle = pal.cardAccentBorder;
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.fillStyle = pal.gold;
      ctx.beginPath();
      ctx.arc(tx + 17, ty + 21, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label, tx + 29, ty + 21);
      tx += tw + 14;
    });
    ctx.restore();
  }

  // Template 2: Connected Step Flow (Animated Trim Paths + Active Glow)
  _renderStepFlow(ctx, sc, p, pal) {
    this._renderSceneTitle(ctx, sc, p, pal, 80);
    const v = sc.visual || {};
    let steps = Array.isArray(v.steps) && v.steps.length ? v.steps : [];
    if (!steps.length) {
      const b = Array.isArray(sc.beats) && sc.beats.length ? sc.beats : [sc.narration || sc.title];
      steps = b.slice(0, 3).map((txt, idx) => ({ title: `Этап 0${idx + 1}`, detail: txt, badge: "" }));
    }
    steps = steps.slice(0, 4);
    const n = steps.length;
    const gap = 28;
    const totalW = this.W - 112;
    const cardW = (totalW - gap * (n - 1)) / n;
    const cardH = 316;
    const baseY = 192;
    const activeIdx = Math.min(n - 1, Math.floor(p * n));

    steps.forEach((st, i) => {
      const e = LectureMotionEngine.spring((p - i * 0.11) / 0.34);
      const x = 56 + i * (cardW + gap);
      const y = baseY + (1 - e) * 26;
      const isActive = i === activeIdx;

      // Connector arrow from previous step (Trim Path effect)
      if (i > 0) {
        const lineP = LectureMotionEngine.easeOutCubic((p - (i * 0.11 + 0.04)) / 0.18);
        const ax1 = x - gap + 2;
        const ax2 = ax1 + (gap - 6) * lineP;
        const ay = baseY + cardH * 0.45;
        ctx.save();
        ctx.strokeStyle = i <= activeIdx ? pal.burgundy : "rgba(244,243,241,0.22)";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(ax1, ay);
        ctx.lineTo(ax2, ay);
        ctx.stroke();
        if (lineP > 0.7) {
          ctx.fillStyle = i <= activeIdx ? pal.burgundy : "rgba(244,243,241,0.35)";
          ctx.beginPath();
          ctx.moveTo(ax2 + 5, ay);
          ctx.lineTo(ax2 - 4, ay - 5);
          ctx.lineTo(ax2 - 4, ay + 5);
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      }

      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(e);
      this._roundRect(ctx, x, y, cardW, cardH, 18);
      ctx.fillStyle = isActive ? pal.cardAccentBg : pal.cardBg;
      ctx.fill();
      ctx.strokeStyle = isActive ? pal.cardAccentBorder : pal.cardBorder;
      ctx.lineWidth = isActive ? 2.2 : 1.2;
      ctx.stroke();

      // Step number circle
      ctx.beginPath();
      ctx.arc(x + 36, y + 38, 19, 0, Math.PI * 2);
      ctx.fillStyle = isActive ? pal.burgundy : "rgba(244,243,241,0.1)";
      ctx.fill();
      ctx.font = "700 14px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`0${i + 1}`, x + 36, y + 38);

      // Metric badge top-right if present
      if (st.badge) {
        ctx.font = "700 12px 'JetBrains Mono', monospace";
        const btxt = String(st.badge).slice(0, 16);
        const bw = ctx.measureText(btxt).width + 18;
        this._roundRect(ctx, x + cardW - bw - 18, y + 24, bw, 26, 13);
        ctx.fillStyle = "rgba(223, 195, 148, 0.16)";
        ctx.fill();
        ctx.fillStyle = pal.gold;
        ctx.textAlign = "center";
        ctx.fillText(btxt, x + cardW - bw / 2 - 18, y + 37);
      }

      // Title
      ctx.font = "700 20px 'Manrope', 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textBaseline = "top";
      const tLines = this._drawWrapped(ctx, st.title || "", x + 22, y + 78, cardW - 44, 26, 2, "left");

      // Detail body
      ctx.font = "400 15.5px 'Inter', sans-serif";
      ctx.fillStyle = pal.inkMuted;
      this._drawWrapped(ctx, st.detail || "", x + 22, y + 88 + tLines * 26, cardW - 44, 23, 5, "left");

      // Bottom active progress bar inside card
      if (isActive) {
        const cardProg = LectureMotionEngine.clamp((p * n) - i);
        ctx.fillStyle = pal.burgundy;
        this._roundRect(ctx, x + 22, y + cardH - 18, (cardW - 44) * cardProg, 5, 3);
        ctx.fill();
      }
      ctx.restore();
    });
  }

  // Template 3: Split Comparison (Left Slate vs Right Burgundy)
  _renderComparisonSplit(ctx, sc, p, pal) {
    this._renderSceneTitle(ctx, sc, p, pal, 76);
    const cmp = (sc.visual && sc.visual.comparison) || {};
    const leftItems = (cmp.leftItems || ["Ограничение без системы", "Повышенный риск ошибок"]).slice(0, 4);
    const rightItems = (cmp.rightItems || ["Применение метода лекции", "Предсказуемый результат"]).slice(0, 4);

    const colW = (this.W - 140) / 2;
    const colH = 295;
    const y0 = 178;
    const eL = LectureMotionEngine.easeOutQuint(p / 0.28);
    const eR = LectureMotionEngine.easeOutQuint((p - 0.14) / 0.28);

    // Left column (Cool Slate)
    ctx.save();
    ctx.globalAlpha *= eL;
    this._roundRect(ctx, 56, y0 + (1 - eL) * 18, colW, colH, 18);
    ctx.fillStyle = pal.cardBg;
    ctx.fill();
    ctx.strokeStyle = pal.cardBorder;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.font = "800 20px 'Manrope', sans-serif";
    ctx.fillStyle = pal.inkMuted;
    ctx.textBaseline = "top";
    this._drawWrapped(ctx, cmp.leftTitle || "Подход А", 84, y0 + 24 + (1 - eL) * 18, colW - 56, 26, 2, "left");

    leftItems.forEach((item, idx) => {
      const ie = LectureMotionEngine.stagger(p, idx + 1, 0.09, 0.22);
      ctx.save();
      ctx.globalAlpha *= ie;
      const iy = y0 + 82 + idx * 50;
      ctx.fillStyle = "rgba(184, 178, 181, 0.35)";
      ctx.beginPath();
      ctx.arc(92, iy + 11, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = "500 16px 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      this._drawWrapped(ctx, item, 108, iy, colW - 86, 22, 2, "left");
      ctx.restore();
    });
    ctx.restore();

    // VS badge center
    const vsE = LectureMotionEngine.spring((p - 0.12) / 0.28);
    ctx.save();
    ctx.globalAlpha *= vsE;
    ctx.beginPath();
    ctx.arc(this.W / 2, y0 + colH / 2, 24 * vsE, 0, Math.PI * 2);
    ctx.fillStyle = pal.burgundy;
    ctx.fill();
    ctx.font = "800 14px 'JetBrains Mono', monospace";
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("VS", this.W / 2, y0 + colH / 2);
    ctx.restore();

    // Right column (Highlighted Burgundy)
    const rx = 56 + colW + 28;
    ctx.save();
    ctx.globalAlpha *= eR;
    this._roundRect(ctx, rx, y0 + (1 - eR) * 18, colW, colH, 18);
    ctx.fillStyle = pal.cardAccentBg;
    ctx.fill();
    ctx.strokeStyle = pal.cardAccentBorder;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.font = "800 20px 'Manrope', sans-serif";
    ctx.fillStyle = pal.gold;
    ctx.textBaseline = "top";
    this._drawWrapped(ctx, cmp.rightTitle || "Решение", rx + 28, y0 + 24 + (1 - eR) * 18, colW - 56, 26, 2, "left");

    rightItems.forEach((item, idx) => {
      const ie = LectureMotionEngine.stagger(p, idx + 2, 0.09, 0.22);
      ctx.save();
      ctx.globalAlpha *= ie;
      const iy = y0 + 82 + idx * 50;
      ctx.fillStyle = pal.emerald;
      ctx.beginPath();
      ctx.arc(rx + 36, iy + 11, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = "500 16px 'Inter', sans-serif";
      ctx.fillStyle = pal.ink;
      this._drawWrapped(ctx, item, rx + 52, iy, colW - 86, 22, 2, "left");
      ctx.restore();
    });
    ctx.restore();

    // Bottom Verdict bar
    if (cmp.verdict) {
      const ve = LectureMotionEngine.easeOutCubic((p - 0.5) / 0.25);
      ctx.save();
      ctx.globalAlpha *= ve;
      this._roundRect(ctx, 56, 492, this.W - 112, 54, 12);
      ctx.fillStyle = "rgba(244, 243, 241, 0.07)";
      ctx.fill();
      ctx.font = "600 16px 'Inter', sans-serif";
      ctx.fillStyle = pal.gold;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(cmp.verdict).slice(0, 96), this.W / 2, 519);
      ctx.restore();
    }
  }

  // Template 4: Animated Metric Chart & Formula Plate (3Blue1Brown / Vox)
  _renderMetricChart(ctx, sc, p, pal) {
    this._renderSceneTitle(ctx, sc, p, pal, 76);
    const v = sc.visual || {};
    const metrics = (Array.isArray(v.metrics) && v.metrics.length
      ? v.metrics
      : [
          { label: "Ключевой показатель", displayValue: "75%", percent: 75, note: sc.title },
          { label: "Эффективность метода", displayValue: "88%", percent: 88, note: "По материалу лекции" },
        ]
    ).slice(0, 4);

    const hasFormula = Boolean(v.formula);
    const startY = hasFormula ? 248 : 186;
    const rowH = hasFormula ? 74 : 84;

    if (hasFormula) {
      const fe = LectureMotionEngine.easeOutQuint(p / 0.25);
      ctx.save();
      ctx.globalAlpha *= fe;
      this._roundRect(ctx, 56, 166, this.W - 112, 60, 14);
      ctx.fillStyle = pal.cardAccentBg;
      ctx.fill();
      ctx.strokeStyle = pal.cardAccentBorder;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.font = "700 20px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.gold;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(v.formula).slice(0, 74), this.W / 2, 196);
      ctx.restore();
    }

    const barMaxW = this.W - 430;
    metrics.forEach((m, i) => {
      const e = LectureMotionEngine.easeOutQuint((p - i * 0.12) / 0.34);
      const y = startY + i * rowH;
      const pct = LectureMotionEngine.clamp((Number(m.percent) || 65) / 100, 0.15, 1);

      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(e * 1.4);
      // Label left
      ctx.font = "700 18px 'Manrope', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(String(m.label || "").slice(0, 28), 56, y + 4);
      if (m.note) {
        ctx.font = "400 13.5px 'Inter', sans-serif";
        ctx.fillStyle = pal.inkMuted;
        ctx.fillText(String(m.note).slice(0, 36), 56, y + 30);
      }

      // Animated Bar Track
      const bx = 340;
      this._roundRect(ctx, bx, y + 10, barMaxW, 28, 14);
      ctx.fillStyle = "rgba(244, 243, 241, 0.09)";
      ctx.fill();

      const fillW = Math.max(28, barMaxW * pct * e);
      const grad = ctx.createLinearGradient(bx, 0, bx + fillW, 0);
      grad.addColorStop(0, pal.burgundyDeep || pal.burgundy);
      grad.addColorStop(1, pal.burgundy);
      this._roundRect(ctx, bx, y + 10, fillW, 28, 14);
      ctx.fillStyle = grad;
      ctx.fill();

      // Metric value right
      ctx.font = "800 20px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.gold;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(String(m.displayValue || `${Math.round(pct * 100)}%`).slice(0, 14), this.W - 56, y + 24);
      ctx.restore();
    });
  }

  // Template 5: Architecture / Concept Layers
  _renderArchitectureLayers(ctx, sc, p, pal) {
    this._renderSceneTitle(ctx, sc, p, pal, 76);
    const v = sc.visual || {};
    const layers = (Array.isArray(v.layers) && v.layers.length
      ? v.layers
      : (sc.beats || [sc.title]).slice(0, 3).map((b, i) => ({ title: `Уровень ${i + 1}`, detail: b, accent: i === 0 }))
    ).slice(0, 4);

    const n = layers.length;
    const h = Math.min(82, Math.floor(330 / n) - 12);
    const baseY = 182;

    layers.forEach((lay, i) => {
      const e = LectureMotionEngine.spring((p - i * 0.11) / 0.34);
      const y = baseY + i * (h + 14) + (1 - e) * 22;
      const isAcc = Boolean(lay.accent) || i === 0;

      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(e);
      this._roundRect(ctx, 56, y, this.W - 112, h, 14);
      ctx.fillStyle = isAcc ? pal.cardAccentBg : pal.cardBg;
      ctx.fill();
      ctx.strokeStyle = isAcc ? pal.cardAccentBorder : pal.cardBorder;
      ctx.lineWidth = isAcc ? 2 : 1.2;
      ctx.stroke();

      // Left vertical stripe
      this._roundRect(ctx, 56, y, 8, h, 4);
      ctx.fillStyle = isAcc ? pal.burgundy : "rgba(244,243,241,0.22)";
      ctx.fill();

      // Layer number & title
      ctx.font = "700 13px 'JetBrains Mono', monospace";
      ctx.fillStyle = isAcc ? pal.gold : pal.inkMuted;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(`L${n - i}`, 84, y + h / 2);

      ctx.font = "800 19px 'Manrope', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.fillText(String(lay.title || "").slice(0, 32), 132, y + h / 2);

      ctx.font = "400 15.5px 'Inter', sans-serif";
      ctx.fillStyle = pal.inkMuted;
      ctx.textBaseline = "top";
      this._drawWrapped(ctx, lay.detail || "", 450, y + (h > 68 ? 18 : 14), this.W - 530, 22, 2, "left");
      ctx.restore();
    });
  }

  // Template 6: Final Summary Takeaways Grid
  _renderSummaryTakeaways(ctx, sc, p, pal) {
    this._renderSceneTitle(ctx, sc, p, pal, 76);
    const v = sc.visual || {};
    const items = (Array.isArray(v.takeaways) && v.takeaways.length
      ? v.takeaways
      : (sc.beats || []).map((b, i) => ({ title: `Вывод ${i + 1}`, detail: b }))
    ).slice(0, 4);

    const cols = 2;
    const gap = 20;
    const cw = (this.W - 112 - gap) / cols;
    const ch = 154;
    const y0 = 186;

    items.forEach((it, i) => {
      const e = LectureMotionEngine.spring((p - i * 0.12) / 0.34);
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = 56 + col * (cw + gap);
      const y = y0 + row * (ch + gap) + (1 - e) * 18;

      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(e);
      this._roundRect(ctx, x, y, cw, ch, 16);
      ctx.fillStyle = i === 0 ? pal.cardAccentBg : pal.cardBg;
      ctx.fill();
      ctx.strokeStyle = i === 0 ? pal.cardAccentBorder : pal.cardBorder;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Check badge
      ctx.beginPath();
      ctx.arc(x + 30, y + 34, 13, 0, Math.PI * 2);
      ctx.fillStyle = pal.burgundy;
      ctx.fill();
      ctx.font = "700 14px 'Inter', sans-serif";
      ctx.fillStyle = "#FFFFFF";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("✓", x + 30, y + 34);

      ctx.font = "700 18px 'Manrope', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      this._drawWrapped(ctx, it.title || "", x + 56, y + 22, cw - 76, 24, 1, "left");

      ctx.font = "400 15px 'Inter', sans-serif";
      ctx.fillStyle = pal.inkMuted;
      this._drawWrapped(ctx, it.detail || "", x + 24, y + 64, cw - 48, 22, 3, "left");
      ctx.restore();
    });
  }

  // Crisp Deaf/HoH Subtitle Dock
  _renderSubtitleDock(ctx, beat, pal) {
    const W = this.W;
    const H = this.H;
    const dockH = 98;
    const y = H - dockH - 18;

    ctx.save();
    this._roundRect(ctx, 40, y, W - 80, dockH, 16);
    ctx.fillStyle = pal.captionBg;
    ctx.fill();
    ctx.strokeStyle = "rgba(244, 243, 241, 0.14)";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Subtle beat progress hairline at top of subtitle dock
    ctx.fillStyle = pal.burgundy;
    this._roundRect(ctx, 56, y + 10, (W - 112) * beat.progress, 3, 2);
    ctx.fill();

    // High-contrast subtitle text centered
    ctx.font = "600 22px 'Inter', sans-serif";
    ctx.fillStyle = "#FFFFFF";
    ctx.textBaseline = "top";
    const lines = this._wrapText(ctx, beat.text || "", W - 140, 2);
    const startY = lines.length === 1 ? y + 40 : y + 26;
    ctx.textAlign = "center";
    lines.forEach((ln, idx) => ctx.fillText(ln, W / 2, startY + idx * 30));
    ctx.restore();
  }

  // ---- Real-Time WebM Export ----
  async exportVideo(onProgress) {
    if (!this.scenes.length || this.isExporting) return null;
    if (typeof MediaRecorder === "undefined" || !this.canvas.captureStream) {
      throw new Error("Ваш браузер не поддерживает запись видео из Canvas.");
    }
    this.pause();
    this.isExporting = true;
    this.cancelExportFlag = false;

    const ctx = this.ensureAudioContext();
    const videoStream = this.canvas.captureStream(30);
    let combinedStream = videoStream;
    let destNode = null;
    if (ctx && this.ttsEnabled) {
      destNode = ctx.createMediaStreamDestination();
      combinedStream = new MediaStream([
        ...videoStream.getVideoTracks(),
        ...destNode.stream.getAudioTracks(),
      ]);
    }

    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
      ? "video/webm;codecs=vp9,opus"
      : "video/webm";
    const recorder = new MediaRecorder(combinedStream, { mimeType, videoBitsPerSecond: 3500000 });
    const chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const donePromise = new Promise((resolve) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: "video/webm" }));
    });

    recorder.start(250);
    const scheduledSources = [];
    if (destNode && ctx) {
      const t0 = ctx.currentTime + 0.08;
      this.scenes.forEach((sc) => {
        if (!sc.audioBuffer) return;
        const src = ctx.createBufferSource();
        src.buffer = sc.audioBuffer;
        src.connect(destNode);
        src.start(t0 + (sc.startSec || 0));
        scheduledSources.push(src);
      });
    }

    const startWall = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        if (this.cancelExportFlag) {
          resolve();
          return;
        }
        const elapsed = (performance.now() - startWall) / 1000;
        if (elapsed >= this.totalDuration) {
          this.renderFrame(this.totalDuration);
          if (onProgress) onProgress(100);
          resolve();
          return;
        }
        this.renderFrame(elapsed);
        if (onProgress) onProgress(Math.min(99, Math.round((elapsed / this.totalDuration) * 100)));
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    scheduledSources.forEach((s) => { try { s.stop(); } catch (_) {} });
    recorder.stop();
    const blob = await donePromise;
    this.isExporting = false;
    if (this.cancelExportFlag) return null;
    return blob;
  }

  cancelExport() {
    this.cancelExportFlag = true;
  }
};
