// Lecture AI v3 — Light Editorial 2.5D Visual Explainer Engine
// Inspired by Kurzgesagt, Vox, 3Blue1Brown, Promptcookies, and Yum Yum Videos
// Designed specifically for Deaf & Hard-of-Hearing (DHH) cognitive ergonomics:
//   • 70% Warm Daylight Paper (#FAF8F4) + 25% Noble Burgundy (#8C233D / #FBECEF) + Teal / Amber / Indigo harmony
//   • 8 Procedural Visual Explainer Tools (NO PowerPoint text-slide boxes!)
//   • Synchronous Caption Keyword Highlighting <-> Visual Element Illumination (eliminates split-attention)
//   • Preloaded Single-Voice WebAudio -> 0 mid-video pauses, 0 voice switching

window.LectureMotionEngine = class LectureMotionEngine {
  constructor(canvas, svgLayer = null) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.svgLayer = svgLayer;
    this.W = canvas.width || 1280;
    this.H = canvas.height || 720;

    this.scenes = [];
    this.courseTitle = "";
    this.isPlaying = false;
    this.hasStartedOnce = false;
    this.playbackSpeed = 1.0;
    this.currentTime = 0;
    this.totalDuration = 0;
    this.lastFrameTs = null;
    this.animFrameId = null;

    // Preloaded WebAudio state + race-free play token
    this.audioCtx = null;
    this.ttsEnabled = true;
    this.outputLang = "ru";
    this.activeSource = null;
    this._audioSync = null;
    this._speechUtterance = null;
    this.lastSpokenSceneIdx = -1;
    this._playToken = 0;
    this._mountedSvgSceneIdx = -1;
    this.isExporting = false;
    this.cancelExportFlag = false;

    // Accessibility settings (synced with topbar A / A+ / A++, Contrast, Calm)
    this.highContrast = false;
    this.reducedMotion = false;
    this.subtitleScale = "m"; // 'm' (22px), 'l' (26px), 'xl' (30px)

    // Callbacks
    this.onTimeUpdate = null;
    this.onPlayStateChange = null;
    this.onActiveCaptionChange = null;
    this.onMissingSceneAudio = null;
  }

  // ---- Easing & Math Primitives ----

  static clamp(v, lo = 0, hi = 1) {
    return Math.max(lo, Math.min(hi, v));
  }

  static lerp(a, b, t) {
    return a + (b - a) * t;
  }

  static easeOutCubic(t) {
    const u = LectureMotionEngine.clamp(t);
    return 1 - Math.pow(1 - u, 3);
  }

  static easeOutQuint(t) {
    const u = LectureMotionEngine.clamp(t);
    return 1 - Math.pow(1 - u, 5);
  }

  static easeInOutCubic(t) {
    const u = LectureMotionEngine.clamp(t);
    return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
  }

  static spring(t, stiffness = 175, damping = 22) {
    const u = LectureMotionEngine.clamp(t);
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    const w0 = Math.sqrt(stiffness);
    const zeta = damping / (2 * w0);
    const wd = w0 * Math.sqrt(Math.max(0.02, 1 - zeta * zeta));
    return 1 - Math.exp(-zeta * w0 * u * 1.35) * (Math.cos(wd * u * 1.35) + (zeta / Math.sqrt(Math.max(0.02, 1 - zeta * zeta))) * Math.sin(wd * u * 1.35));
  }

  static bezierPoint(p0, p1, p2, p3, t) {
    const u = 1 - t;
    const tt = t * t;
    const uu = u * u;
    const uuu = uu * u;
    const ttt = tt * t;
    return {
      x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
      y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
    };
  }

  // ---- Audio & Playback Lifecycle ----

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
    this.hasStartedOnce = false;
    this.pause();
    this.courseTitle = courseTitle || "";
    this._mountedSvgSceneIdx = -1;
    if (this.svgLayer) {
      this.svgLayer.replaceChildren();
      this.svgLayer.classList.add("hidden");
    }
    this.scenes = (Array.isArray(scenes) ? scenes : []).map((sc, idx) => ({
      ...sc,
      index: idx,
      template: this._normalizeTemplateName(sc.template),
      durationSec: Math.max(6, Number(sc.durationSec) || 12),
      audioBuffer: sc.audioBuffer || null,
      beatTimings: sc.beatTimings || null,
      svgMarkup: typeof sc.svgMarkup === "string" && sc.svgMarkup.includes("<svg") ? sc.svgMarkup : null,
      _exportBitmaps: null,
    }));
    this.currentTime = 0;
    this.lastSpokenSceneIdx = -1;
    this.recalcTotalDuration();
    this.renderFrame(0);
  }

  _normalizeTemplateName(tpl) {
    const map = {
      title_thesis: "hook_spotlight",
      step_flow: "mechanism_flow",
      comparison_split: "versus_balance",
      metric_chart: "dynamic_scale",
      architecture_layers: "anatomy_cutaway",
      summary_takeaways: "synthesis_orbit",
    };
    const key = String(tpl || "mechanism_flow").trim();
    return map[key] || key;
  }

  _normalizeBeatTimings(rawTimings, decodedDur, beats) {
    const dur = Math.max(1.5, Number(decodedDur) || 4.0);
    const list = Array.isArray(beats) && beats.length ? beats : [];
    if (Array.isArray(rawTimings) && rawTimings.length && (!list.length || rawTimings.length === list.length)) {
      const lastEnd = Number(rawTimings[rawTimings.length - 1]?.end) || dur;
      const scale = lastEnd > 0.2 ? (dur / lastEnd) : 1;
      const scaled = rawTimings.map((bt) => ({
        start: Math.max(0, (Number(bt.start) || 0) * scale),
        end: Math.max(0.2, (Number(bt.end) || 0) * scale),
      }));
      // Enforce strictly contiguous spans so subtitles & animations NEVER freeze during inter-sentence pauses!
      const out = [];
      for (let i = 0; i < scaled.length; i++) {
        const s = i === 0 ? 0 : out[i - 1].end;
        const e = i < scaled.length - 1
          ? Math.max(s + 0.3, (scaled[i].end + scaled[i + 1].start) * 0.5)
          : Math.max(s + 0.35, dur);
        out.push({ start: +s.toFixed(3), end: +e.toFixed(3), dur: +Math.max(0.3, e - s).toFixed(3) });
      }
      return out;
    }
    if (!list.length) return null;
    const weights = list.map((b) => Math.max(8, String(b || "").trim().length));
    const totW = weights.reduce((a, b) => a + b, 0) || 1;
    let cur = 0;
    return weights.map((w, i) => {
      const d = i === weights.length - 1 ? Math.max(0.4, dur - cur) : Math.max(0.45, dur * (w / totW));
      const span = { start: +cur.toFixed(3), end: +(cur + d).toFixed(3), dur: +d.toFixed(3) };
      cur += d;
      return span;
    });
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
          sc.audioProvider = item.provider || "edge_neural";
          sc.beatTimings = this._normalizeBeatTimings(item.beats, decoded.duration, sc.beats);
          // Exact audio-locked duration + calm 0.75s reading breath at end of scene
          sc.durationSec = Math.max(4.5, +(decoded.duration + 0.75).toFixed(2));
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

  async loadSingleSceneAudio(sceneIdx, arrayBuffer, meta = {}) {
    const ctx = this.ensureAudioContext();
    const sc = this.scenes[sceneIdx];
    if (!ctx || !sc || !arrayBuffer) return false;
    try {
      const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const prevInfo = this.getSceneAtTime(this.currentTime);
      sc.audioBuffer = decoded;
      sc.audioProvider = meta.provider || "edge_neural";
      sc.beatTimings = this._normalizeBeatTimings(meta.beats, decoded.duration, sc.beats);
      sc.durationSec = Math.max(4.5, +(decoded.duration + 0.75).toFixed(2));
      this.recalcTotalDuration();
      // Preserve current scene & local offset so background audio loading never jumps the playhead
      if (this.scenes[prevInfo.index]) {
        const curSc = this.scenes[prevInfo.index];
        this.currentTime = Math.min(
          this.totalDuration,
          (curSc.startSec || 0) + Math.min(prevInfo.localTime, Math.max(0, curSc.durationSec - 0.05))
        );
      }
      // If this exact scene is playing right now without studio audio, seamlessly start studio audio!
      if (this.isPlaying && this.ttsEnabled && prevInfo.index === sceneIdx && !this.activeSource) {
        const curInfo = this.getSceneAtTime(this.currentTime);
        this.playSceneAudio(sceneIdx, curInfo.localTime);
      }
      this.renderFrame(this.currentTime);
      return true;
    } catch (err) {
      console.warn("Single scene audio decode failed", sceneIdx, err);
      return false;
    }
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
      kicker: sc.kicker || `0${i + 1}`,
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
    this._audioSync = null;
    if (this._speechUtterance || (typeof window !== "undefined" && window.speechSynthesis?.speaking)) {
      try { window.speechSynthesis?.cancel(); } catch (_) {}
      this._speechUtterance = null;
    }
  }

  playSceneAudio(sceneIdx, offsetSec = 0) {
    this.stopActiveAudio();
    this.lastSpokenSceneIdx = sceneIdx;
    if (!this.ttsEnabled || !this.isPlaying) return;
    const sc = this.scenes[sceneIdx];
    if (!sc) return;
    if (!sc.audioBuffer) {
      // Never auto-blast robotic OS voice; show clean synced subtitles while background neural TTS arrives!
      if (this.onMissingSceneAudio) this.onMissingSceneAudio(sceneIdx);
      return;
    }
    const ctx = this.ensureAudioContext();
    if (!ctx) return;
    const safeOffset = Math.max(0, offsetSec);
    if (safeOffset >= sc.audioBuffer.duration - 0.06) return;

    const src = ctx.createBufferSource();
    src.buffer = sc.audioBuffer;
    src.playbackRate.value = this.playbackSpeed;
    src.connect(ctx.destination);
    src.onended = () => {
      if (this.activeSource === src) {
        this.activeSource = null;
        this._audioSync = null;
      }
    };
    const startCtxTime = ctx.currentTime;
    src.start(0, safeOffset);
    this.activeSource = src;
    this._audioSync = {
      sceneIdx,
      startCtxTime,
      startLocalOffset: safeOffset,
      speed: this.playbackSpeed,
      audioDur: sc.audioBuffer.duration,
    };
  }

  play() {
    if (!this.scenes.length) return;
    const ctx = this.ensureAudioContext();
    // Invoke resume() synchronously inside click gesture to satisfy Chrome/Safari autoplay policies!
    const resumeP = ctx && ctx.state === "suspended" ? ctx.resume().catch(() => {}) : Promise.resolve();
    if (this.currentTime >= this.totalDuration - 0.08) {
      this.currentTime = 0;
    }
    this.hasStartedOnce = true;
    this.isPlaying = true;
    const token = ++this._playToken;
    const info = this.getSceneAtTime(this.currentTime);
    this.lastSpokenSceneIdx = info.index;
    if (this.onPlayStateChange) this.onPlayStateChange(true, this.hasStartedOnce);

    resumeP.then(() => {
      if (!this.isPlaying || token !== this._playToken) return;
      this.lastFrameTs = performance.now();
      this.playSceneAudio(info.index, info.localTime);
      this.renderFrame(this.currentTime);
      this._loop();
    });
  }

  pause() {
    this._playToken++;
    this.isPlaying = false;
    this.stopActiveAudio();
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    if (this.svgLayer) {
      const svgEl = this.svgLayer.querySelector("svg");
      if (svgEl) svgEl.classList.remove("is-playing");
    }
    if (this.onPlayStateChange) this.onPlayStateChange(false, this.hasStartedOnce);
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

  setSubtitleScale(scale) {
    this.subtitleScale = ["m", "l", "xl"].includes(scale) ? scale : "m";
    this.renderFrame(this.currentTime);
  }

  setReducedMotion(flag) {
    this.reducedMotion = Boolean(flag);
    this.renderFrame(this.currentTime);
  }

  _loop() {
    if (!this.isPlaying) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - (this.lastFrameTs || now)) / 1000) * this.playbackSpeed;
    this.lastFrameTs = now;

    // Lock visual playhead to WebAudio hardware DAC clock when audio is active -> 0ms drift even across lag/tab switches!
    const sync = this._audioSync;
    const scSync = sync ? this.scenes[sync.sceneIdx] : null;
    if (this.activeSource && sync && scSync && this.audioCtx && this.audioCtx.state === "running") {
      const audioLocal = sync.startLocalOffset + Math.max(0, this.audioCtx.currentTime - sync.startCtxTime) * sync.speed;
      if (audioLocal <= sync.audioDur + 0.04) {
        this.currentTime = (scSync.startSec || 0) + Math.min(audioLocal, scSync.durationSec);
      } else {
        this.currentTime += dt;
      }
    } else {
      this.currentTime += dt;
    }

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

  // ---- Color Palette (Light Editorial Paper + 25% Noble Burgundy + Harmonious Accents) ----

  _palette() {
    if (this.highContrast) {
      return {
        isDark: true,
        bgTop: "#09090B",
        bgBot: "#121216",
        glowA: "rgba(251, 113, 133, 0.16)",
        glowB: "rgba(45, 212, 191, 0.12)",
        dotGrid: "rgba(255, 255, 255, 0.08)",
        surface: "#18181C",
        surfaceSoft: "#222228",
        surfaceStroke: "rgba(255, 255, 255, 0.24)",
        shadow: "rgba(0, 0, 0, 0.45)",
        ink: "#FFFFFF",
        inkSecondary: "#E4E4E7",
        inkMuted: "#A1A1AA",
        burgundy: "#FB7185",
        burgundyLight: "#FDA4AF",
        burgundySoft: "rgba(251, 113, 133, 0.18)",
        burgundyBorder: "rgba(251, 113, 133, 0.65)",
        teal: "#2DD4BF",
        tealLight: "#5EEAD4",
        tealSoft: "rgba(45, 212, 191, 0.16)",
        amber: "#FBBF24",
        amberMarker: "rgba(251, 191, 36, 0.34)",
        amberSoft: "rgba(251, 191, 36, 0.18)",
        indigo: "#818CF8",
        indigoSoft: "rgba(129, 140, 248, 0.18)",
        coralRisk: "#F87171",
        coralSoft: "rgba(248, 113, 113, 0.18)",
        captionBg: "rgba(9, 9, 11, 0.96)",
        captionBorder: "rgba(255, 255, 255, 0.34)",
        captionInk: "#FFFFFF",
        captionHighlight: "#FDE047",
        captionPillBg: "#FDE047",
        captionPillInk: "#09090B",
        captionPillLine: "#FDE047",
        captionTrack: "rgba(255, 255, 255, 0.18)",
        captionDotMuted: "rgba(255, 255, 255, 0.30)",
      };
    }
    return {
      isDark: false,
      bgTop: "#FCFDFE",
      bgBot: "#F1F4F9",
      glowA: "rgba(110, 29, 46, 0.055)",
      glowB: "rgba(15, 118, 110, 0.055)",
      dotGrid: "rgba(15, 35, 75, 0.055)",
      surface: "#FFFFFF",
      surfaceSoft: "#EEF0F4",
      surfaceStroke: "rgba(15, 35, 75, 0.10)",
      shadow: "rgba(15, 35, 75, 0.085)",
      ink: "#16181D",
      inkSecondary: "#3B4252",
      inkMuted: "#646C7C",
      // 25% Brand DNA: Noble Burgundy on Cool Pearl
      burgundy: "#6E1D2E",
      burgundyLight: "#9D2B43",
      burgundySoft: "#FBECEF",
      burgundyBorder: "rgba(110, 29, 46, 0.28)",
      // Complementary fresh daylight companions (Kurzgesagt / Vox)
      teal: "#0F766E",
      tealLight: "#14B8A6",
      tealSoft: "#E6F6F4",
      amber: "#D97706",
      amberMarker: "rgba(253, 224, 71, 0.56)",
      amberSoft: "#FEF3C7",
      indigo: "#3730A3",
      indigoSoft: "#ECEEFE",
      coralRisk: "#DC2626",
      coralSoft: "#FEE2E2",
      // NEW Light Frosted-Editorial Pearl DHH Subtitle Dock (17.7:1 WCAG AAA contrast!)
      captionBg: "rgba(255, 255, 255, 0.96)",
      captionBorder: "rgba(15, 35, 75, 0.13)",
      captionInk: "#16181D",
      captionHighlight: "#6E1D2E",
      captionPillBg: "#FEF3C7",
      captionPillInk: "#581123",
      captionPillLine: "#D97706",
      captionTrack: "rgba(15, 35, 75, 0.07)",
      captionDotMuted: "rgba(15, 35, 75, 0.20)",
    };
  }

  // ---- Drawing Primitives: Paper Depth, Highlighter, Leader Lines, 16 Vector Icons ----

  _roundRect(ctx, x, y, w, h, r = 16) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  _withPaperShadow(ctx, pal, elevation = 1, fn) {
    ctx.save();
    ctx.shadowColor = pal.shadow;
    ctx.shadowBlur = 14 * elevation;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 5 * elevation;
    fn();
    ctx.restore();
  }

  _drawHighlighter(ctx, x, y, w, h, progress, color) {
    const p = LectureMotionEngine.easeOutCubic(progress);
    if (p <= 0.01) return;
    ctx.save();
    ctx.fillStyle = color;
    this._roundRect(ctx, x - 6, y - 2, (w + 12) * p, h + 4, 7);
    ctx.fill();
    ctx.restore();
  }

  _drawLeaderLine(ctx, x1, y1, mx, my, x2, y2, color, progress = 1) {
    const p = LectureMotionEngine.easeOutCubic(progress);
    if (p <= 0.01) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    // Anchor dot
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x1, y1, 4.5, 0, Math.PI * 2);
    ctx.fill();

    // Segmented trim path
    const p1 = LectureMotionEngine.clamp(p * 2);
    const p2 = LectureMotionEngine.clamp((p - 0.5) * 2);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(LectureMotionEngine.lerp(x1, mx, p1), LectureMotionEngine.lerp(y1, my, p1));
    if (p2 > 0) {
      ctx.lineTo(LectureMotionEngine.lerp(mx, x2, p2), LectureMotionEngine.lerp(my, y2, p2));
    }
    ctx.stroke();
    ctx.restore();
  }

  _drawIcon(ctx, type, cx, cy, size, color) {
    const s = size * 0.5;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = Math.max(1.8, size * 0.085);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    switch (type) {
      case "token": {
        // Sliced puzzle/token blocks
        const r = s * 0.42;
        this._roundRect(ctx, -s * 0.9, -s * 0.55, s * 0.8, s * 1.1, r * 0.4);
        ctx.stroke();
        this._roundRect(ctx, s * 0.12, -s * 0.55, s * 0.8, s * 1.1, r * 0.4);
        ctx.fill();
        break;
      }
      case "brain": {
        ctx.beginPath();
        ctx.arc(-s * 0.28, -s * 0.1, s * 0.52, Math.PI * 0.5, Math.PI * 1.85);
        ctx.arc(s * 0.28, -s * 0.1, s * 0.52, -Math.PI * 0.85, Math.PI * 0.5);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.55);
        ctx.lineTo(0, s * 0.55);
        ctx.moveTo(-s * 0.35, 0.08 * s);
        ctx.lineTo(-s * 0.1, -s * 0.08);
        ctx.moveTo(s * 0.35, 0.08 * s);
        ctx.lineTo(s * 0.1, -s * 0.08);
        ctx.stroke();
        break;
      }
      case "network": {
        const pts = [[0, -s * 0.72], [-s * 0.72, s * 0.55], [s * 0.72, s * 0.55]];
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        ctx.lineTo(pts[1][0], pts[1][1]);
        ctx.lineTo(pts[2][0], pts[2][1]);
        ctx.closePath();
        ctx.stroke();
        pts.forEach(([px, py]) => {
          ctx.beginPath();
          ctx.arc(px, py, s * 0.22, 0, Math.PI * 2);
          ctx.fill();
        });
        break;
      }
      case "wave": {
        ctx.beginPath();
        for (let i = -8; i <= 8; i++) {
          const wx = (i / 8) * s * 0.9;
          const wy = Math.sin((i / 8) * Math.PI * 2) * s * 0.52;
          if (i === -8) ctx.moveTo(wx, wy);
          else ctx.lineTo(wx, wy);
        }
        ctx.stroke();
        break;
      }
      case "shield": {
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.85);
        ctx.lineTo(s * 0.72, -s * 0.52);
        ctx.lineTo(s * 0.64, s * 0.18);
        ctx.quadraticCurveTo(0, s * 0.92, 0, s * 0.92);
        ctx.quadraticCurveTo(0, s * 0.92, -s * 0.64, s * 0.18);
        ctx.lineTo(-s * 0.72, -s * 0.52);
        ctx.closePath();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-s * 0.28, s * 0.05);
        ctx.lineTo(-s * 0.04, s * 0.3);
        ctx.lineTo(s * 0.34, -s * 0.18);
        ctx.stroke();
        break;
      }
      case "gear": {
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.38, 0, Math.PI * 2);
        ctx.stroke();
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * Math.PI * 2;
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * s * 0.52, Math.sin(a) * s * 0.52);
          ctx.lineTo(Math.cos(a) * s * 0.82, Math.sin(a) * s * 0.82);
          ctx.stroke();
        }
        break;
      }
      case "chart": {
        ctx.beginPath();
        ctx.moveTo(-s * 0.8, s * 0.7);
        ctx.lineTo(s * 0.8, s * 0.7);
        ctx.stroke();
        ctx.fillRect(-s * 0.62, s * 0.1, s * 0.3, s * 0.55);
        ctx.fillRect(-s * 0.15, -s * 0.25, s * 0.3, s * 0.9);
        ctx.fillRect(s * 0.32, -s * 0.65, s * 0.3, s * 1.3);
        break;
      }
      case "layers": {
        [-0.42, 0, 0.42].forEach((off) => {
          ctx.beginPath();
          ctx.moveTo(0, (off - 0.25) * s);
          ctx.lineTo(s * 0.82, off * s);
          ctx.lineTo(0, (off + 0.25) * s);
          ctx.lineTo(-s * 0.82, off * s);
          ctx.closePath();
          ctx.stroke();
        });
        break;
      }
      case "scale": {
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.75);
        ctx.lineTo(0, s * 0.75);
        ctx.moveTo(-s * 0.5, s * 0.75);
        ctx.lineTo(s * 0.5, s * 0.75);
        ctx.moveTo(-s * 0.75, -s * 0.35);
        ctx.lineTo(s * 0.75, -s * 0.35);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(-s * 0.68, s * 0.05, s * 0.22, 0, Math.PI);
        ctx.arc(s * 0.68, s * 0.05, s * 0.22, 0, Math.PI);
        ctx.stroke();
        break;
      }
      case "cycle": {
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.65, -Math.PI * 0.7, Math.PI * 0.6);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(s * 0.35, -s * 0.55);
        ctx.lineTo(s * 0.65, -s * 0.2);
        ctx.lineTo(s * 0.22, -s * 0.15);
        ctx.stroke();
        break;
      }
      case "target": {
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.78, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.42, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.14, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case "doc": {
        this._roundRect(ctx, -s * 0.6, -s * 0.78, s * 1.2, s * 1.56, s * 0.18);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-s * 0.32, -s * 0.25);
        ctx.lineTo(s * 0.32, -s * 0.25);
        ctx.moveTo(-s * 0.32, s * 0.12);
        ctx.lineTo(s * 0.32, s * 0.12);
        ctx.moveTo(-s * 0.32, s * 0.45);
        ctx.lineTo(s * 0.1, s * 0.45);
        ctx.stroke();
        break;
      }
      case "code": {
        ctx.beginPath();
        ctx.moveTo(-s * 0.35, -s * 0.45);
        ctx.lineTo(-s * 0.78, 0);
        ctx.lineTo(-s * 0.35, s * 0.45);
        ctx.moveTo(s * 0.35, -s * 0.45);
        ctx.lineTo(s * 0.78, 0);
        ctx.lineTo(s * 0.35, s * 0.45);
        ctx.moveTo(s * 0.12, -s * 0.55);
        ctx.lineTo(-s * 0.12, s * 0.55);
        ctx.stroke();
        break;
      }
      case "atom": {
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.18, 0, Math.PI * 2);
        ctx.fill();
        [0, Math.PI / 3, -Math.PI / 3].forEach((rot) => {
          ctx.save();
          ctx.rotate(rot);
          ctx.beginPath();
          ctx.ellipse(0, 0, s * 0.85, s * 0.34, 0, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        });
        break;
      }
      case "building": {
        this._roundRect(ctx, -s * 0.55, -s * 0.75, s * 1.1, s * 1.5, s * 0.12);
        ctx.stroke();
        [-0.25, 0.15].forEach((rx) => {
          [-0.42, -0.05, 0.32].forEach((ry) => {
            ctx.fillRect(rx * s, ry * s, s * 0.18, s * 0.18);
          });
        });
        break;
      }
      default: {
        // spark
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.85);
        ctx.quadraticCurveTo(s * 0.14, -s * 0.14, s * 0.85, 0);
        ctx.quadraticCurveTo(s * 0.14, s * 0.14, 0, s * 0.85);
        ctx.quadraticCurveTo(-s * 0.14, s * 0.14, -s * 0.85, 0);
        ctx.quadraticCurveTo(-s * 0.14, -s * 0.14, 0, -s * 0.85);
        ctx.fill();
        break;
      }
    }
    ctx.restore();
  }

  _clipLabel(ctx, text, maxW) {
    let s = String(text || "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    if (ctx.measureText(s).width <= maxW) return s;
    // Strip parenthetical or bilingual "/ ..." suffix first if too long
    if (s.includes(" / ")) {
      const firstPart = s.split(" / ")[0].trim();
      if (firstPart.length >= 3 && ctx.measureText(firstPart).width <= maxW) return firstPart;
      if (firstPart.length >= 3) s = firstPart;
    }
    const words = s.split(" ");
    let out = "";
    for (const w of words) {
      const cand = out ? `${out} ${w}` : w;
      if (ctx.measureText(cand + "…").width <= maxW) out = cand;
      else break;
    }
    if (!out) {
      out = s;
      while (out.length > 3 && ctx.measureText(out + "…").width > maxW) out = out.slice(0, -1);
    }
    return out.replace(/[.,;:\-–—«"']+$/, "").trim() + "…";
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
    const kws = Array.isArray(sc.highlightKeywords) ? sc.highlightKeywords : [];
    if (sc.beatTimings && sc.beatTimings.length === beats.length) {
      for (let i = 0; i < sc.beatTimings.length; i++) {
        if (localTime <= sc.beatTimings[i].end || i === sc.beatTimings.length - 1) {
          const bt = sc.beatTimings[i];
          const elapsed = Math.max(0, localTime - bt.start);
          const bp = LectureMotionEngine.clamp(elapsed / Math.max(0.3, bt.dur));
          return { index: i, total: beats.length, text: beats[i], keyword: kws[i] || "", progress: bp, elapsed };
        }
      }
    }
    const dur = Math.max(0.5, sc.durationSec);
    // Weight fallback beat spans by character count so long beats stay visible longer than short ones!
    const weights = beats.map((b) => Math.max(8, String(b || "").trim().length));
    const totW = weights.reduce((a, b) => a + b, 0) || 1;
    let cur = 0;
    for (let i = 0; i < beats.length; i++) {
      const slotDur = i === beats.length - 1 ? Math.max(0.3, dur - cur) : dur * (weights[i] / totW);
      if (localTime <= cur + slotDur || i === beats.length - 1) {
        const elapsed = Math.max(0, localTime - cur);
        const bp = LectureMotionEngine.clamp(elapsed / Math.max(0.3, slotDur));
        return { index: i, total: beats.length, text: beats[i], keyword: kws[i] || "", progress: bp, elapsed };
      }
      cur += slotDur;
    }
    return { index: 0, total: beats.length, text: beats[0], keyword: kws[0] || "", progress: 0, elapsed: 0 };
  }

  // ---- Main Frame Renderer ----

  renderFrame(t) {
    const ctx = this.ctx;
    const W = this.W;
    const H = this.H;
    const pal = this._palette();
    const info = this.getSceneAtTime(t);
    const sc = info.scene;

    // 1. Cool Pearl Vertical Backdrop (bit-for-bit seamless match with .player-stage on wide shells!)
    const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
    bgGrad.addColorStop(0, pal.bgTop);
    bgGrad.addColorStop(1, pal.bgBot);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // Subtle complementary editorial studio glow (kept safely inside W so zero vertical edge seam!)
    const gA = ctx.createRadialGradient(W * 0.76, H * 0.18, 16, W * 0.76, H * 0.18, W * 0.30);
    gA.addColorStop(0, pal.glowA);
    gA.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = gA;
    ctx.fillRect(0, 0, W, H);

    const gB = ctx.createRadialGradient(W * 0.24, H * 0.68, 16, W * 0.24, H * 0.68, W * 0.28);
    gB.addColorStop(0, pal.glowB);
    gB.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = gB;
    ctx.fillRect(0, 0, W, H);

    // Subtle paper dot-grid (safe zone only, never clutters subtitle dock)
    ctx.fillStyle = pal.dotGrid;
    for (let gx = 48; gx < W - 24; gx += 40) {
      for (let gy = 68; gy < H - 140; gy += 40) {
        ctx.fillRect(gx, gy, 1.8, 1.8);
      }
    }

    if (!sc) return;

    const p = info.progress;
    const beat = this._getActiveBeat(sc, info.localTime);
    const isLastScene = info.index === this.scenes.length - 1;
    const isPoster = !this.isPlaying && info.localTime < 0.06;
    const fadeIn = isPoster ? 1 : (0.22 + 0.78 * LectureMotionEngine.easeOutCubic(info.localTime / 0.34));
    const fadeOut = isLastScene ? 1 : LectureMotionEngine.clamp((sc.durationSec - info.localTime) / 0.28, 0, 1);
    const sceneAlpha = Math.min(fadeIn, fadeOut);

    // 2. Top Structural Bar (Zone 1: inset rounded hairline so wide cinema shell has zero mid-edge cut!)
    ctx.save();
    const barX = 48;
    const barW = W - 96;
    this._roundRect(ctx, barX, 7, barW, 3.5, 2);
    ctx.fillStyle = pal.isDark ? "rgba(255,255,255,0.12)" : "rgba(15,35,75,0.08)";
    ctx.fill();
    const progW = barW * LectureMotionEngine.clamp(t / Math.max(0.1, this.totalDuration));
    if (progW > 2) {
      const progGrad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      progGrad.addColorStop(0, pal.burgundy);
      progGrad.addColorStop(1, pal.teal);
      this._roundRect(ctx, barX, 7, progW, 3.5, 2);
      ctx.fillStyle = progGrad;
      ctx.fill();
    }

    // Left chapter kicker pill
    const kicker = String(sc.kicker || "ТЕМА").toUpperCase().slice(0, 26);
    ctx.font = "700 12px 'JetBrains Mono', monospace";
    const kw = ctx.measureText(kicker).width + 32;
    this._roundRect(ctx, 48, 18, kw, 26, 13);
    ctx.fillStyle = pal.burgundySoft;
    ctx.fill();
    ctx.strokeStyle = pal.burgundyBorder;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = pal.burgundy;
    ctx.beginPath();
    ctx.arc(62, 31, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(kicker, 72, 31);

    // Right scene indicator dots + counter
    const totalSc = this.scenes.length;
    const counterStr = `0${info.index + 1} / 0${totalSc}`;
    ctx.font = "700 12.5px 'JetBrains Mono', monospace";
    ctx.fillStyle = pal.inkMuted;
    ctx.textAlign = "right";
    ctx.fillText(counterStr, W - 48, 31);
    const dotsRight = W - 114;
    for (let di = 0; di < totalSc; di++) {
      const dx = dotsRight - (totalSc - 1 - di) * 16;
      const isCur = di === info.index;
      this._roundRect(ctx, dx - (isCur ? 9 : 3.5), 27.5, isCur ? 18 : 7, 7, 3.5);
      ctx.fillStyle = isCur ? pal.burgundy : (di < info.index ? pal.teal : pal.surfaceStroke);
      ctx.fill();
    }
    ctx.restore();

    // 3. Main Visual Explainer Stage (v5 Motion Scene Graph Compiler -> Legacy v4 SVG -> v3 Fallback)
    const hasSceneGraph = Boolean(sc.sceneGraph && window.LectureSceneCompiler);
    const hasSkillSvg = !hasSceneGraph && Boolean(sc.svgMarkup);

    if (hasSkillSvg && !this.isExporting && this.svgLayer) {
      this._syncSvgStage(sc, info.index, beat.index, sceneAlpha);
    } else {
      if (this.svgLayer && !this.svgLayer.classList.contains("hidden")) {
        this.svgLayer.classList.add("hidden");
      }
      ctx.save();
      ctx.globalAlpha = sceneAlpha;
      if (hasSceneGraph) {
        if (!this.reducedMotion) {
          const camZoom = 1 + LectureMotionEngine.easeInOutCubic(p) * 0.016;
          ctx.translate(W / 2, 320);
          ctx.scale(camZoom, camZoom);
          ctx.translate(-W / 2, -320);
        }
        window.LectureSceneCompiler.renderSceneGraph(ctx, sc, {
          activeBeat: beat.index,
          beatElapsed: beat.elapsed,
          t,
          localTime: info.localTime,
          progress: p,
          isPoster,
          isPlaying: this.isPlaying,
          highContrast: this.highContrast,
          reduced: this.reducedMotion,
        });
      } else if (hasSkillSvg && this.isExporting && sc._exportBitmaps && sc._exportBitmaps.length) {
        const bmp = sc._exportBitmaps[Math.min(sc._exportBitmaps.length - 1, beat.index)];
        if (bmp) {
          if (!this.reducedMotion) {
            const camZoom = 1 + LectureMotionEngine.easeInOutCubic(p) * 0.018;
            ctx.translate(W / 2, 320);
            ctx.scale(camZoom, camZoom);
            ctx.translate(-W / 2, -320);
          }
          ctx.drawImage(bmp, 0, 56, 1280, 528);
        }
      } else {
        if (!this.reducedMotion) {
          const camZoom = 1 + LectureMotionEngine.easeInOutCubic(p) * 0.024;
          ctx.translate(W / 2, 315);
          ctx.scale(camZoom, camZoom);
          ctx.translate(-W / 2, -315);
        }
        const tpl = sc.template || "mechanism_flow";
        if (tpl === "hook_spotlight") {
          this._renderHookSpotlight(ctx, sc, p, beat, pal, t);
        } else if (tpl === "anatomy_cutaway") {
          this._renderAnatomyCutaway(ctx, sc, p, beat, pal, t);
        } else if (tpl === "spatial_constellation") {
          this._renderSpatialConstellation(ctx, sc, p, beat, pal, t);
        } else if (tpl === "versus_balance") {
          this._renderVersusBalance(ctx, sc, p, beat, pal, t);
        } else if (tpl === "dynamic_scale") {
          this._renderDynamicScale(ctx, sc, p, beat, pal, t);
        } else if (tpl === "cause_wave") {
          this._renderCauseWave(ctx, sc, p, beat, pal, t);
        } else if (tpl === "synthesis_orbit") {
          this._renderSynthesisOrbit(ctx, sc, p, beat, pal, t);
        } else {
          this._renderMechanismFlow(ctx, sc, p, beat, pal, t);
        }
      }
      ctx.restore();
    }

    // 4. Dedicated DHH Subtitle Dock (Dynamic height for A / A+ / A++, zero overlap!)
    this._renderSubtitleDock(ctx, beat, pal);
    if (this.onActiveCaptionChange) {
      this.onActiveCaptionChange(beat);
    }
  }

  // ---- Safe Client Defense-in-Depth Skill-SVG Mounting ----
  _parseSanitizedSvgElement(svgMarkup) {
    if (!svgMarkup || typeof DOMParser === "undefined") return null;
    try {
      const doc = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
      if (doc.querySelector("parsererror")) return null;
      const svg = doc.documentElement;
      if (!svg || svg.tagName.toLowerCase() !== "svg") return null;
      const banned = svg.querySelectorAll("script, style, foreignObject, iframe, object, embed, use, image, feImage, a, animate, animateTransform, set");
      banned.forEach((n) => n.remove());
      svg.querySelectorAll("*").forEach((el) => {
        Array.from(el.attributes).forEach((at) => {
          const n = at.name.toLowerCase();
          if (n.startsWith("on") || n === "href" || n === "xlink:href" || n === "style") {
            el.removeAttribute(at.name);
          }
        });
      });
      svg.setAttribute("class", "skill-svg-root");
      return document.importNode(svg, true);
    } catch (_) {
      return null;
    }
  }

  _syncSvgStage(sc, sceneIdx, beatIdx, sceneAlpha) {
    if (!this.svgLayer) return;
    if (this._mountedSvgSceneIdx !== sceneIdx) {
      const el = this._parseSanitizedSvgElement(sc.svgMarkup);
      if (!el) {
        sc.svgMarkup = null;
        this.svgLayer.classList.add("hidden");
        return;
      }
      this.svgLayer.replaceChildren(el);
      this._mountedSvgSceneIdx = sceneIdx;
      // Defensive auto-framing for legacy saved v4 SVGs that drew too small inside 1280x528
      try {
        const bb = el.getBBox();
        if (bb && bb.width > 120 && bb.height > 80 && (bb.width < 920 || bb.height < 360)) {
          const padX = 44;
          const padY = 20;
          el.setAttribute(
            "viewBox",
            `${Math.max(0, bb.x - padX).toFixed(1)} ${Math.max(0, bb.y - padY).toFixed(1)} ${(bb.width + padX * 2).toFixed(1)} ${(bb.height + padY * 2).toFixed(1)}`
          );
        }
      } catch (_) {}
    }
    this.svgLayer.classList.remove("hidden");
    this.svgLayer.style.opacity = String(sceneAlpha.toFixed(3));
    const root = this.svgLayer.querySelector("svg");
    if (root) {
      root.setAttribute("data-active-beat", String(beatIdx));
      root.classList.toggle("is-playing", this.isPlaying && !this.reducedMotion);
      root.classList.toggle("is-reduced", this.reducedMotion);
    }
  }

  _renderStageHeading(ctx, sc, p, pal, align = "left") {
    const enter = LectureMotionEngine.easeOutQuint(p / 0.22);
    const dy = this.reducedMotion ? 0 : (1 - enter) * 10;
    ctx.save();
    ctx.globalAlpha *= enter;
    ctx.font = "800 31px 'Manrope', 'Inter', sans-serif";
    ctx.fillStyle = pal.ink;
    ctx.textBaseline = "top";
    const x = align === "center" ? this.W / 2 : 48;
    const maxW = align === "center" ? this.W - 140 : this.W - 110;
    this._drawWrapped(ctx, sc.title || "", x, 64 + dy, maxW, 38, 1, align);
    // Crisp short accent bar
    ctx.fillStyle = pal.burgundy;
    const barW = 54 * enter;
    ctx.fillRect(align === "center" ? this.W / 2 - barW / 2 : 48, 108, barW, 3.5);
    ctx.restore();
  }

  // =========================================================================
  // TOOL 1: hook_spotlight (Vox Highlighter Sweep + Kurzgesagt 2.5D Orbit)
  // =========================================================================
  _renderHookSpotlight(ctx, sc, p, beat, pal, t) {
    const v = sc.visual || {};
    const e1 = LectureMotionEngine.easeOutQuint(p / 0.25);

    // Normalize orbit nodes (supports v3 orbitNodes OR v2 tags)
    let nodes = Array.isArray(v.orbitNodes) && v.orbitNodes.length ? v.orbitNodes : [];
    if (!nodes.length && Array.isArray(v.tags) && v.tags.length) {
      const ic = ["token", "network", "target"];
      nodes = v.tags.slice(0, 3).map((tg, i) => ({ label: String(tg), sub: "", icon: ic[i % 3] }));
    }
    if (!nodes.length) {
      nodes = [
        { label: "Принцип", sub: "Как устроен механизм", icon: "gear" },
        { label: "Структура", sub: "Ключевые элементы", icon: "layers" },
        { label: "Применение", sub: "Главное для практики", icon: "target" },
      ];
    }
    nodes = nodes.slice(0, 3);

    // LEFT COLUMN: Bold Editorial Headline + Animated Vox Amber Highlighter Sweep
    const leftX = 54;
    const leftMaxW = 610;
    ctx.save();
    ctx.globalAlpha *= e1;
    ctx.font = "800 44px 'Manrope', 'Inter', sans-serif";
    const titleLines = this._wrapText(ctx, sc.title || this.courseTitle, leftMaxW, 3);
    const hlPhrase = String(v.highlightPhrase || beat.keyword || "").trim().toLowerCase();

    titleLines.forEach((ln, li) => {
      const ly = 112 + li * 56 + (this.reducedMotion ? 0 : (1 - e1) * 14);
      // Vox Highlighter Sweep on focal phrase or last key line
      const lowLn = ln.toLowerCase();
      if (hlPhrase && lowLn.includes(hlPhrase)) {
        const idx = lowLn.indexOf(hlPhrase);
        const beforeW = ctx.measureText(ln.slice(0, idx)).width;
        const phraseW = ctx.measureText(ln.slice(idx, idx + hlPhrase.length)).width;
        this._drawHighlighter(ctx, leftX + beforeW, ly + 8, phraseW, 38, (p - 0.14) / 0.28, pal.amberMarker);
      } else if (li === titleLines.length - 1 && !hlPhrase) {
        const lw = Math.min(280, ctx.measureText(ln).width);
        this._drawHighlighter(ctx, leftX, ly + 8, lw, 38, (p - 0.14) / 0.28, pal.amberMarker);
      }
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(ln, leftX, ly);
    });
    ctx.restore();

    // 3 Compact Anchors beneath headline (beat-illuminated!)
    const startY = 128 + titleLines.length * 56 + 18;
    const accents = [pal.burgundy, pal.teal, pal.indigo];
    const softs = [pal.burgundySoft, pal.tealSoft, pal.indigoSoft];

    nodes.forEach((nd, i) => {
      const e = LectureMotionEngine.spring((p - (0.14 + i * 0.1)) / 0.32);
      const active = beat.index === i;
      const y = startY + i * 74 + (this.reducedMotion ? 0 : (1 - e) * 14);
      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(e);
      this._withPaperShadow(ctx, pal, active ? 1.35 : 0.7, () => {
        this._roundRect(ctx, leftX, y, 560, 60, 14);
        ctx.fillStyle = active ? pal.surface : pal.surfaceSoft;
        ctx.fill();
      });
      this._roundRect(ctx, leftX, y, 560, 60, 14);
      ctx.strokeStyle = active ? accents[i % 3] : pal.surfaceStroke;
      ctx.lineWidth = active ? 2 : 1.2;
      ctx.stroke();

      // Colored vector icon circle
      ctx.beginPath();
      ctx.arc(leftX + 32, y + 30, 18, 0, Math.PI * 2);
      ctx.fillStyle = softs[i % 3];
      ctx.fill();
      this._drawIcon(ctx, nd.icon || "spark", leftX + 32, y + 30, 20, accents[i % 3]);

      ctx.font = "800 18px 'Manrope', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(this._clipLabel(ctx, nd.label || "", 472), leftX + 64, nd.sub ? y + 22 : y + 30);

      if (nd.sub) {
        ctx.font = "500 14px 'Inter', sans-serif";
        ctx.fillStyle = pal.inkMuted;
        ctx.fillText(this._clipLabel(ctx, nd.sub, 472), leftX + 64, y + 42);
      }
      ctx.restore();
    });

    // RIGHT STAGE: Kurzgesagt 2.5D Concentric Orbit System
    const ox = 975;
    const oy = 326;
    const rOuter = 178;
    const rInner = 114;
    const rot = this.reducedMotion ? 0 : t * 0.22;

    ctx.save();
    // Outer soft pastel halo
    const halo = ctx.createRadialGradient(ox, oy, 30, ox, oy, rOuter + 38);
    halo.addColorStop(0, pal.burgundySoft);
    halo.addColorStop(0.65, pal.tealSoft);
    halo.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(ox, oy, rOuter + 38, 0, Math.PI * 2);
    ctx.fill();

    // Dashed orbital rings
    ctx.strokeStyle = pal.burgundyBorder;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 7]);
    ctx.beginPath();
    ctx.arc(ox, oy, rOuter, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = pal.isDark ? "rgba(45,212,191,0.35)" : "rgba(15,118,110,0.28)";
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    ctx.arc(ox, oy, rInner, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // 2.5D Shaded Central Emblem Sphere
    const coreScale = LectureMotionEngine.spring(p / 0.35);
    this._withPaperShadow(ctx, pal, 1.5, () => {
      const sphereG = ctx.createRadialGradient(ox - 18, oy - 22, 8, ox, oy, 74 * coreScale);
      sphereG.addColorStop(0, pal.burgundyLight);
      sphereG.addColorStop(1, pal.burgundy);
      ctx.fillStyle = sphereG;
      ctx.beginPath();
      ctx.arc(ox, oy, 72 * coreScale, 0, Math.PI * 2);
      ctx.fill();
    });
    this._drawIcon(ctx, v.coreIcon || "brain", ox, oy - 16, 30 * coreScale, "#FFFFFF");
    ctx.font = "800 13px 'Manrope', sans-serif";
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    this._drawWrapped(ctx, v.coreLabel || "ОСНОВА", ox, oy + 12, 108, 16, 2, "center");

    // 3 Orbiting Satellites connected to center
    nodes.forEach((nd, i) => {
      const ang = -Math.PI / 2 + (i * Math.PI * 2) / 3 + rot;
      const sx = ox + Math.cos(ang) * rOuter;
      const sy = oy + Math.sin(ang) * rOuter;
      const active = beat.index === i;

      // Connecting spoke
      ctx.strokeStyle = active ? accents[i % 3] : pal.surfaceStroke;
      ctx.lineWidth = active ? 2.4 : 1.3;
      ctx.beginPath();
      ctx.moveTo(ox + Math.cos(ang) * 74, oy + Math.sin(ang) * 74);
      ctx.lineTo(sx, sy);
      ctx.stroke();

      // Traveling signal dot along spoke when active
      if (active && !this.reducedMotion) {
        const sp = (t * 0.9) % 1;
        const px = LectureMotionEngine.lerp(ox + Math.cos(ang) * 74, sx, sp);
        const py = LectureMotionEngine.lerp(oy + Math.sin(ang) * 74, sy, sp);
        ctx.fillStyle = pal.amber;
        ctx.beginPath();
        ctx.arc(px, py, 5, 0, Math.PI * 2);
        ctx.fill();
      }

      // Satellite disc
      const sr = active ? 42 : 34;
      this._withPaperShadow(ctx, pal, active ? 1.4 : 0.9, () => {
        ctx.fillStyle = pal.surface;
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.strokeStyle = active ? accents[i % 3] : pal.surfaceStroke;
      ctx.lineWidth = active ? 3 : 1.5;
      ctx.beginPath();
      ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      ctx.stroke();
      this._drawIcon(ctx, nd.icon || "spark", sx, sy, active ? 26 : 22, accents[i % 3]);
    });
    ctx.restore();
  }

  // =========================================================================
  // TOOL 2: mechanism_flow (Living Pipeline + Object Persistence Packet)
  // =========================================================================
  _renderMechanismFlow(ctx, sc, p, beat, pal, t) {
    this._renderStageHeading(ctx, sc, p, pal, "left");
    const v = sc.visual || {};
    let stages = Array.isArray(v.stages) && v.stages.length ? v.stages : [];
    if (!stages.length && Array.isArray(v.steps) && v.steps.length) {
      stages = v.steps.map((s, i) => ({
        label: s.title || `Этап ${i + 1}`,
        action: s.detail || "",
        icon: ["token", "gear", "network"][i % 3],
        metric: s.badge || "",
      }));
    }
    if (!stages.length) {
      stages = (sc.beats || [sc.title]).slice(0, 3).map((b, i) => ({
        label: `Этап ${i + 1}`,
        action: String(b).slice(0, 36),
        icon: ["token", "gear", "spark"][i % 3],
      }));
    }
    stages = stages.slice(0, 3);

    const trackY = 330;
    const inX = 112;
    const outX = 1168;
    const stationXs = [375, 640, 905];
    const accents = [pal.burgundy, pal.teal, pal.indigo];
    const softs = [pal.burgundySoft, pal.tealSoft, pal.indigoSoft];

    // 1. Continuous Conduit Track (Input -> S1 -> S2 -> S3 -> Output)
    const pipePts = [inX + 46, stationXs[0], stationXs[1], stationXs[2], outX - 46];
    ctx.save();
    // Base translucent rail
    ctx.strokeStyle = pal.isDark ? "rgba(255,255,255,0.16)" : "rgba(28,25,23,0.12)";
    ctx.lineWidth = 10;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(pipePts[0], trackY);
    ctx.lineTo(pipePts[pipePts.length - 1], trackY);
    ctx.stroke();

    // Animated filled progress conduit
    const travelX = LectureMotionEngine.lerp(pipePts[0], pipePts[pipePts.length - 1], LectureMotionEngine.easeInOutCubic(p));
    const fillGrad = ctx.createLinearGradient(pipePts[0], trackY, pipePts[pipePts.length - 1], trackY);
    fillGrad.addColorStop(0, pal.burgundy);
    fillGrad.addColorStop(0.55, pal.amber);
    fillGrad.addColorStop(1, pal.teal);
    ctx.strokeStyle = fillGrad;
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(pipePts[0], trackY);
    ctx.lineTo(travelX, trackY);
    ctx.stroke();

    // Directional animated chevrons along the conduit
    if (!this.reducedMotion) {
      ctx.strokeStyle = pal.isDark ? "rgba(255,255,255,0.32)" : "rgba(255,255,255,0.8)";
      ctx.lineWidth = 2;
      const offset = (t * 48) % 36;
      for (let cx = pipePts[0] + 18 + offset; cx < travelX - 10; cx += 36) {
        ctx.beginPath();
        ctx.moveTo(cx - 5, trackY - 4);
        ctx.lineTo(cx, trackY);
        ctx.lineTo(cx - 5, trackY + 4);
        ctx.stroke();
      }
    }
    ctx.restore();

    // 2. Left Input Portal & Right Output Portal
    const drawPortal = (cx, label, icon, color, soft, filled) => {
      ctx.save();
      this._withPaperShadow(ctx, pal, 0.9, () => {
        this._roundRect(ctx, cx - 50, trackY - 44, 100, 88, 18);
        ctx.fillStyle = filled ? soft : pal.surface;
        ctx.fill();
      });
      this._roundRect(ctx, cx - 50, trackY - 44, 100, 88, 18);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();
      this._drawIcon(ctx, icon, cx, trackY - 6, 28, color);
      ctx.font = "700 13.5px 'Manrope', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      this._drawWrapped(ctx, label, cx, trackY + 56, 134, 18, 2, "center");
      ctx.restore();
    };

    drawPortal(inX, v.inputLabel || "Вход", "doc", pal.inkSecondary, pal.surfaceSoft, true);
    drawPortal(outX, v.outputLabel || "Результат", "target", pal.teal, pal.tealSoft, p > 0.78);

    // 3. Three Interactive Transformation Stations (Circular 2.5D Hubs + Clean Callouts Above/Below!)
    stages.forEach((st, i) => {
      const sx = stationXs[i];
      const enter = LectureMotionEngine.spring((p - i * 0.08) / 0.28);
      const isActive = beat.index === i;
      const isDone = beat.index > i;
      const col = accents[i % 3];
      const soft = softs[i % 3];

      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(enter);

      // Breathing halo around active transformation station
      if (isActive) {
        const pulse = this.reducedMotion ? 1 : 1 + Math.sin(t * 3.5) * 0.08;
        ctx.fillStyle = soft;
        ctx.beginPath();
        ctx.arc(sx, trackY, 72 * pulse, 0, Math.PI * 2);
        ctx.fill();
      }

      // Main 2.5D circular hub
      const hubR = isActive ? 54 : 46;
      this._withPaperShadow(ctx, pal, isActive ? 1.5 : 0.9, () => {
        ctx.fillStyle = isActive ? col : pal.surface;
        ctx.beginPath();
        ctx.arc(sx, trackY, hubR, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.strokeStyle = isActive || isDone ? col : pal.surfaceStroke;
      ctx.lineWidth = isActive ? 3 : 2;
      ctx.beginPath();
      ctx.arc(sx, trackY, hubR, 0, Math.PI * 2);
      ctx.stroke();

      this._drawIcon(ctx, st.icon || ["token", "gear", "network"][i % 3], sx, trackY, isActive ? 34 : 28, isActive ? "#FFFFFF" : col);

      // Step number micro-badge at top-right of hub
      ctx.fillStyle = isDone ? pal.teal : pal.amber;
      ctx.beginPath();
      ctx.arc(sx + hubR * 0.72, trackY - hubR * 0.72, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = "800 12px 'JetBrains Mono', monospace";
      ctx.fillStyle = "#FFFFFF";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(isDone ? "✓" : `0${i + 1}`, sx + hubR * 0.72, trackY - hubR * 0.72);

      // Metric badge above hub if present
      if (st.metric) {
        ctx.font = "700 13px 'JetBrains Mono', monospace";
        const mTxt = String(st.metric).slice(0, 14);
        const mw = ctx.measureText(mTxt).width + 20;
        this._roundRect(ctx, sx - mw / 2, trackY - 120, mw, 26, 13);
        ctx.fillStyle = pal.amberSoft;
        ctx.fill();
        ctx.strokeStyle = pal.amber;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.fillStyle = pal.amber;
        ctx.fillText(mTxt, sx, trackY - 107);
      }

      // Clean floating label & short explanation BELOW hub (no heavy box!)
      ctx.font = "800 18.5px 'Manrope', sans-serif";
      ctx.fillStyle = isActive ? col : pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const lblLines = this._drawWrapped(ctx, st.label || `Этап ${i + 1}`, sx, trackY + 66, 236, 23, 2, "center");

      if (st.action) {
        ctx.font = "500 14px 'Inter', sans-serif";
        ctx.fillStyle = pal.inkSecondary;
        this._drawWrapped(ctx, st.action, sx, trackY + 72 + lblLines * 23, 242, 19.5, 3, "center");
      }

      // Micro visual transformation above active station (e.g., splitting into 3 colored micro-chips!)
      if (isActive) {
        const splitP = LectureMotionEngine.easeOutCubic(beat.progress);
        const chipColors = [pal.burgundy, pal.amber, pal.teal];
        [-1, 0, 1].forEach((dir, ci) => {
          const cx = sx + dir * 26 * splitP;
          const cy = trackY - 72 - Math.abs(dir) * 4;
          this._roundRect(ctx, cx - 9, cy - 6, 18, 12, 4);
          ctx.fillStyle = chipColors[ci];
          ctx.fill();
        });
      }
      ctx.restore();
    });

    // 4. Object Persistence: Glowing Focal Packet traveling smoothly between Input & Output (zero portal overlap!)
    ctx.save();
    ctx.font = "800 12.5px 'JetBrains Mono', monospace";
    const packetTxt = this._clipLabel(ctx, v.packetLabel || "Сигнал", 116);
    const pw = Math.max(66, ctx.measureText(packetTxt).width + 24);
    const pktMinX = inX + 56 + pw / 2 + 12;
    const pktMaxX = outX - 56 - pw / 2 - 12;
    const pktX = LectureMotionEngine.lerp(pktMinX, pktMaxX, LectureMotionEngine.easeInOutCubic(p));
    const pktY = trackY - 114 - (this.reducedMotion ? 0 : Math.sin(t * 3.6) * 3);
    // Thin vertical drop tether from packet down toward active rail
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = pal.amber;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(pktX, pktY + 15);
    ctx.lineTo(pktX, trackY - 56);
    ctx.stroke();
    ctx.setLineDash([]);
    this._withPaperShadow(ctx, pal, 1.3, () => {
      this._roundRect(ctx, pktX - pw / 2, pktY - 15, pw, 30, 15);
      ctx.fillStyle = pal.amber;
      ctx.fill();
    });
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(packetTxt, pktX, pktY);
    ctx.restore();
  }

  // =========================================================================
  // TOOL 3: anatomy_cutaway (2.5D Cross-Section + Kurzgesagt HUD Leader Lines)
  // =========================================================================
  _renderAnatomyCutaway(ctx, sc, p, beat, pal, t) {
    this._renderStageHeading(ctx, sc, p, pal, "center");
    const v = sc.visual || {};
    let parts = Array.isArray(v.parts) && v.parts.length ? v.parts : [];
    if (!parts.length && Array.isArray(v.layers) && v.layers.length) {
      const z = ["core", "middle", "outer", "risk"];
      parts = v.layers.map((ly, i) => ({
        label: ly.title || `Слой ${i + 1}`,
        role: ly.detail || "",
        zone: z[i % z.length],
        icon: "layers",
      }));
    }
    if (!parts.length) {
      parts = (sc.beats || [sc.title]).slice(0, 3).map((b, i) => ({
        label: `Уровень ${i + 1}`,
        role: String(b).slice(0, 40),
        zone: ["core", "middle", "outer"][i % 3],
        icon: "layers",
      }));
    }
    parts = parts.slice(0, 4);

    const cx = this.W / 2;
    const cy = 342;
    const zoneStyle = {
      core: { col: pal.burgundy, soft: pal.burgundySoft },
      middle: { col: pal.teal, soft: pal.tealSoft },
      outer: { col: pal.indigo, soft: pal.indigoSoft },
      risk: { col: pal.coralRisk, soft: pal.coralSoft },
    };

    // Draw 2.5D Concentric Cutaway Rings (outer -> inner)
    const radii = [166, 122, 78];
    const ringZones = ["outer", "middle", "core"];
    ctx.save();
    radii.forEach((rad, ri) => {
      const zKey = ringZones[ri];
      const st = zoneStyle[zKey];
      const enter = LectureMotionEngine.spring((p - ri * 0.08) / 0.32);
      const r = rad * enter;
      const isLit = parts[beat.index % parts.length]?.zone === zKey || beat.index === (2 - ri);

      this._withPaperShadow(ctx, pal, isLit ? 1.4 : 0.8, () => {
        ctx.fillStyle = isLit ? st.soft : pal.surface;
        ctx.beginPath();
        // Cutaway wedge slice (opening 38 degrees at top-right to reveal internal anatomy!)
        ctx.arc(cx, cy, r, -Math.PI * 0.06, Math.PI * 1.72);
        ctx.lineTo(cx, cy);
        ctx.closePath();
        ctx.fill();
      });

      ctx.strokeStyle = isLit ? st.col : pal.surfaceStroke;
      ctx.lineWidth = isLit ? 3 : 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI * 0.06, Math.PI * 1.72);
      ctx.stroke();

      // Dashed cutaway edge (inspired by @UnstoppableWhatIf cross-section!)
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = st.col;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(-Math.PI * 0.28) * r, cy + Math.sin(-Math.PI * 0.28) * r);
      ctx.stroke();
      ctx.setLineDash([]);
    });

    // Core inner emblem
    const corePulse = this.reducedMotion ? 1 : 1 + Math.sin(t * 2.8) * 0.04;
    ctx.fillStyle = pal.burgundy;
    ctx.beginPath();
    ctx.arc(cx, cy, 44 * corePulse, 0, Math.PI * 2);
    ctx.fill();
    this._drawIcon(ctx, v.coreIcon || "layers", cx, cy, 26, "#FFFFFF");
    ctx.restore();

    // Kurzgesagt Angled HUD Leader Lines + Callouts on Left & Right
    const anchorCoords = [
      { ax: cx - 34, ay: cy - 30, mx: cx - 210, my: 215, tx: 60, side: "left" },
      { ax: cx + 96, ay: cy - 42, mx: cx + 215, my: 215, tx: 1220, side: "right" },
      { ax: cx - 122, ay: cy + 56, mx: cx - 215, my: 432, tx: 60, side: "left" },
      { ax: cx + 130, ay: cy + 62, mx: cx + 215, my: 432, tx: 1220, side: "right" },
    ];

    parts.forEach((pt, i) => {
      const a = anchorCoords[i];
      const st = zoneStyle[pt.zone] || zoneStyle.middle;
      const isLit = beat.index % parts.length === i;
      const enter = LectureMotionEngine.easeOutCubic((p - i * 0.1) / 0.28);

      ctx.save();
      ctx.globalAlpha *= enter;
      const shelfEnd = a.side === "left" ? a.tx + 286 : a.tx - 286;
      this._drawLeaderLine(ctx, a.ax, a.ay, a.mx, a.my, shelfEnd, a.my, isLit ? st.col : pal.inkMuted, enter);

      // Callout card anchored neatly on the side
      const bx = a.side === "left" ? a.tx : a.tx - 286;
      const by = a.my - 40;
      this._withPaperShadow(ctx, pal, isLit ? 1.3 : 0.65, () => {
        this._roundRect(ctx, bx, by, 286, 86, 14);
        ctx.fillStyle = isLit ? pal.surface : pal.surfaceSoft;
        ctx.fill();
      });
      this._roundRect(ctx, bx, by, 286, 86, 14);
      ctx.strokeStyle = isLit ? st.col : pal.surfaceStroke;
      ctx.lineWidth = isLit ? 2.2 : 1.2;
      ctx.stroke();

      // Icon disc
      ctx.fillStyle = st.soft;
      ctx.beginPath();
      ctx.arc(bx + 28, by + 43, 18, 0, Math.PI * 2);
      ctx.fill();
      this._drawIcon(ctx, pt.icon || "layers", bx + 28, by + 43, 19, st.col);

      ctx.font = "800 16.5px 'Manrope', sans-serif";
      ctx.fillStyle = isLit ? st.col : pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      this._drawWrapped(ctx, pt.label || "", bx + 56, by + 16, 216, 21, 1, "left");

      ctx.font = "500 13.5px 'Inter', sans-serif";
      ctx.fillStyle = pal.inkSecondary;
      this._drawWrapped(ctx, pt.role || "", bx + 56, by + 41, 216, 18, 2, "left");
      ctx.restore();
    });
  }

  // =========================================================================
  // TOOL 4: spatial_constellation (3Blue1Brown Vector Space + Attention Arcs)
  // =========================================================================
  _renderSpatialConstellation(ctx, sc, p, beat, pal, t) {
    this._renderStageHeading(ctx, sc, p, pal, "left");
    const v = sc.visual || {};
    const px0 = 84;
    const py0 = 136;
    const pw = this.W - 168;
    const ph = 408;

    const nodes = (Array.isArray(v.nodes) && v.nodes.length
      ? v.nodes
      : [
          { label: "Контекст", group: 0, x: 24, y: 34, size: 3 },
          { label: "Смысл", group: 0, x: 48, y: 26, size: 2 },
          { label: "Внимание", group: 1, x: 74, y: 36, size: 3 },
          { label: "Вектор", group: 2, x: 35, y: 72, size: 2 },
          { label: "Ответ", group: 1, x: 68, y: 72, size: 2 },
        ]
    ).slice(0, 6);

    const links = Array.isArray(v.links) && v.links.length
      ? v.links
      : nodes.slice(1).map((_, idx) => ({ from: idx, to: idx + 1, weight: 0.78 }));

    const gColors = [pal.burgundy, pal.teal, pal.indigo];
    const gSofts = [pal.burgundySoft, pal.tealSoft, pal.indigoSoft];

    // 1. Coordinate Stage Plate with Axes
    ctx.save();
    this._withPaperShadow(ctx, pal, 0.7, () => {
      this._roundRect(ctx, px0, py0, pw, ph, 18);
      ctx.fillStyle = pal.surface;
      ctx.fill();
    });
    this._roundRect(ctx, px0, py0, pw, ph, 18);
    ctx.strokeStyle = pal.surfaceStroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Soft coordinate grid inside plane
    ctx.strokeStyle = pal.isDark ? "rgba(255,255,255,0.06)" : "rgba(28,25,23,0.05)";
    ctx.lineWidth = 1;
    for (let gx = px0 + 80; gx < px0 + pw; gx += 80) {
      ctx.beginPath();
      ctx.moveTo(gx, py0 + 18);
      ctx.lineTo(gx, py0 + ph - 18);
      ctx.stroke();
    }
    for (let gy = py0 + 68; gy < py0 + ph; gy += 68) {
      ctx.beginPath();
      ctx.moveTo(px0 + 18, gy);
      ctx.lineTo(px0 + pw - 18, gy);
      ctx.stroke();
    }

    // Axes Labels
    ctx.font = "700 12px 'JetBrains Mono', monospace";
    ctx.fillStyle = pal.inkMuted;
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    ctx.fillText(`${String(v.axisX || "КОНТЕКСТ").toUpperCase()} →`, px0 + pw - 20, py0 + ph - 12);
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(`↑ ${String(v.axisY || "СХОДСТВО").toUpperCase()}`, px0 + 20, py0 + 14);

    // Map node percentage coordinates to pixels with gentle organic drift
    const pts = nodes.map((nd, i) => {
      const nx = LectureMotionEngine.clamp((Number(nd.x) || 25 + i * 14) / 100, 0.12, 0.88);
      const ny = LectureMotionEngine.clamp((Number(nd.y) || 35 + (i % 2) * 32) / 100, 0.18, 0.82);
      const driftX = this.reducedMotion ? 0 : Math.sin(t * 0.9 + i * 1.7) * 5;
      const driftY = this.reducedMotion ? 0 : Math.cos(t * 0.8 + i * 2.1) * 4;
      return {
        ...nd,
        px: px0 + nx * pw + driftX,
        py: py0 + ny * ph + driftY,
        col: gColors[(Number(nd.group) || 0) % 3],
        soft: gSofts[(Number(nd.group) || 0) % 3],
      };
    });

    // Soft cluster clouds behind groups
    [0, 1, 2].forEach((grp) => {
      const gPts = pts.filter((pt) => (Number(pt.group) || 0) % 3 === grp);
      if (!gPts.length) return;
      const avgX = gPts.reduce((a, b) => a + b.px, 0) / gPts.length;
      const avgY = gPts.reduce((a, b) => a + b.py, 0) / gPts.length;
      ctx.fillStyle = gSofts[grp];
      ctx.globalAlpha = pal.isDark ? 0.35 : 0.65;
      ctx.beginPath();
      ctx.ellipse(avgX, avgY, 130, 82, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    });

    // 2. Weighted Curved Attention Arcs + Flowing Signal Particles
    links.forEach((lk, li) => {
      const a = pts[Number(lk.from) % pts.length];
      const b = pts[Number(lk.to) % pts.length];
      if (!a || !b || a === b) return;
      const weight = LectureMotionEngine.clamp(Number(lk.weight) || 0.7, 0.25, 1);
      const enter = LectureMotionEngine.easeOutCubic((p - 0.1 - li * 0.06) / 0.28);
      if (enter <= 0.01) return;

      const midX = (a.px + b.px) / 2;
      const midY = (a.py + b.py) / 2 - 36 * (li % 2 === 0 ? 1 : -1);
      const isLit = beat.index === (li % 3);

      ctx.save();
      ctx.strokeStyle = isLit ? pal.burgundy : pal.teal;
      ctx.globalAlpha = (isLit ? 0.88 : 0.38) * enter;
      ctx.lineWidth = 1.6 + weight * 3.4;
      ctx.beginPath();
      ctx.moveTo(a.px, a.py);
      ctx.quadraticCurveTo(midX, midY, b.px, b.py);
      ctx.stroke();

      // Animated signal bead sliding along quadratic curve
      if (!this.reducedMotion && enter > 0.6) {
        const u = (t * 0.55 + li * 0.27) % 1;
        const bx = (1 - u) * (1 - u) * a.px + 2 * (1 - u) * u * midX + u * u * b.px;
        const by = (1 - u) * (1 - u) * a.py + 2 * (1 - u) * u * midY + u * u * b.py;
        ctx.globalAlpha = 1;
        ctx.fillStyle = isLit ? pal.amber : pal.tealLight;
        ctx.beginPath();
        ctx.arc(bx, by, isLit ? 5.5 : 4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    });

    // 3. Shaded 2.5D Concept Nodes
    pts.forEach((pt, i) => {
      const enter = LectureMotionEngine.spring((p - i * 0.06) / 0.3);
      const r = (18 + (Number(pt.size) || 2) * 5) * enter;
      const active = (Number(pt.group) || 0) % 3 === beat.index;

      ctx.save();
      if (active) {
        ctx.fillStyle = pt.soft;
        ctx.beginPath();
        ctx.arc(pt.px, pt.py, r + 14, 0, Math.PI * 2);
        ctx.fill();
      }
      this._withPaperShadow(ctx, pal, active ? 1.3 : 0.8, () => {
        ctx.fillStyle = active ? pt.col : pal.surface;
        ctx.beginPath();
        ctx.arc(pt.px, pt.py, r, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.strokeStyle = pt.col;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(pt.px, pt.py, r, 0, Math.PI * 2);
      ctx.stroke();

      // Inner core dot
      ctx.fillStyle = active ? "#FFFFFF" : pt.col;
      ctx.beginPath();
      ctx.arc(pt.px, pt.py, 5.5, 0, Math.PI * 2);
      ctx.fill();

      // Crisp word-safe pill label below node (never mid-word cut!)
      ctx.font = "700 14px 'Manrope', sans-serif";
      const lbl = this._clipLabel(ctx, pt.label || "", 190);
      const lw = ctx.measureText(lbl).width + 22;
      const ly = pt.py + r + 10;
      const clampedX = Math.max(px0 + lw / 2 + 10, Math.min(px0 + pw - lw / 2 - 10, pt.px));
      this._roundRect(ctx, clampedX - lw / 2, ly, lw, 26, 13);
      ctx.fillStyle = pal.surface;
      ctx.fill();
      ctx.strokeStyle = active ? pt.col : pal.surfaceStroke;
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(lbl, clampedX, ly + 13);
      ctx.restore();
    });
    ctx.restore();
  }

  // =========================================================================
  // TOOL 5: versus_balance (Animated Visual Balance Scale + Contrast Duel)
  // =========================================================================
  _renderVersusBalance(ctx, sc, p, beat, pal, t) {
    this._renderStageHeading(ctx, sc, p, pal, "center");
    const v = sc.visual || {};
    const cmp = v.comparison || v;
    const leftTitle = cmp.leftTitle || "Обычный подход";
    const rightTitle = cmp.rightTitle || "Решение из лекции";
    const leftPts = (cmp.leftPoints || cmp.leftItems || ["Риск ошибок", "Потеря точности"]).slice(0, 3);
    const rightPts = (cmp.rightPoints || cmp.rightItems || ["Устойчивый механизм", "Предсказуемый результат"]).slice(0, 3);
    const leftScore = LectureMotionEngine.clamp(Number(cmp.leftScore) || 34, 15, 95);
    const rightScore = LectureMotionEngine.clamp(Number(cmp.rightScore) || 88, 15, 98);
    const verdict = cmp.verdict || "";

    const cx = this.W / 2;
    const pivotY = 200;
    // Dynamic tilt angle favoring the higher score!
    const targetTilt = ((rightScore - leftScore) / 100) * 0.16;
    const tilt = targetTilt * LectureMotionEngine.easeOutCubic((p - 0.12) / 0.45);
    const armLen = 310;

    // 1. Center Fulcrum & Tilting Balance Beam
    ctx.save();
    // Fulcrum triangle
    ctx.fillStyle = pal.burgundy;
    ctx.beginPath();
    ctx.moveTo(cx, pivotY);
    ctx.lineTo(cx - 22, pivotY + 34);
    ctx.lineTo(cx + 22, pivotY + 34);
    ctx.closePath();
    ctx.fill();

    const lx = cx - Math.cos(tilt) * armLen;
    const ly = pivotY - Math.sin(tilt) * armLen;
    const rx = cx + Math.cos(tilt) * armLen;
    const ry = pivotY + Math.sin(tilt) * armLen;

    // Beam bar
    ctx.strokeStyle = pal.inkSecondary;
    ctx.lineWidth = 6;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(lx, ly);
    ctx.lineTo(rx, ry);
    ctx.stroke();

    // Pivot pin
    ctx.fillStyle = pal.surface;
    ctx.beginPath();
    ctx.arc(cx, pivotY, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = pal.burgundy;
    ctx.lineWidth = 3;
    ctx.stroke();

    // Vertical suspension cords to both trays
    ctx.strokeStyle = pal.surfaceStroke;
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(lx, ly);
    ctx.lineTo(lx, ly + 46);
    ctx.moveTo(rx, ry);
    ctx.lineTo(rx, ry + 46);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // 2. Left Tray (Muted Slate / Coral Risk) vs Right Tray (Bright Teal + Burgundy Solution)
    const drawTray = (tx, ty, title, icon, pts, score, isRight, active) => {
      const tw = 460;
      const th = 224;
      const x0 = tx - tw / 2;
      const y0 = ty + 46;
      const accent = isRight ? pal.teal : pal.coralRisk;
      const soft = isRight ? pal.tealSoft : pal.coralSoft;

      ctx.save();
      this._withPaperShadow(ctx, pal, active ? 1.45 : 0.85, () => {
        this._roundRect(ctx, x0, y0, tw, th, 18);
        ctx.fillStyle = pal.surface;
        ctx.fill();
      });
      this._roundRect(ctx, x0, y0, tw, th, 18);
      ctx.strokeStyle = active ? accent : pal.surfaceStroke;
      ctx.lineWidth = active ? 2.4 : 1.4;
      if (!isRight) ctx.setLineDash([7, 5]);
      ctx.stroke();
      ctx.setLineDash([]);

      // Header with icon + score pill
      ctx.fillStyle = soft;
      ctx.beginPath();
      ctx.arc(x0 + 34, y0 + 36, 18, 0, Math.PI * 2);
      ctx.fill();
      this._drawIcon(ctx, icon, x0 + 34, y0 + 36, 20, accent);

      ctx.font = "800 19px 'Manrope', sans-serif";
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(String(title).slice(0, 24), x0 + 62, y0 + 36);

      // Animated score count-up pill right
      const curScore = Math.round(score * LectureMotionEngine.easeOutCubic(p / 0.55));
      this._roundRect(ctx, x0 + tw - 82, y0 + 22, 64, 28, 14);
      ctx.fillStyle = soft;
      ctx.fill();
      ctx.font = "800 14px 'JetBrains Mono', monospace";
      ctx.fillStyle = accent;
      ctx.textAlign = "center";
      ctx.fillText(`${curScore}%`, x0 + tw - 50, y0 + 36);

      // Crisp short visual points
      pts.forEach((pt, pi) => {
        const pe = LectureMotionEngine.easeOutCubic((p - 0.14 - pi * 0.1) / 0.22);
        ctx.save();
        ctx.globalAlpha *= pe;
        const py = y0 + 78 + pi * 46;
        ctx.fillStyle = soft;
        ctx.beginPath();
        ctx.arc(x0 + 32, py + 11, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = "800 12px 'Inter', sans-serif";
        ctx.fillStyle = accent;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(isRight ? "✓" : "✕", x0 + 32, py + 11);

        ctx.font = "500 15.5px 'Inter', sans-serif";
        ctx.fillStyle = pal.inkSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        this._drawWrapped(ctx, pt, x0 + 54, py + 1, tw - 74, 20, 2, "left");
        ctx.restore();
      });
      ctx.restore();
    };

    drawTray(lx, ly, leftTitle, cmp.leftIcon || "shield", leftPts, leftScore, false, beat.index === 0);
    drawTray(rx, ry, rightTitle, cmp.rightIcon || "spark", rightPts, rightScore, true, beat.index >= 1);

    // 3. Bottom Verdict with Vox Amber Highlighter Sweep (Beat 3)
    if (verdict) {
      const ve = LectureMotionEngine.easeOutCubic((p - 0.45) / 0.25);
      ctx.save();
      ctx.globalAlpha *= ve;
      ctx.font = "800 18px 'Manrope', sans-serif";
      const vTxt = String(verdict).slice(0, 74);
      const vw = ctx.measureText(vTxt).width;
      this._drawHighlighter(ctx, cx - vw / 2, 514, vw, 28, (p - 0.5) / 0.28, pal.amberMarker);
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(vTxt, cx, 528);
      ctx.restore();
    }
  }

  // =========================================================================
  // TOOL 6: dynamic_scale (Animated Count-Up Radial Gauges / Bars + Formula)
  // =========================================================================
  _renderDynamicScale(ctx, sc, p, beat, pal) {
    this._renderStageHeading(ctx, sc, p, pal, "left");
    const v = sc.visual || {};
    const items = (Array.isArray(v.items) && v.items.length
      ? v.items
      : Array.isArray(v.metrics) && v.metrics.length
        ? v.metrics.map((m) => ({ label: m.label, value: m.displayValue, percent: m.percent, note: m.note }))
        : [
            { label: "Точность", value: "92%", percent: 92, note: "Ключевой показатель", accent: true },
            { label: "Скорость", value: "78%", percent: 78, note: "Оптимизация" },
            { label: "Стабильность", value: "85%", percent: 85, note: "Повторяемость" },
          ]
    ).slice(0, 4);

    const hasFormula = Boolean(v.formula);
    if (hasFormula) {
      const fe = LectureMotionEngine.easeOutQuint(p / 0.24);
      ctx.save();
      ctx.globalAlpha *= fe;
      this._withPaperShadow(ctx, pal, 0.8, () => {
        this._roundRect(ctx, 48, 128, this.W - 96, 56, 14);
        ctx.fillStyle = pal.surface;
        ctx.fill();
      });
      this._roundRect(ctx, 48, 128, this.W - 96, 56, 14);
      ctx.strokeStyle = pal.burgundyBorder;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.font = "700 20px 'JetBrains Mono', monospace";
      ctx.fillStyle = pal.burgundy;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(v.formula).slice(0, 68), this.W / 2, 156);
      ctx.restore();
    }

    const useRadial = v.chartType === "radial" || (items.length <= 3 && !hasFormula);
    const accents = [pal.burgundy, pal.teal, pal.indigo, pal.amber];
    const softs = [pal.burgundySoft, pal.tealSoft, pal.indigoSoft, pal.amberSoft];

    if (useRadial) {
      const n = items.length;
      const slotW = (this.W - 120) / n;
      const cy = hasFormula ? 356 : 326;
      const rad = 84;

      items.forEach((it, i) => {
        const cx = 60 + slotW * i + slotW / 2;
        const pct = LectureMotionEngine.clamp((Number(it.percent) || 70) / 100, 0.12, 1);
        const prog = LectureMotionEngine.easeOutQuint((p - i * 0.1) / 0.42);
        const col = accents[i % 4];
        const active = beat.index % n === i;

        ctx.save();
        this._withPaperShadow(ctx, pal, active ? 1.3 : 0.75, () => {
          ctx.fillStyle = pal.surface;
          ctx.beginPath();
          ctx.arc(cx, cy, rad + 18, 0, Math.PI * 2);
          ctx.fill();
        });

        // Track ring
        ctx.strokeStyle = softs[i % 4];
        ctx.lineWidth = 15;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.stroke();

        // Sweeping progress arc
        ctx.strokeStyle = col;
        ctx.lineWidth = 15;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * pct * prog);
        ctx.stroke();

        // Count-up central value
        ctx.font = "800 32px 'JetBrains Mono', monospace";
        ctx.fillStyle = pal.ink;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const rawVal = String(it.value || `${Math.round(pct * 100)}%`);
        const numMatch = rawVal.match(/^\s*(\d+(?:[.,]\d+)?)\s*(.*)$/);
        const disp = numMatch ? `${Math.round(parseFloat(numMatch[1]) * prog)}${numMatch[2]}` : rawVal;
        ctx.fillText(disp.slice(0, 10), cx, cy);

        // Label & note below gauge
        ctx.font = "800 18px 'Manrope', sans-serif";
        ctx.fillStyle = active ? col : pal.ink;
        ctx.textBaseline = "top";
        this._drawWrapped(ctx, it.label || "", cx, cy + rad + 30, slotW - 36, 22, 1, "center");

        if (it.note) {
          ctx.font = "500 14px 'Inter', sans-serif";
          ctx.fillStyle = pal.inkMuted;
          this._drawWrapped(ctx, it.note, cx, cy + rad + 56, slotW - 36, 19, 2, "center");
        }
        ctx.restore();
      });
    } else {
      // Sculptural Proportional Data Bars
      const startY = hasFormula ? 216 : 154;
      const rowH = hasFormula ? 84 : 96;
      const barX = 344;
      const barW = this.W - 510;

      items.forEach((it, i) => {
        const y = startY + i * rowH;
        const pct = LectureMotionEngine.clamp((Number(it.percent) || 68) / 100, 0.14, 1);
        const prog = LectureMotionEngine.easeOutQuint((p - i * 0.1) / 0.4);
        const col = accents[i % 4];
        const active = beat.index % items.length === i;

        ctx.save();
        ctx.globalAlpha *= LectureMotionEngine.clamp(prog * 1.4);
        ctx.font = "800 18px 'Manrope', sans-serif";
        ctx.fillStyle = active ? col : pal.ink;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(String(it.label || "").slice(0, 24), 48, y + 6);
        if (it.note) {
          ctx.font = "500 14px 'Inter', sans-serif";
          ctx.fillStyle = pal.inkMuted;
          ctx.fillText(String(it.note).slice(0, 32), 48, y + 32);
        }

        // Track
        this._roundRect(ctx, barX, y + 10, barW, 32, 16);
        ctx.fillStyle = softs[i % 4];
        ctx.fill();

        // Animated bar fill
        const fw = Math.max(32, barW * pct * prog);
        this._roundRect(ctx, barX, y + 10, fw, 32, 16);
        ctx.fillStyle = col;
        ctx.fill();

        // Big tabular value right
        ctx.font = "800 24px 'JetBrains Mono', monospace";
        ctx.fillStyle = col;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(String(it.value || `${Math.round(pct * 100)}%`).slice(0, 12), this.W - 48, y + 26);
        ctx.restore();
      });
    }
  }

  // =========================================================================
  // TOOL 7: cause_wave (Dynamic Spline Curve OR Closed Feedback Loop)
  // =========================================================================
  _renderCauseWave(ctx, sc, p, beat, pal, t) {
    this._renderStageHeading(ctx, sc, p, pal, "left");
    const v = sc.visual || {};
    const phases = (Array.isArray(v.phases) && v.phases.length
      ? v.phases
      : [
          { label: "Запуск", detail: "Начальный импульс", level: 34, icon: "spark" },
          { label: "Пик", detail: "Максимальный эффект", level: 88, icon: "wave" },
          { label: "Стабилизация", detail: "Устойчивый баланс", level: 62, icon: "shield" },
        ]
    ).slice(0, 4);

    const accents = [pal.burgundy, pal.teal, pal.indigo, pal.amber];
    const softs = [pal.burgundySoft, pal.tealSoft, pal.indigoSoft, pal.amberSoft];

    if (v.mode === "cycle") {
      // Closed Kurzgesagt Feedback Loop Ring
      const cx = this.W / 2;
      const cy = 342;
      const rad = 148;

      ctx.save();
      // Main loop ring
      ctx.strokeStyle = pal.burgundySoft;
      ctx.lineWidth = 22;
      ctx.beginPath();
      ctx.arc(cx, cy, rad, 0, Math.PI * 2);
      ctx.stroke();

      // Animated progress arc + traveling chevron dot
      ctx.strokeStyle = pal.teal;
      ctx.lineWidth = 8;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p);
      ctx.stroke();

      if (!this.reducedMotion) {
        const aDot = -Math.PI / 2 + t * 0.8;
        ctx.fillStyle = pal.amber;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(aDot) * rad, cy + Math.sin(aDot) * rad, 8, 0, Math.PI * 2);
        ctx.fill();
      }

      // Center cycle label
      ctx.font = "800 18px 'Manrope', sans-serif";
      ctx.fillStyle = pal.burgundy;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      this._drawWrapped(ctx, v.waveLabel || "Цикл процесса", cx, cy - 8, 170, 22, 2, "center");

      // Orbiting Phase Nodes + Outward Callouts
      phases.forEach((ph, i) => {
        const ang = -Math.PI / 2 + (i * Math.PI * 2) / phases.length;
        const nx = cx + Math.cos(ang) * rad;
        const ny = cy + Math.sin(ang) * rad;
        const active = beat.index % phases.length === i;
        const col = accents[i % 4];

        this._withPaperShadow(ctx, pal, active ? 1.4 : 0.8, () => {
          ctx.fillStyle = active ? col : pal.surface;
          ctx.beginPath();
          ctx.arc(nx, ny, active ? 30 : 24, 0, Math.PI * 2);
          ctx.fill();
        });
        ctx.strokeStyle = col;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(nx, ny, active ? 30 : 24, 0, Math.PI * 2);
        ctx.stroke();
        this._drawIcon(ctx, ph.icon || "cycle", nx, ny, 20, active ? "#FFFFFF" : col);

        // Outward text
        const lx = cx + Math.cos(ang) * (rad + 115);
        const ly = cy + Math.sin(ang) * (rad + 76);
        const align = Math.cos(ang) > 0.25 ? "left" : Math.cos(ang) < -0.25 ? "right" : "center";
        ctx.font = "800 17px 'Manrope', sans-serif";
        ctx.fillStyle = active ? col : pal.ink;
        ctx.textAlign = align;
        ctx.textBaseline = "top";
        ctx.fillText(String(ph.label || "").slice(0, 22), lx, ly - 18);
        if (ph.detail) {
          ctx.font = "500 14px 'Inter', sans-serif";
          ctx.fillStyle = pal.inkMuted;
          ctx.fillText(String(ph.detail).slice(0, 32), lx, ly + 6);
        }
      });
      ctx.restore();
      return;
    }

    // WAVE MODE: Sweeping Filled Spline Curve + Riding Glowing Tracer + Phase Pins
    const x0 = 92;
    const x1 = this.W - 92;
    const baseY = 486;
    const topY = 176;
    const spanX = x1 - x0;

    // Build smooth anchor points from phases
    const wavePts = phases.map((ph, i) => {
      const ratio = phases.length === 1 ? 0.5 : i / (phases.length - 1);
      const lvl = LectureMotionEngine.clamp((Number(ph.level) || 55) / 100, 0.18, 0.96);
      return {
        x: x0 + 60 + ratio * (spanX - 120),
        y: baseY - lvl * (baseY - topY),
        ph,
      };
    });

    ctx.save();
    // Baseline + subtle horizontal ticks
    ctx.strokeStyle = pal.surfaceStroke;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x0, baseY);
    ctx.lineTo(x1, baseY);
    ctx.stroke();

    // Sample curve function (smooth cosine interpolation between phase levels + gentle wave)
    const sampleY = (u) => {
      const scaled = u * (wavePts.length - 1);
      const i0 = Math.min(wavePts.length - 2, Math.floor(scaled));
      const f = scaled - i0;
      const smoothF = (1 - Math.cos(f * Math.PI)) * 0.5;
      const base = LectureMotionEngine.lerp(wavePts[i0].y, wavePts[i0 + 1].y, smoothF);
      const ripple = this.reducedMotion ? 0 : Math.sin(u * Math.PI * 6 + t * 2.2) * 5;
      return base + ripple;
    };

    const drawLimit = LectureMotionEngine.clamp(p * 1.15);
    const steps = 80;
    const maxStep = Math.max(2, Math.floor(steps * drawLimit));

    // Area fill beneath curve
    const areaG = ctx.createLinearGradient(0, topY, 0, baseY);
    areaG.addColorStop(0, pal.isDark ? "rgba(45,212,191,0.34)" : "rgba(15,118,110,0.22)");
    areaG.addColorStop(1, "rgba(15,118,110,0.01)");
    ctx.beginPath();
    ctx.moveTo(wavePts[0].x, baseY);
    for (let s = 0; s <= maxStep; s++) {
      const u = s / steps;
      const px = LectureMotionEngine.lerp(wavePts[0].x, wavePts[wavePts.length - 1].x, u);
      ctx.lineTo(px, sampleY(u));
    }
    const endX = LectureMotionEngine.lerp(wavePts[0].x, wavePts[wavePts.length - 1].x, maxStep / steps);
    ctx.lineTo(endX, baseY);
    ctx.closePath();
    ctx.fillStyle = areaG;
    ctx.fill();

    // Crisp curve stroke
    const strokeG = ctx.createLinearGradient(wavePts[0].x, 0, wavePts[wavePts.length - 1].x, 0);
    strokeG.addColorStop(0, pal.burgundy);
    strokeG.addColorStop(0.55, pal.teal);
    strokeG.addColorStop(1, pal.indigo);
    ctx.strokeStyle = strokeG;
    ctx.lineWidth = 5;
    ctx.lineCap = "round";
    ctx.beginPath();
    for (let s = 0; s <= maxStep; s++) {
      const u = s / steps;
      const px = LectureMotionEngine.lerp(wavePts[0].x, wavePts[wavePts.length - 1].x, u);
      const py = sampleY(u);
      if (s === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // Glowing Tracer Dot riding the wave tip
    const tipU = maxStep / steps;
    const tipX = LectureMotionEngine.lerp(wavePts[0].x, wavePts[wavePts.length - 1].x, tipU);
    const tipY = sampleY(tipU);
    ctx.fillStyle = pal.amberSoft;
    ctx.beginPath();
    ctx.arc(tipX, tipY, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = pal.amber;
    ctx.beginPath();
    ctx.arc(tipX, tipY, 7.5, 0, Math.PI * 2);
    ctx.fill();

    // Phase Pin Markers
    wavePts.forEach((wp, i) => {
      const threshold = i / Math.max(1, wavePts.length - 1);
      const vis = LectureMotionEngine.easeOutCubic((drawLimit - threshold * 0.85) / 0.2);
      if (vis <= 0.02) return;
      const active = beat.index % wavePts.length === i;
      const col = accents[i % 4];

      ctx.save();
      ctx.globalAlpha *= vis;
      // Dashed drop stem
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(wp.x, wp.y);
      ctx.lineTo(wp.x, baseY);
      ctx.stroke();
      ctx.setLineDash([]);

      // Pin node
      ctx.fillStyle = active ? col : pal.surface;
      ctx.beginPath();
      ctx.arc(wp.x, wp.y, active ? 11 : 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = col;
      ctx.lineWidth = 3;
      ctx.stroke();

      // Label above pin (clamped cleanly inside safe zone)
      const labelY = Math.max(126, wp.y - 64);
      ctx.font = "800 17px 'Manrope', sans-serif";
      ctx.fillStyle = active ? col : pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(String(wp.ph.label || "").slice(0, 22), wp.x, labelY);
      if (wp.ph.detail) {
        ctx.font = "500 13.5px 'Inter', sans-serif";
        ctx.fillStyle = pal.inkSecondary;
        this._drawWrapped(ctx, wp.ph.detail, wp.x, labelY + 22, 230, 18, 2, "center");
      }
      ctx.restore();
    });

    // Wave legend pill top-right
    if (v.waveLabel) {
      ctx.font = "700 13px 'JetBrains Mono', monospace";
      const wl = String(v.waveLabel).slice(0, 32);
      const ww = ctx.measureText(wl).width + 26;
      this._roundRect(ctx, x1 - ww, 72, ww, 30, 15);
      ctx.fillStyle = pal.tealSoft;
      ctx.fill();
      ctx.fillStyle = pal.teal;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(wl, x1 - ww / 2, 87);
    }
    ctx.restore();
  }

  // =========================================================================
  // TOOL 8: synthesis_orbit (Final Visual Exam Map + Vox Highlighter Closing)
  // =========================================================================
  _renderSynthesisOrbit(ctx, sc, p, beat, pal) {
    this._renderStageHeading(ctx, sc, p, pal, "center");
    const v = sc.visual || {};
    const items = (Array.isArray(v.takeaways) && v.takeaways.length
      ? v.takeaways
      : (sc.beats || []).map((b, i) => ({ label: `Вывод ${i + 1}`, detail: String(b).slice(0, 48), icon: "target" }))
    ).slice(0, 4);

    const cx = this.W / 2;
    const cy = 312;
    const accents = [pal.burgundy, pal.teal, pal.indigo, pal.amber];
    const softs = [pal.burgundySoft, pal.tealSoft, pal.indigoSoft, pal.amberSoft];

    // Quadrant anchors connected by smooth Bezier arms to central hub
    const anchors = [
      { x: 256, y: 218 },
      { x: 1024, y: 218 },
      { x: 256, y: 406 },
      { x: 1024, y: 406 },
    ];

    const cw = 390;
    const ch = 122;

    // 1. Connecting Bezier Arms -> anchored strictly to INNER EDGE of each card (never crossing card text!)
    items.forEach((_, i) => {
      const a = anchors[i];
      const enter = LectureMotionEngine.spring((p - 0.1 - i * 0.1) / 0.3);
      const edgeX = a.x < cx ? a.x + cw / 2 : a.x - cw / 2;
      const hubEdgeX = a.x < cx ? cx - 64 : cx + 64;
      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(enter);
      ctx.strokeStyle = accents[i % 4];
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(hubEdgeX, cy);
      ctx.bezierCurveTo((hubEdgeX + edgeX) / 2, cy, (hubEdgeX + edgeX) / 2, a.y, edgeX, a.y);
      ctx.stroke();
      // Small connection node dot at card border
      ctx.fillStyle = accents[i % 4];
      ctx.beginPath();
      ctx.arc(edgeX, a.y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    });

    // 2. Central Synthesis Hub
    const hubE = LectureMotionEngine.spring(p / 0.3);
    ctx.save();
    this._withPaperShadow(ctx, pal, 1.4, () => {
      const g = ctx.createLinearGradient(cx - 70, cy - 70, cx + 70, cy + 70);
      g.addColorStop(0, pal.burgundy);
      g.addColorStop(1, pal.teal);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, 68 * hubE, 0, Math.PI * 2);
      ctx.fill();
    });
    this._drawIcon(ctx, "target", cx, cy - 16, 28 * hubE, "#FFFFFF");
    ctx.font = "800 13px 'Manrope', sans-serif";
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    this._drawWrapped(ctx, v.centerLabel || "ИТОГ", cx, cy + 10, 106, 16, 2, "center");
    ctx.restore();

    // 3. Radial Takeaway Badges
    items.forEach((it, i) => {
      const a = anchors[i];
      const enter = LectureMotionEngine.spring((p - 0.1 - i * 0.1) / 0.3);
      const col = accents[i % 4];
      const soft = softs[i % 4];
      const active = beat.index % items.length === i;
      const bx = a.x - cw / 2;
      const by = a.y - ch / 2 + (this.reducedMotion ? 0 : (1 - enter) * 14);

      ctx.save();
      ctx.globalAlpha *= LectureMotionEngine.clamp(enter);
      this._withPaperShadow(ctx, pal, active ? 1.4 : 0.8, () => {
        this._roundRect(ctx, bx, by, cw, ch, 16);
        ctx.fillStyle = pal.surface;
        ctx.fill();
      });
      this._roundRect(ctx, bx, by, cw, ch, 16);
      ctx.strokeStyle = active ? col : pal.surfaceStroke;
      ctx.lineWidth = active ? 2.2 : 1.3;
      ctx.stroke();

      // Icon disc
      ctx.fillStyle = soft;
      ctx.beginPath();
      ctx.arc(bx + 36, by + 40, 20, 0, Math.PI * 2);
      ctx.fill();
      this._drawIcon(ctx, it.icon || "spark", bx + 36, by + 40, 21, col);

      ctx.font = "800 17.5px 'Manrope', sans-serif";
      ctx.fillStyle = active ? col : pal.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      this._drawWrapped(ctx, it.label || it.title || "", bx + 68, by + 20, cw - 86, 22, 1, "left");

      ctx.font = "500 14.5px 'Inter', sans-serif";
      ctx.fillStyle = pal.inkSecondary;
      this._drawWrapped(ctx, it.detail || "", bx + 68, by + 48, cw - 86, 20, 2, "left");
      ctx.restore();
    });

    // 4. Closing Exam Rule with Vox Highlighter
    if (v.closingLine) {
      const ce = LectureMotionEngine.easeOutCubic((p - 0.5) / 0.25);
      ctx.save();
      ctx.globalAlpha *= ce;
      ctx.font = "800 17.5px 'Manrope', sans-serif";
      const txt = String(v.closingLine).slice(0, 78);
      const tw = ctx.measureText(txt).width;
      this._drawHighlighter(ctx, cx - tw / 2, 514, tw, 28, (p - 0.55) / 0.25, pal.amberMarker);
      ctx.fillStyle = pal.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(txt, cx, 528);
      ctx.restore();
    }
  }

  // =========================================================================
  // DHH SUBTITLE DOCK v5 (Light Frosted Pearl 17.7:1 WCAG AAA — ZERO Heavy Black Box!)
  // =========================================================================
  _renderSubtitleDock(ctx, beat, pal) {
    const W = this.W;
    const H = this.H;
    const dockH = this.subtitleScale === "xl" ? 124 : (this.subtitleScale === "l" ? 116 : 108);
    const y = H - dockH - 10;
    const x = 44;
    const dw = W - 88;

    ctx.save();
    this._withPaperShadow(ctx, pal, 1.15, () => {
      this._roundRect(ctx, x, y, dw, dockH, 16);
      ctx.fillStyle = pal.captionBg;
      ctx.fill();
    });
    this._roundRect(ctx, x, y, dw, dockH, 16);
    ctx.strokeStyle = pal.captionBorder;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Subtle specular top bevel on light pearl card
    if (!pal.isDark) {
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x + 16, y + 1.2);
      ctx.lineTo(x + dw - 16, y + 1.2);
      ctx.stroke();
    }

    // Editorial Noble Burgundy left accent spine (4px)
    this._roundRect(ctx, x + 12, y + 20, 4.5, dockH - 32, 3);
    ctx.fillStyle = pal.burgundy;
    ctx.fill();

    // Top-right beat dots (zero collision with 30px XL text!)
    const totalBeats = Math.max(1, Math.min(6, beat.total || 3));
    const dotsRightX = W - 64;
    for (let bi = 0; bi < totalBeats; bi++) {
      const dx = dotsRightX - (totalBeats - 1 - bi) * 14;
      const isCur = bi === beat.index;
      if (isCur) {
        this._roundRect(ctx, dx - 7, y + 9, 14, 5, 2.5);
        ctx.fillStyle = pal.captionHighlight;
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(dx, y + 11.5, 2.6, 0, Math.PI * 2);
        ctx.fillStyle = bi < beat.index ? pal.teal : pal.captionDotMuted;
        ctx.fill();
      }
    }

    // Quiet beat reading progress bar along top edge
    const progMaxW = W - 150 - totalBeats * 14;
    this._roundRect(ctx, 64, y + 10, progMaxW, 3, 1.5);
    ctx.fillStyle = pal.captionTrack;
    ctx.fill();
    const progGrad = ctx.createLinearGradient(64, 0, 64 + progMaxW, 0);
    progGrad.addColorStop(0, pal.burgundy);
    progGrad.addColorStop(1, pal.teal);
    ctx.fillStyle = progGrad;
    this._roundRect(ctx, 64, y + 10, progMaxW * beat.progress, 3, 1.5);
    ctx.fill();

    // Unified A / A+ / A++ DHH font scale (M=22px, L=26px, XL=30px)
    const fontSize = this.subtitleScale === "xl" ? 30 : (this.subtitleScale === "l" ? 26 : 22);
    const lineH = Math.round(fontSize * 1.3);
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, 'Inter', sans-serif`;
    ctx.textBaseline = "top";

    const lines = this._wrapText(ctx, beat.text || "", W - 156, 2);
    const totalTextH = lines.length * lineH;
    const startY = y + 18 + Math.round((dockH - 22 - totalTextH) / 2);
    const kw = String(beat.keyword || "").trim();
    const kwLow = kw.toLowerCase();

    lines.forEach((ln, idx) => {
      const ly = startY + idx * lineH;
      const lineW = ctx.measureText(ln).width;
      const lineStartX = W / 2 - lineW / 2 + 4;
      const lowLn = ln.toLowerCase();
      const matchIdx = kwLow.length >= 3 ? lowLn.indexOf(kwLow) : -1;

      if (matchIdx !== -1) {
        const before = ln.slice(0, matchIdx);
        const match = ln.slice(matchIdx, matchIdx + kw.length);
        const after = ln.slice(matchIdx + kw.length);
        const wBefore = ctx.measureText(before).width;
        ctx.save();
        ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, 'Inter', sans-serif`;
        const wMatch = ctx.measureText(match).width;
        ctx.restore();
        const wAfter = ctx.measureText(after).width;
        const pillPad = 5;
        const totalLineW = wBefore + (before ? pillPad : 0) + wMatch + (after ? pillPad : 0) + wAfter;
        const adjStartX = W / 2 - totalLineW / 2 + 4;
        const matchX = adjStartX + wBefore + (before ? pillPad : 0);

        // Vox Sunlit Amber Pill (12.4:1 contrast in Light, 15.6:1 in HC!)
        this._roundRect(ctx, matchX - 6, ly - 3, wMatch + 12, fontSize + 7, 7);
        ctx.fillStyle = pal.captionPillBg;
        ctx.fill();
        ctx.fillStyle = pal.captionPillLine;
        ctx.fillRect(matchX - 2, ly + fontSize + 2, wMatch + 4, 2);

        ctx.textAlign = "left";
        ctx.fillStyle = pal.captionInk;
        ctx.fillText(before, adjStartX, ly);

        ctx.save();
        ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, 'Inter', sans-serif`;
        ctx.fillStyle = pal.captionPillInk;
        ctx.fillText(match, matchX, ly);
        ctx.restore();

        ctx.fillStyle = pal.captionInk;
        ctx.fillText(after, matchX + wMatch + (after ? pillPad : 0), ly);
      } else {
        ctx.textAlign = "center";
        ctx.fillStyle = pal.captionInk;
        ctx.fillText(ln, W / 2 + 4, ly);
      }
    });
    ctx.restore();
  }

  // ---- Deterministic Pre-Baked SVG Beat Bitmaps for Drift-Free Video Export ----
  async _bakeExportBitmaps() {
    const themeVars = this.highContrast
      ? {
          "--svg-surface": "#18181C",
          "--svg-soft": "#222228",
          "--svg-ink": "#FFFFFF",
          "--svg-muted": "#D4D4D8",
          "--svg-border": "rgba(255,255,255,0.28)",
          "--svg-burg": "#FB7185",
          "--svg-burg-soft": "rgba(251,113,133,0.2)",
          "--svg-teal": "#2DD4BF",
          "--svg-teal-soft": "rgba(45,212,191,0.18)",
          "--svg-amber": "#FBBF24",
          "--svg-amber-soft": "rgba(251,191,36,0.2)",
          "--svg-indigo": "#818CF8",
          "--svg-indigo-soft": "rgba(129,140,248,0.2)",
          "--svg-risk": "#F87171",
          "--svg-risk-soft": "rgba(248,113,113,0.2)",
        }
      : {
          "--svg-surface": "#FFFFFF",
          "--svg-soft": "#EFECE6",
          "--svg-ink": "#1F1B18",
          "--svg-muted": "#5C554F",
          "--svg-border": "#DDD7CE",
          "--svg-burg": "#6E1D2E",
          "--svg-burg-soft": "#FBECEF",
          "--svg-teal": "#0F766E",
          "--svg-teal-soft": "#E6F5F3",
          "--svg-amber": "#D97706",
          "--svg-amber-soft": "#FEF3C7",
          "--svg-indigo": "#3730A3",
          "--svg-indigo-soft": "#EEF2FF",
          "--svg-risk": "#DC2626",
          "--svg-risk-soft": "#FEE2E2",
        };

    const resolveVars = (str) =>
      str.replace(/var\(\s*(--svg-[a-z-]+)\s*(?:,\s*([^)]+))?\)/g, (_, name, fb) => themeVars[name] || (fb || "#1F1B18").trim());

    for (const sc of this.scenes) {
      if (!sc.svgMarkup) {
        sc._exportBitmaps = null;
        continue;
      }
      const nBeats = Math.max(1, (sc.beats || []).length);
      const bitmaps = [];
      for (let b = 0; b < nBeats; b++) {
        const el = this._parseSanitizedSvgElement(sc.svgMarkup);
        if (!el) break;
        el.querySelectorAll("[data-beat]").forEach((grp) => {
          const gb = Number(grp.getAttribute("data-beat") || 0);
          grp.setAttribute("opacity", gb <= b ? "1" : "0");
        });
        const xml = resolveVars(new XMLSerializer().serializeToString(el));
        const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
        try {
          const img = await new Promise((resolve, reject) => {
            const im = new Image();
            im.onload = () => resolve(im);
            im.onerror = reject;
            im.src = dataUri;
          });
          const bmp = typeof createImageBitmap === "function" ? await createImageBitmap(img) : img;
          bitmaps.push(bmp);
        } catch (_) {
          bitmaps.push(null);
        }
      }
      sc._exportBitmaps = bitmaps.some(Boolean) ? bitmaps : null;
    }
  }

  // ---- Real-Time Deterministic WebM / MP4 Export ----
  async exportVideo(onProgress) {
    if (!this.scenes.length || this.isExporting) return null;
    if (typeof MediaRecorder === "undefined" || !this.canvas.captureStream) {
      throw new Error("Ваш браузер не поддерживает запись видео из Canvas.");
    }
    this.pause();
    this.isExporting = true;
    this.cancelExportFlag = false;
    if (this.svgLayer) this.svgLayer.classList.add("hidden");

    const ctx = this.ensureAudioContext();
    // Always await AudioContext resume so exporting before clicking Play still captures audio!
    if (ctx && ctx.state === "suspended") {
      try { await ctx.resume(); } catch (_) {}
    }

    await this._bakeExportBitmaps();
    if (this.cancelExportFlag) {
      this.isExporting = false;
      this.renderFrame(this.currentTime);
      return null;
    }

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

    const mimeCandidates = [
      { mime: "video/webm;codecs=vp9,opus", ext: "webm" },
      { mime: "video/webm;codecs=vp8,opus", ext: "webm" },
      { mime: "video/webm", ext: "webm" },
      { mime: "video/mp4", ext: "mp4" },
    ];
    const picked = mimeCandidates.find((c) => MediaRecorder.isTypeSupported(c.mime)) || { mime: "", ext: "webm" };
    const recOpts = picked.mime ? { mimeType: picked.mime, videoBitsPerSecond: 3800000 } : { videoBitsPerSecond: 3800000 };
    const recorder = new MediaRecorder(combinedStream, recOpts);
    const chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const donePromise = new Promise((resolve) => {
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: picked.mime || "video/webm" });
        blob.exportExt = picked.ext;
        resolve(blob);
      };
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
    this.renderFrame(this.currentTime);
    if (this.cancelExportFlag) return null;
    return blob;
  }

  cancelExport() {
    this.cancelExportFlag = true;
  }
};
