(() => {
  const ROOT_ID = "fcn-updown-chart";
  const STORAGE_KEY = "fcnUpdownChartEnabled";
  const MAX_POINTS = 1200;
  const SAMPLE_MS = 200;
  const MIN_SPAN_MS = 5000;
  const MAX_SPAN_MS = 30 * 60 * 1000;
  const histories = new Map();

  let root = null;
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

  function readBestAsks() {
    return readOrderBookAsks() || readButtonAsks();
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
    bodyEl.hidden = !on;
  }

  function teardownPanel() {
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
          <p class="fcn-title">Up / Down<span>order book asks</span></p>
          <button type="button" class="fcn-toggle" id="fcn-toggle" aria-pressed="true">On</button>
        </div>
        <div class="fcn-odds">
          <span class="fcn-up" id="fcn-up-label">UP —</span>
          <span class="fcn-down" id="fcn-down-label">DOWN —</span>
        </div>
      </div>
      <div class="fcn-body" id="fcn-body">
        <div class="fcn-canvas-wrap" id="fcn-canvas-wrap" title="Drag to pan · Scroll to zoom · Double-click for live">
          <svg id="fcn-chart-svg" viewBox="0 0 600 220" preserveAspectRatio="none" aria-hidden="true">
            <g id="fcn-grid"></g>
            <path id="fcn-up-path" fill="none" stroke="#3dd68c" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
            <path id="fcn-down-path" fill="none" stroke="#f07178" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
            <circle id="fcn-up-dot" r="4" fill="#3dd68c" vector-effect="non-scaling-stroke"></circle>
            <circle id="fcn-down-dot" r="4" fill="#f07178" vector-effect="non-scaling-stroke"></circle>
            <line id="fcn-hover-line" x1="-10" x2="-10" y1="0" y2="0" stroke="rgba(255,255,255,0.35)" stroke-width="1" stroke-dasharray="4 4"></line>
            <circle id="fcn-hover-up" r="4.5" fill="#3dd68c" stroke="#0b1016" stroke-width="1.5" cx="-10" cy="-10"></circle>
            <circle id="fcn-hover-down" r="4.5" fill="#f07178" stroke="#0b1016" stroke-width="1.5" cx="-10" cy="-10"></circle>
            <g id="fcn-y-labels"></g>
            <g id="fcn-x-labels"></g>
          </svg>
          <div class="fcn-hover" id="fcn-hover" hidden>
            <div class="fcn-hover-time" id="fcn-hover-time"></div>
            <div class="fcn-hover-up" id="fcn-hover-up-text"></div>
            <div class="fcn-hover-down" id="fcn-hover-down-text"></div>
          </div>
          <div class="fcn-empty" id="fcn-empty">Reading order book…</div>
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
    if (!history.length) {
      const now = Date.now();
      return { min: now - viewSpanMs, max: now };
    }
    return {
      min: history[0].t,
      max: history[history.length - 1].t,
    };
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
        const padL = 10;
        const padR = 44;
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
      const padL = 10;
      const padR = 44;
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
    if (history.length < 1) {
      hideHover();
      return;
    }

    const rect = wrapEl.getBoundingClientRect();
    const {
      padL,
      padR,
      padT,
      plotW,
      plotH,
      width,
      height,
      t0,
      t1,
      span,
    } = chartLayout;
    const localX = clientX - rect.left;
    const svgX = (localX / Math.max(1, rect.width)) * width;
    const clampedX = Math.min(padL + plotW, Math.max(padL, svgX));
    const ratio = (clampedX - padL) / Math.max(1, plotW);
    const timeMs = t0 + ratio * span;
    const point = sampleAtTime(history, timeMs);
    if (!point) {
      hideHover();
      return;
    }

    const x = padL + ((point.t - t0) / span) * plotW;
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

    if (point.up == null || Number.isNaN(Number(point.up))) {
      hoverUpDot.setAttribute("cx", "-10");
    } else {
      hoverUpDot.setAttribute("cx", String(x));
      hoverUpDot.setAttribute("cy", String(yAt(point.up)));
    }
    if (point.down == null || Number.isNaN(Number(point.down))) {
      hoverDownDot.setAttribute("cx", "-10");
    } else {
      hoverDownDot.setAttribute("cx", String(x));
      hoverDownDot.setAttribute("cy", String(yAt(point.down)));
    }

    const timeText = new Date(point.t).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
    hoverEl.querySelector("#fcn-hover-time").textContent = timeText;
    hoverEl.querySelector("#fcn-hover-up-text").textContent =
      point.up == null ? "UP —" : `UP ${Number(point.up).toFixed(1)}¢`;
    hoverEl.querySelector("#fcn-hover-down-text").textContent =
      point.down == null ? "DOWN —" : `DOWN ${Number(point.down).toFixed(1)}¢`;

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
    history.push({ t: now, up, down });
    if (history.length > MAX_POINTS) {
      history.splice(0, history.length - MAX_POINTS);
    }
    return history;
  }

  function tick() {
    if (!ensurePanel()) return;
    if (!isEnabled()) return;

    const asks = readBestAsks();
    if (asks) latestAsks = asks;

    if (latestAsks.up == null && latestAsks.down == null) {
      if (metaEl) metaEl.textContent = "no order book asks yet";
      return;
    }

    const now = Date.now();
    const history = pushPoint(latestAsks.up, latestAsks.down, now);

    upEl.textContent =
      latestAsks.up == null ? "UP —" : `UP ${latestAsks.up.toFixed(1)}¢`;
    downEl.textContent =
      latestAsks.down == null ? "DOWN —" : `DOWN ${latestAsks.down.toFixed(1)}¢`;
    metaEl.textContent = `${history.length} pts · ${latestAsks.source || "live"}`;
    if (emptyEl) emptyEl.hidden = history.length > 1;
    drawChart();
  }

  function drawChart() {
    if (!svg || !root || !isEnabled()) return;
    const wrap = wrapEl || root.querySelector(".fcn-canvas-wrap");
    if (!wrap) return;

    const width = Math.max(320, wrap.clientWidth || 600);
    const height = Math.max(180, wrap.clientHeight || 220);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const padL = 10;
    const padR = 44;
    const padT = 12;
    const padB = 26;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    gridEl.innerHTML = "";
    yLabelsEl.innerHTML = "";
    xLabelsEl.innerHTML = "";

    for (let pct = 0; pct <= 100; pct += 20) {
      const y = padT + plotH * (1 - pct / 100);
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("x1", String(padL));
      line.setAttribute("x2", String(padL + plotW));
      line.setAttribute("y1", String(y));
      line.setAttribute("y2", String(y));
      line.setAttribute("stroke", "rgba(255,255,255,0.08)");
      line.setAttribute("stroke-width", "1");
      gridEl.appendChild(line);

      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("x", String(padL + plotW + 6));
      label.setAttribute("y", String(y + 3));
      label.setAttribute("fill", "rgba(154,163,173,0.95)");
      label.setAttribute("font-size", "11");
      label.setAttribute("font-family", "Segoe UI, system-ui, sans-serif");
      label.textContent = `${pct}¢`;
      yLabelsEl.appendChild(label);
    }

    const history = getHistory();
    if (history.length < 2) {
      upPath.setAttribute("d", "");
      downPath.setAttribute("d", "");
      upDot.setAttribute("cx", "-10");
      downDot.setAttribute("cx", "-10");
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

    upPath.setAttribute("d", buildPath((point) => point.up));
    downPath.setAttribute("d", buildPath((point) => point.down));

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

    for (let i = 0; i <= 4; i += 1) {
      const t = t0 + (span * i) / 4;
      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("x", String(xAt(t)));
      label.setAttribute("y", String(height - 6));
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("fill", "rgba(154,163,173,0.95)");
      label.setAttribute("font-size", "11");
      label.setAttribute("font-family", "Segoe UI, system-ui, sans-serif");
      label.textContent = new Date(t).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      });
      xLabelsEl.appendChild(label);
    }
  }

  function onRouteMaybeChanged() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    latestAsks = { up: null, down: null };
    followLive = true;
    viewSpanMs = 60000;
    dragState = null;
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
    loadEnabled().then(() => scheduleInject());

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
