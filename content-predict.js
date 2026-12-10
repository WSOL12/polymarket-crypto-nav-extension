(() => {
  const ROOT_ID = "fcn-updown-chart";
  const STORAGE_KEY = "fcnUpdownChartEnabled";
  const MAX_POINTS = 4000;
  // How far before market start to show (Up/Down + BTC).
  const PRE_START_S = 300;
  const PRE_STORE_PREFIX = "fcnPre:";
  const PRE_STORE_INDEX = "fcnPreIndex";
  const PRE_STORE_MAX_MARKETS = 60;
  const preApi = new Map(); // key -> coarse pre-start points from Predict
  const preOwn = new Map(); // key -> pre-start samples we recorded ourselves
  const preOwnLoaded = new Set();
  const preOwnDirty = new Set();
  let preSaveAt = 0;
  // Real pre-start trades from Predict's trade feed (matchEventLog).
  const PRE_TRADES_PREFIX = "fcnPreTrades:";
  const TRADE_MIN_USD_TIERS = [20, 100, 500];
  const preTrades = new Map(); // key -> [{t, up, down}]
  const preTradesState = new Map(); // key -> "loading" | "done"
  const SAMPLE_MS = 200;
  const MIN_SPAN_MS = 5000;
  const MAX_SPAN_MS = 30 * 60 * 1000;
  const INTERVALS = {
    "5m": 300,
    "15m": 900,
    "1h": 3600,
    "4h": 14400,
    "1d": 86400,
    "24h": 86400,
  };
  const HISTORY_RETRY_MS = 8000;
  const PAD_L = 34;
  const PAD_R = 12;
  const UP_COLOR = "#26b5a6";
  const DOWN_COLOR = "#f0643f";
  const HISTORY_EMPTY_RETRY_MS = 5 * 60 * 1000;
  const SPARSE_RETRY_MS = 8000;
  const SPARSE_MAX_RETRIES = 10;

  // A resolved market sometimes only returns a few coarse points right after
  // it ends; the dense 1s series shows up a bit later. Keep retrying.
  function sparseRetryDue(meta) {
    return (
      !!meta?.sparse &&
      (meta.source === "history" || meta.source === "cache") &&
      (meta.retries || 0) < SPARSE_MAX_RETRIES &&
      Date.now() - (meta.loadedAt || 0) > SPARSE_RETRY_MS
    );
  }
  const histories = new Map();
  const historyMeta = new Map();

  let root = null;
  let bridgeReady = false;
  let historyLoadPromise = null;
  let svg = null;
  let upPath = null;
  let downPath = null;
  let upDot = null;
  let downDot = null;
  let gridEl = null;
  let xLabelsEl = null;
  let yLabelsEl = null;
  let emptyEl = null;
  let upEl = null;
  let downEl = null;
  let metaEl = null;
  let toggleBtn = null;
  let resetBtn = null;
  let bodyEl = null;
  let wrapEl = null;
  let sampleTimer = null;
  let injectTimer = null;
  let lastPath = "";
  let resizeObserver = null;
  let latestAsks = { up: null, down: null };
  let enabled = true;
  let viewSpanMs = 60000;
  let viewEndMs = 0;
  let followLive = true;
  let dragState = null;
  let hoverEl = null;
  let hoverLine = null;
  let hoverUpDot = null;
  let hoverDownDot = null;
  let chartLayout = null;

  // ---- BTC (underlying) price overlay ----
  const BTC_STORAGE_KEY = "fcnUpdownBtcEnabled";
  const BTC_POLL_MS = 1000;
  const BTC_MAX_POINTS = 8000;
  const BTC_RETRY_MS = 10000;
  const BTC_COLOR = "#f7a531";
  const btcStates = new Map();
  let btcEnabled = true;
  let btcPath = null;
  let btcDot = null;
  let btcTargetLine = null;
  let btcLabelsEl = null;
  let btcHeadEl = null;
  let btcToggleBtn = null;
  let hoverBtcDot = null;
  let lastBtcPollAt = 0;
  let btcPollInFlight = false;

  // ---- Overlay mode: draw Up/Down on Predict's own price chart ----
  const OVERLAY_STORAGE_KEY = "fcnUpdownOverlayMode";
  let overlayMode = false;
  let overlayBtn = null;
  let latestAxes = null;
  let lastGoodAxes = null;
  let overlaySvg = null;
  let overlayKickAt = 0;

  function isEnabled() {
    return enabled;
  }

  function setEnabled(on, persist) {
    enabled = !!on;
    applyEnabledState();
    if (persist === false) return;
    chrome.storage.local.set({ [STORAGE_KEY]: enabled });
  }

  async function loadEnabled() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      enabled = stored[STORAGE_KEY] !== false;
    } catch {
      enabled = true;
    }
    applyEnabledState();
  }

  async function loadBtcEnabled() {
    try {
      const stored = await chrome.storage.local.get(BTC_STORAGE_KEY);
      btcEnabled = stored[BTC_STORAGE_KEY] !== false;
    } catch {
      btcEnabled = true;
    }
    applyBtcState();
  }

  async function loadOverlayMode() {
    try {
      const stored = await chrome.storage.local.get(OVERLAY_STORAGE_KEY);
      overlayMode = stored[OVERLAY_STORAGE_KEY] === true;
    } catch {
      overlayMode = false;
    }
    applyEnabledState();
  }

  function setOverlayMode(on) {
    overlayMode = !!on;
    chrome.storage.local.set({ [OVERLAY_STORAGE_KEY]: overlayMode });
    applyEnabledState();
    if (overlayMode) {
      kickPredictRedraw();
      drawOverlay();
    } else {
      removeOverlay();
      drawChart();
    }
  }

  // Predict only redraws its canvas on data/resize/hover; nudge it so the
  // axis hook sees the labels if we haven't captured them yet.
  function kickPredictRedraw() {
    if (Date.now() - overlayKickAt < 3000) return;
    overlayKickAt = Date.now();
    window.dispatchEvent(new Event("resize"));
    const canvas = Array.from(document.querySelectorAll("canvas"))
      .filter((c) => c.clientWidth >= 200 && c.clientHeight >= 120)
      .sort(
        (a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight
      )[0];
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    const opts = {
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      bubbles: true,
    };
    try {
      canvas.dispatchEvent(new PointerEvent("pointermove", opts));
      canvas.dispatchEvent(new MouseEvent("mousemove", opts));
      setTimeout(() => {
        canvas.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
        canvas.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
        canvas.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      }, 60);
    } catch {
      // ignore
    }
  }

  function removeOverlay() {
    if (overlaySvg && overlaySvg.parentElement) overlaySvg.remove();
    overlaySvg = null;
  }

  function onAxesMessage(event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "fcn-canvas-axes") return;
    latestAxes = { ...data, at: Date.now() };
    if (!overlayLayout() && lastGoodAxes) latestAxes = lastGoodAxes;
    else lastGoodAxes = latestAxes;
    if (overlayMode && isEnabled()) drawOverlay();
  }

  function parseClockNear(text, refMs) {
    const m = String(text).match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s?([AP]M)?$/i);
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2]);
    const sec = Number(m[3] || 0);
    const ap = (m[4] || "").toUpperCase();
    if (ap === "PM" && h < 12) h += 12;
    if (ap === "AM" && h === 12) h = 0;
    const base = new Date(refMs);
    base.setHours(h, min, sec, 0);
    let best = base.getTime();
    for (const dayShift of [-1, 1]) {
      const alt = best + dayShift * 86400000;
      if (Math.abs(alt - refMs) < Math.abs(best - refMs)) best = alt;
    }
    return best;
  }

  function modeOf(values) {
    const counts = new Map();
    let best = null;
    let bestN = 0;
    for (const v of values) {
      const n = (counts.get(v) || 0) + 1;
      counts.set(v, n);
      if (n > bestN) {
        best = v;
        bestN = n;
      }
    }
    return best;
  }

  function overlayLayout() {
    if (!latestAxes) return null;
    const canvas = document.querySelector(
      `canvas[data-fcn-canvas-id="${latestAxes.canvasId}"]`
    );
    if (!canvas || !canvas.isConnected) return null;

    const windowInfo = parseMarketWindow();
    const refMs = windowInfo?.from
      ? ((windowInfo.from + windowInfo.to) / 2) * 1000
      : Date.now();
    // Axis labels share one baseline; hover/crosshair labels don't.
    const timeY = modeOf(latestAxes.times.map((tk) => Math.round(tk.y)));
    const ticks = latestAxes.times
      .filter((tk) => Math.abs(Math.round(tk.y) - timeY) <= 2)
      .map((tk) => ({ x: tk.x, t: parseClockNear(tk.text, refMs) }))
      .filter((tk) => tk.t != null)
      .sort((a, b) => a.x - b.x);
    if (ticks.length < 2) return null;
    const a = ticks[0];
    const b = ticks[ticks.length - 1];
    if (b.t === a.t || b.x === a.x) return null;
    const pxPerMs = (b.x - a.x) / (b.t - a.t);

    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    // Real price-axis labels are all anchored at the same x; the hover price
    // tag Predict draws near the cursor is not, so drop it.
    const candidates = (latestAxes.prices || []).filter(
      (p) => p.left > w * 0.6
    );
    const axisX = modeOf(candidates.map((p) => Math.round(p.ax ?? p.left)));
    const axisPrices = candidates.filter(
      (p) =>
        Math.abs(Math.round(p.ax ?? p.left) - axisX) <= 2 &&
        (p.align == null || p.align === "right" || p.align === "end") &&
        p.y >= 0 &&
        p.y <= h
    );
    let top = h * 0.06;
    let bottom = h * 0.9;
    let right = w - 60;
    if (axisPrices.length >= 2) {
      const ys = axisPrices.map((p) => p.y);
      top = Math.min(...ys);
      bottom = Math.max(...ys);
      right = Math.min(...axisPrices.map((p) => p.left)) - 6;
    }
    // Predict's head dot = right-most small circle inside the plot.
    let headX = null;
    for (const d of latestAxes.dots || []) {
      if (d.x <= right + 4 && d.y >= top - 20 && d.y <= bottom + 20) {
        if (headX == null || d.x > headX) headX = d.x;
      }
    }
    return {
      canvas,
      w,
      h,
      top,
      bottom,
      right,
      headX,
      xAt: (t) => a.x + (t - a.t) * pxPerMs,
      tAt: (x) => a.t + (x - a.x) / pxPerMs,
    };
  }

  function drawOverlay() {
    if (!overlayMode || !isEnabled()) {
      removeOverlay();
      return;
    }
    const layout = overlayLayout();
    if (!layout) {
      removeOverlay();
      kickPredictRedraw();
      return;
    }
    const { canvas, w, h, top, bottom, right, xAt, tAt, headX } = layout;
    const host = canvas.parentElement;
    if (!host) return;
    if (getComputedStyle(host).position === "static") {
      host.style.position = "relative";
    }

    if (!overlaySvg || overlaySvg.parentElement !== host) {
      removeOverlay();
      const NS = "http://www.w3.org/2000/svg";
      overlaySvg = document.createElementNS(NS, "svg");
      overlaySvg.setAttribute("class", "fcn-overlay");
      overlaySvg.innerHTML = `
        <defs><clipPath id="fcn-ov-clip"><rect id="fcn-ov-clip-rect"></rect></clipPath></defs>
        <line id="fcn-ov-mid" stroke="rgba(255,255,255,0.10)" stroke-width="1" stroke-dasharray="2 4"></line>
        <g clip-path="url(#fcn-ov-clip)">
          <path id="fcn-ov-down" fill="none" stroke="${DOWN_COLOR}" stroke-width="1.3" stroke-opacity="0.9" stroke-linejoin="round" stroke-linecap="round"></path>
          <path id="fcn-ov-up" fill="none" stroke="${UP_COLOR}" stroke-width="1.3" stroke-opacity="0.9" stroke-linejoin="round" stroke-linecap="round"></path>
        </g>
        <circle id="fcn-ov-up-dot" r="2.5" fill="${UP_COLOR}" cx="-10" cy="-10"></circle>
        <circle id="fcn-ov-down-dot" r="2.5" fill="${DOWN_COLOR}" cx="-10" cy="-10"></circle>
        <g id="fcn-ov-labels"></g>
      `;
      host.appendChild(overlaySvg);
    }

    overlaySvg.style.left = `${canvas.offsetLeft}px`;
    overlaySvg.style.top = `${canvas.offsetTop}px`;
    overlaySvg.style.width = `${w}px`;
    overlaySvg.style.height = `${h}px`;
    overlaySvg.setAttribute("viewBox", `0 0 ${w} ${h}`);

    const clip = overlaySvg.querySelector("#fcn-ov-clip-rect");
    clip.setAttribute("x", "0");
    clip.setAttribute("y", String(top - 3));
    clip.setAttribute("width", String(Math.max(0, right)));
    clip.setAttribute("height", String(bottom - top + 6));

    const yAt = (v) =>
      top + (bottom - top) * (1 - Math.max(0, Math.min(100, Number(v))) / 100);
    const mid = overlaySvg.querySelector("#fcn-ov-mid");
    mid.setAttribute("x1", "0");
    mid.setAttribute("x2", String(right));
    mid.setAttribute("y1", String(yAt(50)));
    mid.setAttribute("y2", String(yAt(50)));

    const fullHistory = getHistory();
    // End the Up/Down lines where Predict's price line ends, so all heads
    // line up (Predict's feed runs a few seconds behind wall-clock time).
    const liveNow = isMarketLive(parseMarketWindow());
    const cutT =
      liveNow && headX != null && headX > right * 0.5
        ? tAt(headX)
        : Infinity;
    const history = fullHistory.filter((p) => p.t <= cutT);
    if (
      Number.isFinite(cutT) &&
      history.length &&
      fullHistory.length > history.length
    ) {
      const at = sampleAtTime(fullHistory, cutT);
      if (at) history.push({ t: cutT, up: at.up, down: at.down });
    }
    const build = (key) => {
      const parts = [];
      for (let i = 0; i < history.length; i += 1) {
        const p = history[i];
        const v = p[key];
        if (v == null || Number.isNaN(Number(v))) continue;
        const x = xAt(p.t);
        const nx = history[i + 1] ? xAt(history[i + 1].t) : x;
        if (nx < -20) continue;
        parts.push(`${parts.length ? "L" : "M"}${x.toFixed(1)} ${yAt(v).toFixed(1)}`);
        if (x > right + 20) break;
      }
      return parts.join(" ");
    };
    overlaySvg.querySelector("#fcn-ov-up").setAttribute("d", build("up"));
    overlaySvg.querySelector("#fcn-ov-down").setAttribute("d", build("down"));

    const labels = overlaySvg.querySelector("#fcn-ov-labels");
    labels.innerHTML = "";
    const addText = (x, y, text, fill, anchor) =>
      svgText(labels, x, y, text, { fill, size: 9.5, anchor, weight: "600" });
    const ovWin = parseMarketWindow();
    if (ovWin?.from) {
      const sxp = xAt(ovWin.from * 1000);
      if (sxp >= 0 && sxp <= right) startMarker(labels, sxp, top, bottom);
    }
    const sx = right - 3;
    addText(sx, yAt(100) + 10, "100¢", "rgba(154,163,173,0.55)", "end");
    addText(sx, yAt(50) - 3, "50¢", "rgba(154,163,173,0.55)", "end");
    addText(sx, yAt(0) - 3, "0¢", "rgba(154,163,173,0.55)", "end");

    const upDot = overlaySvg.querySelector("#fcn-ov-up-dot");
    const downDot = overlaySvg.querySelector("#fcn-ov-down-dot");
    const head = history[history.length - 1];
    const hx = head ? xAt(head.t) : -10;
    if (head && hx >= 0 && hx <= right + 1) {
      const uy = yAt(head.up);
      const dy = yAt(head.down);
      upDot.setAttribute("cx", String(hx));
      upDot.setAttribute("cy", String(uy));
      downDot.setAttribute("cx", String(hx));
      downDot.setAttribute("cy", String(dy));
      const lx = Math.min(hx + 6, right - 2);
      const anchor = hx + 40 > right ? "end" : "start";
      const ox = anchor === "end" ? hx - 6 : lx;
      // keep the two labels from overlapping
      let uly = uy + 3.5;
      let dly = dy + 3.5;
      if (Math.abs(uly - dly) < 11) {
        if (uly <= dly) { uly -= 5; dly += 5; } else { uly += 5; dly -= 5; }
      }
      addText(ox, uly, `UP ${Number(head.up).toFixed(0)}¢`, UP_COLOR, anchor);
      addText(ox, dly, `DOWN ${Number(head.down).toFixed(0)}¢`, DOWN_COLOR, anchor);
    } else {
      upDot.setAttribute("cx", "-10");
      downDot.setAttribute("cx", "-10");
    }
  }

  function applyBtcState() {
    if (btcToggleBtn) {
      btcToggleBtn.setAttribute("aria-pressed", btcEnabled ? "true" : "false");
    }
    if (btcHeadEl) btcHeadEl.hidden = !btcEnabled;
  }

  function getBtcState() {
    const key = marketKey();
    if (!btcStates.has(key)) {
      btcStates.set(key, {
        points: [],
        target: null,
        status: "idle",
        failedAt: 0,
        targetTriedAt: 0,
      });
    }
    return btcStates.get(key);
  }

  function binanceRequest(path) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type: "fcn-binance", path }, (response) => {
          if (chrome.runtime.lastError || !response) {
            reject(
              new Error(chrome.runtime.lastError?.message || "binance failed")
            );
            return;
          }
          if (response.ok) resolve(response.result);
          else reject(new Error(response.error || "binance error"));
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  function btcSymbol(windowInfo) {
    return `${(windowInfo?.asset || "btc").toUpperCase()}USDT`;
  }

  function pushBtcPoint(state, t, p) {
    if (!Number.isFinite(p) || p <= 0) return;
    const pts = state.points;
    const last = pts[pts.length - 1];
    if (last && t <= last.t) {
      if (last.t - t < 500) last.p = p;
      return;
    }
    pts.push({ t, p });
    if (pts.length > BTC_MAX_POINTS) pts.splice(0, pts.length - BTC_MAX_POINTS);
  }

  async function loadBtcHistory(windowInfo, state) {
    const symbol = btcSymbol(windowInfo);
    const now = Date.now();
    let startMs;
    let endMs;
    if (windowInfo?.from) {
      startMs = (windowInfo.from - PRE_START_S) * 1000;
      endMs = Math.min(windowInfo.to * 1000 + 2000, now);
    } else {
      startMs = now - 5 * 60 * 1000;
      endMs = now;
    }
    if (endMs <= startMs) return;
    const spanMs = endMs - startMs;
    const interval = spanMs <= 2 * 3600 * 1000 ? "1s" : "1m";
    const stepMs = interval === "1s" ? 1000 : 60000;

    const loaded = [];
    let cursor = startMs;
    for (let page = 0; page < 10 && cursor < endMs; page += 1) {
      const rows = await binanceRequest(
        `/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${cursor}&endTime=${endMs}&limit=1000`
      );
      if (!Array.isArray(rows) || !rows.length) break;
      for (const row of rows) {
        const openT = Number(row[0]);
        if (
          windowInfo?.from &&
          state.target == null &&
          openT <= windowInfo.from * 1000 &&
          openT + stepMs > windowInfo.from * 1000
        ) {
          state.target = Number(row[1]);
        }
        loaded.push({ t: openT + stepMs, p: Number(row[4]) });
      }
      cursor = Number(rows[rows.length - 1][0]) + stepMs;
      if (rows.length < 1000) break;
    }

    const lastLoadedT = loaded.length ? loaded[loaded.length - 1].t : 0;
    const liveTail = state.points.filter((pt) => pt.t > lastLoadedT);
    state.points = loaded.concat(liveTail).slice(-BTC_MAX_POINTS);
  }

  async function fetchBtcTarget(windowInfo, state) {
    const fromMs = windowInfo.from * 1000;
    const rows = await binanceRequest(
      `/api/v3/klines?symbol=${btcSymbol(windowInfo)}&interval=1s&startTime=${fromMs}&limit=1`
    );
    if (Array.isArray(rows) && rows.length && Number(rows[0][0]) === fromMs) {
      state.target = Number(rows[0][1]);
    }
  }

  async function pollBtcLive(windowInfo, state) {
    const json = await binanceRequest(
      `/api/v3/ticker/price?symbol=${btcSymbol(windowInfo)}`
    );
    pushBtcPoint(state, Date.now(), Number(json?.price));
  }

  function updateBtc(windowInfo, live) {
    if (!btcEnabled) return;
    const state = getBtcState();
    const now = Date.now();

    if (
      state.status === "idle" ||
      (state.status === "failed" && now - state.failedAt > BTC_RETRY_MS)
    ) {
      state.status = "loading";
      loadBtcHistory(windowInfo, state)
        .then(() => {
          state.status = "ready";
          drawChart();
        })
        .catch(() => {
          state.status = "failed";
          state.failedAt = Date.now();
        });
    }

    if (
      live &&
      windowInfo?.from &&
      state.target == null &&
      now >= windowInfo.from * 1000 + 2000 &&
      now - state.targetTriedAt > 3000
    ) {
      state.targetTriedAt = now;
      fetchBtcTarget(windowInfo, state).catch(() => {});
    }

    if (live && !btcPollInFlight && now - lastBtcPollAt >= BTC_POLL_MS) {
      lastBtcPollAt = now;
      btcPollInFlight = true;
      pollBtcLive(windowInfo, state)
        .catch(() => {})
        .finally(() => {
          btcPollInFlight = false;
        });
    }
  }

  function btcSampleAt(timeMs) {
    const pts = getBtcState().points;
    if (!pts.length) return null;
    let lo = 0;
    let hi = pts.length - 1;
    if (timeMs <= pts[0].t) return pts[0];
    if (timeMs >= pts[hi].t) return pts[hi];
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= timeMs) lo = mid;
      else hi = mid;
    }
    return timeMs - pts[lo].t <= pts[hi].t - timeMs ? pts[lo] : pts[hi];
  }

  function fmtUsd(v, digits) {
    const d = digits ?? (v >= 1000 ? 0 : v >= 1 ? 2 : 4);
    return `$${Number(v).toLocaleString(undefined, {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    })}`;
  }

  function fmtDelta(v) {
    const sign = v >= 0 ? "+" : "−";
    const abs = Math.abs(v);
    return `${sign}$${abs.toLocaleString(undefined, {
      minimumFractionDigits: abs >= 100 ? 0 : 2,
      maximumFractionDigits: abs >= 100 ? 0 : 2,
    })}`;
  }

  function isPredictUpdownMarketPage() {
    const parts = location.pathname.split("/").filter(Boolean);
    if (parts[0]?.toLowerCase() !== "market" || !parts[1]) return false;
    return /^[a-z0-9]+-updown-(5m|15m|1h|4h|1d|24h)(?:-\d+)?$/i.test(parts[1]);
  }

  function marketKey() {
    return location.pathname;
  }

  function getHistory() {
    const key = marketKey();
    if (!histories.has(key)) histories.set(key, []);
    return histories.get(key);
  }

  function parseMarketWindow() {
    const parts = location.pathname.split("/").filter(Boolean);
    if (parts[0]?.toLowerCase() !== "market" || !parts[1]) return null;
    const match = parts[1].match(
      /^([a-z0-9]+)-updown-(5m|15m|1h|4h|1d|24h)(?:-(\d+))?$/i
    );
    if (!match) return null;
    const interval = match[2].toLowerCase();
    const seconds = INTERVALS[interval];
    if (!seconds) return null;
    const slug = parts[1];
    if (!match[3]) {
      return {
        slug,
        asset: match[1].toLowerCase(),
        interval,
        seconds,
        from: null,
        to: null,
      };
    }
    const from = Number(match[3]);
    return {
      slug,
      asset: match[1].toLowerCase(),
      interval,
      seconds,
      from,
      to: from + seconds,
    };
  }

  function isMarketLive(windowInfo) {
    if (!windowInfo?.from || !windowInfo?.to) {
      // No epoch in URL — treat as live if order book exists.
      return true;
    }
    const now = Date.now() / 1000;
    return now >= windowInfo.from - PRE_START_S && now <= windowInfo.to + 2;
  }

  function findReactQueryClient() {
    const rootEl =
      document.getElementById("__next") ||
      document.querySelector("#root") ||
      document.body;
    const fiberKey = Object.keys(rootEl).find(
      (key) =>
        key.startsWith("__reactFiber") || key.startsWith("__reactContainer")
    );
    if (!fiberKey) return null;
    const queue = [rootEl[fiberKey]];
    const seen = new Set();
    while (queue.length) {
      const fiber = queue.shift();
      if (!fiber || seen.has(fiber)) continue;
      seen.add(fiber);
      const props = fiber.memoizedProps;
      if (props?.client && typeof props.client.getQueryCache === "function") {
        return props.client;
      }
      let st = fiber.memoizedState;
      while (st) {
        const v = st.memoizedState;
        if (v?.getQueryCache) return v;
        if (v?.client?.getQueryCache) return v.client;
        st = st.next;
      }
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
      if (seen.size > 12000) break;
    }
    return null;
  }

  function normalizeChanceY(raw) {
    let y = Number(raw);
    if (Number.isNaN(y)) return null;
    if (y >= 0 && y <= 1.5) y *= 100;
    return Math.max(0, Math.min(100, y));
  }

  function pointsFromDataEdges(dataEdges) {
    const byT = new Map();
    for (const edge of dataEdges || []) {
      const node = edge?.node;
      if (!node || node.x == null || node.y == null) continue;
      const up = normalizeChanceY(node.y);
      if (up == null) continue;
      const t = Number(node.x) < 1e12 ? Number(node.x) * 1000 : Number(node.x);
      byT.set(t, {
        t,
        up,
        down: Math.max(0, Math.min(100, 100 - up)),
      });
    }
    return Array.from(byT.values()).sort((a, b) => a.t - b.t);
  }

  function meanUp(points) {
    if (!points?.length) return null;
    return points.reduce((sum, p) => sum + Number(p.up), 0) / points.length;
  }

  function invertPoints(points) {
    return points.map((p) => ({ t: p.t, up: p.down, down: p.up }));
  }

  function dedupeClosePoints(points) {
    if (!points?.length) return points || [];
    const out = [];
    for (const point of points) {
      const prev = out[out.length - 1];
      if (prev && Math.abs(point.t - prev.t) < 500) out[out.length - 1] = point;
      else out.push(point);
    }
    return out;
  }

  function readResolvedOutcome() {
    try {
      for (const el of document.querySelectorAll("div, span, p, h1, h2, h3")) {
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        const match = text.match(/^Result:\s*(Up|Down)\b/i);
        if (match) return match[1].toLowerCase();
      }
    } catch {
      // ignore
    }
    return null;
  }

  function isUpOutcomeMarket(market) {
    const title = String(market?.title || "").trim().toLowerCase();
    if (!title) return null;
    if (title === "up" || title === "yes") return true;
    if (title === "down" || title === "no") return false;
    if (/(^|[\s\-_/])up$/i.test(title) && !/\bdown\b/.test(title)) return true;
    if (/(^|[\s\-_/])down$/i.test(title) && !/\bup\b/.test(title)) return false;
    if (/\bup\b/.test(title) && /\bdown\b/.test(title)) return null;
    if (/\bdown\b/.test(title) || /\bno\b/.test(title)) return false;
    if (/\bup\b/.test(title) || /\byes\b/.test(title)) return true;
    return null;
  }

  function alignPointsWithResult(points) {
    if (!points?.length) return points;
    let next = dedupeClosePoints(points);
    const result = readResolvedOutcome();
    if (!result) return next;
    const body =
      next.length > 8 ? next.slice(0, Math.max(1, next.length - 2)) : next;
    const bodyAvg = meanUp(body);
    if (bodyAvg == null) return next;
    if (result === "down") {
      if (bodyAvg >= 55) next = invertPoints(next);
      const tip = next[next.length - 1];
      if (tip && tip.up >= 55) {
        next = next.slice(0, -1).concat([{ t: tip.t, up: 0, down: 100 }]);
      }
    } else if (result === "up") {
      if (bodyAvg <= 45) next = invertPoints(next);
      const tip = next[next.length - 1];
      if (tip && tip.up <= 45) {
        next = next.slice(0, -1).concat([{ t: tip.t, up: 100, down: 0 }]);
      }
    }
    return dedupeClosePoints(next);
  }

  function pickUpMarketCandidate(candidates) {
    if (!candidates.length) return null;
    const scored = candidates
      .map((c) => {
        const pts = pointsFromDataEdges(c.dataEdges);
        return {
          ...c,
          points: pts,
          avg: meanUp(pts),
          last: pts[pts.length - 1]?.up,
        };
      })
      .filter((c) => c.points.length);
    if (!scored.length) return null;
    const result = readResolvedOutcome();
    let pool = scored;
    if (result === "down") {
      const lows = scored.filter((c) => (c.avg ?? 50) < 50);
      if (lows.length) pool = lows;
    } else if (result === "up") {
      const highs = scored.filter((c) => (c.avg ?? 50) > 50);
      if (highs.length) pool = highs;
    }
    const titled = pool.filter((c) => c.upLike === true);
    const use = titled.length ? titled : pool;
    return use.sort((a, b) => b.points.length - a.points.length)[0];
  }

  function seriesFromTimeseriesPayload(payload) {
    const pages = payload?.pages || (payload?.edges ? [payload] : null);
    if (!pages) return null;
    const byMarket = new Map();
    let fallbackIdx = 0;
    for (const page of pages) {
      for (const marketEdge of page?.edges || []) {
        const market = marketEdge?.node?.market;
        const id = String(
          market?.id ||
            market?.databaseId ||
            market?.title ||
            marketEdge?.cursor ||
            `m${fallbackIdx++}`
        );
        const dataEdges = marketEdge?.node?.data?.edges || [];
        if (!dataEdges.length) continue;
        const existing = byMarket.get(id);
        if (existing) existing.dataEdges.push(...dataEdges);
        else {
          byMarket.set(id, {
            market,
            dataEdges: dataEdges.slice(),
            upLike: isUpOutcomeMarket(market),
          });
        }
      }
    }
    const chosen = pickUpMarketCandidate(Array.from(byMarket.values()));
    if (!chosen) return null;
    const points = chosen.points || pointsFromDataEdges(chosen.dataEdges);
    const aligned = alignPointsWithResult(points);
    return aligned.length ? aligned : null;
  }

  function readBestTimeseriesFromReactCache(windowInfo) {
    if (!windowInfo?.from || !windowInfo?.to) return null;
    try {
      const client = findReactQueryClient();
      if (!client) return null;
      let best = null;
      for (const query of client.getQueryCache().getAll()) {
        const key = query.queryKey;
        if (!Array.isArray(key) || key[0] !== "categoryTimeseries") continue;
        if (key[1] !== windowInfo.slug) continue;
        const points = seriesFromTimeseriesPayload(query.state?.data);
        if (points && points.length > (best?.length || 0)) best = points;
      }
      return best;
    } catch {
      return null;
    }
  }

  function ensurePageBridge() {
    if (bridgeReady || document.documentElement.dataset.fcnBridge === "1") {
      bridgeReady = true;
      return;
    }
    if (document.getElementById("fcn-page-bridge")) {
      bridgeReady = true;
      document.documentElement.dataset.fcnBridge = "1";
      return;
    }
    const script = document.createElement("script");
    script.id = "fcn-page-bridge";
    script.src = chrome.runtime.getURL("page-bridge.js");
    script.async = false;
    script.onload = () => {
      bridgeReady = true;
      document.documentElement.dataset.fcnBridge = "1";
    };
    (document.documentElement || document.head).appendChild(script);
  }

  function graphqlRequestViaPage(query, variables) {
    ensurePageBridge();
    return new Promise((resolve, reject) => {
      const requestId = `fcn-gql-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}`;
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (
          !data ||
          data.source !== "fcn-predict-bridge" ||
          data.id !== requestId
        ) {
          return;
        }
        window.removeEventListener("message", onMessage);
        if (data.ok) resolve(data.result);
        else reject(new Error(data.error || "graphql bridge error"));
      };
      window.addEventListener("message", onMessage);
      const send = () => {
        window.postMessage(
          { source: "fcn-predict-request", id: requestId, query, variables },
          "*"
        );
      };
      if (bridgeReady || document.documentElement.dataset.fcnBridge === "1") {
        send();
      } else {
        setTimeout(send, 60);
      }
      setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error("graphql bridge timeout"));
      }, 12000);
    });
  }

  function graphqlRequestViaBackground(query, variables) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(
          { type: "fcn-graphql", query, variables },
          (response) => {
            if (chrome.runtime.lastError || !response) {
              reject(
                new Error(
                  chrome.runtime.lastError?.message ||
                    "background graphql failed"
                )
              );
              return;
            }
            if (response.ok) resolve(response.result);
            else reject(new Error(response.error || "graphql error"));
          }
        );
      } catch (error) {
        reject(error);
      }
    });
  }

  async function graphqlRequest(query, variables) {
    try {
      return await graphqlRequestViaPage(query, variables);
    } catch {
      return graphqlRequestViaBackground(query, variables);
    }
  }

  async function fetchTimeseriesHistory(windowInfo) {
    if (!windowInfo?.from || !windowInfo?.to) return null;

    // Same shape as Predict's Chance chart infinite query.
    const officialQuery = `
      query GetCategoryTimeseries(
        $categoryId: ID!
        $filter: TimeseriesFilterInput!
        $pagination: ForwardPaginationInput
      ) {
        category(id: $categoryId) {
          timeseries(filter: $filter, pagination: $pagination) {
            pageInfo { hasNextPage startCursor endCursor }
            edges {
              cursor
              node {
                market { id title status isTradingEnabled decimalPrecision }
                dataGranularity
                data {
                  pageInfo { hasNextPage startCursor endCursor }
                  edges { node { x y } }
                }
              }
            }
          }
        }
      }
    `;

    async function pullOfficial(filter, raw) {
      const byMarket = new Map();
      let after = null;
      let fallbackIdx = 0;
      for (let page = 0; page < 24; page += 1) {
        const json = await graphqlRequest(officialQuery, {
          categoryId: windowInfo.slug,
          filter,
          pagination: after ? { first: 50, after } : { first: 50 },
        });
        if (json?.errors?.length) {
          throw new Error(json.errors[0]?.message || "timeseries error");
        }
        const payload = json?.data?.category?.timeseries;
        if (!payload?.edges?.length) break;
        for (const marketEdge of payload.edges) {
          const market = marketEdge?.node?.market;
          const id = String(
            market?.id ||
              market?.title ||
              marketEdge?.cursor ||
              `m${fallbackIdx++}`
          );
          const dataEdges = marketEdge?.node?.data?.edges || [];
          if (!byMarket.has(id)) {
            byMarket.set(id, {
              market,
              dataEdges: [],
              upLike: isUpOutcomeMarket(market),
            });
          }
          if (dataEdges.length) byMarket.get(id).dataEdges.push(...dataEdges);
        }
        if (!payload.pageInfo?.hasNextPage || !payload.pageInfo?.endCursor) break;
        if (payload.pageInfo.endCursor === after) break;
        after = payload.pageInfo.endCursor;
      }
      const chosen = pickUpMarketCandidate(
        Array.from(byMarket.values()).filter((c) => c.dataEdges.length)
      );
      if (!chosen) return null;
      const points = chosen.points || pointsFromDataEdges(chosen.dataEdges);
      if (raw) return dedupeClosePoints(points);
      return alignPointsWithResult(points);
    }

    // Pre-start chance (Predict only keeps coarse 1m points before start).
    try {
      const pre = await pullOfficial(
        {
          from: windowInfo.from - PRE_START_S - 60,
          to: windowInfo.from - 1,
        },
        true
      );
      const lo = (windowInfo.from - PRE_START_S) * 1000;
      const hi = windowInfo.from * 1000;
      preApi.set(
        marketKey(),
        (pre || []).filter((p) => p.t >= lo && p.t < hi)
      );
    } catch {
      // optional
    }

    // Exact market window first (dense _1s when retained).
    let points = null;
    try {
      points = await pullOfficial({
        from: windowInfo.from,
        to: windowInfo.to,
      });
    } catch {
      points = null;
    }
    if ((points?.length || 0) >= 40) return points;

    // Some resolved markets only keep coarse _1m if the filter is wider.
    try {
      const pad = Math.max(900, windowInfo.seconds * 3);
      const coarse = await pullOfficial({
        from: windowInfo.from - pad,
        to: windowInfo.to + pad,
      });
      if ((coarse?.length || 0) > (points?.length || 0)) {
        const lo = windowInfo.from * 1000 - 1500;
        const hi = windowInfo.to * 1000 + 1500;
        const clipped = coarse.filter((p) => p.t >= lo && p.t <= hi);
        points = clipped.length ? clipped : coarse;
      }
    } catch {
      // keep exact
    }
    return points?.length ? points : null;
  }

  function downsample1s(points) {
    const out = [];
    for (const p of points) {
      const last = out[out.length - 1];
      if (last && Math.floor(last.t / 1000) === Math.floor(p.t / 1000)) {
        out[out.length - 1] = p;
      } else out.push(p);
    }
    return out;
  }

  // Swap the pre-start part of a series for the best pre-start data we have:
  // our own recorded asks if any, else Predict's coarse points.
  function withPreStart(list, windowInfo, key) {
    if (!windowInfo?.from) return list;
    const fromMs = windowInfo.from * 1000;
    const lo = fromMs - PRE_START_S * 1000;
    const inWin = list.filter((p) => p.t >= fromMs - 1500);
    const memOwn = list.filter((p) => p.own && p.t >= lo && p.t < fromMs);
    const stored = (preOwn.get(key) || []).filter(
      (p) => p.t >= lo && p.t < fromMs
    );
    const own = downsample1s(
      stored
        .concat(memOwn)
        .sort((a, b) => a.t - b.t)
    );
    const api = (preApi.get(key) || []).filter(
      (p) => p.t >= lo && p.t < fromMs
    );
    const trades = (preTrades.get(key) || []).filter(
      (p) => p.t >= lo && p.t < fromMs
    );
    let pre;
    if (own.length >= 3) pre = own;
    else if (trades.length) {
      // Predict's flat 50¢ placeholder until the first real trade.
      pre = api.filter((p) => p.t < trades[0].t).concat(trades);
    } else pre = api;
    return dedupeClosePoints(
      pre.concat(inWin).sort((a, b) => a.t - b.t)
    );
  }

  function replaceHistory(points, source, windowInfo) {
    const key = marketKey();
    let next = dedupeClosePoints(points || []);
    if (windowInfo?.to != null) {
      const endMs = windowInfo.to * 1000 + 1500;
      next = next.filter((p) => p.t <= endMs);
    }
    if (windowInfo?.from) {
      // Keep our own pre-start samples already in memory.
      const existingOwn = (histories.get(key) || []).filter((p) => p.own);
      next = withPreStart(
        next.concat(existingOwn.filter((p) => p.t < windowInfo.from * 1000)),
        windowInfo,
        key
      );
      next = next.filter((p) => p.t <= Date.now() + 500);
    }
    const live = isMarketLive(windowInfo);
    if (live) {
      const existing = histories.get(key) || [];
      const lastSeededT = next.length ? next[next.length - 1].t : 0;
      const liveTail = existing.filter(
        (p) => p.t > lastSeededT + 50 && p.t <= Date.now() + 500
      );
      next = next.concat(liveTail);
    }
    const merged = next.slice(-MAX_POINTS);
    histories.set(key, merged);
    historyMeta.set(key, {
      source,
      loadedAt: Date.now(),
      complete: true,
      sparse: merged.length > 0 && merged.length < 40,
    });
    const last = merged[merged.length - 1];
    if (last) {
      latestAsks = { up: last.up, down: last.down, source };
      viewEndMs = last.t;
      if (live) {
        followLive = true;
        viewSpanMs = 60000;
      } else {
        followLive = false;
        const spanMs = Math.max(last.t - merged[0].t, 60000);
        viewSpanMs = Math.max(MIN_SPAN_MS, Math.min(MAX_SPAN_MS, spanMs));
      }
    }
  }

  async function ensureTradeHistoryLoaded() {
    const windowInfo = parseMarketWindow();
    if (!windowInfo?.from) return false;
    const key = marketKey();
    const meta = historyMeta.get(key);
    const have = histories.get(key)?.length || 0;
    const retrySparse = sparseRetryDue(meta);

    if (
      (meta?.source === "history" || meta?.source === "cache") &&
      meta?.complete &&
      have >= 2 &&
      !retrySparse
    ) {
      return true;
    }
    if (
      (meta?.source === "history" || meta?.source === "cache") &&
      !retrySparse
    ) {
      historyMeta.delete(key);
      histories.set(key, []);
    }
    if (meta?.source === "empty") {
      if (Date.now() - (meta.failedAt || 0) < HISTORY_EMPTY_RETRY_MS) {
        return false;
      }
    } else if (
      meta?.source === "failed" &&
      Date.now() - (meta.failedAt || 0) < HISTORY_RETRY_MS
    ) {
      return false;
    }
    if (historyLoadPromise) return historyLoadPromise;

    historyLoadPromise = (async () => {
      if (retrySparse) {
        // Mark the attempt now so ticks don't pile up retries.
        meta.loadedAt = Date.now();
        meta.retries = (meta.retries || 0) + 1;
      }
      if (meta?.source !== "loading" && !retrySparse) {
        historyMeta.set(key, { source: "loading", loadedAt: Date.now() });
        if (metaEl) metaEl.textContent = "loading chance history…";
        if (emptyEl) {
          emptyEl.hidden = false;
          emptyEl.textContent = "Loading past UP/DOWN chance history…";
        }
      }

      let points = readBestTimeseriesFromReactCache(windowInfo);
      let source = "cache";
      for (let i = 0; i < 4 && (points?.length || 0) < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 300));
        const again = readBestTimeseriesFromReactCache(windowInfo);
        if ((again?.length || 0) > (points?.length || 0)) {
          points = again;
          source = "cache";
        }
      }

      if (!points?.length || points.length < 40) {
        try {
          const fetched = await fetchTimeseriesHistory(windowInfo);
          if (fetched?.length && fetched.length > (points?.length || 0)) {
            points = fetched;
            source = "history";
          }
        } catch {
          // keep cache
        }
      } else {
        points = alignPointsWithResult(points);
      }

      if (retrySparse) {
        if ((points?.length || 0) > have) {
          const retries = meta.retries;
          replaceHistory(points, source, windowInfo);
          const fresh = historyMeta.get(key);
          if (fresh) fresh.retries = retries;
          drawChart();
        }
        return true;
      }

      if (!points?.length) {
        historyMeta.set(key, {
          source: "empty",
          failedAt: Date.now(),
          complete: true,
        });
        if (metaEl) metaEl.textContent = "no chance history retained";
        if (emptyEl) {
          emptyEl.hidden = false;
          emptyEl.textContent =
            "Predict has no UP/DOWN chance history for this market.";
        }
        return false;
      }
      replaceHistory(points, source, windowInfo);
      return true;
    })()
      .catch(() => {
        if (retrySparse) return true;
        historyMeta.set(key, { source: "failed", failedAt: Date.now() });
        if (metaEl) metaEl.textContent = "history fetch failed";
        if (emptyEl) {
          emptyEl.hidden = false;
          emptyEl.textContent = "Couldn’t load UP/DOWN history.";
        }
        return false;
      })
      .finally(() => {
        historyLoadPromise = null;
      });

    return historyLoadPromise;
  }

  function parsePriceCell(text) {
    const raw = String(text || "")
      .replace(/\u00a0/g, " ")
      .trim();
    // Strict: only values like 49¢ / 49c, not "5m".
    const match = raw.match(/^(\d{1,3}(?:\.\d+)?)\s*¢$/);
    if (match) return Number(match[1]);
    const matchC = raw.match(/^(\d{1,3}(?:\.\d+)?)c$/i);
    return matchC ? Number(matchC[1]) : null;
  }

  function parseButtonAsk(text) {
    const raw = String(text || "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const match = raw.match(/^(UP|DOWN)\s+(\d{1,3}(?:\.\d+)?)\s*¢$/i);
    return match ? Number(match[2]) : null;
  }

  function findOrderBookRoot() {
    let label = null;
    for (const el of document.querySelectorAll("div, span")) {
      if ((el.textContent || "").trim() === "Trade Up") {
        label = el;
        break;
      }
    }
    if (!label) return null;

    let node = label;
    for (let i = 0; i < 12 && node; i += 1) {
      const prices = Array.from(node.querySelectorAll("div")).filter((el) =>
        parsePriceCell(el.textContent) != null
      );
      if (prices.length >= 6) return node;
      node = node.parentElement;
    }
    return null;
  }

  function readOrderBookAsks() {
    const rootBook = findOrderBookRoot();
    if (!rootBook) return null;

    const askPrices = [];
    const bidPrices = [];

    const rows = Array.from(
      rootBook.querySelectorAll("div.relative.flex.h-8, div[class*='h-8']")
    );

    for (const row of rows) {
      const cls = (row.className || "").toString();
      const priceEl = Array.from(row.querySelectorAll("div, span")).find(
        (el) => parsePriceCell((el.textContent || "").trim()) != null
      );
      if (!priceEl) continue;
      const price = parsePriceCell(priceEl.textContent.trim());
      if (price == null || price < 0 || price > 100) continue;

      if (cls.includes("neg-subtle") || cls.includes("hover:bg-neg")) {
        askPrices.push(price);
      } else if (cls.includes("pos-subtle") || cls.includes("hover:bg-pos")) {
        bidPrices.push(price);
      }
    }

    // Fallback: split by Last/Spread y position.
    if (!askPrices.length || !bidPrices.length) {
      let midY = null;
      for (const el of rootBook.querySelectorAll("div, span")) {
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (/^Last\b/i.test(t) || /^Spread\b/i.test(t)) {
          midY = el.getBoundingClientRect().y;
          break;
        }
      }
      if (midY != null) {
        for (const el of rootBook.querySelectorAll("div")) {
          const price = parsePriceCell((el.textContent || "").trim());
          if (price == null) continue;
          const y = el.getBoundingClientRect().y;
          if (y < midY) askPrices.push(price);
          else if (y > midY + 8) bidPrices.push(price);
        }
      }
    }

    if (!askPrices.length && !bidPrices.length) return null;

    const upAsk = askPrices.length ? Math.min(...askPrices) : null;
    const bestBid = bidPrices.length ? Math.max(...bidPrices) : null;
    const downAsk =
      bestBid != null ? Math.max(0, Math.min(100, 100 - bestBid)) : null;

    if (upAsk == null && downAsk == null) return null;
    return { up: upAsk, down: downAsk, source: "orderbook" };
  }

  function readButtonAsks() {
    let up = null;
    let down = null;
    for (const button of document.querySelectorAll("button")) {
      const text = (button.innerText || "").replace(/\s+/g, " ").trim();
      if (/^UP\b/i.test(text) && up == null) {
        const value = parseButtonAsk(text);
        if (value != null) up = value;
      } else if (/^DOWN\b/i.test(text) && down == null) {
        const value = parseButtonAsk(text);
        if (value != null) down = value;
      }
    }
    if (up == null && down == null) return null;
    return { up, down, source: "buttons" };
  }

  // Near resolution one side often has no asks at all (e.g. UP at 99–100¢
  // shows "No Asks" and the button reads "UP —"). Fill the missing side from
  // the other (they sum to ~100), then from the other source, then from the
  // last known value, so the line never drops out.
  function completeAsks(asks) {
    if (!asks) return null;
    let { up, down } = asks;
    if (up == null || down == null) {
      const other =
        asks.source === "orderbook" ? readButtonAsks() : readOrderBookAsks();
      if (up == null && other?.up != null) up = other.up;
      if (down == null && other?.down != null) down = other.down;
    }
    if (up == null && down != null) up = Math.max(0, Math.min(100, 100 - down));
    if (down == null && up != null) down = Math.max(0, Math.min(100, 100 - up));
    if (up == null) up = latestAsks.up;
    if (down == null) down = latestAsks.down;
    if (up == null && down == null) return null;
    return { up, down, source: asks.source };
  }

  function readBestAsks() {
    return completeAsks(readOrderBookAsks() || readButtonAsks());
  }

  function findInsertTarget() {
    const canvasNodes = Array.from(document.querySelectorAll("canvas")).filter(
      (node) => node.clientHeight >= 160 && node.clientWidth >= 200
    );
    if (!canvasNodes.length) return null;

    const priceCanvas = canvasNodes.sort(
      (a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight
    )[0];

    let card = priceCanvas;
    while (card && card !== document.body) {
      const cls = (card.className || "").toString();
      if (cls.includes("rounded-dialog") && cls.includes("bg-ui-card")) break;
      card = card.parentElement;
    }
    if (!card) return priceCanvas.parentElement;

    const parent = card.parentElement;
    if (parent && /flex/i.test((parent.className || "").toString())) {
      return parent;
    }
    return card;
  }

  function applyEnabledState() {
    if (!root || !toggleBtn || !bodyEl) return;
    const on = isEnabled();
    root.classList.toggle("fcn-off", !on);
    toggleBtn.textContent = on ? "On" : "Off";
    toggleBtn.setAttribute("aria-pressed", on ? "true" : "false");
    bodyEl.hidden = !on || overlayMode;
    root.classList.toggle("fcn-overlay-mode", overlayMode);
    if (overlayBtn) {
      overlayBtn.setAttribute("aria-pressed", overlayMode ? "true" : "false");
    }
    if (!on || !overlayMode) removeOverlay();
  }

  function teardownPanel() {
    removeOverlay();
    latestAxes = null;
    lastGoodAxes = null;
    if (root && root.parentElement) root.remove();
    root = null;
    svg = null;
    wrapEl = null;
    chartLayout = null;
    hideHover();
  }

  function ensurePanel() {
    if (!isPredictUpdownMarketPage()) {
      teardownPanel();
      return false;
    }
    const target = findInsertTarget();
    if (!target) return false;

    if (root && document.contains(root)) {
      if (root.previousElementSibling !== target) {
        target.insertAdjacentElement("afterend", root);
      }
      applyEnabledState();
      return true;
    }

    root = document.createElement("section");
    root.id = ROOT_ID;
    root.innerHTML = `
      <div class="fcn-head">
        <div class="fcn-head-left">
          <p class="fcn-title">Up / Down<span>asks / history</span></p>
          <button type="button" class="fcn-toggle" id="fcn-toggle" aria-pressed="true">On</button>
          <button type="button" class="fcn-mode-toggle" id="fcn-mode-toggle" aria-pressed="false" title="Draw Up/Down on Predict's price chart">On chart</button>
          <button type="button" class="fcn-btc-toggle" id="fcn-btc-toggle" aria-pressed="true" title="Show/hide price line">₿ Price</button>
        </div>
        <div class="fcn-odds">
          <span class="fcn-btc" id="fcn-btc-label">BTC —</span>
          <span class="fcn-up" id="fcn-up-label">UP —</span>
          <span class="fcn-down" id="fcn-down-label">DOWN —</span>
        </div>
      </div>
      <div class="fcn-body" id="fcn-body">
        <div class="fcn-canvas-wrap" id="fcn-canvas-wrap" title="Drag to pan · Scroll to zoom · Double-click for live">
          <svg id="fcn-chart-svg" viewBox="0 0 600 220" preserveAspectRatio="none" aria-hidden="true">
            <defs><linearGradient id="fcn-up-grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${UP_COLOR}" stop-opacity="0.22"></stop><stop offset="100%" stop-color="${UP_COLOR}" stop-opacity="0.02"></stop></linearGradient><clipPath id="fcn-plot-clip"><rect id="fcn-plot-clip-rect" x="0" y="0" width="0" height="0"></rect></clipPath></defs>
            <g id="fcn-grid"></g>
            <line id="fcn-btc-target" x1="-10" x2="-10" y1="0" y2="0" stroke="${BTC_COLOR}" stroke-opacity="0.4" stroke-width="1" stroke-dasharray="4 4"></line>
            <path id="fcn-btc-path" clip-path="url(#fcn-plot-clip)" fill="none" stroke="${BTC_COLOR}" stroke-width="1.2" stroke-opacity="0.85" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
            <circle id="fcn-btc-dot" r="2.5" fill="${BTC_COLOR}" cx="-10" cy="-10"></circle>
            <g id="fcn-btc-labels"></g>
            <path id="fcn-up-area" clip-path="url(#fcn-plot-clip)" fill="url(#fcn-up-grad)" stroke="none"></path>
            <path id="fcn-up-path" clip-path="url(#fcn-plot-clip)" fill="none" stroke="${UP_COLOR}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
            <path id="fcn-down-path" clip-path="url(#fcn-plot-clip)" fill="none" stroke="${DOWN_COLOR}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
            <circle id="fcn-up-dot" r="2.5" fill="${UP_COLOR}" vector-effect="non-scaling-stroke"></circle>
            <circle id="fcn-down-dot" r="2.5" fill="${DOWN_COLOR}" vector-effect="non-scaling-stroke"></circle>
            <line id="fcn-hover-line" x1="-10" x2="-10" y1="0" y2="0" stroke="rgba(255,255,255,0.28)" stroke-width="1" stroke-dasharray="3 3"></line>
            <circle id="fcn-hover-up" r="3.5" fill="${UP_COLOR}" stroke="#0b1016" stroke-width="1.2" cx="-10" cy="-10"></circle>
            <circle id="fcn-hover-down" r="3.5" fill="${DOWN_COLOR}" stroke="#0b1016" stroke-width="1.2" cx="-10" cy="-10"></circle>
            <circle id="fcn-hover-btc" r="3.5" fill="${BTC_COLOR}" stroke="#0b1016" stroke-width="1.2" cx="-10" cy="-10"></circle>
            <g id="fcn-y-labels"></g>
            <g id="fcn-x-labels"></g>
          </svg>
          <div class="fcn-hover" id="fcn-hover" hidden>
            <div class="fcn-hover-time" id="fcn-hover-time"></div>
            <div class="fcn-hover-up" id="fcn-hover-up-text"></div>
            <div class="fcn-hover-down" id="fcn-hover-down-text"></div>
            <div class="fcn-hover-btc" id="fcn-hover-btc-text"></div>
          </div>
          <div class="fcn-empty" id="fcn-empty">Loading UP/DOWN…</div>
        </div>
        <div class="fcn-foot">
          <span>Drag to pan · Scroll zoom · Double-click live</span>
          <span class="fcn-foot-right">
            <button type="button" class="fcn-reset" id="fcn-reset">Live</button>
            <span id="fcn-meta">sampling…</span>
          </span>
        </div>
      </div>
    `;

    target.insertAdjacentElement("afterend", root);
    svg = root.querySelector("#fcn-chart-svg");
    upPath = root.querySelector("#fcn-up-path");
    downPath = root.querySelector("#fcn-down-path");
    upDot = root.querySelector("#fcn-up-dot");
    downDot = root.querySelector("#fcn-down-dot");
    hoverLine = root.querySelector("#fcn-hover-line");
    hoverUpDot = root.querySelector("#fcn-hover-up");
    hoverDownDot = root.querySelector("#fcn-hover-down");
    hoverEl = root.querySelector("#fcn-hover");
    gridEl = root.querySelector("#fcn-grid");
    xLabelsEl = root.querySelector("#fcn-x-labels");
    yLabelsEl = root.querySelector("#fcn-y-labels");
    emptyEl = root.querySelector("#fcn-empty");
    upEl = root.querySelector("#fcn-up-label");
    downEl = root.querySelector("#fcn-down-label");
    metaEl = root.querySelector("#fcn-meta");
    toggleBtn = root.querySelector("#fcn-toggle");
    resetBtn = root.querySelector("#fcn-reset");
    bodyEl = root.querySelector("#fcn-body");
    wrapEl = root.querySelector("#fcn-canvas-wrap");
    btcPath = root.querySelector("#fcn-btc-path");
    btcDot = root.querySelector("#fcn-btc-dot");
    btcTargetLine = root.querySelector("#fcn-btc-target");
    btcLabelsEl = root.querySelector("#fcn-btc-labels");
    btcHeadEl = root.querySelector("#fcn-btc-label");
    btcToggleBtn = root.querySelector("#fcn-btc-toggle");
    hoverBtcDot = root.querySelector("#fcn-hover-btc");

    overlayBtn = root.querySelector("#fcn-mode-toggle");
    overlayBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setOverlayMode(!overlayMode);
    });

    btcToggleBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      btcEnabled = !btcEnabled;
      chrome.storage.local.set({ [BTC_STORAGE_KEY]: btcEnabled });
      applyBtcState();
      drawChart();
    });
    applyBtcState();

    toggleBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setEnabled(!isEnabled());
      if (isEnabled()) tick();
    });

    resetBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      followLive = true;
      viewEndMs = dataBounds().max;
      drawChart();
    });

    bindChartInteractions();

    if (resizeObserver) resizeObserver.disconnect();
    resizeObserver = new ResizeObserver(() => {
      if (isEnabled()) drawChart();
    });
    resizeObserver.observe(wrapEl);

    applyEnabledState();
    drawChart();
    return true;
  }

  function dataBounds() {
    const history = getHistory();
    const btcPts = btcEnabled ? getBtcState().points : [];
    if (!history.length && !btcPts.length) {
      const now = Date.now();
      return { min: now - viewSpanMs, max: now };
    }
    if (!history.length) {
      return { min: btcPts[0].t, max: btcPts[btcPts.length - 1].t };
    }
    const bounds = {
      min: history[0].t,
      max: history[history.length - 1].t,
    };
    // Let live BTC ticks extend the right edge slightly, but keep the
    // Up/Down series as the primary time anchor.
    if (btcPts.length) {
      const lastBtc = btcPts[btcPts.length - 1].t;
      if (lastBtc > bounds.max && lastBtc - bounds.max < 5000) {
        bounds.max = lastBtc;
      }
    }
    return bounds;
  }

  function clampView() {
    const bounds = dataBounds();
    viewSpanMs = Math.max(MIN_SPAN_MS, Math.min(MAX_SPAN_MS, viewSpanMs));

    if (followLive) {
      viewEndMs = bounds.max;
      return;
    }

    // Allow overscroll so the first/last points can move across the chart
    // instead of sticking to the left/right edge.
    const pad = viewSpanMs * 0.9;
    const minEnd = bounds.min - pad + viewSpanMs;
    const maxEnd = bounds.max + pad;
    viewEndMs = Math.min(maxEnd, Math.max(minEnd, viewEndMs));
  }

  function getVisibleWindow() {
    const bounds = dataBounds();
    clampView();
    const span = Math.max(MIN_SPAN_MS, viewSpanMs);
    const t1 = followLive ? bounds.max : viewEndMs;
    const t0 = t1 - span;
    return { t0, t1, span, bounds };
  }

  function bindChartInteractions() {
    if (!wrapEl || wrapEl.dataset.fcnBound === "1") return;
    wrapEl.dataset.fcnBound = "1";

    wrapEl.addEventListener(
      "wheel",
      (event) => {
        if (!isEnabled()) return;
        event.preventDefault();
        event.stopPropagation();

        const rect = wrapEl.getBoundingClientRect();
        const padL = PAD_L;
        const padR = PAD_R;
        const plotW = Math.max(1, rect.width - padL - padR);
        const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left - padL) / plotW));

        const visible = getVisibleWindow();
        const oldStart = visible.t0;
        const oldEnd = visible.t1;
        const anchor = oldStart + (oldEnd - oldStart) * ratio;
        const zoomIn = event.deltaY < 0;
        const nextSpan = zoomIn ? visible.span * 0.85 : visible.span * 1.18;
        viewSpanMs = Math.max(MIN_SPAN_MS, Math.min(MAX_SPAN_MS, nextSpan));
        viewEndMs = anchor + (1 - ratio) * viewSpanMs;
        const bounds = dataBounds();
        followLive =
          Math.abs(viewEndMs - bounds.max) < Math.max(750, viewSpanMs * 0.02);
        clampView();
        drawChart();
      },
      { passive: false }
    );

    wrapEl.addEventListener("pointerdown", (event) => {
      if (!isEnabled() || event.button !== 0) return;
      event.preventDefault();
      const visible = getVisibleWindow();
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        originEnd: visible.t1,
        originSpan: visible.span,
        moved: false,
      };
      wrapEl.classList.add("fcn-dragging");
      wrapEl.setPointerCapture(event.pointerId);
      followLive = false;
      hideHover();
    });

    wrapEl.addEventListener("pointermove", (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const rect = wrapEl.getBoundingClientRect();
      const padL = PAD_L;
      const padR = PAD_R;
      const plotW = Math.max(1, rect.width - padL - padR);
      const dx = event.clientX - dragState.startX;
      if (Math.abs(dx) > 2) dragState.moved = true;
      const dt = (-dx / plotW) * dragState.originSpan;
      viewSpanMs = dragState.originSpan;
      viewEndMs = dragState.originEnd + dt;
      followLive = false;
      clampView();
      drawChart();
    });

    function endDrag(event) {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      try {
        wrapEl.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      wrapEl.classList.remove("fcn-dragging");
      dragState = null;
      clampView();
      drawChart();
    }

    wrapEl.addEventListener("pointerup", endDrag);
    wrapEl.addEventListener("pointercancel", endDrag);

    wrapEl.addEventListener("dblclick", (event) => {
      event.preventDefault();
      followLive = true;
      viewEndMs = dataBounds().max;
      drawChart();
    });

    wrapEl.addEventListener("pointermove", (event) => {
      if (dragState) {
        hideHover();
        return;
      }
      updateHover(event.clientX);
    });

    wrapEl.addEventListener("pointerleave", () => {
      hideHover();
    });
  }

  function hideHover() {
    if (hoverEl) hoverEl.hidden = true;
    if (hoverLine) {
      hoverLine.setAttribute("x1", "-10");
      hoverLine.setAttribute("x2", "-10");
    }
    if (hoverUpDot) hoverUpDot.setAttribute("cx", "-10");
    if (hoverDownDot) hoverDownDot.setAttribute("cx", "-10");
    if (hoverBtcDot) hoverBtcDot.setAttribute("cx", "-10");
  }

  function sampleAtTime(history, timeMs) {
    if (!history.length) return null;
    if (timeMs <= history[0].t) return history[0];
    if (timeMs >= history[history.length - 1].t) {
      return history[history.length - 1];
    }
    for (let i = 1; i < history.length; i += 1) {
      if (history[i].t >= timeMs) {
        const prev = history[i - 1];
        const next = history[i];
        return timeMs - prev.t <= next.t - timeMs ? prev : next;
      }
    }
    return history[history.length - 1];
  }

  function updateHover(clientX) {
    if (!wrapEl || !chartLayout || !hoverEl || !isEnabled()) return;
    const history = getHistory();
    const btcScale = btcEnabled ? chartLayout.btcScale : null;
    if (history.length < 1 && !btcScale) {
      hideHover();
      return;
    }

    const rect = wrapEl.getBoundingClientRect();
    const { padL, padT, plotW, plotH, width, t0, span } = chartLayout;
    const localX = clientX - rect.left;
    const svgX = (localX / Math.max(1, rect.width)) * width;
    const clampedX = Math.min(padL + plotW, Math.max(padL, svgX));
    const ratio = (clampedX - padL) / Math.max(1, plotW);
    const timeMs = t0 + ratio * span;
    const point = history.length ? sampleAtTime(history, timeMs) : null;
    const btcPoint = btcScale ? btcSampleAt(timeMs) : null;
    const anchorT = point ? point.t : btcPoint ? btcPoint.t : null;
    if (anchorT == null) {
      hideHover();
      return;
    }

    const x = padL + ((anchorT - t0) / span) * plotW;
    if (x < padL - 1 || x > padL + plotW + 1) {
      hideHover();
      return;
    }

    function yAt(cents) {
      const v = Math.max(0, Math.min(100, Number(cents)));
      return padT + plotH * (1 - v / 100);
    }

    hoverLine.setAttribute("x1", String(x));
    hoverLine.setAttribute("x2", String(x));
    hoverLine.setAttribute("y1", String(padT));
    hoverLine.setAttribute("y2", String(padT + plotH));

    if (!point || point.up == null || Number.isNaN(Number(point.up))) {
      hoverUpDot.setAttribute("cx", "-10");
    } else {
      hoverUpDot.setAttribute("cx", String(x));
      hoverUpDot.setAttribute("cy", String(yAt(point.up)));
    }
    if (!point || point.down == null || Number.isNaN(Number(point.down))) {
      hoverDownDot.setAttribute("cx", "-10");
    } else {
      hoverDownDot.setAttribute("cx", String(x));
      hoverDownDot.setAttribute("cy", String(yAt(point.down)));
    }

    const btcText = hoverEl.querySelector("#fcn-hover-btc-text");
    if (btcPoint && Math.abs(btcPoint.t - anchorT) < 90000) {
      const bx = padL + ((btcPoint.t - t0) / span) * plotW;
      hoverBtcDot.setAttribute("cx", String(bx));
      hoverBtcDot.setAttribute("cy", String(btcScale.y(btcPoint.p)));
      const sym = btcScale.label;
      btcText.textContent =
        btcScale.target != null
          ? `${sym} ${fmtUsd(btcPoint.p, 2)} (${fmtDelta(btcPoint.p - btcScale.target)})`
          : `${sym} ${fmtUsd(btcPoint.p, 2)}`;
      btcText.hidden = false;
    } else {
      hoverBtcDot.setAttribute("cx", "-10");
      btcText.textContent = "";
      btcText.hidden = true;
    }

    const timeText = new Date(anchorT).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
    hoverEl.querySelector("#fcn-hover-time").textContent = timeText;
    hoverEl.querySelector("#fcn-hover-up-text").textContent =
      !point || point.up == null ? "UP —" : `UP ${Number(point.up).toFixed(1)}¢`;
    hoverEl.querySelector("#fcn-hover-down-text").textContent =
      !point || point.down == null
        ? "DOWN —"
        : `DOWN ${Number(point.down).toFixed(1)}¢`;

    const tipWidth = hoverEl.offsetWidth || 120;
    const leftPx = (x / width) * rect.width;
    const left = Math.min(
      rect.width - tipWidth - 8,
      Math.max(8, leftPx + 12)
    );
    hoverEl.style.left = `${left}px`;
    hoverEl.style.top = "10px";
    hoverEl.hidden = false;
  }

  function pushPoint(up, down, now) {
    const history = getHistory();
    const last = history[history.length - 1];
    if (last && now - last.t < SAMPLE_MS) {
      last.up = up;
      last.down = down;
      return history;
    }
    history.push({ t: now, up, down, own: true });
    const windowInfo = parseMarketWindow();
    if (windowInfo?.from && now < windowInfo.from * 1000) {
      const key = marketKey();
      const list = preOwn.get(key) || [];
      const lastOwn = list[list.length - 1];
      if (!lastOwn || Math.floor(lastOwn.t / 1000) !== Math.floor(now / 1000)) {
        list.push({ t: now, up, down, own: true });
      } else {
        lastOwn.up = up;
        lastOwn.down = down;
      }
      preOwn.set(key, list);
      preOwnDirty.add(key);
    }
    if (history.length > MAX_POINTS) {
      history.splice(0, history.length - MAX_POINTS);
    }
    return history;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const MATCH_LOG_QUERY = `
    query GetMatchEventLog(
      $filter: MatchEventLogFilterInput
      $pagination: ForwardPaginationInput
    ) {
      matchEventLog(filter: $filter, pagination: $pagination) {
        pageInfo { hasNextPage endCursor }
        edges { node { timestamp priceExecuted outcome { index name } } }
      }
    }
  `;

  function tradeToPoint(node) {
    const t = Date.parse(node?.timestamp);
    const price = Number(node?.priceExecuted) / 1e16; // wei -> cents
    if (!Number.isFinite(t) || !Number.isFinite(price)) return null;
    const name = String(node?.outcome?.name || "").toLowerCase();
    let isUp = null;
    if (name === "up" || name === "yes") isUp = true;
    else if (name === "down" || name === "no") isUp = false;
    else if (node?.outcome?.index === 1) isUp = true;
    else if (node?.outcome?.index === 2 || node?.outcome?.index === 0) isUp = false;
    if (isUp == null) return null;
    const up = Math.max(0, Math.min(100, isUp ? price : 100 - price));
    return { t, up, down: 100 - up };
  }

  // The feed returns newest-first, 150 per page, max 1000 per filter, with no
  // time filter. Busy markets have >1000 trades after start, so raise the
  // minimum trade size until the feed reaches back before the start.
  async function fetchPreStartTrades(windowInfo) {
    const fromMs = windowInfo.from * 1000;
    const lo = fromMs - PRE_START_S * 1000;
    let best = [];
    for (const minUsd of TRADE_MIN_USD_TIERS) {
      const pts = [];
      let after = null;
      let covered = false;
      for (let page = 0; page < 7; page += 1) {
        const json = await graphqlRequest(MATCH_LOG_QUERY, {
          filter: {
            categoryId: windowInfo.slug,
            minValueUsdtWei: `${minUsd}000000000000000000`,
          },
          pagination: after ? { first: 150, after } : { first: 150 },
        });
        if (json?.errors?.length) {
          if (/RATE_LIMIT/i.test(json.errors[0]?.message || "")) {
            throw new Error("rate limited");
          }
          break; // e.g. PAGINATION_LIMIT_REACHED
        }
        const conn = json?.data?.matchEventLog;
        const edges = conn?.edges || [];
        let oldest = Infinity;
        for (const edge of edges) {
          const p = tradeToPoint(edge?.node);
          if (!p) continue;
          oldest = Math.min(oldest, p.t);
          if (p.t >= lo && p.t < fromMs) pts.push(p);
        }
        if (oldest < lo || !conn?.pageInfo?.hasNextPage || !edges.length) {
          covered = true;
          break;
        }
        after = conn.pageInfo.endCursor;
        await sleep(1200);
      }
      if (pts.length >= best.length) best = pts;
      if (covered) break;
      await sleep(1500);
    }
    return dedupeClosePoints(best.sort((a, b) => a.t - b.t));
  }

  async function ensurePreStartTrades(windowInfo) {
    const key = marketKey();
    if (!windowInfo?.from || preTradesState.has(key)) return;
    if (Date.now() < windowInfo.from * 1000 + 5000) return;
    if ((preOwn.get(key) || []).length >= 3) return;
    preTradesState.set(key, "loading");
    const storeKey = PRE_TRADES_PREFIX + key;
    try {
      const stored = await chrome.storage.local.get(storeKey);
      let pts = Array.isArray(stored[storeKey])
        ? stored[storeKey].map(([t, up, down]) => ({ t, up, down }))
        : null;
      if (!pts) {
        pts = await fetchPreStartTrades(windowInfo);
        // Cache (also when empty) so each market is fetched once. Reuse the
        // pre-start index so old entries get pruned together.
        await chrome.storage.local.set({
          [storeKey]: pts.map((p) => [p.t, p.up, p.down]),
        });
        const idxObj = await chrome.storage.local.get(PRE_STORE_INDEX);
        let index = Array.isArray(idxObj[PRE_STORE_INDEX])
          ? idxObj[PRE_STORE_INDEX]
          : [];
        index = index.filter((k) => k !== key).concat([key]);
        const drop = index.slice(
          0,
          Math.max(0, index.length - PRE_STORE_MAX_MARKETS)
        );
        await chrome.storage.local.set({
          [PRE_STORE_INDEX]: index.slice(drop.length),
        });
        if (drop.length) {
          await chrome.storage.local.remove(
            drop.flatMap((k) => [PRE_STORE_PREFIX + k, PRE_TRADES_PREFIX + k])
          );
        }
      }
      preTrades.set(key, pts);
      preTradesState.set(key, "done");
      if (key === marketKey()) {
        histories.set(
          key,
          withPreStart(histories.get(key) || [], windowInfo, key)
        );
        drawChart();
      }
    } catch {
      // Rate limited / network: allow another try in a minute.
      preTradesState.set(key, "failed");
      setTimeout(() => {
        if (preTradesState.get(key) === "failed") preTradesState.delete(key);
      }, 60000);
    }
  }

  async function loadPreOwn(key) {
    if (preOwnLoaded.has(key)) return;
    preOwnLoaded.add(key);
    try {
      const storeKey = PRE_STORE_PREFIX + key;
      const stored = await chrome.storage.local.get(storeKey);
      const pts = Array.isArray(stored[storeKey]) ? stored[storeKey] : [];
      if (!pts.length) return;
      const merged = downsample1s(
        pts
          .map(([t, up, down]) => ({ t, up, down, own: true }))
          .concat(preOwn.get(key) || [])
          .sort((a, b) => a.t - b.t)
      );
      preOwn.set(key, merged);
      if (key === marketKey()) {
        histories.set(
          key,
          withPreStart(histories.get(key) || [], parseMarketWindow(), key)
        );
        drawChart();
      }
    } catch {
      // ignore
    }
  }

  async function savePreOwn() {
    if (!preOwnDirty.size || Date.now() - preSaveAt < 5000) return;
    preSaveAt = Date.now();
    const keys = Array.from(preOwnDirty);
    preOwnDirty.clear();
    try {
      const payload = {};
      for (const key of keys) {
        payload[PRE_STORE_PREFIX + key] = downsample1s(preOwn.get(key) || []).map(
          (p) => [p.t, p.up, p.down]
        );
      }
      const idxObj = await chrome.storage.local.get(PRE_STORE_INDEX);
      let index = Array.isArray(idxObj[PRE_STORE_INDEX])
        ? idxObj[PRE_STORE_INDEX]
        : [];
      index = index.filter((k) => !keys.includes(k)).concat(keys);
      const drop = index.slice(0, Math.max(0, index.length - PRE_STORE_MAX_MARKETS));
      index = index.slice(drop.length);
      payload[PRE_STORE_INDEX] = index;
      await chrome.storage.local.set(payload);
      if (drop.length) {
        await chrome.storage.local.remove(
          drop.flatMap((k) => [PRE_STORE_PREFIX + k, PRE_TRADES_PREFIX + k])
        );
      }
    } catch {
      // ignore
    }
  }

  function tick() {
    if (!ensurePanel()) return;
    if (!isEnabled()) return;

    const windowInfo = parseMarketWindow();
    const live = isMarketLive(windowInfo);
    if (windowInfo?.from) void loadPreOwn(marketKey());
    void savePreOwn();
    updateBtc(windowInfo, live);
    const asks = live ? readBestAsks() : null;
    if (asks) latestAsks = asks;

    const key = marketKey();
    const meta = historyMeta.get(key);
    if (
      windowInfo?.from &&
      (meta?.source === "history" ||
        meta?.source === "cache" ||
        meta?.source === "empty")
    ) {
      void ensurePreStartTrades(windowInfo);
    }
    const retrySparse = sparseRetryDue(meta);
    const historyReady =
      (meta?.source === "history" ||
        meta?.source === "cache" ||
        meta?.source === "empty") &&
      !retrySparse;
    const history = getHistory();
    const needsHistory =
      windowInfo?.from != null &&
      !historyReady &&
      (retrySparse || history.length < 5 || (!asks && history.length < 2));

    if (needsHistory) {
      void ensureTradeHistoryLoaded();
      if (!asks && getHistory().length < 2 && !live) {
        drawChart();
        return;
      }
    }

    if (live && asks) {
      pushPoint(asks.up, asks.down, Date.now());
      latestAsks = asks;
    } else if (live && latestAsks.up != null && latestAsks.down != null) {
      pushPoint(latestAsks.up, latestAsks.down, Date.now());
    } else {
      // Past / resolved: never append Date.now() samples.
      const points = getHistory();
      const last = points[points.length - 1];
      if (last) {
        latestAsks = {
          up: last.up,
          down: last.down,
          source: historyMeta.get(key)?.source || "history",
        };
      }
    }

    if (latestAsks.up == null && latestAsks.down == null) {
      if (meta?.source === "empty") {
        if (metaEl) metaEl.textContent = "no chance history retained";
        if (emptyEl) {
          emptyEl.hidden = false;
          emptyEl.textContent =
            "Predict has no UP/DOWN chance history for this market.";
        }
      } else if (meta?.source === "failed") {
        if (metaEl) metaEl.textContent = "history fetch failed";
      } else if (meta?.source === "loading") {
        if (metaEl) metaEl.textContent = "loading chance history…";
      } else if (metaEl) {
        metaEl.textContent = live
          ? "no order book asks yet"
          : "waiting for chance history…";
      }
      drawChart();
      return;
    }

    const points = getHistory();
    upEl.textContent =
      latestAsks.up == null
        ? "UP —"
        : `UP ${Number(latestAsks.up).toFixed(1)}¢`;
    downEl.textContent =
      latestAsks.down == null
        ? "DOWN —"
        : `DOWN ${Number(latestAsks.down).toFixed(1)}¢`;
    const source =
      historyMeta.get(key)?.source || latestAsks.source || (live ? "live" : "history");
    const sparse = historyMeta.get(key)?.sparse ? " · coarse" : "";
    metaEl.textContent = `${points.length} pts · ${source}${sparse}${
      live ? " · live" : ""
    }`;
    if (emptyEl) emptyEl.hidden = points.length > 1;
    drawChart();
  }

  function clearBtcDrawing() {
    if (btcPath) btcPath.setAttribute("d", "");
    if (btcDot) btcDot.setAttribute("cx", "-10");
    if (btcTargetLine) {
      btcTargetLine.setAttribute("x1", "-10");
      btcTargetLine.setAttribute("x2", "-10");
    }
    if (btcLabelsEl) btcLabelsEl.innerHTML = "";
  }

  function svgText(parent, x, y, text, opts = {}) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", "text");
    el.setAttribute("x", String(x));
    el.setAttribute("y", String(y));
    el.setAttribute("fill", opts.fill || "rgba(154,163,173,0.95)");
    el.setAttribute("font-size", String(opts.size || 11));
    el.setAttribute("font-family", "Segoe UI, system-ui, sans-serif");
    if (opts.anchor) el.setAttribute("text-anchor", opts.anchor);
    if (opts.weight) el.setAttribute("font-weight", opts.weight);
    el.textContent = text;
    parent.appendChild(el);
    return el;
  }

  // Draws the underlying price on its own scale, with the market's target
  // (strike / open) price pinned to the vertical middle of the chart (50¢).
  // Above the middle = price above target (Up winning), below = Down winning.
  function drawBtcOverlay(layout) {
    const { padL, padT, plotW, plotH, t0, t1, span } = layout;
    layout.btcScale = null;
    const windowInfo = parseMarketWindow();
    const label = (windowInfo?.asset || "btc").toUpperCase();
    const state = getBtcState();
    const pts = state.points;

    // Header readout
    if (btcHeadEl) {
      const last = pts[pts.length - 1];
      btcHeadEl.classList.remove("fcn-btc-above", "fcn-btc-below");
      if (!last) {
        btcHeadEl.textContent =
          state.status === "failed" ? `${label} unavailable` : `${label} —`;
      } else if (state.target != null) {
        const d = last.p - state.target;
        btcHeadEl.textContent = `${label} ${fmtUsd(last.p, 2)} · ${fmtDelta(d)}`;
        btcHeadEl.classList.add(d >= 0 ? "fcn-btc-above" : "fcn-btc-below");
        btcHeadEl.title = `Target ${fmtUsd(state.target, 2)}`;
      } else {
        btcHeadEl.textContent = `${label} ${fmtUsd(last.p, 2)}`;
      }
    }

    if (!btcEnabled || pts.length < 2) {
      clearBtcDrawing();
      return;
    }

    const visible = pts.filter((pt) => pt.t >= t0 && pt.t <= t1);
    if (!visible.length) {
      clearBtcDrawing();
      return;
    }

    const center = state.target != null ? state.target : visible[0].p;
    let maxDev = 0;
    for (const pt of visible) {
      maxDev = Math.max(maxDev, Math.abs(pt.p - center));
    }
    // Minimum half-range ≈ 0.02% of price (≈$18 at $90k) so tiny wiggles
    // don't look like huge swings; 12% headroom at the edges.
    const range = Math.max(maxDev * 1.12, center * 0.0002);
    const midY = padT + plotH / 2;
    const y = (p) => {
      const v = midY - ((p - center) / range) * (plotH / 2);
      return Math.max(padT, Math.min(padT + plotH, v));
    };
    const x = (t) => padL + ((t - t0) / span) * plotW;

    layout.btcScale = { y, target: state.target, center, range, label };

    // Path: include one point either side of the window; clip handles edges.
    const parts = [];
    let started = false;
    for (let i = 0; i < pts.length; i += 1) {
      const pt = pts[i];
      const next = pts[i + 1];
      if (pt.t < t0 && next && next.t < t0) continue;
      parts.push(`${started ? "L" : "M"}${x(pt.t).toFixed(1)} ${y(pt.p).toFixed(1)}`);
      started = true;
      if (pt.t > t1) break;
    }
    btcPath.setAttribute("d", parts.join(" "));

    const head = pts[pts.length - 1];
    if (head.t >= t0 && head.t <= t1 + 1000) {
      btcDot.setAttribute("cx", String(x(head.t)));
      btcDot.setAttribute("cy", String(y(head.p)));
    } else {
      btcDot.setAttribute("cx", "-10");
    }

    // Target line through the middle + scale labels on the left.
    btcTargetLine.setAttribute("x1", String(padL));
    btcTargetLine.setAttribute("x2", String(padL + plotW));
    btcTargetLine.setAttribute("y1", String(midY));
    btcTargetLine.setAttribute("y2", String(midY));

    btcLabelsEl.innerHTML = "";
    const tag = state.target != null ? "Target" : "Start";
    const rx = padL + plotW - 4;
    svgText(btcLabelsEl, rx, midY - 5, `${tag} ${fmtUsd(center, 2)}`, {
      fill: BTC_COLOR,
      size: 10,
      weight: "600",
      anchor: "end",
    });
    const off = range * 0.75;
    const yTop = y(center + off);
    const yBot = y(center - off);
    svgText(btcLabelsEl, rx, yTop + 4, `${fmtDelta(off)}  ${fmtUsd(center + off)}`, {
      fill: "rgba(247,165,49,0.6)",
      size: 9.5,
      anchor: "end",
    });
    svgText(btcLabelsEl, rx, yBot + 4, `${fmtDelta(-off)}  ${fmtUsd(center - off)}`, {
      fill: "rgba(247,165,49,0.6)",
      size: 9.5,
      anchor: "end",
    });
  }

  function startMarker(parent, x, yTop, yBottom) {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", String(x));
    line.setAttribute("x2", String(x));
    line.setAttribute("y1", String(yTop));
    line.setAttribute("y2", String(yBottom));
    line.setAttribute("stroke", "rgba(255,255,255,0.35)");
    line.setAttribute("stroke-width", "1");
    line.setAttribute("stroke-dasharray", "3 3");
    parent.appendChild(line);
    svgText(parent, x + 4, yTop + 10, "Start", {
      fill: "rgba(220,225,232,0.75)",
      size: 9.5,
      weight: "600",
    });
  }

  function gridLine(x1, y1, x2, y2) {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", String(x1));
    line.setAttribute("x2", String(x2));
    line.setAttribute("y1", String(y1));
    line.setAttribute("y2", String(y2));
    line.setAttribute("stroke", "rgba(255,255,255,0.06)");
    line.setAttribute("stroke-width", "1");
    gridEl.appendChild(line);
  }

  const TICK_STEPS_MS = [
    1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000,
    900000, 1800000, 3600000,
  ];

  function niceTimeTicks(t0, t1, plotW) {
    const target = Math.max(3, Math.min(7, Math.floor(plotW / 140)));
    const span = t1 - t0;
    const step =
      TICK_STEPS_MS.find((s) => span / s <= target) ||
      TICK_STEPS_MS[TICK_STEPS_MS.length - 1];
    const ticks = [];
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) ticks.push(t);
    return ticks;
  }

  function fmtClock(t) {
    return new Date(t).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }

  function drawChart() {
    if (!svg || !root || !isEnabled()) return;
    if (overlayMode) {
      drawOverlay();
      // Keep the header readouts (BTC price) fresh even with the panel hidden.
      drawBtcOverlay({ padL: 0, padT: 0, plotW: 1, plotH: 1, t0: 0, t1: 0, span: 1 });
      return;
    }
    const wrap = wrapEl || root.querySelector(".fcn-canvas-wrap");
    if (!wrap) return;

    const width = Math.max(320, wrap.clientWidth || 600);
    const height = Math.max(180, wrap.clientHeight || 220);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const padL = PAD_L;
    const padR = PAD_R;
    const padT = 10;
    const padB = 24;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    const clipRect = svg.querySelector("#fcn-plot-clip-rect");
    if (clipRect) {
      clipRect.setAttribute("x", String(padL));
      clipRect.setAttribute("y", String(padT - 4));
      clipRect.setAttribute("width", String(plotW));
      clipRect.setAttribute("height", String(plotH + 8));
    }

    gridEl.innerHTML = "";
    yLabelsEl.innerHTML = "";
    xLabelsEl.innerHTML = "";

    const border = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    border.setAttribute("x", String(padL));
    border.setAttribute("y", String(padT));
    border.setAttribute("width", String(plotW));
    border.setAttribute("height", String(plotH));
    border.setAttribute("fill", "none");
    border.setAttribute("stroke", "rgba(255,255,255,0.10)");
    border.setAttribute("stroke-width", "1");
    gridEl.appendChild(border);
    for (let pct = 0; pct <= 100; pct += 25) {
      const y = padT + plotH * (1 - pct / 100);
      gridLine(padL, y, padL + plotW, y);
      svgText(yLabelsEl, padL - 6, y + 3.5, `${pct}¢`, {
        anchor: "end",
        size: 10,
      });
    }

    const history = getHistory();
    const btcCount = btcEnabled ? getBtcState().points.length : 0;
    if (history.length < 2 && btcCount < 2) {
      upPath.setAttribute("d", "");
      downPath.setAttribute("d", "");
      upDot.setAttribute("cx", "-10");
      downDot.setAttribute("cx", "-10");
      drawBtcOverlay({ padL, padT, plotW, plotH, t0: 0, t1: 0, span: 1 });
      chartLayout = null;
      return;
    }

    const visible = getVisibleWindow();
    const t0 = visible.t0;
    const t1 = visible.t1;
    const span = Math.max(1, visible.span);
    chartLayout = {
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
      width,
      height,
      t0,
      t1,
      span,
      btcScale: null,
    };

    if (resetBtn) {
      resetBtn.classList.toggle("fcn-active", followLive);
      resetBtn.textContent = followLive ? "Live" : "Jump live";
    }

    function xAt(t) {
      return padL + ((t - t0) / span) * plotW;
    }
    function yAt(cents) {
      const v = Math.max(0, Math.min(100, Number(cents)));
      return padT + plotH * (1 - v / 100);
    }

    drawBtcOverlay(chartLayout);

    function buildPath(getter) {
      const parts = [];
      let prev = null;
      for (const point of history) {
        const value = getter(point);
        if (value == null || Number.isNaN(Number(value))) continue;
        const v = Number(value);
        if (point.t < t0) {
          prev = { t: point.t, v };
          continue;
        }
        if (prev && parts.length === 0 && point.t > t0) {
          // Enter the viewport with an interpolated sample — no fake vertical spike.
          const ratio =
            point.t === prev.t ? 1 : (t0 - prev.t) / (point.t - prev.t);
          const v0 = prev.v + (v - prev.v) * Math.min(1, Math.max(0, ratio));
          parts.push(`M${xAt(t0).toFixed(1)} ${yAt(v0).toFixed(1)}`);
          parts.push(`L${xAt(point.t).toFixed(1)} ${yAt(v).toFixed(1)}`);
        } else {
          parts.push(
            `${parts.length ? "L" : "M"}${xAt(point.t).toFixed(1)} ${yAt(v).toFixed(1)}`
          );
        }
        prev = { t: point.t, v };
        if (point.t > t1) break;
      }
      return parts.join(" ");
    }

    const upArea = svg.querySelector("#fcn-up-area");
    if (history.length >= 2) {
      const upD = buildPath((point) => point.up);
      upPath.setAttribute("d", upD);
      downPath.setAttribute("d", buildPath((point) => point.down));
      const xs = upD.match(/[ML](-?[\d.]+)/g) || [];
      if (upArea && xs.length >= 2) {
        const firstX = xs[0].slice(1);
        const lastX = xs[xs.length - 1].slice(1);
        const baseY = (padT + plotH).toFixed(1);
        upArea.setAttribute(
          "d",
          `${upD} L${lastX} ${baseY} L${firstX} ${baseY} Z`
        );
      } else if (upArea) upArea.setAttribute("d", "");
    } else {
      upPath.setAttribute("d", "");
      downPath.setAttribute("d", "");
      if (upArea) upArea.setAttribute("d", "");
    }

    // Head dots always track the latest sample, not the first path vertex.
    const head = history[history.length - 1];
    if (head && head.t >= t0 && head.t <= t1 + SAMPLE_MS) {
      const hx = xAt(head.t);
      if (head.up == null || Number.isNaN(Number(head.up))) {
        upDot.setAttribute("cx", "-10");
      } else {
        upDot.setAttribute("cx", String(hx));
        upDot.setAttribute("cy", String(yAt(head.up)));
      }
      if (head.down == null || Number.isNaN(Number(head.down))) {
        downDot.setAttribute("cx", "-10");
      } else {
        downDot.setAttribute("cx", String(hx));
        downDot.setAttribute("cy", String(yAt(head.down)));
      }
    } else {
      upDot.setAttribute("cx", "-10");
      downDot.setAttribute("cx", "-10");
    }

    const win = parseMarketWindow();
    if (win?.from) {
      const sxp = xAt(win.from * 1000);
      if (sxp >= padL && sxp <= padL + plotW) {
        startMarker(gridEl, sxp, padT, padT + plotH);
      }
    }

    for (const t of niceTimeTicks(t0, t1, plotW)) {
      const x = xAt(t);
      gridLine(x, padT, x, padT + plotH);
      svgText(xLabelsEl, x, height - 7, fmtClock(t), {
        anchor: "middle",
        size: 10,
      });
    }
  }

  function onRouteMaybeChanged() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    latestAsks = { up: null, down: null };
    followLive = true;
    viewSpanMs = 60000;
    dragState = null;
    historyLoadPromise = null;
    teardownPanel();
    scheduleInject();
  }

  function scheduleInject() {
    if (injectTimer) clearTimeout(injectTimer);
    injectTimer = setTimeout(() => {
      if (!isPredictUpdownMarketPage()) {
        teardownPanel();
        return;
      }
      ensurePanel();
      tick();
    }, 120);
  }

  function start() {
    lastPath = location.pathname;
    window.addEventListener("message", onAxesMessage);
    Promise.all([loadEnabled(), loadBtcEnabled(), loadOverlayMode()]).then(() =>
      scheduleInject()
    );

    if (sampleTimer) clearInterval(sampleTimer);
    sampleTimer = setInterval(tick, SAMPLE_MS);

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.type !== "fcn-set-chart-enabled") return;
      setEnabled(message.enabled !== false, false);
      if (isEnabled()) tick();
      sendResponse({ ok: true, enabled: isEnabled() });
      return true;
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[STORAGE_KEY]) return;
      setEnabled(changes[STORAGE_KEY].newValue !== false, false);
      if (isEnabled()) tick();
    });

    const observer = new MutationObserver(() => {
      onRouteMaybeChanged();
      if (!root || !document.contains(root)) scheduleInject();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    window.addEventListener("popstate", onRouteMaybeChanged);
    const push = history.pushState;
    const replace = history.replaceState;
    history.pushState = function (...args) {
      const result = push.apply(this, args);
      onRouteMaybeChanged();
      return result;
    };
    history.replaceState = function (...args) {
      const result = replace.apply(this, args);
      onRouteMaybeChanged();
      return result;
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
