(function () {
  "use strict";

  // ===========================================================================
  // ===== Compatibility Polyfills (APIs missing on old TV browsers)
  // ===========================================================================
  // The bundle is built with `--target=es2015` (see package.json), so async
  // functions are lowered to generators and nothing here needs a syntax level
  // above ES2015. The runtime also needs Fetch and URL.searchParams; older
  // television browsers without those APIs get the compatibility notice.
  //
  // The APIs below post-date Chrome 49, so they are filled in here:
  //   • Promise.prototype.finally  → added Chrome 63  (breaks ALL fetch calls)
  //   • String.prototype.padStart  → added Chrome 57  (breaks accent-color theme)
  //   • Object.entries             → added Chrome 54  (breaks Arabic digits)
  //
  // These polyfills must come first so every function below can rely on them.
  // Written in ES5 syntax intentionally to survive even older engines.
  // ===========================================================================

  // Polyfill: Promise.prototype.finally
  // Absence causes withTimeout() / safeFetchSnapshot() / safeFetchStatus() to
  // throw "is not a function" on every fetch, making the screen stuck forever.
  if (typeof Promise !== "undefined" && typeof Promise.prototype.finally !== "function") {
    Promise.prototype.finally = function finallyPolyfill(onFinally) {
      var P = this.constructor || Promise;
      return this.then(
        function (value) {
          return P.resolve(typeof onFinally === "function" ? onFinally() : undefined).then(function () {
            return value;
          });
        },
        function (reason) {
          return P.resolve(typeof onFinally === "function" ? onFinally() : undefined).then(function () {
            throw reason;
          });
        }
      );
    };
  }

  // Polyfill: String.prototype.padStart
  // Absence causes rgbToHex() to throw, breaking custom accent-color theming.
  if (typeof String.prototype.padStart !== "function") {
    String.prototype.padStart = function padStartPolyfill(targetLength, padString) {
      var str = String(this);
      var fill = padString === undefined || padString === null ? " " : String(padString);
      var needed = (targetLength | 0) - str.length;
      if (needed <= 0 || !fill) return str;
      var result = "";
      while (result.length < needed) result += fill;
      return result.slice(0, needed) + str;
    };
  }

  // Polyfill: Object.entries
  // Absence throws inside the Arabic-digit mapping, which runs on every clock
  // tick, so the board would stop updating its time on Chrome 49-53.
  if (typeof Object.entries !== "function") {
    Object.entries = function entriesPolyfill(obj) {
      var out = [];
      for (var key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) out.push([key, obj[key]]);
      }
      return out;
    };
  }

  // ===========================================================================
  // ===== Helpers =====
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;

  const safeText = (x) => (x === null || x === undefined ? "" : String(x));
  const fmt2 = (n) => {
    n = Number(n) || 0;
    return n < 10 ? "0" + n : String(n);
  };
  const clamp = (n, a, b) => {
    n = Number(n) || 0;
    return Math.max(a, Math.min(b, n));
  };

  function screenSetting(name, fallback) {
    try {
      const value = document.body && document.body.dataset
        ? document.body.dataset[name]
        : undefined;
      if (value === undefined || value === null || value === "") return fallback;
      return String(value);
    } catch (e) {
      return fallback;
    }
  }

  function screenFlag(name, fallback) {
    const value = screenSetting(name, fallback ? "1" : "0").toLowerCase();
    return value !== "0" && value !== "false" && value !== "no" && value !== "off";
  }

  // A manager opening the board from the dashboard is looking, not broadcasting.
  // Preview mode tells the server not to hand this browser the screen's single
  // device slot — otherwise the laptop wins it and the TV is locked out. Its
  // realtime updates use a separate, session-authenticated read-only socket.
  var IS_PREVIEW = (function readPreviewMode() {
    try {
      return screenSetting("previewMode", "0") === "1";
    } catch (e) {
      return false;
    }
  })();

  function notifyPreviewHost(state, detail) {
    if (!IS_PREVIEW || window.parent === window) return;
    try {
      window.parent.postMessage({
        source: "school-display-preview",
        state: safeText(state),
        detail: detail && typeof detail === "object" ? detail : {},
      }, window.location.origin);
    } catch (e) {}
  }

  function applyPreviewHeaders(headers) {
    if (IS_PREVIEW) headers["X-Display-Preview"] = "1";
    return headers;
  }

  function applyPreviewParam(url) {
    try {
      if (IS_PREVIEW) url.searchParams.set("preview", "1");
    } catch (e) {}
    return url;
  }

  function setTextIfChanged(el, next) {
    if (!el) return false;
    const v = safeText(next);
    if (el.textContent !== v) {
      el.textContent = v;
      return true;
    }
    return false;
  }

  function toggleHidden(el, hidden) {
    if (!el) return;
    // Use a dedicated hide utility to avoid CSS-lint conflicts with Tailwind display classes (e.g., flex).
    // Keep backward compatibility by toggling both.
    if (hidden) {
      el.classList.add("u-hidden");
      el.classList.add("hidden");
    } else {
      el.classList.remove("u-hidden");
      el.classList.remove("hidden");
    }
  }

  function toArabicDigits(v) {
    if (v === null || v === undefined) return "";
    return String(v).replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]);
  }

  function normSpeed(x, def) {
    const v = Number(x);
    if (!isFinite(v) || v <= 0) return def;
    return clamp(v, 0.05, 5);
  }

  function motionSpeed(overrideKey, bootKey, schoolSpeed, previous) {
    // Previously cached HTML only recorded the effective boot value.
    const key = overrideKey in document.body.dataset ? overrideKey : bootKey;
    return normSpeed(screenSetting(key, schoolSpeed), previous);
  }

  function isDebug() {
    try {
      return new URLSearchParams(window.location.search).get("debug") === "1";
    } catch (e) {
      return false;
    }
  }

  /**
   * Does this browser honour `gap` on a flex container?
   *
   * Chrome shipped `gap` for grid in 57 but only for flex in 84, and `@supports
   * (gap: 1px)` returns true across that whole range — the property exists, it
   * just does nothing in flex. So the only reliable test is to measure it: a
   * two-item column flex box with a 1px gap is 2px tall without support and 3px
   * tall with it. The result feeds `body[data-nogap="1"]`, which
   * display-legacy.css turns into margin-based spacing.
   */
  var _flexGapSupported = null;
  function supportsFlexGap() {
    if (_flexGapSupported !== null) return _flexGapSupported;
    try {
      var probe = document.createElement("div");
      probe.style.display = "flex";
      probe.style.flexDirection = "column";
      probe.style.rowGap = "1px";
      probe.style.position = "absolute";
      probe.style.visibility = "hidden";
      probe.appendChild(document.createElement("div"));
      probe.appendChild(document.createElement("div"));
      document.body.appendChild(probe);
      _flexGapSupported = probe.scrollHeight === 1;
      probe.parentNode.removeChild(probe);
    } catch (e) {
      // If the probe cannot run, assume support: adding margins to a browser
      // that already honours gap would double every spacing on the board.
      _flexGapSupported = true;
    }
    return _flexGapSupported;
  }

  function isLiteMode() {
    try {
      const qs = new URLSearchParams(window.location.search);
      const v = (qs.get("lite") || qs.get("liteMode") || "").trim().toLowerCase();
      if (v === "1" || v === "true" || v === "yes") return true;
      if (v === "0" || v === "false" || v === "no") return false;
    } catch (e) {}

    // The server already resolved lite mode from the User-Agent and rendered it
    // into the body, so the heavy design never painted. Honour that decision
    // instead of re-deciding it and flipping the attribute back to "0".
    try {
      var serverLite = document.body && document.body.dataset
        ? String(document.body.dataset.lite || "").trim()
        : "";
      if (serverLite === "1") return true;
    } catch (e) {}

    // ✅ كشف شاشات التلفاز الذكية بناءً على User Agent
    try {
      const ua = String(navigator.userAgent || "").toLowerCase();
      if (
        ua.includes("smarttv") ||
        ua.includes("hbbtv") ||
        ua.includes("tizen") ||
        ua.includes("web0s") ||
        ua.includes("webos") ||
        ua.includes("netcast") ||
        ua.includes("viera") ||
        ua.includes("nettv") ||
        ua.includes("philipstv") ||
        ua.includes("googletv") ||
        ua.includes("crkey") ||
        ua.includes("firetv") ||
        ua.includes("aftm") ||
        ua.includes("aftt") ||
        ua.includes("roku") ||
        ua.includes("vidaa") ||
        ua.includes("saphi")
      ) {
        return true;
      }
    } catch (e) {}

    // ✅ كشف الأجهزة الضعيفة بناءً على عدد الأنوية والذاكرة
    try {
      const hc = Number(navigator.hardwareConcurrency || 0);
      if (hc && hc <= 2) return true;
    } catch (e) {}

    try {
      const mem = Number(navigator.deviceMemory || 0);
      if (mem && mem <= 2) return true;
    } catch (e) {}

    // ✅ كشف الشاشات الكبيرة مع معالج ضعيف (تلفازات بـ 4 أنوية لكن GPU ضعيف)
    try {
      const sw = Number(window.screen && window.screen.width || 0);
      const sh = Number(window.screen && window.screen.height || 0);
      const hc = Number(navigator.hardwareConcurrency || 0);
      const mem = Number(navigator.deviceMemory || 0);
      // شاشة كبيرة (1080p+) مع أقل من 4GB ذاكرة → غالباً تلفاز
      if (sw >= 1920 && sh >= 1080 && mem > 0 && mem <= 4) return true;
      // شاشة كبيرة مع 4 أنوية فقط وبدون ماوس → غالباً تلفاز
      if (sw >= 1920 && sh >= 1080 && hc > 0 && hc <= 4) {
        try {
          // لا يوجد pointer دقيق = ليس حاسوب عادي
          if (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) return true;
          if (window.matchMedia && !window.matchMedia("(hover: hover)").matches) return true;
        } catch (e) {}
      }
    } catch (e) {}

    return false;
  }

  // ===== Compat: nullish-coalesce helper (TV browsers < Chrome 80) =====
  function _nc(a, b) { return (a !== null && a !== undefined) ? a : b; }

  // ===== DOM =====
  const dom = {};
  function bindDom() {
    // Prefer scaling the stage (if present) so fixed-position UI (e.g. fullscreen button)
    // remains truly fixed to the viewport.
    dom.fitStage = document.getElementById("fitStage");
    dom.fitViewport = document.getElementById("fitRoot");
    dom.fitRoot = dom.fitStage || dom.fitViewport;

    dom.schoolLogo = $("schoolLogo");
    dom.schoolLogoFallback = $("schoolLogoFallback");
    dom.schoolName = $("schoolName");
    dom.dateG = $("dateGregorian");
    dom.dateH = $("dateHijri");
    dom.clock = $("clock");
    dom.boardStatusText = $("boardStatusText");

    dom.alertContainer = $("alertContainer");
    dom.alertTitle = $("alertTitle");
    dom.alertDetails = $("alertDetails");
    dom.alertMedia = $("alertMedia");
    dom.alertImage = $("alertImage");
    dom.alertQr = $("alertQr");
    dom.alertQrCode = $("alertQrCode");
    dom.alertQrLabel = $("alertQrLabel");
    dom.occasionThemeDecor = $("occasionThemeDecor");
    dom.occasionThemeBadge = $("occasionThemeBadge");
    dom.occasionThemeBadgeIcon = $("occasionThemeBadgeIcon");
    dom.occasionThemeBadgeLabel = $("occasionThemeBadgeLabel");
    dom.occasionThemeSymbolOne = $("occasionThemeSymbolOne");
    dom.occasionThemeSymbolTwo = $("occasionThemeSymbolTwo");
    dom.occasionHero = $("occasionHero");
    dom.occasionHeroIcon = $("occasionHeroIcon");
    dom.occasionHeroLabel = $("occasionHeroLabel");
    dom.occasionHeroTitle = $("occasionHeroTitle");
    dom.occasionHeroBody = $("occasionHeroBody");
    dom.occasionHeroTagline = $("occasionHeroTagline");

    dom.badgeKind = $("badgeKind");
    dom.heroRange = $("heroRange");
    dom.heroTitle = $("heroTitle");
    dom.activityLabel = $("activityLabel");
    dom.currentScheduleList = $("currentScheduleList");

    dom.circleProgress = $("circleProgress");
    dom.countdown = $("countdown");
    dom.countdownGlyph = $("countdownGlyph");
    dom.countdownLabel = $("countdownLabel");
    dom.progressBar = $("progressBar");

    dom.miniSchedule = $("miniSchedule");
    dom.nextLabel = $("nextLabel");
    dom.dayTimelinePanel = $("dayTimelinePanel");

    dom.exSlot = $("exSlot");
    dom.exIndex = $("exIndex");
    dom.exTotal = $("exTotal");

    dom.exCard = $("exCard");
    dom.dutyCard = $("dutyCard");
    dom.dutySlot = $("dutySlot");
    dom.dutyTrack = $("dutyTrack");
    dom.dutyTotal = $("dutyTotal");

    dom.pcCount = $("pcCount");
    dom.periodClassesTrack = $("periodClassesTrack");
    dom.periodCardTitle = $("periodCardTitle");
    dom.examNotice = $("examNotice");
    dom.periodCard = $("periodCard");

    dom.sbCount = $("sbCount");
    dom.standbyTrack = $("standbyTrack");
    dom.standbyCard = $("standbyCard");

    // Blocking overlay
    dom.blocker = $("blocker");
    dom.blockerTitle = $("blockerTitle");
    dom.blockerDetails = $("blockerDetails");
    dom.blockerLink = $("blockerLink");
    dom.blockerStatusText = $("blockerStatusText");
    dom.blockerEyebrow = $("blockerEyebrow");
    dom.blockerGuideTitle = $("blockerGuideTitle");
    dom.blockerGuideIntro = $("blockerGuideIntro");
    dom.blockerStepOne = $("blockerStepOne");
    dom.blockerStepTwo = $("blockerStepTwo");
    dom.blockerStepThree = $("blockerStepThree");
    dom.blockerFootnote = $("blockerFootnote");
    dom.blockerRetryBtn = $("blockerRetryBtn");

    if (dom.blockerRetryBtn && !dom.blockerRetryBtn.dataset.bound) {
      dom.blockerRetryBtn.dataset.bound = "1";
      dom.blockerRetryBtn.addEventListener("click", function () {
        try {
          window.location.reload();
        } catch (e) {
          window.location.href = window.location.href;
        }
      });
    }

    // Robust logo fallback (in case a provided logo URL 404s)
    if (dom.schoolLogo && !dom.schoolLogo.dataset._fallbackBound) {
      dom.schoolLogo.dataset._fallbackBound = "1";
      dom.schoolLogo.addEventListener(
        "error",
        () => {
          const fallback =
            safeText(dom.schoolLogo.getAttribute("data-fallback-src")) ||
            safeText(dom.schoolLogo.getAttribute("data-fallback")) ||
            "";
          if (!fallback) return;
          // avoid infinite loop if fallback also fails
          if (dom.schoolLogo.src && dom.schoolLogo.src.indexOf(fallback) >= 0) return;
          dom.schoolLogo.src = fallback;
        },
        listenerOpts({ passive: true })
      );
    }
  }

  // ===== Blocking overlay helpers =====
  let isBlocked = false;
  function showBlocker(title, details, kind) {
    isBlocked = true;
    var blockerKind = safeText(kind || "").toLowerCase();
    if (blockerKind !== "binding" && blockerKind !== "device" && blockerKind !== "access") {
      var blockerText = (safeText(title) + " " + safeText(details)).toLowerCase();
      blockerKind = /جهاز آخر|مربوط|مرتبطة|مفعّلة/.test(blockerText) ? "binding" : "access";
    }
    if (dom.blocker) dom.blocker.setAttribute("data-kind", blockerKind);
    if (dom.blockerTitle) dom.blockerTitle.textContent = safeText(title);
    if (dom.blockerDetails) dom.blockerDetails.textContent = safeText(details);
    if (dom.blockerLink) {
      var screenId = safeText(document.body && document.body.dataset ? document.body.dataset.screenId : "");
      dom.blockerLink.textContent = screenId ? "شاشة رقم " + screenId : "شاشة العرض الحالية";
    }

    var copy = blockerKind === "binding" ? {
      status: "الارتباط محمي",
      eyebrow: "حماية ارتباط الشاشة",
      guideTitle: "لتفعيلها على هذا الجهاز",
      guideIntro: "نفّذ الخطوات التالية من حساب مسؤول المدرسة:",
      stepOne: "افتح لوحة التحكم من هاتف أو جهاز كمبيوتر.",
      stepTwo: "انتقل إلى شاشات العرض واختر هذه الشاشة.",
      stepThree: "اضغط فك ارتباط الجهاز، ثم أعد التحقق هنا.",
      footnote: "لن تحتاج إلى إنشاء رابط جديد بعد فك الارتباط.",
    } : blockerKind === "device" ? {
      status: "الجهاز غير معرّف",
      eyebrow: "إعداد جهاز العرض",
      guideTitle: "لإكمال إعداد هذا الجهاز",
      guideIntro: "تحقق من إعداد الشاشة بهذه الخطوات:",
      stepOne: "أعد فتح رابط الشاشة الأساسي على هذا الجهاز.",
      stepTwo: "تأكد من استخدام نافذة متصفح عادية وليست خاصة.",
      stepThree: "إذا استمرت المشكلة، أعد ربط الشاشة من لوحة التحكم.",
      footnote: "سيبدأ العرض تلقائيًا بعد التحقق من الجهاز.",
    } : {
      status: "العرض متوقف مؤقتًا",
      eyebrow: "تنبيه شاشة العرض",
      guideTitle: "للتحقق من إعداد الشاشة",
      guideIntro: "يمكن لمسؤول المدرسة مراجعة ما يلي:",
      stepOne: "تحقق من فتح رابط شاشة العرض الصحيح.",
      stepTwo: "راجع حالة الشاشة من قسم شاشات العرض.",
      stepThree: "أعد تحميل الصفحة بعد تحديث الإعدادات.",
      footnote: "لن تتأثر بيانات الجدول أو محتوى المدرسة.",
    };
    if (dom.blockerStatusText) dom.blockerStatusText.textContent = copy.status;
    if (dom.blockerEyebrow) dom.blockerEyebrow.textContent = copy.eyebrow;
    if (dom.blockerGuideTitle) dom.blockerGuideTitle.textContent = copy.guideTitle;
    if (dom.blockerGuideIntro) dom.blockerGuideIntro.textContent = copy.guideIntro;
    if (dom.blockerStepOne) dom.blockerStepOne.textContent = copy.stepOne;
    if (dom.blockerStepTwo) dom.blockerStepTwo.textContent = copy.stepTwo;
    if (dom.blockerStepThree) dom.blockerStepThree.textContent = copy.stepThree;
    if (dom.blockerFootnote) dom.blockerFootnote.textContent = copy.footnote;

    if (blockerKind === "binding") {
      if (dom.blockerStepOne) dom.blockerStepOne.innerHTML = "افتح <b>لوحة التحكم</b> من هاتف أو جهاز كمبيوتر.";
      if (dom.blockerStepTwo) dom.blockerStepTwo.innerHTML = "انتقل إلى <b>شاشات العرض</b> واختر هذه الشاشة.";
      if (dom.blockerStepThree) dom.blockerStepThree.innerHTML = "اضغط <b>فك ارتباط الجهاز</b>، ثم أعد التحقق هنا.";
    }
    toggleHidden(dom.blocker, false);
  }
  function stopPolling() {
    clearNamedTimer("poll");
    if (ctrl) {
      try {
        ctrl.abort();
      } catch (e) {}
    }
  }

  // ===== Viewport var =====
  function setVhVar() {
    // Not needed anymore - using native 100vh
    return;
  }

  // ===== Professional Auto-fit for TV displays =====
  function isFitDisabled() {
    try {
      const qs = new URLSearchParams(window.location.search);
      const v = (qs.get("fit") || qs.get("autofit") || "").trim().toLowerCase();
      if (v === "0" || v === "false" || v === "no") return true;
    } catch (e) {}
    return false;
  }

  function getFitMargin() {
    // Optional safe margin for overscan TVs.
    // Default is full-fill (1.0). Use ?fitMargin=0.95 when needed.
    let m = 1.0;
    try {
      const qs = new URLSearchParams(window.location.search);
      const raw = (qs.get("fitMargin") || qs.get("margin") || "").trim();
      if (raw) {
        const v = parseFloat(raw);
        if (isFinite(v)) m = v;
      }
    } catch (e) {}
    return clamp(m, 0.7, 1);
  }

  function getViewportSize() {
    let w = Number(window.innerWidth || 0);
    let h = Number(window.innerHeight || 0);
    try {
      const vv = window.visualViewport;
      if (vv && isFinite(Number(vv.width)) && isFinite(Number(vv.height))) {
        const vw = Number(vv.width || 0);
        const vh = Number(vv.height || 0);
        // Use visualViewport only when it looks sane and beneficial.
        if (vw > 0 && vh > 0 && (Math.abs(vw - w) > 2 || Math.abs(vh - h) > 2)) {
          w = vw;
          h = vh;
        }
      }
    } catch (e) {}
    return { width: w, height: h };
  }

  function getFitMaxScale() {
    // Allow scaling UP on large TVs (e.g., 4K) to keep UI readable.
    // Can be overridden via ?fitMax=1.6
    let mx = 2;
    try {
      const qs = new URLSearchParams(window.location.search);
      const raw = (qs.get("fitMax") || qs.get("maxScale") || "").trim();
      if (raw) {
        const v = parseFloat(raw);
        if (isFinite(v)) mx = v;
      }
    } catch (e) {}
    return clamp(mx, 1, 3);
  }

  function getFitMode() {
    // ✅ الحل 2: Parameter يدوي للتحكم في وضع الملء
    // ?fitMode=contain → show all content (للشاشات غير القياسية)
    // ?fitMode=cover → fill screen (الوضع الافتراضي)
    try {
      const qs = new URLSearchParams(window.location.search);
      const v = (qs.get("fitMode") || "").trim().toLowerCase();
      if (v === "contain") return "contain";
      if (v === "cover") return "cover";
    } catch (e) {}
    return "cover"; // الافتراضي - لا يتغير السلوك الحالي
  }

  function getAspectThreshold() {
    // ✅ الحل 3: threshold للكشف التلقائي عن الشاشات غير القياسية
    // ?aspectThreshold=0.2 → أكثر تساهلاً
    // الافتراضي: 0.15 (15% فرق)
    let threshold = 0.15;
    try {
      const qs = new URLSearchParams(window.location.search);
      const raw = (qs.get("aspectThreshold") || "").trim();
      if (raw) {
        const v = parseFloat(raw);
        if (isFinite(v) && v > 0) threshold = v;
      }
    } catch (e) {}
    return clamp(threshold, 0.05, 0.5);
  }

  let fitT = null;
  function scheduleFit(ms) {
    if (fitT) clearTimeout(fitT);
    fitT = setTimeout(() => {
      fitT = null;
      applyAutoFit();
    }, Math.max(0, Number(ms) || 0));
  }

  function applyAutoFit() {
    if (!dom.fitRoot) return;
    const viewport = getViewportSize();
    const viewportWidth = Number(viewport.width || 0);
    const viewportHeight = Number(viewport.height || 0);
    if (viewportWidth <= 0 || viewportHeight <= 0) return;
    // Layout and physical pixels are different coordinate systems. Always fit
    // inside the actual CSS viewport, including windowed and high-DPI devices.
    // A flexible canvas keeps the viewport's aspect ratio: no cover cropping,
    // no minimum scale that makes a narrow screen wider than its own viewport.
    const fitMargin = getFitMargin();
    const safeWidth = viewportWidth * fitMargin;
    const safeHeight = viewportHeight * fitMargin;
    const aspect = safeWidth / safeHeight;
    const shape = aspect < 0.95
      ? (safeWidth < 600 ? "compact" : "portrait")
      : (aspect > 2.1 ? "wide" : "landscape");
    let scale = shape === "compact"
      ? Math.min(safeWidth / 600, safeHeight / 1080)
      : (shape === "portrait"
        ? Math.min(safeWidth / 960, safeHeight / 1200)
        : Math.min(safeHeight / 1080, safeWidth / 1440));
    scale = isFitDisabled() ? 1 : Math.min(scale, getFitMaxScale());
    dom.fitRoot.style.width = `${safeWidth / scale}px`;
    dom.fitRoot.style.height = `${safeHeight / scale}px`;
    dom.fitRoot.style.transform = `scale(${scale})`;
    dom.fitRoot.style.transformOrigin = "top left";
    dom.fitRoot.style.left = `${(viewportWidth - safeWidth) / 2}px`;
    dom.fitRoot.style.top = `${(viewportHeight - safeHeight) / 2}px`;

    try {
      const body = document.body || document.documentElement;
      body.dataset.uiScale = scale.toFixed(4);
      body.dataset.boardShape = shape;
      body.dataset.boardDensity = shape === "compact" && safeHeight / scale < 1200 ? "short" : "regular";
      body.dataset.fitMode = getFitMode(); // Both modes fit the flexible canvas.
      body.dataset.fitSource = "viewport";
      body.dataset.fitMargin = String(fitMargin);
      body.style.fontSize = "";
    } catch (e) {}
    fitHeroTitle();
    try { layoutTimelinePages(); } catch (e) {}
    try { refreshHonorPages(); } catch (e) {}
    try { refreshAnnouncementLayout(); } catch (e) {}
    try { refreshEmergencyLayout(); } catch (e) {}
    if (periodsScroller) periodsScroller.recalc();
    if (standbyScroller) standbyScroller.recalc();
    if (dutyScroller) dutyScroller.recalc();
  }

  // A school's welcome/holiday heading may be 150 characters. Measure it in
  // the actual hero (including the dial and any featured panels), also when a
  // custom font, orientation or saved message changes on an open screen.
  let heroFitKey = "";
  function fitHeroTitle() {
    const title = dom.heroTitle;
    if (!title || !title.offsetWidth) return;
    const content = title.closest(".hero-content");
    if (!content) return;
    const body = document.body;
    const key = [content.clientWidth, content.clientHeight, body.dataset.boardShape,
      body.dataset.boardDensity, body.dataset.layoutMode, body.dataset.countdownActive,
      body.style.getPropertyValue("--custom-scale"), body.style.getPropertyValue("--custom-font"),
      content.innerText.replace(/\d+:\d+(?::\d+)?/g, "")].join("|");
    if (heroFitKey === key) return;
    heroFitKey = key;
    title.style.removeProperty("font-size");
    const heading = content.querySelector(".hero-heading");
    const summary = $("heroSummary");
    function fits() {
      const room = content.getBoundingClientRect();
      const head = heading.getBoundingClientRect();
      const bottom = summary && summary.offsetHeight ? summary.getBoundingClientRect().bottom : head.bottom;
      return head.top >= room.top - 1 && bottom <= room.bottom + 1 && title.scrollWidth <= title.clientWidth + 1;
    }
    if (fits()) return;
    let lo = 20;
    let hi = Math.floor(parseFloat(getComputedStyle(title).fontSize));
    let best = lo;
    while (lo <= hi) {
      const size = Math.floor((lo + hi) / 2);
      title.style.setProperty("font-size", size + "px", "important");
      if (fits()) {
        best = size;
        lo = size + 1;
      } else {
        hi = size - 1;
      }
    }
    title.style.setProperty("font-size", best + "px", "important");
  }

  // ===== Debug overlay =====
  let dbgEl = null;
  function ensureDebugOverlay() {
    if (!isDebug()) return;
    if (dbgEl) return;
    dbgEl = document.createElement("div");
    dbgEl.style.position = "fixed";
    dbgEl.style.bottom = "12px";
    dbgEl.style.right = "12px";
    dbgEl.style.zIndex = "99999";
    dbgEl.style.padding = "10px 12px";
    dbgEl.style.borderRadius = "12px";
    dbgEl.style.background = "rgba(0,0,0,0.55)";
    dbgEl.style.border = "1px solid rgba(255,255,255,0.18)";
    dbgEl.style.backdropFilter = "blur(8px)";
    dbgEl.style.fontFamily = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
    dbgEl.style.fontSize = "12px";
    dbgEl.style.direction = "ltr";
    dbgEl.style.color = "#fff";
    dbgEl.textContent = "debug…";
    document.body.appendChild(dbgEl);
  }
  function setDebugText(txt) {
    if (dbgEl) dbgEl.textContent = safeText(txt);
  }

  // ===== Config =====
  const cfg = {
    REFRESH_EVERY: 30, // conservative default for large fleets; can be overridden from server
    // Superseded by the fallback ladder in _FALLBACK_TIERS, which paces the
    // WS-down path now. Still parsed so an older server payload keeps working.
    WS_FALLBACK_POLL_EVERY: 180,
    WS_LIVE_STATUS_CHECK_SEC: 3600, // proof of life while the push path is healthy
    STANDBY_SPEED: 0.8,
    PERIODS_SPEED: 0.5,
    MEDIA_PREFIX: "/media/",
    BELL_SOUND_URL: "",
    SNAPSHOT_URL: "",
    SERVER_TOKEN: "",
    SCHOOL_TYPE: "",
  };

  const DEFAULT_DISPLAY_COPY = {
    beforeBadge: "أهلا بكم",
    beforeTitle: "استعدوا لبداية يوم دراسي جميل",
    afterBadge: "أحسنتم",
    afterTitle: "أحسنتم اليوم، ونلقاكم غدا بإذن الله",
    afterHolidayBadge: "إجازة",
    afterHolidayTitle: "أحسنتم اليوم، نتمنى لكم إجازة سعيدة",
    holidayBadge: "إجازة",
    holidayTitle: "اليوم إجازة، نتمنى لكم وقتًا سعيدًا",
    afterEmpty: "أحسنتم اليوم",
  };

  const DISPLAY_COPY = { ...DEFAULT_DISPLAY_COPY };

  function applyDisplayCopySettings(settings) {
    const nextBeforeBadge = safeText(screenSetting("screenDisplayBeforeBadge", settings.display_before_badge || DEFAULT_DISPLAY_COPY.beforeBadge));
    const nextBeforeTitle = safeText(screenSetting("screenDisplayBeforeTitle", settings.display_before_title || DEFAULT_DISPLAY_COPY.beforeTitle));
    const nextAfterBadge = safeText(screenSetting("screenDisplayAfterBadge", settings.display_after_badge || DEFAULT_DISPLAY_COPY.afterBadge));
    const nextAfterTitle = safeText(screenSetting("screenDisplayAfterTitle", settings.display_after_title || DEFAULT_DISPLAY_COPY.afterTitle));
    const nextAfterHolidayBadge = safeText(screenSetting("screenDisplayAfterHolidayBadge", settings.display_after_holiday_badge || DEFAULT_DISPLAY_COPY.afterHolidayBadge));
    const nextAfterHolidayTitle = safeText(screenSetting("screenDisplayAfterHolidayTitle", settings.display_after_holiday_title || DEFAULT_DISPLAY_COPY.afterHolidayTitle));
    const nextHolidayBadge = safeText(screenSetting("screenDisplayHolidayBadge", settings.display_holiday_badge || DEFAULT_DISPLAY_COPY.holidayBadge));
    const nextHolidayTitle = safeText(screenSetting("screenDisplayHolidayTitle", settings.display_holiday_title || DEFAULT_DISPLAY_COPY.holidayTitle));

    DISPLAY_COPY.beforeBadge = nextBeforeBadge || DEFAULT_DISPLAY_COPY.beforeBadge;
    DISPLAY_COPY.beforeTitle = nextBeforeTitle || DEFAULT_DISPLAY_COPY.beforeTitle;
    DISPLAY_COPY.afterBadge = nextAfterBadge || DEFAULT_DISPLAY_COPY.afterBadge;
    DISPLAY_COPY.afterTitle = nextAfterTitle || DEFAULT_DISPLAY_COPY.afterTitle;
    DISPLAY_COPY.afterHolidayBadge = nextAfterHolidayBadge || DEFAULT_DISPLAY_COPY.afterHolidayBadge;
    DISPLAY_COPY.afterHolidayTitle = nextAfterHolidayTitle || DEFAULT_DISPLAY_COPY.afterHolidayTitle;
    DISPLAY_COPY.holidayBadge = nextHolidayBadge || DEFAULT_DISPLAY_COPY.holidayBadge;
    DISPLAY_COPY.holidayTitle = nextHolidayTitle || DEFAULT_DISPLAY_COPY.holidayTitle;
    DISPLAY_COPY.afterEmpty = DISPLAY_COPY.afterBadge || DEFAULT_DISPLAY_COPY.afterEmpty;
  }

  function normalizeDisplayStateType(rawType) {
    const t = safeText(rawType || "").toLowerCase();
    if (t === "before_school") return "before";
    if (t === "off_hours") return "off";
    if (t === "no_schedule_today") return "holiday";
    // A school still entering its timetable is not on holiday and its day has
    // not ended. Mapping it to either would put the screen to sleep, and a
    // sleeping screen never polls — so the schedule being typed right now could
    // not reach the TV until the next wake.
    if (t === "awaiting_setup") return "setup";
    return t;
  }

  function getStateReason(state) {
    return safeText((state && state.reason) || "").toLowerCase();
  }

  function getAfterDayOverCopy() {
    const meta = (lastPayloadForFiltering && lastPayloadForFiltering.meta) || {};
    const nextSchoolDay = meta.next_school_day || {};
    const daysAhead = Number(nextSchoolDay.days_ahead || 0);
    if (daysAhead === 1) {
      return { title: DISPLAY_COPY.afterTitle, badge: DISPLAY_COPY.afterBadge };
    }
    if (daysAhead > 1) {
      return { title: DISPLAY_COPY.afterHolidayTitle, badge: DISPLAY_COPY.afterHolidayBadge };
    }
    return { title: "انتهى دوام اليوم", badge: "نهاية الدوام" };
  }

  // Weekday and Gregorian month names are fixed tables rather than Intl
  // output: they must not depend on a TV's ICU data, and "ar-SA" alone
  // resolves to the Hijri calendar on some engines.
  const AR_WEEKDAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const AR_GREGORIAN_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
    "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

  // A school-local "YYYY-MM-DD" in the header's wording: "الثلاثاء، 8 ديسمبر".
  // The year is added only when it is not the school's current year, e.g. a
  // winter break that ends in January. Anything else is returned as is.
  function formatSchoolDateKey(dateKey, weekdayLabel) {
    const raw = safeText(dateKey);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (!match) return raw;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return raw;
    const weekday = safeText(weekdayLabel) || AR_WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
    let text = weekday + "، " + day + " " + AR_GREGORIAN_MONTHS[month - 1];
    if (year !== serverWallNowDate().getUTCFullYear()) text += " " + year + "م";
    return text;
  }

  function getNextSchoolDayMessage(payload) {
    const next = payload && payload.meta && payload.meta.next_school_day;
    if (!next || !next.date) return "";
    let time = safeText(next.first_start).slice(11, 16);
    if (payload._offlineDayShifted) {
      const firstStart = Date.parse(next.first_start);
      if (!Number.isFinite(firstStart)) return "";
      const wall = _offlineWallClock(firstStart);
      const hours = wall.utc ? wall.date.getUTCHours() : wall.date.getHours();
      const minutes = wall.utc ? wall.date.getUTCMinutes() : wall.date.getMinutes();
      time = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
    }
    if (!/^\d{2}:\d{2}$/.test(time)) return "";
    return `الدوام القادم ${formatSchoolDateKey(next.date, next.weekday_label)} الساعة \u2066${time}\u2069`;
  }

  function teacherLabelText() {
    const t = (cfg.SCHOOL_TYPE || "").toString().trim().toLowerCase();
    if (t === "boys") return "المعلم";
    if (t === "girls") return "المعلمة";
    return "المعلم/ـة";
  }

  // ===== Runtime (فلترة الانتظار/نهاية الدوام) =====
  const rt = {
    activePeriodIndex: null, // رقم الحصة الحالية/التالية
    activeFromHM: null, // وقت بداية النشاط الحالي/التالي
    activeToHM: null, // وقت نهاية النشاط الحالي (للحساب الدقيق)
    activeTargetHM: null, // الوقت المستهدف للعد التنازلي (from في before, to في period/break)
    activeTargetMs: null, // epoch ms للحد الفاصل الفعلي حتى لا يسبق الانتقال وقتَه
    activeStateType: null, // نوع الحالة الحالية (period/break/before)
    dayOver: false, // انتهاء الدوام
    refreshJitterFrac: 0, // jitter نسبي ثابت لكل شاشة لتفريق الحمل
    statusEverySec: 0, // adaptive polling interval for status-first mode
    status304Streak: 0, // consecutive status 304 streak
    scheduleRevision: 0, // last known schedule_revision (numeric truth for /status?v=...)
    transitionUntilTs: 0, // while > Date.now(): force snapshot fetch to cross 00:00 boundaries
    transitionBackoffSec: 2.0, // bounded backoff during transition window
    pollStateLastLogTs: 0, // debug-only: last time we logged poll state
    
    // ===== Unified Operational Mode =====
    // Single source of truth for display state. All decisions flow from this.
    // Valid modes: "init" | "active" | "ws-live" | "sleeping" | "waking" | "fallback-poll" | "blocked"
    mode: "init",
    modePrev: "",
    modeReason: "",
    modeChangedAt: 0,
    bindingLost: false,
    terminalReason: "",
    terminalDetails: null,
    bindingLostAt: 0,
    bindingConflictSource: "",

    // Schedule meta from server (authoritative)
    isSchoolDay: true,
    isActiveWindow: true,
    isPeriodDayWindow: false,
    activeWindowStartMs: null,
    activeWindowEndMs: null,
    nextWakeMs: null,

    // WebSocket state
    ws: null,
    wsConnected: false,
    wsRetryCount: 0,
    pendingRev: null,
    forceFetchSnapshot: false,
    invalidateGeneration: 0,
    wsEnabled: false,
    wsMaxRetries: 10,
    wsEverConnected: false,
    wsSuppressedUntilTs: 0,
    wsOpenedAt: 0, // timestamp of last ws.onopen — used for fetch dedup cooldown
    wsLastMessageAt: 0,
    wsHeartbeatTimeoutMs: 75000,
    wsLiveStatusGen: 0,
    sleepReconnectAttempts: 0, // backoff counter for reconnects made while asleep

    // Sleep/Wake
    sleepReason: "", // "before_hours" | "after_hours" | "holiday"
    lastSleepWakeAt: 0, // last re-sync wake performed during the current sleep

    // Adaptive Fallback Polling (improvement #2)
    // Tracks escalation level when WS is down and mode is fallback-poll.
    // Level 0 = fastest (20s), escalates through tiers, resets on WS recovery.
    fallbackLevel: 0,
  };

  // ===========================================================================
  // ===== Unified Timer Manager ===============================================
  // ===========================================================================
  // Single registry for ALL named timers. Prevents duplicates and leaks.
  // Rules:
  //   - Every setTimeout/setInterval must go through setNamedTimer/setNamedInterval.
  //   - clear-before-set is enforced automatically.
  //   - Each name maps to exactly one active timer.
  // ===========================================================================

  const _timers = Object.create(null); // name → {id, type:"timeout"|"interval", label}
  let _listenerAbortController = null;
  try {
    _listenerAbortController = new AbortController();
  } catch (e) {}

  function listenerOpts(opts) {
    var next = opts ? Object.assign({}, opts) : {};
    if (_listenerAbortController) next.signal = _listenerAbortController.signal;
    return next;
  }

  const BLOCKED_RECOVERY_DELAY_MS = 5 * 60 * 1000;
  const BLOCKED_RECOVERY_RELOAD_COOLDOWN_MS = 2 * 60 * 1000;

  function setNamedTimer(name, fn, delayMs, label) {
    clearNamedTimer(name);
    var id = setTimeout(function _namedTimerFire() {
      delete _timers[name];
      _log("timer_fire", { name: name, label: label || name });
      try { fn(); } catch (e) {
        if (isDebug()) console.error("[timer] " + name + " error:", e);
      }
    }, Math.max(0, delayMs));
    _timers[name] = { id: id, type: "timeout", label: label || name };
    _log("timer_set", { name: name, delay: Math.round(delayMs), label: label || name });
    return id;
  }

  function setNamedInterval(name, fn, intervalMs, label) {
    clearNamedTimer(name);
    var id = setInterval(function _namedIntervalFire() {
      _log("timer_fire", { name: name, label: label || name });
      try { fn(); } catch (e) {
        if (isDebug()) console.error("[interval] " + name + " error:", e);
      }
    }, Math.max(100, intervalMs));
    _timers[name] = { id: id, type: "interval", label: label || name };
    _log("timer_set", { name: name, interval: Math.round(intervalMs), label: label || name });
    return id;
  }

  function clearNamedTimer(name) {
    var t = _timers[name];
    if (!t) return;
    if (t.type === "interval") {
      clearInterval(t.id);
    } else {
      clearTimeout(t.id);
    }
    delete _timers[name];
    _log("timer_clear", { name: name });
  }

  function clearAllRuntimeTimers(exclusions) {
    var excl = exclusions || [];
    var names = Object.keys(_timers);
    for (var i = 0; i < names.length; i++) {
      if (excl.indexOf(names[i]) === -1) {
        clearNamedTimer(names[i]);
      }
    }
  }

  function cleanupPageRuntime(reason) {
    clearAllRuntimeTimers();
    try {
      _stopWakeLockKeepalive();
    } catch (e) {}
    try {
      if (periodsScroller) periodsScroller.stop();
      if (standbyScroller) standbyScroller.stop();
      if (dutyScroller) dutyScroller.stop();
    } catch (e) {}
    try {
      if (rt.ws) {
        rt.ws.onopen = null;
        rt.ws.onmessage = null;
        rt.ws.onerror = null;
        rt.ws.onclose = null;
        rt.ws.close(1000, safeText(reason || "page_cleanup") || "page_cleanup");
      }
    } catch (e) {}
    rt.ws = null;
    rt.wsConnected = false;
    if (_listenerAbortController) {
      try {
        _listenerAbortController.abort();
      } catch (e) {}
      _listenerAbortController = null;
    }
  }

  // ===========================================================================
  // ===== Unified Structured Logger ===========================================
  // ===========================================================================
  // All instrumentation flows through _log(event, data).
  // In debug mode: console.log with structured object.
  // In production: silent (zero overhead).
  // ===========================================================================

  function _log(event, data) {
    if (!isDebug()) return;
    try {
      var obj = { event: event, mode: rt.mode, ts: new Date().toISOString() };
      if (data) {
        var keys = Object.keys(data);
        for (var i = 0; i < keys.length; i++) obj[keys[i]] = data[keys[i]];
      }
      // Serialize so TV consoles and remote support tools retain the fields
      // instead of reducing every record to an opaque "Object" message.
      console.log("[display] " + JSON.stringify(obj));
    } catch (e) {}
  }

  function _logContext(extra) {
    var out = {
      mode: rt.mode,
      reason: rt.terminalReason || rt.modeReason || "",
      wsConnected: !!rt.wsConnected,
      bindingLost: !!rt.bindingLost,
    };
    try {
      out.deviceKey = getOrCreateDeviceId();
    } catch (e) {
      out.deviceKey = "";
    }
    if (extra) {
      var keys = Object.keys(extra);
      for (var i = 0; i < keys.length; i++) out[keys[i]] = extra[keys[i]];
    }
    return out;
  }

  function isTerminalBlockedMode() {
    return !!(rt.bindingLost || rt.mode === "blocked");
  }

  function _trimLogText(v, maxLen) {
    var s = safeText(v);
    if (!s) return "";
    var limit = Math.max(16, Number(maxLen) || 200);
    return s.length > limit ? s.slice(0, limit - 1) + "…" : s;
  }

  function _normSignal(v) {
    return safeText(v)
      .trim()
      .toLowerCase()
      .replace(/[\s\-]+/g, "_")
      .replace(/[^a-z0-9_]/g, "");
  }

  var _BINDING_CONFLICT_CODES = {
    "screen_bound": 1,
    "device_mismatch": 1,
    "device_binding_reject": 1,
    "another_device_active": 1,
    "screen_active_elsewhere": 1,
    "binding_conflict": 1,
    "binding_lost": 1,
    "device_revoked": 1,
    "screen_revoked": 1,
    "screen_rebound": 1,
    "display_reassigned": 1,
  };

  var _BINDING_WS_TYPES = {
    "device_binding_reject": 1,
    "another_device_active": 1,
    "screen_active_elsewhere": 1,
    "binding_lost": 1,
    "device_revoked": 1,
  };

  var _BINDING_DEVICE_REQUIRED_CODES = {
    "missing_device_id": 1,
    "device_required": 1,
  };

  var _AUTH_REFRESHABLE_CODES = {
    "token_expired": 1,
    "auth_expired": 1,
    "invalid_token": 1,
    "access_denied": 1,
    "token_invalid": 1,
    "authentication_failed": 1,
    "not_authenticated": 1,
    "permission_denied": 1,
  };

  var _BINDING_CONFLICT_TEXT_PATTERNS = [
    "this screen is already active on another device",
    "already active on another device",
    "screen is already active on another device",
    "screen active elsewhere",
    "active on another device",
    "bound to another device",
    "another_device_active",
    "device_binding_reject",
    "screen_active_elsewhere",
    "device mismatch",
    "binding conflict",
    "screen_bound",
    "device_mismatch",
    "مرتبطة بجهاز آخر",
    "جهاز آخر",
    "شاشة أخرى أصبحت نشطة",
    "نشطة على جهاز آخر",
  ];

  var _AUTH_REFRESHABLE_TEXT_PATTERNS = [
    "token expired",
    "invalid token",
    "not authenticated",
    "authentication credentials were not provided",
    "unauthorized",
    "auth expired",
    "session expired",
    "jwt expired",
  ];

  function _containsAny(haystack, patterns) {
    var h = safeText(haystack).toLowerCase();
    if (!h) return false;
    for (var i = 0; i < patterns.length; i++) {
      if (h.indexOf(patterns[i]) >= 0) return true;
    }
    return false;
  }

  function _isBindingConflictText(text) {
    return _containsAny(text, _BINDING_CONFLICT_TEXT_PATTERNS);
  }

  function _isAuthRefreshableText(text) {
    return _containsAny(text, _AUTH_REFRESHABLE_TEXT_PATTERNS);
  }

  function _extractSignalBag(body, rawText) {
    var b = body && typeof body === "object" ? body : null;
    var code = _normSignal(
      (b && (b.code || b.error_code || b.error || b.reason_code)) ||
      ""
    );
    var type = _normSignal(
      (b && (b.type || b.event || b.action)) ||
      ""
    );
    var detail = safeText(
      (b && (b.detail || b.message || b.reason || b.error_description || b.error_message || b.title)) ||
      rawText ||
      (typeof body === "string" ? body : "")
    );
    var textParts = [];
    if (code) textParts.push(code);
    if (type) textParts.push(type);
    if (detail) textParts.push(detail);
    if (rawText) textParts.push(rawText);
    return {
      code: code,
      type: type,
      detail: detail,
      text: textParts.join(" | ").toLowerCase(),
    };
  }

  function _bindingUiPayload(info) {
    var code = _normSignal((info && info.code) || (info && info.type) || "");
    var msg = _trimLogText((info && info.message) || (info && info.detail) || "", 220);
    if (_BINDING_DEVICE_REQUIRED_CODES[code]) {
      return {
        title: "تعذر تعريف الجهاز",
        details: msg || "لا يمكن متابعة العرض حتى يتم تعريف هذا الجهاز وربطه بالشاشة من لوحة التحكم.",
        kind: "device",
      };
    }
    return {
      title: "هذه الشاشة مفعّلة على جهاز آخر",
      details:
        msg ||
        "حرصًا على استقرار العرض وحماية بيانات المدرسة، يمكن تشغيل كل شاشة عرض على جهاز واحد فقط في الوقت نفسه.",
      kind: "binding",
    };
  }

  function isBindingConflictResponse(resp, body, rawText, sourcePath) {
    var status = resp && typeof resp.status === "number" ? resp.status : 0;
    var bag = _extractSignalBag(body, rawText);
    var code = bag.code;
    var type = bag.type;
    var text = bag.text;

    var statusBindingCandidate = status === 403 || status === 409;
    var byCode = !!(_BINDING_CONFLICT_CODES[code] || _BINDING_CONFLICT_CODES[type]);
    var byMessage = _isBindingConflictText(text);
    var byDeviceRequired = !!(_BINDING_DEVICE_REQUIRED_CODES[code] || _BINDING_DEVICE_REQUIRED_CODES[type]);
    var authRefreshable = !!(
      _AUTH_REFRESHABLE_CODES[code] ||
      _AUTH_REFRESHABLE_CODES[type] ||
      _isAuthRefreshableText(text)
    );

    var matched = false;
    var classification = "none";
    if (!authRefreshable) {
      if (statusBindingCandidate && (byCode || byMessage || byDeviceRequired)) {
        matched = true;
        classification = byCode ? "status_code_conflict" : byDeviceRequired ? "status_device_required" : "status_text_conflict";
      } else if (byCode || byDeviceRequired) {
        matched = true;
        classification = byCode ? "payload_code_conflict" : "payload_device_required";
      } else if (statusBindingCandidate && byMessage) {
        matched = true;
        classification = "payload_text_conflict";
      }
    }

    return {
      matched: matched,
      source: safeText(sourcePath || ""),
      status: status || null,
      code: code || type || "",
      message: bag.detail || "",
      classification: classification,
      text: _trimLogText(rawText || bag.text, 240),
      authRefreshable: authRefreshable,
    };
  }

  function isBindingConflictWsMessage(msg) {
    var obj = msg && typeof msg === "object" ? msg : null;
    if (!obj) {
      return { matched: false };
    }

    var nested = obj.data && typeof obj.data === "object" ? obj.data : null;

    var type = _normSignal(obj.type || obj.event || obj.action || (nested && (nested.type || nested.event || nested.action)) || "");
    var code = _normSignal(obj.code || obj.error_code || obj.error || obj.reason_code || (nested && (nested.code || nested.error_code || nested.error || nested.reason_code)) || "");
    var msgText = safeText(
      obj.message ||
      obj.detail ||
      obj.reason ||
      obj.error_description ||
      (nested && (nested.message || nested.detail || nested.reason || nested.error_description)) ||
      ""
    );
    var bag = _extractSignalBag(nested || obj, msgText);
    var mergedText = [bag.text, type, code].join(" | ");

    var byType = !!_BINDING_WS_TYPES[type];
    var byCode = !!(_BINDING_CONFLICT_CODES[code] || _BINDING_CONFLICT_CODES[bag.code] || _BINDING_CONFLICT_CODES[bag.type]);
    var byMessage = _isBindingConflictText(mergedText);

    var matched = byType || byCode || byMessage;
    return {
      matched: matched,
      source: "ws",
      status: null,
      code: code || bag.code || type || bag.type || "",
      message: msgText || bag.detail || "",
      classification: byType ? "ws_type_conflict" : byCode ? "ws_code_conflict" : byMessage ? "ws_text_conflict" : "none",
      text: _trimLogText(mergedText, 240),
    };
  }

  function isBindingConflictWsClose(event) {
    var code = event && typeof event.code === "number" ? event.code : 0;
    var rawReason = safeText(event && event.reason ? event.reason : "");
    var parsed = null;
    if (rawReason) {
      try {
        parsed = JSON.parse(rawReason);
      } catch (e) {
        parsed = null;
      }
    }
    var bag = _extractSignalBag(parsed, rawReason);
    var text = [bag.text, String(code || "")].join(" | ");
    var byCode = !!(_BINDING_CONFLICT_CODES[bag.code] || _BINDING_CONFLICT_CODES[bag.type]);
    var byText = _isBindingConflictText(text);
    var matched = byCode || byText;
    return {
      matched: matched,
      source: "ws_close",
      status: code || null,
      code: bag.code || bag.type || "",
      message: rawReason || bag.detail || "",
      classification: byCode ? "ws_close_code_conflict" : byText ? "ws_close_text_conflict" : "none",
      text: _trimLogText(text, 240),
    };
  }

  function enterBindingLostState(reason, details) {
    var info = details || {};
    var terminalReason = safeText(reason || info.classification || info.code || "binding_lost");
    var sourcePath = safeText(info.sourcePath || info.source || "unknown");

    if (isTerminalBlockedMode()) {
      _log("terminal_state_entered", _logContext({
        reason: terminalReason,
        sourcePath: sourcePath,
        duplicate: true,
      }));
      return;
    }

    var timersBefore = Object.keys(_timers);
    var wsObj = rt.ws;

    rt.bindingLost = true;
    rt.bindingLostAt = Date.now();
    rt.terminalReason = terminalReason;
    rt.bindingConflictSource = sourcePath;
    rt.terminalDetails = info;

    _log("binding_conflict_detected", _logContext({
      reason: terminalReason,
      sourcePath: sourcePath,
      status: typeof info.status === "number" ? info.status : null,
      responseClassification: safeText(info.classification || ""),
      responseCode: safeText(info.code || ""),
      responseMessage: _trimLogText(info.message || info.text || "", 220),
    }));
    _log("binding_conflict_source", _logContext({
      sourcePath: sourcePath,
      status: typeof info.status === "number" ? info.status : null,
      responseClassification: safeText(info.classification || ""),
    }));

    setMode("blocked", "binding_lost:" + terminalReason);

    rt.pendingRev = null;
    rt.forceFetchSnapshot = false;
    rt.status304Streak = 0;
    rt.statusEverySec = 0;
    rt.transitionUntilTs = 0;
    rt.transitionBackoffSec = 2.0;
    rt.wsEnabled = false;
    rt.wsConnected = false;
    rt.wsRetryCount = rt.wsMaxRetries;
    rt.wsSuppressedUntilTs = Date.now() + BLOCKED_RECOVERY_DELAY_MS;
    failStreak = 0;
    isFetching = false;
    forceRefreshInProgress = false;

    _stopWsHeartbeat("binding_lost_terminal");
    _heartbeatGen++;

    clearAllRuntimeTimers();
    _log("timers_cleared_due_to_binding_loss", _logContext({
      sourcePath: sourcePath,
      timerNames: timersBefore.join(","),
      timerCount: timersBefore.length,
    }));

    if (ctrl) {
      try { ctrl.abort(); } catch (e) {}
    }
    if (ctrlStatus) {
      try { ctrlStatus.abort(); } catch (e) {}
    }
    ctrl = null;
    ctrlStatus = null;
    inflight = null;
    inflightStatus = null;

    if (wsObj) {
      try { wsObj.onopen = null; } catch (e) {}
      try { wsObj.onmessage = null; } catch (e) {}
      try { wsObj.onerror = null; } catch (e) {}
      try { wsObj.onclose = null; } catch (e) {}
      try { wsObj.close(4403, "binding_lost"); } catch (e) {}
    }
    rt.ws = null;
    _log("ws_closed_due_to_binding_loss", _logContext({
      sourcePath: sourcePath,
      hadSocket: !!wsObj,
    }));

    var ui = _bindingUiPayload(info);
    showBlocker(ui.title, ui.details, ui.kind);
    setNamedTimer("blocked_recovery_reload", function () {
      var now = Date.now();
      var reloadCooldownKey = "display_blocked_recovery_reload_ts";
      var lastReloadTs = 0;
      try { lastReloadTs = Number(sessionStorage.getItem(reloadCooldownKey) || 0); } catch (e) {}
      if (now - lastReloadTs < BLOCKED_RECOVERY_RELOAD_COOLDOWN_MS) return;
      try { sessionStorage.setItem(reloadCooldownKey, String(now)); } catch (e) {}
      _log("blocked_recovery_reload", _logContext({
        sourcePath: sourcePath,
        delayMs: BLOCKED_RECOVERY_DELAY_MS,
      }));
      try {
        window.location.reload();
      } catch (e) {
        window.location.href = window.location.href;
      }
    }, BLOCKED_RECOVERY_DELAY_MS, "blocked_recovery_reload");

    _log("terminal_state_entered", _logContext({
      reason: terminalReason,
      sourcePath: sourcePath,
      status: typeof info.status === "number" ? info.status : null,
      responseClassification: safeText(info.classification || ""),
      wsConnected: !!rt.wsConnected,
    }));
  }

  // ===========================================================================
  // ===== Mode State Machine ==================================================
  // ===========================================================================
  // setMode() is the ONLY way to change rt.mode. All transitions are validated.
  // Invalid transitions are rejected with a warning.
  //
  //  init → active | sleeping | fallback-poll | blocked
  //  active → ws-live | sleeping | fallback-poll | blocked
  //  ws-live → active | sleeping | fallback-poll | blocked
  //  sleeping → waking | blocked
  //  waking → active | ws-live | sleeping | fallback-poll | blocked
  //  fallback-poll → active | ws-live | sleeping | blocked
  //  blocked → (terminal, no automatic exit)
  //
  //  "init" is only valid at startup before first snapshot.
  // ===========================================================================

  var _validTransitions = {
    "init":          ["active", "sleeping", "fallback-poll", "blocked"],
    "active":        ["ws-live", "sleeping", "fallback-poll", "blocked"],
    "ws-live":       ["active", "sleeping", "fallback-poll", "blocked"],
    "sleeping":      ["waking", "blocked"],
    "waking":        ["active", "ws-live", "sleeping", "fallback-poll", "blocked"],
    "fallback-poll": ["active", "ws-live", "sleeping", "blocked"],
    "blocked":       [],
  };

  function setMode(next, reason) {
    var prev = rt.mode;
    if (prev === next) return; // no-op for same mode

    // Terminal mode is one-way for this session.
    if (prev === "blocked" && next !== "blocked") {
      _log("mode_rejected", { from: prev, to: next, reason: reason, terminal: true });
      return;
    }

    // Validate transition
    var allowed = _validTransitions[prev];
    if (!allowed || allowed.indexOf(next) === -1) {
      _log("mode_rejected", { from: prev, to: next, reason: reason });
      if (isDebug()) console.warn("[mode] REJECTED: " + prev + " → " + next + " (" + reason + ")");
      return;
    }

    rt.modePrev = prev;
    rt.mode = next;
    rt.modeReason = reason || "";
    rt.modeChangedAt = Date.now();

    _log("mode_change", { from: prev, to: next, reason: reason });

    // Side effects on mode entry
    _onModeEnter(next, prev, reason);
  }

  function _onModeEnter(mode, prev, reason) {
    if (mode === "blocked") {
      clearNamedTimer("poll");
      clearNamedTimer("ws_snapshot");
      _stopWsLiveStatusSafeguard("entered_blocked");
      clearNamedTimer("sleep_reconnect");
      clearNamedTimer("wake");
      clearNamedTimer("wake_chunk");
      clearNamedTimer("safety_check");
      clearNamedTimer("ws_reconnect");
      _stopWsHeartbeat("entered_blocked");
      _log("poll_blocked_due_to_binding_loss", _logContext({
        sourcePath: "_onModeEnter",
        reason: reason,
      }));
      return;
    }

    if (mode === "sleeping") {
      // Cancel polling timer — sleep engine manages wake
      clearNamedTimer("poll");
      clearNamedTimer("ws_snapshot"); // cancel any pending WS-triggered fetch
      _stopWsLiveStatusSafeguard("entered_sleep");
      _closeWsForSleep("entered_sleep");
      _log("polling_stopped", { reason: "entered_sleep" });
    }

    if (mode === "waking") {
      // Transient state: immediately transition to active or ws-live
      clearNamedTimer("wake");
      clearNamedTimer("safety_check");
      clearNamedTimer("sleep_reconnect");  // cancel sleep reconnect
      clearNamedTimer("ws_snapshot");       // cancel stale WS snapshot fetch
      _stopWsLiveStatusSafeguard("waking");
      _stopWsHeartbeat("waking");
      rt.status304Streak = 0;
      rt.statusEverySec = 0;
      resetFallbackPollLevel("waking");

      // Sleep paced its own reconnects; the awake counters must not carry a
      // night of failures into the morning, where they would push the first
      // connect of the school day behind a two-minute slow-retry timer.
      rt.sleepReconnectAttempts = 0;
      rt.wsRetryCount = 0;
      if (rt.wsEnabled && !rt.wsConnected) {
        initWebSocket();
      } else if (rt.wsConnected) {
        // The socket came through sleep with its keepalive paused; the awake
        // side of the app expects to be pinging.
        _startWsKeepalive("wake");
      }

      // Determine target mode
      var target = (rt.wsConnected) ? "ws-live" : "active";
      _log("wake_started", { target: target, reason: reason, wsConnected: rt.wsConnected });

      // Force a one-shot snapshot fetch on wake so the screen gets fresh data.
      // Critical for ws-live target: without this, refreshLoop's ws-live guard
      // would block the wake fetch (rt.forceFetchSnapshot was false).
      rt.forceFetchSnapshot = true;

      setMode(target, "wake_complete_" + reason);
      _log(target === "ws-live" ? "wake_completed_to_ws_live" : "wake_completed_to_fallback", {
        reason: reason,
        pollTimer: !!_timers["poll"],
        heartbeatTimer: !!_timers["ws_heartbeat"],
      });
      // Schedule immediate fetch (forced — bypass mode gate for one-shot)
      scheduleNext(0.3, "wake");
      return;
    }

    if (mode === "ws-live") {
      // KEY FIX: stop ALL polling — heartbeat takes over
      clearNamedTimer("poll");
      clearNamedTimer("ws_snapshot");
      clearNamedTimer("sleep_reconnect");
      resetFallbackPollLevel("ws_live");
      _startWsHeartbeat("ws_live_entered");
      _startWsLiveStatusSafeguard("ws_live_entered", { firstCheck: true });
      _log("ws_live_entered", {
        reason: reason,
        wsConnected: rt.wsConnected,
      });
    }

    if (mode === "active") {
      // Resume polling if not already scheduled
      _stopWsLiveStatusSafeguard("entered_active");
      _stopWsHeartbeat("entered_active");
      resetFallbackPollLevel("entered_active");
      if (!_timers["poll"]) {
        scheduleNext(0.3);
      }
    }

    if (mode === "fallback-poll") {
      // Enter adaptive fallback — start at current level
      _stopWsLiveStatusSafeguard("entered_fallback");
      _stopWsHeartbeat("entered_fallback");
      _log("fallback_poll_entered", {
        level: rt.fallbackLevel,
        intervalSec: getFallbackPollDelay(),
        reason: reason,
      });
      if (!_timers["poll"]) {
        scheduleNext(getFallbackPollDelay());
      }
    }
  }

  // ===========================================================================
  // ===== validateScheduleMeta ================================================
  // ===========================================================================
  // Validates server-supplied meta before any sleep/mode decision.
  // Returns { valid: bool, meta: {…}, reason: string }
  // If invalid: returns valid=false — caller MUST NOT sleep.
  // ===========================================================================

  function validateScheduleMeta(payload) {
    var result = { valid: false, meta: null, reason: "no_payload" };
    if (!payload || !payload.meta) return result;

    var m = payload.meta;
    result.meta = m;

    // Required boolean flags
    if (typeof m.is_active_window !== "boolean") {
      result.reason = "missing_is_active_window";
      _log("meta_invalid", result);
      return result;
    }
    if (typeof m.is_school_day !== "boolean") {
      result.reason = "missing_is_school_day";
      _log("meta_invalid", result);
      return result;
    }

    // If not active window, we need either a complete active_window or a next_wake_at.
    if (!m.is_active_window) {
      var hasCompleteWindow = !!(m.active_window && m.active_window.start && m.active_window.end);
      var hasNextWake = !!m.next_wake_at;
      if (!hasCompleteWindow && !hasNextWake) {
        result.reason = "missing_sleep_wake_meta";
        _log("meta_invalid", result);
        return result;
      }
    }

    result.valid = true;
    result.reason = "ok";
    return result;
  }

  // ===========================================================================
  // ===== Jitter for Thundering Herd Prevention ===============================
  // ===========================================================================
  // Deterministic per-device jitter (0–60s) for scheduled wakes.
  // NOT applied on WS-push wakes (instant response needed).
  // ===========================================================================

  var WAKE_JITTER_MAX_MS = 60 * 1000; // 60 seconds max jitter

  function _wakeJitterMs() {
    // Use the stable per-device jitter fraction (0.0–0.5)
    // Scale to 0..WAKE_JITTER_MAX_MS
    return Math.abs(rt.refreshJitterFrac) * 2 * WAKE_JITTER_MAX_MS;
  }

  // ===========================================================================
  // ===== Improvement #1: Sleep Reconnect Jitter ==============================
  // ===========================================================================
  // When WS drops during sleep, thousands of devices could try to reconnect
  // simultaneously. This helper adds a bounded, deterministic-ish per-device
  // jitter (5–30s) specifically for sleep-mode reconnects.
  //
  // Range rationale:
  //   - 5s minimum: avoids instant stampede, gives server breathing room
  //   - 30s maximum: keeps reconnect responsive enough that WS recovers quickly
  //   - 25s spread across N devices distributes load evenly
  //   - Uses refreshJitterFrac (stable per page load) + small random component
  //     so devices don't cluster on the same deterministic offset
  // ===========================================================================

  var SLEEP_RECONNECT_MIN_MS = 5 * 1000;   // 5s floor
  var SLEEP_RECONNECT_MAX_MS = 30 * 1000;  // 30s ceiling
  var SLEEP_RECONNECT_CAP_MS = 10 * 60 * 1000; // 10m ceiling once attempts keep failing

  function _sleepReconnectJitterMs() {
    // Deterministic base from per-device fraction (0..25s spread)
    var base = Math.abs(rt.refreshJitterFrac) * 2 * (SLEEP_RECONNECT_MAX_MS - SLEEP_RECONNECT_MIN_MS);
    // Small random perturbation (±3s) to break ties between devices with similar fractions
    var perturbation = (Math.random() - 0.5) * 6000;
    var jitter = SLEEP_RECONNECT_MIN_MS + base + perturbation;
    // Clamp to [min, max]
    return Math.max(SLEEP_RECONNECT_MIN_MS, Math.min(SLEEP_RECONNECT_MAX_MS, Math.round(jitter)));
  }

  /**
   * Delay before the next sleep-mode reconnect attempt.
   *
   * A sleeping screen polls nothing, so a reconnect loop is the only traffic it
   * can generate — and a server that is down at 02:00 would otherwise be met by
   * the whole fleet retrying on the same short jitter until morning. Each failed
   * attempt doubles the wait up to a 10-minute ceiling, which still leaves ample
   * room to recover before the pre-active wake broadcast.
   */
  function _sleepReconnectDelayMs(attempt) {
    var n = Math.max(1, parseInt(attempt, 10) || 1);
    var exp = Math.min(6, n - 1);
    return Math.min(SLEEP_RECONNECT_CAP_MS, _sleepReconnectJitterMs() * Math.pow(2, exp));
  }

  /**
   * Schedule a WS reconnect attempt during sleep mode.
   * Uses dedicated backoff and named timer to prevent reconnect storms.
   * If WS comes back before the timer fires, it will be safely cancelled by
   * clearNamedTimer("sleep_reconnect") in the WS onopen handler.
   */
  function _scheduleSleepReconnect() {
    if (isTerminalBlockedMode()) {
      _log("reconnect_blocked_due_to_binding_loss", _logContext({
        sourcePath: "sleep_reconnect",
      }));
      return;
    }
    // Guard: only during sleep
    if (rt.mode !== "sleeping") return;
    // Guard: don't schedule if WS already connected
    if (rt.wsConnected) return;
    // Guard: don't schedule if WS is disabled
    if (!rt.wsEnabled) return;

    var attempt = (Number(rt.sleepReconnectAttempts) || 0) + 1;
    rt.sleepReconnectAttempts = attempt;
    var jitter = _sleepReconnectDelayMs(attempt);
    _log("sleep_reconnect_scheduled", {
      attempt: attempt,
      jitterMs: jitter,
      jitterSec: (jitter / 1000).toFixed(1),
    });

    setNamedTimer("sleep_reconnect", function () {
      if (isTerminalBlockedMode()) {
        _log("reconnect_blocked_due_to_binding_loss", _logContext({
          sourcePath: "sleep_reconnect_timer",
        }));
        return;
      }
      // Re-check mode at fire time — mode may have changed
      if (rt.mode !== "sleeping") {
        _log("sleep_reconnect_skipped", { reason: "mode_changed", mode: rt.mode });
        return;
      }
      if (rt.wsConnected) {
        _log("sleep_reconnect_skipped", { reason: "ws_already_connected" });
        return;
      }
      _log("sleep_reconnect_fired", { attempt: attempt });
      initWebSocket({ duringSleep: true });
    }, jitter, "sleep_ws_reconnect");
  }

  // ===========================================================================
  // ===== Improvement #2: Adaptive Fallback Polling ===========================
  // ===========================================================================
  // When WS fails and mode is fallback-poll, polling starts sparse then
  // gradually slows to reduce server load. Resets on WS recovery or successful
  // data fetch that restores confidence.
  //
  // Tier rationale:
  //   Level 0: 60s  — rare fallback only after WS loss
  //   Level 1: 90s  — first cooldown
  //   Level 2: 180s — 3 minutes, significant load reduction
  //   Level 3: 300s — 5 minutes, steady state for long outages
  //
  // At 30K screens:
  //   Level 0 (60s) → 500 req/s during outage
  //   Level 3 (300s) → 100 req/s steady state
  // ===========================================================================

  var _FALLBACK_TIERS = [60, 90, 180, 300]; // seconds per level

  function getFallbackPollDelay() {
    var level = Math.min(rt.fallbackLevel, _FALLBACK_TIERS.length - 1);
    return _FALLBACK_TIERS[level];
  }

  function advanceFallbackPollLevel() {
    if (rt.mode !== "fallback-poll") return;
    var prev = rt.fallbackLevel;
    rt.fallbackLevel = Math.min(rt.fallbackLevel + 1, _FALLBACK_TIERS.length - 1);
    if (rt.fallbackLevel !== prev) {
      _log("fallback_level_advanced", {
        from: prev,
        to: rt.fallbackLevel,
        intervalSec: getFallbackPollDelay(),
      });
    }
  }

  function resetFallbackPollLevel(reason) {
    if (rt.fallbackLevel === 0) return;
    var prev = rt.fallbackLevel;
    rt.fallbackLevel = 0;
    _log("fallback_level_reset", { from: prev, reason: reason });
  }

  // ===========================================================================
  // ===== Improvement #3: WS Snapshot Fetch Jitter ============================
  // ===========================================================================
  // When a WS invalidate/broadcast reaches thousands of screens, they all
  // request a snapshot simultaneously → snapshot storm. This adds a small
  // jitter (0–200ms) to spread requests.
  //
  // Range rationale:
  //   - 200ms max: imperceptible to humans (<250ms reaction threshold)
  //   - At 30K screens over 200ms → ~150K req/s becomes ~150K spread over 200ms
  //     which reduces peak by ~5x vs instant burst
  //   - 0ms floor: some devices go first for fastest visible update
  //   - Coalescing: if multiple invalidates arrive rapidly, only the last one
  //     results in a fetch (overwrite pattern via named timer)
  // ===========================================================================

  var WS_SNAPSHOT_JITTER_MAX_MS = 1200; // wider spread to avoid post-invalidate stampedes

  function _wsSnapshotJitterMs(revision) {
    var cap = Math.max(200, Number(cfg.WS_SNAPSHOT_JITTER_MAX_MS) || WS_SNAPSHOT_JITTER_MAX_MS);
    var floor = Math.min(250, Math.round(cap * 0.2));
    var seed = (getDeviceId() || window.location.pathname || "display") + "|" + String(revision || 0);
    var fraction = _stableUnitInterval("ws_snapshot:" + seed);
    return floor + Math.round(fraction * Math.max(0, cap - floor));
  }

  /**
   * Schedule a snapshot refresh after WS invalidate, with jitter + coalescing.
   * If called again before the timer fires, the previous timer is replaced
   * (coalesced) — only one fetch executes per burst of invalidates.
   */
  function scheduleWsSnapshotRefresh(revision) {
    if (isTerminalBlockedMode()) {
      _log("snapshot_blocked_due_to_binding_loss", _logContext({
        sourcePath: "scheduleWsSnapshotRefresh",
        revision: revision,
      }));
      return;
    }
    var jitter = _wsSnapshotJitterMs(revision);

    _log("ws_snapshot_scheduled", {
      revision: revision,
      jitterMs: jitter,
      coalesced: !!_timers["ws_snapshot"],
    });

    setNamedTimer("ws_snapshot", function () {
      if (isTerminalBlockedMode()) {
        _log("snapshot_blocked_due_to_binding_loss", _logContext({
          sourcePath: "ws_snapshot_timer",
          revision: revision,
        }));
        return;
      }
      // Guard: don't fetch if mode changed to sleeping
      if (rt.mode === "sleeping") {
        _log("ws_snapshot_skipped", { reason: "sleeping" });
        return;
      }
      // Guard: if another fetch completed and revision already consumed
      if (rt.pendingRev === null && !rt.forceFetchSnapshot) {
        _log("ws_snapshot_skipped", { reason: "already_consumed" });
        return;
      }
      _log("ws_snapshot_fired", { revision: revision });
      rt.status304Streak = 0;
      rt.statusEverySec = basePollEverySec();
      // Pause heartbeat — one-shot fetch replaces it temporarily
      _stopWsHeartbeat("ws_invalidate_fetch");
      scheduleNext(0.1, "ws_invalidate"); // forced — bypass mode gate
    }, jitter, "ws_invalidate_fetch");
  }


  // ===========================================================================
  // ===== WS-Live Heartbeat System ============================================
  // ===========================================================================
  // When in ws-live mode, polling is STOPPED. Heartbeat is WS-only: server
  // heartbeat frames and client ping/pong detect dead sockets without HTTP.
  //
  // Guarantees:
  //   1. Heartbeat timer ("ws_heartbeat") is independent of poll timer ("poll").
  //   2. Only runs when rt.mode === "ws-live".
  //   3. If the socket goes silent, close it and let fallback-poll take over.
  //   4. Entering any mode other than ws-live stops heartbeat immediately.
  //   5. No fast polling (8-20s) can occur during ws-live.
  // ===========================================================================

  // --- forceReason allowlist: only these values may bypass mode gates ---
  var _ALLOWED_FORCE_REASONS = { "ws_invalidate": 1, "wake": 1 };

  function _isAllowedForceReason(reason) {
    return !!(reason && _ALLOWED_FORCE_REASONS[reason]);
  }

  var _WS_HEARTBEAT_SEC = 30; // local stale-socket monitor, not an HTTP poll
  var _heartbeatGen = 0; // generation counter — invalidates stale callbacks

  function _markWsHeartbeatSeen(kind) {
    rt.wsLastMessageAt = Date.now();
    if (kind) _log("ws_heartbeat_seen", { kind: kind });
  }

  function _startWsHeartbeat(reason) {
    if (isTerminalBlockedMode()) {
      _log("heartbeat_blocked_due_to_binding_loss", _logContext({
        sourcePath: "_startWsHeartbeat",
        heartbeatReason: reason || "",
      }));
      return;
    }
    clearNamedTimer("poll"); // ensure no concurrent poll timer
    _heartbeatGen++; // new generation — stale callbacks from previous cycle will bail
    setNamedTimer("ws_heartbeat", _wsHeartbeatTick, _WS_HEARTBEAT_SEC * 1000, "heartbeat_" + (reason || "start"));
    _log("heartbeat_started", {
      intervalSec: _WS_HEARTBEAT_SEC,
      reason: reason,
      mode: rt.mode,
      wsConnected: rt.wsConnected,
      gen: _heartbeatGen,
    });
  }

  function _stopWsHeartbeat(reason) {
    if (!_timers["ws_heartbeat"]) return; // idempotent
    clearNamedTimer("ws_heartbeat");
    _log("heartbeat_stopped", { reason: reason, mode: rt.mode });
  }

  function _ensureWsHeartbeat(reason) {
    if (isTerminalBlockedMode()) {
      _log("heartbeat_blocked_due_to_binding_loss", _logContext({
        sourcePath: "_ensureWsHeartbeat",
        heartbeatReason: reason || "",
      }));
      return;
    }
    if (rt.mode !== "ws-live") return;
    if (_timers["ws_heartbeat"]) return; // already scheduled
    _startWsHeartbeat(reason);
  }

  function _wsHeartbeatTick() {
    if (isTerminalBlockedMode()) {
      _log("heartbeat_blocked_due_to_binding_loss", _logContext({
        sourcePath: "_wsHeartbeatTick",
      }));
      return;
    }
    // Mode guard: only execute heartbeat in ws-live
    if (rt.mode !== "ws-live") {
      _log("heartbeat_tick_skipped", { reason: "not_ws_live", mode: rt.mode });
      return;
    }

    var gen = _heartbeatGen;
    var wsOpen = false;
    try { wsOpen = !!(rt.ws && rt.ws.readyState === WebSocket.OPEN); } catch (e) {}
    var ageMs = Date.now() - (Number(rt.wsLastMessageAt || rt.wsOpenedAt) || Date.now());

    _log("heartbeat_tick", {
      mode: rt.mode,
      wsConnected: rt.wsConnected,
      wsOpen: wsOpen,
      ageMs: ageMs,
      gen: gen,
    });

    if (!wsOpen || ageMs > rt.wsHeartbeatTimeoutMs) {
      _log("ws_heartbeat_timeout", { ageMs: ageMs, timeoutMs: rt.wsHeartbeatTimeoutMs, wsOpen: wsOpen });
      try {
        if (rt.ws) rt.ws.close(4000, "heartbeat_timeout");
      } catch (e) {
        rt.wsConnected = false;
        setMode("fallback-poll", "heartbeat_timeout");
      }
      return;
    }

    if (gen === _heartbeatGen && rt.mode === "ws-live") {
      _startWsHeartbeat("tick_continue");
    }
  }

  // The first check after entering ws-live reconciles anything the socket may
  // have missed while it was down — a push sent during a reconnect is gone for
  // good, and this is what catches it. Every later check is the sparse safety
  // net configured by the server.
  var WS_LIVE_STATUS_FIRST_CHECK_SEC = 5;

  function _wsLiveStatusIntervalMs(firstCheck) {
    var sec;
    var jf = 0;
    try {
      jf = Math.abs(Number(rt.refreshJitterFrac) || 0);
    } catch (e) {}

    if (firstCheck) {
      sec = WS_LIVE_STATUS_FIRST_CHECK_SEC + Math.round(jf * 10);
      return sec * 1000;
    }

    sec = Number(cfg.WS_LIVE_STATUS_CHECK_SEC) || 3600;
    sec = Math.max(5, Math.min(3600, sec));
    // Jitter proportional to the interval: a few seconds when the check is
    // frequent, minutes when it is hourly. A fleet that reconnects together
    // after a deploy must not then poll together every hour for the rest of
    // the day.
    sec += Math.round(jf * Math.min(600, sec * 0.4));
    return sec * 1000;
  }

  function _startWsLiveStatusSafeguard(reason, opts) {
    if (isTerminalBlockedMode()) {
      _log("ws_live_status_blocked_due_to_binding_loss", _logContext({
        sourcePath: "_startWsLiveStatusSafeguard",
        reason: reason || "",
      }));
      return;
    }
    if (rt.mode !== "ws-live") return;

    rt.wsLiveStatusGen++;
    var gen = rt.wsLiveStatusGen;
    var firstCheck = !!(opts && opts.firstCheck);
    var delayMs = _wsLiveStatusIntervalMs(firstCheck);

    setNamedTimer("ws_live_status", function () {
      _wsLiveStatusSafeguardTick(gen);
    }, delayMs, "ws_live_status_" + (reason || "start"));

    _log("ws_live_status_started", {
      intervalSec: Math.round(delayMs / 1000),
      firstCheck: firstCheck,
      reason: reason || "",
      gen: gen,
    });
  }

  function _stopWsLiveStatusSafeguard(reason) {
    if (!_timers["ws_live_status"]) return;
    clearNamedTimer("ws_live_status");
    rt.wsLiveStatusGen++;
    _log("ws_live_status_stopped", { reason: reason || "", mode: rt.mode });
  }

  async function _wsLiveStatusSafeguardTick(gen) {
    if (isTerminalBlockedMode()) return;
    if (rt.mode !== "ws-live") return;
    if (gen !== rt.wsLiveStatusGen) return;

    if (isFetching) {
      _startWsLiveStatusSafeguard("fetch_in_progress");
      return;
    }

    try {
      var st = await safeFetchStatus();
      if (isTerminalBlockedMode() || (st && st._blocked)) return;

      if (st && st.reload === true) {
        _log("ws_live_status_reload", {});
        try { window.location.reload(); } catch (e) { window.location.href = window.location.href; }
        return;
      }

      var serverRev = st && st.schedule_revision !== undefined ? parseInt(st.schedule_revision, 10) : 0;
      var localRev = Number(rt.scheduleRevision || 0);
      var needsFetch = !!(st && st.fetch_required === true);
      if (!needsFetch && serverRev && serverRev > localRev) needsFetch = true;

      _log("ws_live_status_tick", {
        fetchRequired: needsFetch,
        serverRev: serverRev || null,
        localRev: localRev || null,
      });

      if (needsFetch) {
        rt.pendingRev = serverRev || rt.pendingRev || null;
        rt.forceFetchSnapshot = true;
        scheduleNext(0.1, "ws_invalidate");
        return;
      }
    } catch (e) {
      _log("ws_live_status_error", { error: String(e && e.message ? e.message : e) });
    }

    _startWsLiveStatusSafeguard("tick_continue");
  }

  function maybeLogPollState(activeWindow, nextPollSec) {
    if (!isDebug()) return;
    const now = Date.now();
    const last = Number(rt.pollStateLastLogTs) || 0;
    if (last && (now - last) < 10 * 60 * 1000) return; // 10 minutes
    rt.pollStateLastLogTs = now;
    try {
      console.log(
        "[display] poll-state",
        {
          activeWindow: !!activeWindow,
          nextPollSec: Number(nextPollSec) || 0,
          status304Streak: Number(rt.status304Streak) || 0,
          statusEverySec: Number(rt.statusEverySec) || 0,
          scheduleRevision: Number(rt.scheduleRevision) || 0,
          at: new Date().toISOString(),
        }
      );
    } catch (e) {}
  }

  function revStorageKey() {
    // Scope by token to avoid collisions when multiple screens are opened on the same browser.
    const t = (getToken() || "").toString();
    const safe = encodeURIComponent(t).slice(0, 80);
    return "display_rev:" + safe;
  }

  function _stableUnitInterval(seed) {
    try {
      var s = String(seed || "");
      if (!s) return Math.random();
      var h = 2166136261;
      for (var i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h += (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24);
      }
      return ((h >>> 0) % 1000000) / 1000000;
    } catch (e) {
      return Math.random();
    }
  }

  (function initRevision() {
    try {
      const raw = localStorage.getItem(revStorageKey()) || "";
      const n = parseInt(raw, 10);
      rt.scheduleRevision = isNaN(n) ? 0 : Math.max(0, n);
    } catch (e) {
      rt.scheduleRevision = 0;
    }
  })();

  // Pick a stable per-device jitter: ~±25% لتوزيع أفضل للحمل مع عدد كبير من الشاشات
  (function initRefreshJitter() {
    try {
      const seed = getOrCreateDeviceId() || window.location.pathname || "display";
      const v = (_stableUnitInterval("poll:" + seed) * 0.5) - 0.25; // -0.25..+0.25
      rt.refreshJitterFrac = Math.abs(v) < 0.01 ? 0.20 : v;
    } catch (e) {
      rt.refreshJitterFrac = 0.20;
    }
  })();

  // ===========================================================================
  // ===== Client-Side Schedule Engine (day_path) ==============================
  // ===========================================================================
  // Uses the full day timeline received from the server to handle ALL period/break
  // transitions locally. This eliminates the need for server polling on time-based
  // transitions — the server is only contacted when data changes (via WebSocket push).
  // ===========================================================================

  const _dayEngine = {
    blocks: [],       // sorted [{kind,label,from,to,fromMs,toMs,index}, ...]
    lastDayKey: "",   // signature to detect changes
    ringPoints: [],   // sorted epoch-ms boundaries to ring on
  };

  function _snapshotScheduleDate(payload) {
    var meta = (payload && payload.meta) || {};
    var value = safeText(meta.date || meta.local_date || (payload && payload.now) || "");
    var match = value.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : "";
  }

  function _snapshotBlocksLocalSchedule(payload) {
    var state = (payload && payload.state) || {};
    var type = normalizeDisplayStateType(state.type || "");
    var reason = getStateReason(state);
    return type === "holiday" || type === "setup" || reason === "holiday" ||
      reason === "awaiting_setup" || reason === "offline_unknown_day" ||
      !!(payload && payload.meta && payload.meta.is_school_day === false);
  }

  /**
   * Load day_path from a snapshot payload.
   * Call once per snapshot render (idempotent if data unchanged).
   */
  function dayEngineLoad(payload) {
    if (!payload) return;
    var base = nowMs();
    var today = _localDateKey(base);
    var snapshotDate = _snapshotScheduleDate(payload);
    // Server closures/setup take priority, even if a legacy response retains blocks.
    // Yesterday's snapshot must be rehydrated before it can drive today's clock.
    if (_snapshotBlocksLocalSchedule(payload) || (snapshotDate && snapshotDate !== today)) {
      dayEngineClear();
      return;
    }
    var dp = payload.day_path;
    // Missing day_path is a legacy/partial response; [] is an authoritative cancellation.
    if (!Array.isArray(dp)) {
      if (_dayEngine.lastDayKey && _dayEngine.lastDayKey.split("|")[0] !== today) dayEngineClear();
      return;
    }
    if (!dp.length) {
      dayEngineClear();
      return;
    }

    // Include the school-local date: identical hours tomorrow need new epoch times.
    var sig = "";
    try { sig = JSON.stringify(dp); } catch (e) { sig = String(dp.length); }
    sig = today + "|" + snapshotDate + "|" + sig;
    if (sig === _dayEngine.lastDayKey) return;
    _dayEngine.lastDayKey = sig;

    var blocks = [];
    for (var i = 0; i < dp.length; i++) {
      var b = dp[i];
      if (!b || !b.from || !b.to) continue;
      var fMs = hmToMs(b.from, base);
      var tMs = hmToMs(b.to, base);
      if (!fMs || !tMs || tMs <= fMs) continue;
      blocks.push({
        kind: safeText(b.kind || b.type || "period").toLowerCase(),
        label: safeText(b.label || ""),
        class: safeText(b["class"] || b.class_name || ""),
        teacher: safeText(b.teacher || ""),
        from: safeText(b.from),
        to: safeText(b.to),
        fromMs: fMs,
        toMs: tMs,
        index: b.index || null,
        // Exam windows keep their label and badge on locally driven transitions.
        exam: b.exam === true,
      });
    }
    blocks.sort(function (a, b) { return a.fromMs - b.fromMs; });
    _dayEngine.blocks = blocks;

    // Build unique bell boundaries (start/end of period/break blocks).
    // Using time boundaries directly keeps bell behavior independent from UI counters.
    var ringMap = Object.create(null);
    for (var j = 0; j < blocks.length; j++) {
      var rb = blocks[j];
      if (!rb) continue;
      var knd = safeText(rb.kind || "").toLowerCase();
      if (knd !== "period" && knd !== "break") continue;
      if (rb.fromMs && isFinite(Number(rb.fromMs))) ringMap[String(Math.floor(Number(rb.fromMs)))] = 1;
      if (rb.toMs && isFinite(Number(rb.toMs))) ringMap[String(Math.floor(Number(rb.toMs)))] = 1;
    }
    var points = Object.keys(ringMap)
      .map(function (x) { return parseInt(x, 10); })
      .filter(function (x) { return isFinite(x) && x > 0; })
      .sort(function (a, b) { return a - b; });
    _dayEngine.ringPoints = points;

    // New day/schedule signature: reset boundary ring memory so future boundaries can ring.
    lastBellBoundaryCheckMs = nowMs();
    lastBellBoundaryDaySig = sig;
    for (var rk in bellBoundarySeen) {
      if (Object.prototype.hasOwnProperty.call(bellBoundarySeen, rk)) delete bellBoundarySeen[rk];
    }
    scheduleNextBoundaryBell();
  }

  /**
   * Find the active block and the one after it, purely from local time.
   * Returns { current: block|null, next: block|null, dayOver: bool }
   */
  function dayEngineFindNow() {
    var blocks = _dayEngine.blocks;
    if (!blocks.length) return { current: null, next: null, dayOver: false };

    var n = nowMs();
    var current = null;
    var next = null;

    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (n >= b.fromMs && n < b.toMs) {
        current = b;
        next = (i + 1 < blocks.length) ? blocks[i + 1] : null;
        return { current: current, next: next, dayOver: false };
      }
    }

    // Not inside any block — check if before first or after last.
    if (n < blocks[0].fromMs) {
      // Before first block: "before" state, next = first block
      return { current: null, next: blocks[0], dayOver: false };
    }

    if (n >= blocks[blocks.length - 1].toMs) {
      // After last block: day over
      return { current: null, next: null, dayOver: true };
    }

    // In a gap between blocks: the few minutes between two lessons. Real
    // timetables have them all day, so present a passing time that counts
    // down to the next block instead of the morning "before school" copy.
    for (var j = 0; j < blocks.length - 1; j++) {
      if (n >= blocks[j].toMs && n < blocks[j + 1].fromMs) {
        return { current: dayEnginePassingBlock(blocks[j], blocks[j + 1]), next: blocks[j + 1], dayOver: false };
      }
    }

    return { current: null, next: null, dayOver: false };
  }

  // A break-shaped block spanning the gap. Treating it as a break keeps the
  // lists on the upcoming period and the countdown on that period's start.
  function dayEnginePassingBlock(prev, next) {
    var nextKind = safeText(next.kind || "").toLowerCase();
    var nextTitle = nextKind === "period" ? formatPeriodTitle(next) : safeText(next.label || "");
    return {
      kind: "break",
      passing: true,
      label: nextTitle ? "الانتقال إلى " + nextTitle : "بين الحصص",
      from: prev.to,
      to: next.from,
      fromMs: prev.toMs,
      toMs: next.fromMs,
    };
  }

  function dayEngineIsWithinPeriodDay(baseMs) {
    var blocks = _dayEngine.blocks || [];
    var firstPeriodStart = null;
    var lastPeriodEnd = null;

    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (!block || safeText(block.kind || "").toLowerCase() !== "period") continue;
      var fromMs = Number(block.fromMs);
      var toMs = Number(block.toMs);
      if (!isFinite(fromMs) || !isFinite(toMs) || toMs <= fromMs) continue;
      if (firstPeriodStart === null || fromMs < firstPeriodStart) firstPeriodStart = fromMs;
      if (lastPeriodEnd === null || toMs > lastPeriodEnd) lastPeriodEnd = toMs;
    }

    if (firstPeriodStart === null || lastPeriodEnd === null) return null;
    var currentMs = isFinite(Number(baseMs)) ? Number(baseMs) : nowMs();
    return currentMs >= firstPeriodStart && currentMs < lastPeriodEnd;
  }

  function dayEngineResolvePeriodIndex(block) {
    if (!block) return null;

    var direct = getPeriodIndex(block);
    if (direct && Number(direct) > 0) return Number(direct);

    var blocks = _dayEngine.blocks || [];
    if (!blocks.length) return null;

    var ord = 0;
    var bf = safeText(block.from || "");
    var bt = safeText(block.to || "");
    var bl = safeText(block.label || "");

    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (safeText(b.kind || "").toLowerCase() !== "period") continue;
      ord += 1;

      var idx = getPeriodIndex(b);
      var candidate = idx && Number(idx) > 0 ? Number(idx) : ord;

      if (b === block) return candidate;

      var sameWindow = safeText(b.from || "") === bf && safeText(b.to || "") === bt;
      var sameLabel = bl && safeText(b.label || "") === bl;
      if (sameWindow || sameLabel) return candidate;
    }

    return null;
  }

  function dayEngineReferencePeriodIndex() {
    var runtime = Number(rt && rt.activePeriodIndex);
    if (isFinite(runtime) && runtime > 0) return Math.floor(runtime);

    if (!_dayEngine.blocks.length) return null;

    var res = dayEngineFindNow();
    if (!res || res.dayOver) return null;

    if (res.current) {
      var kind = safeText(res.current.kind || "").toLowerCase();
      if (kind === "period") {
        var curIdx = dayEngineResolvePeriodIndex(res.current);
        if (curIdx && curIdx > 0) return curIdx;
      }
      if (kind === "break") {
        var nextIdx = dayEngineResolvePeriodIndex(res.next);
        if (nextIdx && nextIdx > 0) return nextIdx;
      }
    }

    if (res.next) {
      var idx = dayEngineResolvePeriodIndex(res.next);
      if (idx && idx > 0) return idx;
    }

    return null;
  }

  /**
   * Advance the display to a specific block from the day engine.
   * This replaces optimisticAdvanceToNextBlock for day_path-based transitions.
   */
  function dayEngineApplyBlock(block, stateType, nextBlock) {
    if (!block) return false;

    var stType = stateType || block.kind || "period";
    var badge = "حالة اليوم";
    var title = "";
    var stateObj = { from: block.from, to: block.to, label: block.label || "" };
    var currentObj = block;

    if (stType === "period") {
      badge = block.exam ? "اختبار" : "درس";
      title = formatPeriodTitle(block);
      stateObj.label = block.label || title;
    } else if (stType === "break") {
      badge = block.passing ? "بين الحصص" : "استراحة";
      title = block.label || "استراحة";
      stateObj.label = title;
    } else if (stType === "before") {
      badge = DISPLAY_COPY.beforeBadge;
      title = DISPLAY_COPY.beforeTitle;
      stateObj.label = title;
      currentObj = null;
    }

    var range = fmtTimeRange(block.from, block.to);

    // Local transitions write the same DOM that renderState memoizes. Invalidate
    // its snapshot signatures so a later identical slot (including tomorrow)
    // still restores the title/range/next label after a local transition.
    last.stateSig = "";
    last.nextSig = "";
    setTextIfChanged(dom.heroTitle, title);
    setTextIfChanged(dom.heroRange, range);
    setTextIfChanged(dom.badgeKind, badge);

    var nowMsVal = nowMs();
    var targetMs = (stType === "before") ? block.fromMs : block.toMs;
    var rem = Math.max(0, Math.floor((targetMs - nowMsVal) / 1000));

    countdownSeconds = rem;
    hasActiveCountdown = true;
    progressRange = { start: block.fromMs, end: block.toMs };

    var blockPeriodIdx = dayEngineResolvePeriodIndex(block);
    var nextPeriodIdx = dayEngineResolvePeriodIndex(nextBlock);

    if (stType === "period") {
      rt.activePeriodIndex = blockPeriodIdx || rt.activePeriodIndex;
      rt.activeFromHM = block.from;
    } else if (stType === "break") {
      // During break, use the upcoming period index so ended standby items disappear immediately.
      rt.activePeriodIndex = nextPeriodIdx || rt.activePeriodIndex;
      rt.activeFromHM = block.from;
    } else if (stType === "before") {
      // Before first period (or in gaps), keep filter aligned with the next period.
      rt.activePeriodIndex = nextPeriodIdx || rt.activePeriodIndex;
      rt.activeFromHM = block.from;
    }
    rt.activeToHM = block.to;
    rt.activeStateType = stType;
    rt.activeTargetHM = (stType === "before") ? block.from : block.to;
    rt.activeTargetMs = isFinite(Number(targetMs)) ? Number(targetMs) : null;
    rt.dayOver = false;
    var localPeriodDayWindow = dayEngineIsWithinPeriodDay(nowMsVal);
    rt.isPeriodDayWindow = localPeriodDayWindow === null
      ? (stType === "period" || stType === "break" || !!rt.isPeriodDayWindow)
      : localPeriodDayWindow;
    applyBoardStatePresentation(stType, rem > 0, block.passing ? "passing" : (block.exam ? "exam" : ""));

    // Record the currently rendered core state, but do not mark countdown-zero
    // as handled yet. Zero should only be consumed when a boundary transition
    // actually fires, otherwise TVs that land directly on 00:00 can get stuck.
    lastStateCoreSig = stType + "||" + safeText(title || "") + "||" + safeText(block.from || "") + "||" + safeText(block.to || "");

    // Refresh both lists together when the local clock enters a new slot.
    try {
      renderPeriodLists(lastPayloadForFiltering);
    } catch (e) {}

    // Fixed day boards are preloaded before the first period but remain gated.
    // Re-render them when the local clock enters the lesson-day window so they
    // appear at the boundary without waiting for the next server snapshot.
    try {
      if (lastPayloadForFiltering) renderFeaturedPanel(lastPayloadForFiltering);
    } catch (e) {}

    // Re-render mini schedule.
    try {
      if (lastPayloadForFiltering) renderMiniSchedule(lastPayloadForFiltering, nowMsVal);
    } catch (e) {}

    try {
      renderCurrentChips(stType, stateObj, currentObj);
    } catch (e) {}

    try {
      renderNextLabel(nextBlock || null);
    } catch (e) {}

    return true;
  }

  /**
   * Handle countdown reaching zero using the day engine.
   * Chains through all blocks locally without needing a server fetch.
   * Returns true if it handled the transition locally.
   */
  function dayEngineOnZero() {
    if (!_dayEngine.blocks.length) return false;

    var res = dayEngineFindNow();

    if (res.dayOver) {
      // Day ended — show day-over state, no need to fetch.
      return dayEngineApplyDayOver();
    }

    if (res.current) {
      // We're inside a block — show it.
      checkStateTransitionBell(res.current.kind);
      return dayEngineApplyBlock(res.current, res.current.kind, res.next);
    }

    if (res.next) {
      // We're between blocks or before the first — show "waiting for next".
      checkStateTransitionBell("before");
      return dayEngineApplyBlock(res.next, "before", res.next);
    }

    return false;
  }

  function dayEngineRuntimeSlotSig() {
    var type = safeText(rt && rt.activeStateType ? rt.activeStateType : "").toLowerCase();
    if (rt && rt.dayOver) type = "after";
    return type + "||" + safeText(rt && rt.activeFromHM ? rt.activeFromHM : "") + "||" + safeText(rt && rt.activeToHM ? rt.activeToHM : "");
  }

  function dayEngineDesiredSlotSig(res) {
    if (!res || typeof res !== "object") return "";
    if (res.dayOver) return "after||||";
    if (res.current) {
      var k = safeText(res.current.kind || "period").toLowerCase();
      return k + "||" + safeText(res.current.from || "") + "||" + safeText(res.current.to || "");
    }
    if (res.next) {
      return "before||" + safeText(res.next.from || "") + "||" + safeText(res.next.to || "");
    }
    return "";
  }

  function dayEngineApplyDayOver() {
    const afterCopy = getAfterDayOverCopy();
    last.stateSig = "";
    last.nextSig = "";
    rt.dayOver = true;
    rt.isPeriodDayWindow = false;
    rt.activePeriodIndex = null;
    rt.activeStateType = "after";
    rt.activeFromHM = null;
    rt.activeToHM = null;
    rt.activeTargetHM = null;
    rt.activeTargetMs = null;
    setTextIfChanged(dom.heroTitle, afterCopy.title);
    setTextIfChanged(dom.heroRange, "");
    setTextIfChanged(dom.badgeKind, afterCopy.badge);
    countdownSeconds = null;
    hasActiveCountdown = false;
    progressRange = { start: null, end: null };
    applyBoardStatePresentation("after", false);
    lastStateCoreSig = "after||" + afterCopy.title + "||||";
    lastZeroHandledCoreSig = lastStateCoreSig;
    try { renderCurrentChips("after", { label: afterCopy.title, from: null, to: null }, null); } catch (e) {}
    try { renderNextLabel(null); } catch (e) {}
    // Clear every day-scoped panel at the moment the day ends, not on the next
    // payload. This path fires from the local clock, so without it the board
    // could keep showing standby rows and the honour board for minutes after
    // the last bell — up to a full poll interval out of hours.
    try { renderPeriodClasses([]); } catch (e) {}
    try { renderStandby([]); } catch (e) {}
    try { renderFeaturedPanel(lastPayloadForFiltering); } catch (e) {}
    return true;
  }

  /**
   * تفريغ محرك اليوم.
   *
   * يستبدل الجدول الفارغ الصريح الجدول السابق، بينما غياب day_path يحافظ
   * على توافق الاستجابات القديمة. تُلغى أهداف العد والجرس مع الجدول نفسه.
   */
  function dayEngineClear() {
    _dayEngine.blocks = [];
    _dayEngine.ringPoints = [];
    _dayEngine.lastDayKey = "";
    clearNamedTimer("bell_boundary");
    lastBellBoundaryCheckMs = nowMs();
    lastBellBoundaryDaySig = "";
    for (var key in bellBoundarySeen) {
      if (Object.prototype.hasOwnProperty.call(bellBoundarySeen, key)) delete bellBoundarySeen[key];
    }
    countdownSeconds = null;
    hasActiveCountdown = false;
    progressRange = { start: null, end: null };
    rt.activePeriodIndex = null;
    rt.activeFromHM = null;
    rt.activeToHM = null;
    rt.activeTargetHM = null;
    rt.activeTargetMs = null;
    rt.isPeriodDayWindow = false;
    rt.transitionUntilTs = 0;
  }

  function dayEngineSyncToLocalNow() {
    if (!_dayEngine.blocks.length) return false;
    if (_snapshotBlocksLocalSchedule(lastPayloadForFiltering)) return false;
    var res = dayEngineFindNow();
    var want = dayEngineDesiredSlotSig(res);
    if (!want) return false;

    var have = dayEngineRuntimeSlotSig();
    if (want === have) return false;

    var nextType = "before";
    if (res.dayOver) nextType = "after";
    else if (res.current) nextType = safeText(res.current.kind || "period").toLowerCase();

    try { checkStateTransitionBell(nextType); } catch (e) {}

    if (res.dayOver) return dayEngineApplyDayOver();
    if (res.current) return dayEngineApplyBlock(res.current, nextType, res.next);
    if (res.next) return dayEngineApplyBlock(res.next, "before", res.next);
    return false;
  }

  function pickTokenFromUrl() {
    try {
      const qs = new URLSearchParams(window.location.search);
      return (qs.get("token") || qs.get("t") || "").trim();
    } catch (e) {
      return "";
    }
  }

  function pickTokenFromSnapshotUrl() {
    try {
      const raw = (cfg.SNAPSHOT_URL || "").toString().trim();
      if (!raw) return "";
      const u = new URL(raw, window.location.origin);
      const path = (u.pathname || "").toString();
      // Supports: /api/display/snapshot/<token>/  (and aliases today/live)
      const m = path.match(/\/api\/display\/(?:snapshot|today|live)\/([^\/]+)\/?$/i);
      if (!m || !m[1]) return "";
      return decodeURIComponent(m[1]).trim();
    } catch (e) {
      return "";
    }
  }

  function getToken() {
    return (cfg.SERVER_TOKEN || pickTokenFromUrl() || pickTokenFromSnapshotUrl() || "").trim();
  }

  function resolveSnapshotUrl() {
    if (cfg.SNAPSHOT_URL) return cfg.SNAPSHOT_URL;
    const t = getToken();
    if (t) return "/api/display/snapshot/" + encodeURIComponent(t) + "/";
    return "/api/display/snapshot/";
  }

  function resolveStatusUrl() {
    // Lightweight endpoint; prefer token in path when available (same pattern as snapshot).
    const t = getToken();
    if (t) return "/api/display/status/" + encodeURIComponent(t) + "/";
    return "/api/display/status/";
  }

  // ===== Farewell beacon =====================================================
  // A television being switched off and a school losing its internet look
  // identical from the server: the heartbeat simply stops. One beacon on the
  // way out is what lets the offline alert name the cause instead of listing
  // every possibility. Fire-and-forget — it never blocks teardown or retries.
  var _goodbyeSent = false;

  function sendGoodbyeBeacon(reason) {
    if (IS_PREVIEW || _goodbyeSent) return;
    var t = "";
    try {
      t = (getToken() || "").toString().trim();
    } catch (e) {
      t = "";
    }
    if (!t) return;
    _goodbyeSent = true;

    var url = "/api/display/goodbye/" + encodeURIComponent(t) + "/";
    var online = null;
    try {
      if (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean") online = navigator.onLine;
    } catch (e) {}
    var payload = JSON.stringify({ reason: String(reason || "pagehide"), online: online });

    // text/plain keeps this a simple request: no preflight, no cookies needed.
    try {
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        if (navigator.sendBeacon(url, new Blob([payload], { type: "text/plain;charset=UTF-8" }))) return;
      }
    } catch (e) {}
    try {
      fetch(url, {
        method: "POST",
        body: payload,
        keepalive: true,
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
      }).catch(function () {});
    } catch (e) {}
  }

  function resolveImageURL(raw) {
    if (!raw) return "";
    let s = String(raw).trim();
    if (!s) return "";
    if (/^data:image\//i.test(s) || /^blob:/i.test(s)) return s;
    if (/^https?:\/\//i.test(s)) return s.replace(/^https?:\/\//i, "//");
    if (s.charAt(0) === "/") return s;
    let pref = cfg.MEDIA_PREFIX || "/media/";
    if (pref.charAt(pref.length - 1) !== "/") pref += "/";
    return pref + s.replace(/^\.?\/*/, "");
  }

  // ===== Time helpers =====
  // serverOffsetMs: difference between server time and local time
  // NOT persisted to localStorage to avoid stale values causing wrong period display
  let serverOffsetMs = 0;
  let hasServerClockSync = false;
  
  // ✅ CLOCK DRIFT DETECTION: مراقبة تغيرات التوقيت المحلي
  let lastLocalTime = Date.now();
  let lastCheckTime = Date.now();
  let clockDriftDetected = false;
  
  // ✅ THROTTLING: منع الطلبات الزائدة على السيرفر
  let lastReSyncTime = 0;
  const RE_SYNC_COOLDOWN = 30000; // 30 ثانية بين كل re-sync
  let lastServerSyncAt = 0; // آخر وقت وصلنا فيه وقت خادم صالح (status/snapshot)
  let lastServerHeaderSyncAt = 0; // وقت آخر تزامن من ترويسة غير مخزنة مؤقتًا
  
  let serverTzOffsetMin = null;
  let serverLocalDateStr = null; // YYYY-MM-DD
  let serverDayStartMs = null; // epoch ms for server local day start
  
  function nowMs() {
    return Date.now() + serverOffsetMs;
  }

  function applyServerNowMs(serverNowMs, source) {
    const n = Number(serverNowMs);
    if (!isFinite(n) || n <= 0) return;
    const measured = n - Date.now();
    const delta = measured - serverOffsetMs;
    // Snap hard on the first sync, on detected clock jumps, or while still off
    // by at least one second so the bell/countdown stay aligned to the server.
    if (!hasServerClockSync || clockDriftDetected || Math.abs(delta) >= 1000) {
      serverOffsetMs = measured;
    } else {
      // Only smooth small jitter once we are already close to server time.
      serverOffsetMs = Math.round(serverOffsetMs * 0.5 + measured * 0.5);
    }
    hasServerClockSync = true;
    lastServerSyncAt = Date.now();
    if (source === "header") lastServerHeaderSyncAt = lastServerSyncAt;
    _log("clock_sync", {
      source: source || "unknown",
      offsetMs: Math.round(serverOffsetMs),
      sampleAgeMs: Math.max(0, Math.round(Date.now() - n)),
    });
    
    // ✅ تحديث آخر وقت معروف للمراقبة
    lastLocalTime = Date.now();
    lastCheckTime = Date.now();
    clockDriftDetected = false;

    // A corrected offset changes every epoch boundary derived from HH:MM.
    // Re-arm the precise bell timer so it remains aligned after clock sync.
    try { scheduleNextBoundaryBell(); } catch (e) {}
    // Status responses can correct the clock without fetching a new snapshot.
    // Re-evaluate timed content after a real jump; sub-second jitter must not
    // keep rearming boundaries or interrupting the current announcement page.
    if (Math.abs(delta) >= 1000) {
      try { renderAnnouncements(annSource); } catch (e) {}
      try { renderEmergencyAlerts(emergencySource); } catch (e) {}
    }
  }

  // ✅ CLOCK DRIFT DETECTION: كشف تغييرات التوقيت المحلي الفجائية
  // ⚠️ IMPORTANT: هذه الدالة لا ترسل أي request، فقط تكشف التغيير
  function detectClockDrift() {
    const now = Date.now();
    const expectedElapsed = now - lastCheckTime;
    
    // إذا مر أقل من 100ms، تجاهل (قريب جداً)
    if (expectedElapsed < 100) return false;
    
    // إذا مر أكثر من 3 ثواني، قد يكون tab sleep - تحقق بحذر
    if (expectedElapsed > 3000) {
      lastCheckTime = now;
      lastLocalTime = now;
      return true; // نطلب re-sync لأننا كنا inactive
    }
    
    // حساب الفرق بين الوقت الفعلي والمتوقع
    const actualElapsed = now - lastLocalTime;
    const drift = Math.abs(actualElapsed - expectedElapsed);
    
    // إذا كان الفرق أكثر من ثانية واحدة = تغيير في الوقت المحلي
    if (drift > 1000) {
      lastCheckTime = now;
      lastLocalTime = now;
      clockDriftDetected = true;
      return true;
    }
    
    lastCheckTime = now;
    lastLocalTime = now;
    return false;
  }

  // ✅ THROTTLED RE-SYNC: طلب re-sync مع حماية من الطلبات الزائدة
  // ⚠️ COST PROTECTION: لا يرسل أكثر من request واحد كل 30 ثانية
  function requestReSyncIfNeeded() {
    if (isTerminalBlockedMode()) {
      _log("wake_blocked_due_to_binding_loss", _logContext({
        sourcePath: "requestReSyncIfNeeded",
        action: "resync_skipped",
      }));
      return;
    }
    if (isBlocked) return;
    // A detected clock jump is the one case the WebSocket cannot answer: its
    // frames carry no server time, and the display polls only about once an
    // hour while the socket is healthy. Left unsynced, the bell and every
    // countdown on the board follow the television's own wrong clock until the
    // next poll. The cooldown below still bounds how often this can fire.
    if (rt && rt.wsConnected && !clockDriftDetected) {
      _log("resync_skipped", { reason: "ws_connected" });
      return;
    }
    if (rt && rt.mode === "sleeping") {
      _log("resync_skipped", { reason: "sleeping" });
      return;
    }
    const now = Date.now();

    // We already receive server time on normal status/snapshot responses.
    // If sync is still fresh, skip extra re-sync requests completely.
    const pollEveryMs = Math.max(1000, Math.round((Number(rt && rt.statusEverySec) || Number(cfg.REFRESH_EVERY) || 20) * 1000));
    const freshSyncWindowMs = Math.max(30000, Math.round(pollEveryMs * 1.5));
    if (!clockDriftDetected && lastServerSyncAt > 0 && now - lastServerSyncAt < freshSyncWindowMs) return;

    // Avoid piling re-sync while a status request is already in-flight.
    if (inflightStatus) return;

    const timeSinceLastSync = now - lastReSyncTime;
    
    // ✅ COOLDOWN: إذا كان آخر re-sync قبل أقل من 5 ثوانٍ، تجاهل
    if (timeSinceLastSync < RE_SYNC_COOLDOWN) {
      if (isDebug()) setDebugText(`Re-sync cooldown: ${(RE_SYNC_COOLDOWN - timeSinceLastSync) / 1000}s remaining`);
      return;
    }
    
    // ✅ UPDATE: نسجل وقت آخر re-sync
    lastReSyncTime = now;
    
    // ✅ SEND: الآن فقط نرسل الطلب
    _log("resync_requested", { mode: rt.mode, timeSinceLastSync: timeSinceLastSync });
    if (isDebug()) setDebugText("Clock drift detected - re-syncing...");
    safeFetchStatus().catch(() => {});
  }

  function _parseTzOffsetMinFromIso(iso) {
    const s = (iso || "").toString().trim();
    if (!s) return null;
    // Match trailing timezone: Z or ±HH:MM
    const m = s.match(/(Z|[+-]\d{2}:?\d{2})\s*$/i);
    if (!m || !m[1]) return null;
    const z = m[1].toUpperCase();
    if (z === "Z") return 0;
    const mm = z.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (!mm) return null;
    const sign = mm[1] === "-" ? -1 : 1;
    const hh = parseInt(mm[2], 10);
    const mn = parseInt(mm[3], 10);
    if (!isFinite(hh) || !isFinite(mn)) return null;
    return sign * (hh * 60 + mn);
  }

  function _computeDayStartMs(localDateStr, tzOffsetMin) {
    const ds = (localDateStr || "").toString().trim();
    if (!ds) return null;
    const m = ds.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const d = parseInt(m[3], 10);
    if (!isFinite(y) || !isFinite(mo) || !isFinite(d)) return null;
    const off = Number(tzOffsetMin);
    if (!isFinite(off)) return null;
    // Day start in server timezone => UTC midnight minus offset.
    return Date.UTC(y, mo - 1, d, 0, 0, 0) - off * 60 * 1000;
  }

  function applyServerCalendar(localDateStr, tzOffsetMin) {
    if (!localDateStr) return;
    const off = Number(tzOffsetMin);
    if (!isFinite(off)) return;
    serverLocalDateStr = String(localDateStr);
    serverTzOffsetMin = off;
    serverDayStartMs = _computeDayStartMs(serverLocalDateStr, serverTzOffsetMin);
  }

  function _serverDayStartMsForBase(baseMs) {
    const off = Number(serverTzOffsetMin);
    if (!isFinite(off)) return null;
    const b = Number(baseMs || nowMs());
    if (!isFinite(b) || b <= 0) return null;
    // Convert to "server local wall clock" by shifting with offset, then use UTC getters.
    const wall = new Date(b + off * 60 * 1000);
    const y = wall.getUTCFullYear();
    const mo = wall.getUTCMonth();
    const d = wall.getUTCDate();
    // Day start in server timezone => UTC midnight minus offset.
    return Date.UTC(y, mo, d, 0, 0, 0) - off * 60 * 1000;
  }

  function serverWallNowDate() {
    // Shift by tz offset and interpret via UTC getters/formatting.
    const current = nowMs();
    const off = serverTzOffsetMin === null ? -new Date(current).getTimezoneOffset() : serverTzOffsetMin;
    return new Date(current + off * 60 * 1000);
  }

  // Clock display follows the school's local timezone as reported by the server.
  function localWallNowDate() {
    return serverWallNowDate();
  }

  function fmtLocal12HM(dateObj) {
    const d = dateObj instanceof Date ? dateObj : localWallNowDate();
    const h24 = d.getUTCHours();
    const h12 = h24 % 12 || 12;
    const meridiem = h24 >= 12 ? "م" : "ص";
    return fmt2(h12) + ":" + fmt2(d.getUTCMinutes()) + " " + meridiem;
  }

  function fmtTimeRange(fromHM, toHM) {
    // Bidi-safe: isolate as LTR so times don't visually flip in RTL UI.
    // U+2066 LRI ... U+2069 PDI
    return "\u2066" + toTimeStr(fromHM) + " → " + toTimeStr(toHM) + "\u2069";
  }

  function toTimeStr(t) {
    if (!t) return "--:--";
    const parts = String(t).split(":");
    if (parts.length < 2) return "--:--";
    return fmt2(parts[0]) + ":" + fmt2(parts[1]);
  }

  function hmToMs(hm, baseMs) {
    if (!hm) return null;
    const parts = String(hm).split(":");
    if (parts.length < 2) return null;
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(m)) return null;

    // Use the caller's reference time when available so countdown logic stays
    // deterministic within the same render/tick. Fallback to nowMs() only when
    // no base was provided.
    const b = isFinite(Number(baseMs)) ? Number(baseMs) : nowMs();
    
    // Prefer server-derived day start to avoid relying on the device timezone.
    // We compute it from server tz offset + base time to stay correct across midnight
    // even if we don't fetch a new snapshot yet.
    const dayStart = _serverDayStartMsForBase(b) || (serverDayStartMs && isFinite(serverDayStartMs) ? Number(serverDayStartMs) : null);
    if (dayStart && isFinite(dayStart)) {
      let t = dayStart + (h * 60 + m) * 60 * 1000;
      // Handle midnight rollover (e.g., base near 23:55 and target 00:05 should be next day).
      const diff = t - b;
      const dayMs = 24 * 60 * 60 * 1000;
      if (diff < -18 * 60 * 60 * 1000) t += dayMs;
      else if (diff > 18 * 60 * 60 * 1000) t -= dayMs;
      return t;
    }

    // Fallback: device timezone (last resort).
    const d = new Date(b);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0).getTime();
  }

  function isEnded(endHM, baseMs) {
    const end = hmToMs(endHM, baseMs);
    if (!end) return false;
    // ✅ FIX: استخدام nowMs() دائماً للحصول على الوقت الصحيح المتزامن
    return nowMs() >= end;
  }

  function isBoundaryReached(targetHM, targetMs, refMs) {
    const n = isFinite(Number(refMs)) ? Number(refMs) : nowMs();
    let t = isFinite(Number(targetMs)) ? Number(targetMs) : null;
    if (!t && targetHM) t = hmToMs(targetHM, n);
    if (!t || !isFinite(t)) return false;
    return n >= t;
  }

  function isNowBetween(startHM, endHM, baseMs) {
    const s = hmToMs(startHM, baseMs);
    const e = hmToMs(endHM, baseMs);
    if (!s || !e) return false;
    // ✅ FIX: استخدام nowMs() دائماً للحصول على الوقت الصحيح المتزامن
    const n = nowMs();
    return n >= s && n < e;
  }

  // ===== Period index/title =====
  function getPeriodIndex(periodObj) {
    if (!periodObj || typeof periodObj !== "object") return null;
    const raw =
      _nc(periodObj.index,
      _nc(periodObj.period_index,
      _nc(periodObj.current_period_index,
      _nc(periodObj.current_idx,
      _nc(periodObj.idx,
      _nc(periodObj.period,
      _nc(periodObj.period_no,
      _nc(periodObj.current_period_no,
      _nc(periodObj.period_number,
      _nc(periodObj.periodNum,
      _nc(periodObj.slot_index,
      periodObj.order)))))))))));

    if (raw === null || raw === undefined || raw === "") return null;
    
    // محاولة تحويل لرقم مباشرة
    const n = parseInt(String(raw), 10);
    if (isFinite(n) && n > 0) return n;
    
    // ✅ FIX: استخراج الرقم من النص العربي (مثل "الحصة الثانية" → 2)
    const rawStr = String(raw).trim();
    const arabicMap = {
      "الأولى": 1, "الاولى": 1, "أولى": 1, "اولى": 1,
      "الثانية": 2, "ثانية": 2,
      "الثالثة": 3, "ثالثة": 3,
      "الرابعة": 4, "رابعة": 4,
      "الخامسة": 5, "خامسة": 5,
      "السادسة": 6, "سادسة": 6,
      "السابعة": 7, "سابعة": 7,
      "الثامنة": 8, "ثامنة": 8,
      "التاسعة": 9, "تاسعة": 9,
      "العاشرة": 10, "عاشرة": 10,
      "الحادية عشرة": 11, "حادية عشرة": 11,
      "الثانية عشرة": 12, "ثانية عشرة": 12,
      "الثالثة عشرة": 13, "ثالثة عشرة": 13,
      "الرابعة عشرة": 14, "رابعة عشرة": 14,
      "الخامسة عشرة": 15, "خامسة عشرة": 15,
    };
    
    // البحث عن الرقم في النص
    for (const [key, value] of Object.entries(arabicMap)) {
      if (rawStr.includes(key)) return value;
    }
    
    return null;
  }

  function arabicOrdinalFeminine(n) {
    const idx = parseInt(String(n), 10);
    if (!idx || isNaN(idx) || idx <= 0) return null;

    const ord = [
      "الأولى",
      "الثانية",
      "الثالثة",
      "الرابعة",
      "الخامسة",
      "السادسة",
      "السابعة",
      "الثامنة",
      "التاسعة",
      "العاشرة",
      "الحادية عشرة",
      "الثانية عشرة",
      "الثالثة عشرة",
      "الرابعة عشرة",
      "الخامسة عشرة",
    ];

    if (idx <= ord.length) return ord[idx - 1];
    return null;
  }

  function formatPeriodTitle(p) {
    // Exam windows are numbered 1..n but are not lessons 1..n; they carry
    // their own title (the subject, or the exam period).
    if (p && p.exam && safeText(p.label)) return safeText(p.label);
    const idx = getPeriodIndex(p);
    if (!idx) return "الحصة";

    const ord = arabicOrdinalFeminine(idx);
    if (ord) return "الحصة " + ord;

    // fallback for uncommon indices
    return "الحصة رقم " + toArabicDigits(idx);
  }

  function getCurrentActivityLabel(stType, currentObj, stateObj) {
    const cur = currentObj || {};
    const st = stateObj || {};
    if (stType === "period") {
      return safeText(cur.label || cur.subject || st.label || "");
    }
    return safeText(cur.label || st.label || "");
  }

  function renderNextLabel(nextObj) {
    if (!dom.nextLabel) return;

    toggleHidden(dom.nextLabel.parentNode, !nextObj);
    if (!nextObj) {
      setTextIfChanged(dom.nextLabel, "—");
      return;
    }

    const kind = safeText(nextObj.kind || nextObj.type || "").trim().toLowerCase();
    const from = toTimeStr(nextObj.from || nextObj.starts_at);
    let title = "";

    if (kind === "period") {
      const periodTitle = formatPeriodTitle(nextObj);
      const activity = safeText(nextObj.label || "");
      title = activity && activity !== periodTitle && activity !== "حصة" ? periodTitle + " · " + activity : periodTitle;
    } else if (kind === "break") {
      title = safeText(nextObj.label || "استراحة");
    } else {
      title = safeText(nextObj.label || "");
    }

    setTextIfChanged(dom.nextLabel, title ? (from !== "--:--" ? title + " (" + from + ")" : title) : "—");
  }

  function getCurrentPeriodIdxFromPayload(payload) {
    if (!payload) return null;
    const cur = payload.current_period || null;
    const n = getPeriodIndex(cur);
    if (n) return n;

    const st = payload.state || {};
    const stCur = st && typeof st === "object" ? st.current || null : null;
    const stNext = st && typeof st === "object" ? st.next || null : null;
    const n2 =
      getPeriodIndex(st) ||
      getPeriodIndex(stCur) ||
      getPeriodIndex(stNext) ||
      (st && typeof st.current_period_index !== "undefined" ? parseInt(st.current_period_index, 10) : NaN) ||
      (st && typeof st.period_index !== "undefined" ? parseInt(st.period_index, 10) : NaN);

    return isNaN(n2) ? null : n2;
  }

  // ===== Day over + standby filter =====
  function computeDayOver(payload, baseMs) {
    const s = (payload && payload.state) || {};
    const stType = normalizeDisplayStateType(s.type || "");
    const stateReason = getStateReason(s);

    if (stType === "holiday" || stateReason === "holiday" || stateReason === "before_hours") return false;
    if (stType === "off" || stType === "after" || stateReason === "after_hours") return true;

    if (Array.isArray(payload && payload.day_path) && payload.day_path.length) {
      const anyNotEnded = payload.day_path.some((x) => x && !isEnded(x.to, baseMs));
      if (!anyNotEnded) return true;
    }

    if (!payload.next_period && s.to && isEnded(s.to, baseMs)) return true;

    return false;
  }

  // Numbered assignments follow the local timetable, including when offline.
  // Older snapshots may have only clock times, or no reliable timing at all.
  function standbyGroups(items, now) {
    const groups = {current: [], later: [], unplaced: []};
    const reference = dayEngineReferencePeriodIndex();
    const currentIndex = rt.activeStateType === "period" ? reference : null;
    const latest = currentStandbyByClass(items, currentIndex);
    const seenCurrent = new Set();
    function timestamp(value) {
      if (!value) return null;
      return /^\d{1,2}:\d{2}/.test(value) ? hmToMs(value, now) : Date.parse(value);
    }
    for (const row of items) {
      if (!row) continue;
      const index = getPeriodIndex(row);
      const from = timestamp(row.from || row.start || row.starts_at);
      const to = timestamp(row.to || row.end || row.ends_at);
      let group = "unplaced";
      if (index && reference) {
        if (index < reference) continue;
        group = index === currentIndex ? "current" : "later";
      } else if (to && to <= now) {
        continue;
      } else if (from && from > now) {
        group = "later";
      } else if (from && ((to && now < to) || (rt.activeStateType === "period" && from === hmToMs(rt.activeFromHM, now)))) {
        group = "current";
      }
      if (group === "current" && index) {
        const className = safeText(row.class_name || row["class"] || row.classroom).trim();
        if (latest.has(className)) {
          if (!seenCurrent.has(className)) groups.current.push(latest.get(className));
          seenCurrent.add(className);
          continue;
        }
      }
      groups[group].push(row);
    }
    const periodStarts = new Map();
    for (const block of _dayEngine.blocks) {
      if (block.kind === "period") periodStarts.set(dayEngineResolvePeriodIndex(block), block.fromMs);
    }
    function startTime(row) {
      return periodStarts.get(getPeriodIndex(row)) || timestamp(row.from || row.start || row.starts_at) || Infinity;
    }
    groups.later.sort((a, b) => startTime(a) - startTime(b) || (getPeriodIndex(a) || 0) - (getPeriodIndex(b) || 0));
    return groups;
  }

  // ===== Adaptive board presentation =====
  function setBoardData(name, value) {
    try {
      if (!document.body || !name) return;
      document.body.dataset[name] = String(value);
    } catch (e) {}
  }

  function refreshAdaptiveLayout() {
    if (!document.body) return;

    const periodEmpty = document.body.dataset.periodEmpty === "1";
    const standbyEmpty = document.body.dataset.standbyEmpty === "1";
    const featuredEmpty = document.body.dataset.featuredEmpty === "1";
    const periodCount = Math.max(0, parseInt(document.body.dataset.periodCount || "0", 10) || 0);
    const standbyCount = Math.max(0, parseInt(document.body.dataset.standbyCount || "0", 10) || 0);
    const stateType = safeText(document.body.dataset.displayState || "");
    const sideEmpty = periodEmpty && standbyEmpty;
    const quietState =
      stateType === "after" ||
      stateType === "holiday" ||
      stateType === "off";
    const sideMode = sideEmpty
      ? "empty"
      : (periodEmpty ? "standby-only" : (standbyEmpty ? "period-only" : "both"));
    const singleCount = periodEmpty ? standbyCount : periodCount;
    const singleCardHeight = clamp(165 + Math.max(1, singleCount) * 132, 320, 780);

    setBoardData("sideEmpty", sideEmpty ? "1" : "0");
    setBoardData("sideMode", sideMode);
    try {
      document.body.style.setProperty("--side-single-height", singleCardHeight + "px");
    } catch (e) {}
    setBoardData(
      "layoutMode",
      sideEmpty ? (featuredEmpty || quietState ? "ambient" : "wide") : "standard"
    );

    try { scheduleFit(0); } catch (e) {}
  }

  const BOARD_STATE_PRESENTATION = {
    exam: {
      status: "اختبار جارٍ الآن",
      activity: "الاختبار الحالي",
      countdownLabel: "ينتهي خلال",
      glyph: "◉",
    },
    period: {
      status: "حصة جارية الآن",
      activity: "تفاصيل النشاط",
      countdownLabel: "المتبقي",
      glyph: "◉",
    },
    break: {
      status: "وقت الاستراحة",
      activity: "حالة الاستراحة",
      countdownLabel: "تنتهي خلال",
      glyph: "◇",
    },
    before: {
      status: "الاستعداد لليوم",
      activity: "الاستعداد الآن",
      countdownLabel: "يبدأ خلال",
      glyph: "☀",
    },
    after: {
      status: "اكتمل اليوم الدراسي",
      activity: "رسالة اليوم",
      countdownLabel: "يوم مكتمل",
      glyph: "✓",
    },
    holiday: {
      status: "إجازة مدرسية",
      activity: "رسالة المدرسة",
      countdownLabel: "إجازة سعيدة",
      glyph: "✦",
    },
    off: {
      status: "خارج وقت الدوام",
      activity: "رسالة المدرسة",
      countdownLabel: "الشاشة جاهزة",
      glyph: "✦",
    },
    passing: {
      status: "بين الحصص",
      activity: "الحصة التالية",
      countdownLabel: "تبدأ خلال",
      glyph: "◇",
    },
    day: {
      status: "اليوم الدراسي",
      activity: "النشاط الحالي",
      countdownLabel: "المتبقي",
      glyph: "◆",
    },
  };

  // `variant` swaps the wording only (e.g. "passing" inside a break-shaped
  // gap); the board state, layout and sleep logic still follow `stateType`.
  function applyBoardStatePresentation(stateType, countdownActive, variant) {
    const normalized = normalizeDisplayStateType(stateType || "") || "day";
    const copy = (variant && BOARD_STATE_PRESENTATION[variant]) ||
      BOARD_STATE_PRESENTATION[normalized] || BOARD_STATE_PRESENTATION.day;

    setBoardData("displayState", normalized);
    setBoardData("countdownActive", countdownActive ? "1" : "0");
    setTextIfChanged(dom.boardStatusText, copy.status);
    setTextIfChanged(dom.activityLabel, copy.activity);
    setTextIfChanged(dom.countdownLabel, copy.countdownLabel);
    setTextIfChanged(dom.countdownGlyph, copy.glyph);
    refreshAdaptiveLayout();
    try { refreshOccasionPresentation(); } catch (e) {}
  }

  function canShowSchoolDayBoards() {
    return !!(rt && rt.isPeriodDayWindow && !rt.dayOver);
  }

  function makeBoardEmptyState(message) {
    const msg = document.createElement("div");
    msg.className = "board-empty-state";
    msg.textContent = safeText(message || "لا توجد بيانات حالياً");
    msg.setAttribute("role", "status");
    return msg;
  }

  // ===== Render: Alert =====
  function normalizeAnnouncementLevel(level) {
    const raw = safeText(level || "").trim().toLowerCase();
    if (raw === "danger" || raw === "error" || raw === "critical" || raw === "emergency" || raw === "urgent") return "danger";
    if (raw === "warn" || raw === "warning" || raw === "alert") return "warning";
    if (raw === "success" || raw === "ok") return "success";
    return "info";
  }

  function renderAlert(title, details, level) {
    setBoardData("announcementEmpty", "0");
    toggleHidden(dom.alertContainer, false);
    if (dom.alertContainer) dom.alertContainer.dataset.alertLevel = normalizeAnnouncementLevel(level);
    setTextIfChanged(dom.alertTitle, title || "تنبيه");
    setTextIfChanged(dom.alertDetails, details || "—");
  }

  // ===== Render: Brand/Theme =====
  var lastAppliedThemeSig = "";

  function forceThemeRepaint() {
    try {
      if (document.body) {
        // Some TV browsers do not repaint CSS variables immediately after
        // changing data-theme. Toggling a harmless attribute and reading layout
        // nudges a repaint without reloading the page.
        document.body.setAttribute("data-theme-refresh", String(Date.now()));
        void document.body.offsetHeight;
      }
    } catch (e) {}

    try { scheduleFit(0); } catch (e) {}
    try {
      setNamedTimer("theme_refit", function () {
        try { scheduleFit(0); } catch (e) {}
      }, 120, "theme_refit");
    } catch (e) {}
  }

  function applyTheme(name) {
    let n = (name || "").toString().trim().toLowerCase();
    if (!n) n = "indigo";
    document.body.setAttribute("data-theme", n);
    try {
      document.documentElement.setAttribute("data-display-theme", n);
    } catch (e) {}
  }

  // ===== Custom colors (optional) =====
  function hexToRgb(hex) {
    const s = (hex || "").toString().trim();
    const m = s.match(/^#([0-9a-fA-F]{6})$/);
    if (!m) return null;
    const v = m[1];
    return {
      r: parseInt(v.slice(0, 2), 16),
      g: parseInt(v.slice(2, 4), 16),
      b: parseInt(v.slice(4, 6), 16),
    };
  }

  function clamp01(x) {
    const n = Number(x);
    if (!isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
  }

  function mixRgb(a, b, t) {
    const k = clamp01(t);
    return {
      r: Math.round(a.r + (b.r - a.r) * k),
      g: Math.round(a.g + (b.g - a.g) * k),
      b: Math.round(a.b + (b.b - a.b) * k),
    };
  }

  function rgbToHex(rgb) {
    const to2 = (n) => {
      const x = Math.max(0, Math.min(255, Number(n) || 0));
      return x.toString(16).padStart(2, "0").toUpperCase();
    };
    return "#" + to2(rgb.r) + to2(rgb.g) + to2(rgb.b);
  }

  function rgba(rgb, a) {
    return "rgba(" + [rgb.r, rgb.g, rgb.b, clamp01(a)].join(",") + ")";
  }

  /**
   * The school's chosen accent colour.
   *
   * These four properties MUST be written to <body>, not to <html>. app.css
   * declares them on `body.display-board` — unconditionally for the defaults and
   * again for every named theme — and a declaration on an element always beats
   * an inherited one. Written to <html> they were shadowed by body's own values
   * and the chosen colour reached nothing on the board. An inline style on body
   * outranks those rules, so the colour wins for the whole subtree.
   */
  function accentColorTarget() {
    return document.body || root;
  }

  function applyAccentColor(hex) {
    const target = accentColorTarget();
    const rgb = hexToRgb(hex);
    if (!rgb) {
      // رجوع للألوان الافتراضية من app.css
      target.style.removeProperty("--accent-main");
      target.style.removeProperty("--accent-sub");
      target.style.removeProperty("--mesh1");
      target.style.removeProperty("--mesh2");
      return;
    }

    const sub = rgbToHex(mixRgb(rgb, { r: 255, g: 255, b: 255 }, 0.30));
    target.style.setProperty("--accent-main", rgbToHex(rgb));
    target.style.setProperty("--accent-sub", sub);
    // Mesh: لمسة خفيفة من نفس اللون
    target.style.setProperty("--mesh1", rgba(rgb, 0.18));
    target.style.setProperty("--mesh2", rgba(rgb, 0.12));
  }

  const last = {
    brandSig: "",
    stateSig: "",
    currentSig: "",
    miniSig: "",
    annSig: "",
    exSig: "",
    pcSig: "",
    sbSig: "",
    nextSig: "",
  };

  function hydrateBrand(payload) {
    const settings = (payload && payload.settings) || {};
    if (Object.prototype.hasOwnProperty.call(settings, "occasion_customizations")) {
      occasionCustomizations = settings.occasion_customizations || {};
    }
    const name = safeText(settings.name || payload.school_name || "");
    const logo = resolveImageURL(screenSetting("screenLogoUrl", "") || settings.logo_url || payload.logo_url || "");
    const theme = safeText(screenSetting("screenTheme", "") || settings.theme || "");
    const schoolType = safeText(settings.school_type || "");
    const accent = safeText(screenSetting("screenAccentColor", "") || settings.display_accent_color || "");
    const initialCustomTheme = window.SchoolDisplayThemes ? window.SchoolDisplayThemes.read("customDisplayTheme") : null;
    const customTheme = screenSetting("screenTheme", "")
      ? initialCustomTheme
      : (Object.prototype.hasOwnProperty.call(settings, "custom_theme") ? settings.custom_theme : initialCustomTheme);

    const previewLock = (document.body && document.body.dataset && document.body.dataset.previewLock === '1');

    const sig = name + "||" + logo + "||" + theme + "||" + schoolType + "||" + accent + "||" + JSON.stringify(customTheme);
    if (sig === last.brandSig) return;
    const previousThemeSig = lastAppliedThemeSig;
    last.brandSig = sig;

    if (!previewLock) {
      if (theme) applyTheme(theme);
      if (window.SchoolDisplayThemes) window.SchoolDisplayThemes.apply(document.body, customTheme);
      if (!customTheme) applyAccentColor(accent);
      const nextThemeSig = theme + "||" + accent + "||" + JSON.stringify(customTheme);
      if (nextThemeSig !== previousThemeSig) {
        lastAppliedThemeSig = nextThemeSig;
        forceThemeRepaint();
      }
    }

    if (name) {
      document.title = name + " — لوحة العرض الذكية";
      setTextIfChanged(dom.schoolName, name);
    }

    if (dom.schoolLogo) {
      const fallback =
        safeText(dom.schoolLogo.getAttribute("data-fallback-src")) ||
        safeText(dom.schoolLogo.getAttribute("data-fallback")) ||
        "";

      const nextSrc = logo || fallback || dom.schoolLogo.src;
      if (nextSrc && dom.schoolLogo.src !== nextSrc) dom.schoolLogo.src = nextSrc;
      toggleHidden(dom.schoolLogo, false);
      if (dom.schoolLogoFallback) toggleHidden(dom.schoolLogoFallback, true);
    }

    if (schoolType) cfg.SCHOOL_TYPE = schoolType;
  }

  // ===== Clock / Date =====
  let cachedDateInfo = null;
  // The wall Date carries the school's local time in its UTC fields, so every
  // formatter below reads UTC.
  function formatGregorianDate(wall, info) {
    const g = (info && info.gregorian) || {};
    const month = g.month_name || AR_GREGORIAN_MONTHS[wall.getUTCMonth()];
    return AR_WEEKDAYS[wall.getUTCDay()] + "، " + (g.day || wall.getUTCDate()) + " " +
      month + " " + (g.year || wall.getUTCFullYear()) + "م";
  }

  // Umm al-Qura is the Saudi civil calendar. An engine that cannot resolve it
  // (old Tizen/webOS ICU) would silently fall back to Gregorian or to the
  // tabular "islamic" calendar, so anything else leaves the Hijri date empty
  // and the header shows the Gregorian date alone.
  let hijriFormatter;
  function getHijriFormatter() {
    if (hijriFormatter !== undefined) return hijriFormatter;
    hijriFormatter = null;
    try {
      const formatter = new Intl.DateTimeFormat("ar-SA-u-ca-islamic-umalqura-nu-latn", {
        day: "numeric",
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      });
      if (formatter.resolvedOptions().calendar === "islamic-umalqura" &&
          typeof formatter.formatToParts === "function") {
        hijriFormatter = formatter;
      }
    } catch (e) {}
    return hijriFormatter;
  }
  let hijriDayKey = "";
  let hijriDayText = "";
  function formatHijriDate(wall, info) {
    const h = (info && info.hijri) || {};
    if (h.day && (h.month_name || h.month) && h.year) {
      return h.day + " " + (h.month_name || h.month) + " " + h.year + "هـ";
    }
    const key = wall.getUTCFullYear() + "-" + wall.getUTCMonth() + "-" + wall.getUTCDate();
    if (key === hijriDayKey) return hijriDayText;
    let text = "";
    const formatter = getHijriFormatter();
    if (formatter) {
      try {
        let day = "";
        let month = "";
        let year = "";
        formatter.formatToParts(wall).forEach(function (part) {
          if (part.type === "day") day = part.value;
          else if (part.type === "month") month = part.value;
          else if (part.type === "year") year = part.value;
        });
        if (day && month && year) text = day + " " + month + " " + year + "هـ";
      } catch (e) {}
    }
    hijriDayKey = key;
    hijriDayText = text;
    return text;
  }

  function tickClock(dateInfo) {
    const wall = serverWallNowDate();
    if (dom.clock) {
      setTextIfChanged(dom.clock, fmtLocal12HM(wall));
    }
    if (dateInfo) cachedDateInfo = dateInfo;
    if (dom.dateG) setTextIfChanged(dom.dateG, formatGregorianDate(wall, cachedDateInfo));
    if (dom.dateH) setTextIfChanged(dom.dateH, formatHijriDate(wall, cachedDateInfo));
  }

  // ===== Progress ring / bar =====
  const CIRC_TOTAL = 339.292;
  let countdownSeconds = null;
  let progressRange = { start: null, end: null };
  let hasActiveCountdown = false;
  let lastStateCoreSig = "";

  let lastZeroHandledCoreSig = "";

  let lastCountdownZeroAt = 0;

  // ===== Bell Sound (MP3) =====
  let bellAudio = null;
  let bellUnlocked = false;
  let bellUnlockAttempt = null;
  let lastBellPlayedAt = 0;
  let lastBellStateKey = "";
  let lastBoundaryBellStateKey = "";
  let lastBoundaryBellAt = 0;
  let lastBellBoundaryCheckMs = 0;
  let lastBellBoundaryDaySig = "";
  const bellBoundarySeen = Object.create(null);

  function ensureBellAudio() {
    if (bellAudio) return bellAudio;
    try {
      var url = cfg.BELL_SOUND_URL || "/static/sounds/bell.mp3";
      bellAudio = new Audio(url);
      bellAudio.preload = "auto";
      bellAudio.volume = 0.7;
    } catch (e) {}
    return bellAudio;
  }

  function setBellEnableButtonState(state) {
    try {
      var btn = document.getElementById("bellEnableBtn");
      if (!btn) return;
      var nextState = state || "ready";
      // Older builds hid this control with inline styles. Always restore the
      // persistent control before applying the current state.
      btn.style.display = "flex";
      btn.style.opacity = "";
      btn.style.transition = "";
      btn.style.animation = "";
      btn.style.background = "";
      btn.style.color = "";
      btn.classList.remove("is-sound-enabled", "is-sound-blocked", "is-sound-testing");
      if (nextState === "enabled") btn.classList.add("is-sound-enabled");
      if (nextState === "blocked") btn.classList.add("is-sound-blocked");
      if (nextState === "testing") btn.classList.add("is-sound-testing");
      btn.setAttribute("data-sound-state", nextState);
      btn.setAttribute("aria-pressed", nextState === "enabled" ? "true" : "false");

      var title = "تفعيل صوت الجرس";
      var statusText = "الصوت بانتظار التفعيل. اضغط الأيقونة لاختباره.";
      if (nextState === "enabled") {
        title = "صوت الجرس مفعّل — اضغط لاختباره";
        statusText = "تم تفعيل صوت الجرس. يمكنك الضغط على الأيقونة لاختباره مرة أخرى.";
      } else if (nextState === "blocked") {
        title = "تعذّر تشغيل الصوت — اضغط للمحاولة مرة أخرى";
        statusText = "لم يسمح الجهاز بتشغيل الصوت. اضغط الأيقونة للمحاولة مرة أخرى.";
      } else if (nextState === "testing") {
        title = "جارٍ اختبار صوت الجرس";
        statusText = "جارٍ اختبار صوت الجرس.";
      }
      btn.title = title;
      btn.setAttribute("aria-label", title);

      var status = document.getElementById("bellEnableStatus");
      if (status) status.textContent = statusText;
      var muteX1 = document.getElementById("bellMuteX1");
      var muteX2 = document.getElementById("bellMuteX2");
      var wave1 = document.getElementById("bellWave1");
      var wave2 = document.getElementById("bellWave2");
      var showBlocked = nextState === "blocked";
      if (muteX1) muteX1.style.display = showBlocked ? "" : "none";
      if (muteX2) muteX2.style.display = showBlocked ? "" : "none";
      if (wave1) wave1.style.display = showBlocked ? "none" : "";
      if (wave2) wave2.style.display = showBlocked ? "none" : "";
    } catch (e) {}
  }

  function markBellAudioUnlocked(source) {
    bellUnlocked = true;
    setBellEnableButtonState("enabled");
    _log("bell_audio_unlocked", { source: safeText(source || "interaction") });
  }

  function markBellAudioBlocked(error, source) {
    bellUnlocked = false;
    setBellEnableButtonState("blocked");
    _log("bell_audio_blocked", {
      source: safeText(source || "playback"),
      error: safeText(error && error.message ? error.message : error),
    });
  }

  function setBellSoundUrl(url) {
    var nextUrl = safeText(url).trim();
    if (!nextUrl || nextUrl === cfg.BELL_SOUND_URL) return;
    cfg.BELL_SOUND_URL = nextUrl;
    try {
      if (bellAudio) {
        bellAudio.pause();
        bellAudio.currentTime = 0;
      }
    } catch (e) {}
    bellAudio = null;
    bellUnlocked = false;
    bellUnlockAttempt = null;
    setBellEnableButtonState("ready");
    try {
      var audio = ensureBellAudio();
      if (audio && typeof audio.load === "function") audio.load();
    } catch (e) {}
  }

  // Unlock audio on first user interaction (browser autoplay policy)
  function unlockBellAudio(options) {
    var opts = options || {};
    var preview = opts.preview === true;
    var source = safeText(opts.source || (preview ? "sound_button" : "interaction"));
    if (bellUnlockAttempt) return bellUnlockAttempt;
    if (bellUnlocked && !preview) return true;
    var audio = ensureBellAudio();
    if (!audio) {
      markBellAudioBlocked("audio_unavailable", source);
      return false;
    }
    if (preview) setBellEnableButtonState("testing");
    // A button preview must remain audible. Other interactions play and pause
    // only after playback has genuinely started, which unlocks later bells.
    try {
      if (preview) {
        audio.pause();
        audio.currentTime = 0;
      }
      var playResult = audio.play();
      if (playResult && playResult.then) {
        bellUnlockAttempt = playResult.then(function () {
          if (!preview) {
            audio.pause();
            audio.currentTime = 0;
          }
          bellUnlockAttempt = null;
          markBellAudioUnlocked(source);
          return true;
        }, function (error) {
          bellUnlockAttempt = null;
          markBellAudioBlocked(error, source);
          return false;
        });
        return bellUnlockAttempt;
      }
      if (!preview) {
        audio.pause();
        audio.currentTime = 0;
      }
      markBellAudioUnlocked(source);
      return true;
    } catch (error) {
      bellUnlockAttempt = null;
      markBellAudioBlocked(error, source);
      return false;
    }
  }

  // Expose for the HTML onclick handler
  window._unlockBellFromBtn = function () {
    return unlockBellAudio({ preview: true, source: "sound_button" });
  };

  ["click", "touchstart", "keydown"].forEach(function (evt) {
    document.addEventListener(evt, unlockBellAudio, listenerOpts({ once: true, passive: true }));
  });

  // Also unlock when entering/exiting fullscreen (common first action on TVs)
  ["fullscreenchange", "webkitfullscreenchange"].forEach(function (evt) {
    document.addEventListener(evt, unlockBellAudio, listenerOpts({ once: true }));
  });

  /**
   * Play the school bell MP3 sound.
   * Debounced: won't play more than once every 3 seconds.
   */
  function playBellSound() {
    var now = Date.now();
    if (now - lastBellPlayedAt < 3000) return;
    lastBellPlayedAt = now;
    var audio = ensureBellAudio();
    if (!audio) return;
    _log("bell_play_attempt", {
      unlocked: !!bellUnlocked,
      readyState: Number(audio.readyState || 0),
    });
    try {
      audio.pause();
      audio.currentTime = 0;
      // Keep the preloaded buffer. Calling load() here discards it and makes the
      // bell wait for another network read exactly when the boundary is reached.
      var playResult = audio.play();
      if (playResult && playResult.then) {
        playResult.then(function () {
          markBellAudioUnlocked("scheduled_bell");
        }, function (firstError) {
          // Retry with a fresh element only when the buffered element genuinely fails.
          try {
            bellAudio = null;
            var fresh = ensureBellAudio();
            if (!fresh) {
              markBellAudioBlocked(firstError, "scheduled_bell");
              return;
            }
            var retryResult = fresh.play();
            if (retryResult && retryResult.then) {
              retryResult.then(function () {
                markBellAudioUnlocked("scheduled_bell_retry");
              }, function (retryError) {
                markBellAudioBlocked(retryError, "scheduled_bell_retry");
              });
            } else {
              markBellAudioUnlocked("scheduled_bell_retry");
            }
          } catch (e2) {
            markBellAudioBlocked(e2, "scheduled_bell_retry");
          }
        });
      } else {
        markBellAudioUnlocked("scheduled_bell");
      }
    } catch (e) {
      // Last resort: recreate and try once more
      try {
        bellAudio = null;
        var fresh2 = ensureBellAudio();
        if (!fresh2) {
          markBellAudioBlocked(e, "scheduled_bell_exception");
          return;
        }
        var fallbackResult = fresh2.play();
        if (fallbackResult && fallbackResult.then) {
          fallbackResult.then(function () {
            markBellAudioUnlocked("scheduled_bell_exception_retry");
          }, function (fallbackError) {
            markBellAudioBlocked(fallbackError, "scheduled_bell_exception_retry");
          });
        } else {
          markBellAudioUnlocked("scheduled_bell_exception_retry");
        }
      } catch (e2) {
        markBellAudioBlocked(e2, "scheduled_bell_exception_retry");
      }
    }
  }

  /**
   * Check if the state type changed and play bell.
   * يشتغل الجرس عند:
   *  - بداية الدوام (before -> period)
   *  - بداية حصة بعد استراحة (break -> period)
   *  - بداية استراحة بعد حصة (period -> break)
   */
  function checkStateTransitionBell(newStateType) {
    var key = safeText(newStateType);
    if (!key || !lastBellStateKey) {
      lastBellStateKey = key;
      return;
    }
    if (key === lastBellStateKey) return;
    var prev = lastBellStateKey;
    lastBellStateKey = key;

    // With day_path loaded, bell timing is governed by boundary timestamps.
    if (_dayEngine && Array.isArray(_dayEngine.blocks) && _dayEngine.blocks.length) return;

    const boundaryBellJustPlayed =
      prev &&
      prev === lastBoundaryBellStateKey &&
      Date.now() - lastBoundaryBellAt < 10000 &&
      ((prev === "period" && key === "break") || (prev === "break" && key === "period"));
    if (boundaryBellJustPlayed) return;

    // بداية الدوام
    if (prev === "before" && key === "period") {
      try { playBellSound(); } catch (e) {}
    }
    // بداية حصة بعد استراحة
    else if (prev === "break" && key === "period") {
      try { playBellSound(); } catch (e) {}
    }
    // بداية استراحة بعد حصة
    else if (prev === "period" && key === "break") {
      try { playBellSound(); } catch (e) {}
    }
  }

  function optimisticAdvanceToNextBlock() {
    try {
      if (!lastPayloadForFiltering) return false;
      const snap = lastPayloadForFiltering;
      const prevActiveIdx = rt && rt.activePeriodIndex ? Number(rt.activePeriodIndex) : null;
      const nextP = snap.next_period || null;
      if (!nextP || typeof nextP !== "object") return false;

      const kind = safeText(nextP.kind || nextP.type || "").trim().toLowerCase();
      const fromHM = safeText(nextP.from || "");
      const toHM = safeText(nextP.to || "");
      if (!fromHM || !toHM) return false;

      const baseMs = nowMs();
      const startMs = hmToMs(fromHM, baseMs);
      const endMs = hmToMs(toHM, baseMs);
      if (!startMs || !endMs || endMs <= startMs) return false;

      const n = baseMs;
      const isBefore = n < startMs;
      const isActive = n >= startMs && n < endMs;

      // إذا السيرفر يقول الحالة "before" (انتظار) والوقت المحلي يقول إن الحصة لم تبدأ (isBefore)، لا تقفز للحصة
      // السيرفر هو مصدر الحقيقة — انتظر السنابشوت التالي
      if (isBefore && rt.activeStateType === "before") return false;

      let stType = kind || "period";
      if (isBefore) stType = "before";

      let badge = "حالة اليوم";
      let title = "";

      // Always prefer showing what's next (reduces the feeling of being "stuck" on transitions).
      let nextTitle = "";
      try {
        if ((kind || "").toLowerCase() === "period") nextTitle = formatPeriodTitle(nextP);
        else if ((kind || "").toLowerCase() === "break") nextTitle = safeText(nextP.label || "استراحة");
        else nextTitle = safeText(nextP.label || "");
      } catch (e) {
        nextTitle = safeText(nextP.label || "");
      }

      if (stType === "period") {
        badge = nextP.exam ? "اختبار" : "درس";
        title = nextTitle || formatPeriodTitle(nextP);
      } else if (stType === "break") {
        badge = "استراحة";
        title = nextTitle || safeText(nextP.label || "استراحة");
      } else if (stType === "before") {
        badge = DISPLAY_COPY.beforeBadge;
        title = DISPLAY_COPY.beforeTitle;
      }

      const range = fmtTimeRange(fromHM, toHM);

      // Update headline immediately.
      setTextIfChanged(dom.heroTitle, title);
      setTextIfChanged(dom.heroRange, range);
      setTextIfChanged(dom.badgeKind, badge);

      // Update countdown/progress.
      let rem;
      // استخدام nowMs() للحصول على الوقت المتزامن مع السيرفر
      const nowMsValue = nowMs();
      if (isBefore) rem = Math.max(0, Math.floor((startMs - nowMsValue) / 1000));
      else rem = Math.max(0, Math.floor((endMs - nowMsValue) / 1000));

      countdownSeconds = rem;
      hasActiveCountdown = true;
      progressRange = { start: startMs, end: endMs };

      // Keep runtime in sync so list filtering doesn't lag.
      if (stType === "period") {
        rt.activePeriodIndex = getPeriodIndex(nextP) || rt.activePeriodIndex;
        rt.activeFromHM = fromHM;
      } else if (stType === "break") {
        // If we just finished a period and entered a break, standby for the finished period must disappear.
        // We don't always have the next period index during breaks, so we advance optimistically.
        if (prevActiveIdx && isFinite(prevActiveIdx) && prevActiveIdx > 0) {
          rt.activePeriodIndex = prevActiveIdx + 1;
        }
        rt.activeFromHM = fromHM;
      } else if (stType === "before") {
        // If we're waiting for a known next block, keep runtime aligned with its start.
        rt.activeFromHM = fromHM;
      }
      // تحديث بيانات الوقت المستهدف للعد التنازلي الدقيق
      rt.activeToHM = toHM;
      rt.activeStateType = stType;
      rt.activeTargetHM = (stType === "before" ? fromHM : toHM) || null;
      rt.activeTargetMs = isBefore ? startMs : endMs;
      rt.dayOver = false;
      var localPeriodDayWindow = dayEngineIsWithinPeriodDay(nowMsValue);
      rt.isPeriodDayWindow = localPeriodDayWindow === null
        ? (stType === "period" || stType === "break" || !!rt.isPeriodDayWindow)
        : localPeriodDayWindow;
      applyBoardStatePresentation(stType, rem > 0, stType === "period" && nextP.exam ? "exam" : "");

      // Move current standby assignments into their lessons at the local boundary.
      try {
        renderPeriodLists(snap);
      } catch (e) {}

      try {
        renderFeaturedPanel(snap);
      } catch (e) {}

      try {
        renderCurrentChips(
          stType,
          { label: stType === "before" ? title : safeText(nextP.label || title), from: fromHM, to: toHM },
          stType === "before" ? null : nextP
        );
      } catch (e) {}

      // Keep the rendered core signature in sync, but do not pre-consume the
      // zero-boundary for the newly applied state.
      lastStateCoreSig = stType + "||" + safeText(title || "") + "||" + safeText(fromHM || "") + "||" + safeText(toHM || "");

      return true;
    } catch (e) {
      return false;
    }
  }

  function onCountdownZero() {
    if (isBlocked && !isTerminalBlockedMode()) return;
    if (isTerminalBlockedMode()) {
      _log("snapshot_blocked_due_to_binding_loss", _logContext({
        sourcePath: "onCountdownZero",
      }));
      return;
    }
    const now = nowMs();
    if (now - lastCountdownZeroAt < 2000) return;
    lastCountdownZeroAt = now;

    // Bell is intentionally not triggered here. Ringing is driven by local-time
    // boundary transitions (dayEngineSyncToLocalNow / checkStateTransitionBell),
    // not by the visual countdown reaching 00:00.

    // ── Push-only architecture: use dayEngine for ALL time-based transitions ──
    // dayEngineOnZero() uses the cached day_path to figure out what block
    // we are in now and advance the UI entirely client-side.
    // Only if it can't handle it do we fall back to server fetch.
    try {
      if (dayEngineOnZero()) {
        // Day engine handled the transition locally — no server call needed.
        // Schedule a lightweight refresh after the block duration to catch
        // the next boundary, and keep the normal loop running slowly.
        if (isDebug()) console.log("[dayEngine] handled countdown zero locally");
        return;
      }
    } catch (e) {
      if (isDebug()) console.warn("[dayEngine] onZero error:", e);
    }

    // ── Fallback: dayEngine couldn't handle it (no data / edge case) ──
    // UX guarantee: if we already know what's next (next_period), show it immediately.
    try {
      optimisticAdvanceToNextBlock();
    } catch (e) {}

    // Time-based transitions (period/break) don't bump schedule_revision, so /status may stay 304.
    // Enter a short window where we fetch snapshots directly until the UI advances.
    try {
      rt.transitionUntilTs = nowMs() + 20000; // 20s window for transition
      rt.transitionBackoffSec = 2.0;
    } catch (e) {}

    // Optional (heavier) behavior: full page reload if explicitly requested.
    try {
      const qs = new URLSearchParams(window.location.search);
      if ((qs.get("reload_on_zero") || "").trim() === "1") {
        try {
          const k = "display_reload_on_zero_ts";
          const prev = Number(sessionStorage.getItem(k) || 0);
          if (prev && now - prev < 60000) return;
          sessionStorage.setItem(k, String(now));
        } catch (e) {}
        try {
          window.location.reload();
        } catch (e) {}
        return;
      }
    } catch (e) {}

    // Default fallback: force-refresh data ASAP.
    try {
      const baseJitter = 200 + Math.floor(Math.random() * 1800);
      setTimeout(() => {
        if (isTerminalBlockedMode()) {
          _log("snapshot_blocked_due_to_binding_loss", _logContext({
            sourcePath: "countdown_zero_delayed_force_refresh",
          }));
          return;
        }
        try {
          forceRefreshNow("countdown_zero");
        } catch (e) {
          try { scheduleNext(0.2); } catch (e2) {}
        }
      }, baseJitter);
    } catch (e) {
      try { scheduleNext(0.2); } catch (e2) {}
    }
  }

  let forceRefreshInProgress = false;
  let reloadFallbackTs = 0;
  async function forceRefreshNow(reason) {
    if (isBlocked && !isTerminalBlockedMode()) return;
    if (isTerminalBlockedMode()) {
      _log("snapshot_blocked_due_to_binding_loss", _logContext({
        sourcePath: "forceRefreshNow",
        forceReason: reason || "",
      }));
      return;
    }
    if (forceRefreshInProgress) return;
    forceRefreshInProgress = true;

    try {
      // Force a fresh snapshot build on the server to avoid waiting for the server cache TTL.
      const snap = await safeFetchSnapshot({
        force: true,
        bypassEtag: true,
        bypassServerCache: true,
        transition: true,
        reason: reason || "manual",
      });

      if (!snap || (snap && snap._notModified)) {
        return;
      }

      // If we got rate-limited exactly at the boundary, retry via the normal loop with backoff.
      if (snap && snap._rateLimited) {
        try {
          const base = Number(rt.transitionBackoffSec) || 2.0;
          rt.transitionBackoffSec = Math.min(10, Math.max(2.0, base * 1.7));
        } catch (e) {}
        return;
      }

      try {
        // Same render path as refreshLoop
        failStreak = 0;
        renderState(snap);
        renderAnnouncements(snap.announcements || []);
        renderFeaturedPanel(snap);
        renderPeriodLists(snap);
      } catch (e) {
        renderAlert("حدث خطأ أثناء العرض", "افتح ?debug=1 لمزيد من التفاصيل.");
        ensureDebugOverlay();
        if (isDebug()) setDebugText("force render error: " + (e && e.message ? e.message : String(e)));
      }

      // If we successfully crossed into a new block with a fresh countdown, exit transition window.
      try {
        const sOk = (snap && snap.state) || {};
        const remOk = typeof sOk.remaining_seconds === "number" ? Math.max(0, Math.floor(sOk.remaining_seconds)) : null;
        if (remOk !== null && remOk > 0) {
          rt.transitionUntilTs = 0;
          rt.transitionBackoffSec = 2.0;
        }
      } catch (e) {}

      // If we forced a refresh at countdown==0 but the state still didn't advance,
      // do one bounded retry, then a bounded hard reload as a last resort.
      try {
        const s = (snap && snap.state) || {};
        const stType = safeText(s.type || "");
        const coreSig =
          stType + "||" + safeText(s.label || "") + "||" + safeText(s.from || "") + "||" + safeText(s.to || "");
        const rem = typeof s.remaining_seconds === "number" ? Math.max(0, Math.floor(s.remaining_seconds)) : null;

        if ((stType === "period" || stType === "break" || stType === "before") && rem === 0) {
          // One quick retry (server might still be computing the transition)
          setTimeout(() => {
            if (isTerminalBlockedMode()) {
              _log("snapshot_blocked_due_to_binding_loss", _logContext({
                sourcePath: "countdown_zero_retry_timer",
              }));
              return;
            }
            try {
              safeFetchSnapshot({ force: true, bypassEtag: true, bypassServerCache: true, transition: true, reason: "countdown_zero_retry" })
                .then((snap2) => {
                  if (!snap2 || (snap2 && snap2._notModified)) return;
                  try {
                    renderState(snap2);
                    renderAnnouncements(snap2.announcements || []);
                    renderFeaturedPanel(snap2);
                    renderPeriodLists(snap2);
                  } catch (e) {}

                  try {
                    const s2 = (snap2 && snap2.state) || {};
                    const st2 = safeText(s2.type || "");
                    const core2 =
                      st2 + "||" + safeText(s2.label || "") + "||" + safeText(s2.from || "") + "||" + safeText(s2.to || "");
                    const rem2 = typeof s2.remaining_seconds === "number" ? Math.max(0, Math.floor(s2.remaining_seconds)) : null;
                    if ((st2 === "period" || st2 === "break" || st2 === "before") && rem2 === 0 && core2 === coreSig) {
                      const now2 = nowMs();
                      // Use sessionStorage to prevent reload loops across page reloads.
                      // Without this, each reload resets the in-memory cooldown, creating an
                      // infinite reload cycle that triggers the server anti-loop guard.
                      var reloadCooldownKey = "display_reload_cooldown_ts";
                      var lastReloadTs = 0;
                      try { lastReloadTs = Number(sessionStorage.getItem(reloadCooldownKey) || 0); } catch (e) {}
                      if (now2 - lastReloadTs > 60000) {
                        try { sessionStorage.setItem(reloadCooldownKey, String(now2)); } catch (e) {}
                        try {
                          window.location.reload();
                        } catch (e) {}
                      }
                    }
                  } catch (e) {}
                })
                .catch(() => {});
            } catch (e) {}
          }, 800);
        }
      } catch (e) {}
    } catch (e) {
      // Fallback to normal loop on unexpected errors.
      try {
        scheduleNext(0.2);
      } catch (e2) {}
    } finally {
      forceRefreshInProgress = false;
      try {
        const inTrans = nowMs() < (Number(rt.transitionUntilTs) || 0);
        if (inTrans) {
          scheduleNext(Number(rt.transitionBackoffSec) || 2.0);
        } else {
          scheduleNext(basePollEverySec());
        }
      } catch (e) {}
    }
  }

  function setRing(pct) {
    if (!dom.circleProgress) return;
    const clamped = clamp(pct, 0, 100);
    const off = CIRC_TOTAL * (1 - clamped / 100);
    dom.circleProgress.style.strokeDashoffset = String(off);
  }

  // ===== Current chips =====
  function clearNode(el) {
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function makeChip(text, extraClass) {
    const s = document.createElement("span");
    s.className = "chip" + (extraClass ? " " + extraClass : "");
    s.textContent = safeText(text || "—");
    s.setAttribute("role", "listitem");
    return s;
  }

  function renderCurrentChips(stType, stateObj, currentObj) {
    if (!dom.currentScheduleList) return;

    const st = stateObj || {};
    const cur = currentObj || {};
    const cls = safeText(cur["class"] || cur.class_name || cur.classroom || "");
    const periodTitle = stType === "period" ? formatPeriodTitle(cur) : "";
    const activity =
      stType === "after" || stType === "off" || stType === "holiday" || stType === "day"
        ? ""
        : getCurrentActivityLabel(stType, cur, st);
    const range =
      stType === "after" || stType === "off" || stType === "holiday" || stType === "day"
        ? "--:--"
        : fmtTimeRange(cur.from || st.from, cur.to || st.to);

    const stateReason = getStateReason(st);
    const nextSchoolDayMessage = stType === "after" || stType === "holiday" || stateReason === "after_hours" || stateReason === "holiday"
      ? getNextSchoolDayMessage(lastPayloadForFiltering)
      : "";
    const sig = cls + "||" + periodTitle + "||" + activity + "||" + range + "||" + stType + "||" + stateReason + "||" + nextSchoolDayMessage;
    if (sig === last.currentSig) return;
    last.currentSig = sig;

    clearNode(dom.currentScheduleList);
    const summary = $("heroSummary");
    toggleHidden(summary, false);

    if (!cls && !periodTitle && !activity && range.indexOf("--:--") >= 0) {
      const msg = document.createElement("div");
      const emptyMessages = {
        before: "نستعد الآن لانطلاق أولى فعاليات اليوم الدراسي",
        after: "شكرًا لكل من أسهم في نجاح هذا اليوم",
        holiday: "نتمنى لكم إجازة هادئة وسعيدة",
        off: "سنعود تلقائيًا مع بداية الدوام القادم",
        day: "تظهر تفاصيل النشاط هنا عند بدء الجدول",
      };
      msg.className = "hero-empty-message";
      msg.textContent = stateReason === "offline_unknown_day"
        ? "سيُحدَّث جدول اليوم تلقائيًا عند عودة الاتصال"
        : (nextSchoolDayMessage || emptyMessages[stType] || "لا توجد حصة جارية الآن");
      msg.setAttribute("role", "status");
      dom.currentScheduleList.appendChild(msg);
      return;
    }

    // The title and time range are already printed above the dial. Only
    // show extra information here when the school supplied an activity/class.
    const detail = activity && activity !== periodTitle && activity !== "حصة" && activity !== safeText(dom.heroTitle && dom.heroTitle.textContent);
    if (detail) dom.currentScheduleList.appendChild(makeChip(activity));
    if (cls) dom.currentScheduleList.appendChild(makeChip(cls));
    toggleHidden(summary, !detail && !cls);
  }

  // A wall display has no visitor controls; rotate complete groups of stops
  // in reading order if the remaining day cannot fit on a single line.
  let miniItems = [];
  let timelinePageCount = 0;
  let timelinePage = 0;
  let timelineWidth = 0;
  let timelineTimer = null;

  function showTimelinePage(index) {
    timelinePage = index;
    miniItems.forEach((item) => toggleHidden(item.el, item.page !== index));
    const counter = $("timelinePages");
    if (counter) {
      toggleHidden(counter, timelinePageCount < 2);
      setTextIfChanged(counter, (index + 1) + " / " + timelinePageCount);
    }
  }

  function layoutTimelinePages() {
    if (!dom.miniSchedule) return;
    const width = dom.miniSchedule.clientWidth;
    if (width === timelineWidth && (width || !timelineTimer)) return;
    timelineWidth = width;
    if (timelineTimer) clearInterval(timelineTimer);
    timelineTimer = null;
    timelinePageCount = 0;
    if (!width || !miniItems.length) return;
    miniItems.forEach((item) => toggleHidden(item.el, false));
    let used = 0;
    miniItems.forEach((item) => {
      const size = item.el.offsetWidth;
      if (!timelinePageCount || used + size > width + 1) {
        timelinePageCount++;
        used = 0;
      }
      item.page = timelinePageCount - 1;
      used += size;
    });
    showTimelinePage(0);
    if (timelinePageCount > 1) {
      timelineTimer = setInterval(() => showTimelinePage((timelinePage + 1) % timelinePageCount), 8000);
    }
  }

  function renderMiniSchedule(payload, baseMs) {
    if (!dom.miniSchedule) return;

    const timeline = [];
    if (Array.isArray(payload.day_path)) {
      payload.day_path.forEach((x) => {
        if (!x) return;
        const label = x.kind === "period" && (!x.label || x.label === "حصة") ? formatPeriodTitle(x) : x.label;
        timeline.push({ start: x.from, end: x.to, label: label || "" });
      });
    }

    timeline.sort((a, b) => (hmToMs(a.start, baseMs) || 0) - (hmToMs(b.start, baseMs) || 0));
    const shown = timeline.filter((x) => !isEnded(x.end, baseMs));
    setBoardData("timelineEmpty", shown.length ? "0" : "1");

    const sig = JSON.stringify(shown.map((x) => [x.start, x.end, x.label]));
    if (sig !== last.miniSig) {
      last.miniSig = sig;
      miniItems = [];
      clearNode(dom.miniSchedule);

      if (!shown.length) {
        const msg = document.createElement("div");
        msg.style.opacity = "0.75";
        msg.textContent = "لا يوجد جدول اليوم";
        msg.setAttribute("role", "status");
        dom.miniSchedule.appendChild(msg);
      } else {
        shown.forEach((x) => {
          const box = document.createElement("div");
          box.setAttribute("role", "listitem");
          box.className = "mini-schedule-item";
          const t = document.createElement("span");
          t.className = "num-font mini-schedule-item__time";
          t.textContent = toTimeStr(x.start);

          const l = document.createElement("span");
          l.className = "mini-schedule-item__label";
          l.textContent = safeText(x.label || "—");

          box.setAttribute("aria-label", "من " + safeText(toTimeStr(x.start)) + " إلى " + safeText(toTimeStr(x.end)) + "، " + safeText(x.label || "—"));

          box.appendChild(t);
          box.appendChild(l);
          dom.miniSchedule.appendChild(box);
          miniItems.push({ start: x.start, end: x.end, label: x.label, el: box });
        });
      }
      timelineWidth = 0;
    }
    layoutTimelinePages();

    miniItems.forEach((it) => {
      if (!it.el) return;
      const active = isNowBetween(it.start, it.end, baseMs);
      if (active) it.el.setAttribute("aria-current", "time");
      else it.el.removeAttribute("aria-current");
      try { it.el.classList.toggle("is-active", active); } catch (e) {}
    });
  }

  // ===== Announcements =====
  let annPtr = 0;
  let annList = [];
  let annSource = [];
  let annPages = [];
  let annPagePtr = 0;
  let annLayoutKey = "";
  const ANN_INT = 6500;
  // بيانات المناسبات تأتي من سجل واحد في الخادم (core/occasions.py) تُحقنه
  // الصفحة في كتلة JSON. لا تُعرَّف هنا: أي تكرار سينحرف عن ألوان CSS وعن
  // معاينة لوحة المدير عند أول تعديل.
  const OCCASION_THEME_META = (function readOccasionThemeMeta() {
    try {
      const node = document.getElementById("occasionThemeMeta");
      if (!node) return {};
      const parsed = JSON.parse(node.textContent || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (e) {
      // صفحة قديمة مخزَّنة في Service Worker بلا الكتلة: تعمل الشاشة بلا
      // مناسبات بدل أن تتوقف.
      return {};
    }
  })();
  let occasionThemeSignature = "";
  let activeOccasionAnnouncement = null;
  let occasionCustomizations = window.SchoolOccasionThemes ? window.SchoolOccasionThemes.read("schoolOccasionThemes") : {};

  function occasionMeta(key) {
    const original = Object.prototype.hasOwnProperty.call(OCCASION_THEME_META, key) ? OCCASION_THEME_META[key] : null;
    return window.SchoolOccasionThemes ? window.SchoolOccasionThemes.meta(key, occasionCustomizations, original) : original;
  }

  function occasionLabel(selected, meta) {
    const custom = window.SchoolOccasionThemes && window.SchoolOccasionThemes.selected(selected.occasion_theme, occasionCustomizations);
    return safeText(custom ? custom.name : (selected.occasion_theme_label || meta.label));
  }

  function refreshOccasionPresentation() {
    const selected = activeOccasionAnnouncement;
    const key = safeText(selected && selected.occasion_theme);
    const meta = occasionMeta(key);
    const stateType = safeText(document.body && document.body.dataset.displayState).toLowerCase();
    const ambientState =
      stateType === "before" ||
      stateType === "after" ||
      stateType === "holiday" ||
      stateType === "off";
    const showHero = !!(selected && meta && ambientState);

    if (!showHero) {
      if (document.body) document.body.removeAttribute("data-occasion-ambient");
      toggleHidden(dom.occasionHero, true);
      return;
    }

    if (document.body) document.body.setAttribute("data-occasion-ambient", "1");
    if (dom.occasionHero) {
      dom.occasionHero.setAttribute("data-mark-text", meta.markIsText ? "1" : "0");
    }
    setTextIfChanged(dom.occasionHeroIcon, meta.mark || meta.badgeIcon);
    setTextIfChanged(
      dom.occasionHeroLabel,
      selected.id === "screen-fixed-occasion" && key.indexOf("event_") === 0 ? "مناسبة مدرسية" : occasionLabel(selected, meta)
    );
    setTextIfChanged(dom.occasionHeroTitle, safeText(selected.title || meta.label));
    setTextIfChanged(
      dom.occasionHeroBody,
      safeText(selected.body || selected.details || selected.text || "")
    );
    setTextIfChanged(dom.occasionHeroTagline, meta.tagline);
    toggleHidden(dom.occasionHero, false);
  }

  function annSignature(arr) {
    const a = Array.isArray(arr) ? arr : [];
    return JSON.stringify(
      a.map((x) => {
        x = x || {};
        const title = safeText(x.title || x.heading || "");
        const body = safeText(x.body || x.details || x.text || x.message || "");
        const id = safeText(x.id || x.pk || "");
        const occasionTheme = safeText(x.occasion_theme || "");
        return [id, title, body, occasionTheme, x.level || x.kind || x.type || "", x.starts_at || "", x.expires_at || "", x.screen_ids || [],
          x.image_url || "", x.link_url || "", x.link_label || ""];
      })
    );
  }

  function applyOccasionTheme(items) {
    const list = Array.isArray(items) ? items : [];
    let selected = null;
    const screenOccasion = screenSetting("screenOccasionTheme", "auto");
    if (screenOccasion !== "off") {
      for (let i = 0; i < list.length; i++) {
        const themeKey = safeText((list[i] || {}).occasion_theme || "");
        if (
          occasionMeta(themeKey) &&
          (screenOccasion === "auto" || themeKey === screenOccasion)
        ) {
          selected = list[i] || {};
          break;
        }
      }
      if (!selected && occasionMeta(screenOccasion)) {
        selected = {
          id: "screen-fixed-occasion",
          occasion_theme: screenOccasion,
          occasion_theme_label: occasionMeta(screenOccasion).label,
          title: occasionMeta(screenOccasion).label,
        };
      }
    }
    const key = selected ? safeText(selected.occasion_theme || "") : "";
    const signature = screenOccasion + "||" + key + "||" + safeText(selected && (selected.id || selected.pk || "")) + "||" + JSON.stringify(occasionCustomizations);
    activeOccasionAnnouncement = selected;
    if (signature === occasionThemeSignature) {
      refreshOccasionPresentation();
      return;
    }
    occasionThemeSignature = signature;
    if (window.SchoolOccasionThemes) window.SchoolOccasionThemes.apply(document.body, key, occasionCustomizations);

    if (!key || !occasionMeta(key)) {
      activeOccasionAnnouncement = null;
      document.body.removeAttribute("data-occasion-theme");
      document.body.removeAttribute("data-occasion-ambient");
      toggleHidden(dom.occasionThemeDecor, true);
      toggleHidden(dom.occasionThemeBadge, true);
      toggleHidden(dom.occasionHero, true);
      return;
    }

    const meta = occasionMeta(key);
    document.body.setAttribute("data-occasion-theme", key);
    setTextIfChanged(dom.occasionThemeBadgeIcon, meta.badgeIcon);
    setTextIfChanged(
      dom.occasionThemeBadgeLabel,
      occasionLabel(selected, meta)
    );
    setTextIfChanged(dom.occasionThemeSymbolOne, meta.symbols[0]);
    setTextIfChanged(dom.occasionThemeSymbolTwo, meta.symbols[1]);
    toggleHidden(dom.occasionThemeDecor, false);
    toggleHidden(dom.occasionThemeBadge, false);
    refreshOccasionPresentation();
    forceThemeRepaint();
  }

  // Measure text in the actual box: a kiosk has no hover/click to reveal an
  // ellipsis. Each part stays on screen long enough to read before advancing.
  // Splitting uses DOM text, never HTML, and also handles a single long word.
  function paginateAnnouncementText(el, text) {
    if (!el || !el.clientWidth || !el.clientHeight) return [text];
    const tokens = text.match(/\S+\s*/g) || [text];
    const pages = [];
    let start = 0;
    function fits(value) {
      el.textContent = value;
      return el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
    }
    while (start < tokens.length) {
      let lo = start + 1;
      let hi = tokens.length;
      let end = start;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (fits(tokens.slice(start, mid).join("").trim())) {
          end = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (end > start) {
        pages.push(tokens.slice(start, end).join("").trim());
        start = end;
      } else {
        const chars = Array.from(tokens[start]);
        lo = 1;
        hi = chars.length;
        let count = 1;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (fits(chars.slice(0, mid).join("").trim())) {
            count = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        pages.push(chars.slice(0, count).join("").trim());
        if (count < chars.length) tokens[start] = chars.slice(count).join("");
        else start += 1;
      }
    }
    return pages.length ? pages : [text];
  }

  function textBoxesLayoutKey(elements) {
    return elements.map(function (el) {
      if (!el) return "";
      const css = window.getComputedStyle(el);
      return [el.clientWidth, el.clientHeight, css.fontSize, css.fontFamily, css.lineHeight].join(":");
    }).join("|");
  }

  function announcementLayoutKey() {
    return textBoxesLayoutKey([dom.alertTitle, dom.alertDetails]);
  }

  // Media URLs come from our own snapshot: same-origin paths or the
  // protocol-relative media host. Anything else (javascript:, data:) is dropped.
  function safeMediaUrl(raw) {
    const url = safeText(raw || "").trim();
    if (!url) return "";
    if (/^(https?:)?\/\//i.test(url) || (url.charAt(0) === "/" && url.charAt(1) !== "/")) return url;
    return "";
  }

  function validQrRows(rows) {
    if (!Array.isArray(rows) || rows.length < 21 || rows.length > 177) return null;
    for (let i = 0; i < rows.length; i++) {
      if (typeof rows[i] !== "string" || rows[i].length !== rows.length || !/^[01]+$/.test(rows[i])) return null;
    }
    return rows;
  }

  // One SVG path, one unit per module, with a white quiet zone of two modules.
  function renderQrSvg(host, rows) {
    const key = rows.join("");
    if (host.dataset.key === key) return;
    const ns = "http://www.w3.org/2000/svg";
    const size = rows.length;
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "-2 -2 " + (size + 4) + " " + (size + 4));
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("aria-hidden", "true");
    const bg = document.createElementNS(ns, "rect");
    bg.setAttribute("x", "-2");
    bg.setAttribute("y", "-2");
    bg.setAttribute("width", String(size + 4));
    bg.setAttribute("height", String(size + 4));
    bg.setAttribute("fill", "#ffffff");
    svg.appendChild(bg);
    let d = "";
    for (let y = 0; y < size; y++) {
      const row = rows[y];
      for (let x = 0; x < size; x++) {
        if (row.charAt(x) === "1") d += "M" + x + " " + y + "h1v1h-1z";
      }
    }
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "#0f172a");
    svg.appendChild(path);
    while (host.firstChild) host.removeChild(host.firstChild);
    host.appendChild(svg);
    host.dataset.key = key;
  }

  function renderAlertMedia(a) {
    const image = safeMediaUrl(a && a.image_url);
    const rows = validQrRows(a && a.qr_rows);
    const hasMedia = !!(image || rows);
    if (dom.alertContainer) dom.alertContainer.dataset.media = hasMedia ? "1" : "0";
    if (!dom.alertMedia) return;
    toggleHidden(dom.alertMedia, !hasMedia);
    if (dom.alertImage) {
      if (image) {
        if (dom.alertImage.getAttribute("src") !== image) dom.alertImage.setAttribute("src", image);
      } else {
        dom.alertImage.removeAttribute("src");
      }
      toggleHidden(dom.alertImage, !image);
    }
    if (dom.alertQr) {
      toggleHidden(dom.alertQr, !rows);
      if (rows && dom.alertQrCode) renderQrSvg(dom.alertQrCode, rows);
      if (dom.alertQrLabel) setTextIfChanged(dom.alertQrLabel, safeText((a && a.link_label) || "") || "امسح الرمز");
    }
  }

  function showAnnouncement(i, pageIndex) {
    clearNamedTimer("announcement_rotate");
    if (!annList.length) return;
    const nextPtr = (i + annList.length) % annList.length;
    const a = annList[nextPtr] || {};
    const expiresMs = a.expires_at ? Date.parse(String(a.expires_at)) : NaN;
    if (!isNaN(expiresMs) && expiresMs <= nowMs()) {
      renderAnnouncements(annSource);
      return;
    }
    const title = safeText(a.title || a.heading || "تنبيه");
    const details = safeText(a.body || a.details || a.text || a.message || "—");
    renderAlert(title, details, safeText(a.level || a.kind || a.type || "info"));
    // Media changes the text box size, so it must be in place before paging.
    renderAlertMedia(a);
    const layoutKey = nextPtr + "|" + announcementLayoutKey();
    if (!annPages.length || nextPtr !== annPtr || layoutKey !== annLayoutKey) {
      const titles = paginateAnnouncementText(dom.alertTitle, title);
      const bodies = paginateAnnouncementText(dom.alertDetails, details);
      annPages = [];
      for (let p = 0; p < Math.max(titles.length, bodies.length); p++) {
        annPages.push({ title: titles[p % titles.length], body: bodies[p % bodies.length] });
      }
      annLayoutKey = layoutKey;
    }
    annPtr = nextPtr;
    annPagePtr = clamp(Number(pageIndex) || 0, 0, Math.max(0, annPages.length - 1));
    const page = annPages[annPagePtr];
    setTextIfChanged(dom.alertTitle, page.title);
    setTextIfChanged(dom.alertDetails, page.body);
    if (dom.alertTitle) dom.alertTitle.setAttribute("aria-label", title);
    if (dom.alertDetails) dom.alertDetails.setAttribute("aria-label", details);
    if (dom.alertContainer) {
      dom.alertContainer.dataset.paginated = annPages.length > 1 ? "1" : "0";
      dom.alertContainer.dataset.pageCurrent = String(annPagePtr + 1);
      dom.alertContainer.dataset.pageTotal = String(annPages.length);
    }
    if (annList.length > 1 || annPages.length > 1) {
      const readingMs = Math.max(ANN_INT, Math.min(20000, (page.title.length + page.body.length) * 65));
      setNamedTimer("announcement_rotate", function () {
        if (annPagePtr + 1 < annPages.length) showAnnouncement(annPtr, annPagePtr + 1);
        else showAnnouncement(annPtr + 1, 0);
      }, readingMs, "announcement_reading_time");
    }
  }

  function refreshAnnouncementLayout(force) {
    if (!annList.length || (!force && annLayoutKey === annPtr + "|" + announcementLayoutKey())) return;
    annPages = [];
    showAnnouncement(annPtr, 0);
  }

  function renderAnnouncements(arr) {
    clearNamedTimer("announcement_boundary");
    annSource = Array.isArray(arr) ? arr.slice() : [];
    const screenId = parseInt(document.body.getAttribute("data-screen-id") || "0", 10);
    const currentMs = nowMs();
    let nextBoundaryMs = null;
    const sourceList = annSource.filter((item) => {
      item = item || {};
      const targets = Array.isArray(item.screen_ids) ? item.screen_ids.map(Number) : [];
      if (targets.length && targets.indexOf(screenId) < 0) return false;

      // النافذة الزمنية تُفرض هنا أيضًا، لا على الخادم وحده. النسخة المحفوظة
      // قد تبقى قيد العرض ساعات بلا اتصال، فبدون هذا الفحص يظل تنبيه
      // "اجتماع اليوم الساعة ٩" معروضًا بعد انتهائه بأيام.
      const startsMs = item.starts_at ? Date.parse(String(item.starts_at)) : NaN;
      const expiresMs = item.expires_at ? Date.parse(String(item.expires_at)) : NaN;
      [startsMs, expiresMs].forEach(function (timeMs) {
        if (!isNaN(timeMs) && timeMs > currentMs && (nextBoundaryMs === null || timeMs < nextBoundaryMs)) {
          nextBoundaryMs = timeMs;
        }
      });
      if (!isNaN(startsMs) && startsMs > currentMs) return false;
      if (!isNaN(expiresMs) && expiresMs <= currentMs) return false;
      return true;
    });
    // Rearm even for an unchanged content signature: a manager can extend the
    // time window, and this timer must work while polling is paused/asleep.
    if (nextBoundaryMs !== null) {
      setNamedTimer("announcement_boundary", function () {
        renderAnnouncements(annSource);
      }, Math.min(2147483000, Math.max(50, nextBoundaryMs - currentMs + 50)), "announcement_time_boundary");
    }
    const showAnnouncements = screenFlag("screenShowAnnouncements", true);
    const sig = annSignature(sourceList) + "||" + (showAnnouncements ? "1" : "0") + "||" + JSON.stringify(occasionCustomizations);
    if (sig && sig === last.annSig) {
      refreshOccasionPresentation();
      return;
    }
    last.annSig = sig;

    annList = showAnnouncements ? sourceList : [];
    // شاشة أُخفيت عنها التنبيهات يجب ألا ترث قالب مناسبةٍ مصدرُه تنبيهٌ لا يظهر
    // عليها أصلًا؛ وإلا تغيّر مظهرها بسبب محتوى غير مرئي فيها.
    applyOccasionTheme(annList);
    clearNamedTimer("announcement_rotate");
    annPages = [];
    annLayoutKey = "";

    if (!annList.length) {
      annPtr = 0;
      renderAlertMedia(null);
      setBoardData("announcementEmpty", "1");
      toggleHidden(dom.alertContainer, true);
      return;
    }

    setBoardData("announcementEmpty", "0");
    annPtr = clamp(annPtr, 0, Math.max(0, annList.length - 1));
    showAnnouncement(annPtr, 0);
  }

  // ===== Independent Auto-Scroller (لكل كرت لوحده) =====
  function findViewportForTrack(trackEl) {
    if (!trackEl) return null;
    let vp = trackEl.parentElement;
    while (
      vp &&
      !(vp.classList && (vp.classList.contains("standby-viewport") || vp.classList.contains("list-viewport")))
    ) {
      vp = vp.parentElement;
    }
    return vp || trackEl.parentElement || null;
  }

  function createScroller(trackEl, getSpeed, opts) {
    const st = {
      raf: null,
      y: 0,
      lastTs: 0,
      contentH: 0,
      viewH: 0,
      cloneCount: 0,
      lastSig: "",
      running: false,
    };

    const maxFps = opts && opts.maxFps ? Number(opts.maxFps) : 0;
    const minFrameMs = maxFps > 0 ? 1000 / Math.max(1, maxFps) : 0;

    function markScrollState(active) {
      const value = active ? "1" : "0";
      try { trackEl.dataset.scrolling = value; } catch (e) {}
      try {
        const vp = findViewportForTrack(trackEl);
        if (vp) vp.dataset.scrolling = value;
      } catch (e) {}
    }

    function stop() {
      if (st.raf) cancelAnimationFrame(st.raf);
      st.raf = null;
      st.running = false;
      st.lastTs = 0;
      markScrollState(false);
    }

    function trimClones(maxClones) {
      const maxChildren = 1 + Math.max(0, maxClones | 0);
      while (trackEl.children.length > maxChildren) trackEl.removeChild(trackEl.lastElementChild);
    }

    function removeClones() {
      while (trackEl.children.length > 1) trackEl.removeChild(trackEl.lastElementChild);
      st.cloneCount = 0;
    }

    function recalc() {
      const vp = findViewportForTrack(trackEl);
      const content = trackEl.firstElementChild;
      if (!vp || !content) return;

      st.viewH = vp.offsetHeight || 0;
      if (content.dataset.rows) {
        const headings = content.querySelectorAll(".standby-section-title");
        let available = st.viewH;
        for (const heading of headings) available -= heading.offsetHeight;
        const perRow = Math.floor(available / Number(content.dataset.rows));
        trackEl.dataset.density = perRow >= 155 ? "roomy" : perRow < 115 ? "dense" : "regular";
        trackEl.style.setProperty("--lesson-row-height", Math.max(0, Math.min(210, perRow)) + "px");
      }
      st.contentH = content.offsetHeight || 0;

      // لو ما عندنا قياسات صحيحة
      if (!st.viewH || !st.contentH) {
        stop();
        removeClones();
        st.y = 0;
        trackEl.style.transform = "translateY(0)";
        return;
      }

      if (st.contentH <= st.viewH + 1) {
        stop();
        removeClones();
        st.y = 0;
        trackEl.style.transform = "translateY(0)";
        return;
      }

      markScrollState(true);

      // نحتاج إجمالي ارتفاع >= viewH + contentH لكي يظل هناك محتوى يغطي الشاشة أثناء الحركة
      const needTotal = st.viewH + st.contentH + 8;
      let guard = 0;
      while ((trackEl.offsetHeight || 0) < needTotal && guard < 8) {
        const clone = content.cloneNode(true);
        clone.setAttribute("aria-hidden", "true");
        trackEl.appendChild(clone);
        st.cloneCount += 1;
        guard += 1;
      }
      trimClones(Math.max(1, st.cloneCount));

      if (st.contentH > 0) st.y = st.y % st.contentH;
      if (!st.running) start();
    }

    function loop(ts) {
      // ✅ إيقاف حلقة RAF تماماً إذا كان التاب مخفي بدلاً من الاستمرار
      if (document.hidden) {
        st.running = false;
        st.raf = null;
        st.lastTs = 0;
        markScrollState(false);
        return;
      }

      // ✅ إيقاف RAF إذا لم يعد هناك حاجة للتمرير
      if (!st.running) {
        st.raf = null;
        return;
      }

      if (!st.lastTs) st.lastTs = ts;
      let dt = ts - st.lastTs;
      // ✅ في وضع Lite: تحديد 30fps بدلاً من 60fps لتوفير موارد CPU
      var effectiveMinFrame = minFrameMs;
      if (effectiveMinFrame <= 0 && document.body && document.body.dataset.lite === "1") {
        effectiveMinFrame = 33; // ~30fps
      }
      if (effectiveMinFrame > 0 && dt < effectiveMinFrame) {
        st.raf = requestAnimationFrame(loop);
        return;
      }
      dt = Math.min(120, dt);
      st.lastTs = ts;

      const pxPerSec = getSpeed() * 60;
      const step = (pxPerSec * dt) / 1000;

      st.y += step;
      if (st.contentH > 0 && st.y >= st.contentH) st.y = st.y % st.contentH;

      trackEl.style.transform = "translateY(-" + st.y.toFixed(2) + "px)";
      st.raf = requestAnimationFrame(loop);
    }

    function start() {
      if (st.running) return;
      st.running = true;
      st.lastTs = 0;
      markScrollState(true);
      if (st.raf) cancelAnimationFrame(st.raf);
      st.raf = requestAnimationFrame(loop);
    }

    function render(signature, contentBuilderFn) {
      if (signature && signature === st.lastSig) {
        recalc();
        return;
      }

      st.lastSig = signature || "";

      // لا نصفر y — نحافظ على موضع التمرير قدر الإمكان
      stop();
      st.cloneCount = 0;
      trackEl.style.transform = "translateY(-" + st.y.toFixed(2) + "px)";

      if (sizeObserver && trackEl.firstElementChild) sizeObserver.unobserve(trackEl.firstElementChild);
      while (trackEl.firstChild) trackEl.removeChild(trackEl.firstChild);
      const content = contentBuilderFn();
      trackEl.appendChild(content);
      if (sizeObserver) sizeObserver.observe(content);

      requestAnimationFrame(() => {
        recalc();
      });
    }

    // Orientation, theme transitions and fonts can change geometry after layout.
    // Watch the viewport and the original list only, never its scrolling copies.
    const sizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(recalc) : null;
    const viewport = findViewportForTrack(trackEl);
    if (viewport && sizeObserver) sizeObserver.observe(viewport);

    return {
      render,
      recalc,
      stop,
      getState: () => ({
        y: st.y,
        running: st.running,
        contentH: st.contentH,
        viewH: st.viewH,
        overflowing: st.contentH > st.viewH + 4,
      }),
    };
  }

  // ===== Slot builder =====
  function buildSlotItem({ clsName, subj, teacher, periodLabel, isStandby }) {
    const item = document.createElement("div");
    item.className = "slot-item";
    item.setAttribute("role", "listitem");

    const top = document.createElement("div");
    top.className = "slot-top";

    const badges = document.createElement("div");
    badges.className = "slot-badges";

    const cls = document.createElement("span");
    cls.className = "slot-class";
    cls.textContent = safeText(clsName || "—");

    const subject = document.createElement("span");
    subject.className = "slot-subject";
    subject.textContent = safeText(subj || "—");

    badges.appendChild(cls);
    if (subj && subj !== "—") badges.appendChild(subject);

    top.appendChild(badges);

    if (periodLabel) {
      const chip = document.createElement("span");
      chip.className = "slot-period";
      chip.textContent = periodLabel;
      top.appendChild(chip);
    }

    const teacherRow = document.createElement("div");
    teacherRow.className = "slot-teacher";
    if (isStandby) teacherRow.classList.add("slot-teacher--substitute");

    const lbl = document.createElement("span");
    lbl.className = "label";
    lbl.textContent = isStandby ? (cfg.SCHOOL_TYPE === "girls" ? "المعلمة البديلة" : "المعلم البديل") : teacherLabelText();

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = safeText(teacher || "—");

    teacherRow.appendChild(lbl);
    teacherRow.appendChild(name);

    item.appendChild(top);
    item.appendChild(teacherRow);

    const summary = [
      periodLabel || "",
      clsName ? "الفصل " + safeText(clsName) : "",
      subj ? "المادة " + safeText(subj) : "",
      teacher ? lbl.textContent + " " + safeText(teacher) : "",
    ].filter(Boolean).join("، ");
    if (summary) item.setAttribute("aria-label", summary);

    return item;
  }

  function standbyPeriodLabel(row) {
    if (getPeriodIndex(row)) return formatPeriodTitle(row);
    const start = safeText(row.from || row.start || row.starts_at);
    if (/^\d{1,2}:\d{2}/.test(start)) return toTimeStr(start);
    const ms = Date.parse(start);
    if (!Number.isFinite(ms)) return "";
    const wall = _offlineWallClock(ms);
    const hours = wall.utc ? wall.date.getUTCHours() : wall.date.getHours();
    const minutes = wall.utc ? wall.date.getUTCMinutes() : wall.date.getMinutes();
    return fmt2(hours) + ":" + fmt2(minutes);
  }

  function listSignature(items, kind) {
    const arr = Array.isArray(items) ? items : [];
    return JSON.stringify(
      arr.map((x) => {
        x = x || {};
        const cls = safeText(x.class_name || x["class"] || x.classroom || "");
        const subj = safeText(x.subject_name || x.subject || x.label || "");
        const teacher = safeText(x.teacher_name || x.teacher || x.teacher_full_name || "");
        const pidx = getPeriodIndex(x) || "";
        const extra = kind === "standby" ? safeText(x.from || x.start || x.starts_at || "") : !!x.is_standby;
        return [cls, subj, teacher, pidx, extra];
      })
    );
  }

  // ===== Scrollers instances =====
  let periodsScroller = null;
  let standbyScroller = null;
  let dutyScroller = null;

  let lastPayloadForFiltering = null;
  const periodClassesByIndex = Object.create(null);
  let periodClassesDayKey = "";
  let periodClassesScheduleKey = "";

  function _clearPeriodClassesCache() {
    Object.keys(periodClassesByIndex).forEach((key) => { delete periodClassesByIndex[key]; });
  }

  function _hasPeriodClassesMap(payload) {
    const map = payload && payload.period_classes_map;
    return !!map && typeof map === "object" && !Array.isArray(map);
  }

  function _normalizePeriodClassRow(item, fallbackIdx) {
    const x = item || {};
    const cls = safeText(x.class_name || x["class"] || x.classroom || "");
    const subj = safeText(x.subject_name || x.subject || x.label || "");
    const teacher = safeText(x.teacher_name || x.teacher || x.teacher_full_name || "");
    const idxRaw = getPeriodIndex(x) || fallbackIdx;
    const idx = Number(idxRaw);
    return {
      class_name: cls,
      subject_name: subj,
      teacher_name: teacher,
      class: cls,
      subject: subj,
      teacher: teacher,
      period_index: isFinite(idx) && idx > 0 ? idx : null,
    };
  }

  function _cachePeriodClassesForIndex(index, items, overwrite) {
    const idx = Number(index);
    if (!isFinite(idx) || idx <= 0) return;
    const key = String(Math.floor(idx));
    if (!overwrite && Object.prototype.hasOwnProperty.call(periodClassesByIndex, key)) return;
    const rows = Array.isArray(items) ? items : [];
    const seen = new Set();
    const norm = [];
    rows.forEach((it) => {
      const r = _normalizePeriodClassRow(it, idx);
      if (!r.class_name && !r.subject_name && !r.teacher_name) return;
      const sig = safeText(r.class_name) + "||" + safeText(r.subject_name) + "||" + safeText(r.teacher_name);
      if (seen.has(sig)) return;
      seen.add(sig);
      norm.push(r);
    });
    periodClassesByIndex[key] = norm;
  }

  function _getCachedPeriodClassesForIndex(index) {
    const idx = Number(index);
    if (!isFinite(idx) || idx <= 0) return [];
    const key = String(Math.floor(idx));
    const arr = periodClassesByIndex[key];
    return Array.isArray(arr) ? arr.slice() : [];
  }

  function ingestPeriodClassesFromPayload(payload) {
    if (!payload || typeof payload !== "object") return;

    const today = _localDateKey(nowMs());
    const snapshotDate = _snapshotScheduleDate(payload);
    const dayKey = today + "|" + snapshotDate;
    let scheduleKey = periodClassesScheduleKey;
    if (Array.isArray(payload.day_path)) scheduleKey = JSON.stringify(payload.day_path);
    if (dayKey !== periodClassesDayKey || scheduleKey !== periodClassesScheduleKey) {
      _clearPeriodClassesCache();
    }
    periodClassesDayKey = dayKey;
    periodClassesScheduleKey = scheduleKey;
    if (_snapshotBlocksLocalSchedule(payload) || (snapshotDate && snapshotDate !== today) ||
        (Array.isArray(payload.day_path) && !payload.day_path.length)) {
      _clearPeriodClassesCache();
      return;
    }

    // This is a full snapshot, not a patch: absent keys and [] both remove rows.
    // Do not repopulate it from potentially older current-period or day_path rows.
    if (_hasPeriodClassesMap(payload)) {
      const map = payload.period_classes_map;
      _clearPeriodClassesCache();
      Object.keys(map).forEach((k) => {
        _cachePeriodClassesForIndex(k, map[k], true);
      });
      return;
    }

    // Legacy payloads without a full map can still supply one row per period.
    if (Array.isArray(payload.day_path)) {
      payload.day_path.forEach((b) => {
        if (!b) return;
        const kind = safeText(b.kind || b.type || "").toLowerCase();
        if (kind !== "period") return;
        const idx = getPeriodIndex(b);
        if (!idx) return;
        const row = {
          class_name: safeText(b["class"] || b.class_name || ""),
          subject_name: safeText(b.label || ""),
          teacher_name: safeText(b.teacher || ""),
          period_index: idx,
        };
        // A label alone (e.g. "حصة") is just the period title, not real
        // assignment data — synthesizing a row from it renders a ghost card
        // with dashes instead of the "no ongoing class" empty state.
        if (!row.class_name && !row.teacher_name) return;
        _cachePeriodClassesForIndex(idx, [row], false);
      });
    }

    const state = payload.state || {};
    const current = payload.current_period || state.current || null;
    let curIdx = getPeriodIndex(current) || getPeriodIndex(state);
    if (!curIdx) {
      const from = safeText((current && (current.from || current.starts_at)) || state.from || "");
      const to = safeText((current && (current.to || current.ends_at)) || state.to || "");
      // Unindexed legacy rows are safe only while the snapshot and runtime agree.
      // A local transition must never assign yesterday's/current snapshot rows to
      // the next period simply because activePeriodIndex has advanced.
      if (from && to && from === rt.activeFromHM && to === rt.activeToHM) {
        curIdx = Number(rt.activePeriodIndex);
      }
    }
    if (curIdx && Array.isArray(payload.period_classes)) {
      _cachePeriodClassesForIndex(curIdx, payload.period_classes, true);
    }
  }

  function tickBoundaryBell() {
    if (!_dayEngine.blocks.length || !_dayEngine.ringPoints.length) {
      lastBellBoundaryCheckMs = nowMs();
      return;
    }

    const now = nowMs();
    let prev = Number(lastBellBoundaryCheckMs || 0);
    if (!isFinite(prev) || prev <= 0) prev = now;
    if (prev > now) prev = now;

    // Ring once per tick at most (latest crossed boundary), to avoid bursts
    // when the tab/device wakes up after a long pause.
    let crossedTs = null;
    for (let i = 0; i < _dayEngine.ringPoints.length; i++) {
      const ts = Number(_dayEngine.ringPoints[i] || 0);
      if (!isFinite(ts) || ts <= 0) continue;
      if (ts >= prev && ts <= now) crossedTs = ts;
    }

    if (crossedTs !== null) {
      const daySig = _dayEngine.lastDayKey || "";
      if (lastBellBoundaryDaySig && daySig && lastBellBoundaryDaySig !== daySig) {
        for (const rk in bellBoundarySeen) {
          if (Object.prototype.hasOwnProperty.call(bellBoundarySeen, rk)) delete bellBoundarySeen[rk];
        }
      }
      lastBellBoundaryDaySig = daySig;

      const key = daySig + "|" + String(Math.floor(crossedTs));
      if (!bellBoundarySeen[key]) {
        bellBoundarySeen[key] = 1;
        lastBoundaryBellStateKey = "boundary";
        lastBoundaryBellAt = Date.now();
        _log("bell_boundary_crossed", {
          boundaryMs: Math.floor(crossedTs),
          latenessMs: Math.max(0, Math.round(now - crossedTs)),
        });
        try { playBellSound(); } catch (e) {}
      }
    }

    lastBellBoundaryCheckMs = now;
  }

  /**
   * Arm a one-shot timer for the next exact schedule boundary.
   * The regular ticker remains a safety net for suspended/older TV runtimes,
   * but this timer avoids the previous 0–2 second polling delay.
   */
  function scheduleNextBoundaryBell() {
    clearNamedTimer("bell_boundary");
    if (!_dayEngine.blocks.length || !_dayEngine.ringPoints.length) return;

    const now = nowMs();
    let nextTs = null;
    for (let i = 0; i < _dayEngine.ringPoints.length; i++) {
      const ts = Number(_dayEngine.ringPoints[i] || 0);
      if (!isFinite(ts) || ts <= now) continue;
      nextTs = ts;
      break;
    }
    if (nextTs === null) return;

    const delayMs = Math.max(20, nextTs - now);
    setNamedTimer("bell_boundary", function () {
      try { tickBoundaryBell(); } catch (e) {}
      scheduleNextBoundaryBell();
    }, delayMs, "bell_boundary_exact");
  }

  function currentStandbyByClass(items, periodIndex) {
    const assignments = new Map();
    if (!periodIndex || !Array.isArray(items)) return assignments;

    for (const item of items) {
      if (getPeriodIndex(item) !== periodIndex) continue;
      const row = _normalizePeriodClassRow(item, periodIndex);
      const className = row.class_name.trim();
      const teacher = row.teacher_name.trim();
      if (className && teacher) {
        // The snapshot lists assignments in creation order. Use the latest for each class.
        assignments.set(className, { ...row, teacher_name: teacher, teacher: teacher, is_standby: true });
      }
    }
    return assignments;
  }

  function pickRuntimePeriodClasses(payload) {
    const src = payload || lastPayloadForFiltering || null;
    ingestPeriodClassesFromPayload(src);
    const snapshotDate = _snapshotScheduleDate(src);
    if (_snapshotBlocksLocalSchedule(src) || (snapshotDate && snapshotDate !== _localDateKey(nowMs())) ||
        (src && Array.isArray(src.day_path) && !src.day_path.length)) return [];

    const stType = safeText((rt && rt.activeStateType) || ((src && src.state && src.state.type) || "")).toLowerCase();
    if (stType !== "period") return [];

    const idx =
      Number((rt && rt.activePeriodIndex) || 0) ||
      Number(getPeriodIndex(src && src.current_period)) ||
      Number(getPeriodIndex(src && src.state));
    if (!isFinite(idx) || idx <= 0) return [];

    let arr = _getCachedPeriodClassesForIndex(idx);
    // Guard against stale carry-over: keep only rows that match the active period index
    // (or rows without explicit index from legacy payloads).
    if (Array.isArray(arr) && arr.length) {
      arr = arr.filter((row) => {
        const rowIdx = Number(getPeriodIndex(row) || 0);
        return !rowIdx || rowIdx === idx;
      });
      if (!arr.length) _cachePeriodClassesForIndex(idx, [], true);
    }

    if ((!arr || !arr.length) && src && !_hasPeriodClassesMap(src) && Array.isArray(src.period_classes) && src.period_classes.length) {
      const srcCur = (src && src.current_period) || null;
      const srcState = (src && src.state) || {};
      const srcIdx = Number(getPeriodIndex(srcCur) || getPeriodIndex(srcState) || 0);
      const srcFrom = safeText((srcCur && (srcCur.from || srcCur.starts_at)) || srcState.from || "");
      const srcTo = safeText((srcCur && (srcCur.to || srcCur.ends_at)) || srcState.to || "");
      const rtFrom = safeText((rt && rt.activeFromHM) || "");
      const rtTo = safeText((rt && rt.activeToHM) || "");

      // Only trust snapshot period_classes when it clearly belongs to this same period slot.
      const sameIdx = srcIdx > 0 ? srcIdx === idx : false;
      const sameSlot = !!(srcFrom && srcTo && srcFrom === rtFrom && srcTo === rtTo);
      const allowFallback = sameIdx || sameSlot;

      if (allowFallback) {
        const fallbackRows = src.period_classes.filter((row) => {
          const rowIdx = Number(getPeriodIndex(row) || 0);
          return !rowIdx || rowIdx === idx;
        });
        if (fallbackRows.length) {
          arr = fallbackRows;
          _cachePeriodClassesForIndex(idx, arr, true);
        }
      }
    }
    const rows = Array.isArray(arr) ? arr : [];
    const assignments = currentStandbyByClass(src && src.standby, idx);
    if (!assignments.size) return rows;

    return rows.map((row) => {
      const className = safeText(row.class_name || row["class"] || row.classroom).trim();
      const assignment = assignments.get(className);
      if (!assignment) return row;
      return { ...row, teacher_name: assignment.teacher_name, teacher: assignment.teacher, is_standby: true };
    });
  }

  function renderPeriodLists(payload) {
    renderPeriodClasses(pickRuntimePeriodClasses(payload));
    renderStandby((payload && payload.standby) || []);
  }

  // ===== Exam day: the side list shows each stage's exam instead of lessons =====
  function activeExamDay(payload) {
    const exams = payload && typeof payload === "object" ? payload.exams : null;
    if (!exams || typeof exams !== "object" || !Array.isArray(exams.sessions) || !exams.sessions.length) return null;
    // A snapshot kept from yesterday (offline) must not show yesterday's exams.
    if (safeText(exams.date) !== _localDateKey(nowMs())) return null;
    return exams;
  }

  function hmToMinutes(hm) {
    const match = /^(\d{1,2}):(\d{2})/.exec(safeText(hm));
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  }

  function examSessionStatus(session, nowMinutes) {
    const from = hmToMinutes(session && session.from);
    const to = hmToMinutes(session && session.to);
    if (from === null || to === null) return "upcoming";
    if (nowMinutes >= to) return "done";
    if (nowMinutes >= from) return "live";
    return "upcoming";
  }

  const EXAM_STATUS_LABELS = { live: "جارٍ الآن", upcoming: "قادم", done: "انتهى" };

  function buildExamItem(session, status) {
    const item = document.createElement("div");
    item.className = "slot-item exam-item";
    item.dataset.examStatus = status;
    item.setAttribute("role", "listitem");

    const top = document.createElement("div");
    top.className = "slot-top";
    const badges = document.createElement("div");
    badges.className = "slot-badges";
    const stage = document.createElement("span");
    stage.className = "slot-class";
    stage.textContent = safeText(session.stage || "—");
    const subject = document.createElement("span");
    subject.className = "slot-subject";
    subject.textContent = safeText(session.subject || "—");
    badges.appendChild(stage);
    badges.appendChild(subject);
    top.appendChild(badges);
    const chip = document.createElement("span");
    chip.className = "slot-period exam-status";
    chip.textContent = EXAM_STATUS_LABELS[status] || "";
    top.appendChild(chip);

    const row = document.createElement("div");
    row.className = "slot-teacher";
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = "الوقت";
    const time = document.createElement("span");
    time.className = "name";
    time.textContent = fmtTimeRange(session.from, session.to);
    row.appendChild(label);
    row.appendChild(time);
    if (safeText(session.location)) {
      const location = document.createElement("span");
      location.className = "exam-location";
      location.textContent = safeText(session.location);
      row.appendChild(location);
    }

    item.appendChild(top);
    item.appendChild(row);
    return item;
  }

  function renderExamSessions(exams) {
    const wall = serverWallNowDate();
    const nowMinutes = wall.getUTCHours() * 60 + wall.getUTCMinutes();
    const sessions = exams.sessions.slice().sort(function (a, b) {
      return (hmToMinutes(a.from) || 0) - (hmToMinutes(b.from) || 0) || (Number(a.stage_order) || 0) - (Number(b.stage_order) || 0);
    });
    const statuses = sessions.map(function (session) { return examSessionStatus(session, nowMinutes); });

    setTextIfChanged(dom.periodCardTitle, "اختبارات اليوم");
    if (dom.periodClassesTrack) dom.periodClassesTrack.setAttribute("aria-label", "قائمة اختبارات اليوم");
    const notice = safeText(exams.quiet_notice || "");
    if (dom.examNotice) {
      setTextIfChanged(dom.examNotice, notice);
      toggleHidden(dom.examNotice, !notice);
    }
    if (dom.pcCount) setTextIfChanged(dom.pcCount, String(sessions.length));
    setBoardData("examDay", "1");
    setBoardData("periodCount", String(sessions.length));
    setBoardData("periodEmpty", "0");
    refreshAdaptiveLayout();

    // Re-render exactly when the next stage starts or finishes, so a stage that
    // ends before the shared window still flips to "انتهى" on time.
    let nextChange = null;
    sessions.forEach(function (session) {
      [hmToMinutes(session.from), hmToMinutes(session.to)].forEach(function (m) {
        if (m !== null && m > nowMinutes && (nextChange === null || m < nextChange)) nextChange = m;
      });
    });
    if (nextChange !== null) {
      const delayMs = ((nextChange - nowMinutes) * 60 - wall.getUTCSeconds()) * 1000 + 250;
      setNamedTimer("exam_status", function () {
        renderPeriodClasses([]);
      }, Math.max(1000, delayMs), "exam_status_change");
    } else {
      clearNamedTimer("exam_status");
    }

    if (!dom.periodClassesTrack || !periodsScroller) return;
    const sig = ["exam", exams.id, exams.date, JSON.stringify(sessions), statuses.join(",")].join("|");
    periodsScroller.render(sig, () => {
      const list = document.createElement("div");
      list.className = "lesson-list exam-list";
      list.dataset.rows = String(sessions.length);
      list.setAttribute("role", "list");
      list.setAttribute("aria-label", "اختبارات اليوم");
      sessions.forEach(function (session, index) {
        list.appendChild(buildExamItem(session, statuses[index]));
      });
      return list;
    });
  }

  function renderPeriodClasses(items) {
    const exams = screenFlag("screenShowPeriodClasses", true) ? activeExamDay(lastPayloadForFiltering) : null;
    if (exams) {
      renderExamSessions(exams);
      return;
    }
    clearNamedTimer("exam_status");
    setBoardData("examDay", "0");
    setTextIfChanged(dom.periodCardTitle, "حصص جارية");
    if (dom.periodClassesTrack) dom.periodClassesTrack.setAttribute("aria-label", "قائمة الحصص الجارية");
    if (dom.examNotice) toggleHidden(dom.examNotice, true);

    const raw = canShowSchoolDayBoards() && screenFlag("screenShowPeriodClasses", true) && Array.isArray(items)
      ? items.slice()
      : [];
    let arr = raw;

    // ✅ بعد نهاية الدوام: فاضي
    if (rt.dayOver) arr = [];
    if (!canShowSchoolDayBoards()) arr = [];

    // ✅ فلترة القديم (لو أرسل السيرفر عناصر أقل من الحصة الحالية)
    if (!rt.dayOver && canShowSchoolDayBoards() && rt.activePeriodIndex) {
      arr = arr.filter((x) => {
        const idx = getPeriodIndex(x);
        return !idx || idx >= rt.activePeriodIndex;
      });
    }

    if (dom.pcCount) setTextIfChanged(dom.pcCount, String(arr.length));
    setBoardData("periodCount", String(arr.length));
    setBoardData("periodEmpty", arr.length ? "0" : "1");
    refreshAdaptiveLayout();
    if (!dom.periodClassesTrack || !periodsScroller) return;

    // Include runtime state in signature so empty-state message updates correctly
    // when switching between "day over" and "no ongoing classes".
    const sig = [rt.dayOver, rt.activeStateType, cfg.SCHOOL_TYPE, listSignature(arr, "periods")].join("|");
    periodsScroller.render(sig, () => {
      if (!arr.length) {
        const emptyText = !rt.isSchoolDay
          ? "لا توجد حصص في يوم الإجازة"
          : (rt.dayOver ? "اكتمل جدول اليوم الدراسي" : "لا توجد حصة جارية الآن");
        return makeBoardEmptyState(emptyText);
      }

      const list = document.createElement("div");
      list.className = "lesson-list";
      list.dataset.rows = String(arr.length);
      list.setAttribute("role", "list");
      list.setAttribute("aria-label", "الحصص الجارية");

      arr.forEach((x) => {
        x = x || {};
        list.appendChild(
          buildSlotItem({
            clsName: x.class_name || x["class"] || x.classroom || "—",
            subj: x.subject_name || x.subject || x.label || "—",
            teacher: x.teacher_name || x.teacher || "",
            isStandby: x.is_standby,
          })
        );
      });

      return list;
    });
  }

  function renderStandby(items) {
    // Standby cover is keyed to lesson numbers; on an exam day that replaces
    // the timetable, window 2 is not lesson 2, so the list would mislead.
    const examDay = activeExamDay(lastPayloadForFiltering);
    const visible = !(examDay && examDay.replaces_timetable) &&
      !rt.dayOver && canShowSchoolDayBoards() && screenFlag("screenShowStandby", true);
    const groups = standbyGroups(visible && Array.isArray(items) ? items : [], nowMs());
    const sections = [["current", "الآن"], ["later", "لاحقًا اليوم"], ["unplaced", "تكليفات اليوم"]];
    const count = groups.current.length + groups.later.length + groups.unplaced.length;
    if (dom.sbCount) setTextIfChanged(dom.sbCount, String(count));
    setBoardData("standbyCount", String(count));
    setBoardData("standbyEmpty", count ? "0" : "1");
    refreshAdaptiveLayout();
    if (!dom.standbyTrack || !standbyScroller) return;

    const sig = [rt.dayOver, rt.activeStateType, cfg.SCHOOL_TYPE, ...sections.map(([key]) => listSignature(groups[key], "standby"))].join("|");
    standbyScroller.render(sig, () => {
      if (!count) {
        const emptyText = !rt.isSchoolDay ? "لا توجد حصص انتظار في يوم الإجازة"
          : (rt.dayOver ? "اكتملت تكليفات الانتظار لهذا اليوم" : "لا توجد تكليفات انتظار أخرى");
        return makeBoardEmptyState(emptyText);
      }
      const list = document.createElement("div");
      list.className = "lesson-list";
      list.dataset.rows = String(count);
      sections.forEach(([key, label]) => {
        const rows = groups[key];
        if (!rows.length) return;
        const section = document.createElement("section");
        section.className = "standby-section";
        section.dataset.timing = key;
        section.setAttribute("role", "list");
        section.setAttribute("aria-label", label);
        const heading = document.createElement("h4");
        heading.className = "standby-section-title";
        heading.textContent = label;
        section.appendChild(heading);
        rows.forEach(row => {
          section.appendChild(buildSlotItem({
            clsName: row.class_name || row["class"] || row.classroom,
            subj: row.subject_name || row.subject || row.label,
            teacher: row.teacher_name || row.teacher || row.teacher_full_name,
            periodLabel: standbyPeriodLabel(row),
          }));
        });
        list.appendChild(section);
      });
      return list;
    });
  }

  // ===== Excellence =====
  let exTimer = null;
  let exPtr = 0;
  let exList = [];
  const EX_INT = 7000;
  let honorReason = null;
  let honorPages = [];
  let honorPage = 0;
  let honorLayout = "";

  function refreshHonorPages(force) {
    if (!honorReason || !honorReason.el.clientWidth) return;
    const key = textBoxesLayoutKey([honorReason.el]);
    if (!force && key === honorLayout) return;
    honorLayout = key;
    honorPages = paginateAnnouncementText(honorReason.el, honorReason.text);
    honorPage = 0;
    honorReason.el.textContent = honorPages[0];
  }

  function advanceHonor() {
    if (honorReason && honorPage + 1 < honorPages.length) {
      honorReason.el.textContent = honorPages[++honorPage];
    } else if (exList.length > 1) {
      showExcellence(exPtr + 1);
    } else if (honorReason && honorPage) {
      honorPage = 0;
      honorReason.el.textContent = honorPages[0];
    }
  }


  function exSignature(arr) {
    const a = Array.isArray(arr) ? arr : [];
    return JSON.stringify(
      a.map((e) => {
        e = e || {};
        const student = e.student || {};
        const teacher = e.teacher || {};
        const name = safeText(
          e.name ||
            e.student_name ||
            e.teacher_name ||
            student.name ||
            teacher.name ||
            e.full_name ||
            e.display_name ||
            ""
        );
        const reason = safeText(e.reason || e.note || e.message || e.title || "");
        const img = safeText(
          e.image_src ||
            e.photo_url ||
            e.image_url ||
            e.photo ||
            e.image ||
            e.avatar ||
            student.photo_url ||
            student.image_url ||
            student.photo ||
            student.image ||
            teacher.photo_url ||
            teacher.image_url ||
            teacher.photo ||
            teacher.image ||
            ""
        );
        return [name, reason, img];
      })
    );
  }

  // ✅ Cache لصور لوحة الشرف - تحميل مسبق للصورة التالية
  const _exImageCache = new Map();
  const _EX_CACHE_MAX = 10;

  function _preloadExImage(idx) {
    if (!exList.length) return;
    const nextIdx = (idx + exList.length) % exList.length;
    const e = exList[nextIdx] || {};
    const student = e.student || {};
    const teacher = e.teacher || {};
    const rawSrc =
      e.image_src || e.photo_url || e.image_url || e.photo || e.image || e.avatar ||
      student.photo_url || student.image_url || student.photo || student.image ||
      teacher.photo_url || teacher.image_url || teacher.photo || teacher.image;
    const src = resolveImageURL(rawSrc);
    if (!src || _exImageCache.has(src)) return;
    // تنظيف الكاش إذا وصل للحد
    if (_exImageCache.size >= _EX_CACHE_MAX) {
      const first = _exImageCache.keys().next().value;
      _exImageCache.delete(first);
    }
    var preImg = new Image();
    preImg.src = src;
    _exImageCache.set(src, preImg);
  }

  function showExcellence(i) {
    if (!exList.length || !dom.exSlot) return;

    exPtr = (i + exList.length) % exList.length;
    if (dom.exIndex) setTextIfChanged(dom.exIndex, String(exPtr + 1));

    const e = exList[exPtr] || {};
    const student = e.student || {};
    const teacher = e.teacher || {};

    const name =
      e.name ||
      e.student_name ||
      e.teacher_name ||
      student.name ||
      teacher.name ||
      e.full_name ||
      e.display_name ||
      "—";

    const reason = safeText(e.reason || e.note || e.message || e.title || "");

    const rawSrc =
      e.image_src ||
      e.photo_url ||
      e.image_url ||
      e.photo ||
      e.image ||
      e.avatar ||
      student.photo_url ||
      student.image_url ||
      student.photo ||
      student.image ||
      teacher.photo_url ||
      teacher.image_url ||
      teacher.photo ||
      teacher.image;

    const src = resolveImageURL(rawSrc);

    clearNode(dom.exSlot);

    const wrap = document.createElement("div");
    wrap.className = "honor-wrap";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "متميز: " + safeText(name) + (reason ? "، سبب التكريم: " + safeText(reason) : ""));
    wrap.dataset.hasPhoto = src ? "1" : "0";
    if (safeText(name).length > 34) wrap.classList.add("honor-wrap--long-name");
    if (safeText(reason).length > 110) wrap.classList.add("honor-wrap--long-reason");

    const imgContainer = document.createElement("div");
    imgContainer.className = "honor-avatar-wrap";
    function showInitials() {
      wrap.dataset.hasPhoto = "0";
      clearNode(imgContainer);
      const initials = document.createElement("span");
      initials.className = "honor-initials";
      initials.setAttribute("aria-hidden", "true");
      const words = safeText(name).trim().split(/\s+/).filter((word) => !/[.٫]/.test(word));
      initials.textContent = words.slice(0, 2).map((word) => word.charAt(0)).join(" ");
      imgContainer.appendChild(initials);
    }
    if (src) {
      const img = document.createElement("img");
      img.alt = "صورة " + safeText(name);
      img.className = "honor-avatar";
      img.addEventListener("error", showInitials, { once: true });
      img.src = src;
      imgContainer.appendChild(img);
    } else {
      showInitials();
    }

    const meta = document.createElement("div");
    meta.className = "honor-meta";

    const nm = document.createElement("div");
    nm.className = "honor-name";
    nm.textContent = name;

    const rs = document.createElement("div");
    rs.className = "honor-reason";
    rs.textContent = reason || "—";

    meta.appendChild(nm);
    if (reason) meta.appendChild(rs);

    wrap.appendChild(imgContainer);
    wrap.appendChild(meta);

    dom.exSlot.appendChild(wrap);
    honorReason = reason ? { el: rs, text: reason } : null;
    refreshHonorPages(true);

    // ✅ تحميل مسبق للصورة التالية أثناء عرض الحالية
    try { _preloadExImage(exPtr + 1); } catch (e) {}
  }

  function renderExcellence(items) {
    const sig = exSignature(items);
    if (sig && sig === last.exSig) return;
    last.exSig = sig;

    const nextList = Array.isArray(items) ? items.slice() : [];
    exList = nextList.filter(
      (x) =>
        x &&
        (x.name ||
          x.student_name ||
          x.teacher_name ||
          x.full_name ||
          x.display_name ||
          (x.student && x.student.name) ||
          (x.teacher && x.teacher.name))
    );

    if (dom.exTotal) setTextIfChanged(dom.exTotal, String(exList.length || 0));
    if (dom.exCard) dom.exCard.dataset.single = exList.length === 1 ? "1" : "0";

    if (exTimer) {
      clearInterval(exTimer);
      exTimer = null;
    }
    if (!dom.exSlot) return;

    if (!exList.length) {
      honorReason = null;
      if (dom.exIndex) setTextIfChanged(dom.exIndex, "0");
      dom.exSlot.innerHTML = "";
      const msg = document.createElement("div");
      msg.className = "honor-empty-state";
      msg.textContent = "لا يوجد متميزون حالياً";
      msg.setAttribute("role", "status");
      dom.exSlot.appendChild(msg);
      return;
    }

    exPtr = clamp(exPtr, 0, Math.max(0, exList.length - 1));
    showExcellence(exPtr);
    exTimer = setInterval(advanceHonor, EX_INT);
  }

  // ===== Duty / Supervision =====
  function dutySignature(list) {
    const arr = Array.isArray(list) ? list : [];
    return JSON.stringify(
      arr.map((x) => {
        x = x || {};
        return [
          safeText(x.teacher_name || ""),
          safeText(x.duty_type || ""),
          safeText(x.duty_label || ""),
          safeText(x.location || ""),
          safeText(x.priority || ""),
        ];
      })
    );
  }

  function buildDutyRow(it) {
    it = it || {};
    const teacher = safeText(it.teacher_name || "");
    const dutyType = safeText(it.duty_type || "");
    const dutyLabel = safeText(it.duty_label || (dutyType === "supervision" ? "إشراف" : "مناوبة"));
    const location = safeText(it.location || "");

    const row = document.createElement("div");
    row.className = "duty-item";
    row.setAttribute("role", "listitem");
    row.setAttribute("aria-label", [dutyLabel, teacher, location].filter(Boolean).join("، "));
    const role = document.createElement("span");
    role.className = "duty-role";
    role.textContent = dutyLabel;
    const name = document.createElement("strong");
    name.className = "duty-name";
    name.textContent = teacher || "—";
    row.appendChild(role);
    row.appendChild(name);
    if (location) {
      const place = document.createElement("span");
      place.className = "duty-location";
      place.textContent = location;
      row.appendChild(place);
    }
    return row;
  }

  function renderDuty(items) {
    const raw = items && items.items ? items.items : Array.isArray(items) ? items : [];
    const list = Array.isArray(raw) ? raw : [];

    if (dom.dutyTotal) setTextIfChanged(dom.dutyTotal, String(list.length || 0));
    if (!dom.dutyTrack || !dutyScroller) return;

    const sig = dutySignature(list);
    dutyScroller.render(sig, () => {
      if (!list.length) {
        const msg = document.createElement("div");
        msg.style.textAlign = "center";
        msg.style.opacity = "0.75";
        msg.style.padding = "30px 12px";
        msg.textContent = "لا توجد تكليفات إشراف/مناوبة لليوم";
        msg.setAttribute("role", "status");
        return msg;
      }

      const wrap = document.createElement("div");
      wrap.className = "duty-list";
      wrap.setAttribute("role", "list");
      wrap.setAttribute("aria-label", "تكليفات الإشراف والمناوبة");

      list.forEach((it) => {
        wrap.appendChild(buildDutyRow(it));
      });

      return wrap;
    });
  }

  // ===== Featured panel toggle =====
  function renderFeaturedPanel(snap) {
    const s = (snap && snap.settings) || {};
    // Once the school day is over, the honour board and the duty/supervision
    // board describe a day that has finished. The standby and period lists
    // already empty themselves on rt.dayOver; these two never did, so they were
    // the only panels still lit on an out-of-hours screen. Treating day-over
    // like the per-screen flags being off keeps the adaptive layout in charge:
    // featuredEmpty flips to "1" and the board falls back to its ambient mode
    // instead of leaving a hole where the card used to be.
    const dayOver = !!(rt && rt.dayOver);
    const showDayBoards = canShowSchoolDayBoards();
    const showDutyPanel = showDayBoards && !dayOver && screenFlag("screenShowDuty", true);
    const showExcellencePanel = showDayBoards && !dayOver && screenFlag("screenShowExcellence", true);
    let mode = safeText(screenSetting("screenFeaturedPanel", "") || s.featured_panel || "excellence");
    if (mode === "duty" && !showDutyPanel && showExcellencePanel) mode = "excellence";
    if (mode !== "duty" && !showExcellencePanel && showDutyPanel) mode = "duty";
    const showDuty = mode === "duty";
    const dutyRaw =
      showDutyPanel && snap && snap.duty && Array.isArray(snap.duty.items)
        ? snap.duty.items
        : (showDutyPanel && snap && Array.isArray(snap.duty) ? snap.duty : []);
    const excellenceRaw = showExcellencePanel && snap && Array.isArray(snap.excellence) ? snap.excellence : [];
    const excellenceHasItems = excellenceRaw.some((x) => {
      x = x || {};
      return !!(
        x.name ||
        x.student_name ||
        x.teacher_name ||
        x.full_name ||
        x.display_name ||
        (x.student && x.student.name) ||
        (x.teacher && x.teacher.name)
      );
    });
    const hasFeatured = (showDutyPanel || showExcellencePanel) && (showDuty ? dutyRaw.length > 0 : excellenceHasItems);

    setBoardData("featuredMode", showDuty ? "duty" : "excellence");
    setBoardData("featuredEmpty", hasFeatured ? "0" : "1");

    toggleHidden(dom.exCard, showDuty || !hasFeatured);
    toggleHidden(dom.dutyCard, !showDuty || !hasFeatured);

    // Feed the already-gated lists rather than the raw payload: a hidden
    // honour board would otherwise keep its rotation interval running all
    // night against a card nobody can see.
    if (showDuty) {
      renderDuty({ items: dutyRaw });
    } else {
      renderExcellence(excellenceRaw);
    }
    refreshAdaptiveLayout();
  }

  // ===== Main state render =====

  let emergencySource = [];
  let emergencySelected = null;
  let emergencySignature = "";
  let emergencyPages = [];
  let emergencyPagePtr = 0;
  let emergencyLayoutKey = "";
  let emergencySourceCached = false;
  const emergencyReceipts = new Set();

  function confirmEmergencyPresentation(item) {
    if (IS_PREVIEW || emergencySourceCached || document.hidden || !item.id || emergencyReceipts.has(item.id)) return;
    const token = getToken();
    const device = getDeviceId();
    if (!token || !device) return;
    emergencyReceipts.add(item.id);
    fetch("/api/display/emergency-receipt/" + encodeURIComponent(item.id) + "/", {
      method: "POST",
      credentials: "omit",
      headers: { "X-Display-Token": token, "X-Display-Device": device },
    }).then(function (response) {
      if (!response.ok) emergencyReceipts.delete(item.id);
    }).catch(function () { emergencyReceipts.delete(item.id); });
  }

  function emergencyTextBoxes() {
    return [document.getElementById("emergencyTitle"), document.getElementById("emergencyMessage")];
  }

  function showEmergencyPage(pageIndex, force) {
    clearNamedTimer("emergency_rotate");
    if (!emergencySelected) return;
    const expiresMs = Date.parse(String(emergencySelected.expires_at || ""));
    if (!isNaN(expiresMs) && expiresMs <= nowMs()) {
      renderEmergencyAlerts(emergencySource);
      return;
    }
    const boxes = emergencyTextBoxes();
    const title = safeText(emergencySelected.title || "تنبيه طارئ");
    const message = safeText(emergencySelected.message || "");
    const layoutKey = textBoxesLayoutKey(boxes);
    if (force || !emergencyPages.length || layoutKey !== emergencyLayoutKey) {
      const titles = paginateAnnouncementText(boxes[0], title);
      const messages = paginateAnnouncementText(boxes[1], message);
      emergencyPages = [];
      for (let p = 0; p < Math.max(titles.length, messages.length); p++) {
        emergencyPages.push({ title: titles[p % titles.length], message: messages[p % messages.length] });
      }
      emergencyLayoutKey = layoutKey;
    }
    emergencyPagePtr = clamp(Number(pageIndex) || 0, 0, emergencyPages.length - 1);
    const page = emergencyPages[emergencyPagePtr];
    setTextIfChanged(boxes[0], page.title);
    setTextIfChanged(boxes[1], page.message);
    if (boxes[0]) boxes[0].setAttribute("aria-label", title);
    if (boxes[1]) boxes[1].setAttribute("aria-label", message);
    const overlay = document.getElementById("emergencyOverlay");
    overlay.dataset.paginated = emergencyPages.length > 1 ? "1" : "0";
    overlay.dataset.pageCurrent = String(emergencyPagePtr + 1);
    overlay.dataset.pageTotal = String(emergencyPages.length);
    if (emergencyPages.length > 1) {
      const readingMs = Math.max(ANN_INT, Math.min(20000, (page.title.length + page.message.length) * 65));
      setNamedTimer("emergency_rotate", function () {
        showEmergencyPage((emergencyPagePtr + 1) % emergencyPages.length, false);
      }, readingMs, "emergency_reading_time");
    }
  }

  function refreshEmergencyLayout(force) {
    if (!emergencySelected || (!force && emergencyLayoutKey === textBoxesLayoutKey(emergencyTextBoxes()))) return;
    showEmergencyPage(0, true);
  }

  // Inline SVG, never emoji: many TV browsers ship no colour-emoji font and
  // would draw the one symbol that must be read at a glance as an empty box.
  // Stroke paths on a 24-unit grid (Lucide, ISC licence).
  const EMERGENCY_ICON_PATHS = {
    evacuation: [
      "M13 4h3a2 2 0 0 1 2 2v14",
      "M2 20h3",
      "M13 20h9",
      "M10 12v.01",
      "M13 4.562v16.157a1 1 0 0 1-1.242.97L5 20V5.562a2 2 0 0 1 1.515-1.94l4-1A2 2 0 0 1 13 4.561Z",
    ],
    fire: [
      "M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z",
    ],
    weather: [
      "M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242",
      "M16 14v6",
      "M8 14v6",
      "M12 16v6",
    ],
    suspension: [
      "M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0",
      "M4.9 4.9 19.1 19.1",
    ],
    urgent: [
      "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
      "M12 9v4",
      "M12 17h.01",
    ],
  };
  function renderEmergencyIcon(host, kind) {
    if (!host) return;
    const key = Object.prototype.hasOwnProperty.call(EMERGENCY_ICON_PATHS, kind) ? kind : "urgent";
    if (host.getAttribute("data-icon") === key && host.firstChild) return;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    EMERGENCY_ICON_PATHS[key].forEach(function (d) {
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
    });
    while (host.firstChild) host.removeChild(host.firstChild);
    host.appendChild(svg);
    host.setAttribute("data-icon", key);
  }

  function renderEmergencyAlerts(alerts) {
    const overlay = document.getElementById("emergencyOverlay");
    if (!overlay) return;
    clearNamedTimer("emergency_boundary");

    const screenId = parseInt(document.body.getAttribute("data-screen-id") || "0", 10);
    const list = Array.isArray(alerts) ? alerts : [];
    emergencySource = list;
    const currentMs = nowMs();
    let selected = null;
    let nextBoundaryMs = null;

    for (let i = 0; i < list.length; i++) {
      const item = list[i] || {};
      const targets = Array.isArray(item.screen_ids) ? item.screen_ids.map(Number) : [];
      if (targets.length && targets.indexOf(screenId) < 0) continue;

      // A snapshot can remain cached after an emergency alert expires. Enforce
      // its time window in the display too, so the overlay never depends on a
      // later HTTP poll or WebSocket event to disappear.
      const startsMs = item.starts_at ? Date.parse(String(item.starts_at)) : NaN;
      const expiresMs = item.expires_at ? Date.parse(String(item.expires_at)) : NaN;

      if (!isNaN(startsMs) && startsMs > currentMs) {
        if (nextBoundaryMs === null || startsMs < nextBoundaryMs) nextBoundaryMs = startsMs;
        continue;
      }
      if (!isNaN(expiresMs)) {
        if (expiresMs <= currentMs) continue;
        if (nextBoundaryMs === null || expiresMs < nextBoundaryMs) nextBoundaryMs = expiresMs;
      }

      if (!selected) selected = item;
    }

    if (nextBoundaryMs !== null) {
      // The small cushion avoids re-running just before the exact millisecond
      // because of timer rounding. Cap long waits at the browser timeout limit;
      // re-evaluation also promotes the next alert.
      setNamedTimer("emergency_boundary", function () {
        renderEmergencyAlerts(list);
      }, Math.min(2147483000, Math.max(50, nextBoundaryMs - currentMs + 50)), "emergency_time_boundary");
    }

    if (!selected) {
      clearNamedTimer("emergency_rotate");
      emergencySelected = null;
      emergencySignature = "";
      emergencyPages = [];
      emergencyLayoutKey = "";
      overlay.classList.add("u-hidden");
      overlay.removeAttribute("data-kind");
      return;
    }
    overlay.setAttribute("data-kind", safeText(selected.kind || "urgent"));
    renderEmergencyIcon(document.getElementById("emergencySymbol"), selected.kind);
    setTextIfChanged(document.getElementById("emergencyKind"), selected.kind_label || "رسالة عاجلة");
    overlay.classList.remove("u-hidden");
    const signature = JSON.stringify(selected);
    const changed = signature !== emergencySignature;
    emergencySignature = signature;
    emergencySelected = selected;
    // Polling must not keep resetting the first page of a long alert.
    if (changed || !emergencyPages.length) showEmergencyPage(0, true);
    else refreshEmergencyLayout();
    confirmEmergencyPresentation(selected);
  }

  document.addEventListener("visibilitychange", function () {
    if (emergencySelected && !document.hidden) renderEmergencyAlerts(emergencySource);
  });

  function _formatOfflineAge(ageMs) {
    if (!ageMs || !isFinite(ageMs)) return "";
    const minutes = Math.floor(ageMs / 60000);
    if (minutes < 60) return "قبل " + Math.max(1, minutes) + " دقيقة";
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return "قبل " + hours + " ساعة";
    const days = Math.floor(hours / 24);
    return "قبل " + days + " يوم";
  }

  /**
   * شارة عدم الاتصال بثلاث درجات بدل ثنائية متصل/غير متصل:
   *   • أقل من ١٥ دقيقة → لا شيء (انقطاع قصير طبيعي)
   *   • بيانات اليوم نفسه  → عمر آخر تحديث
   *   • بعد تغيّر التاريخ  → تحذير صريح بأن الجدول محلي وغير مؤكد
   */
  function renderOfflineMode(payload) {
    const badge = document.getElementById("offlineModeBadge");
    if (!badge) return;

    const isCached = !!(payload && payload._offlineCached);
    if (!isCached) {
      badge.classList.add("u-hidden");
      badge.removeAttribute("data-severity");
      return;
    }

    const ageMs = Number(payload._offlineAgeMs) || 0;
    const dayShifted = !!payload._offlineDayShifted;

    if (!dayShifted && ageMs > 0 && ageMs < OFFLINE_QUIET_MS) {
      badge.classList.add("u-hidden");
      badge.removeAttribute("data-severity");
      return;
    }

    let text;
    let severity;
    if (dayShifted && !payload._offlineHasDayPlan) {
      // لا نعرف جدول اليوم إطلاقًا: أعلى درجات التحذير.
      severity = "critical";
      text = "غير متصلة — تعذّر تحديد جدول اليوم";
    } else if (dayShifted) {
      // نعرض جدولًا أو إجازة من خطة الأسبوع المحفوظة: صحيح غالبًا، لكنه لم
      // يُؤكَّد من الخادم منذ أمس.
      severity = "warning";
      text = "غير متصلة — الجدول من النسخة المحفوظة";
    } else {
      severity = "notice";
      const age = _formatOfflineAge(ageMs);
      text = age ? "غير متصلة — آخر تحديث " + age : "غير متصلة — آخر بيانات محفوظة";
    }

    setTextIfChanged(badge, text);
    badge.setAttribute("data-severity", severity);
    badge.classList.remove("u-hidden");
  }

  /**
   * A successful status response or WebSocket open proves connectivity even
   * when the schedule revision did not change.  Do not wait for a new snapshot
   * to remove the stale offline badge: the server is reachable now.
   *
   * The persisted snapshot deliberately remains untouched.  If the connection
   * drops again before a fresh snapshot arrives, it is still the honest
   * fallback and will be marked offline again when loaded.
   */
  function markConnectivityRestored(source) {
    const payload = lastPayloadForFiltering;
    if (!payload || !payload._offlineCached) return false;
    if (payload._offlineDayShifted) return true;

    delete payload._offlineCached;
    delete payload._offlineSavedAt;
    delete payload._offlineAgeMs;
    delete payload._offlineDayShifted;
    delete payload._offlineHasDayPlan;
    renderOfflineMode(payload);
    _log("offline_mode_cleared", { source: safeText(source || "connectivity") });
    return false;
  }


  function renderState(payload) {
    if (!payload) return;

    lastPayloadForFiltering = payload;
    emergencySourceCached = !!payload._offlineCached;
    renderEmergencyAlerts(payload.emergency_alerts || []);
    renderOfflineMode(payload);

    // Legacy/back-compat: payload.now is only a fallback. Snapshot bodies are cached,
    // while X-Server-Time-MS is generated per response. Re-applying cached payload.now
    // after the fresh header would move the display clock backwards by the cache age,
    // delaying period transitions and the bell by minutes.
    if (payload.now) {
      const serverMs = new Date(payload.now).getTime();
      const hasFreshHeaderSync = lastServerHeaderSyncAt > 0 && Date.now() - lastServerHeaderSyncAt < 5000;
      // A cached payload carries the time at which it was saved. Applying that
      // value after the network disappears rewinds the display clock on every
      // retry and can repeat a lesson or delay the bell. Offline mode trusts the
      // device clock while retaining only the school's timezone offset below.
      if (!payload._offlineCached && !isNaN(serverMs) && !hasFreshHeaderSync) {
        applyServerNowMs(serverMs, "payload");
      }

      // Learn server timezone offset + local date (stable even when payload is cached).
      try {
        const offMin = _parseTzOffsetMinFromIso(payload.now);
        if (offMin !== null) {
          // Prefer YYYY-MM-DD from payload.now itself (most reliable across clients and schemas).
          let dstr = null;
          const s = String(payload.now || "").trim();
          const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
          if (m && m[1]) dstr = m[1];
          if (!dstr) {
            const meta0 = payload.meta || {};
            dstr = meta0.date || meta0.local_date || meta0.day || null;
          }
          if (dstr) applyServerCalendar(String(dstr), offMin);
        }
      } catch (e) {}
    }

    const baseMs = nowMs();
    hydrateBrand(payload);

    // Load day_path into client-side schedule engine for local transitions.
    try { dayEngineLoad(payload); } catch (e) {}

    const settings = payload.settings || {};
    const meta = payload.meta || {};

    applyDisplayCopySettings(settings);

    // Persist schedule revision so /status?v=... remains authoritative.
    try {
      const rawRev = _nc(meta.schedule_revision, _nc(meta.scheduleRevision, meta.rev));
      const n = parseInt(String(rawRev), 10);
      if (!isNaN(n) && n >= 0) {
        rt.scheduleRevision = n;
        try {
          localStorage.setItem(revStorageKey(), String(n));
        } catch (e) {}
      }
    } catch (e) {}

    if (settings.school_type) {
      cfg.SCHOOL_TYPE = settings.school_type;
    }

    if (settings.bell_sound_url) {
      setBellSoundUrl(settings.bell_sound_url);
    }

    if (typeof settings.refresh_interval_sec === "number" && settings.refresh_interval_sec > 0) {
      let nInt = clamp(settings.refresh_interval_sec, 5, 864000);
      // Add a small *percentage* jitter always to reduce stampedes (especially at scale).
      // Keep it bounded and never below 5s.
      const jf = Number(rt.refreshJitterFrac) || 0;
      if (isFinite(jf) && jf !== 0) {
        nInt = clamp(Math.round(nInt * (1 + jf)), 5, 864000);
      }
      if (Math.abs(nInt - cfg.REFRESH_EVERY) > 0.001) cfg.REFRESH_EVERY = nInt;

      // Keep status-first polling in sync by default.
      if (!rt.statusEverySec || rt.statusEverySec < 1) rt.statusEverySec = cfg.REFRESH_EVERY;
    }

    cfg.STANDBY_SPEED = motionSpeed("screenStandbySpeed", "standby", settings.standby_scroll_speed, cfg.STANDBY_SPEED);
    cfg.PERIODS_SPEED = motionSpeed("screenPeriodsSpeed", "periodsSpeed", settings.periods_scroll_speed, cfg.PERIODS_SPEED);

    if (periodsScroller) periodsScroller.recalc();
    if (standbyScroller) standbyScroller.recalc();
    if (dutyScroller) dutyScroller.recalc();

    tickClock(payload.date_info || null);

    const s = payload.state || {};
    const stType = normalizeDisplayStateType(s.type || "");
    const stateReason = getStateReason(s);
    const stateBadge = safeText(s.badge || "");
    const stateCurrent = s && typeof s === "object" ? s.current || null : null;
    const stateNext = s && typeof s === "object" ? s.next || null : null;
    const current = payload.current_period || stateCurrent || null;
    const nextP = payload.next_period || stateNext || null;
    const stateFrom =
      s.from ||
      (current && (current.from || current.starts_at)) ||
      null;
    const stateTo =
      s.to ||
      (current && (current.to || current.ends_at)) ||
      null;
    const nextFrom = (nextP && (nextP.from || nextP.starts_at)) || null;
    const nextTo = (nextP && (nextP.to || nextP.ends_at)) || null;

    // Snapshot responses are server-cached for a few seconds; keep countdown monotonic for the same state.
    const prevCountdown = hasActiveCountdown && typeof countdownSeconds === "number" ? countdownSeconds : null;
    const prevCoreSig = lastStateCoreSig;
    const nextCoreSig =
      stType + "||" + safeText(s.label || "") + "||" + safeText(s.from || "") + "||" + safeText(s.to || "");
    lastStateCoreSig = nextCoreSig;

    // ===== تشغيل الجرس عند تغيّر نوع النشاط =====
    try { checkStateTransitionBell(stType); } catch (e) {}

    // ===== تحديث runtime =====
    rt.activePeriodIndex = getPeriodIndex(current) || getPeriodIndex(nextP) || getCurrentPeriodIdxFromPayload(payload) || null;
    rt.activeFromHM =
      (stType === "period"
        ? stateFrom
        : (nextFrom || stateFrom)) || null;
    rt.activeToHM = stateTo || null;
    rt.activeStateType = stType || null;
    rt.activeTargetHM = (stType === "before" ? stateFrom : stateTo) || null;
    rt.activeTargetMs = null;
    rt.dayOver = computeDayOver(payload, baseMs);
    if (typeof meta.is_period_day_window === "boolean") {
      rt.isPeriodDayWindow = !!meta.is_period_day_window;
    } else if (stType === "period" || stType === "break") {
      rt.isPeriodDayWindow = true;
    } else if (rt.dayOver || stType === "holiday" || stateReason === "before_hours") {
      rt.isPeriodDayWindow = false;
    }
    try { ingestPeriodClassesFromPayload(payload); } catch (e) {}

    countdownSeconds = null;
    progressRange = { start: null, end: null };
    hasActiveCountdown = false;

    if (stType === "period" || stType === "break" || stType === "before") {
      let localCalc = null;
      // ✅ FIX: استخدام nowMs() المباشر لضمان التزامن الدقيق مع الساعة المعروضة
      // نحسب الوقت لحظياً لتجنب أي تأخير في المعالجة
      const currentMs = nowMs();
      const targetHM = stType === "before" ? stateFrom : stateTo;
      let targetMs = null;
      if (targetHM) {
        const tMs = hmToMs(targetHM, currentMs);
        // الحساب: وقت الهدف - الوقت الحالي = الوقت المتبقي
        if (tMs) {
          targetMs = tMs;
          localCalc = Math.floor((tMs - currentMs) / 1000);
        }
      }
      rt.activeTargetMs = isFinite(Number(targetMs)) ? Number(targetMs) : null;

      const serverRem =
        typeof s.remaining_seconds === "number"
          ? Math.max(0, Math.floor(s.remaining_seconds))
          : null;

      // Use local calculation if valid (sanity check: result is between -12h and +24h)
      if (localCalc !== null && localCalc > -43200 && localCalc < 86400) {
        countdownSeconds = Math.max(0, localCalc);
      } else if (serverRem !== null) {
        countdownSeconds = serverRem;
      }

      if (countdownSeconds !== null) hasActiveCountdown = true;
    }

    applyBoardStatePresentation(
      stType,
      hasActiveCountdown && typeof countdownSeconds === "number" && countdownSeconds > 0,
      stType === "period" && ((current && current.exam) || s.exam) ? "exam" : ""
    );

    if ((stType === "period" || stType === "break") && stateFrom && stateTo) {
      const start = hmToMs(stateFrom, baseMs);
      const end = hmToMs(stateTo, baseMs);
      if (start && end && end > start) {
        progressRange.start = start;
        progressRange.end = end;
      }
    }

    let title = safeText(s.label || "لوحة العرض المدرسية");
    let range = (stateFrom || stateTo) ? fmtTimeRange(stateFrom, stateTo) : "";
    let badge = "حالة اليوم";

    if (stateReason === "offline_unknown_day") {
      badge = "غير متصلة";
      title = safeText(s.label || "بانتظار الاتصال لتحديث جدول اليوم");
      range = "--:--";
      setTextIfChanged(dom.boardStatusText, "بانتظار تحديث الجدول");
      setTextIfChanged(dom.countdownLabel, "جدول غير مؤكد");
    } else if (stType === "period") {
      badge = (current && current.exam) || s.exam ? "اختبار" : "درس";
      title = formatPeriodTitle(current && current.exam ? current : (s.exam ? s : current));
    } else if (stType === "break") {
      badge = "استراحة";
      title = safeText(s.label || "استراحة");
    } else if (stType === "before" || (stType === "off" && stateReason === "before_hours")) {
      badge = DISPLAY_COPY.beforeBadge;
      title = DISPLAY_COPY.beforeTitle;
    } else if (stType === "after" || (stType === "off" && stateReason === "after_hours")) {
      const afterCopy = getAfterDayOverCopy();
      badge = afterCopy.badge;
      title = afterCopy.title;
    } else if (stType === "holiday" || (stType === "off" && stateReason === "holiday")) {
      badge = DISPLAY_COPY.holidayBadge;
      const hasCalendarTitle = s.variant === "dated_closure" || payload._offlineDayShifted;
      title = (hasCalendarTitle && safeText(s.label)) || DISPLAY_COPY.holidayTitle;
    } else if (stType === "day") {
      badge = "اليوم الدراسي";
      title = safeText(s.label || "اليوم الدراسي");
    } else if (stType === "off") {
      badge = stateBadge || "خارج وقت الدوام";
    }

    const stateSig =
      stType +
      "||" +
      title +
      "||" +
      range +
      "||" +
      safeText(stateFrom) +
      "||" +
      safeText(stateTo) +
      "||" +
      safeText(s.remaining_seconds);

    if (stateSig !== last.stateSig) {
      last.stateSig = stateSig;
      setTextIfChanged(dom.heroTitle, title);
      setTextIfChanged(dom.heroRange, range);
      setTextIfChanged(dom.badgeKind, badge);
    }

    if (dom.nextLabel) {
      const nextSig =
        nextP && (nextFrom || nextTo || nextP.label || nextP.index || nextP.period_index)
          ? safeText(nextP.kind || nextP.type || "") +
            "||" +
            safeText(nextFrom) +
            "||" +
            safeText(nextTo) +
            "||" +
            safeText(nextP.label) +
            "||" +
            safeText(getPeriodIndex(nextP) || "")
          : "none";

      if (nextSig !== last.nextSig) {
        last.nextSig = nextSig;
        renderNextLabel(nextSig === "none" ? null : nextP);
      }
    }

    renderCurrentChips(stType, s, current);
    renderMiniSchedule(payload, baseMs);

    // Apply an already crossed boundary after the snapshot's DOM writes, so
    // a cached period cannot overwrite the new local period on offline boot.
    if (hasActiveCountdown && countdownSeconds === 0 && nextCoreSig && nextCoreSig !== lastZeroHandledCoreSig &&
        isBoundaryReached(rt.activeTargetHM, rt.activeTargetMs, nowMs())) {
      lastZeroHandledCoreSig = nextCoreSig;
      onCountdownZero();
    }

    // Local-time authority: if cached payload lags behind real boundary, correct UI
    // immediately from day_path without any server request.
    try { dayEngineSyncToLocalNow(); } catch (e) {}

    // Smart Sleep/Wake: evaluate whether to enter sleep mode based on new payload.
    try { sleepEvaluate(); } catch (e) {
      if (isDebug()) console.warn("[sleep] evaluate error:", e);
    }
  }

  // ===== Ticker 1s =====
  let tickerId = null;
  let _tickCount = 0; // ✅ عداد لتوزيع العمليات الثقيلة على فترات مختلفة
  function startTicker() {
    if (tickerId) return;
    tickerId = setInterval(() => {
      _tickCount++;
      
      // ✅ CLOCK DRIFT DETECTION: فحص تغييرات التوقيت كل 3 ثوانٍ بدلاً من كل ثانية
      if (_tickCount % 3 === 0) {
        if (detectClockDrift()) {
          requestReSyncIfNeeded();
        }
      }
      
      tickClock();

      // ✅ Keep period/break/before transitions — كل 2 ثانية بدلاً من كل ثانية
      if (_tickCount % 2 === 0) {
        const cached = lastPayloadForFiltering;
        if (cached && cached._offlineCached) {
          const savedDay = (cached.meta && cached.meta.date) || (cached._offlineSavedAt && _localDateKey(cached._offlineSavedAt));
          if (savedDay && savedDay !== _localDateKey()) restoreOfflineBoard();
        }
        try { dayEngineSyncToLocalNow(); } catch (e) {}
      }
      if (_tickCount % 60 === 0 && lastPayloadForFiltering && lastPayloadForFiltering._offlineCached) {
        const cached = lastPayloadForFiltering;
        cached._offlineAgeMs = cached._offlineSavedAt ? Math.max(0, nowMs() - cached._offlineSavedAt) : null;
        renderOfflineMode(cached);
      }

      // Safety net for browsers that suspend exact timers. The dedicated
      // one-shot boundary timer handles the normal path with sub-second timing.
      try { tickBoundaryBell(); } catch (e) {}

      if (hasActiveCountdown && typeof countdownSeconds === "number") {
        const prev = countdownSeconds;
        const tickNowMs = nowMs();
        let boundaryReached = false;

        // إعادة حساب الوقت المتبقي من الساعة المتزامنة مع السيرفر بدل الإنقاص -1
        // هذا يمنع أي انحراف تراكمي من setInterval غير الدقيق
        var recalcOk = false;
        if (rt.activeTargetHM) {
          try {
            var tgtMs = rt.activeTargetMs;
            if (!tgtMs) tgtMs = hmToMs(rt.activeTargetHM, tickNowMs);
            if (tgtMs) {
              rt.activeTargetMs = tgtMs;
              boundaryReached = tickNowMs >= tgtMs;
              var freshRem = Math.floor((tgtMs - tickNowMs) / 1000);
              if (freshRem > -43200 && freshRem < 86400) {
                countdownSeconds = Math.max(0, freshRem);
                recalcOk = true;
              }
            }
          } catch (e) {}
        }
        // Fallback: إنقاص -1 إذا فشل الحساب
        if (!recalcOk) {
          if (countdownSeconds > 0) countdownSeconds -= 1;
        }

        if (prev > 0 && countdownSeconds === 0 && boundaryReached) onCountdownZero();

        // Handle cases where countdown starts at 0 (server rounding/caching) without a local 1->0 transition.
        if (countdownSeconds === 0 && boundaryReached && lastStateCoreSig && lastStateCoreSig !== lastZeroHandledCoreSig) {
          lastZeroHandledCoreSig = lastStateCoreSig;
          onCountdownZero();
        }
      }

      if (dom.countdown) {
        if (hasActiveCountdown && typeof countdownSeconds === "number") {
          const hh = Math.floor(countdownSeconds / 3600);
          const mm = Math.floor((countdownSeconds % 3600) / 60);
          const ss = countdownSeconds % 60;
          
          // عرض HH:MM:SS إذا كان الوقت أكثر من ساعة، وإلا MM:SS
          const timeDisplay = hh > 0 
            ? fmt2(hh) + ":" + fmt2(mm) + ":" + fmt2(ss)
            : fmt2(mm) + ":" + fmt2(ss);
          
          setTextIfChanged(dom.countdown, timeDisplay);
        } else {
          setTextIfChanged(dom.countdown, "--:--");
        }
      }

      if (dom.progressBar) {
        if (progressRange.start && progressRange.end && progressRange.end > progressRange.start) {
          const n = nowMs();
          let pct = ((n - progressRange.start) / (progressRange.end - progressRange.start)) * 100;
          pct = clamp(pct, 0, 100);
          dom.progressBar.style.width = pct.toFixed(1) + "%";
          setRing(pct);
        } else {
          dom.progressBar.style.width = "0%";
          setRing(0);
        }
      }
    }, 1000);
  }

  // ===== Fetch with timeout + ETag/304 =====
  let inflight = null;
  let ctrl = null;
  let inflightStatus = null;
  let ctrlStatus = null;
  // ETag key scoped per token for SaaS multi-tenancy
  function _etagKey() {
    var t = (getToken() || "").toString().trim();
    var base = "display_etag_" + (location.pathname || "/");
    if (t) return base + ":" + encodeURIComponent(t).slice(0, 80);
    return base;
  }

  // Client-side request budget: prevents hammering the server with snapshot requests.
  // Tracks requests in a rolling 60-second window. If over budget, delays the request.
  const _snapshotTimestamps = [];
  const _SNAPSHOT_BUDGET_PER_MIN = 40; // max snapshot requests per 60s window

  function _snapshotBudgetOk() {
    var now = Date.now();
    // Purge entries older than 60s
    while (_snapshotTimestamps.length > 0 && now - _snapshotTimestamps[0] > 60000) {
      _snapshotTimestamps.shift();
    }
    if (_snapshotTimestamps.length >= _SNAPSHOT_BUDGET_PER_MIN) {
      return false;
    }
    _snapshotTimestamps.push(now);
    return true;
  }

  // Device ID (stable per browser/device, scoped per token for SaaS multi-tenancy)
  // تحقق سريع: localStorage.getItem("school_display_device_id_<token>")
  function _deviceIdKey() {
    var t = (getToken() || "").toString().trim();
    if (t) return "school_display_device_id_" + encodeURIComponent(t).slice(0, 80);
    return "school_display_device_id";
  }
  let memDeviceId = "";

  function _consumePairingDeviceId() {
    var hash = "";
    try { hash = (window.location.hash || "").replace(/^#/, ""); } catch (e) {}
    if (!hash) return "";

    var pieces = hash.split("&");
    var paired = "";
    for (var i = 0; i < pieces.length; i += 1) {
      var part = pieces[i].split("=");
      if (part[0] === "pair") {
        try { paired = decodeURIComponent(part.slice(1).join("=")); } catch (e) { paired = ""; }
        break;
      }
    }
    if (!/^[A-Za-z0-9._:-]{16,64}$/.test(paired)) return "";

    try {
      if (window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(null, document.title, window.location.pathname + window.location.search);
      }
    } catch (e) {}
    return paired;
  }

  // migrate legacy global key → scoped key (one-time)
  function _migrateDeviceId() {
    var scopedKey = _deviceIdKey();
    if (scopedKey === "school_display_device_id") return ""; // no token yet
    var paired = _consumePairingDeviceId();
    if (paired) {
      memDeviceId = paired;
      try {
        localStorage.setItem(scopedKey, paired);
        localStorage.removeItem("school_display_pairing_device_id");
      } catch (e) {}
      return paired;
    }
    try {
      var existing = (localStorage.getItem(scopedKey) || "").trim();
      if (existing) return; // already migrated
      var legacy = (localStorage.getItem("school_display_device_id") || "").trim();
      if (legacy) localStorage.setItem(scopedKey, legacy);
    } catch (e) {}
    return "";
  }

  function fallbackDeviceId() {
    // No cookies. Prefer crypto, fall back to a random-ish stable value.
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return window.crypto.randomUUID();
      }
    } catch (e) {}

    try {
      if (window.crypto && typeof window.crypto.getRandomValues === "function") {
        const buf = new Uint8Array(16);
        window.crypto.getRandomValues(buf);
        const hex = Array.from(buf)
          .map((b) => (b < 16 ? "0" : "") + b.toString(16))
          .join("");
        return "d-" + hex;
      }
    } catch (e) {}

    return "d-" + String(Math.random()).slice(2) + "-" + String(Date.now());
  }

  function getOrCreateDeviceId() {
    if (memDeviceId) return memDeviceId;
    try {
      var pairingDeviceId = _migrateDeviceId();
      if (pairingDeviceId) return pairingDeviceId;
      var key = _deviceIdKey();
      const existing = (localStorage.getItem(key) || "").trim();
      if (existing) {
        memDeviceId = existing;
        return memDeviceId;
      }
      const created = fallbackDeviceId();
      localStorage.setItem(key, created);
      memDeviceId = created;
      return memDeviceId;
    } catch (e) {
      // If localStorage is blocked, fall back to in-memory per page load.
      memDeviceId = fallbackDeviceId();
      return memDeviceId;
    }
  }

  function withTimeout(promise, ms, onTimeout) {
    let t = null;
    const timeout = new Promise((_, rej) => {
      t = setTimeout(() => {
        try {
          if (onTimeout) onTimeout();
        } catch (e) {}
        rej(new Error("timeout"));
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (t) clearTimeout(t);
    });
  }

  function _offlineSnapshotKey() {
    const token = getToken() || "display";
    return "display:offline-snapshot:v2:" + token.slice(0, 20);
  }

  function persistOfflineSnapshot(payload) {
    if (IS_PREVIEW || !payload || payload._offlineCached || payload._rateLimited || payload._notModified) return;
    try {
      const savedAt = Date.now();
      const snapshotDate = payload.meta && payload.meta.date;
      localStorage.setItem(
        _offlineSnapshotKey(),
        JSON.stringify({savedAt: savedAt, dayKey: snapshotDate || _localDateKey(savedAt), payload: payload})
      );
    } catch (e) {} // Keep the previous saved copy when storage is full.
  }

  let lastOfflineMediaSignature = "";

  function _offlineMediaUrl(raw) {
    const resolved = resolveImageURL(raw);
    if (!resolved || /^data:|^blob:/i.test(resolved)) return "";
    try {
      const parsed = new URL(resolved, window.location.origin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      return parsed.href;
    } catch (e) {
      return "";
    }
  }

  /** Collect every media resource referenced by the saved board payload. */
  function collectOfflineMediaUrls(payload) {
    const urls = [];
    const seen = Object.create(null);
    const add = function (raw) {
      const url = _offlineMediaUrl(raw);
      if (!url || seen[url] || urls.length >= 48) return;
      seen[url] = 1;
      urls.push(url);
    };

    const settings = (payload && payload.settings) || {};
    add(screenSetting("screenLogoUrl", ""));
    add(settings.logo_url);
    add(payload && payload.logo_url);
    add(cfg.BELL_SOUND_URL || "/static/sounds/bell.mp3");

    const excellence = Array.isArray(payload && payload.excellence)
      ? payload.excellence
      : ((payload && payload.excellence && payload.excellence.items) || []);
    for (let i = 0; i < excellence.length; i++) {
      const item = excellence[i] || {};
      const student = item.student || {};
      const teacher = item.teacher || {};
      add(item.image_src || item.photo_url || item.image_url || item.photo || item.image || item.avatar);
      add(student.photo_url || student.image_url || student.photo || student.image);
      add(teacher.photo_url || teacher.image_url || teacher.photo || teacher.image);
    }
    return urls;
  }

  /**
   * Ask the Service Worker to download the complete day's media while the
   * network is healthy. This covers images that have not rotated into view yet
   * and a full bell file that can later satisfy an offline byte-range request.
   */
  function warmOfflineMedia(payload) {
    if (IS_PREVIEW || !payload || payload._offlineCached || !("serviceWorker" in navigator)) return;
    const urls = collectOfflineMediaUrls(payload);
    if (!urls.length) return;
    const signature = JSON.stringify(urls);
    if (signature === lastOfflineMediaSignature) return;

    navigator.serviceWorker.ready.then(function (registration) {
      const worker = navigator.serviceWorker.controller || registration.active;
      if (!worker) return;
      worker.postMessage({ type: "CACHE_DISPLAY_MEDIA", urls: urls });
      lastOfflineMediaSignature = signature;
    }).catch(function () {});
  }

  // ===== Offline resilience =================================================
  // النسخة المحفوظة تُبقي الشاشة تعمل بلا إنترنت، لكن الثقة بها تتناقص مع
  // الوقت. القاعدة: نعرض ما نعرف أنه ما زال صحيحًا، ونُسقط ما لا نستطيع
  // التحقق منه — شاشة تقول "بانتظار الاتصال" أفضل من شاشة تعرض جدول الأمس
  // بثقة كاملة.
  // ==========================================================================

  // أقل من هذا العمر لا يستحق إزعاجًا بصريًا: الانقطاعات القصيرة طبيعية.
  const OFFLINE_QUIET_MS = 15 * 60 * 1000;

  function _offlineWallClock(ms) {
    const value = typeof ms === "number" ? ms : nowMs();
    const hasServerOffset = serverTzOffsetMin !== null && isFinite(Number(serverTzOffsetMin));
    return {
      date: new Date(value + (hasServerOffset ? Number(serverTzOffsetMin) * 60 * 1000 : 0)),
      utc: hasServerOffset,
    };
  }

  function _localDateKey(ms) {
    const wall = _offlineWallClock(ms);
    const d = wall.date;
    const pad = (n) => (n < 10 ? "0" + n : String(n));
    const year = wall.utc ? d.getUTCFullYear() : d.getFullYear();
    const month = wall.utc ? d.getUTCMonth() : d.getMonth();
    const day = wall.utc ? d.getUTCDate() : d.getDate();
    return year + "-" + pad(month + 1) + "-" + pad(day);
  }

  /** ترقيم قاعدة البيانات لليوم: الاثنين=1 .. الأحد=7 */
  function _dbWeekday(ms) {
    const wall = _offlineWallClock(ms);
    const jsDay = wall.utc ? wall.date.getUTCDay() : wall.date.getDay(); // الأحد=0
    return jsDay === 0 ? 7 : jsDay;
  }

  function _offlineDayStartMs(ms) {
    const base = typeof ms === "number" ? ms : nowMs();
    const serverStart = _serverDayStartMsForBase(base);
    if (serverStart && isFinite(Number(serverStart))) return Number(serverStart);
    const d = new Date(base);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  }

  function _offlineMinuteOfDay(hm) {
    const parts = String(hm || "").split(":");
    if (parts.length < 2) return null;
    const hour = parseInt(parts[0], 10);
    const minute = parseInt(parts[1], 10);
    if (!isFinite(hour) || !isFinite(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return null;
    }
    return hour * 60 + minute;
  }

  function _offlinePlanBounds(plan, dayStartMs) {
    if (!Array.isArray(plan) || !plan.length || !isFinite(Number(dayStartMs))) return null;
    let firstMinute = null;
    let lastMinute = null;
    for (let i = 0; i < plan.length; i++) {
      const block = plan[i] || {};
      const fromMinute = _offlineMinuteOfDay(block.from);
      const toMinute = _offlineMinuteOfDay(block.to);
      if (fromMinute === null || toMinute === null || toMinute <= fromMinute) continue;
      if (firstMinute === null || fromMinute < firstMinute) firstMinute = fromMinute;
      if (lastMinute === null || toMinute > lastMinute) lastMinute = toMinute;
    }
    if (firstMinute === null || lastMinute === null) return null;
    const firstMs = Number(dayStartMs) + firstMinute * 60 * 1000;
    const lastMs = Number(dayStartMs) + lastMinute * 60 * 1000;
    return {
      firstMs: firstMs,
      lastMs: lastMs,
      activeStartMs: firstMs - 30 * 60 * 1000,
      activeEndMs: lastMs + 15 * 60 * 1000,
    };
  }

  function _offlineCalendarForDate(calendar, dateKey) {
    if (!calendar || Number(calendar.version) !== 1) return null;
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    const start = String(calendar.valid_from || "");
    const end = String(calendar.valid_through || "");
    if (!isoDate.test(dateKey) || !isoDate.test(start) || !isoDate.test(end) || dateKey < start || dateKey > end) return null;
    const closures = calendar.closed_dates;
    if (!closures || typeof closures !== "object" || Array.isArray(closures)) return null;
    // The backend ends this window before DST changes. A cached offset from
    // another timezone/window must not reconstruct wall-clock period times.
    if (serverTzOffsetMin === null || !isFinite(Number(serverTzOffsetMin)) ||
        typeof calendar.utc_offset_minutes !== "number" || !isFinite(calendar.utc_offset_minutes) ||
        Number(calendar.utc_offset_minutes) !== Number(serverTzOffsetMin)) return null;
    return calendar;
  }

  function _offlineNextSchoolDay(weekPlan, currentDayStartMs, calendar) {
    if (!weekPlan || typeof weekPlan !== "object") return null;
    const dayMs = 24 * 60 * 60 * 1000;
    for (let daysAhead = 1; daysAhead <= 20; daysAhead++) {
      // Calendar validity guarantees a constant school offset in this range.
      const candidateStart = Number(currentDayStartMs) + daysAhead * dayMs;
      const candidateMidday = candidateStart + 12 * 60 * 60 * 1000;
      const dateKey = _localDateKey(candidateMidday);
      const knownCalendar = _offlineCalendarForDate(calendar, dateKey);
      if (!knownCalendar) return null;
      if (Object.prototype.hasOwnProperty.call(knownCalendar.closed_dates, dateKey)) continue;
      const weekday = _dbWeekday(candidateMidday);
      const plan = weekPlan[String(weekday)];
      // Missing weekday data cannot establish which later day is *next*.
      if (!Array.isArray(plan)) return null;
      const bounds = _offlinePlanBounds(plan, candidateStart);
      if (!plan.length) continue;
      if (!bounds) return null;
      return {
        date: dateKey,
        weekday: weekday,
        days_ahead: daysAhead,
        first_start: new Date(bounds.firstMs).toISOString(),
        last_end: new Date(bounds.lastMs).toISOString(),
        active_start: new Date(bounds.activeStartMs).toISOString(),
        active_end: new Date(bounds.activeEndMs).toISOString(),
      };
    }
    return null;
  }

  /**
   * تكييف نسخة محفوظة عبرت منتصف الليل مع اليوم الحالي.
   *
   * جدول اليوم الجديد يُستبدل من `meta.week_plan` (أوقات محلية مستقلة عن
   * التاريخ)، ويُسقط كل محتوى مرتبط بيوم بعينه لأنه لم يعد قابلًا للتحقق:
   * حصص الانتظار والإشراف وفصول الحصة الجارية تخص يوم أمس، لا اليوم.
   */
  function _rehydrateForNewDay(payload) {
    const weekPlan = (payload.meta && payload.meta.week_plan) || null;
    const now = nowMs();
    const todayKey = _localDateKey(now);
    const calendar = _offlineCalendarForDate(payload.meta && payload.meta.offline_calendar, todayKey);
    const isClosed = !!(calendar && Object.prototype.hasOwnProperty.call(calendar.closed_dates, todayKey));
    const todayPlan = calendar ? (isClosed ? [] : (weekPlan && weekPlan[String(_dbWeekday(now))])) : null;
    const todayStart = _offlineDayStartMs(now);
    const todayBounds = _offlinePlanBounds(todayPlan, todayStart);
    const nextSchoolDay = _offlineNextSchoolDay(weekPlan, todayStart, calendar);

    payload._offlineDayShifted = true;
    payload._offlineHasDayPlan = Array.isArray(todayPlan) && (!todayPlan.length || !!todayBounds);
    payload.day_path = payload._offlineHasDayPlan ? todayPlan.slice() : [];

    // The cached payload's meta belongs to yesterday. Rebuild every field the
    // sleep/wake engine consumes; leaving even one old active-window timestamp
    // can put a real school day back to sleep until the next network retry.
    const meta = payload.meta && typeof payload.meta === "object" ? payload.meta : {};
    payload.meta = meta;
    meta.date = todayKey;
    meta.weekday = _dbWeekday(now);
    meta.next_school_day = nextSchoolDay;

    if (!payload._offlineHasDayPlan) {
      meta.is_school_day = true;
      meta.is_active_window = false;
      meta.active_window = null;
      // Unknown plans stay awake and retry gently instead of sleeping forever.
      meta.next_wake_at = new Date(now + 5 * 60 * 1000).toISOString();
    } else if (!payload.day_path.length || !todayBounds) {
      meta.is_school_day = false;
      meta.is_active_window = false;
      meta.active_window = null;
      meta.next_wake_at = nextSchoolDay ? nextSchoolDay.active_start : new Date(now + 15 * 60 * 1000).toISOString();
    } else {
      meta.is_school_day = true;
      meta.is_active_window = now >= todayBounds.activeStartMs && now <= todayBounds.activeEndMs;
      meta.active_window = {
        start: new Date(todayBounds.activeStartMs).toISOString(),
        end: new Date(todayBounds.activeEndMs).toISOString(),
      };
      if (now < todayBounds.activeStartMs) {
        meta.next_wake_at = new Date(todayBounds.activeStartMs).toISOString();
      } else if (now > todayBounds.activeEndMs) {
        meta.next_wake_at = nextSchoolDay ? nextSchoolDay.active_start : new Date(now + 15 * 60 * 1000).toISOString();
      } else {
        meta.next_wake_at = null;
      }
    }

    if (serverTzOffsetMin !== null && isFinite(Number(serverTzOffsetMin))) {
      applyServerCalendar(todayKey, Number(serverTzOffsetMin));
    }

    // محتوى اليوم السابق: إسقاطه أصدق من عرضه.
    payload.period_classes = [];
    payload.period_classes_map = {};
    payload.standby = { items: [] };
    payload.duty = { items: [] };
    // Honor-board entries are selected for a particular date by the server.
    payload.excellence = [];
    payload.current_period = null;
    payload.next_period = null;

    // Rebuild this day's engine; no dates or boundary timers survive midnight.
    if (payload.day_path.length) {
      _dayEngine.lastDayKey = "";
    } else {
      dayEngineClear();
    }

    // التاريخ يُعاد حسابه من الساعة المحلية. مسح الذاكرة المؤقتة ضروري: بدونه
    // يظل `tickClock` يعرض تاريخ الأمس المحفوظ حتى لو أفرغنا الحمولة.
    payload.date_info = null;
    cachedDateInfo = null;

    // ثلاث حالات مختلفة، ولكل واحدة رسالتها الصادقة:
    const settings = payload.settings || {};
    if (!payload._offlineHasDayPlan) {
      // Missing/expired calendar or legacy payload: a weekday plan alone
      // cannot rule out a dated closure. Keep retrying for an online snapshot.
      payload.state = {
        type: "off",
        reason: "offline_unknown_day",
        label: "بانتظار الاتصال لتحديث جدول اليوم",
        badge: "غير متصلة",
      };
    } else if (!payload.day_path.length || !todayBounds) {
      // A dated closure overrides the normal weekly school timetable.
      payload.state = {
        type: "off",
        reason: "holiday",
        label: safeText((isClosed && calendar.closed_dates[todayKey]) ||
          (calendar && calendar.default_holiday_title) || settings.display_holiday_title || "") || "إجازة",
        badge: safeText(settings.display_holiday_badge || "") || "إجازة",
      };
    } else if (now < todayBounds.activeStartMs) {
      payload.state = {
        type: "off",
        reason: "before_hours",
        label: safeText(settings.display_before_title || "") || "استعدوا لبداية يوم دراسي جميل",
        badge: safeText(settings.display_before_badge || "") || "أهلا بكم",
      };
    } else if (now > todayBounds.activeEndMs) {
      payload.state = {
        type: "after",
        reason: "after_hours",
        label: safeText(settings.display_after_title || "") || "أحسنتم اليوم، ونلقاكم غدا بإذن الله",
        badge: safeText(settings.display_after_badge || "") || "أحسنتم",
      };
    } else {
      // يوم دراسي معروف → المحرك المحلي يتولى حساب الحالة من الجدول.
      payload.state = { type: "off", reason: "offline_recomputed" };
    }
    return payload;
  }

  function loadOfflineSnapshot() {
    if (IS_PREVIEW) return null;
    try {
      const raw = localStorage.getItem(_offlineSnapshotKey());
      if (!raw) return null;
      const stored = JSON.parse(raw);
      if (!stored || !stored.payload) return null;

      const payload = stored.payload;
      const savedAt = Number(stored.savedAt) || 0;

      // Learn only the school's timezone from the cached timestamp. The
      // absolute timestamp itself is stale and must never become clock truth.
      try {
        const cachedOffset = _parseTzOffsetMinFromIso(payload.now);
        if (cachedOffset !== null) applyServerCalendar(_localDateKey(), cachedOffset);
      } catch (e) {}

      payload._offlineCached = true;
      payload._offlineSavedAt = savedAt || null;
      payload._offlineAgeMs = savedAt ? Math.max(0, nowMs() - savedAt) : null;

      const savedDayKey = String((payload.meta && payload.meta.date) || stored.dayKey || (savedAt ? _localDateKey(savedAt) : ""));
      if (savedDayKey && savedDayKey !== _localDateKey()) {
        return _rehydrateForNewDay(payload);
      }
      payload._offlineDayShifted = false;
      return payload;
    } catch (e) {
      return null;
    }
  }

  function restoreOfflineBoard() {
    if (isBlocked || isTerminalBlockedMode()) return false;
    const saved = loadOfflineSnapshot();
    if (!saved) return false;
    renderState(saved);
    renderAnnouncements(saved.announcements || []);
    renderFeaturedPanel(saved);
    renderPeriodLists(saved);
    scheduleFit(0);
    return true;
  }

  async function safeFetchSnapshot(opts) {
    opts = opts || {};
    if (isBlocked && !isTerminalBlockedMode()) return null;
    if (isTerminalBlockedMode()) {
      _log("snapshot_blocked_due_to_binding_loss", _logContext({
        sourcePath: "safeFetchSnapshot_preflight",
      }));
      return null;
    }
    if (inflight && !opts.force) return inflight;

    // Client-side budget guard: prevent exceeding server anti-loop limits.
    if (!_snapshotBudgetOk()) {
      if (isDebug()) setDebugText("snapshot skipped (client budget) | " + new Date().toLocaleTimeString());
      return { _rateLimited: true };
    }

    const token = getToken();
    const baseUrl = resolveSnapshotUrl();

    const u = applyPreviewParam(new URL(baseUrl, window.location.origin));
    // Always provide a stable device identifier.
    // Some CDNs/proxies may strip non-standard request headers, so also include it in the query.
    const deviceId = getOrCreateDeviceId();
    u.searchParams.set("dk", deviceId);

    // Versioned cache key: ensure CDNs (or misconfigured cache rules) do not keep serving
    // an older snapshot across revisions. This is NOT a random cache-buster; it changes only
    // when the school's revision changes.
    try {
      u.searchParams.set("rev", String(rt.scheduleRevision || 0));
    } catch (e) {}

    // Production-safe transition refresh: used at countdown==0 to force a fresh snapshot build
    // without requiring `?nocache=1` (which is intentionally blocked in production).
    // Server-side is expected to apply stampede protection (shared lock/wait).
    if (opts.transition) {
      try {
        u.searchParams.set("transition", "1");
      } catch (e) {}
    }

    // IMPORTANT (Production): never add cache-busting params to snapshot requests.
    // Allow it only in explicit debug mode (?debug=1).
    if (isDebug()) {
      // Cache-busting is *opt-in* even in debug mode: require `?nocache=1` explicitly.
      // This prevents accidental `?debug=1` deployments from spamming the snapshot API.
      let pageNoCache = false;
      try {
        const qs = new URLSearchParams(window.location.search);
        pageNoCache = (qs.get("nocache") || "").trim() === "1";
        if (pageNoCache) u.searchParams.set("nocache", "1");
      } catch (e) {}

      if (opts.bypassServerCache && pageNoCache) {
        u.searchParams.set("nocache", "1");
        u.searchParams.set("_t", String(Date.now()));
        u.searchParams.set("_cb", String(Date.now()));
      }
    }

    // Old TV browser fix (Tizen ≤3 / WebOS ≤3 / generic SmartTV / school proxies):
    // `cache: "no-store"` and the `If-None-Match` opt-out alone do NOT defeat
    // intermediate caches reliably. When we explicitly bypass ETag (force_refresh,
    // WS push, transition, cold load) we MUST also vary the URL so any cached
    // 200 response is bypassed. We use `_ts` (mirroring /status) which is bounded
    // because it only fires on bypassEtag — not on every poll — so rate-limiting
    // (token+device based) is unaffected.
    if (opts.bypassEtag) {
      try {
        u.searchParams.set("_ts", String(Date.now()));
      } catch (e) {}
    }

    if (ctrl) {
      try {
        ctrl.abort();
      } catch (e) {}
    }
    ctrl = window.AbortController ? new AbortController() : null;

    const headers = applyPreviewHeaders({
      Accept: "application/json",
      "X-Display-Token": token || "",
      "X-Display-Device": deviceId,
      // HTTP/1.0 caches and many TV browsers honor Pragma over Cache-Control.
      "Pragma": "no-cache",
      "Cache-Control": "no-cache, no-store, max-age=0",
    });

    if (!opts.bypassEtag) {
      try {
        // Important: on a cold page load, we may not have any in-memory payload yet.
        // If we send If-None-Match and get 304, the UI can get stuck showing "جاري التحميل".
        // So only enable 304 optimization after we've rendered at least one payload.
        const canUse304 = !!lastPayloadForFiltering;
        if (canUse304) {
          const prev = localStorage.getItem(_etagKey()) || "";
          if (prev) headers["If-None-Match"] = prev;
        }
      } catch (e) {}
    } else {
      try {
        localStorage.removeItem(_etagKey());
      } catch (e) {}
    }

    const fetchPromise = fetch(u.toString(), {
      method: "GET",
      headers,
      cache: "no-store",
      // TVs remain cookie-free. A dashboard preview needs the manager's
      // same-origin session so the server can authorise its read-only access.
      credentials: IS_PREVIEW ? "same-origin" : "omit",
      signal: ctrl ? ctrl.signal : undefined,
    }).then(async (r) => {
      if (isTerminalBlockedMode()) {
        _log("snapshot_blocked_due_to_binding_loss", _logContext({
          sourcePath: "safeFetchSnapshot_response",
          status: r.status,
        }));
        return null;
      }
      // Server clock sync: works even when response body is cached or 304.
      try {
        const h = r.headers.get("X-Server-Time-MS");
        if (h) applyServerNowMs(h, "header");
      } catch (e) {}

      // Reload the screen's layout if its subscription features changed.
      const featurePolicy = r.headers.get("X-Display-Feature-Policy");
      if (featurePolicy && featurePolicy !== screenSetting("displayFeaturePolicy", "-")) {
        window.location.reload();
        return null;
      }

      if (r.status === 304) return { _notModified: true };

      if (r.status === 429) {
        // Rate-limited: don't hammer the server with fast retries.
        return { _rateLimited: true };
      }

      if (!r.ok) {
        // Diagnostics: log status + response body (if possible)
        let raw = "";
        try {
          raw = await r.text();
        } catch (e) {
          raw = "";
        }
        if (raw) {
          console.warn("[snapshot] HTTP", r.status, raw);
        } else {
          console.warn("[snapshot] HTTP", r.status);
        }

        let body = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch (e) {
          body = null;
        }

        if (r.status === 402 || (body && body.error === "school_suspended")) {
          window.location.reload();
          return null;
        }
        var bindingInfo = isBindingConflictResponse(r, body, raw, "snapshot");
        if (bindingInfo.matched) {
          enterBindingLostState("snapshot_binding_conflict", {
            sourcePath: "snapshot",
            status: r.status,
            classification: bindingInfo.classification,
            code: bindingInfo.code,
            message: bindingInfo.message || raw,
            text: bindingInfo.text,
          });
          return null;
        }

        // 403 عادة تعني: الشاشة مرتبطة بجهاز آخر أو لا يوجد معرف جهاز
        if (r.status === 403) {
          const err = body && (body.error || body.code || body.detail);
          const msg = body && (body.message || body.detail);

          if (err === "screen_bound") {
            showBlocker(
              "هذه الشاشة مفعّلة على جهاز آخر",
              msg || "حرصًا على استقرار العرض وحماية بيانات المدرسة، يمكن تشغيل كل شاشة عرض على جهاز واحد فقط في الوقت نفسه.",
              "binding"
            );
            stopPolling();
            return null;
          }

          if (err === "missing_device_id" || err === "device_required") {
            showBlocker(
              "تعذر تعريف الجهاز",
              msg || "أعد فتح رابط الشاشة من المتصفح ثم انتظر ثوانٍ ليتم تفعيل العرض.",
              "device"
            );
            stopPolling();
            return null;
          }

          if (err === "device_mismatch") {
            showBlocker(
              "هذه الشاشة مفعّلة على جهاز آخر",
              msg || "هذه الشاشة تعمل حاليًا على الجهاز المرتبط بها. لفك الارتباط وتفعيلها هنا، استخدم لوحة التحكم.",
              "binding"
            );
            stopPolling();
            return null;
          }

          // 403 أخرى
          showBlocker(
            "لا يمكن عرض الشاشة",
            msg || "تم رفض الوصول. تحقق من الرابط أو راجع إدارة النظام.",
            "access"
          );
          stopPolling();
          return null;
        }

        // Non-403 errors: do not crash; keep polling.
        // If body is JSON with detail, include it in the error message.
        let msg = "";
        try {
          const obj = raw ? JSON.parse(raw) : null;
          msg = obj && (obj.detail || obj.message) ? String(obj.detail || obj.message) : "";
        } catch (e) {}

        throw new Error("HTTP " + r.status + (msg ? " | " + msg : ""));
      }

      const et = r.headers && r.headers.get ? (r.headers.get("ETag") || "") : "";
      if (et) {
        try {
          localStorage.setItem(_etagKey(), et);
        } catch (e) {}
      }

      var payload = await r.json();
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("invalid_snapshot");
      if (isTerminalBlockedMode()) {
        _log("snapshot_blocked_due_to_binding_loss", _logContext({
          sourcePath: "safeFetchSnapshot_payload",
        }));
        return null;
      }
      persistOfflineSnapshot(payload);
      warmOfflineMedia(payload);
      return payload;
    });

    // Dynamic timeout: 15s for first load, 9s for subsequent refreshes
    // First load may need more time for cache building
    const timeoutMs = lastPayloadForFiltering ? 9000 : 15000;
    
    inflight = withTimeout(fetchPromise, timeoutMs, () => {
      if (ctrl) {
        try {
          ctrl.abort();
        } catch (e) {}
      }
    })
      .catch((e) => {
        if (isTerminalBlockedMode()) return null;
        const cachedPayload = loadOfflineSnapshot();
        if (cachedPayload) {
          if (isDebug()) setDebugText("offline snapshot | " + (e && e.message ? e.message : String(e)));
          return cachedPayload;
        }
        renderAlert("تعذر جلب البيانات", "لا توجد نسخة محفوظة بعد. تحقق من اتصال الإنترنت.");
        ensureDebugOverlay();
        if (isDebug()) setDebugText("fetch error: " + (e && e.message ? e.message : String(e)));
        return null;
      })
      .finally(() => {
        inflight = null;
      });

    return await inflight;
  }

  async function safeFetchStatus(opts) {
    opts = opts || {};
    if (isBlocked && !isTerminalBlockedMode()) return { fetch_required: false, _blocked: true };
    if (isTerminalBlockedMode()) {
      _log("poll_blocked_due_to_binding_loss", _logContext({
        sourcePath: "safeFetchStatus_preflight",
      }));
      return { fetch_required: false, _blocked: true };
    }
    if (inflightStatus && !opts.force) return inflightStatus;

    const token = getToken();
    const baseUrl = resolveStatusUrl();

    const u = applyPreviewParam(new URL(baseUrl, window.location.origin));
    // Keep device id consistent across endpoints (useful for server-side binding/diagnostics).
    const deviceId = getOrCreateDeviceId();
    u.searchParams.set("dk", deviceId);

    // Source of truth: numeric revision comparison.
    u.searchParams.set("v", String(rt.scheduleRevision || 0));

    // Defensive: /status must never be cached.
    // If a CDN cache rule accidentally includes /api/display/status/*, this guarantees each poll
    // is unique and reaches origin.
    try {
      u.searchParams.set("_ts", String(Date.now()));
    } catch (e) {}

    if (ctrlStatus) {
      try {
        ctrlStatus.abort();
      } catch (e) {}
    }
    ctrlStatus = window.AbortController ? new AbortController() : null;

    const headers = applyPreviewHeaders({
      Accept: "application/json",
      "X-Display-Token": token || "",
      "X-Display-Device": deviceId,
      "X-Display-Fallback": rt.wsConnected ? "0" : "1",
      // TV/proxy cache hardening (Tizen ≤3, WebOS ≤3, school proxies).
      "Pragma": "no-cache",
      "Cache-Control": "no-cache, no-store, max-age=0",
    });

    // Intentionally do NOT send If-None-Match for /status.

    const fetchPromise = fetch(u.toString(), {
      method: "GET",
      headers,
      cache: "no-store",
      credentials: IS_PREVIEW ? "same-origin" : "omit",
      signal: ctrlStatus ? ctrlStatus.signal : undefined,
    }).then(async (r) => {
      if (isTerminalBlockedMode()) {
        _log("poll_blocked_due_to_binding_loss", _logContext({
          sourcePath: "safeFetchStatus_response",
          status: r.status,
        }));
        return { fetch_required: false, _blocked: true };
      }
      // Server clock sync: keep countdown/clock aligned even when we only poll /status.
      try {
        const h = r.headers.get("X-Server-Time-MS");
        if (h) applyServerNowMs(h, "header");
      } catch (e) {}

      if (r.status === 304) {
        const needsNewDay = markConnectivityRestored("status_304");
        // If server provides revision in headers, learn it even on 304.
        try {
          const revH = r.headers.get("X-Schedule-Revision");
          if (revH) {
            const n = parseInt(String(revH), 10);
            if (!isNaN(n) && n >= 0) {
              rt.scheduleRevision = n;
              try {
                localStorage.setItem(revStorageKey(), String(n));
              } catch (e) {}
            }
          }
        } catch (e) {}
        return needsNewDay ? { fetch_required: true } : { _notModified: true };
      }

      if (!r.ok) {
        var raw = "";
        try {
          raw = await r.text();
        } catch (e) {
          raw = "";
        }
        var bodyErr = null;
        try {
          bodyErr = raw ? JSON.parse(raw) : null;
        } catch (e) {
          bodyErr = null;
        }

        if (r.status === 402 || (bodyErr && bodyErr.error === "school_suspended")) {
          window.location.reload();
          return { fetch_required: false, _blocked: true };
        }
        var bindingInfo = isBindingConflictResponse(r, bodyErr, raw, "status");
        if (bindingInfo.matched) {
          enterBindingLostState("status_binding_conflict", {
            sourcePath: "status",
            status: r.status,
            classification: bindingInfo.classification,
            code: bindingInfo.code,
            message: bindingInfo.message || raw,
            text: bindingInfo.text,
          });
          return { fetch_required: false, _blocked: true };
        }

        // Non-binding status errors: fall back to snapshot.
        return { fetch_required: true };
      }

      const needsNewDay = markConnectivityRestored("status_ok");

      const body = await r.json().catch(() => null);
      if (isTerminalBlockedMode()) {
        _log("poll_blocked_due_to_binding_loss", _logContext({
          sourcePath: "safeFetchStatus_payload",
        }));
        return { fetch_required: false, _blocked: true };
      }

      var okBindingInfo = isBindingConflictResponse(r, body, "", "status_payload");
      if (okBindingInfo.matched) {
        enterBindingLostState("status_payload_binding_conflict", {
          sourcePath: "status_payload",
          status: r.status,
          classification: okBindingInfo.classification,
          code: okBindingInfo.code,
          message: okBindingInfo.message,
          text: okBindingInfo.text,
        });
        return { fetch_required: false, _blocked: true };
      }

      // Prefer header revision if present (authoritative even if body is missing).
      try {
        const revH = r.headers.get("X-Schedule-Revision");
        if (revH) {
          const n = parseInt(String(revH), 10);
          if (!isNaN(n) && n >= 0) {
            rt.scheduleRevision = n;
            try {
              localStorage.setItem(revStorageKey(), String(n));
            } catch (e) {}
          }
        }
      } catch (e) {}

      // Keep local revision in sync if server provides it.
      if (body && typeof body === "object" && typeof body.schedule_revision !== "undefined") {
        const n = parseInt(String(body.schedule_revision), 10);
        if (!isNaN(n) && n >= 0) {
          rt.scheduleRevision = n;
          try {
            localStorage.setItem(revStorageKey(), String(n));
          } catch (e) {}
        }
      }

      if (needsNewDay) return Object.assign({}, body, { fetch_required: true });
      return body || { fetch_required: true };
    });

    inflightStatus = withTimeout(fetchPromise, 6000, () => {
      if (ctrlStatus) {
        try {
          ctrlStatus.abort();
        } catch (e) {}
      }
    })
      .catch(() => {
        if (isTerminalBlockedMode()) {
          return { fetch_required: false, _blocked: true };
        }
        // Silent fallback.
        return { fetch_required: true };
      })
      .finally(() => {
        inflightStatus = null;
      });

    return await inflightStatus;
  }

  // ===== Refresh loop =====
  let failStreak = 0;
  let isFetching = false;

  // Page Visibility reliability tracking:
  // Some embedded/TV browsers can misreport `document.hidden=true` even while displayed.
  // If we pause polling based on a false hidden state, the screen may never update.
  const vis = {
    sawChange: false,
    everVisible: false,
  };
  try {
    vis.everVisible = !document.hidden;
    document.addEventListener(
      "visibilitychange",
      () => {
        vis.sawChange = true;
        if (!document.hidden) vis.everVisible = true;
      },
      listenerOpts({ passive: true })
    );
  } catch (e) {}

  function shouldPauseWhenHidden() {
    // Override switches (useful for TVs/embedded browsers that misreport visibility):
    // - ?nopause=1  -> never pause polling
    // - ?pause=1    -> always allow pausing when hidden
    try {
      const qs = new URLSearchParams(window.location.search);
      const noPause = (qs.get("nopause") || "").trim();
      if (noPause === "1" || noPause.toLowerCase() === "true" || noPause.toLowerCase() === "yes") return false;
      const forcePause = (qs.get("pause") || "").trim();
      if (forcePause === "1" || forcePause.toLowerCase() === "true" || forcePause.toLowerCase() === "yes") return true;
    } catch (e) {}

    // Many embedded/TV browsers misreport Page Visibility as hidden even while displayed.
    // In those cases, pausing polling makes the screen appear "خامله" and prevents wake-up.
    const ua = (navigator && navigator.userAgent) ? String(navigator.userAgent) : "";
    const isTvUa = /SmartTV|NetCast|Web0S|webOS|Tizen|HbbTV|Viera|BRAVIA|Roku|MiTV|Android TV|AFTB|AFTS|CrKey/i.test(ua);

    // Extra safety: only pause if we've observed a real visibility transition.
    // If `document.hidden` is stuck true and no events fire, treat it as unreliable.
    try {
      if (document.hidden && !vis.sawChange) return false;
    } catch (e) {}

    return !isTvUa;
  }

  function scheduleNext(sec, forceReason) {
    var mode = rt.mode;

    if (isBlocked && !isTerminalBlockedMode()) return;

    if (isTerminalBlockedMode()) {
      if (forceReason) {
        _log("force_reason_blocked_due_to_binding_loss", _logContext({
          sourcePath: "scheduleNext",
          forceReason: forceReason,
        }));
      }
      _log("poll_blocked_due_to_binding_loss", _logContext({
        sourcePath: "scheduleNext",
        delaySec: Math.max(0.2, Number(sec) || 0),
      }));
      return;
    }

    // --- forceReason allowlist enforcement ---
    if (forceReason && !_isAllowedForceReason(forceReason)) {
      _log("force_reason_rejected", { reason: forceReason, mode: mode });
      forceReason = null; // downgrade to unforced — mode gate will apply
    }
    if (forceReason) {
      _log("force_reason_used", { reason: forceReason, mode: mode });
    }

    // --- Mode gates (bypassed when forceReason is truthy) ---
    if (!forceReason) {
      // sleeping: never poll (wake system handles)
      if (mode === "sleeping" && !!lastPayloadForFiltering) {
        _log("poll_blocked", { reason: "sleeping", mode: mode });
        return;
      }
      // ws-live: redirect to heartbeat, no poll
      if (mode === "ws-live") {
        _log("poll_blocked_in_ws_live", { sec: sec, mode: mode });
        _ensureWsHeartbeat("poll_redirect");
        return;
      }
    }

    var delaySec = Math.max(0.2, sec);
    setNamedTimer("poll", refreshLoop, delaySec * 1000, "poll_" + (forceReason || "loop"));
    _log("poll_scheduled", {
      delaySec: Math.round(delaySec * 10) / 10,
      mode: mode,
      forced: !!forceReason,
      forceReason: forceReason || null,
      wsConnected: rt.wsConnected,
      fallbackLevel: rt.fallbackLevel,
    });
  }

  async function refreshLoop() {
    if (isBlocked && !isTerminalBlockedMode()) return;
    if (isTerminalBlockedMode()) {
      _log("poll_blocked_due_to_binding_loss", _logContext({
        sourcePath: "refreshLoop_preflight",
      }));
      return;
    }
    if (isFetching) return; // Prevent overlapping loops

    // Mode-based gate: sleeping displays do not poll.
    // Wake-up timer or WS invalidate will resume.
    if (rt.mode === "sleeping" && !!lastPayloadForFiltering) {
      _log("poll_skipped", { reason: "sleeping", sleepReason: rt.sleepReason });
      return; // no scheduleNext — wake-up system handles resumption
    }

    // Defense-in-depth: if poll fires in ws-live without a forced fetch pending,
    // redirect to heartbeat and bail — prevents residual timers from polling.
    if (rt.mode === "ws-live" && !rt.forceFetchSnapshot) {
      _log("poll_skipped", { reason: "ws_live_guard", mode: rt.mode });
      _ensureWsHeartbeat("poll_guard");
      return;
    }

    // Never skip the very first snapshot fetch because that can leave the UI blank.
    // Also, only pause when hidden on browsers that reliably support it.
    if (document.hidden && !!lastPayloadForFiltering && shouldPauseWhenHidden()) {
      scheduleNext(basePollEverySec());
      return;
    }

    const invalidateGenAtStart = Number(rt.invalidateGeneration) || 0;
    let consumingForcedRefresh = false;
    let renderedSuccessfully = false;
    isFetching = true;
    let snap = null;

    try {
      // Status-first polling: ask the cheap endpoint first, and only fetch snapshot when needed.
      // Initial load still fetches snapshot directly.
      if (!lastPayloadForFiltering) {
        // Critical: on first load, always fetch a full body.
        // If we send If-None-Match and get 304 while we have no payload in memory,
        // the UI can remain stuck on the loading state.
        snap = await safeFetchSnapshot({ bypassEtag: true });
      } else {
        const inTrans = nowMs() < (Number(rt.transitionUntilTs) || 0);
        if (inTrans) {
          // Cross boundary reliably: revision may not change, so don't rely on /status.
          snap = await safeFetchSnapshot({ bypassEtag: true });
        } else if (rt.forceFetchSnapshot) {
          // WS invalidate (or manual force-refresh) should fetch snapshot even if revision didn't bump.
          consumingForcedRefresh = true;
          rt.forceFetchSnapshot = false;
          rt.status304Streak = 0;
          rt.statusEverySec = basePollEverySec();
          snap = await safeFetchSnapshot({ bypassEtag: true });
        } else {
          const st = await safeFetchStatus();
          if (isTerminalBlockedMode() || (st && st._blocked)) {
            isFetching = false;
            _log("poll_blocked_due_to_binding_loss", _logContext({
              sourcePath: "refreshLoop_after_status",
            }));
            return;
          }
          // Server can request a full reload (dashboard per-screen reload).
          if (st && st.reload === true) {
            isFetching = false;
            try {
              if (isDebug()) {
                ensureDebugOverlay();
                setDebugText("reload requested | " + new Date().toLocaleTimeString());
              }
            } catch (e) {}
            try {
              setTimeout(() => {
                try {
                  window.location.reload();
                } catch (e) {
                  window.location.href = window.location.href;
                }
              }, 200);
            } catch (e) {
              try {
                window.location.reload();
              } catch (e2) {
                window.location.href = window.location.href;
              }
            }
            return;
          }
          if (st && st._notModified) {
            rt.status304Streak = (Number(rt.status304Streak) || 0) + 1;

            // ws-live: 304 in a forced one-shot fetch — skip backoff, return to heartbeat
            if (rt.mode === "ws-live") {
              _log("poll_304_ws_live", { streak: rt.status304Streak });
              isFetching = false;
              failStreak = 0;
              scheduleNext(0); // mode gate → heartbeat
              return;
            }

            // Backoff on 304 to reduce polling load when nothing changes.
            // Tuned for old TV browsers without WebSocket: keep updates near-real-time
            // during the active window so theme/standby/announcements/honor changes
            // appear within ~15-25s instead of being capped at 60s.
            const base = Math.max(2, basePollEverySec());
            const isActiveWin = !!(lastPayloadForFiltering && lastPayloadForFiltering.meta && lastPayloadForFiltering.meta.is_active_window);
            // Lite/TV mode (Tizen/WebOS/SmartTV) gets the tightest interval since WS
            // often fails silently behind school proxies and TV browsers ignore
            // `cache: "no-store"`. Without this, settings changes can take >60s to land.
            const isLite = !!(document.body && document.body.dataset && document.body.dataset.lite === "1");
            const minEvery = isActiveWin ? (isLite ? 12 : 15) : 60;
            const maxEvery = isActiveWin ? (isLite ? 20 : 30) : 300;

            const backoffFactor = isActiveWin ? 1.4 : 2.0;

            const streak = Math.max(1, Number(rt.status304Streak) || 1);
            const pow = Math.pow(backoffFactor, Math.min(10, Math.max(0, streak - 1)));
            const jitter = 1 + (Number(rt.refreshJitterFrac) || 0);
            let nextEvery = (minEvery * pow) * jitter;
            nextEvery = Math.min(maxEvery, Math.max(minEvery, nextEvery));
            // Round to 0.1s to avoid noisy drift.
            rt.statusEverySec = Math.round(nextEvery * 10) / 10;

            maybeLogPollState(isActiveWin, rt.statusEverySec || cfg.REFRESH_EVERY);

            isFetching = false;
            failStreak = 0;
            scheduleNext(rt.statusEverySec || cfg.REFRESH_EVERY);
            if (isDebug()) {
              ensureDebugOverlay();
              setDebugText(
                "status 304 not-modified | streak=" + String(streak) + " | every=" + String(rt.statusEverySec || cfg.REFRESH_EVERY) + "s | " + new Date().toLocaleTimeString()
              );
            }
            return;
          }

          // Default behavior: fetch snapshot unless server says it's not required.
          const need = !st || st.fetch_required !== false;
          if (need) {
            rt.status304Streak = 0;
            rt.statusEverySec = basePollEverySec();
            snap = await safeFetchSnapshot({ bypassEtag: !!(lastPayloadForFiltering && lastPayloadForFiltering._offlineDayShifted) });
          } else {
            rt.status304Streak = 0;
            rt.statusEverySec = basePollEverySec();
            isFetching = false;
            failStreak = 0;
            scheduleNext(rt.statusEverySec || cfg.REFRESH_EVERY);
            if (isDebug()) {
              ensureDebugOverlay();
              setDebugText("status says no-fetch | " + new Date().toLocaleTimeString());
            }
            return;
          }
        }
      }
    } catch (e) {
        // Should be caught inside safeFetchSnapshot but just in case
        snap = null;
    }

    if (isTerminalBlockedMode()) {
      isFetching = false;
      _log("poll_blocked_due_to_binding_loss", _logContext({
        sourcePath: "refreshLoop_post_fetch",
      }));
      return;
    }

    if (snap && snap._rateLimited) {
      // Stronger backoff on 429 to avoid bursts.
      isFetching = false;
      failStreak = 0;
      const inTrans = nowMs() < (Number(rt.transitionUntilTs) || 0);
      let wait;
      if (inTrans) {
        const base = Number(rt.transitionBackoffSec) || 2.0;
        wait = Math.min(10, Math.max(2.0, base * 1.7));
        rt.transitionBackoffSec = wait;
      } else {
        const base = Math.max(2, basePollEverySec());
        wait = Math.min(120, Math.max(15, base * 2));
      }
      if (consumingForcedRefresh) rt.forceFetchSnapshot = true;
      scheduleNext(wait, consumingForcedRefresh ? "ws_invalidate" : null);
      if (isDebug()) {
        ensureDebugOverlay();
        setDebugText("snapshot 429 rate-limited | backoff=" + String(wait) + "s | " + new Date().toLocaleTimeString());
      }
      return;
    }

    if (!snap) {
      isFetching = false;
      failStreak += 1;
      // INITIAL LOAD FAST RETRY WITH EXPONENTIAL BACKOFF:
      // If we haven't successfully loaded data yet, retry with exponential backoff
      // to avoid overwhelming the server. This helps with cold starts while preventing
      // thundering herd when multiple screens fail simultaneously.
      let backoff;
      if (!lastPayloadForFiltering) {
          // Exponential backoff: 2s → 3s → 4.5s → 6.7s → 10s → 15s → 22.5s → 30s (max)
          const maxRetries = 8;
          const retryCount = Math.min(failStreak, maxRetries);
          const baseBackoff = Math.min(30, 2 * Math.pow(1.5, retryCount));
          
          // Add ±25% jitter to distribute load across time
          const jitterFactor = 0.75 + Math.random() * 0.5; // 0.75 to 1.25
          backoff = baseBackoff * jitterFactor;
      } else {
          backoff = Math.min(60, basePollEverySec() + failStreak * 5);
      }
      if (consumingForcedRefresh) rt.forceFetchSnapshot = true;
      scheduleNext(backoff, consumingForcedRefresh ? "ws_invalidate" : null);
      return;
    }

    if (snap && snap._notModified) {
      // Recovery: if a 304 arrives before any successful render, force a full fetch.
      if (!lastPayloadForFiltering) {
        isFetching = false;
        scheduleNext(0.5);
        try {
          snap = await safeFetchSnapshot({ force: true, bypassEtag: true });
        } catch (e) {
          // fall through to retry path below
        }
        if (snap && !snap._notModified) {
          // continue to render below
        } else {
          return;
        }
      }

      isFetching = false;
      failStreak = 0;
      scheduleNext(basePollEverySec());
      if (isDebug()) {
        ensureDebugOverlay();
        setDebugText("304 not-modified | " + new Date().toLocaleTimeString());
      }
      return;
    }

    try {
      failStreak = 0;

      renderState(snap);
      renderAnnouncements(snap.announcements || []);
      renderFeaturedPanel(snap);

      renderPeriodLists(snap);

      // Phase 2: Initialize WebSocket (feature flag from server)
      try {
        const wsEnabledFromServer = typeof window.WebSocket === "function" && !!(snap && snap.meta && snap.meta.ws_enabled);
        if (wsEnabledFromServer && !rt.wsEnabled) {
          // Feature enabled by server, init WS
          rt.wsEnabled = true;
          _log("ws_feature", { enabled: true });
          initWebSocket();
        } else if (!wsEnabledFromServer && rt.wsEnabled) {
          // Feature disabled by server, close WS
          rt.wsEnabled = false;
          if (rt.ws) {
            _log("ws_feature", { enabled: false });
            try {
              rt.ws.close();
            } catch (e) {}
            rt.ws = null;
          }
          clearNamedTimer("ws_ping");
          clearNamedTimer("ws_reconnect");
          // Transition mode from ws-live to active if needed
          if (rt.mode === "ws-live") {
            setMode("active", "ws_disabled_by_server");
          }
        }
      } catch (e) {
        if (isDebug()) console.warn("[WS] feature flag check error:", e);
      }

      // If we crossed into a new block with a fresh countdown, exit transition window.
      try {
        const sOk = (snap && snap.state) || {};
        const remOk = typeof sOk.remaining_seconds === "number" ? Math.max(0, Math.floor(sOk.remaining_seconds)) : null;
        if (remOk !== null && remOk > 0) {
          rt.transitionUntilTs = 0;
          rt.transitionBackoffSec = 2.0;
        }
      } catch (e) {}

      // After DOM updates (cards/items counts change), re-fit to avoid clipping/scroll.
      scheduleFit(0);

      ensureDebugOverlay();
      if (isDebug()) {
        const pS = periodsScroller ? periodsScroller.getState() : {};
        const sS = standbyScroller ? standbyScroller.getState() : {};
        setDebugText(
          "ok " +
            new Date().toLocaleTimeString() +
            " | idx=" +
            (rt.activePeriodIndex || "-") +
            " dayOver=" +
            (rt.dayOver ? 1 : 0) +
            " | sb=" +
            (Array.isArray(snap.standby) ? snap.standby.length : 0) +
            " pc=" +
            (Array.isArray(snap.period_classes) ? snap.period_classes.length : 0) +
            " | spd(sb)=" +
            cfg.STANDBY_SPEED +
            " spd(pc)=" +
            cfg.PERIODS_SPEED +
            " | run(sb)=" +
            (sS.running ? 1 : 0) +
            " run(pc)=" +
            (pS.running ? 1 : 0)
        );
      }
      renderedSuccessfully = true;
    } catch (e) {
      renderAlert("حدث خطأ أثناء العرض", "افتح ?debug=1 لمزيد من التفاصيل.");
      ensureDebugOverlay();
      if (isDebug()) setDebugText("render error: " + (e && e.message ? e.message : String(e)));
    } finally {
        isFetching = false;
    }

    // A WS invalidation can arrive while a snapshot request is in flight.
    // Preserve and immediately consume that newer event instead of returning
    // to ws-live heartbeat mode and waiting for the sparse safety check.
    const invalidateGenAfterFetch = Number(rt.invalidateGeneration) || 0;
    if (renderedSuccessfully && consumingForcedRefresh && invalidateGenAfterFetch === invalidateGenAtStart) {
      rt.pendingRev = null;
    }
    if (rt.forceFetchSnapshot && invalidateGenAfterFetch > invalidateGenAtStart) {
      _log("ws_invalidate_replayed_after_fetch", {
        startedAtGeneration: invalidateGenAtStart,
        currentGeneration: invalidateGenAfterFetch,
      });
      scheduleNext(0.1, "ws_invalidate");
      return;
    }

    // Mode transition: after first successful render, leave "init"
    if (rt.mode === "init") {
      setMode("active", "first_render_complete");
    }

    {
      const inTrans = nowMs() < (Number(rt.transitionUntilTs) || 0);
      var nextSec = inTrans ? (Number(rt.transitionBackoffSec) || 2.0) : basePollEverySec();
      scheduleNext(nextSec);

      // Improvement #2: escalate fallback level each cycle in fallback-poll mode
      if (rt.mode === "fallback-poll" && !inTrans) {
        advanceFallbackPollLevel();
      }
    }
  }



  // ===========================================================================
  // ===== Unified Sleep/Wake Engine ==========================================
  // ===========================================================================
  // Mode-based sleep/wake driven by validated server meta.
  //
  // Guarantees:
  //  1. Zero HTTP requests while sleeping.
  //  2. The WebSocket stays open through sleep — and is re-established on the
  //     sleep backoff if it drops — so the server can still push a wake.
  //  3. Scheduled wakes use the authoritative server-provided next_wake_at.
  //  4. WS invalidate wakes the screen immediately, asleep or awake.
  //  5. First page load always fetches (never sleeps before first payload).
  //  6. If meta validation fails, display stays active (safe default).
  //  7. Sleep is only ever entered for a reason the server named: the school day
  //     being over, not yet begun, or absent. A misconfigured day is not sleep.
  // ===========================================================================

  const SLEEP_CHECK_MS = 15 * 60 * 1000; // coarse local safety re-check every 15 min

  // Minimum spacing between wakes triggered by a wake target that has already
  // passed. Such a payload is self-contradictory — "not active" while pointing
  // at a moment in the past — and without a floor the screen would spin
  // sleep → wake → fetch → sleep for as long as the server keeps sending it.
  const STALE_WAKE_MIN_INTERVAL_MS = 5 * 60 * 1000;

  function _parseIsoToMs(iso) {
    if (!iso) return null;
    try {
      var ms = new Date(String(iso)).getTime();
      return isFinite(ms) && ms > 0 ? ms : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Evaluate whether the display should sleep or wake based on latest snapshot meta.
   * Called after every successful renderState().
   */
  function sleepEvaluate() {
    if (isTerminalBlockedMode()) {
      _log("wake_blocked_due_to_binding_loss", _logContext({
        sourcePath: "sleepEvaluate",
      }));
      return;
    }
    if (!lastPayloadForFiltering) return; // never sleep before first render

    // Validate meta before any decision
    var v = validateScheduleMeta(lastPayloadForFiltering);
    if (!v.valid) {
      // Invalid/missing meta — stay active (safe default)
      if (rt.mode === "sleeping") {
        setMode("waking", "meta_invalid_" + v.reason);
      }
      return;
    }

    var meta = v.meta;
    var state = lastPayloadForFiltering.state || {};

    // Update authoritative server fields
    rt.isSchoolDay = meta.is_school_day !== false;
    rt.isActiveWindow = !!meta.is_active_window;

    var aw = meta.active_window || null;
    if (aw) {
      rt.activeWindowStartMs = _parseIsoToMs(aw.start);
      rt.activeWindowEndMs = _parseIsoToMs(aw.end);
    } else {
      rt.activeWindowStartMs = null;
      rt.activeWindowEndMs = null;
    }
    var now = nowMs();
    rt.nextWakeMs = _parseIsoToMs(meta.next_wake_at || null);
    // Today's window start is a usable wake target only while it is still
    // ahead of us. Falling back to one that has already passed produces the
    // contradictory target STALE_WAKE_MIN_INTERVAL_MS exists to contain.
    if (!rt.nextWakeMs && rt.activeWindowStartMs && !rt.isActiveWindow && rt.activeWindowStartMs > now) {
      rt.nextWakeMs = rt.activeWindowStartMs;
    }

    // Determine sleep reason.
    // Only the three states the server names as "the school day is not running"
    // may sleep. Anything else — a day whose timetable is empty or broken, say —
    // keeps the screen awake on its slow poll, so an admin fixing the schedule
    // at 10:00 sees the board recover without waiting for tomorrow's wake.
    var stateType = normalizeDisplayStateType(state.type || "");
    var stateReason = getStateReason(state);
    var sleepReason = "";

    if (!rt.isSchoolDay) {
      sleepReason = "holiday";
    } else if (!rt.isActiveWindow && (stateReason === "before_hours" || stateReason === "after_hours")) {
      sleepReason = stateReason;
    } else if (!rt.isActiveWindow && stateType === "off" && rt.activeWindowStartMs && rt.activeWindowEndMs) {
      // Older payloads carry no reason; the window itself still says which side
      // of the school day we are on.
      sleepReason = now < rt.activeWindowStartMs ? "before_hours" : "after_hours";
    }

    if (sleepReason) {
      sleepEnter(sleepReason);
    } else if (rt.mode === "sleeping") {
      rt.lastSleepWakeAt = 0;
      setMode("waking", "active_window_entered");
    }
  }

  // Keep the WebSocket alive during sleep so the server can push `reload` /
  // `snapshot_refresh` events to wake the screen ahead of the school day.
  // Only the client-side keepalive ping and the in-app heartbeat watchdog are
  // paused — the socket stays open and `onmessage` continues to fire.
  //
  // If the socket is not up when sleep begins, a reconnect is scheduled on the
  // sleep backoff instead of being abandoned: with polling stopped, the socket
  // is the only channel left that can reach this screen before its local timer.
  function _closeWsForSleep(reason) {
    clearNamedTimer("ws_reconnect");
    clearNamedTimer("sleep_reconnect");
    clearNamedTimer("ws_ping");
    _stopWsHeartbeat("sleep_pause");
    rt.sleepReconnectAttempts = 0;

    var wsAlive = false;
    try {
      wsAlive = !!(rt.ws && rt.ws.readyState === WebSocket.OPEN);
    } catch (e) {
      wsAlive = false;
    }

    if (wsAlive) {
      _log("ws_sleep_kept_alive", { reason: reason || "sleep_pause" });
      return;
    }

    if (rt.ws) {
      try { rt.ws.onopen = null; } catch (e) {}
      try { rt.ws.onmessage = null; } catch (e) {}
      try { rt.ws.onerror = null; } catch (e) {}
      try { rt.ws.onclose = null; } catch (e) {}
      try { rt.ws.close(1000, safeText(reason || "sleep_pause") || "sleep_pause"); } catch (e) {}
    }

    rt.ws = null;
    rt.wsConnected = false;
    _log("ws_sleep_paused", { reason: reason || "sleep_pause" });
    _scheduleSleepReconnect();
  }

  /**
   * Enter sleep mode — stop polling, schedule wake-up with jitter.
   */
  function sleepEnter(reason) {
    if (isTerminalBlockedMode()) {
      _log("wake_blocked_due_to_binding_loss", _logContext({
        sourcePath: "sleepEnter",
        sleepReason: reason || "",
      }));
      return;
    }
    if (rt.mode === "sleeping" && rt.sleepReason === reason) return; // idempotent

    rt.sleepReason = reason;

    // Transition mode (if not already sleeping)
    if (rt.mode !== "sleeping") {
      // Sleep is always entered straight after a render, so the re-sync clock
      // starts here: a wake target that is already behind us must not burn a
      // fetch on the very payload we just rendered.
      rt.lastSleepWakeAt = nowMs();
      // setMode will clear poll timer via _onModeEnter
      setMode("sleeping", reason);
    }

    if (_armSleepWake("sleep_enter")) return;

    _log("sleep_entered", { reason: reason, wakeTarget: rt.nextWakeMs || null });

    // Start safety check interval
    setNamedInterval("safety_check", sleepSafetyCheck, SLEEP_CHECK_MS, "sleep_safety");
  }

  /**
   * Point the wake timers at the current `rt.nextWakeMs`.
   *
   * Returns true when the screen is already waking, so the caller must stop.
   * Both entry points into sleep — sleepEnter and the periodic safety check —
   * go through here, otherwise the throttle on already-passed wake targets
   * would hold on one path and be bypassed on the other.
   */
  function _armSleepWake(source) {
    clearNamedTimer("wake");
    clearNamedTimer("wake_chunk");

    var now = nowMs();
    var wakeMs = Number(rt.nextWakeMs) || null;

    if (wakeMs && wakeMs > now) {
      // Add per-device jitter to prevent thundering herd
      rt.lastSleepWakeAt = 0;
      var jitterMs = _wakeJitterMs();
      var delayMs = (wakeMs - now) + jitterMs;
      _scheduleCappedWake(delayMs);
      _log("wake_armed", {
        source: source,
        wakeInMin: Math.round(delayMs / 60000),
        jitterMs: Math.round(jitterMs),
      });
      return false;
    }

    // The target is behind us, or the payload named none at all. Both are
    // answered the same way: re-sync with the server on a fixed interval —
    // never faster, so a payload that keeps pointing backwards cannot spin the
    // screen, and never "not at all", because sleeping on a payload with no
    // wake moment would take a power cycle to recover from.
    var recheckMs = wakeMs ? STALE_WAKE_MIN_INTERVAL_MS : SLEEP_CHECK_MS;
    var sinceWake = now - (Number(rt.lastSleepWakeAt) || 0);

    if (sinceWake >= recheckMs) {
      rt.lastSleepWakeAt = now;
      setMode("waking", source === "sleep_enter" ? "already_near_active" : "safety_check_near_active");
      return true;
    }

    var retryMs = Math.max(1000, recheckMs - sinceWake);
    _scheduleCappedWake(retryMs);
    _log("wake_recheck_scheduled", {
      source: source,
      target: wakeMs ? "passed" : "none",
      retryInMin: Math.round(retryMs / 60000),
    });
    return false;
  }

  /**
   * Schedule a wake-up, splitting long delays into 2-hour chunks.
   */
  function _scheduleCappedWake(delayMs) {
    if (isTerminalBlockedMode()) {
      _log("wake_blocked_due_to_binding_loss", _logContext({
        sourcePath: "_scheduleCappedWake",
        delayMs: Math.round(Number(delayMs) || 0),
      }));
      return;
    }
    var MAX_CHUNK = 5 * 60 * 1000; // 5 minutes — short chunks recover fast from TV-side timer drift.

    if (delayMs <= MAX_CHUNK) {
      setNamedTimer("wake", function () {
        if (isTerminalBlockedMode()) {
          _log("wake_blocked_due_to_binding_loss", _logContext({
            sourcePath: "wake_timer",
          }));
          return;
        }
        if (rt.mode === "sleeping") {
          // Every wake this sleep performs anchors the re-sync throttle, not
          // just the ones taken immediately — otherwise a scheduled re-check
          // and the throttle would each fire once at the same boundary.
          rt.lastSleepWakeAt = nowMs();
          setMode("waking", "timer");
        }
      }, delayMs, "scheduled_wake");
    } else {
      // Schedule intermediate chunk, then re-evaluate
      setNamedTimer("wake_chunk", function () {
        if (isTerminalBlockedMode()) {
          _log("wake_blocked_due_to_binding_loss", _logContext({
            sourcePath: "wake_chunk_timer",
          }));
          return;
        }
        if (rt.mode !== "sleeping") return;
        sleepSafetyCheck();
      }, MAX_CHUNK, "wake_chunk_reeval");
    }
  }

  /**
   * Safety check — runs every 15 min during sleep.
   * Guards against setTimeout drift or tab freeze.
   */
  function sleepSafetyCheck() {
    if (isTerminalBlockedMode()) {
      _log("wake_blocked_due_to_binding_loss", _logContext({
        sourcePath: "sleepSafetyCheck",
      }));
      return;
    }
    if (rt.mode !== "sleeping") return;

    // Old TV browsers (e.g. Samsung Tizen 3.x) can silently kill setInterval callbacks
    // during TV standby. Restart the safety-check interval here if it was lost so the
    // next call from visibilitychange / focus / pageshow re-establishes the heartbeat.
    if (!_timers["safety_check"]) {
      setNamedInterval("safety_check", sleepSafetyCheck, SLEEP_CHECK_MS, "sleep_safety");
    }

    if (_armSleepWake("safety_check")) return;

    _log("safety_check_passed", { sleepReason: rt.sleepReason });
  }

  /**
   * Calculate next midnight in server-synchronized time.
   */
  function _nextMidnightMs(fromMs) {
    var d = new Date(fromMs);
    if (serverTzOffsetMin !== null) {
      var utcMs = fromMs;
      var serverLocalMs = utcMs + (serverTzOffsetMin * 60 * 1000);
      var serverLocal = new Date(serverLocalMs);
      var nextDay = new Date(Date.UTC(
        serverLocal.getUTCFullYear(),
        serverLocal.getUTCMonth(),
        serverLocal.getUTCDate() + 1,
        0, 0, 0, 0
      ));
      return nextDay.getTime() - (serverTzOffsetMin * 60 * 1000);
    }
    var nextLocal = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
    return nextLocal.getTime();
  }


  // ===== WebSocket: Realtime Push Invalidate =====
  
  function getDeviceId() {
    return getOrCreateDeviceId();
  }

  /**
   * Mode-aware polling interval calculator.
   * Returns seconds until next poll based on current mode.
   */
  function basePollEverySec() {
    if (isTerminalBlockedMode()) return 86400;
    // Sleeping: no poll (wake system handles resumption)
    if (rt.mode === "sleeping") return 86400;
    // An unknown offline date needs a fresh calendar; it is not confirmed
    // off-hours. Retain the normal fetch budget/backoff and shorten only the
    // base recovery interval so the display does not wait another half hour.
    if (getStateReason((lastPayloadForFiltering && lastPayloadForFiltering.state) || {}) === "offline_unknown_day") {
      return 300;
    }

    try {
      var wsOpen = !!(rt.ws && rt.ws.readyState === WebSocket.OPEN);
      if (wsOpen) {
        // A live socket makes every one of these polls redundant: content
        // changes arrive as a push, and period/break transitions are computed
        // locally from the day plan. What remains is a slow proof of life,
        // matched to the ws-live safety check rather than to the clock.
        return Math.max(300, Number(cfg.WS_LIVE_STATUS_CHECK_SEC) || 3600);
      }
    } catch (e) {}

    // Adaptive fallback polling (improvement #2)
    if (rt.mode === "fallback-poll") {
      // Off-hours in fallback: slow heartbeat regardless of level
      if (!rt.isActiveWindow) return 1800;
      return getFallbackPollDelay();
    }

    // active mode without WS
    if (!rt.isActiveWindow) return 1800;
    return Number(cfg.REFRESH_EVERY) || 20;
  }

  function _wsReconnectDelaySec(attempt, closeCode) {
    var n = Math.max(1, parseInt(attempt, 10) || 1);
    var code = parseInt(closeCode, 10) || 0;
    var exp = Math.min(4, Math.max(0, n - 1));
    var baseDelay;
    var jitterMin = 0.75;
    var jitterMax = 1.35;

    // Restart / overload close codes should reconnect more gently to avoid
    // a fleet-wide rush immediately after deploy or worker restart.
    if (code === 1012 || code === 1013) {
      baseDelay = Math.min(90, 5 * Math.pow(2, exp));
      jitterMin = 1.0;
      jitterMax = 2.0;
    } else if (code === 1001) {
      baseDelay = Math.min(45, 3 * Math.pow(1.8, exp));
      jitterMin = 0.9;
      jitterMax = 1.8;
    } else if (code === 1006 || code === 0) {
      // Abnormal closures are common on weak TV networks; retry gently to avoid loops.
      baseDelay = Math.min(45, 4 * Math.pow(1.8, exp));
      jitterMin = 1.0;
      jitterMax = 1.9;
    } else {
      baseDelay = Math.min(60, Math.pow(2, Math.min(5, n - 1)));
    }

    return Math.max(1, baseDelay * (jitterMin + (Math.random() * (jitterMax - jitterMin))));
  }

  function _browserOffline() {
    try {
      return typeof navigator !== "undefined" && navigator.onLine === false;
    } catch (e) {
      return false;
    }
  }

  const WS_MAX_MESSAGE_CHARS = 12000;
  const WS_MAX_MESSAGES_PER_WINDOW = 24;
  const WS_MESSAGE_WINDOW_MS = 5000;
  const _wsInboundTimestamps = [];

  function allowInboundWsMessage(rawLen) {
    var now = Date.now();
    while (_wsInboundTimestamps.length > 0 && now - _wsInboundTimestamps[0] > WS_MESSAGE_WINDOW_MS) {
      _wsInboundTimestamps.shift();
    }
    if (_wsInboundTimestamps.length >= WS_MAX_MESSAGES_PER_WINDOW) {
      _log("ws_message_rate_limited", {
        rawLen: Number(rawLen) || 0,
        count: _wsInboundTimestamps.length,
        windowMs: WS_MESSAGE_WINDOW_MS,
      });
      return false;
    }
    _wsInboundTimestamps.push(now);
    return true;
  }

  /**
   * Client keepalive ping.
   *
   * Deliberately not started while sleeping: the server sends its own heartbeat,
   * which holds the connection open through the night without the television
   * transmitting every 20 seconds for hours.
   */
  function _startWsKeepalive(source) {
    setNamedInterval("ws_ping", function () {
      if (isTerminalBlockedMode()) {
        _log("heartbeat_blocked_due_to_binding_loss", _logContext({
          sourcePath: "ws_ping_interval",
        }));
        clearNamedTimer("ws_ping");
        return;
      }
      if (rt.ws && rt.ws.readyState === WebSocket.OPEN) {
        try {
          rt.ws.send(JSON.stringify({ type: "ping" }));
        } catch (e) {
          _log("ws_ping_failed", { error: String(e) });
        }
      }
    }, 20000, "ws_keepalive");
    _log("ws_keepalive_started", { source: source || "" });
  }

  /**
   * @param {{duringSleep?: boolean}} [opts] `duringSleep` lets the sleep
   *        reconnect scheduler re-establish the socket without leaving sleep.
   *        Retries started from inside this call inherit the flag, and while
   *        asleep they hand pacing back to the sleep backoff so the awake
   *        schedules (15s offline, 120s slow retry) cannot outpace it.
   */
  function initWebSocket(opts) {
    if (typeof window.WebSocket !== "function") return;
    var duringSleep = !!(opts && opts.duringSleep);

    if (isTerminalBlockedMode()) {
      _log("reconnect_blocked_due_to_binding_loss", _logContext({
        sourcePath: "initWebSocket",
      }));
      return;
    }
    if (rt.mode === "sleeping" && !duringSleep) {
      _log("ws_connect_skipped", { reason: "sleeping" });
      return;
    }
    if (!rt.wsEnabled) {
      _log("ws_disabled", { reason: "feature_flag" });
      notifyPreviewHost("polling", { reason: "feature_flag" });
      return;
    }

    if (_browserOffline()) {
      _log("ws_offline_skip", { retryCount: rt.wsRetryCount, mode: rt.mode });
      if (rt.mode === "ws-live") {
        setMode("fallback-poll", "browser_offline");
      }
      if (rt.mode === "sleeping") {
        _scheduleSleepReconnect();
        return;
      }
      setNamedTimer("ws_reconnect", function () {
        if (isTerminalBlockedMode()) {
          _log("reconnect_blocked_due_to_binding_loss", _logContext({
            sourcePath: "ws_offline_retry",
          }));
          return;
        }
        initWebSocket(opts);
      }, 15000, "ws_offline_retry");
      return;
    }

    // If WS repeatedly fails before any successful open, cool down
    var nowTs = Date.now();
    if (rt.wsSuppressedUntilTs && nowTs < rt.wsSuppressedUntilTs) {
      var waitMs = Math.max(1000, rt.wsSuppressedUntilTs - nowTs);
      _log("ws_suppressed", { waitSec: Math.round(waitMs / 1000) });
      if (rt.mode === "sleeping") {
        _scheduleSleepReconnect();
        return;
      }
      setNamedTimer("ws_reconnect", function () {
        if (isTerminalBlockedMode()) {
          _log("reconnect_blocked_due_to_binding_loss", _logContext({
            sourcePath: "ws_suppressed_retry",
          }));
          return;
        }
        initWebSocket(opts);
      }, waitMs, "ws_suppressed_retry");
      return;
    }
    
    // After many failures, slow retry
    if (rt.wsRetryCount >= rt.wsMaxRetries) {
      var longDelayMs = 120 * 1000;
      _log("ws_max_retries", { delay: 120 });
      if (rt.mode === "sleeping") {
        _scheduleSleepReconnect();
        return;
      }
      setNamedTimer("ws_reconnect", function () {
        if (isTerminalBlockedMode()) {
          _log("reconnect_blocked_due_to_binding_loss", _logContext({
            sourcePath: "ws_slow_retry",
          }));
          return;
        }
        initWebSocket(opts);
      }, longDelayMs, "ws_slow_retry");
      return;
    }
    
    // Close existing connection
    if (rt.ws) {
      try { rt.ws.close(); } catch (e) {}
      rt.ws = null;
    }
    
    clearNamedTimer("ws_reconnect");
    
    var token = getToken();
    var deviceId = IS_PREVIEW ? "" : getDeviceId();

    if (!token || (!IS_PREVIEW && !deviceId)) {
      _log("ws_no_credentials", {});
      return;
    }

    var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    var host = window.location.host;
    var wsPath = IS_PREVIEW ? "/ws/display-preview/" : "/ws/display/";
    var wsUrl = proto + "//" + host + wsPath + "?token=" + encodeURIComponent(token);
    if (!IS_PREVIEW) wsUrl += "&dk=" + encodeURIComponent(deviceId);
    
    try {
      if (rt.wsRetryCount > 0) {
        _log("ws_reconnect_attempt", {
          attempt: rt.wsRetryCount,
          mode: rt.mode,
        });
      }
      _log("ws_connecting", { url: wsUrl.substring(0, 80) });
      
      rt.ws = new WebSocket(wsUrl);
      
      rt.ws.onopen = function() {
        if (isTerminalBlockedMode()) {
          _log("reconnect_blocked_due_to_binding_loss", _logContext({
            sourcePath: "ws_onopen",
          }));
          try { rt.ws.close(4403, "binding_lost"); } catch (e) {}
          return;
        }
        rt.wsConnected = true;
        rt.wsRetryCount = 0;
        rt.wsEverConnected = true;
        rt.wsSuppressedUntilTs = 0;
        rt.wsOpenedAt = Date.now(); // cooldown reference for fetch dedup
        rt.wsLastMessageAt = rt.wsOpenedAt;
        const needsNewDay = markConnectivityRestored("websocket_open");

        _log("ws_connected", { mode: rt.mode, openedAt: rt.wsOpenedAt });
        _log("ws_reconnect_succeeded", { mode: rt.mode });
        notifyPreviewHost("live", { connectedAt: rt.wsOpenedAt });

        // Cancel any pending sleep reconnect timer (improvement #1)
        clearNamedTimer("sleep_reconnect");
        rt.sleepReconnectAttempts = 0;

        // Reset adaptive fallback (improvement #2)
        resetFallbackPollLevel("ws_connected");

        // Clear polling state — heartbeat takes over in ws-live
        rt.status304Streak = 0;

        // Transition mode to ws-live if currently active/fallback-poll
        // _onModeEnter("ws-live") will clear "poll" timer and start heartbeat
        // _startWsHeartbeat increments _heartbeatGen → stale callbacks from
        // the previous heartbeat cycle will see gen mismatch and bail.
        if (rt.mode === "active" || rt.mode === "fallback-poll") {
          setMode("ws-live", "ws_connected");
        }
        
        _log("ws_connected_poll_cancelled", {
          mode: rt.mode,
          pollTimerActive: !!_timers["poll"],
          heartbeatActive: !!_timers["ws_heartbeat"],
          heartbeatGen: _heartbeatGen,
        });
        
        // Start keepalive ping — except during sleep, where the server's own
        // heartbeat keeps the socket warm. The wake path restarts it.
        if (rt.mode === "sleeping") {
          clearNamedTimer("ws_ping");
          _log("ws_keepalive_skipped", { reason: "sleeping" });
        } else {
          _startWsKeepalive("ws_open");
          if (needsNewDay || rt.forceFetchSnapshot) {
            rt.forceFetchSnapshot = true;
            scheduleWsSnapshotRefresh(rt.scheduleRevision);
          }
        }
      };
      
      rt.ws.onmessage = function(event) {
        if (isTerminalBlockedMode()) {
          _log("reconnect_blocked_due_to_binding_loss", _logContext({
            sourcePath: "ws_onmessage_ignored",
          }));
          return;
        }
        try {
          var raw = typeof event.data === "string" ? event.data : "";
          if (!raw) {
            _log("ws_message_ignored", { reason: "non_string_payload" });
            return;
          }
          if (raw.length > WS_MAX_MESSAGE_CHARS) {
            _log("ws_message_ignored", { reason: "payload_too_large", rawLen: raw.length });
            return;
          }
          if (!allowInboundWsMessage(raw.length)) return;

          var msg = JSON.parse(raw);
          if (!msg || typeof msg !== "object") return;
          _markWsHeartbeatSeen(safeText(msg.type || "message"));
          
          if (msg.type === "pong" || msg.type === "heartbeat") {
            return;
          }

          if (msg.type === "ping") {
            try {
              if (rt.ws && rt.ws.readyState === WebSocket.OPEN) {
                rt.ws.send(JSON.stringify({ type: "pong" }));
              }
            } catch (e) {}
            return;
          }

          var wsBinding = isBindingConflictWsMessage(msg);
          if (wsBinding.matched) {
            enterBindingLostState("ws_binding_conflict", {
              sourcePath: "ws_message",
              status: null,
              classification: wsBinding.classification,
              code: wsBinding.code,
              message: wsBinding.message || wsBinding.text,
              text: wsBinding.text,
            });
            return;
          }

          if (msg.type === "reload") {
            _log("ws_reload", {});
            setNamedTimer("ws_reload", function () {
              try { window.location.reload(); } catch (e) { window.location.href = window.location.href; }
            }, 200, "ws_reload_delay");
            return;
          }
          
          if (msg.type === "snapshot_refresh" || msg.type === "invalidate") {
            var newRev = parseInt(msg.revision, 10);
            if (isNaN(newRev)) return;
            
            _log("ws_revision_received", { revision: newRev, mode: rt.mode });
            _log("ws_snapshot_refresh", { revision: newRev, eventType: msg.type, reason: safeText(msg.reason || "") });
            
            rt.invalidateGeneration = (Number(rt.invalidateGeneration) || 0) + 1;
            rt.pendingRev = newRev;
            rt.forceFetchSnapshot = true;

            // Reset adaptive fallback on valid WS data (improvement #2)
            resetFallbackPollLevel("ws_invalidate");

            // Wake from sleep immediately — NO jitter for WS invalidate wake
            if (rt.mode === "sleeping") {
              setMode("waking", "ws_invalidate");
              // waking→active/ws-live already calls scheduleNext(0.3)
              // No snapshot jitter needed — wake path handles it
            } else if (!isFetching) {
              // Improvement #3: jittered snapshot fetch to prevent storm
              scheduleWsSnapshotRefresh(newRev);
            } else {
              _log("ws_invalidate_deferred", { reason: "fetch_in_progress" });
            }
            return;
          }

          if (msg.type === "patch") {
            _markWsHeartbeatSeen("patch");
            _log("ws_patch", { revision: msg.revision || null });
            if (msg.revision !== undefined && msg.revision !== null) {
              var patchRev = parseInt(msg.revision, 10);
              if (!isNaN(patchRev) && patchRev > Number(rt.scheduleRevision || 0)) {
                rt.pendingRev = patchRev;
                rt.forceFetchSnapshot = true;
                scheduleWsSnapshotRefresh(patchRev);
              }
            }
          }
        } catch (e) {
          _log("ws_message_error", { error: String(e) });
        }
      };
      
      rt.ws.onerror = function(err) {
        _log("ws_error", {});
      };
      
      rt.ws.onclose = function(event) {
        if (isTerminalBlockedMode()) {
          rt.wsConnected = false;
          clearNamedTimer("ws_ping");
          _log("reconnect_blocked_due_to_binding_loss", _logContext({
            sourcePath: "ws_onclose_terminal",
            code: event && event.code ? event.code : 0,
          }));
          return;
        }
        rt.wsConnected = false;
        rt.ws = null;
        clearNamedTimer("ws_ping");
        _stopWsHeartbeat("ws_closed"); // stop heartbeat — mode transition starts poll
        
        var code = event.code;
        var reason = event.reason || "";
        
        _log("ws_disconnected", { code: code, reason: reason, mode: rt.mode, attempt: rt.wsRetryCount + 1 });
        _log("ws_closed", { code: code, reason: reason, mode: rt.mode });
        notifyPreviewHost("polling", { code: code || 0 });

        var wsCloseBinding = isBindingConflictWsClose(event);
        if (wsCloseBinding.matched) {
          enterBindingLostState("ws_close_binding_conflict", {
            sourcePath: "ws_close",
            status: code || null,
            classification: wsCloseBinding.classification,
            code: wsCloseBinding.code,
            message: wsCloseBinding.message || wsCloseBinding.text,
            text: wsCloseBinding.text,
          });
          return;
        }

        // Transition mode: if was ws-live, degrade to adaptive fallback
        if (rt.mode === "ws-live") {
          setMode("fallback-poll", "ws_closed_code_" + code);
        }
        // Advance fallback escalation on each WS close (improvement #2).
        // Sleep has no polling to escalate, and the level is reset on wake anyway.
        if (rt.mode !== "sleeping") {
          advanceFallbackPollLevel();
        }

        // Don't reconnect on auth failures
        if (code === 4400 || code === 4403 || code === 4408) {
          _log("ws_auth_failure", { code: code });
          rt.wsEnabled = false;
          rt.status304Streak = 0;
          // Ensure we're in a polling mode (not ws-live with broken auth)
          if (rt.mode === "ws-live") {
            setMode("fallback-poll", "ws_auth_failure");
          }
          if (!_timers["poll"]) {
            scheduleNext(getFallbackPollDelay());
          }
          return;
        }
        
        rt.wsRetryCount++;

        // Asleep: the socket is the only channel that can still reach this
        // screen before its local wake timer — polling is stopped and the
        // pre-active wake is a server push. Reconnect on the sleep backoff
        // rather than abandoning the socket until morning.
        if (rt.mode === "sleeping") {
          _scheduleSleepReconnect();
          return;
        }

        // Suppress if endpoint seems unavailable
        if (!rt.wsEverConnected && rt.wsRetryCount >= 3) {
          rt.wsSuppressedUntilTs = Date.now() + (10 * 60 * 1000);
          _log("ws_suppressed_no_connection", { durationMin: 10 });
          return;
        }

        var delay = _wsReconnectDelaySec(rt.wsRetryCount, code);
        
        if (rt.wsRetryCount >= rt.wsMaxRetries) {
          var longDelaySec = 120;
          _log("ws_max_retries_reconnect", { delay: longDelaySec });
          setNamedTimer("ws_reconnect", function () {
            if (isTerminalBlockedMode()) {
              _log("reconnect_blocked_due_to_binding_loss", _logContext({
                sourcePath: "ws_max_retries_reconnect_timer",
              }));
              return;
            }
            initWebSocket();
          }, longDelaySec * 1000, "ws_slow_retry");
          return;
        }

        _log("ws_reconnecting", { delaySec: delay.toFixed(1), attempt: rt.wsRetryCount });
        setNamedTimer("ws_reconnect", function () {
          if (isTerminalBlockedMode()) {
            _log("reconnect_blocked_due_to_binding_loss", _logContext({
              sourcePath: "ws_retry_timer",
            }));
            return;
          }
          initWebSocket();
        }, delay * 1000, "ws_retry");
      };
      
    } catch (e) {
      if (isTerminalBlockedMode()) {
        _log("reconnect_blocked_due_to_binding_loss", _logContext({
          sourcePath: "ws_init_error_terminal",
        }));
        return;
      }
      _log("ws_init_error", { error: String(e) });
      rt.wsRetryCount++;
      
      var retryDelay = (rt.wsRetryCount < rt.wsMaxRetries)
        ? _wsReconnectDelaySec(rt.wsRetryCount, 0)
        : 120;
      setNamedTimer("ws_reconnect", function () {
        if (isTerminalBlockedMode()) {
          _log("reconnect_blocked_due_to_binding_loss", _logContext({
            sourcePath: "ws_error_retry_timer",
          }));
          return;
        }
        initWebSocket();
      }, retryDelay * 1000, "ws_error_retry");
    }
  }



  // ===== Resize: فقط إعادة القياس =====
  window.addEventListener(
    "resize",
    function () {
      setNamedTimer("resize", function () {
        setVhVar();
        applyAutoFit();
      }, 160, "resize_debounce");
    },
    listenerOpts({ passive: true })
  );

  window.addEventListener(
    "orientationchange",
    () => {
      scheduleFit(120);
    },
    listenerOpts({ passive: true })
  );

  window.addEventListener(
    "pageshow",
    () => {
      scheduleFit(0);
      // Old TV browsers fire pageshow when the TV resumes from standby (BF-cache restore).
      // visibilitychange may not fire on old Tizen/WebOS, so check sleep state here too.
      if (rt.mode === "sleeping") {
        try { sleepSafetyCheck(); } catch (e) {}
      }
    },
    listenerOpts({ passive: true })
  );

  document.addEventListener("fullscreenchange", () => scheduleFit(0), listenerOpts());
  document.addEventListener("webkitfullscreenchange", () => scheduleFit(0), listenerOpts());

  try {
    if (window.visualViewport) {
      window.visualViewport.addEventListener(
        "resize",
        () => {
          scheduleFit(80);
        },
        listenerOpts({ passive: true })
      );
      window.visualViewport.addEventListener(
        "scroll",
        () => {
          scheduleFit(80);
        },
        listenerOpts({ passive: true })
      );
    }
  } catch (e) {}

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      if (isTerminalBlockedMode()) {
        if (Date.now() >= (Number(rt.wsSuppressedUntilTs) || 0)) {
          try {
            window.location.reload();
          } catch (e) {
            window.location.href = window.location.href;
          }
          return;
        }
        _log("visibility_resume_blocked_due_to_binding_loss", _logContext({
          sourcePath: "visibilitychange",
        }));
        return;
      }
      detectClockDrift();
      requestReSyncIfNeeded();
      
      if (periodsScroller) periodsScroller.recalc();
      if (standbyScroller) standbyScroller.recalc();
      if (dutyScroller) dutyScroller.recalc();
      scheduleFit(0);

      // Mode-based: sleeping → safety check, ws-live → heartbeat only, else → poll
      if (rt.mode === "sleeping") {
        try { sleepSafetyCheck(); } catch (e) {}
      } else if (rt.mode === "ws-live") {
        // ws-live: heartbeat handles freshness, no poll needed
        _ensureWsHeartbeat("visibility_resume");
        _log("visibility_resume_handled", { mode: "ws-live", action: "heartbeat_ensured" });
      } else {
        scheduleNext(0.25);
      }
    }
  }, listenerOpts());

  // ✅ CLOCK SYNC: عند focus على النافذة، نتحقق من التزامن
  // ⚠️ THROTTLED: محمي بـ cooldown لمنع الطلبات الزائدة
  window.addEventListener("focus", () => {
    if (isTerminalBlockedMode()) {
      if (Date.now() >= (Number(rt.wsSuppressedUntilTs) || 0)) {
        try {
          window.location.reload();
        } catch (e) {
          window.location.href = window.location.href;
        }
      }
      return;
    }
    detectClockDrift();
    requestReSyncIfNeeded(); // throttled request (skipped if sleeping or WS connected)
    // Old TV browsers (Tizen/WebOS) fire focus when the TV screen comes back on, but may
    // not fire visibilitychange. Check sleep state here so the screen wakes on TV resume.
    if (rt.mode === "sleeping") {
      try { sleepSafetyCheck(); } catch (e) {}
    }
  }, listenerOpts({ passive: true }));

  window.addEventListener("online", function () {
    if (isTerminalBlockedMode()) {
      if (Date.now() >= (Number(rt.wsSuppressedUntilTs) || 0)) {
        try {
          window.location.reload();
        } catch (e) {
          window.location.href = window.location.href;
        }
      }
      return;
    }
    _log("browser_online", { mode: rt.mode, wsEnabled: rt.wsEnabled, wsConnected: rt.wsConnected });
    if (rt.mode === "sleeping") {
      if (lastPayloadForFiltering && lastPayloadForFiltering._offlineCached) {
        setMode("waking", "browser_online");
        return;
      }
      try { sleepSafetyCheck(); } catch (e) {}
      return;
    }
    if (rt.wsEnabled && !rt.wsConnected) {
      clearNamedTimer("ws_reconnect");
      initWebSocket();
    }
    if (lastPayloadForFiltering && lastPayloadForFiltering._offlineCached) {
      rt.forceFetchSnapshot = true;
      scheduleNext(0.25, "ws_invalidate");
    } else if (rt.mode !== "ws-live") {
      scheduleNext(0.25);
    }
  }, listenerOpts({ passive: true }));

  window.addEventListener("offline", function () {
    _log("browser_offline", { mode: rt.mode, wsConnected: rt.wsConnected });
    if (rt.mode === "ws-live") {
      setMode("fallback-poll", "browser_offline");
    }
    if (!lastPayloadForFiltering || !lastPayloadForFiltering._offlineCached) restoreOfflineBoard();
  }, listenerOpts({ passive: true }));

  // ===== Global errors =====
  window.addEventListener("error", (ev) => {
    ensureDebugOverlay();
    if (isDebug()) setDebugText("window error: " + safeText(ev && ev.message));
  }, listenerOpts());
  window.addEventListener("unhandledrejection", (ev) => {
    ensureDebugOverlay();
    if (isDebug())
      setDebugText(
        "promise rej: " + safeText(ev && ev.reason && ev.reason.message ? ev.reason.message : ev.reason)
      );
  }, listenerOpts());

  // ===========================================================================
  // ===== TV Anti-Throttle: Wake Lock + Silent Audio Loop =====================
  // ===========================================================================
  // Keeps the TV browser process and screen alive so the scheduled wake fires.
  //
  //  - Screen Wake Lock API (Chromium 84+, Tizen 6+, WebOS 6+) prevents the
  //    panel from entering deep sleep that suspends the JS runtime.
  //  - A muted, silent looping audio track discourages background-tab
  //    throttling on browsers that aggressively pause inactive timers.
  // Both features are best-effort; failures are silently ignored on TVs that
  // do not support them, since the server-side wake broadcaster remains the
  // primary recovery path.
  // ===========================================================================

  var _wakeLockSentinel = null;
  var _wakeLockReacquireTimer = null;
  var _wakeLockRequestPending = false;
  var _wakeLockKeepaliveStopped = false;

  function _scheduleWakeLockRetry(delayMs) {
    if (_wakeLockKeepaliveStopped || document.visibilityState === "hidden") return;
    if (_wakeLockReacquireTimer) clearTimeout(_wakeLockReacquireTimer);
    _wakeLockReacquireTimer = setTimeout(function () {
      _wakeLockReacquireTimer = null;
      _requestScreenWakeLock();
    }, Math.max(1000, Number(delayMs) || 1000));
  }

  function _requestScreenWakeLock() {
    try {
      if (!("wakeLock" in navigator) || !navigator.wakeLock) return;
      if (document.visibilityState === "hidden") return;
      if (_wakeLockKeepaliveStopped || _wakeLockSentinel || _wakeLockRequestPending) return;
      _wakeLockRequestPending = true;
      navigator.wakeLock.request("screen").then(function (sentinel) {
        _wakeLockRequestPending = false;
        if (_wakeLockKeepaliveStopped) {
          try { sentinel.release(); } catch (e) {}
          return;
        }
        _wakeLockSentinel = sentinel;
        try {
          sentinel.addEventListener("release", function () {
            if (_wakeLockSentinel === sentinel) _wakeLockSentinel = null;
            _log("wake_lock_released", {});
            _scheduleWakeLockRetry(1000);
          });
        } catch (e) {}
        _log("wake_lock_acquired", {});
      }).catch(function (err) {
        _wakeLockRequestPending = false;
        _log("wake_lock_failed", { error: String(err && err.message || err) });
        // Permission and transient browser failures may clear after focus or a
        // user interaction. Retry gently without creating a busy loop.
        _scheduleWakeLockRetry(30000);
      });
    } catch (e) {
      _wakeLockRequestPending = false;
    }
  }

  function _initWakeLockKeepalive() {
    _wakeLockKeepaliveStopped = false;
    _requestScreenWakeLock();
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        if (_wakeLockReacquireTimer) clearTimeout(_wakeLockReacquireTimer);
        _wakeLockReacquireTimer = null;
      } else if (!_wakeLockSentinel) {
        _requestScreenWakeLock();
      }
    }, listenerOpts({ passive: true }));
  }

  function _stopWakeLockKeepalive() {
    _wakeLockKeepaliveStopped = true;
    if (_wakeLockReacquireTimer) clearTimeout(_wakeLockReacquireTimer);
    _wakeLockReacquireTimer = null;
    var sentinel = _wakeLockSentinel;
    _wakeLockSentinel = null;
    if (sentinel && typeof sentinel.release === "function") {
      try { sentinel.release(); } catch (e) {}
    }
  }

  var _silentAudioStarted = false;
  function _initSilentAudioAntiThrottle() {
    if (_silentAudioStarted) return;
    try {
      var AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      var unlock = function () {
        if (_silentAudioStarted) return;
        try {
          var ctx = new AudioCtx();
          var osc = ctx.createOscillator();
          var gain = ctx.createGain();
          gain.gain.value = 0.0001; // effectively silent
          osc.frequency.value = 1;
          osc.connect(gain).connect(ctx.destination);
          osc.start();
          if (ctx.resume) { try { ctx.resume(); } catch (e) {} }
          _silentAudioStarted = true;
          _log("silent_audio_started", {});
        } catch (e) {
          _log("silent_audio_failed", { error: String(e && e.message || e) });
        }
        try {
          window.removeEventListener("click", unlock, true);
          window.removeEventListener("touchstart", unlock, true);
          window.removeEventListener("keydown", unlock, true);
        } catch (e) {}
      };

      // Try immediately; many TV browsers do not require a user gesture for
      // muted audio. Otherwise, attach one-shot unlockers for the first input.
      unlock();
      if (!_silentAudioStarted) {
        window.addEventListener("click", unlock, true);
        window.addEventListener("touchstart", unlock, true);
        window.addEventListener("keydown", unlock, true);
      }
    } catch (e) {}
  }

  // ===== Boot =====
  document.addEventListener("DOMContentLoaded", () => {
    bindDom();
    setVhVar();
    scheduleFit(0);

    // TVs often load web fonts late; re-fit when font metrics are final.
    try {
      if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
        document.fonts.ready.then(() => scheduleFit(0)).catch(() => {});
      }
    } catch (e) {}

    // Also re-fit after full load (images/layout settle)
    try {
      window.addEventListener(
        "load",
        () => {
          scheduleFit(0);
        },
        listenerOpts({ passive: true, once: true })
      );
    } catch (e) {}

    const body = document.body || document.documentElement;

    const lite = isLiteMode();
    try {
      body.dataset.lite = lite ? "1" : "0";
    } catch (e) {}

    try {
      if (!supportsFlexGap()) body.dataset.nogap = "1";
    } catch (e) {}

    cfg.REFRESH_EVERY = clamp(parseFloat(body.dataset.refresh || "30") || 30, 5, 120);
    var configuredFallbackPoll = parseFloat(body.dataset.wsFallbackPoll || "180") || 180;
    // A manager keeps a preview open for a short review session, so when the
    // read-only socket is unavailable use a brisk fallback without changing
    // the much more conservative fleet-wide TV polling cadence.
    cfg.WS_FALLBACK_POLL_EVERY = IS_PREVIEW
      ? clamp(configuredFallbackPoll, 5, 15)
      : clamp(configuredFallbackPoll, 30, 600);
    cfg.WS_LIVE_STATUS_CHECK_SEC = clamp(
      parseFloat(body.dataset.wsLiveStatusCheck || "3600") || 3600,
      15,
      3600
    );
    cfg.STANDBY_SPEED = normSpeed(body.dataset.standby || "0.8", 0.8);
    cfg.PERIODS_SPEED = normSpeed(body.dataset.periodsSpeed || "0.5", 0.5);

    cfg.MEDIA_PREFIX = (body.dataset.mediaPrefix || "/media/").toString().trim();
    cfg.BELL_SOUND_URL = (body.dataset.bellSoundUrl || "/static/sounds/bell.mp3").toString().trim();
    cfg.SNAPSHOT_URL = (body.dataset.snapshotUrl || "").toString().trim();
    cfg.SERVER_TOKEN = (body.dataset.apiToken || body.dataset.token || "").toString().trim();
    cfg.SCHOOL_TYPE = (body.dataset.schoolType || "").toString().trim();

    // Warm the bell file during page startup so the first scheduled ring does
    // not pay a network/decode delay. This does not attempt autoplay.
    try {
      var preloadedBell = ensureBellAudio();
      if (preloadedBell && typeof preloadedBell.load === "function") preloadedBell.load();
    } catch (e) {}

    try {
      const initTheme = (body.dataset.theme || "").trim();
      if (initTheme) applyTheme(initTheme);
    } catch (e) {}

    try {
      const initAccent = (body.dataset.accentColor || "").trim();
      if (initAccent) applyAccentColor(initAccent);
      if (window.SchoolDisplayThemes) {
        const initialCustomTheme = window.SchoolDisplayThemes.read("customDisplayTheme");
        if (initialCustomTheme) window.SchoolDisplayThemes.apply(document.body, initialCustomTheme);
      }
    } catch (e) {}

    ensureDebugOverlay();
    tickClock();
    startTicker();
    try { _initWakeLockKeepalive(); } catch (e) {}
    try { _initSilentAudioAntiThrottle(); } catch (e) {}

    // init scrollers (مستقلين)
    // For low-end TVs: cap FPS to reduce paint cost.
    const scrollerOpts = lite ? { maxFps: 20 } : undefined;
    periodsScroller = dom.periodClassesTrack ? createScroller(dom.periodClassesTrack, () => cfg.PERIODS_SPEED, scrollerOpts) : null;
    standbyScroller = dom.standbyTrack ? createScroller(dom.standbyTrack, () => cfg.STANDBY_SPEED, scrollerOpts) : null;
    dutyScroller = dom.dutyTrack ? createScroller(dom.dutyTrack, () => cfg.PERIODS_SPEED, scrollerOpts) : null;

    const recovered = navigator.onLine === false && restoreOfflineBoard();
    if (!recovered) renderAlert("جاري التحميل…", "يتم الآن جلب البيانات من الخادم.");
    // Re-measure paginated Arabic copy once the local web font has loaded.
    // Older TV engines simply keep the measured system-font pages.
    try {
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(function () {
          heroFitKey = "";
          fitHeroTitle();
          timelineWidth = 0;
          layoutTimelinePages();
          refreshHonorPages(true);
          refreshAnnouncementLayout(true);
          refreshEmergencyLayout(true);
        });
      }
    } catch (e) {}
    
    // Push-first bootstrap: the first HTTP request is the full snapshot. After
    // that, WS drives freshness and /status is reserved for WS outage fallback.
    scheduleNext(0.2);
  }, listenerOpts({ once: true }));

  try {
    // pagehide is the reliable teardown signal on TV browsers, where
    // beforeunload is often skipped entirely.
    window.addEventListener("pagehide", () => {
      sendGoodbyeBeacon("pagehide");
      cleanupPageRuntime("pagehide");
    }, listenerOpts({ once: true }));
  } catch (e) {}

  try {
    window.addEventListener("beforeunload", () => {
      sendGoodbyeBeacon("beforeunload");
      cleanupPageRuntime("beforeunload");
    }, listenerOpts({ once: true }));
  } catch (e) {}
})();
