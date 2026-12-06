// Lecture AI v4 — Main Application Controller
// Centered AI Composer -> Full-Canvas Studio + Slide-Over Drawer + Skill-05 SVG Player + Single-Voice TTS Backfill

(function () {
  "use strict";

  const TEXT_SCALES = {
    m: { fontScale: "1", mobileCap: "0.94rem", label: "A" },
    l: { fontScale: "1.12", mobileCap: "1.12rem", label: "A+" },
    xl: { fontScale: "1.24", mobileCap: "1.30rem", label: "A++" },
  };

  const savedScale = localStorage.getItem("lai_v4_text_scale") || localStorage.getItem("lai_v3_sub_scale") || "m";

  const state = {
    user: null,
    authenticated: false,
    guestQuota: { used: 0, limit: 5, remaining: 5 },
    googleOAuthEnabled: false,
    aiConfigured: false,
    outputLang: localStorage.getItem("lai_v2_lang") || "ru",
    deafFirstMode: localStorage.getItem("lai_v2_silent") === "1",
    reducedMotion: localStorage.getItem("lai_v3_reduced_motion") === "1" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
    textScale: TEXT_SCALES[savedScale] ? savedScale : "m",
    notesMode: "ready",
    glossaryQuery: "",
    flashcardsOpen: false,
    flashcardIdx: 0,
    flashcardFlipped: false,
    personalNotes: {},
    history: [],
    currentPkg: null,
    isRunning: false,
    abortCtrl: null,
    motionEngine: null,
    workspaceStage: "home",
    drawerOpen: false,
    drawerTab: "input",
    authMode: "login",
    mmZoom: 1.0,
    mmPan: { x: 0, y: 0 },
    mmMobileMode: "tree",        // mobile-only (<=680px): "tree" | "map"
    mmCam: null,                 // { s, tx, ty, fitScale, minScale, maxScale, W, H }
    _mmResizeObs: null,
    _mmOnShow: null,
    _mmZoomStep: null,
    _mmZoomTo100: null,
    _mmZoomFit: null,
    quizPhase: "taking",         // "taking" | "summary" | "review"
    quizIdx: 0,
    quizAnswers: {},
    quizLockedCorrect: {},
    quizReviewFilter: "all",     // "all" | "errors"
    quizRegenerating: false,
    quizRegenSeed: 0,
    quizSeenStems: [],
    liveRec: null,
    liveRecording: false,
    audioSessionToken: 0,
    audioBackfillRunning: false,
    sceneAudioInFlight: new Set(),
    isPseudoFullscreen: false,
    isPlayerRotated: false,
  };

  try {
    state.personalNotes = JSON.parse(localStorage.getItem("lai_v2_pnotes") || "{}") || {};
  } catch (_) {}

  // ---- Utilities ----
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function formatNum(n) {
    return Number(n || 0).toLocaleString("ru-RU");
  }

  function decodeBase64Utf8Json(b64) {
    if (!b64) return null;
    try {
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const txt = new TextDecoder("utf-8").decode(bytes);
      return JSON.parse(txt);
    } catch (_) {
      return null;
    }
  }

  let toastTimer = null;
  function showToast(msg, type = "info", duration = 3600) {
    const el = $("flashToast");
    if (!el) return;
    el.textContent = msg;
    el.className = `flash-toast ${type === "error" ? "toast-error" : type === "success" ? "toast-success" : ""}`;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), duration);
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  // ---- Auth & IP Quota Sync ----
  async function syncAuthAndQuota() {
    try {
      const { ok, data } = await apiJson("/api/auth/me");
      if (!ok) return;
      state.authenticated = Boolean(data.authenticated);
      state.user = data.user || null;
      state.guestQuota = data.guestQuota || state.guestQuota;
      state.googleOAuthEnabled = Boolean(data.googleOAuthEnabled);
      state.aiConfigured = Boolean(data.aiConfigured);
      renderAuthUI();
    } catch (_) {}
  }

  function renderAuthUI() {
    const btnOpenAuth = $("btnOpenAuth");
    const profWrap = $("userProfileWrap");
    const quotaText = $("quotaPillText");
    const googleHint = $("authGoogleHint");

    if (googleHint) {
      googleHint.classList.toggle("hidden", state.googleOAuthEnabled);
    }

    if (state.authenticated && state.user) {
      btnOpenAuth?.classList.add("hidden");
      profWrap?.classList.remove("hidden");
      const name = state.user.name || state.user.email || "Аккаунт";
      const avatar = $("userAvatarBadge");
      if (avatar) {
        avatar.innerHTML = state.user.avatarUrl
          ? `<img src="${escapeHtml(state.user.avatarUrl)}" alt="" />`
          : escapeHtml(name.charAt(0).toUpperCase());
      }
      if ($("userNameShort")) $("userNameShort").textContent = name.split(" ")[0].slice(0, 14);
      if ($("userMenuFullName")) $("userMenuFullName").textContent = name;
      if ($("userMenuEmail")) $("userMenuEmail").textContent = state.user.email || "";
      const cr = Number(state.user.credits || 0);
      if (quotaText) quotaText.textContent = `${cr} ген.`;
      if ($("billingFreeBadge")) $("billingFreeBadge").textContent = `Баланс: ${cr} ген.`;
    } else {
      btnOpenAuth?.classList.remove("hidden");
      profWrap?.classList.add("hidden");
      const rem = Number(state.guestQuota?.remaining ?? 5);
      const lim = Number(state.guestQuota?.limit ?? 5);
      if (quotaText) quotaText.textContent = `Бесплатно: ${rem}/${lim}`;
      if ($("billingFreeBadge")) $("billingFreeBadge").textContent = `Осталось: ${rem} из ${lim}`;
    }
  }

  function openAuthModal(mode = "login", customSub = null) {
    state.authMode = mode;
    const isReg = mode === "register";
    document.querySelectorAll(".auth-tab").forEach((b) => b.classList.toggle("active", b.dataset.authMode === mode));
    $("authNameGroup")?.classList.toggle("hidden", !isReg);
    if ($("authModalTitle")) $("authModalTitle").textContent = isReg ? "Создать аккаунт" : "Вход в Lecture AI";
    if ($("authModalSub")) {
      $("authModalSub").textContent = customSub || (isReg
        ? "Получите 5 личных бесплатных генераций и сохраняйте историю на всех устройствах."
        : "Войдите, чтобы открыть вашу историю лекций и баланс генераций.");
    }
    if ($("btnAuthSubmit")) $("btnAuthSubmit").textContent = isReg ? "Создать аккаунт" : "Войти";
    $("authErrorMsg")?.classList.add("hidden");
    $("authModal")?.classList.remove("hidden");
  }

  function closeAllModals() {
    ["authModal", "billingModal", "presetsModal", "mobileAccessModal", "kt4Modal"].forEach((id) => {
      $(id)?.classList.add("hidden");
    });
  }

  // ---- Dual-Layer Player Fullscreen (Native + iOS Safari CSS Pseudo-Fullscreen + 90° Rotate) ----
  function isNativeFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function isAnyPlayerFullscreen() {
    return isNativeFullscreen() || state.isPseudoFullscreen;
  }

  function syncFullscreenUI() {
    const active = isAnyPlayerFullscreen();
    $("fsEnterSvg")?.classList.toggle("hidden", active);
    $("fsExitSvg")?.classList.toggle("hidden", !active);
    const fsBtn = $("btnFullscreen");
    if (fsBtn) {
      fsBtn.title = active ? "Выйти из полноэкранного режима (F)" : "На весь экран (F)";
      fsBtn.setAttribute("aria-label", active ? "Выйти из полноэкранного режима" : "На весь экран");
    }
    const rotBtn = $("btnRotateFullscreen");
    if (rotBtn) {
      rotBtn.classList.toggle("is-active", state.isPlayerRotated);
      rotBtn.setAttribute("aria-pressed", state.isPlayerRotated ? "true" : "false");
    }
    requestAnimationFrame(() => {
      if (state.motionEngine) state.motionEngine.renderFrame(state.motionEngine.currentTime);
    });
  }

  function enterPseudoFullscreen() {
    state.isPseudoFullscreen = true;
    state.isPlayerRotated = false;
    document.body.classList.add("is-player-fullscreen");
    document.body.classList.remove("is-player-rotated");
    syncFullscreenUI();
  }

  function exitPseudoFullscreen() {
    if (!state.isPseudoFullscreen && !state.isPlayerRotated) return;
    state.isPseudoFullscreen = false;
    state.isPlayerRotated = false;
    document.body.classList.remove("is-player-fullscreen", "is-player-rotated");
    syncFullscreenUI();
  }

  function exitPlayerFullscreen() {
    if (isNativeFullscreen()) {
      const exitFn = document.exitFullscreen || document.webkitExitFullscreen;
      if (typeof exitFn === "function") {
        try { Promise.resolve(exitFn.call(document)).catch(() => {}); } catch (_) {}
      }
      try { screen.orientation?.unlock?.(); } catch (_) {}
    }
    exitPseudoFullscreen();
    syncFullscreenUI();
  }

  function togglePlayerFullscreen() {
    if (isAnyPlayerFullscreen()) {
      exitPlayerFullscreen();
      return;
    }
    const col = document.querySelector(".player-column");
    if (!col) return;
    // On mobile phones (<=680px), CSS Pseudo-Fullscreen works 100% reliably across iOS Safari,
    // Chrome iOS, Telegram/in-app WebViews, and Android (with instant 90° rotate even when orientation lock is on!).
    const isMobileViewport = window.innerWidth <= 680;
    const reqFs = !isMobileViewport && (col.requestFullscreen || col.webkitRequestFullscreen);
    if (typeof reqFs === "function") {
      try {
        const res = reqFs.call(col);
        if (res && typeof res.then === "function") {
          res
            .then(() => {
              if (!isNativeFullscreen()) {
                enterPseudoFullscreen();
                return;
              }
              syncFullscreenUI();
            })
            .catch(() => enterPseudoFullscreen());
        } else {
          setTimeout(() => {
            if (!isNativeFullscreen()) enterPseudoFullscreen();
            else syncFullscreenUI();
          }, 100);
        }
        return;
      } catch (_) {
        enterPseudoFullscreen();
        return;
      }
    }
    enterPseudoFullscreen();
  }

  function toggleRotateFullscreen() {
    if (!state.isPseudoFullscreen) return;
    state.isPlayerRotated = !state.isPlayerRotated;
    document.body.classList.toggle("is-player-rotated", state.isPlayerRotated);
    syncFullscreenUI();
  }

  // ---- Dynamic Mobile Sticky Offsets (auto-tracks topbar + tabs height across A/A+/A++) ----
  function syncMobileStickyOffsets() {
    const topbar = document.querySelector(".topbar");
    const tabsWrap = $("resultTabsStickyWrap");
    const topH = topbar ? Math.round(topbar.getBoundingClientRect().height) : 54;
    const tabsH = tabsWrap && tabsWrap.offsetParent !== null ? Math.round(tabsWrap.getBoundingClientRect().height) : 48;
    const safeTop = Math.max(44, topH);
    const safeTabsBottom = safeTop + Math.max(36, tabsH);
    document.documentElement.style.setProperty("--mob-topbar-h", `${safeTop}px`);
    document.documentElement.style.setProperty("--mob-tabs-bottom", `${safeTabsBottom}px`);
  }

  // ---- Unified Workspace Stage & Slide-Over Drawer (Home <-> Generating <-> Results) ----
  function setWorkspaceStage(stage) {
    const next = stage === "generating" || stage === "results" ? stage : "home";
    if (next !== "results" && isAnyPlayerFullscreen()) exitPlayerFullscreen();
    state.workspaceStage = next;
    document.body.dataset.stage = next;
    const ws = $("studioWorkspace");
    if (ws) ws.dataset.stage = next;
    $("generationProgressStage")?.classList.toggle("hidden", next !== "generating");
    $("resultsContentWrap")?.classList.toggle("hidden", next !== "results");
    $("resultsTopNav")?.classList.toggle("hidden", next !== "results");
    if (next === "home" || next === "generating") {
      closeDrawer();
    }
    requestAnimationFrame(syncMobileStickyOffsets);
  }

  function setDrawerTab(tab = "input") {
    const nextTab = tab === "history" ? "history" : "input";
    state.drawerTab = nextTab;
    document.querySelectorAll(".drawer-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.drawerTab === nextTab);
    });
    $("panel-input")?.classList.toggle("active", nextTab === "input");
    $("panel-history")?.classList.toggle("active", nextTab === "history");
    if (nextTab === "history") refreshHistory();
  }

  function openDrawer(tab = "input") {
    state.drawerOpen = true;
    setDrawerTab(tab);
    $("studioWorkspace")?.classList.add("drawer-open");
    $("drawerBackdrop")?.classList.remove("hidden");
  }

  function closeDrawer() {
    state.drawerOpen = false;
    $("studioWorkspace")?.classList.remove("drawer-open");
    $("drawerBackdrop")?.classList.add("hidden");
    if (state.workspaceStage === "home") {
      setDrawerTab("input");
    }
  }

  // ---- Unified Accessibility & Text Scale (Site + Canvas Subtitles + Mobile Caption Bar) ----
  function applyTextScale(scaleKey) {
    const key = TEXT_SCALES[scaleKey] ? scaleKey : "m";
    const cfg = TEXT_SCALES[key];
    state.textScale = key;
    try { localStorage.setItem("lai_v4_text_scale", key); } catch (_) {}
    document.documentElement.style.setProperty("--font-scale", cfg.fontScale);
    document.documentElement.style.setProperty("--mobile-cap-size", cfg.mobileCap);
    document.querySelectorAll("[data-text-scale]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.textScale === key);
    });
    document.querySelectorAll("[data-mobile-scale]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mobileScale === key);
    });
    const cycleBtn = $("btnMobileTextCycle");
    if (cycleBtn) cycleBtn.textContent = cfg.label;
    if (state.motionEngine) state.motionEngine.setSubtitleScale(key);
    requestAnimationFrame(syncMobileStickyOffsets);
  }

  function applyContrast(on) {
    document.body.classList.toggle("high-contrast", Boolean(on));
    $("btnContrast")?.classList.toggle("active", Boolean(on));
    $("btnMobileContrast")?.classList.toggle("active", Boolean(on));
    if (state.motionEngine) {
      state.motionEngine.highContrast = Boolean(on);
      state.motionEngine.renderFrame(state.motionEngine.currentTime);
    }
    if (state.currentPkg) renderFullWidthMindMap(state.currentPkg, { preserveView: true });
  }

  function applyReducedMotion(on, withToast = false) {
    state.reducedMotion = Boolean(on);
    try { localStorage.setItem("lai_v3_reduced_motion", state.reducedMotion ? "1" : "0"); } catch (_) {}
    document.body.classList.toggle("reduced-motion", state.reducedMotion);
    $("btnReducedMotion")?.classList.toggle("active", state.reducedMotion);
    $("btnMobileReducedMotion")?.classList.toggle("active", state.reducedMotion);
    if (state.motionEngine) state.motionEngine.setReducedMotion(state.reducedMotion);
    if (withToast) {
      showToast(
        state.reducedMotion ? "Спокойный режим включён (декоративные анимации отключены)." : "Плавные анимации включены.",
        "info",
        2400
      );
    }
  }

  function syncSoundButtonUI() {
    const enabled = Boolean(state.motionEngine?.ttsEnabled);
    const scenes = state.motionEngine?.scenes || [];
    const loadedCnt = scenes.filter((sc) => sc.audioBuffer).length;
    const totalCnt = scenes.length;
    const active = enabled;
    $("soundOnSvg")?.classList.toggle("hidden", !active);
    $("soundOffSvg")?.classList.toggle("hidden", active);
    $("btnToggleTts")?.classList.toggle("is-muted", !active);
    if ($("btnToggleTtsLabel")) {
      if (!active) {
        $("btnToggleTtsLabel").textContent = "Без звука";
      } else if (state.audioBackfillRunning && totalCnt > 0 && loadedCnt < totalCnt) {
        $("btnToggleTtsLabel").textContent = `Звук ${loadedCnt}/${totalCnt}`;
      } else {
        $("btnToggleTtsLabel").textContent = "Звук";
      }
    }
  }

  // ---- History Management ----
  async function refreshHistory() {
    try {
      const { ok, data } = await apiJson("/api/lectures");
      if (ok && Array.isArray(data.lectures)) {
        state.history = data.lectures;
      }
    } catch (_) {}
    renderHistoryList();
  }

  function renderHistoryList() {
    const countStr = String(state.history.length);
    if ($("historyCountLabel")) $("historyCountLabel").textContent = countStr;
    if ($("homeHistoryCount")) $("homeHistoryCount").textContent = countStr;
    if ($("menuHistoryCount")) $("menuHistoryCount").textContent = countStr;
    const listEl = $("historyList");
    if (!listEl) return;
    if (!state.history.length) {
      listEl.innerHTML = `<div class="history-info">Пока нет сохранённых лекций. Создайте первый учебный пакет.</div>`;
      return;
    }
    listEl.innerHTML = state.history
      .map((item) => {
        const dt = item.createdAt ? new Date(item.createdAt).toLocaleDateString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
        return `
        <div class="history-card">
          <div class="history-card-title">${escapeHtml(item.courseTitle)}</div>
          <div class="history-card-meta">${escapeHtml(dt)} · ${escapeHtml((item.outputLang || "ru").toUpperCase())}</div>
          <div class="history-card-actions">
            <button type="button" class="btn-primary-pill btn-sm-pill" data-open-lec="${escapeHtml(item.id)}" style="height:28px;font-size:0.75rem;padding:0 12px;">Открыть</button>
            <button type="button" class="btn-outline-sm" data-del-lec="${escapeHtml(item.id)}" style="height:28px;font-size:0.75rem;">Удалить</button>
          </div>
        </div>`;
      })
      .join("");

    listEl.querySelectorAll("[data-open-lec]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-open-lec");
        const { ok, data } = await apiJson(`/api/lectures/${encodeURIComponent(id)}`);
        if (!ok || !data.lecture) {
          showToast("Не удалось открыть лекцию.", "error");
          return;
        }
        closeDrawer();
        data.lecture.lectureId = data.lecture.lectureId || id;
        await displayPackageWithAudio(data.lecture, true);
        showToast("Лекция открыта из истории (0 кредитов).", "success");
      });
    });

    listEl.querySelectorAll("[data-del-lec]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-del-lec");
        await apiJson(`/api/lectures/${encodeURIComponent(id)}`, { method: "DELETE" });
        refreshHistory();
      });
    });
  }

  // ---- Progress Screen Helpers ----
  function setGenProgress(pct, title, sub, activeStep) {
    setWorkspaceStage("generating");

    if ($("genPercentValue")) $("genPercentValue").textContent = `${Math.round(pct)}%`;
    if ($("genProgressBarFill")) $("genProgressBarFill").style.width = `${Math.round(pct)}%`;
    if ($("genProgressAria")) $("genProgressAria").setAttribute("aria-valuenow", String(Math.round(pct)));
    if ($("genEtaLabel")) $("genEtaLabel").textContent = pct >= 100 ? "Готово" : `Шаг ${activeStep} из 4`;
    if (title && $("genStageTitle")) $("genStageTitle").textContent = title;
    if (sub && $("genStageSub")) $("genStageSub").textContent = sub;

    document.querySelectorAll(".gen-step").forEach((el) => {
      const s = Number(el.dataset.genStep);
      el.classList.toggle("is-done", s < activeStep);
      el.classList.toggle("is-active", s === activeStep);
    });
  }

  // ---- Main Generation Pipeline (5-Skill DHH Pipeline + Skill-05 SVG + Single-Voice TTS Backfill) ----
  async function runGeneration() {
    if (state.isRunning) return;
    const courseTitle = ($("courseTitleInput")?.value || "").trim();
    const lectureText = ($("lectureTextInput")?.value || "").trim();
    const glossaryText = ($("glossaryInput")?.value || "").trim();

    if (lectureText.length < 30) {
      showToast("Добавьте текст лекции (минимум 30 символов) или загрузите файл.", "error");
      return;
    }

    closeDrawer();
    state.isRunning = true;
    state.abortCtrl = new AbortController();
    const runBtn = $("btnRunPipeline");
    const runBtnLabel = runBtn?.querySelector("span");
    if (runBtn) runBtn.disabled = true;
    if (runBtnLabel) runBtnLabel.textContent = "Создаём...";

    let progressTick = null;
    try {
      let curPct = 8;
      setGenProgress(curPct, "Анализируем материалы и термины...", "Скил 1 выделяет структуру и понятные DHH-определения, затем собираются конспект, Mind Map, 2D-сцены и тест.", 1);

      progressTick = setInterval(() => {
        curPct = Math.min(68, curPct + 4);
        const step = curPct < 24 ? 1 : curPct < 46 ? 2 : 3;
        const msg = step === 1
          ? "Анализируем материалы и термины..."
          : step === 2
            ? "Создаём структурный конспект, Mind Map и тест..."
            : "Пишем DHH-сценарий и рисуем уникальные SVG-сцены...";
        setGenProgress(curPct, msg, null, step);
      }, 950);

      const { ok, status, data } = await apiJson("/api/generate", {
        method: "POST",
        signal: state.abortCtrl.signal,
        body: JSON.stringify({
          courseTitle,
          lectureText,
          glossaryText,
          outputLang: state.outputLang,
        }),
      });
      clearInterval(progressTick);

      if (!ok) {
        setWorkspaceStage(state.currentPkg ? "results" : "home");

        if (status === 402 && data.loginRequired) {
          showToast(data.error || "Бесплатный лимит исчерпан. Войдите в аккаунт.", "error", 5000);
          openAuthModal("register", data.error);
          return;
        }
        if (status === 402 && data.needsTopup) {
          showToast(data.error || "Генерации закончились — выберите пакет.", "error", 5000);
          openBillingModal();
          return;
        }
        showToast(data.error || "Ошибка при генерации.", "error", 5000);
        return;
      }

      if (data.quota) {
        if (data.quota.authenticated && state.user) {
          state.user.credits = data.quota.credits;
        } else if (data.quota.guestQuota) {
          state.guestQuota = data.quota.guestQuota;
        }
        renderAuthUI();
      }

      const pkg = data.package;
      await displayPackageWithAudio(pkg, false);
      refreshHistory();
    } catch (err) {
      clearInterval(progressTick);
      if (err?.name === "AbortError") {
        showToast("Генерация отменена.", "info");
      } else {
        showToast(`Сбой сети: ${err.message || err}`, "error");
      }
      setWorkspaceStage(state.currentPkg ? "results" : "home");
    } finally {
      state.isRunning = false;
      if (runBtn) runBtn.disabled = false;
      if (runBtnLabel) runBtnLabel.textContent = "Создать";
    }
  }

  async function fetchSingleSceneTts(idx, sc, lang, providerLock, token, timeoutMs = 26000) {
    if (!sc || token !== state.audioSessionToken) return false;
    if (state.motionEngine?.scenes?.[idx]?.audioBuffer) return true;
    const flightKey = `${token}:${idx}`;
    if (state.sceneAudioInFlight.has(flightKey)) return false;
    state.sceneAudioInFlight.add(flightKey);
    const text = sc.narration || (sc.beats || []).join(" ");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch("/api/tts", {
        method: "POST",
        credentials: "same-origin",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          beats: sc.beats || [],
          lang,
          provider: providerLock || "edge_neural",
        }),
      });
      if (!res.ok || token !== state.audioSessionToken) return false;
      const buf = await res.arrayBuffer();
      if (token !== state.audioSessionToken) return false;
      const timingsObj = decodeBase64Utf8Json(res.headers.get("X-TTS-Timings"));
      const prov = res.headers.get("X-TTS-Provider") || providerLock || "edge_neural";
      const okLoaded = await state.motionEngine.loadSingleSceneAudio(idx, buf, {
        provider: prov,
        beats: Array.isArray(timingsObj?.beats) ? timingsObj.beats : null,
      });
      if (okLoaded && token === state.audioSessionToken) {
        renderChapterDots();
        syncSoundButtonUI();
      }
      return okLoaded;
    } catch (err) {
      if (err?.name !== "AbortError") console.warn("TTS single fetch failed for scene", idx, err);
      return false;
    } finally {
      clearTimeout(timer);
      state.sceneAudioInFlight.delete(flightKey);
    }
  }

  async function runBackgroundAudioBackfill(scenes, lang, providerLock, token) {
    if (token !== state.audioSessionToken) return;
    const getMissing = () =>
      scenes.map((_, idx) => idx).filter((idx) => !state.motionEngine?.scenes?.[idx]?.audioBuffer);
    if (!getMissing().length) {
      state.audioBackfillRunning = false;
      syncSoundButtonUI();
      return;
    }
    state.audioBackfillRunning = true;
    syncSoundButtonUI();
    try {
      const roundDelays = [0, 2600, 4500];
      for (let round = 0; round < roundDelays.length; round++) {
        const missing = getMissing();
        if (!missing.length || token !== state.audioSessionToken) break;
        if (roundDelays[round] > 0) {
          await new Promise((r) => setTimeout(r, roundDelays[round]));
          if (token !== state.audioSessionToken) break;
        }
        for (const idx of missing) {
          if (token !== state.audioSessionToken) break;
          if (state.motionEngine?.scenes?.[idx]?.audioBuffer) continue;
          await fetchSingleSceneTts(idx, scenes[idx], lang, providerLock, token, 26000);
          if (token !== state.audioSessionToken) break;
          await new Promise((r) => setTimeout(r, 750));
        }
      }
    } finally {
      if (token === state.audioSessionToken) {
        state.audioBackfillRunning = false;
        syncSoundButtonUI();
      }
    }
  }

  async function displayPackageWithAudio(pkg, fromHistory = false) {
    state.currentPkg = pkg;
    const audioToken = ++state.audioSessionToken;
    state.sceneAudioInFlight.clear();
    state.audioBackfillRunning = false;

    const scenes = Array.isArray(pkg.scenes) ? pkg.scenes : [];
    const lang = pkg.outputLang || state.outputLang || "ru";
    if (state.motionEngine) state.motionEngine.outputLang = lang;

    // Hydrate composer drawer inputs when opening from History so user can edit & regenerate immediately
    if (fromHistory) {
      if ($("courseTitleInput")) $("courseTitleInput").value = pkg.courseTitle || "";
      if ($("lectureTextInput") && pkg.originalText) $("lectureTextInput").value = pkg.originalText;
      state.outputLang = lang;
      document.querySelectorAll("#outputLangSwitch .btn-lang").forEach((b) => {
        b.classList.toggle("active", b.dataset.lang === lang);
      });
    }

    let lockProv = "edge_neural";
    let needBgBackfill = false;

    // Single-Voice TTS Batch + fast Scene-0 guard + non-blocking background backfill for any dropped scene!
    if (!state.deafFirstMode && scenes.length) {
      setGenProgress(
        fromHistory ? 48 : 74,
        "Озвучиваем все сцены единым голосом...",
        "Синтезируем студийную озвучку и тайминги субтитров для каждой сцены.",
        4
      );
      state.motionEngine.setScenes(scenes, pkg.courseTitle);
      try {
        const ttsPayload = scenes.map((sc) => ({
          text: sc.narration || (sc.beats || []).join(" "),
          beats: sc.beats || [],
        }));
        const { ok, data } = await apiJson("/api/tts/batch", {
          method: "POST",
          signal: state.abortCtrl?.signal,
          body: JSON.stringify({ scenes: ttsPayload, lang }),
        });
        if (ok && Array.isArray(data.scenes)) {
          await state.motionEngine.loadBatchAudio(data.scenes);
          const firstProv = (data.scenes.find((s) => s && s.ok && s.provider)?.provider || "");
          lockProv = firstProv.startsWith("gemini") ? "" : "edge_neural";
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        console.warn("TTS batch network/timeout fallback -> switching to per-scene recovery:", err);
      }

      // Guarantee Scene 0 gets one quick foreground shot if batch missed it, then unlock player immediately!
      if (!state.motionEngine.scenes[0]?.audioBuffer) {
        setGenProgress(88, "Завершаем озвучку первой сцены...", "Остальные сцены догрузятся в фоне без задержки.", 4);
        await fetchSingleSceneTts(0, scenes[0], lang, lockProv, audioToken, 20000);
      }
      const missingCount = scenes.filter((_, i) => !state.motionEngine.scenes[i]?.audioBuffer).length;
      needBgBackfill = missingCount > 0;
      state.motionEngine.setTtsEnabled(true);
    } else {
      state.motionEngine.setScenes(scenes, pkg.courseTitle);
      state.motionEngine.setTtsEnabled(false);
    }

    syncSoundButtonUI();
    setGenProgress(100, "Готово!", "Открываем учебный пакет...", 4);
    renderPackageUI(pkg);
    setWorkspaceStage("results");

    if (needBgBackfill && !state.deafFirstMode) {
      const readyNow = scenes.length - scenes.filter((_, i) => !state.motionEngine.scenes[i]?.audioBuffer).length;
      showToast(`Озвучено ${readyNow} из ${scenes.length} сцен — догружаем остальные в фоне…`, "info", 3200);
      runBackgroundAudioBackfill(scenes, lang, lockProv, audioToken);
    }
  }

  // ---- Render Complete Package (Spotless Full-Canvas Header — ZERO pills or technical noise!) ----
  function renderPackageUI(pkg) {
    const titleEl = $("sec2-title");
    if (titleEl) {
      titleEl.textContent = pkg.courseTitle || "Учебный пакет";
      titleEl.title = pkg.courseTitle || "Учебный пакет";
    }
    renderChapterDots();
    renderNotesAndGlossary(pkg);
    renderFullWidthMindMap(pkg);
    renderQuiz(pkg);
    updateResultTabSlider();
  }

  function updateResultTabSlider() {
    const slider = $("resultTabSlider");
    const tabs = Array.from(document.querySelectorAll("#resultTabsBar .result-tab"));
    if (!slider || !tabs.length) return;
    const activeIdx = Math.max(0, tabs.findIndex((t) => t.classList.contains("active")));
    slider.style.transform = `translateX(${activeIdx * 100}%)`;
  }

  function renderChapterDots() {
    const layer = $("chapterDotsLayer");
    if (!layer || !state.motionEngine) return;
    const marks = state.motionEngine.getChapterMarks();
    layer.innerHTML = marks
      .map((m) => `<button type="button" class="chapter-dot" style="left:${m.pct.toFixed(2)}%;" title="${escapeHtml(m.title)}" data-jump-sec="${m.startSec}"></button>`)
      .join("");
    layer.querySelectorAll(".chapter-dot").forEach((dot) => {
      dot.addEventListener("click", (e) => {
        e.stopPropagation();
        state.motionEngine.seekTo(Number(dot.getAttribute("data-jump-sec")) || 0);
      });
    });
  }

  // ---- TAB 2: Structured Notes (TL;DR -> Sections -> Exam Cheat Sheet, ZERO 'Пример из жизни') ----
  function renderNotesAndGlossary(pkg) {
    const notesEl = $("notesContent");
    const glossEl = $("glossaryCardsContainer");
    const glossary = pkg.glossary || [];
    const notes = pkg.notes || { tldr: "", sections: [], examChecklist: [] };

    const highlightTerms = (rawText) => {
      const text = String(rawText || "");
      const entries = glossary
        .map((g) => ({ id: g.id, base: String(g.term || "").trim() }))
        .filter((t) => t.base.length >= 3)
        .sort((a, b) => b.base.length - a.base.length);
      if (!entries.length) return escapeHtml(text);
      const pattern = entries.map((t) => t.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
      const rx = new RegExp(`(${pattern})`, "gi");
      let out = "";
      let last = 0;
      for (const m of text.matchAll(rx)) {
        out += escapeHtml(text.slice(last, m.index));
        const low = m[0].toLowerCase();
        const found = entries.find((e) => e.base.toLowerCase() === low);
        out += found
          ? `<span class="term-highlight" data-term-id="${escapeHtml(found.id)}">${escapeHtml(m[0])}</span>`
          : escapeHtml(m[0]);
        last = m.index + m[0].length;
      }
      out += escapeHtml(text.slice(last));
      return out;
    };

    const notesGrid = $("notesGrid");
    if (notesGrid) {
      notesGrid.dataset.notesMobileView = state.notesMode === "cards" && window.innerWidth <= 680 ? "cards" : "notes";
    }
    document.querySelectorAll(".btn-notes-mode").forEach((b) => {
      b.classList.toggle("active", b.dataset.notesMode === state.notesMode);
    });

    if (state.notesMode === "original") {
      notesEl.innerHTML = `<article class="note-block"><h3>Исходный текст лекции</h3><div class="note-summary-text mt-10" style="white-space:pre-wrap;">${escapeHtml(pkg.originalText || "")}</div></article>`;
    } else {
      const tldrHtml = notes.tldr
        ? `<div class="notes-tldr-card">
             <span class="notes-tldr-kicker">Краткое резюме лекции</span>
             <p>${highlightTerms(notes.tldr)}</p>
           </div>`
        : "";

      const secsHtml = (notes.sections || [])
        .map((sec, idx) => {
          const noteKey = `${pkg.lectureId || "lec"}_${sec.id || idx}`;
          const savedNote = state.personalNotes[noteKey] || "";
          const secTerms = (sec.termIds || [])
            .map((tid) => glossary.find((g) => g.id === tid))
            .filter(Boolean);

          return `
          <article class="note-block">
            <div class="note-block-header">
              <h3>${escapeHtml(sec.title)}</h3>
              <button type="button" class="btn-jump-scene no-print" data-goto-scene="${sec.linkedSceneIndex ?? idx}">Смотреть в видео</button>
            </div>
            <div class="note-summary-text">${highlightTerms(sec.summary)}</div>
            ${
              sec.keyPoints && sec.keyPoints.length
                ? `<div class="note-keypoints-box">
                     <span class="note-card-kicker">Ключевые тезисы и правила</span>
                     <ul class="note-bullets-list">${sec.keyPoints.map((kp) => `<li>${highlightTerms(kp)}</li>`).join("")}</ul>
                   </div>`
                : ""
            }
            ${
              secTerms.length
                ? `<div class="note-terms-row">${secTerms
                    .map((t) => `<button type="button" class="note-term-chip" data-term-id="${escapeHtml(t.id)}"><strong>${escapeHtml(t.term)}</strong></button>`)
                    .join("")}</div>`
                : ""
            }
            <input type="text" class="personal-note-input no-print" data-note-key="${escapeHtml(noteKey)}" value="${escapeHtml(savedNote)}" placeholder="Добавить личную заметку к разделу..." />
          </article>`;
        })
        .join("");

      const checklistHtml = notes.examChecklist && notes.examChecklist.length
        ? `<div class="exam-checklist-card">
             <h4>Шпаргалка к экзамену</h4>
             <ul class="exam-checklist-list">
               ${notes.examChecklist.map((c) => `<li><span class="exam-check-dot">✓</span><span>${highlightTerms(c)}</span></li>`).join("")}
             </ul>
           </div>`
        : "";

      notesEl.innerHTML = tldrHtml + secsHtml + checklistHtml;
    }

    const secCount = (notes.sections || []).length;
    if ($("notesMetaHint")) {
      $("notesMetaHint").textContent = `${secCount} разд. · ${glossary.length} терм.`;
    }
    if ($("glossaryCountBadge")) {
      $("glossaryCountBadge").textContent = String(glossary.length);
    }

    renderGlossaryList(pkg);
    renderFlashcards(pkg);

    notesEl.querySelectorAll("[data-goto-scene]").forEach((btn) => {
      btn.addEventListener("click", () => jumpToVideoScene(Number(btn.dataset.gotoScene) || 0));
    });
    notesEl.querySelectorAll("[data-term-id]").forEach((el) => {
      el.addEventListener("click", () => {
        const termObj = glossary.find((g) => g.id === el.dataset.termId);
        if (termObj) openTermPopover(termObj);
      });
    });
    notesEl.querySelectorAll(".personal-note-input").forEach((inp) => {
      inp.addEventListener("input", () => {
        state.personalNotes[inp.dataset.noteKey] = inp.value;
        try { localStorage.setItem("lai_v2_pnotes", JSON.stringify(state.personalNotes)); } catch (_) {}
      });
    });
  }

  function renderGlossaryList(pkg) {
    const glossEl = $("glossaryCardsContainer");
    const glossary = pkg?.glossary || [];
    if (!glossEl) return;
    const q = state.glossaryQuery.trim().toLowerCase();
    const filtered = q
      ? glossary.filter((g) => g.term.toLowerCase().includes(q) || g.plain.toLowerCase().includes(q))
      : glossary;

    glossEl.innerHTML = filtered.length
      ? filtered
          .map(
            (g) => `
          <div class="glossary-card" data-term-id="${escapeHtml(g.id)}">
            <div class="glossary-term-name">${escapeHtml(g.term)}</div>
            <div class="glossary-plain">${escapeHtml(g.plain)}</div>
          </div>`
          )
          .join("")
      : `<div style="padding:10px;font-size:0.82rem;color:var(--text-muted);">Термины не найдены.</div>`;

    glossEl.querySelectorAll("[data-term-id]").forEach((el) => {
      el.addEventListener("click", () => {
        const termObj = glossary.find((g) => g.id === el.dataset.termId);
        if (termObj) openTermPopover(termObj);
      });
    });
  }

  function renderFlashcards(pkg) {
    const stage = $("flashcardStage");
    const listEl = $("glossaryCardsContainer");
    const searchEl = $("glossarySearchInput");
    const btn = $("btnToggleFlashcards");
    const glossary = pkg?.glossary || [];
    if (!stage || !glossary.length) return;

    stage.classList.toggle("hidden", !state.flashcardsOpen);
    listEl?.classList.toggle("hidden", state.flashcardsOpen);
    searchEl?.classList.toggle("hidden", state.flashcardsOpen);
    if (btn) btn.textContent = state.flashcardsOpen ? "Список" : "Карточки";
    if (!state.flashcardsOpen) return;

    const total = glossary.length;
    const idx = ((state.flashcardIdx % total) + total) % total;
    const item = glossary[idx];
    const flip = state.flashcardFlipped;

    stage.innerHTML = `
      <div class="flashcard-face" id="fcFace">
        <span class="step-badge">${flip ? "ОПРЕДЕЛЕНИЕ" : `КАРТОЧКА ${idx + 1} / ${total}`}</span>
        ${
          flip
            ? `<div style="font-weight:700;font-size:0.94rem;margin-top:8px;">${escapeHtml(item.plain)}</div>
               <div style="font-size:0.8rem;color:var(--text-muted);margin-top:6px;">${escapeHtml(item.academic)}</div>`
            : `<div style="font-family:var(--font-display);font-weight:800;font-size:1.12rem;color:var(--primary);margin-top:10px;">${escapeHtml(item.term)}</div>
               <div style="font-size:0.78rem;color:var(--text-muted);margin-top:4px;">Нажмите, чтобы перевернуть</div>`
        }
      </div>
      <div class="flashcard-controls">
        <button type="button" class="btn-outline-sm" id="btnFcPrev">←</button>
        <button type="button" class="btn-primary-pill btn-sm-pill" id="btnFcFlip" style="height:32px;">${flip ? "Термин" : "Ответ"}</button>
        <button type="button" class="btn-outline-sm" id="btnFcNext">→</button>
      </div>`;

    const doFlip = () => { state.flashcardFlipped = !state.flashcardFlipped; renderFlashcards(pkg); };
    $("fcFace")?.addEventListener("click", doFlip);
    $("btnFcFlip")?.addEventListener("click", doFlip);
    $("btnFcPrev")?.addEventListener("click", () => { state.flashcardIdx--; state.flashcardFlipped = false; renderFlashcards(pkg); });
    $("btnFcNext")?.addEventListener("click", () => { state.flashcardIdx++; state.flashcardFlipped = false; renderFlashcards(pkg); });
  }

  function openTermPopover(termObj) {
    if ($("popoverTermTitle")) $("popoverTermTitle").textContent = termObj.term || "";
    if ($("popoverPlainText")) $("popoverPlainText").textContent = termObj.plain || "";
    if ($("popoverAcademicText")) $("popoverAcademicText").textContent = termObj.academic || termObj.plain || "";
    $("termPopover")?.classList.remove("hidden");
    $("termPopoverBackdrop")?.classList.remove("hidden");
  }

  function closeTermPopover() {
    $("termPopover")?.classList.add("hidden");
    $("termPopoverBackdrop")?.classList.add("hidden");
  }

  // ---- TAB 3: Mind Map v5.2 (True CSS-Pixel Camera, Cursor/Center zoomAt, 2-Finger Pinch, Mobile Tree Mode) ----
  function setMindMapMobileMode(mode) {
    const next = mode === "map" ? "map" : "tree";
    state.mmMobileMode = next;
    const stage = $("mindmapStageFull");
    if (stage) stage.dataset.mmMobileMode = next;
    document.querySelectorAll("#mmMobileModeSwitch .btn-mm-mode").forEach((b) => {
      const active = b.dataset.mmMode === next;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (next === "map") {
      requestAnimationFrame(() => state._mmOnShow?.());
    }
  }

  function renderMindMapMobileTree(pkg, mm, branches, branchColors) {
    const treeEl = $("mindmapTreeContainer");
    if (!treeEl) return;
    const scenesLen = pkg.scenes?.length || 1;
    const rootHtml = `
      <div class="mm-tree-root">
        <span class="mm-tree-root-kicker">Главная тема</span>
        <h3>${escapeHtml(mm.centralTopic || pkg.courseTitle || "Конспект лекции")}</h3>
        ${mm.centralSummary ? `<p>${escapeHtml(mm.centralSummary)}</p>` : ""}
      </div>`;

    const branchesHtml = branches
      .map((br, origIdx) => {
        const pal = branchColors[origIdx % branchColors.length];
        const sceneIdx = Math.min(scenesLen - 1, origIdx);
        const kids = (br.children || []).slice(0, 4);
        const kidsHtml = kids
          .map(
            (ch) => `
            <div class="mm-tree-child">
              <button type="button" class="mm-tree-child-btn" aria-expanded="false">
                <span>${escapeHtml(ch.label || "")}</span>
                <svg class="mm-tree-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
              </button>
              <div class="mm-tree-child-detail">
                <div>${escapeHtml(ch.detail || br.summary || "Ключевое понятие этого раздела.")}</div>
                <button type="button" class="btn-jump-scene mt-8" data-mm-jump-scene="${sceneIdx}">▶ К сцене видео ${sceneIdx + 1}</button>
              </div>
            </div>`
          )
          .join("");

        return `
          <div class="mm-tree-branch is-open" style="--branch-accent:${pal.stroke};">
            <button type="button" class="mm-tree-branch-head" aria-expanded="true">
              <div class="mm-tree-branch-title-wrap">
                <div class="mm-tree-branch-title">${escapeHtml(br.label || "")}</div>
              </div>
              <div class="mm-tree-branch-meta">
                ${kids.length ? `<span class="mm-tree-count">${kids.length}</span>` : ""}
                <svg class="mm-tree-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
              </div>
            </button>
            <div class="mm-tree-branch-body">
              ${br.summary ? `<p class="mm-tree-branch-summary">${escapeHtml(br.summary)}</p>` : ""}
              <div class="mm-tree-branch-actions">
                <button type="button" class="btn-jump-scene" data-mm-jump-scene="${sceneIdx}">▶ К сцене видео ${sceneIdx + 1}</button>
              </div>
              ${kidsHtml ? `<div class="mm-tree-children">${kidsHtml}</div>` : ""}
            </div>
          </div>`;
      })
      .join("");

    treeEl.innerHTML = `${rootHtml}<div class="mm-tree-branches">${branchesHtml}</div>`;

    treeEl.querySelectorAll(".mm-tree-branch-head").forEach((btn) => {
      btn.addEventListener("click", () => {
        const card = btn.closest(".mm-tree-branch");
        if (!card) return;
        const open = card.classList.toggle("is-open");
        btn.setAttribute("aria-expanded", open ? "true" : "false");
      });
    });
    treeEl.querySelectorAll(".mm-tree-child-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = btn.closest(".mm-tree-child");
        if (!item) return;
        const open = item.classList.toggle("is-open");
        btn.setAttribute("aria-expanded", open ? "true" : "false");
      });
    });
    treeEl.querySelectorAll("[data-mm-jump-scene]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        jumpToVideoScene(Number(btn.dataset.mmJumpScene) || 0);
      });
    });
  }

  function renderFullWidthMindMap(pkg, { preserveView = false } = {}) {
    const container = $("mindmapContainer");
    const floatCard = $("mindmapFloatingCard");
    if (!container) return;
    if (state._mmResizeObs) {
      try { state._mmResizeObs.disconnect(); } catch (_) {}
      state._mmResizeObs = null;
    }
    const prevCam = preserveView && state.mmCam ? { ...state.mmCam } : null;
    if (!preserveView) floatCard?.classList.add("hidden");

    const mm = pkg.mindMap || { centralTopic: pkg.courseTitle, centralSummary: "", branches: [] };
    const branches = (mm.branches || []).slice(0, 6);
    const isHC = document.body.classList.contains("high-contrast");

    const branchColors = isHC
      ? [
          { fill: "#18181B", stroke: "#FB7185", text: "#FFFFFF", link: "#FB7185", childFill: "#09090B" },
          { fill: "#18181B", stroke: "#2DD4BF", text: "#FFFFFF", link: "#2DD4BF", childFill: "#09090B" },
          { fill: "#18181B", stroke: "#FDE047", text: "#FFFFFF", link: "#FDE047", childFill: "#09090B" },
        ]
      : [
          { fill: "#FDF2F4", stroke: "#7A1C33", text: "#16181D", link: "#B83353", childFill: "#FFFFFF" },
          { fill: "#EFF7F6", stroke: "#0F766E", text: "#16181D", link: "#0F766E", childFill: "#FFFFFF" },
          { fill: "#F4F5F8", stroke: "#3F4654", text: "#16181D", link: "#646E82", childFill: "#FFFFFF" },
        ];

    // Always render Mobile Interactive Tree alongside vector SVG (CSS hides Tree strictly on desktop >680px)
    renderMindMapMobileTree(pkg, mm, branches, branchColors);
    setMindMapMobileMode(preserveView ? state.mmMobileMode : "tree");

    const measure = document.createElement("canvas").getContext("2d");
    const wrap = (txt, maxW, font, maxL = 2) => {
      measure.font = font;
      const words = String(txt || "").trim().split(/\s+/);
      const lines = [];
      let cur = "";
      let overflow = false;
      for (const w of words) {
        const test = cur ? `${cur} ${w}` : w;
        if (measure.measureText(test).width <= maxW) {
          cur = test;
        } else {
          if (cur) lines.push(cur);
          if (lines.length >= maxL) { overflow = true; cur = ""; break; }
          cur = w;
        }
      }
      if (cur && lines.length < maxL) lines.push(cur);
      if (overflow && lines.length) {
        let last = lines[lines.length - 1];
        while (last.length > 4 && measure.measureText(last + "…").width > maxW) last = last.slice(0, -1);
        lines[lines.length - 1] = last.replace(/[.,;:\-–—]+$/, "") + "…";
      }
      return lines;
    };

    // Preserve original branch index so left-side branches map to their true sceneIdx & color!
    const indexed = branches.map((b, origIdx) => ({ ...b, _origIdx: origIdx }));
    const rightB = indexed.filter((b) => b._origIdx % 2 === 0);
    const leftB = indexed.filter((b) => b._origIdx % 2 === 1);
    const slotH = (b) => Math.max(96, (b.children?.length || 1) * 64 + 30);
    const sumH = (arr) => arr.reduce((a, b) => a + slotH(b), 0) + Math.max(0, arr.length - 1) * 22;

    const W = 1360;
    const H = Math.max(600, Math.max(sumH(leftB), sumH(rightB)) + 100);
    const cx = W / 2;
    const cy = H / 2;
    const rootLines = wrap(mm.centralTopic || pkg.courseTitle, 214, "800 16px Manrope, sans-serif", 4);
    const rootW = 248;
    const rootH = Math.max(86, rootLines.length * 22 + 34);

    const records = [{
      kind: "Главная тема",
      title: mm.centralTopic || pkg.courseTitle,
      body: mm.centralSummary || pkg.notes?.tldr || "",
      sceneIdx: 0,
    }];

    let paths = "";
    let nodes = "";
    const scenesLen = pkg.scenes?.length || 1;

    const drawSide = (arr, isRight) => {
      if (!arr.length) return;
      const totH = sumH(arr);
      let cursorY = cy - totH / 2;

      arr.forEach((br) => {
        const origIdx = br._origIdx;
        const sh = slotH(br);
        const pal = branchColors[origIdx % branchColors.length];
        const sy = cursorY + sh / 2;
        cursorY += sh + 22;

        const sx = isRight ? cx + 276 : cx - 276;
        const bw = 224;
        const bLines = wrap(br.label, 194, "700 14px Manrope, sans-serif", 2);
        const bh = Math.max(56, bLines.length * 19 + 24);

        const rx1 = isRight ? cx + rootW / 2 : cx - rootW / 2;
        const rx2 = isRight ? sx - bw / 2 : sx + bw / 2;
        const rMid = (rx1 + rx2) / 2;
        paths += `<path d="M ${rx1},${cy} C ${rMid},${cy} ${rMid},${sy} ${rx2},${sy}" fill="none" stroke="${pal.link}" stroke-width="2.4" stroke-opacity="0.72" />`;

        const bRecIdx = records.length;
        const branchSceneIdx = Math.min(scenesLen - 1, origIdx);
        records.push({
          kind: "Ключевой раздел",
          title: br.label,
          body: br.summary || "",
          sceneIdx: branchSceneIdx,
        });

        const bTspans = bLines.map((ln, li) => `<tspan x="${sx}" y="${sy - ((bLines.length - 1) * 19) / 2 + li * 19 + 4}">${escapeHtml(ln)}</tspan>`).join("");
        nodes += `
          <g class="mm-node" data-mm-idx="${bRecIdx}" tabindex="0" role="button" aria-label="${escapeHtml(br.label)}" style="cursor:pointer;">
            <rect x="${sx - bw / 2}" y="${sy - bh / 2}" width="${bw}" height="${bh}" rx="14" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.8" />
            <text text-anchor="middle" fill="${pal.text}" font-family="Manrope, Inter, sans-serif" font-size="14" font-weight="700">${bTspans}</text>
          </g>`;

        const kids = (br.children || []).slice(0, 3);
        const kStep = 60;
        const kBlockH = Math.max(0, (kids.length - 1) * kStep);
        kids.forEach((ch, ki) => {
          const ty = sy - kBlockH / 2 + ki * kStep;
          const tx = isRight ? sx + 256 : sx - 256;
          const tw = 208;
          const cLines = wrap(ch.label, 180, "600 13px Inter, sans-serif", 2);
          const th = Math.max(44, cLines.length * 17 + 18);

          const x1 = isRight ? sx + bw / 2 : sx - bw / 2;
          const x2 = isRight ? tx - tw / 2 : tx + tw / 2;
          const mid = (x1 + x2) / 2;
          paths += `<path d="M ${x1},${sy} C ${mid},${sy} ${mid},${ty} ${x2},${ty}" fill="none" stroke="${pal.link}" stroke-width="1.6" stroke-dasharray="4 3" stroke-opacity="0.62" />`;

          const cRecIdx = records.length;
          records.push({
            kind: "Понятие",
            title: ch.label,
            body: ch.detail || "",
            sceneIdx: branchSceneIdx,
          });

          const cTspans = cLines.map((ln, li) => `<tspan x="${tx}" y="${ty - ((cLines.length - 1) * 17) / 2 + li * 17 + 4}">${escapeHtml(ln)}</tspan>`).join("");
          nodes += `
            <g class="mm-node" data-mm-idx="${cRecIdx}" tabindex="0" role="button" aria-label="${escapeHtml(ch.label)}" style="cursor:pointer;">
              <rect x="${tx - tw / 2}" y="${ty - th / 2}" width="${tw}" height="${th}" rx="11" fill="${pal.childFill}" stroke="${pal.stroke}" stroke-width="1.35" />
              <text text-anchor="middle" fill="${pal.text}" font-family="Inter, sans-serif" font-size="13" font-weight="600">${cTspans}</text>
            </g>`;
        });
      });
    };

    drawSide(rightB, true);
    drawSide(leftB, false);

    const rootTspans = rootLines.map((ln, li) => `<tspan x="${cx}" y="${cy - ((rootLines.length - 1) * 22) / 2 + li * 22 + 5}">${escapeHtml(ln)}</tspan>`).join("");
    const rootFill = isHC ? "#FB7185" : "#6E1D2E";
    const rootText = isHC ? "#09090B" : "#FFFFFF";

    // Live SVG uses TRUE CSS pixels (no viewBox live -> 1:1 pan without lag!). data-vb-w/h restored on export!
    container.innerHTML = `
      <svg id="mindmapSvg" width="100%" height="100%" data-vb-w="${W}" data-vb-h="${H}" xmlns="http://www.w3.org/2000/svg" style="background:transparent;">
        <g id="mmViewport">
          ${paths}
          <g class="mm-node" data-mm-idx="0" tabindex="0" role="button" aria-label="${escapeHtml(mm.centralTopic || pkg.courseTitle)}" style="cursor:pointer;">
            <rect x="${cx - rootW / 2}" y="${cy - rootH / 2}" width="${rootW}" height="${rootH}" rx="18" fill="${rootFill}" />
            <text text-anchor="middle" fill="${rootText}" font-family="Manrope, sans-serif" font-size="16" font-weight="800">${rootTspans}</text>
          </g>
          ${nodes}
        </g>
      </svg>`;

    const openNodeCard = (nodeEl) => {
      const rec = records[Number(nodeEl?.dataset?.mmIdx)];
      if (!rec || !floatCard) return;
      $("mindmapFloatingBody").innerHTML = `
        <span class="step-badge">${escapeHtml(rec.kind)}</span>
        <h4>${escapeHtml(rec.title)}</h4>
        <p>${escapeHtml(rec.body || "Ключевой элемент темы лекции.")}</p>
        <button type="button" class="btn-outline-sm mt-10" id="btnMmJumpVideo">Открыть в видео</button>`;
      floatCard.classList.remove("hidden");
      $("btnMmJumpVideo")?.addEventListener("click", () => jumpToVideoScene(rec.sceneIdx || 0));
    };

    // Keyboard activation on nodes
    container.querySelectorAll(".mm-node").forEach((g) => {
      g.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openNodeCard(g);
        }
      });
    });

    // ---- True CSS-Pixel Camera Engine (Exact zoomAt Pivot + 1:1 Pan + 2-Finger Pinch + ResizeObserver) ----
    const svgEl = $("mindmapSvg");
    const cam = {
      s: prevCam ? prevCam.s : 1,
      tx: prevCam ? prevCam.tx : 0,
      ty: prevCam ? prevCam.ty : 0,
      fitScale: prevCam ? prevCam.fitScale : 0.8,
      minScale: 0.2,
      maxScale: 2.6,
      W,
      H,
      initialized: Boolean(prevCam),
    };
    state.mmCam = cam;

    const getBox = () => {
      const r = svgEl?.getBoundingClientRect();
      return r && r.width > 20 && r.height > 20 ? r : null;
    };

    const clampPan = (box) => {
      if (!box) return;
      const margin = Math.min(90, box.width * 0.22);
      const minTx = margin - W * cam.s;
      const maxTx = box.width - margin;
      const minTy = margin - H * cam.s;
      const maxTy = box.height - margin;
      cam.tx = Math.max(minTx, Math.min(maxTx, cam.tx));
      cam.ty = Math.max(minTy, Math.min(maxTy, cam.ty));
    };

    const applyTransform = () => {
      const vp = $("mmViewport");
      if (vp) {
        vp.setAttribute("transform", `translate(${cam.tx.toFixed(2)} ${cam.ty.toFixed(2)}) scale(${cam.s.toFixed(4)})`);
      }
      state.mmZoom = cam.s;
      state.mmPan = { x: cam.tx, y: cam.ty };
      if ($("btnZoomReset")) $("btnZoomReset").textContent = `${Math.round(cam.s * 100)}%`;
      if ($("btnZoomIn")) $("btnZoomIn").disabled = cam.s >= cam.maxScale - 0.005;
      if ($("btnZoomOut")) $("btnZoomOut").disabled = cam.s <= cam.minScale + 0.005;
    };

    const fitToViewport = () => {
      const box = getBox();
      if (!box) return false;
      const isMob = box.width <= 680;
      const padX = isMob ? 16 : 36;
      const padY = isMob ? 58 : 44;
      const fitS = Math.max(0.2, Math.min(1.25, Math.min((box.width - padX * 2) / W, (box.height - padY * 2) / H)));
      cam.fitScale = fitS;
      cam.minScale = Math.max(0.18, Math.min(0.45, fitS * 0.65));
      cam.s = fitS;
      cam.tx = (box.width - W * fitS) / 2;
      cam.ty = (box.height - H * fitS) / 2;
      cam.lastBoxW = box.width;
      cam.initialized = true;
      applyTransform();
      return true;
    };

    const zoomAt = (nextScale, sx, sy) => {
      const box = getBox();
      if (!box) return;
      if (!cam.initialized) fitToViewport();
      const px = typeof sx === "number" ? sx : box.width / 2;
      const py = typeof sy === "number" ? sy : box.height / 2;
      const wx = (px - cam.tx) / cam.s;
      const wy = (py - cam.ty) / cam.s;
      const ns = Math.max(cam.minScale, Math.min(cam.maxScale, nextScale));
      cam.s = ns;
      cam.tx = px - wx * ns;
      cam.ty = py - wy * ns;
      clampPan(box);
      applyTransform();
    };

    const zoomTo100 = () => {
      const box = getBox();
      if (!box) return;
      if (!cam.initialized) fitToViewport();
      // Zoom smoothly to exact 1:1 CSS pixels around the current viewport center
      zoomAt(1.0, box.width / 2, box.height / 2);
    };

    // Unified Pointer Map: 1-finger 1:1 pan from ANYWHERE (including nodes!) + 2-finger pinch-to-zoom + 6px tap threshold
    const activePointers = new Map();
    let tapStart = null;
    let panOrigin = { tx: 0, ty: 0 };
    let dragMoved = false;
    let pinchActive = false;
    let pinchDist = 1;
    let pinchMid = { x: 0, y: 0 };
    let pinchStartCam = { s: 1, tx: 0, ty: 0 };

    const initPinchState = () => {
      const box = getBox();
      if (!box || activePointers.size < 2) return;
      const pts = Array.from(activePointers.values());
      const p1 = pts[0];
      const p2 = pts[1];
      pinchActive = true;
      dragMoved = true;
      pinchDist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      pinchMid = { x: (p1.x + p2.x) / 2 - box.left, y: (p1.y + p2.y) / 2 - box.top };
      pinchStartCam = { s: cam.s, tx: cam.tx, ty: cam.ty };
    };

    svgEl?.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (!cam.initialized) fitToViewport();
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { svgEl.setPointerCapture(e.pointerId); } catch (_) {}

      if (activePointers.size === 1) {
        pinchActive = false;
        dragMoved = false;
        tapStart = { x: e.clientX, y: e.clientY, nodeEl: e.target.closest(".mm-node") };
        panOrigin = { tx: cam.tx, ty: cam.ty };
      } else if (activePointers.size === 2) {
        initPinchState();
      }
    });

    svgEl?.addEventListener("pointermove", (e) => {
      if (!activePointers.has(e.pointerId)) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const box = getBox();
      if (!box) return;

      if (activePointers.size >= 2) {
        if (!pinchActive) initPinchState();
        const pts = Array.from(activePointers.values());
        const p1 = pts[0];
        const p2 = pts[1];
        const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const midX = (p1.x + p2.x) / 2 - box.left;
        const midY = (p1.y + p2.y) / 2 - box.top;
        const worldX = (pinchMid.x - pinchStartCam.tx) / pinchStartCam.s;
        const worldY = (pinchMid.y - pinchStartCam.ty) / pinchStartCam.s;
        const ns = Math.max(cam.minScale, Math.min(cam.maxScale, pinchStartCam.s * (dist / pinchDist)));
        cam.s = ns;
        cam.tx = midX - worldX * ns;
        cam.ty = midY - worldY * ns;
        clampPan(box);
        applyTransform();
        return;
      }

      if (activePointers.size === 1 && !pinchActive && tapStart) {
        const dx = e.clientX - tapStart.x;
        const dy = e.clientY - tapStart.y;
        if (Math.hypot(dx, dy) > 6) dragMoved = true;
        if (dragMoved) {
          cam.tx = panOrigin.tx + dx;
          cam.ty = panOrigin.ty + dy;
          clampPan(box);
          applyTransform();
        }
      }
    });

    const handlePointerEnd = (e) => {
      if (!activePointers.has(e.pointerId)) return;
      const wasTap = e.type === "pointerup" && activePointers.size === 1 && !dragMoved && !pinchActive;
      const tappedNode = tapStart?.nodeEl || null;
      activePointers.delete(e.pointerId);
      try { svgEl.releasePointerCapture(e.pointerId); } catch (_) {}

      if (activePointers.size === 1) {
        // Re-anchor smoothly to remaining finger after 2-finger pinch so canvas never jumps!
        const [rem] = activePointers.values();
        pinchActive = false;
        dragMoved = true;
        tapStart = { x: rem.x, y: rem.y, nodeEl: null };
        panOrigin = { tx: cam.tx, ty: cam.ty };
      } else if (activePointers.size === 0) {
        pinchActive = false;
        tapStart = null;
      }

      if (wasTap) {
        if (tappedNode) openNodeCard(tappedNode);
        else floatCard?.classList.add("hidden");
      }
    };

    svgEl?.addEventListener("pointerup", handlePointerEnd);
    svgEl?.addEventListener("pointercancel", handlePointerEnd);

    // Wheel & Mac Trackpad: Pinch/Vertical Wheel zooms to cursor; 2-finger horizontal swipe pans naturally!
    svgEl?.addEventListener("wheel", (e) => {
      e.preventDefault();
      const box = getBox();
      if (!box) return;
      if (!cam.initialized) fitToViewport();
      const mult = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? 400 : 1;
      const dx = e.deltaX * mult;
      const dy = e.deltaY * mult;
      const isZoomIntent = e.ctrlKey || e.metaKey || (Math.abs(dx) < 2 && Math.abs(dy) >= 2);
      if (isZoomIntent) {
        const sens = (e.ctrlKey || e.metaKey) ? 0.01 : 0.0022;
        const factor = Math.max(0.78, Math.min(1.28, Math.exp(-dy * sens)));
        zoomAt(cam.s * factor, e.clientX - box.left, e.clientY - box.top);
      } else {
        cam.tx -= dx;
        cam.ty -= dy;
        clampPan(box);
        applyTransform();
      }
    }, { passive: false });

    state._applyMmTransform = applyTransform;
    state._mmZoomStep = (mult) => {
      const box = getBox();
      if (!box) return;
      zoomAt(cam.s * mult, box.width / 2, box.height / 2);
    };
    state._mmZoomTo100 = zoomTo100;
    state._mmZoomFit = () => fitToViewport();
    state._mmOnShow = () => {
      const box = getBox();
      if (!box) return;
      if (!cam.initialized || Math.abs(box.width - (cam.lastBoxW || 0)) > 120) {
        fitToViewport();
      } else {
        clampPan(box);
        applyTransform();
      }
    };

    // ResizeObserver fixes hidden-tab 0x0 initial mount & responsive viewport transitions seamlessly!
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        const box = getBox();
        if (!box) return;
        if (!cam.initialized || Math.abs(box.width - (cam.lastBoxW || 0)) > 120) {
          fitToViewport();
        } else {
          clampPan(box);
          applyTransform();
        }
      });
      ro.observe(container);
      state._mmResizeObs = ro;
    }

    if (!cam.initialized) {
      if (!fitToViewport()) applyTransform();
    } else {
      clampPan(getBox());
      applyTransform();
    }
  }

  // ---- TAB 4: Exam Quiz v5.1 (1-Screen Focus-Only FSM: taking -> summary -> review + AI New Questions) ----
  const QUIZ_LETTERS = ["А", "Б", "В", "Г"];

  function getQuizStats(questions) {
    const total = questions.length;
    let answered = 0;
    let correct = 0;
    let wrong = 0;
    let skipped = 0;
    questions.forEach((q, i) => {
      const ans = state.quizAnswers[i];
      if (ans === undefined) {
        skipped++;
      } else {
        answered++;
        if (ans === q.correctIndex) correct++;
        else wrong++;
      }
    });
    const issues = wrong + skipped;
    const pct = total ? Math.round((correct / total) * 100) : 0;
    return { total, answered, correct, wrong, skipped, issues, pct };
  }

  function getVisibleQuizIndices(questions) {
    if (state.quizPhase === "review" && state.quizReviewFilter === "errors") {
      const errs = [];
      questions.forEach((q, i) => {
        if (state.quizAnswers[i] !== q.correctIndex) errs.push(i);
      });
      if (errs.length) return errs;
    }
    return questions.map((_, i) => i);
  }

  function syncQuizScroll({ resetBody = false } = {}) {
    if (!resetBody) return;
    if (window.innerWidth > 680) {
      const pane = $("quizBodyPane");
      if (pane) pane.scrollTop = 0;
      return;
    }
    const quizTab = $("tab-quiz");
    if (!quizTab || !quizTab.classList.contains("active")) return;
    const tabsBottom = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--mob-tabs-bottom"), 10) || 104;
    const shell = quizTab.querySelector(".quiz-shell");
    if (!shell) return;
    const targetTop = Math.max(0, Math.round(shell.getBoundingClientRect().top + window.scrollY - tabsBottom - 4));
    if (window.scrollY > targetTop + 2) {
      window.scrollTo({ top: targetTop, behavior: "instant" });
    }
  }

  function stepQuizIndex(delta) {
    const questions = state.currentPkg?.quiz || [];
    if (!questions.length || state.quizRegenerating) return;
    const visible = getVisibleQuizIndices(questions);
    const curPos = visible.indexOf(state.quizIdx);
    const basePos = curPos === -1 ? 0 : curPos;
    const nextPos = basePos + delta;
    if (nextPos >= 0 && nextPos < visible.length) {
      state.quizIdx = visible[nextPos];
      syncQuizUI({ resetScroll: true });
    }
  }

  function submitFullQuiz() {
    const questions = state.currentPkg?.quiz || [];
    if (!questions.length || state.quizRegenerating) return;
    state.quizPhase = "summary";
    state.quizReviewFilter = "all";
    syncQuizUI({ resetScroll: true });
  }

  function buildQuizCardHtml(q, qIdx, total) {
    const chosenIdx = state.quizAnswers[qIdx] !== undefined ? state.quizAnswers[qIdx] : -1;
    const isReview = state.quizPhase === "review";
    const isLockedOk = !isReview && Boolean(state.quizLockedCorrect[qIdx]);
    const showGraded = isReview || isLockedOk;
    const isOk = showGraded && chosenIdx === q.correctIndex;
    const isSkip = showGraded && chosenIdx === -1;
    const cardStateCls = showGraded ? (isOk ? "is-correct" : "is-wrong") : "";

    const optionsHtml = (q.options || [])
      .map((opt, oIdx) => {
        let cls = "";
        let tagTxt = "";
        if (showGraded) {
          if (oIdx === q.correctIndex) {
            cls = "correct";
            tagTxt = oIdx === chosenIdx ? "Ваш выбор · Верно" : "Правильный ответ";
          } else if (oIdx === chosenIdx) {
            cls = "wrong";
            tagTxt = "Ваш выбор";
          } else {
            cls = "dimmed";
          }
        } else if (oIdx === chosenIdx) {
          cls = "is-selected";
        }
        return `
          <button type="button" class="quiz-option ${cls}" role="radio" aria-checked="${oIdx === chosenIdx ? "true" : "false"}" data-q="${qIdx}" data-o="${oIdx}" ${showGraded ? "disabled" : ""}>
            <span class="quiz-opt-letter">${QUIZ_LETTERS[oIdx] || oIdx + 1}</span>
            <span class="quiz-opt-main">${escapeHtml(opt)}</span>
            <span class="quiz-opt-tag">${escapeHtml(tagTxt)}</span>
          </button>`;
      })
      .join("");

    const diffLine = showGraded && !isOk
      ? `<div class="quiz-diff-line">${isSkip ? "Правильный ответ" : "Правильный вариант"}: ${escapeHtml(q.options?.[q.correctIndex] || "")}</div>`
      : "";

    const hasSceneLink = isReview && Number.isInteger(q.linkedSceneIndex) && state.currentPkg?.scenes?.[q.linkedSceneIndex];
    const sceneLinkHtml = hasSceneLink
      ? `<div class="quiz-explanation-footer"><button type="button" class="btn-jump-scene" data-jump-scene="${q.linkedSceneIndex}">▶ К сцене видео ${q.linkedSceneIndex + 1}</button></div>`
      : "";

    return `
      <div class="quiz-card ${cardStateCls}" data-q-idx="${qIdx}">
        <div class="quiz-q-head">
          <div class="quiz-q-title">${qIdx + 1} / ${total}. ${escapeHtml(q.question)}</div>
          <div class="quiz-q-actions">
            ${showGraded ? `<span class="quiz-status-pill ${isOk ? "is-correct" : isSkip ? "is-skipped" : "is-wrong"}">${isOk ? "Верно" : isSkip ? "Без ответа" : "Ошибка"}</span>` : ""}
            <span class="quiz-cat-pill">${escapeHtml(q.category || "Понимание")}</span>
            ${q.hint && !isReview ? `<button type="button" class="btn-quiz-hint no-print" data-hint-q="${qIdx}">Подсказка</button>` : ""}
          </div>
        </div>
        ${q.hint && !isReview ? `<div class="quiz-hint-box hidden no-print" id="quiz_hint_${qIdx}">${escapeHtml(q.hint)}</div>` : ""}
        <div class="quiz-options" role="radiogroup" aria-label="Варианты ответа">${optionsHtml}</div>
        <div class="quiz-explanation ${showGraded ? "" : "hidden"}">
          ${diffLine}
          <div>${escapeHtml(q.explanation || "")}</div>
          ${sceneLinkHtml}
        </div>
      </div>`;
  }

  function renderQuiz(pkg, { keepSeen = false } = {}) {
    state.quizPhase = "taking";
    state.quizIdx = 0;
    state.quizAnswers = {};
    state.quizLockedCorrect = {};
    state.quizReviewFilter = "all";
    if (!keepSeen) {
      state.quizRegenSeed = 0;
      state.quizSeenStems = (pkg?.quiz || []).map((q) => q.question).filter(Boolean).slice(0, 24);
    } else {
      const merged = [...state.quizSeenStems, ...(pkg?.quiz || []).map((q) => q.question).filter(Boolean)];
      state.quizSeenStems = Array.from(new Set(merged)).slice(-24);
    }
    syncQuizUI({ resetScroll: true });
  }

  async function regenerateQuizQuestions() {
    if (!state.currentPkg || state.quizRegenerating) return;
    state.quizRegenerating = true;
    state.quizRegenSeed = (state.quizRegenSeed || 0) + 1;
    syncQuizUI();

    const pkg = state.currentPkg;
    const curStems = (pkg.quiz || []).map((q) => q.question).filter(Boolean);
    const exclude = Array.from(new Set([...(state.quizSeenStems || []), ...curStems])).slice(-24);

    try {
      const { ok, status, data } = await apiJson("/api/quiz/regenerate", {
        method: "POST",
        body: JSON.stringify({
          lectureId: pkg.lectureId || "",
          excludeQuestions: exclude,
          seed: state.quizRegenSeed,
          courseTitle: pkg.courseTitle || "",
          outputLang: pkg.outputLang || state.outputLang || "ru",
          notes: pkg.notes || {},
          glossary: pkg.glossary || [],
          scenes: (pkg.scenes || []).map((s) => ({ id: s.id, sectionId: s.sectionId })),
        }),
      });
      if (!ok || !Array.isArray(data.quiz) || !data.quiz.length) {
        showToast(data?.error || (status === 429 ? "Слишком частые запросы. Попробуйте чуть позже." : "Не удалось обновить вопросы."), "error", 3600);
        return;
      }
      pkg.quiz = data.quiz;
      renderQuiz(pkg, { keepSeen: true });
      showToast(`Составлены ${data.quiz.length} новых вопросов по лекции!`, "success", 2800);
    } catch (err) {
      console.warn("Quiz regeneration error:", err);
      showToast("Ошибка сети при составлении новых вопросов.", "error", 3200);
    } finally {
      state.quizRegenerating = false;
      syncQuizUI();
    }
  }

  function syncQuizUI({ resetScroll = false } = {}) {
    const questions = state.currentPkg?.quiz || [];
    const total = questions.length;
    const navEl = $("quizNavPills");
    const focusWrap = $("quizFocusWrap");
    const summaryCard = $("quizResultInline");
    const footerEl = $("quizPinnedFooter");
    const scoreBox = $("quizScoreBox");
    const progLine = $("quizProgressLine");
    const regenBtn = $("btnRegenerateQuiz");
    const regenSumBtn = $("btnQuizRegenerateSummary");

    if (regenBtn) {
      regenBtn.disabled = state.quizRegenerating || !state.currentPkg;
      regenBtn.classList.toggle("is-loading", state.quizRegenerating);
      const lbl = regenBtn.querySelector(".quiz-regen-label");
      if (lbl) lbl.textContent = state.quizRegenerating ? "Составляем…" : "Новые вопросы";
    }
    if (regenSumBtn) regenSumBtn.disabled = state.quizRegenerating;

    if (state.quizRegenerating) {
      summaryCard?.classList.add("hidden");
      footerEl?.classList.add("hidden");
      focusWrap?.classList.remove("hidden");
      if (focusWrap) {
        focusWrap.innerHTML = `
          <div class="quiz-loading-card">
            <div class="quiz-loading-spinner" aria-hidden="true"></div>
            <div style="font-weight:700;color:var(--text);">Составляем новые вопросы по лекции…</div>
            <div style="font-size:0.84rem;">ИИ подбирает свежие формулировки без повторения прошлых вопросов (3–6 сек).</div>
          </div>`;
      }
      return;
    }

    if (!total) {
      if (navEl) navEl.innerHTML = "";
      summaryCard?.classList.add("hidden");
      footerEl?.classList.add("hidden");
      focusWrap?.classList.remove("hidden");
      if (focusWrap) focusWrap.innerHTML = `<div class="history-info" style="text-align:center;">Вопросы теста пока не сформированы. Нажмите «Новые вопросы».</div>`;
      if (scoreBox) scoreBox.textContent = "0 / 0";
      return;
    }

    state.quizIdx = Math.max(0, Math.min(total - 1, state.quizIdx));
    const stats = getQuizStats(questions);
    const isGradedPhase = state.quizPhase === "summary" || state.quizPhase === "review";
    const visible = getVisibleQuizIndices(questions);
    if (state.quizPhase === "review" && !visible.includes(state.quizIdx)) {
      state.quizIdx = visible[0] ?? 0;
    }

    if (progLine) {
      const pct = isGradedPhase ? stats.pct : Math.round((stats.answered / total) * 100);
      progLine.style.width = `${pct}%`;
    }
    if (scoreBox) {
      const isCompact = window.innerWidth <= 680;
      if (isGradedPhase) {
        scoreBox.textContent = isCompact ? `${stats.correct}/${total} · ${stats.pct}%` : `Верно: ${stats.correct}/${total} (${stats.pct}%)`;
        scoreBox.style.borderColor = stats.issues === 0 ? "var(--success)" : "var(--primary)";
        scoreBox.style.color = stats.issues === 0 ? "var(--success)" : "var(--primary)";
      } else {
        scoreBox.textContent = isCompact ? `${stats.answered}/${total}` : `Отвечено: ${stats.answered} / ${total}`;
        scoreBox.style.borderColor = "";
        scoreBox.style.color = "";
      }
    }

    // Top Pinned 1..N Navigator Dots (preserves scrollLeft & centers active pill horizontally without hijacking vertical scroll!)
    if (navEl) {
      const prevScrollLeft = navEl.scrollLeft;
      navEl.innerHTML = questions
        .map((q, i) => {
          const isCur = state.quizPhase !== "summary" && i === state.quizIdx;
          const isDim = state.quizPhase === "review" && state.quizReviewFilter === "errors" && state.quizAnswers[i] === q.correctIndex;
          let stCls = "";
          if (isGradedPhase) {
            if (state.quizAnswers[i] === undefined) stCls = "is-skipped";
            else stCls = state.quizAnswers[i] === q.correctIndex ? "is-correct" : "is-wrong";
          } else if (state.quizLockedCorrect[i]) {
            stCls = "is-correct";
          } else if (state.quizAnswers[i] !== undefined) {
            stCls = "is-answered";
          }
          return `<button type="button" class="quiz-nav-dot ${isCur ? "is-current" : ""} ${stCls} ${isDim ? "is-dimmed" : ""}" data-nav-q="${i}" title="Вопрос ${i + 1}">${i + 1}</button>`;
        })
        .join("");
      navEl.scrollLeft = prevScrollLeft;
      const curDot = navEl.querySelector(".quiz-nav-dot.is-current");
      if (curDot) {
        const targetLeft = curDot.offsetLeft - (navEl.clientWidth - curDot.offsetWidth) / 2;
        navEl.scrollLeft = Math.max(0, Math.min(navEl.scrollWidth - navEl.clientWidth, targetLeft));
      }
      navEl.querySelectorAll("[data-nav-q]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const qi = Number(btn.dataset.navQ) || 0;
          if (state.quizPhase === "summary") {
            state.quizPhase = "review";
            state.quizReviewFilter = "all";
          } else if (state.quizPhase === "review" && state.quizReviewFilter === "errors" && state.quizAnswers[qi] === questions[qi]?.correctIndex) {
            state.quizReviewFilter = "all";
          }
          state.quizIdx = qi;
          syncQuizUI({ resetScroll: true });
        });
      });
    }

    const showSummary = state.quizPhase === "summary";
    focusWrap?.classList.toggle("hidden", showSummary);
    summaryCard?.classList.toggle("hidden", !showSummary);
    footerEl?.classList.toggle("hidden", showSummary);

    if (!showSummary && focusWrap) {
      focusWrap.innerHTML = buildQuizCardHtml(questions[state.quizIdx], state.quizIdx, total);
      focusWrap.querySelectorAll(".quiz-option").forEach((optEl) => {
        optEl.addEventListener("click", () => {
          if (state.quizPhase !== "taking") return;
          const qi = Number(optEl.dataset.q);
          const oi = Number(optEl.dataset.o);
          if (state.quizLockedCorrect[qi]) return;
          state.quizAnswers[qi] = oi;
          syncQuizUI();
        });
      });
      focusWrap.querySelectorAll("[data-hint-q]").forEach((btn) => {
        btn.addEventListener("click", () => {
          $(`quiz_hint_${btn.dataset.hintQ}`)?.classList.toggle("hidden");
        });
      });
      focusWrap.querySelectorAll("[data-jump-scene]").forEach((btn) => {
        btn.addEventListener("click", () => {
          jumpToVideoScene(Number(btn.dataset.jumpScene) || 0);
        });
      });
    }

    if (showSummary) {
      const parts = [`Верно: ${stats.correct} из ${total}`];
      if (stats.wrong > 0) parts.push(`Ошибок: ${stats.wrong}`);
      if (stats.skipped > 0) parts.push(`Без ответа: ${stats.skipped}`);
      if ($("quizInlineTitle")) {
        $("quizInlineTitle").textContent = stats.issues === 0
          ? `Верно: ${stats.correct} из ${total} — отличный результат!`
          : parts.join(" · ");
      }
      if ($("quizInlineSub")) {
        $("quizInlineSub").textContent = stats.issues > 0
          ? "Нажмите «Открыть весь разбор», чтобы постранично посмотреть все ошибки и пояснения, или «Повторить ошибки»."
          : "Вы уверенно усвоили все ключевые концепции лекции. Попробуйте составить новые вопросы!";
      }
      if ($("quizInlinePct")) $("quizInlinePct").textContent = `${stats.pct}%`;
      if ($("quizInlineBar")) {
        $("quizInlineBar").style.width = `${stats.pct}%`;
        $("quizInlineBar").style.background = stats.pct >= 70 ? "var(--success)" : "var(--primary)";
      }
      $("btnQuizReviewErrors")?.classList.toggle("hidden", stats.issues === 0);
      if ($("btnQuizReviewErrors")) $("btnQuizReviewErrors").textContent = `Повторить ошибки (${stats.issues})`;
    }

    // Pinned Footer Contextual Controls (taking vs review)
    const prevBtn = $("btnQuizPrev");
    const nextBtn = $("btnQuizNext");
    const resetBtn = $("btnResetQuiz");
    const filterBtn = $("btnQuizFilterErrors");
    const submitBtn = $("btnQuizSubmit");
    const backSumBtn = $("btnQuizBackSummary");
    const kbdHint = $("quizKbdHint");

    if (!showSummary) {
      const curPos = visible.indexOf(state.quizIdx);
      if (prevBtn) prevBtn.disabled = curPos <= 0;
      if (nextBtn) nextBtn.disabled = curPos === -1 || curPos >= visible.length - 1;

      const isReview = state.quizPhase === "review";
      resetBtn?.classList.toggle("hidden", isReview);
      filterBtn?.classList.toggle("hidden", !isReview || stats.issues === 0);
      if (filterBtn && isReview && stats.issues > 0) {
        filterBtn.textContent = state.quizReviewFilter === "errors"
          ? `Все вопросы (${total})`
          : `Только ошибки (${stats.issues})`;
      }
      submitBtn?.classList.toggle("hidden", isReview);
      backSumBtn?.classList.toggle("hidden", !isReview);
      if (kbdHint) {
        kbdHint.textContent = isReview ? "← → · Esc к итогу" : "← → · 1–4";
      }
    }

    if (resetScroll) {
      syncQuizScroll({ resetBody: true });
    }
  }

  function jumpToVideoScene(sceneIdx) {
    document.querySelector('.result-tab[data-tab="animation"]')?.click();
    if (state.motionEngine) {
      state.motionEngine.jumpToScene(sceneIdx);
      state.motionEngine.play();
    }
  }

  // ---- Billing Modal ----
  async function openBillingModal() {
    $("billingModal")?.classList.remove("hidden");
    const tbody = $("ledgerTableBody");
    if (!tbody) return;
    const { ok, data } = await apiJson("/api/billing/ledger");
    if (!ok || !data.ledger?.length) {
      tbody.innerHTML = `<tr><td colspan="4" style="color:var(--text-muted);text-align:center;">${
        state.authenticated ? "Операций пока нет." : "Войдите в аккаунт, чтобы видеть историю баланса и покупать пакеты."
      }</td></tr>`;
      return;
    }
    tbody.innerHTML = data.ledger
      .map((row) => {
        const dt = row.created_at ? new Date(row.created_at).toLocaleDateString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
        const sign = row.delta > 0 ? `+${row.delta}` : String(row.delta);
        return `<tr><td class="mono-num">${escapeHtml(dt)}</td><td>${escapeHtml(row.note || row.action)}</td><td class="mono-num">${escapeHtml(sign)}</td><td class="mono-num"><strong>${row.balance_after}</strong></td></tr>`;
      })
      .join("");
  }

  // ---- File Upload ----
  async function handleFilesUpload(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const listEl = $("uploadedFilesList");
    if (listEl) listEl.innerHTML = files.map((f) => `<span class="file-tag">Загрузка: ${escapeHtml(f.name)}...</span>`).join("");

    const fd = new FormData();
    files.forEach((f) => fd.append("files", f, f.name));
    try {
      const res = await fetch("/api/extract-text", { method: "POST", body: fd, credentials: "same-origin" });
      const data = await res.json();
      if (data.combinedText) {
        const ta = $("lectureTextInput");
        if (ta) ta.value = ta.value.trim() ? `${ta.value.trim()}\n\n${data.combinedText}` : data.combinedText;
        if (!$("courseTitleInput").value.trim() && files[0]) {
          $("courseTitleInput").value = files[0].name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ");
        }
      }
      if (listEl) {
        listEl.innerHTML = (data.files || [])
          .map((f) => `<span class="file-tag">${f.ok ? "✓" : "!"} ${escapeHtml(f.filename)}</span>`)
          .join("");
      }
      if (data.warnings?.length) showToast(data.warnings[0], "error", 4500);
      else showToast(`Загружено файлов: ${files.length}`, "success");
    } catch (err) {
      showToast("Ошибка загрузки файла.", "error");
    }
  }

  // ---- Export Helpers ----
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportNotesDoc() {
    if (!state.currentPkg) return;
    const p = state.currentPkg;
    const secs = (p.notes?.sections || [])
      .map((s) => `<h2>${escapeHtml(s.title)}</h2><p>${escapeHtml(s.summary)}</p><ul>${(s.keyPoints || []).map((k) => `<li>${escapeHtml(k)}</li>`).join("")}</ul>`)
      .join("");
    const gloss = (p.glossary || []).map((g) => `<p><b>${escapeHtml(g.term)}</b> — ${escapeHtml(g.plain)} <i>(${escapeHtml(g.academic)})</i></p>`).join("");
    const html = `<html><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;line-height:1.5;}</style></head><body><h1>${escapeHtml(p.courseTitle)}</h1><p><b>Резюме:</b> ${escapeHtml(p.notes?.tldr || "")}</p>${secs}<h2>Словарь терминов</h2>${gloss}</body></html>`;
    downloadBlob(new Blob([html], { type: "application/msword;charset=utf-8" }), `${(p.courseTitle || "notes").slice(0, 40)}_конспект.doc`);
  }

  function exportQuizDoc() {
    if (!state.currentPkg?.quiz?.length) return;
    const p = state.currentPkg;
    const body = p.quiz
      .map((q, i) => `<h3>${i + 1}. ${escapeHtml(q.question)}</h3><ol type="A">${q.options.map((o, oi) => `<li>${oi === q.correctIndex ? "<b>" + escapeHtml(o) + " (Верно)</b>" : escapeHtml(o)}</li>`).join("")}</ol><p><i>Пояснение:</i> ${escapeHtml(q.explanation)}</p>`)
      .join("");
    const html = `<html><head><meta charset="utf-8"></head><body><h1>Тест: ${escapeHtml(p.courseTitle)}</h1>${body}</body></html>`;
    downloadBlob(new Blob([html], { type: "application/msword;charset=utf-8" }), `${(p.courseTitle || "quiz").slice(0, 40)}_тест.doc`);
  }

  function exportSrt() {
    if (!state.motionEngine?.scenes?.length) return;
    const fmtSrt = (sec) => {
      const ms = Math.round((sec % 1) * 1000);
      const s = Math.floor(sec) % 60;
      const m = Math.floor(sec / 60) % 60;
      const h = Math.floor(sec / 3600);
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
    };
    let idx = 1;
    const blocks = [];
    state.motionEngine.scenes.forEach((sc) => {
      const startBase = sc.startSec || 0;
      const beats = sc.beats || [sc.narration];
      const step = (sc.durationSec || 10) / Math.max(1, beats.length);
      beats.forEach((b, bi) => {
        const s = sc.beatTimings?.[bi] ? startBase + sc.beatTimings[bi].start : startBase + bi * step;
        const e = sc.beatTimings?.[bi] ? startBase + sc.beatTimings[bi].end : startBase + (bi + 1) * step;
        blocks.push(`${idx++}\n${fmtSrt(s)} --> ${fmtSrt(e)}\n${b}`);
      });
    });
    downloadBlob(new Blob([blocks.join("\n\n")], { type: "text/plain;charset=utf-8" }), "subtitles.srt");
  }

  function exportMindMap(asPng = true) {
    const svg = $("mindmapSvg");
    if (!svg) return;
    const vbW = Number(svg.dataset.vbW) || 1360;
    const vbH = Number(svg.dataset.vbH) || 600;
    const clone = svg.cloneNode(true);
    clone.setAttribute("viewBox", `0 0 ${vbW} ${vbH}`);
    clone.setAttribute("width", String(vbW));
    clone.setAttribute("height", String(vbH));
    clone.querySelector("#mmViewport")?.removeAttribute("transform");
    const isHC = document.body.classList.contains("high-contrast");
    const xml = new XMLSerializer().serializeToString(clone);
    if (!asPng) {
      downloadBlob(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }), "mindmap.svg");
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
    img.onload = () => {
      const scale = 1.5;
      const c = document.createElement("canvas");
      c.width = Math.round(vbW * scale);
      c.height = Math.round(vbH * scale);
      const ctx = c.getContext("2d");
      ctx.fillStyle = isHC ? "#0B0B0E" : "#F7F8FA";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => { if (b) downloadBlob(b, "mindmap.png"); URL.revokeObjectURL(url); }, "image/png");
    };
    img.src = url;
  }

  // ---- Init All Event Bindings ----
  function initApp() {
    // Initialize Skill-SVG + Canvas Motion Graphics Engine v4
    const canvas = $("animationCanvas");
    const svgLayer = $("svgStageLayer");
    state.motionEngine = new window.LectureMotionEngine(canvas, svgLayer);
    applyReducedMotion(state.reducedMotion, false);
    applyTextScale(state.textScale);
    setWorkspaceStage("home");

    state.motionEngine.onPlayStateChange = (playing, hasStarted) => {
      $("playIconSvg")?.classList.toggle("hidden", playing);
      $("pauseIconSvg")?.classList.toggle("hidden", !playing);
      const bigBtn = $("stageBigPlayBtn");
      if (bigBtn) {
        bigBtn.classList.toggle("hidden", playing);
        bigBtn.classList.toggle("is-paused-corner", !playing && Boolean(hasStarted));
      }
      $("btnPlayPause")?.setAttribute("aria-label", playing ? "Пауза" : "Воспроизвести");
    };

    state.motionEngine.onTimeUpdate = (cur, tot, sceneIdx, totalScenes) => {
      if ($("currentTimeLabel")) $("currentTimeLabel").textContent = formatTime(cur);
      if ($("totalTimeLabel")) $("totalTimeLabel").textContent = formatTime(tot);
      if ($("sceneCounterLabel")) $("sceneCounterLabel").textContent = `Сцена ${sceneIdx + 1} из ${totalScenes}`;
      const scrubber = $("videoScrubber");
      if (scrubber && tot > 0) scrubber.value = String(Math.round((cur / tot) * 1000));
    };

    state.motionEngine.onActiveCaptionChange = (beat) => {
      const mEl = $("mobileCaptionText");
      if (!mEl || !beat?.text) return;
      const txt = String(beat.text);
      const kw = String(beat.keyword || "").trim();
      const idx = kw.length >= 3 ? txt.toLowerCase().indexOf(kw.toLowerCase()) : -1;
      if (idx !== -1) {
        mEl.innerHTML = `${escapeHtml(txt.slice(0, idx))}<span class="mobile-caption-kw">${escapeHtml(txt.slice(idx, idx + kw.length))}</span>${escapeHtml(txt.slice(idx + kw.length))}`;
      } else {
        mEl.textContent = txt;
      }
    };
    state.motionEngine.onMissingSceneAudio = (sceneIdx) => {
      if (state.deafFirstMode || !state.currentPkg) return;
      const sc = state.currentPkg.scenes?.[sceneIdx];
      const lang = state.currentPkg.outputLang || state.outputLang || "ru";
      if (sc) fetchSingleSceneTts(sceneIdx, sc, lang, "edge_neural", state.audioSessionToken, 24000);
    };

    // Player controls + Dual-Layer Fullscreen + Keyboard shortcuts
    $("btnPlayPause")?.addEventListener("click", () => state.motionEngine.togglePlay());
    $("canvasWrapper")?.addEventListener("click", () => state.motionEngine.togglePlay());
    $("canvasWrapper")?.addEventListener("dblclick", () => {
      if (window.innerWidth > 680 || window.matchMedia?.("(pointer: fine)").matches) {
        togglePlayerFullscreen();
      }
    });
    $("btnFullscreen")?.addEventListener("click", togglePlayerFullscreen);
    $("btnExitFullscreen")?.addEventListener("click", exitPlayerFullscreen);
    $("btnRotateFullscreen")?.addEventListener("click", toggleRotateFullscreen);
    const onNativeFsChange = () => {
      if (!isNativeFullscreen()) {
        try { screen.orientation?.unlock?.(); } catch (_) {}
      }
      syncFullscreenUI();
    };
    document.addEventListener("fullscreenchange", onNativeFsChange);
    document.addEventListener("webkitfullscreenchange", onNativeFsChange);
    window.addEventListener("resize", () => {
      if (state.isPlayerRotated && window.innerWidth > window.innerHeight) {
        state.isPlayerRotated = false;
        document.body.classList.remove("is-player-rotated");
        syncFullscreenUI();
      }
      if (window.innerWidth > 680 && state.notesMode === "cards") {
        state.notesMode = "ready";
        if (state.currentPkg) renderNotesAndGlossary(state.currentPkg);
      }
      syncMobileStickyOffsets();
    });
    $("btnPrevScene")?.addEventListener("click", () => {
      const info = state.motionEngine.getSceneAtTime(state.motionEngine.currentTime);
      state.motionEngine.jumpToScene(Math.max(0, info.index - 1));
    });
    $("btnNextScene")?.addEventListener("click", () => {
      const info = state.motionEngine.getSceneAtTime(state.motionEngine.currentTime);
      state.motionEngine.jumpToScene(Math.min(state.motionEngine.scenes.length - 1, info.index + 1));
    });
    $("videoScrubber")?.addEventListener("input", (e) => {
      const ratio = Number(e.target.value) / 1000;
      state.motionEngine.seekTo(ratio * state.motionEngine.totalDuration);
    });
    $("btnSpeedToggle")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = $("speedDropdown");
      const willOpen = menu?.classList.contains("hidden");
      document.querySelectorAll(".dropdown-menu").forEach((m) => m.classList.add("hidden"));
      if (willOpen) menu?.classList.remove("hidden");
      $("btnSpeedToggle")?.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });
    document.querySelectorAll("#speedDropdown .speed-opt").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const spd = parseFloat(btn.dataset.speed) || 1.0;
        state.motionEngine.setPlaybackSpeed(spd);
        if ($("speedPillLabel")) $("speedPillLabel").textContent = `${spd === 1 ? "1.0" : spd}×`;
        document.querySelectorAll("#speedDropdown .speed-opt").forEach((b) => {
          const isAct = b === btn;
          b.classList.toggle("active", isAct);
          b.setAttribute("aria-selected", isAct ? "true" : "false");
        });
        $("speedDropdown")?.classList.add("hidden");
        $("btnSpeedToggle")?.setAttribute("aria-expanded", "false");
      });
    });
    $("btnToggleTts")?.addEventListener("click", () => {
      const next = !state.motionEngine.ttsEnabled;
      state.motionEngine.setTtsEnabled(next);
      syncSoundButtonUI();
    });
    $("btnMobileTextCycle")?.addEventListener("click", () => {
      const order = ["m", "l", "xl"];
      const next = order[(order.indexOf(state.textScale) + 1) % order.length];
      applyTextScale(next);
    });

    // Keyboard shortcuts when Video tab is visible
    document.addEventListener("keydown", (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      const animActive = $("tab-animation")?.classList.contains("active") && state.workspaceStage === "results" && !state.drawerOpen;
      if (!animActive || !state.motionEngine?.scenes?.length) return;
      if (e.code === "Space") {
        e.preventDefault();
        state.motionEngine.togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        $("btnPrevScene")?.click();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        $("btnNextScene")?.click();
      } else if (e.key === "m" || e.key === "M" || e.key === "ь" || e.key === "Ь") {
        $("btnToggleTts")?.click();
      } else if (e.key === "f" || e.key === "F" || e.key === "а" || e.key === "А") {
        $("btnFullscreen")?.click();
      }
    });

    // Video export (with Safari mp4 / Chrome webm extension)
    $("btnExportVideoTop")?.addEventListener("click", async () => {
      if (!state.motionEngine?.scenes?.length) return;
      $("recordingIndicator")?.classList.remove("hidden");
      try {
        const blob = await state.motionEngine.exportVideo((p) => {
          if ($("recordingProgressText")) $("recordingProgressText").textContent = `${p}%`;
        });
        if (blob) {
          const ext = blob.exportExt || "webm";
          downloadBlob(blob, `${(state.currentPkg?.courseTitle || "lecture").slice(0, 36)}.${ext}`);
        }
      } catch (err) {
        showToast(err.message || "Не удалось записать видео.", "error");
      } finally {
        $("recordingIndicator")?.classList.add("hidden");
      }
    });
    $("btnCancelVideoExport")?.addEventListener("click", () => state.motionEngine.cancelExport());

    // Navigation: Brand Home, Slide-Over Drawer (Материалы / История), New Lecture
    $("brandHomeLink")?.addEventListener("click", (e) => {
      e.preventDefault();
      state.motionEngine?.pause();
      setWorkspaceStage("home");
    });
    $("btnToggleSidebar")?.addEventListener("click", () => {
      if (state.drawerOpen) closeDrawer();
      else openDrawer("input");
    });
    $("btnCloseDrawer")?.addEventListener("click", closeDrawer);
    $("drawerBackdrop")?.addEventListener("click", closeDrawer);
    document.querySelectorAll(".drawer-tab").forEach((tab) => {
      tab.addEventListener("click", () => setDrawerTab(tab.dataset.drawerTab || "input"));
    });
    $("btnHomeOpenHistory")?.addEventListener("click", () => openDrawer("history"));
    $("btnMenuOpenHistory")?.addEventListener("click", () => openDrawer("history"));

    $("btnNewLecture")?.addEventListener("click", () => {
      state.motionEngine?.pause();
      state.currentPkg = null;
      if ($("courseTitleInput")) $("courseTitleInput").value = "";
      if ($("lectureTextInput")) $("lectureTextInput").value = "";
      if ($("glossaryInput")) $("glossaryInput").value = "";
      if ($("uploadedFilesList")) $("uploadedFilesList").innerHTML = "";
      $("composerGlossaryBox")?.classList.add("hidden");
      $("btnToggleGlossaryBox")?.classList.remove("is-active");
      setWorkspaceStage("home");
      showToast("Готово к новой лекции.", "info");
    });

    // Unified Accessibility Controls (Desktop Topbar + Mobile Menu)
    document.querySelectorAll("[data-text-scale]").forEach((btn) => {
      btn.addEventListener("click", () => applyTextScale(btn.dataset.textScale));
    });
    document.querySelectorAll("[data-mobile-scale]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        applyTextScale(btn.dataset.mobileScale);
      });
    });
    document.querySelector(".mobile-menu-a11y")?.addEventListener("click", (e) => e.stopPropagation());

    const toggleContrast = () => applyContrast(!document.body.classList.contains("high-contrast"));
    $("btnContrast")?.addEventListener("click", toggleContrast);
    $("btnMobileContrast")?.addEventListener("click", (e) => { e.stopPropagation(); toggleContrast(); });

    const toggleReduced = () => applyReducedMotion(!state.reducedMotion, true);
    $("btnReducedMotion")?.addEventListener("click", toggleReduced);
    $("btnMobileReducedMotion")?.addEventListener("click", (e) => { e.stopPropagation(); toggleReduced(); });

    // Composer inline toggles: Live Speech Ribbon & Glossary Box
    $("btnToggleLiveRibbon")?.addEventListener("click", () => {
      const box = $("liveCaptureRibbon");
      if (!box) return;
      const willShow = box.classList.contains("hidden");
      box.classList.toggle("hidden", !willShow);
      $("btnToggleLiveRibbon")?.classList.toggle("is-active", willShow);
      $("btnToggleLiveRibbon")?.setAttribute("aria-expanded", String(willShow));
      if (!willShow && state.liveRecording) state.liveRec?.stop();
    });
    $("btnCloseLiveRibbon")?.addEventListener("click", () => {
      if (state.liveRecording) state.liveRec?.stop();
      $("liveCaptureRibbon")?.classList.add("hidden");
      $("btnToggleLiveRibbon")?.classList.remove("is-active");
      $("btnToggleLiveRibbon")?.setAttribute("aria-expanded", "false");
    });
    $("btnToggleGlossaryBox")?.addEventListener("click", () => {
      const box = $("composerGlossaryBox");
      if (!box) return;
      const willShow = box.classList.contains("hidden");
      box.classList.toggle("hidden", !willShow);
      $("btnToggleGlossaryBox")?.classList.toggle("is-active", willShow);
      $("btnToggleGlossaryBox")?.setAttribute("aria-expanded", String(willShow));
      if (willShow) $("glossaryInput")?.focus();
    });

    // Language switch & silent checkbox
    document.querySelectorAll("#outputLangSwitch .btn-lang").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.lang === state.outputLang);
      btn.addEventListener("click", () => {
        state.outputLang = btn.dataset.lang;
        localStorage.setItem("lai_v2_lang", state.outputLang);
        document.querySelectorAll("#outputLangSwitch .btn-lang").forEach((b) => b.classList.toggle("active", b === btn));
      });
    });
    const deafCb = $("deafFirstCheckbox");
    if (deafCb) {
      deafCb.checked = state.deafFirstMode;
      deafCb.addEventListener("change", () => {
        state.deafFirstMode = deafCb.checked;
        localStorage.setItem("lai_v2_silent", state.deafFirstMode ? "1" : "0");
      });
    }

    // Main Generate & Cancel
    $("btnRunPipeline")?.addEventListener("click", runGeneration);
    $("btnCancelGeneration")?.addEventListener("click", () => state.abortCtrl?.abort());

    // File upload (drag-and-drop on entire composer card; click ONLY via #btnSelectFiles!)
    const dz = $("dropzone");
    const fi = $("fileInput");
    $("btnSelectFiles")?.addEventListener("click", (e) => { e.stopPropagation(); fi?.click(); });
    dz?.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
    dz?.addEventListener("dragleave", (e) => {
      if (e.target === dz) dz.classList.remove("dragover");
    });
    dz?.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      if (e.dataTransfer?.files?.length) handleFilesUpload(e.dataTransfer.files);
    });
    fi?.addEventListener("change", (e) => { handleFilesUpload(e.target.files); fi.value = ""; });

    // Result tabs (with Linear GPU sliding indicator)
    document.querySelectorAll(".result-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const target = tab.dataset.tab;
        if (target !== "animation") {
          state.motionEngine.pause();
          if (isAnyPlayerFullscreen()) exitPlayerFullscreen();
        }
        document.querySelectorAll(".result-tab").forEach((t) => t.classList.toggle("active", t === tab));
        document.querySelectorAll(".result-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
        updateResultTabSlider();
        requestAnimationFrame(() => {
          syncMobileStickyOffsets();
          if (target === "mindmap") state._mmOnShow?.();
        });
      });
    });

    // Notes controls (decoupled glossary search -> NEVER wipes notes scroll position!)
    document.querySelectorAll(".btn-notes-mode").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.dataset.notesMode || "ready";
        state.notesMode = nextMode;
        if (nextMode === "cards") {
          state.flashcardsOpen = true;
          state.flashcardFlipped = false;
        }
        document.querySelectorAll(".btn-notes-mode").forEach((b) => b.classList.toggle("active", b === btn));
        if (state.currentPkg) renderNotesAndGlossary(state.currentPkg);
        if (window.innerWidth > 680) {
          const nc = $("notesContent");
          if (nc) nc.scrollTop = 0;
        } else {
          const tabsBottom = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--mob-tabs-bottom"), 10) || 104;
          const notesTab = $("tab-notes");
          if (notesTab) {
            const targetTop = Math.max(0, Math.round(notesTab.getBoundingClientRect().top + window.scrollY - tabsBottom - 2));
            if (window.scrollY > targetTop + 4) {
              window.scrollTo({ top: targetTop, behavior: "instant" });
            }
          }
        }
      });
    });
    $("glossarySearchInput")?.addEventListener("input", (e) => {
      state.glossaryQuery = e.target.value || "";
      if (state.currentPkg) renderGlossaryList(state.currentPkg);
    });
    $("btnToggleFlashcards")?.addEventListener("click", () => {
      state.flashcardsOpen = !state.flashcardsOpen;
      state.flashcardFlipped = false;
      if (state.currentPkg) renderFlashcards(state.currentPkg);
    });
    $("btnClosePopover")?.addEventListener("click", closeTermPopover);
    $("termPopoverBackdrop")?.addEventListener("click", closeTermPopover);

    // Mind Map HUD controls (Exact viewport-center zoomAt, distinct 100% vs Fit, Mobile [Дерево | Схема])
    $("btnZoomIn")?.addEventListener("click", () => state._mmZoomStep?.(1.25));
    $("btnZoomOut")?.addEventListener("click", () => state._mmZoomStep?.(0.8));
    $("btnZoomReset")?.addEventListener("click", () => state._mmZoomTo100?.());
    $("btnZoomFit")?.addEventListener("click", () => state._mmZoomFit?.());
    $("btnDownloadSvg")?.addEventListener("click", () => exportMindMap(false));
    $("btnDownloadPng")?.addEventListener("click", () => exportMindMap(true));
    $("btnDownloadSvgMob")?.addEventListener("click", () => exportMindMap(false));
    $("btnDownloadPngMob")?.addEventListener("click", () => exportMindMap(true));
    $("btnCloseMmCard")?.addEventListener("click", () => $("mindmapFloatingCard")?.classList.add("hidden"));
    document.querySelectorAll("#mmMobileModeSwitch .btn-mm-mode").forEach((btn) => {
      btn.addEventListener("click", () => setMindMapMobileMode(btn.dataset.mmMode));
    });

    // Quiz v5.1 controls (Focus-Only FSM: taking -> summary -> review + Arrows + New Questions)
    $("btnQuizPrev")?.addEventListener("click", () => stepQuizIndex(-1));
    $("btnQuizNext")?.addEventListener("click", () => stepQuizIndex(1));
    $("btnQuizSubmit")?.addEventListener("click", submitFullQuiz);
    $("btnQuizBackSummary")?.addEventListener("click", () => {
      state.quizPhase = "summary";
      syncQuizUI({ resetScroll: true });
    });
    $("btnResetQuiz")?.addEventListener("click", () => { if (state.currentPkg) renderQuiz(state.currentPkg, { keepSeen: true }); });
    $("btnQuizRestartSummary")?.addEventListener("click", () => { if (state.currentPkg) renderQuiz(state.currentPkg, { keepSeen: true }); });
    $("btnRegenerateQuiz")?.addEventListener("click", regenerateQuizQuestions);
    $("btnQuizRegenerateSummary")?.addEventListener("click", regenerateQuizQuestions);
    $("btnQuizOpenReview")?.addEventListener("click", () => {
      state.quizPhase = "review";
      state.quizReviewFilter = "all";
      state.quizIdx = 0;
      syncQuizUI({ resetScroll: true });
    });
    $("btnQuizReviewErrors")?.addEventListener("click", () => {
      const qs = state.currentPkg?.quiz || [];
      const locked = {};
      let firstErr = -1;
      qs.forEach((q, i) => {
        if (state.quizAnswers[i] === q.correctIndex) {
          locked[i] = true;
        } else {
          delete state.quizAnswers[i];
          if (firstErr === -1) firstErr = i;
        }
      });
      if (firstErr !== -1) {
        state.quizLockedCorrect = locked;
        state.quizPhase = "taking";
        state.quizReviewFilter = "all";
        state.quizIdx = firstErr;
        syncQuizUI({ resetScroll: true });
      }
    });
    $("btnQuizFilterErrors")?.addEventListener("click", () => {
      state.quizReviewFilter = state.quizReviewFilter === "errors" ? "all" : "errors";
      const qs = state.currentPkg?.quiz || [];
      const vis = getVisibleQuizIndices(qs);
      if (!vis.includes(state.quizIdx)) state.quizIdx = vis[0] ?? 0;
      syncQuizUI({ resetScroll: true });
    });

    // Keyboard shortcuts when Quiz tab is active (cleanly guards focused buttons!)
    document.addEventListener("keydown", (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable) return;
      const quizActive = $("tab-quiz")?.classList.contains("active") && state.workspaceStage === "results" && !state.drawerOpen;
      if (!quizActive || state.quizRegenerating || !state.currentPkg?.quiz?.length) return;
      if (state.quizPhase === "summary") return;

      if (["1", "2", "3", "4"].includes(e.key) && state.quizPhase === "taking") {
        const oi = Number(e.key) - 1;
        if (!state.quizLockedCorrect[state.quizIdx] && oi < (state.currentPkg.quiz[state.quizIdx]?.options?.length || 0)) {
          state.quizAnswers[state.quizIdx] = oi;
          syncQuizUI();
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepQuizIndex(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepQuizIndex(1);
      } else if (e.key === "Escape" && state.quizPhase === "review") {
        e.preventDefault();
        state.quizPhase = "summary";
        syncQuizUI({ resetScroll: true });
      } else if (e.key === "Enter" && !e.target?.closest?.("button, a")) {
        e.preventDefault();
        if (state.quizPhase === "taking") {
          if (e.metaKey || e.ctrlKey || state.quizIdx === state.currentPkg.quiz.length - 1) {
            submitFullQuiz();
          } else {
            stepQuizIndex(1);
          }
        } else if (state.quizPhase === "review") {
          const vis = getVisibleQuizIndices(state.currentPkg.quiz);
          if (vis.indexOf(state.quizIdx) >= vis.length - 1) {
            state.quizPhase = "summary";
            syncQuizUI({ resetScroll: true });
          } else {
            stepQuizIndex(1);
          }
        }
      }
    });

    // Dropdowns
    const bindDropdown = (btnId, menuId) => {
      $(btnId)?.addEventListener("click", (e) => {
        e.stopPropagation();
        const menu = $(menuId);
        const willOpen = menu?.classList.contains("hidden");
        document.querySelectorAll(".dropdown-menu").forEach((m) => m.classList.add("hidden"));
        if (willOpen) menu?.classList.remove("hidden");
      });
    };
    bindDropdown("btnToggleTopMenu", "topToolsDropdown");
    bindDropdown("btnToggleUserMenu", "userDropdownMenu");
    bindDropdown("btnToggleExportMenu", "exportDropdownMenu");
    document.addEventListener("click", () => {
      document.querySelectorAll(".dropdown-menu").forEach((m) => m.classList.add("hidden"));
      $("btnSpeedToggle")?.setAttribute("aria-expanded", "false");
    });

    // Export dropdown actions
    $("btnDownloadNotes")?.addEventListener("click", exportNotesDoc);
    $("btnPrintPdf")?.addEventListener("click", () => window.print());
    $("btnDownloadMindmap")?.addEventListener("click", () => exportMindMap(true));
    $("btnDownloadQuiz")?.addEventListener("click", exportQuizDoc);
    $("btnDownloadSrt")?.addEventListener("click", exportSrt);

    // Auth modal & actions
    $("btnOpenAuth")?.addEventListener("click", () => openAuthModal("login"));
    $("btnCloseAuthModal")?.addEventListener("click", closeAllModals);
    document.querySelectorAll(".auth-tab").forEach((b) => {
      b.addEventListener("click", () => openAuthModal(b.dataset.authMode));
    });
    $("authForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = ($("authEmailInput")?.value || "").trim();
      const password = $("authPasswordInput")?.value || "";
      const name = ($("authNameInput")?.value || "").trim();
      const errEl = $("authErrorMsg");
      errEl?.classList.add("hidden");

      const endpoint = state.authMode === "register" ? "/api/auth/register" : "/api/auth/login";
      const { ok, data } = await apiJson(endpoint, {
        method: "POST",
        body: JSON.stringify({ email, password, name }),
      });
      if (!ok) {
        if (errEl) { errEl.textContent = data.error || "Ошибка авторизации"; errEl.classList.remove("hidden"); }
        return;
      }
      state.authenticated = true;
      state.user = data.user;
      renderAuthUI();
      closeAllModals();
      refreshHistory();
      showToast(state.authMode === "register" ? "Аккаунт создан! Вам начислено 5 бесплатных генераций." : `Добро пожаловать, ${state.user.name}!`, "success");
    });
    $("btnLogout")?.addEventListener("click", async () => {
      await apiJson("/api/auth/logout", { method: "POST" });
      await syncAuthAndQuota();
      refreshHistory();
      showToast("Вы вышли из аккаунта.", "info");
    });

    // Billing & Demo topup
    $("btnOpenBilling")?.addEventListener("click", openBillingModal);
    $("btnOpenBillingTop")?.addEventListener("click", openBillingModal);
    $("btnUserOpenBilling")?.addEventListener("click", openBillingModal);
    $("btnCloseBilling")?.addEventListener("click", closeAllModals);
    document.querySelectorAll("[data-buy-pack]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const { ok, status, data } = await apiJson("/api/billing/demo-topup", {
          method: "POST",
          body: JSON.stringify({ packageId: btn.dataset.buyPack }),
        });
        if (status === 401 && data.loginRequired) {
          closeAllModals();
          openAuthModal("register", data.error);
          return;
        }
        if (!ok) { showToast(data.error || "Ошибка пополнения.", "error"); return; }
        if (state.authenticated && state.user) {
          state.user.credits = data.credits;
        } else if (data.guestQuota) {
          state.guestQuota = data.guestQuota;
        }
        renderAuthUI();
        if (state.authenticated) openBillingModal();
        else closeAllModals();
        showToast(`Начислено +${data.package.credits} генераций (демо-режим).`, "success");
      });
    });

    // Presets modal & Home Quick-Start Pills
    const openPresets = () => $("presetsModal")?.classList.remove("hidden");
    $("btnOpenPresetsModal")?.addEventListener("click", openPresets);
    $("btnClosePresetsModal")?.addEventListener("click", closeAllModals);
    document.querySelectorAll("[data-preset-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.presetKey;
        const p = window.LECTURE_PRESETS?.[key];
        if (!p) return;
        closeAllModals();
        closeDrawer();
        $("courseTitleInput").value = p.courseTitle || "";
        $("lectureTextInput").value = p.lectureText || "";
        $("glossaryInput").value = p.glossaryText || "";
        if (key === "kz") {
          state.outputLang = "kk";
          localStorage.setItem("lai_v2_lang", "kk");
          document.querySelectorAll("#outputLangSwitch .btn-lang").forEach((b) => b.classList.toggle("active", b.dataset.lang === "kk"));
        } else if (state.outputLang === "kk") {
          state.outputLang = "ru";
          localStorage.setItem("lai_v2_lang", "ru");
          document.querySelectorAll("#outputLangSwitch .btn-lang").forEach((b) => b.classList.toggle("active", b.dataset.lang === "ru"));
        }
        runGeneration();
      });
    });

    // Mobile access modal
    $("btnOpenMobileModal")?.addEventListener("click", () => {
      if ($("mobileAccessUrl")) $("mobileAccessUrl").value = window.location.href;
      $("mobileAccessModal")?.classList.remove("hidden");
    });
    $("btnCloseMobileModal")?.addEventListener("click", closeAllModals);
    $("btnCopyMobileUrl")?.addEventListener("click", () => {
      navigator.clipboard?.writeText(window.location.href).then(() => showToast("Ссылка скопирована!", "success"));
    });
    $("btnShareMobileUrl")?.addEventListener("click", () => {
      if (navigator.share) navigator.share({ title: "Lecture AI", url: window.location.href }).catch(() => {});
      else navigator.clipboard?.writeText(window.location.href).then(() => showToast("Ссылка скопирована!", "success"));
    });

    // Feedback modal
    const loadFeedback = async () => {
      const { ok, data } = await apiJson("/api/feedback");
      if (!ok) return;
      const list = data.feedback || [];
      if ($("kt4CountBadge")) $("kt4CountBadge").textContent = String(list.length);
      if ($("kt4TableBody")) {
        $("kt4TableBody").innerHTML = list.length
          ? list.map((r, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(r.testerName)}</td><td>${escapeHtml(r.university)}</td><td>${r.clarityScore}/5</td><td>${escapeHtml(r.comment)}</td></tr>`).join("")
          : `<tr><td colspan="5" style="color:var(--text-muted);text-align:center;">Отзывов пока нет.</td></tr>`;
      }
    };
    $("btnOpenKt4Modal")?.addEventListener("click", () => { loadFeedback(); $("kt4Modal")?.classList.remove("hidden"); });
    $("btnCloseKt4Modal")?.addEventListener("click", closeAllModals);
    $("btnSubmitKt4Feedback")?.addEventListener("click", async () => {
      const score = Number($("kt4Score")?.value || 5);
      await apiJson("/api/feedback", {
        method: "POST",
        body: JSON.stringify({
          testerName: $("kt4Name")?.value || "Студент",
          university: $("kt4Uni")?.value || "Вуз РК",
          clarityScore: score,
          termsScore: score,
          animationScore: score,
          npsScore: score * 2,
          comment: $("kt4Comment")?.value || "",
          courseTitle: state.currentPkg?.courseTitle || "Lecture AI v2",
        }),
      });
      if ($("kt4Comment")) $("kt4Comment").value = "";
      loadFeedback();
      showToast("Спасибо за отзыв!", "success");
    });

    // Live Speech (Web Speech API)
    $("btnStartLive")?.addEventListener("click", () => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) { showToast("Живая речь поддерживается в Google Chrome и Edge.", "error"); return; }
      if (state.liveRecording) {
        state.liveRec?.stop();
        return;
      }
      const rec = new SR();
      rec.lang = $("liveLangSelect")?.value || "ru-RU";
      rec.continuous = true;
      rec.interimResults = true;
      state.liveRec = rec;
      state.liveRecording = true;
      $("btnStartLive").textContent = "Остановить запись";
      $("btnStartLive").classList.add("recording");
      $("liveRecDot")?.classList.add("active");
      $("vadStatus").textContent = "Идёт запись...";

      let finalTxt = "";
      rec.onresult = (ev) => {
        let interim = "";
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const t = ev.results[i][0].transcript;
          if (ev.results[i].isFinal) {
            finalTxt += t.trim() + ". ";
            const ta = $("lectureTextInput");
            if (ta) ta.value = (ta.value.trim() ? ta.value.trim() + " " : "") + t.trim() + ".";
          } else {
            interim += t;
          }
        }
        $("liveCaptionsScreen").innerHTML = `${escapeHtml(finalTxt)}<span style="color:var(--text-muted);">${escapeHtml(interim)}</span>`;
      };
      rec.onend = () => {
        state.liveRecording = false;
        $("btnStartLive").textContent = "Начать запись";
        $("btnStartLive").classList.remove("recording");
        $("liveRecDot")?.classList.remove("active");
        $("vadStatus").textContent = "Запись завершена";
      };
      rec.start();
    });

    // Close modals & drawer on backdrop click or Escape
    document.querySelectorAll(".modal-backdrop").forEach((m) => {
      m.addEventListener("click", (e) => { if (e.target === m) closeAllModals(); });
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (state.isPseudoFullscreen) {
          exitPlayerFullscreen();
          return;
        }
        closeAllModals();
        closeTermPopover();
        closeDrawer();
      }
    });

    // Handle Google OAuth return notices
    const params = new URLSearchParams(window.location.search);
    const notice = params.get("auth_notice");
    if (notice) {
      if (notice === "google_ok") showToast("Вы успешно вошли через Google!", "success");
      else if (notice === "google_not_configured") showToast("Google OAuth ещё не настроен на сервере (добавьте GOOGLE_CLIENT_ID/SECRET в .env).", "error", 5000);
      else if (notice === "google_error") showToast("Не удалось завершить вход через Google.", "error");
      window.history.replaceState({}, "", "/");
    }

    syncAuthAndQuota();
    refreshHistory();
    loadFeedback();
  }

  document.addEventListener("DOMContentLoaded", initApp);
})();
