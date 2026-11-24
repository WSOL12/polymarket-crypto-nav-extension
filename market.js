const INTERVALS = {
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400,
  "24h": 86400,
};

const SHORT_RE = /^([a-z0-9]+)-updown-(5m|15m|1h|4h|1d|24h)-(\d+)(?:\/.*)?$/i;
const LONG_RE = /^([a-z0-9]+)-up-or-down-(1h|1d|24h)-(\d+)(?:\/.*)?$/i;

function parseMarketUrl(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^www\./, "");
  if (
    host !== "future.news" &&
    host !== "polymarket.com" &&
    host !== "predict.fun"
  ) {
    return null;
  }

  const parts = url.pathname.split("/").filter(Boolean);
  const eventIdx = parts.findIndex((p) => {
    const segment = p.toLowerCase();
    return segment === "event" || segment === "market";
  });
  if (eventIdx === -1 || !parts[eventIdx + 1]) return null;

  const slug = parts[eventIdx + 1];
  let match = slug.match(SHORT_RE);
  if (match) {
    return {
      url,
      host,
      kind: "short",
      asset: match[1].toLowerCase(),
      interval: match[2].toLowerCase(),
      epoch: Number(match[3]),
      slug,
      eventIdx,
      parts,
    };
  }

  match = slug.match(LONG_RE);
  if (match) {
    return {
      url,
      host,
      kind: "long",
      asset: match[1].toLowerCase(),
      interval: match[2].toLowerCase(),
      epoch: Number(match[3]),
      slug,
      eventIdx,
      parts,
    };
  }

  return null;
}

function buildSlug(info, epoch) {
  if (info.kind === "short") {
    return `${info.asset}-updown-${info.interval}-${epoch}`;
  }
  return `${info.asset}-up-or-down-${info.interval}-${epoch}`;
}

function buildNavigatedUrl(info, epoch) {
  const next = new URL(info.url.href);
  const parts = [...info.parts];
  parts[info.eventIdx + 1] = buildSlug(info, epoch);
  next.pathname = "/" + parts.join("/");
  next.search = "";
  next.hash = "";
  return next.toString();
}

function stepUrl(href, direction) {
  const info = parseMarketUrl(href);
  if (!info) return null;
  const seconds = INTERVALS[info.interval];
  if (!seconds) return null;
  const epoch = info.epoch + direction * seconds;
  if (epoch <= 0) return null;
  return buildNavigatedUrl(info, epoch);
}

function liveUrl(href) {
  const info = parseMarketUrl(href);
  if (!info) return null;
  const seconds = INTERVALS[info.interval];
  if (!seconds) return null;
  const now = Math.floor(Date.now() / 1000);
  const epoch = Math.floor(now / seconds) * seconds;
  return buildNavigatedUrl(info, epoch);
}

function formatWindow(info) {
  const seconds = INTERVALS[info.interval] || 0;
  const start = new Date(info.epoch * 1000);
  const end = new Date((info.epoch + seconds) * 1000);
  const fmt = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return {
    title: `${info.asset.toUpperCase()} · ${info.interval.toUpperCase()}`,
    range: `${fmt.format(start)} → ${fmt.format(end)}`,
    site: info.host,
  };
}
