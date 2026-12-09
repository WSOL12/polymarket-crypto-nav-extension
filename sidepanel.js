const hintEl = document.getElementById("hint");
const titleEl = document.getElementById("title");
const rangeEl = document.getElementById("range");
const siteEl = document.getElementById("site");
const prevBtn = document.getElementById("prev");
const nextBtn = document.getElementById("next");
const liveBtn = document.getElementById("live");
const chartToggleBtn = document.getElementById("chartToggle");

const CHART_ENABLED_KEY = "fcnUpdownChartEnabled";

let activeTabId = null;
let activeUrl = "";
let chartEnabled = true;

function renderChartToggle() {
  chartToggleBtn.textContent = chartEnabled ? "Chart: On" : "Chart: Off";
  chartToggleBtn.setAttribute("aria-pressed", chartEnabled ? "true" : "false");
}

async function loadChartToggle() {
  const stored = await chrome.storage.local.get(CHART_ENABLED_KEY);
  chartEnabled = stored[CHART_ENABLED_KEY] !== false;
  renderChartToggle();
}

async function setChartEnabled(on) {
  chartEnabled = on;
  renderChartToggle();
  await chrome.storage.local.set({ [CHART_ENABLED_KEY]: on });
  if (!activeTabId) return;
  try {
    await chrome.tabs.sendMessage(activeTabId, {
      type: "fcn-set-chart-enabled",
      enabled: on,
    });
  } catch {
    // Content script only exists on predict.fun tabs.
  }
}

chartToggleBtn.addEventListener("click", () => {
  setChartEnabled(!chartEnabled);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[CHART_ENABLED_KEY]) return;
  chartEnabled = changes[CHART_ENABLED_KEY].newValue !== false;
  renderChartToggle();
});

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function setUnavailable(message) {
  hintEl.hidden = false;
  hintEl.textContent = message;
  titleEl.hidden = true;
  rangeEl.hidden = true;
  siteEl.hidden = true;
  prevBtn.disabled = true;
  nextBtn.disabled = true;
  liveBtn.disabled = true;
}

function setAvailable(info) {
  const view = formatWindow(info);
  hintEl.hidden = true;
  titleEl.hidden = false;
  rangeEl.hidden = false;
  siteEl.hidden = false;
  titleEl.textContent = view.title;
  rangeEl.textContent = view.range;
  siteEl.textContent = view.site;
  prevBtn.disabled = false;
  nextBtn.disabled = false;
  liveBtn.disabled = false;
}

async function refresh() {
  const tab = await getActiveTab();
  if (!tab?.id || !tab.url) {
    activeTabId = null;
    activeUrl = "";
    setUnavailable("No active tab found.");
    return;
  }

  activeTabId = tab.id;
  activeUrl = tab.url;

  const info = parseMarketUrl(tab.url);
  if (!info) {
    setUnavailable(
      "Open a crypto up/down event on future.news, polymarket.com, or predict.fun, then click the buttons."
    );
    return;
  }

  setAvailable(info);
}

async function go(direction) {
  if (!activeTabId || !activeUrl) return;
  const next =
    direction === 0 ? liveUrl(activeUrl) : stepUrl(activeUrl, direction);
  if (!next || next === activeUrl) return;
  await chrome.tabs.update(activeTabId, { url: next });
}

prevBtn.addEventListener("click", () => go(-1));
nextBtn.addEventListener("click", () => go(1));
liveBtn.addEventListener("click", () => go(0));

chrome.tabs.onActivated.addListener(() => {
  refresh();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === activeTabId && (changeInfo.url || changeInfo.status === "complete")) {
    refresh();
  }
});

loadChartToggle();
refresh();
setInterval(refresh, 1500);
