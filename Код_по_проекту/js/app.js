// Lecture AI v2 — Main Application Controller
// Unified Google AI Studio backend (Gemini Pro 4-Skill Pipeline + Parallel Gemini TTS) + Auth & IP Quota

(function () {
  "use strict";

  const state = {
    user: null,
    authenticated: false,
    guestQuota: { used: 0, limit: 5, remaining: 5 },
    googleOAuthEnabled: false,
    aiConfigured: false,
    outputLang: localStorage.getItem("lai_v2_lang") || "ru",
    deafFirstMode: localStorage.getItem("lai_v2_silent") === "1",
    reducedMotion: localStorage.getItem("lai_v3_reduced_motion") === "1" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
    subtitleScale: localStorage.getItem("lai_v3_sub_scale") || "m",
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
    historyOpen: false,
    lastInputTab: "files",
    authMode: "login",
    mmZoom: 1.0,
    mmPan: { x: 0, y: 0 },
    quizErrorsOnly: false,
    liveRec: null,
    liveRecording: false,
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

  // ---- History Management (with explicit Back / Exit!) ----
  async function refreshHistory() {
    try {
      const { ok, data } = await apiJson("/api/lectures");
      if (ok && Array.isArray(data.lectures)) {
        state.history = data.lectures;
      }
    } catch (_) {}
    renderHistoryList();
  }

  function openHistoryView() {
    state.historyOpen = true;
    $("btnToggleHistoryView")?.classList.add("is-active");
    $("inputTabsBar")?.classList.add("hidden");
    document.querySelectorAll(".input-panel").forEach((p) => p.classList.remove("active"));
    $("panel-history")?.classList.add("active");
    refreshHistory();
  }

  function closeHistoryView() {
    state.historyOpen = false;
    $("btnToggleHistoryView")?.classList.remove("is-active");
    $("inputTabsBar")?.classList.remove("hidden");
    document.querySelectorAll(".input-panel").forEach((p) => p.classList.remove("active"));
    document.querySelectorAll(".input-tab").forEach((t) => t.classList.toggle("active", t.dataset.inputTab === state.lastInputTab));
    $(`panel-${state.lastInputTab}`)?.classList.add("active");
  }

  function renderHistoryList() {
    if ($("historyCountLabel")) $("historyCountLabel").textContent = String(state.history.length);
    const listEl = $("historyList");
    if (!listEl) return;
    if (!state.history.length) {
      listEl.innerHTML = `<div class="history-info">Пока нет сохранённых лекций. Создайте первый учебный пакет слева.</div>`;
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
            <button type="button" class="btn-primary-sm" data-open-lec="${escapeHtml(item.id)}" style="height:28px;font-size:0.75rem;padding:0 10px;">Открыть</button>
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
        closeHistoryView();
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
    $("emptyStateStage")?.classList.add("hidden");
    $("resultsContentWrap")?.classList.add("hidden");
    $("generationProgressStage")?.classList.remove("hidden");

    if ($("genPercentValue")) $("genPercentValue").textContent = `${Math.round(pct)}%`;
    if ($("genProgressBarFill")) $("genProgressBarFill").style.width = `${Math.round(pct)}%`;
    if ($("genProgressAria")) $("genProgressAria").setAttribute("aria-valuenow", String(Math.round(pct)));
    if (title && $("genStageTitle")) $("genStageTitle").textContent = title;
    if (sub && $("genStageSub")) $("genStageSub").textContent = sub;

    document.querySelectorAll(".gen-step").forEach((el) => {
      const s = Number(el.dataset.genStep);
      el.classList.toggle("is-done", s < activeStep);
      el.classList.toggle("is-active", s === activeStep);
    });
  }

  // ---- Main Generation Pipeline (Server 4-Skill Gemini Pro + Full Parallel Gemini TTS) ----
  async function runGeneration() {
    if (state.isRunning) return;
    const courseTitle = ($("courseTitleInput")?.value || "").trim();
    const lectureText = ($("lectureTextInput")?.value || "").trim();
    const glossaryText = ($("glossaryInput")?.value || "").trim();

    if (lectureText.length < 30) {
      showToast("Добавьте текст лекции (минимум 30 символов) или загрузите файл.", "error");
      return;
    }

    if (state.historyOpen) closeHistoryView();
    state.isRunning = true;
    state.abortCtrl = new AbortController();
    const runBtn = $("btnRunPipeline");
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = "Создаём учебный пакет...";
    }

    let progressTick = null;
    try {
      let curPct = 8;
      setGenProgress(curPct, "Анализируем презентацию и извлекаем термины...", "Скил 1 выделяет структуру и точные определения, затем параллельно запускаются конспект, Mind Map, видео и тест.", 1);

      progressTick = setInterval(() => {
        curPct = Math.min(64, curPct + 4);
        const step = curPct < 28 ? 1 : curPct < 48 ? 2 : 3;
        const msg = step === 1
          ? "Анализируем материалы и термины..."
          : step === 2
            ? "Создаём структурный конспект, Mind Map и тест..."
            : "Режиссируем сцены Motion Graphics 2D-видео...";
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
        $("generationProgressStage")?.classList.add("hidden");
        if (!state.currentPkg) $("emptyStateStage")?.classList.remove("hidden");
        else $("resultsContentWrap")?.classList.remove("hidden");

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

      // Sync updated quota immediately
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
      $("generationProgressStage")?.classList.add("hidden");
      if (state.currentPkg) $("resultsContentWrap")?.classList.remove("hidden");
      else $("emptyStateStage")?.classList.remove("hidden");
    } finally {
      state.isRunning = false;
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.textContent = "Создать учебный пакет";
      }
    }
  }

  async function displayPackageWithAudio(pkg, fromHistory = false) {
    state.currentPkg = pkg;
    const scenes = Array.isArray(pkg.scenes) ? pkg.scenes : [];

    // Full Parallel TTS Batch BEFORE unlocking the player -> ZERO mid-video pauses!
    if (!state.deafFirstMode && scenes.length) {
      setGenProgress(
        fromHistory ? 45 : 74,
        "Озвучиваем все сцены параллельно...",
        "Видео откроется сразу со 100% готовым звуком — без остановок во время просмотра.",
        4
      );
      try {
        const ttsPayload = scenes.map((sc) => ({
          text: sc.narration || (sc.beats || []).join(" "),
          beats: sc.beats || [],
        }));
        const { ok, data } = await apiJson("/api/tts/batch", {
          method: "POST",
          signal: state.abortCtrl?.signal,
          body: JSON.stringify({ scenes: ttsPayload, lang: pkg.outputLang || state.outputLang }),
        });
        if (ok && Array.isArray(data.scenes)) {
          if (data.ttsTokens && pkg.meta) {
            pkg.meta.ttsTokens = (pkg.meta.ttsTokens || 0) + Number(data.ttsTokens || 0);
          }
          state.motionEngine.setScenes(scenes, pkg.courseTitle);
          state.motionEngine.setTtsEnabled(true);
          const loaded = await state.motionEngine.loadBatchAudio(data.scenes);
          if ($("btnToggleTtsLabel")) {
            $("btnToggleTtsLabel").textContent = loaded.loadedCount > 0 ? "Озвучка вкл." : "Только субтитры";
          }
        } else {
          state.motionEngine.setScenes(scenes, pkg.courseTitle);
          state.motionEngine.setTtsEnabled(false);
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        console.warn("TTS batch fallback:", err);
        state.motionEngine.setScenes(scenes, pkg.courseTitle);
        state.motionEngine.setTtsEnabled(false);
      }
    } else {
      state.motionEngine.setScenes(scenes, pkg.courseTitle);
      state.motionEngine.setTtsEnabled(false);
      if ($("btnToggleTtsLabel")) $("btnToggleTtsLabel").textContent = "Озвучка выкл.";
    }

    setGenProgress(100, "Готово!", "Открываем учебный пакет...", 4);
    renderPackageUI(pkg);
    $("generationProgressStage")?.classList.add("hidden");
    $("emptyStateStage")?.classList.add("hidden");
    $("resultsContentWrap")?.classList.remove("hidden");
  }

  // ---- Render Complete Package (Clean Student-Facing Header — ZERO model IDs or token noise!) ----
  function renderPackageUI(pkg) {
    if ($("sec2-title")) $("sec2-title").textContent = pkg.courseTitle || "Учебный пакет";

    const pillsEl = $("packageSummaryPills");
    if (pillsEl) {
      const scCount = (pkg.scenes || []).length;
      const totSec = Math.round(state.motionEngine?.totalDuration || 0);
      const durStr = totSec > 0 ? formatTime(totSec) : "";
      const termCount = (pkg.glossary || []).length;
      const quizCount = (pkg.quiz || []).length;
      const pills = [];
      if (scCount) {
        pills.push(`<span class="summary-pill"><span class="summary-pill-dot is-burg"></span>${scCount} сцен${durStr ? ` · ${durStr}` : ""}</span>`);
      }
      if (termCount) {
        pills.push(`<span class="summary-pill"><span class="summary-pill-dot"></span>${termCount} терминов</span>`);
      }
      if (quizCount) {
        pills.push(`<span class="summary-pill"><span class="summary-pill-dot is-amber"></span>${quizCount} вопросов</span>`);
      }
      pillsEl.innerHTML = pills.join("");
    }

    renderPlayerChapterPills();
    renderChapterDots();
    renderNotesAndGlossary(pkg);
    renderFullWidthMindMap(pkg);
    renderQuiz(pkg);
    updateResultTabSlider();
  }

  function renderPlayerChapterPills() {
    const strip = $("playerChapterPills");
    if (!strip || !state.motionEngine) return;
    const marks = state.motionEngine.getChapterMarks();
    strip.innerHTML = marks
      .map(
        (m, i) => `
        <button type="button" class="chapter-pill-btn ${i === 0 ? "active" : ""}" data-ch-idx="${i}" title="${escapeHtml(m.title)}">
          <span class="mono-num">0${i + 1}</span>
          <span>${escapeHtml(m.title.slice(0, 22))}${m.title.length > 22 ? "…" : ""}</span>
        </button>`
      )
      .join("");
    strip.querySelectorAll(".chapter-pill-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.motionEngine.jumpToScene(Number(btn.dataset.chIdx) || 0);
      });
    });
  }

  function updateResultTabSlider() {
    const slider = $("resultTabSlider");
    const tabs = Array.from(document.querySelectorAll("#resultTabsBar .result-tab"));
    if (!slider || !tabs.length) return;
    const activeIdx = Math.max(0, tabs.findIndex((t) => t.classList.contains("active")));
    slider.style.transform = `translateX(${activeIdx * 100}%)`;
  }

  function syncSpeechWaveform() {
    const wave = $("playerSpeechWave");
    if (!wave || !state.motionEngine) return;
    const info = state.motionEngine.getSceneAtTime(state.motionEngine.currentTime);
    const hasAudio = Boolean(info.scene?.audioBuffer);
    const speaking = state.motionEngine.isPlaying && state.motionEngine.ttsEnabled && hasAudio;
    wave.classList.toggle("is-speaking", speaking);
    wave.title = speaking ? "Идёт озвучка сцены" : (state.motionEngine.ttsEnabled ? "Озвучка на паузе" : "Режим без звука (только субтитры)");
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

    // Glossary list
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

    renderFlashcards(pkg);

    notesEl.querySelectorAll("[data-goto-scene]").forEach((btn) => {
      btn.addEventListener("click", () => jumpToVideoScene(Number(btn.dataset.gotoScene) || 0));
    });
    document.querySelectorAll("[data-term-id]").forEach((el) => {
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

  function renderFlashcards(pkg) {
    const stage = $("flashcardStage");
    const listEl = $("glossaryCardsContainer");
    const btn = $("btnToggleFlashcards");
    const glossary = pkg?.glossary || [];
    if (!stage || !glossary.length) return;

    stage.classList.toggle("hidden", !state.flashcardsOpen);
    listEl?.classList.toggle("hidden", state.flashcardsOpen);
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
        <button type="button" class="btn-primary-sm" id="btnFcFlip" style="height:32px;">${flip ? "Термин" : "Ответ"}</button>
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

  // ---- TAB 3: Full-Width Mind Map (Burgundy & Slate, ZERO Slide Numbers, Floating Popover) ----
  function renderFullWidthMindMap(pkg) {
    const container = $("mindmapContainer");
    const floatCard = $("mindmapFloatingCard");
    if (!container) return;
    floatCard?.classList.add("hidden");
    state.mmZoom = 1.0;
    state.mmPan = { x: 0, y: 0 };
    if ($("btnZoomReset")) $("btnZoomReset").textContent = "100%";

    const mm = pkg.mindMap || { centralTopic: pkg.courseTitle, centralSummary: "", branches: [] };
    const branches = (mm.branches || []).slice(0, 6);
    const isHC = document.body.classList.contains("high-contrast");

    const branchColors = isHC
      ? [
          { fill: "#18181B", stroke: "#FB7185", text: "#FFFFFF", link: "#FB7185", childFill: "#09090B" },
          { fill: "#18181B", stroke: "#FDE047", text: "#FFFFFF", link: "#FDE047", childFill: "#09090B" },
        ]
      : [
          { fill: "#FDF2F4", stroke: "#7A1C33", text: "#18181B", link: "#B83353", childFill: "#FFFFFF" },
          { fill: "#F4F3F1", stroke: "#3F3F46", text: "#18181B", link: "#71717A", childFill: "#FFFFFF" },
          { fill: "#F9F4F5", stroke: "#9F2B47", text: "#18181B", link: "#9F2B47", childFill: "#FFFFFF" },
        ];

    const measure = document.createElement("canvas").getContext("2d");
    const wrap = (txt, maxW, font, maxL = 2) => {
      measure.font = font;
      const words = String(txt || "").trim().split(/\s+/);
      const lines = [];
      let cur = "";
      for (const w of words) {
        const test = cur ? `${cur} ${w}` : w;
        if (measure.measureText(test).width <= maxW) cur = test;
        else { if (cur) lines.push(cur); cur = w; }
      }
      if (cur) lines.push(cur);
      return lines.slice(0, maxL);
    };

    const rightB = branches.filter((_, i) => i % 2 === 0);
    const leftB = branches.filter((_, i) => i % 2 === 1);
    const slotH = (b) => Math.max(92, (b.children?.length || 1) * 62 + 28);
    const sumH = (arr) => arr.reduce((a, b) => a + slotH(b), 0) + Math.max(0, arr.length - 1) * 20;

    const W = 1520;
    const H = Math.max(620, Math.max(sumH(leftB), sumH(rightB)) + 110);
    const cx = W / 2;
    const cy = H / 2;
    const rootLines = wrap(mm.centralTopic || pkg.courseTitle, 224, "800 14.5px Manrope, sans-serif", 4);
    const rootW = 256;
    const rootH = Math.max(82, rootLines.length * 21 + 32);

    const records = [{
      kind: "Главная тема",
      title: mm.centralTopic || pkg.courseTitle,
      body: mm.centralSummary || pkg.notes?.tldr || "",
      sceneIdx: 0,
    }];

    let paths = "";
    let nodes = "";

    const drawSide = (arr, isRight) => {
      if (!arr.length) return;
      const totH = sumH(arr);
      let cursorY = cy - totH / 2;

      arr.forEach((br, idx) => {
        const sh = slotH(br);
        const pal = branchColors[idx % branchColors.length];
        const sy = cursorY + sh / 2;
        cursorY += sh + 20;

        const sx = isRight ? cx + 310 : cx - 310;
        const bw = 224;
        const bLines = wrap(br.label, 192, "700 13px Manrope, sans-serif", 2);
        const bh = Math.max(54, bLines.length * 18 + 24);

        const rx1 = isRight ? cx + rootW / 2 : cx - rootW / 2;
        const rx2 = isRight ? sx - bw / 2 : sx + bw / 2;
        const rMid = (rx1 + rx2) / 2;
        paths += `<path d="M ${rx1},${cy} C ${rMid},${cy} ${rMid},${sy} ${rx2},${sy}" fill="none" stroke="${pal.link}" stroke-width="2.4" stroke-opacity="0.7" />`;

        const bRecIdx = records.length;
        records.push({
          kind: "Ключевой раздел",
          title: br.label,
          body: br.summary || "",
          sceneIdx: Math.min((pkg.scenes?.length || 1) - 1, idx),
        });

        const bTspans = bLines.map((ln, li) => `<tspan x="${sx}" y="${sy - ((bLines.length - 1) * 18) / 2 + li * 18 + 4}">${escapeHtml(ln)}</tspan>`).join("");
        nodes += `
          <g class="mm-node" data-mm-idx="${bRecIdx}" style="cursor:pointer;">
            <rect x="${sx - bw / 2}" y="${sy - bh / 2}" width="${bw}" height="${bh}" rx="14" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.8" />
            <text text-anchor="middle" fill="${pal.text}" font-family="Manrope, Inter, sans-serif" font-size="13" font-weight="700">${bTspans}</text>
          </g>`;

        const kids = (br.children || []).slice(0, 3);
        const kStep = 58;
        const kBlockH = Math.max(0, (kids.length - 1) * kStep);
        kids.forEach((ch, ki) => {
          const ty = sy - kBlockH / 2 + ki * kStep;
          const tx = isRight ? sx + 286 : sx - 286;
          const tw = 200;
          const cLines = wrap(ch.label, 174, "600 12px Inter, sans-serif", 2);
          const th = Math.max(42, cLines.length * 16 + 18);

          const x1 = isRight ? sx + bw / 2 : sx - bw / 2;
          const x2 = isRight ? tx - tw / 2 : tx + tw / 2;
          const mid = (x1 + x2) / 2;
          paths += `<path d="M ${x1},${sy} C ${mid},${sy} ${mid},${ty} ${x2},${ty}" fill="none" stroke="${pal.link}" stroke-width="1.6" stroke-dasharray="4 3" stroke-opacity="0.6" />`;

          const cRecIdx = records.length;
          records.push({
            kind: "Понятие",
            title: ch.label,
            body: ch.detail || "",
            sceneIdx: Math.min((pkg.scenes?.length || 1) - 1, idx),
          });

          const cTspans = cLines.map((ln, li) => `<tspan x="${tx}" y="${ty - ((cLines.length - 1) * 16) / 2 + li * 16 + 4}">${escapeHtml(ln)}</tspan>`).join("");
          nodes += `
            <g class="mm-node" data-mm-idx="${cRecIdx}" style="cursor:pointer;">
              <rect x="${tx - tw / 2}" y="${ty - th / 2}" width="${tw}" height="${th}" rx="11" fill="${pal.childFill}" stroke="${pal.stroke}" stroke-width="1.3" />
              <text text-anchor="middle" fill="${pal.text}" font-family="Inter, sans-serif" font-size="12" font-weight="600">${cTspans}</text>
            </g>`;
        });
      });
    };

    drawSide(rightB, true);
    drawSide(leftB, false);

    const rootTspans = rootLines.map((ln, li) => `<tspan x="${cx}" y="${cy - ((rootLines.length - 1) * 21) / 2 + li * 21 + 5}">${escapeHtml(ln)}</tspan>`).join("");
    const bgSvg = isHC ? "#0A0A0C" : "#F9F8F6";
    const rootFill = isHC ? "#FB7185" : "#7A1C33";
    const rootText = isHC ? "#09090B" : "#FFFFFF";

    container.innerHTML = `
      <svg id="mindmapSvg" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" style="background:${bgSvg};">
        <g id="mmViewport">
          ${paths}
          <g class="mm-node" data-mm-idx="0" style="cursor:pointer;">
            <rect x="${cx - rootW / 2}" y="${cy - rootH / 2}" width="${rootW}" height="${rootH}" rx="18" fill="${rootFill}" />
            <text text-anchor="middle" fill="${rootText}" font-family="Manrope, sans-serif" font-size="15" font-weight="800">${rootTspans}</text>
          </g>
          ${nodes}
        </g>
      </svg>`;

    // Click node -> open floating card (does NOT shrink map area)
    container.querySelectorAll(".mm-node").forEach((g) => {
      g.addEventListener("click", (e) => {
        e.stopPropagation();
        const rec = records[Number(g.dataset.mmIdx)];
        if (!rec || !floatCard) return;
        $("mindmapFloatingBody").innerHTML = `
          <span class="step-badge">${escapeHtml(rec.kind)}</span>
          <h4>${escapeHtml(rec.title)}</h4>
          <p>${escapeHtml(rec.body || "Ключевой элемент темы лекции.")}</p>
          <button type="button" class="btn-outline-sm mt-10" id="btnMmJumpVideo">Открыть в видео</button>`;
        floatCard.classList.remove("hidden");
        $("btnMmJumpVideo")?.addEventListener("click", () => jumpToVideoScene(rec.sceneIdx || 0));
      });
    });

    // Pan & Zoom bindings
    const svgEl = $("mindmapSvg");
    let dragging = false;
    let startPt = { x: 0, y: 0 };
    const applyTransform = () => {
      const vp = $("mmViewport");
      if (vp) vp.setAttribute("transform", `translate(${state.mmPan.x} ${state.mmPan.y}) scale(${state.mmZoom})`);
      if ($("btnZoomReset")) $("btnZoomReset").textContent = `${Math.round(state.mmZoom * 100)}%`;
    };
    svgEl?.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".mm-node")) return;
      dragging = true;
      startPt = { x: e.clientX - state.mmPan.x, y: e.clientY - state.mmPan.y };
    });
    window.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      state.mmPan = { x: e.clientX - startPt.x, y: e.clientY - startPt.y };
      applyTransform();
    });
    window.addEventListener("pointerup", () => { dragging = false; });
    svgEl?.addEventListener("wheel", (e) => {
      e.preventDefault();
      state.mmZoom = Math.max(0.55, Math.min(2.2, state.mmZoom + (e.deltaY < 0 ? 0.1 : -0.1)));
      applyTransform();
    }, { passive: false });

    state._applyMmTransform = applyTransform;
  }

  // ---- TAB 4: Exam Quiz (Instant In-Place Result Card, ZERO Scroll Jump Up!) ----
  function renderQuiz(pkg) {
    const listEl = $("quizList");
    const questions = pkg.quiz || [];
    if ($("quizCountBadge")) $("quizCountBadge").textContent = String(questions.length);
    if ($("quizScoreBox")) {
      $("quizScoreBox").textContent = "Ожидает проверки";
      $("quizScoreBox").style = "";
    }
    $("quizResultInline")?.classList.add("hidden");
    state.quizErrorsOnly = false;

    const letters = ["А", "Б", "В", "Г"];
    listEl.innerHTML = questions
      .map(
        (q, qIdx) => `
      <div class="quiz-card" data-q-idx="${qIdx}">
        <div class="quiz-q-head">
          <div class="quiz-q-title">${qIdx + 1}. ${escapeHtml(q.question)}</div>
          <div class="quiz-q-actions">
            <span class="quiz-status-pill hidden" id="quiz_status_${qIdx}"></span>
            <span class="quiz-cat-pill">${escapeHtml(q.category || "Понимание")}</span>
            ${q.hint ? `<button type="button" class="btn-quiz-hint no-print" data-hint-q="${qIdx}">Подсказка</button>` : ""}
          </div>
        </div>
        ${q.hint ? `<div class="quiz-hint-box hidden no-print" id="quiz_hint_${qIdx}">${escapeHtml(q.hint)}</div>` : ""}
        <div class="quiz-options">
          ${(q.options || [])
            .map(
              (opt, oIdx) => `
            <label class="quiz-option" data-q="${qIdx}" data-o="${oIdx}">
              <input type="radio" name="quiz_q_${qIdx}" value="${oIdx}" />
              <span class="quiz-opt-letter">${letters[oIdx] || oIdx + 1}</span>
              <span class="quiz-opt-main">${escapeHtml(opt)}</span>
              <span class="quiz-opt-tag"></span>
            </label>`
            )
            .join("")}
        </div>
        <div class="quiz-explanation hidden" id="quiz_exp_${qIdx}">
          <div class="quiz-diff-line hidden" id="quiz_diff_${qIdx}"></div>
          <div>${escapeHtml(q.explanation || "")}</div>
        </div>
      </div>`
      )
      .join("");

    listEl.querySelectorAll("[data-hint-q]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $(`quiz_hint_${btn.dataset.hintQ}`)?.classList.toggle("hidden");
      });
    });
  }

  function checkQuizInPlace() {
    if (!state.currentPkg?.quiz?.length) return;
    const questions = state.currentPkg.quiz;
    let correct = 0;
    let wrong = 0;
    let skipped = 0;

    questions.forEach((q, qIdx) => {
      const card = document.querySelector(`.quiz-card[data-q-idx="${qIdx}"]`);
      const statusEl = $(`quiz_status_${qIdx}`);
      const diffEl = $(`quiz_diff_${qIdx}`);
      const chosen = document.querySelector(`input[name="quiz_q_${qIdx}"]:checked`);
      const chosenIdx = chosen ? parseInt(chosen.value, 10) : -1;
      const isOk = chosenIdx === q.correctIndex;
      const isSkip = chosenIdx === -1;

      if (isOk) correct++;
      else if (isSkip) skipped++;
      else wrong++;

      if (card) {
        card.classList.remove("is-correct", "is-wrong", "hidden");
        card.classList.add(isOk ? "is-correct" : "is-wrong");
      }
      if (statusEl) {
        statusEl.className = `quiz-status-pill ${isOk ? "is-correct" : isSkip ? "is-skipped" : "is-wrong"}`;
        statusEl.textContent = isOk ? "Верно" : isSkip ? "Без ответа" : "Ошибка";
      }

      document.querySelectorAll(`.quiz-option[data-q="${qIdx}"]`).forEach((optEl) => {
        const oIdx = parseInt(optEl.dataset.o, 10);
        const inp = optEl.querySelector("input");
        const tag = optEl.querySelector(".quiz-opt-tag");
        if (inp) inp.disabled = true;
        optEl.classList.remove("correct", "wrong", "dimmed");
        if (oIdx === q.correctIndex) {
          optEl.classList.add("correct");
          if (tag) tag.textContent = oIdx === chosenIdx ? "Ваш выбор · Верно" : "Правильный ответ";
        } else if (oIdx === chosenIdx) {
          optEl.classList.add("wrong");
          if (tag) tag.textContent = "Ваш выбор";
        } else {
          optEl.classList.add("dimmed");
          if (tag) tag.textContent = "";
        }
      });

      if (diffEl) {
        if (isOk) {
          diffEl.classList.add("hidden");
        } else {
          diffEl.textContent = isSkip
            ? `Правильный ответ: ${q.options[q.correctIndex]}`
            : `Правильный вариант: ${q.options[q.correctIndex]}`;
          diffEl.classList.remove("hidden");
        }
      }
      $(`quiz_exp_${qIdx}`)?.classList.remove("hidden");
    });

    const total = questions.length;
    const pct = Math.round((correct / total) * 100);
    const issues = wrong + skipped;

    // Update top header badge
    const topScore = $("quizScoreBox");
    if (topScore) {
      topScore.textContent = `Верно: ${correct} из ${total} (${pct}%)`;
      topScore.style.borderColor = issues === 0 ? "var(--success)" : "var(--primary)";
      topScore.style.color = issues === 0 ? "var(--success)" : "var(--primary)";
    }

    // Show inline result card RIGHT HERE below the button — ZERO auto-scroll up!
    const inlineCard = $("quizResultInline");
    if (inlineCard) {
      $("quizInlineTitle").textContent = `Верно: ${correct} из ${total}${issues > 0 ? ` · Ошибок/пропусков: ${issues}` : " — отличный результат!"}`;
      $("quizInlineSub").textContent = issues > 0
        ? "Подробные объяснения уже открыты в каждой карточке вопросов выше."
        : "Вы уверенно усвоили все ключевые концепции лекции.";
      $("quizInlinePct").textContent = `${pct}%`;
      $("quizInlineBar").style.width = `${pct}%`;
      $("quizInlineBar").style.background = pct >= 70 ? "var(--success)" : "var(--primary)";

      const btnFilter = $("btnQuizFilterErrors");
      if (btnFilter) {
        btnFilter.classList.toggle("hidden", issues === 0);
        btnFilter.textContent = `Показать только ошибки (${issues})`;
      }
      inlineCard.classList.remove("hidden");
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
    const clone = svg.cloneNode(true);
    clone.querySelector("#mmViewport")?.removeAttribute("transform");
    const xml = new XMLSerializer().serializeToString(clone);
    if (!asPng) {
      downloadBlob(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }), "mindmap.svg");
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = 1600;
      c.height = 900;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#F9F8F6";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => { if (b) downloadBlob(b, "mindmap.png"); URL.revokeObjectURL(url); }, "image/png");
    };
    img.src = url;
  }

  // ---- Init All Event Bindings ----
  function initApp() {
    // Initialize Motion Graphics 2D Engine v3
    const canvas = $("animationCanvas");
    state.motionEngine = new window.LectureMotionEngine(canvas);
    state.motionEngine.setReducedMotion(state.reducedMotion);
    state.motionEngine.setSubtitleScale(state.subtitleScale);
    document.body.classList.toggle("reduced-motion", state.reducedMotion);
    $("btnReducedMotion")?.classList.toggle("active", state.reducedMotion);
    document.querySelectorAll("#subtitleScaleGroup .btn-sub-scale").forEach((b) => {
      b.classList.toggle("active", b.dataset.subScale === state.subtitleScale);
    });

    state.motionEngine.onPlayStateChange = (playing, hasStarted) => {
      $("playIconSvg")?.classList.toggle("hidden", playing);
      $("pauseIconSvg")?.classList.toggle("hidden", !playing);
      const bigBtn = $("stageBigPlayBtn");
      if (bigBtn) {
        bigBtn.classList.toggle("hidden", playing);
        // Once paused mid-video, dock Play badge neatly to top-right corner so diagram stays 100% visible!
        bigBtn.classList.toggle("is-paused-corner", !playing && Boolean(hasStarted));
      }
      $("btnPlayPause")?.setAttribute("aria-label", playing ? "Пауза" : "Воспроизвести");
      syncSpeechWaveform();
    };

    state.motionEngine.onTimeUpdate = (cur, tot, sceneIdx, totalScenes) => {
      if ($("currentTimeLabel")) $("currentTimeLabel").textContent = formatTime(cur);
      if ($("totalTimeLabel")) $("totalTimeLabel").textContent = formatTime(tot);
      if ($("sceneCounterLabel")) $("sceneCounterLabel").textContent = `Сцена ${sceneIdx + 1} из ${totalScenes}`;
      document.querySelectorAll("#playerChapterPills .chapter-pill-btn").forEach((btn) => {
        btn.classList.toggle("active", Number(btn.dataset.chIdx) === sceneIdx);
      });
      const scrubber = $("videoScrubber");
      if (scrubber && tot > 0) scrubber.value = String(Math.round((cur / tot) * 1000));
      syncSpeechWaveform();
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

    // Player controls + Subtitle size (M/L/XL) + Keyboard shortcuts
    $("btnPlayPause")?.addEventListener("click", () => state.motionEngine.togglePlay());
    $("canvasWrapper")?.addEventListener("click", () => state.motionEngine.togglePlay());
    $("canvasWrapper")?.addEventListener("dblclick", () => {
      const col = document.querySelector(".player-column");
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else col?.requestFullscreen?.().catch(() => {});
    });
    $("btnFullscreen")?.addEventListener("click", () => {
      const col = document.querySelector(".player-column");
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else col?.requestFullscreen?.().catch(() => {});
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
    $("playbackSpeedSelect")?.addEventListener("change", (e) => {
      state.motionEngine.setPlaybackSpeed(parseFloat(e.target.value) || 1.0);
    });
    $("btnToggleTts")?.addEventListener("click", () => {
      const next = !state.motionEngine.ttsEnabled;
      state.motionEngine.setTtsEnabled(next);
      if ($("btnToggleTtsLabel")) $("btnToggleTtsLabel").textContent = next ? "Озвучка вкл." : "Озвучка выкл.";
      syncSpeechWaveform();
    });
    document.querySelectorAll("#subtitleScaleGroup .btn-sub-scale").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sc = btn.dataset.subScale || "m";
        state.subtitleScale = sc;
        localStorage.setItem("lai_v3_sub_scale", sc);
        document.querySelectorAll("#subtitleScaleGroup .btn-sub-scale").forEach((b) => b.classList.toggle("active", b === btn));
        state.motionEngine.setSubtitleScale(sc);
      });
    });

    // Keyboard shortcuts when Video tab is visible
    document.addEventListener("keydown", (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      const animActive = $("tab-animation")?.classList.contains("active") && !$("resultsContentWrap")?.classList.contains("hidden");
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

    // Video export
    $("btnExportVideoTop")?.addEventListener("click", async () => {
      if (!state.motionEngine?.scenes?.length) return;
      $("recordingIndicator")?.classList.remove("hidden");
      try {
        const blob = await state.motionEngine.exportVideo((p) => {
          if ($("recordingProgressText")) $("recordingProgressText").textContent = `${p}%`;
        });
        if (blob) downloadBlob(blob, `${(state.currentPkg?.courseTitle || "lecture").slice(0, 36)}.webm`);
      } catch (err) {
        showToast(err.message || "Не удалось записать видео.", "error");
      } finally {
        $("recordingIndicator")?.classList.add("hidden");
      }
    });
    $("btnCancelVideoExport")?.addEventListener("click", () => state.motionEngine.cancelExport());

    // Sidebar toggle, Onboarding, New Lecture
    $("btnToggleSidebar")?.addEventListener("click", () => $("studioWorkspace")?.classList.toggle("sidebar-collapsed"));
    $("btnHideOnboarding")?.addEventListener("click", () => $("onboardingStrip")?.classList.add("hidden"));
    $("btnNewLecture")?.addEventListener("click", () => {
      state.motionEngine.pause();
      state.currentPkg = null;
      if ($("courseTitleInput")) $("courseTitleInput").value = "";
      if ($("lectureTextInput")) $("lectureTextInput").value = "";
      if ($("glossaryInput")) $("glossaryInput").value = "";
      if ($("uploadedFilesList")) $("uploadedFilesList").innerHTML = "";
      $("resultsContentWrap")?.classList.add("hidden");
      $("generationProgressStage")?.classList.add("hidden");
      $("emptyStateStage")?.classList.remove("hidden");
      if (state.historyOpen) closeHistoryView();
      showToast("Готово к новой лекции.", "info");
    });

    // Accessibility controls
    const setFont = (scale, activeId) => {
      document.documentElement.style.setProperty("--font-scale", String(scale));
      ["btnFontNormal", "btnFontLarge", "btnFontXLarge"].forEach((id) => $(id)?.classList.toggle("active", id === activeId));
    };
    $("btnFontNormal")?.addEventListener("click", () => setFont(1, "btnFontNormal"));
    $("btnFontLarge")?.addEventListener("click", () => setFont(1.12, "btnFontLarge"));
    $("btnFontXLarge")?.addEventListener("click", () => setFont(1.24, "btnFontXLarge"));
    $("btnContrast")?.addEventListener("click", () => {
      const on = document.body.classList.toggle("high-contrast");
      $("btnContrast")?.classList.toggle("active", on);
      if (state.motionEngine) {
        state.motionEngine.highContrast = on;
        state.motionEngine.renderFrame(state.motionEngine.currentTime);
      }
      if (state.currentPkg) renderFullWidthMindMap(state.currentPkg);
    });
    $("btnReducedMotion")?.addEventListener("click", () => {
      state.reducedMotion = !state.reducedMotion;
      localStorage.setItem("lai_v3_reduced_motion", state.reducedMotion ? "1" : "0");
      document.body.classList.toggle("reduced-motion", state.reducedMotion);
      $("btnReducedMotion")?.classList.toggle("active", state.reducedMotion);
      if (state.motionEngine) state.motionEngine.setReducedMotion(state.reducedMotion);
      showToast(state.reducedMotion ? "Спокойный режим включён (декоративные анимации отключены)." : "Плавные анимации включены.", "info", 2400);
    });

    // Input tabs & History toggle with explicit exit!
    document.querySelectorAll(".input-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        state.lastInputTab = tab.dataset.inputTab;
        closeHistoryView();
      });
    });
    $("btnToggleHistoryView")?.addEventListener("click", () => {
      if (state.historyOpen) closeHistoryView();
      else openHistoryView();
    });
    $("btnCloseHistoryView")?.addEventListener("click", closeHistoryView);
    $("btnCloseHistoryX")?.addEventListener("click", closeHistoryView);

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

    // File upload
    const dz = $("dropzone");
    const fi = $("fileInput");
    $("btnSelectFiles")?.addEventListener("click", (e) => { e.stopPropagation(); fi?.click(); });
    dz?.addEventListener("click", () => fi?.click());
    dz?.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
    dz?.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz?.addEventListener("drop", (e) => { e.preventDefault(); dz.classList.remove("dragover"); handleFilesUpload(e.dataTransfer.files); });
    fi?.addEventListener("change", (e) => { handleFilesUpload(e.target.files); fi.value = ""; });

    // Result tabs (with Linear GPU sliding indicator)
    document.querySelectorAll(".result-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const target = tab.dataset.tab;
        if (target !== "animation") state.motionEngine.pause();
        document.querySelectorAll(".result-tab").forEach((t) => t.classList.toggle("active", t === tab));
        document.querySelectorAll(".result-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
        updateResultTabSlider();
      });
    });

    // Notes controls
    document.querySelectorAll(".btn-notes-mode").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.notesMode = btn.dataset.notesMode;
        document.querySelectorAll(".btn-notes-mode").forEach((b) => b.classList.toggle("active", b === btn));
        if (state.currentPkg) renderNotesAndGlossary(state.currentPkg);
      });
    });
    $("glossarySearchInput")?.addEventListener("input", (e) => {
      state.glossaryQuery = e.target.value || "";
      if (state.currentPkg) renderNotesAndGlossary(state.currentPkg);
    });
    $("btnToggleFlashcards")?.addEventListener("click", () => {
      state.flashcardsOpen = !state.flashcardsOpen;
      state.flashcardFlipped = false;
      if (state.currentPkg) renderFlashcards(state.currentPkg);
    });
    $("btnClosePopover")?.addEventListener("click", closeTermPopover);
    $("termPopoverBackdrop")?.addEventListener("click", closeTermPopover);

    // Mind Map controls
    $("btnZoomIn")?.addEventListener("click", () => { state.mmZoom = Math.min(2.2, state.mmZoom + 0.15); state._applyMmTransform?.(); });
    $("btnZoomOut")?.addEventListener("click", () => { state.mmZoom = Math.max(0.55, state.mmZoom - 0.15); state._applyMmTransform?.(); });
    $("btnZoomReset")?.addEventListener("click", () => { state.mmZoom = 1.0; state.mmPan = { x: 0, y: 0 }; state._applyMmTransform?.(); });
    $("btnDownloadSvg")?.addEventListener("click", () => exportMindMap(false));
    $("btnDownloadPng")?.addEventListener("click", () => exportMindMap(true));
    $("btnCloseMmCard")?.addEventListener("click", () => $("mindmapFloatingCard")?.classList.add("hidden"));

    // Quiz controls (NO forced jump up!)
    $("btnCheckQuiz")?.addEventListener("click", checkQuizInPlace);
    $("btnResetQuiz")?.addEventListener("click", () => { if (state.currentPkg) renderQuiz(state.currentPkg); });
    $("btnQuizFilterErrors")?.addEventListener("click", () => {
      state.quizErrorsOnly = !state.quizErrorsOnly;
      document.querySelectorAll("#quizList .quiz-card").forEach((c) => {
        c.classList.toggle("hidden", state.quizErrorsOnly && c.classList.contains("is-correct"));
      });
      $("btnQuizFilterErrors").textContent = state.quizErrorsOnly ? "Показать все вопросы" : "Показать только ошибки";
    });
    $("btnQuizScrollTop")?.addEventListener("click", () => {
      document.querySelector("#tab-quiz .quiz-header")?.scrollIntoView({ behavior: "smooth", block: "start" });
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
    document.addEventListener("click", () => document.querySelectorAll(".dropdown-menu").forEach((m) => m.classList.add("hidden")));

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
        if (state.user) state.user.credits = data.credits;
        renderAuthUI();
        openBillingModal();
        showToast(`Начислено +${data.package.credits} генераций (демо-режим).`, "success");
      });
    });

    // Presets modal
    const openPresets = () => $("presetsModal")?.classList.remove("hidden");
    $("btnOpenPresetsModal")?.addEventListener("click", openPresets);
    $("btnEmptyTryPreset")?.addEventListener("click", openPresets);
    $("btnClosePresetsModal")?.addEventListener("click", closeAllModals);
    document.querySelectorAll("[data-preset-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.presetKey;
        const p = window.LECTURE_PRESETS?.[key];
        if (!p) return;
        closeAllModals();
        if (state.historyOpen) closeHistoryView();
        $("courseTitleInput").value = p.courseTitle || "";
        $("lectureTextInput").value = p.lectureText || "";
        $("glossaryInput").value = p.glossaryText || "";
        if (key === "kz") {
          state.outputLang = "kk";
          document.querySelectorAll("#outputLangSwitch .btn-lang").forEach((b) => b.classList.toggle("active", b.dataset.lang === "kk"));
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
      $("btnResetLive")?.classList.remove("hidden");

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
    $("btnResetLive")?.addEventListener("click", () => {
      $("liveCaptionsScreen").innerHTML = `<div class="live-placeholder">Нажмите «Начать запись» во время лекции...</div>`;
    });

    // Close modals on backdrop click or Escape
    document.querySelectorAll(".modal-backdrop").forEach((m) => {
      m.addEventListener("click", (e) => { if (e.target === m) closeAllModals(); });
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { closeAllModals(); closeTermPopover(); }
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
