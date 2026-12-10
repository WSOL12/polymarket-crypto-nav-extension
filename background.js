chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

const BINANCE_BASES = [
  "https://data-api.binance.vision",
  "https://api.binance.com",
  "https://api.binance.us",
];
let binanceBaseIdx = 0;

async function binanceGet(path) {
  let lastError = null;
  for (let i = 0; i < BINANCE_BASES.length; i += 1) {
    const idx = (binanceBaseIdx + i) % BINANCE_BASES.length;
    try {
      const res = await fetch(BINANCE_BASES[idx] + path);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      binanceBaseIdx = idx;
      return json;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("binance unreachable");
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "fcn-binance") return false;
  binanceGet(String(message.path || ""))
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) =>
      sendResponse({
        ok: false,
        error: String(error && error.message ? error.message : error),
      })
    );
  return true;
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "fcn-graphql") return false;

  (async () => {
    try {
      const res = await fetch("https://graphql.predict.fun/graphql", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          query: message.query,
          variables: message.variables || {},
        }),
      });
      const result = await res.json();
      sendResponse({ ok: true, result });
    } catch (error) {
      sendResponse({
        ok: false,
        error: String(error && error.message ? error.message : error),
      });
    }
  })();

  return true;
});
