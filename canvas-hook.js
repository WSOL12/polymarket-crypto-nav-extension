// Runs in the page's MAIN world at document_start.
// Watches the axis labels Predict draws on its price-chart canvas, so the
// extension can map time -> x and find the plot's vertical extent, and
// overlay the Up/Down chance lines exactly on Predict's own chart.
(() => {
  if (window.__fcnCanvasHook) return;
  window.__fcnCanvasHook = true;

  const TIME_RE = /^\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?$/i;
  const PRICE_RE = /^\$[\d,]+(?:\.\d+)?$/;
  const proto = CanvasRenderingContext2D.prototype;
  const origFillText = proto.fillText;
  const pending = new Map();
  let nextId = 1;

  function flush() {
    for (const [canvas, batch] of pending) {
      if (batch.times.length >= 2) {
        if (!canvas.dataset.fcnCanvasId) {
          canvas.dataset.fcnCanvasId = String(nextId++);
        }
        window.postMessage(
          {
            source: "fcn-canvas-axes",
            canvasId: canvas.dataset.fcnCanvasId,
            times: batch.times,
            prices: batch.prices,
            dots: batch.dots,
            cssWidth: canvas.clientWidth,
            cssHeight: canvas.clientHeight,
          },
          "*"
        );
      }
    }
    pending.clear();
  }

  function getBatch(canvas) {
    let batch = pending.get(canvas);
    if (!batch) {
      batch = { times: [], prices: [], dots: [] };
      pending.set(canvas, batch);
      if (pending.size === 1) setTimeout(flush, 0);
    }
    return batch;
  }

  // The live "head" dot of Predict's price line is drawn with arc().
  const origArc = proto.arc;
  proto.arc = function (x, y, r, ...rest) {
    try {
      const canvas = this.canvas;
      if (
        canvas &&
        canvas.clientWidth >= 200 &&
        canvas.clientHeight >= 120 &&
        r >= 1.5 &&
        r <= 12
      ) {
        const m = this.getTransform();
        const sx = canvas.clientWidth / (canvas.width || 1);
        const sy = canvas.clientHeight / (canvas.height || 1);
        getBatch(canvas).dots.push({
          x: (x * m.a + y * m.c + m.e) * sx,
          y: (x * m.b + y * m.d + m.f) * sy,
          r: r * m.a * sx,
        });
      }
    } catch {
      // ignore
    }
    return origArc.call(this, x, y, r, ...rest);
  };

  proto.fillText = function (text, x, y, ...rest) {
    try {
      const canvas = this.canvas;
      if (canvas && canvas.clientWidth >= 200 && canvas.clientHeight >= 120) {
        const str = String(text).trim();
        const isTime = TIME_RE.test(str);
        const isPrice = !isTime && PRICE_RE.test(str);
        if (isTime || isPrice) {
          const m = this.getTransform();
          const sx = canvas.clientWidth / (canvas.width || 1);
          const sy = canvas.clientHeight / (canvas.height || 1);
          let px = x * m.a + y * m.c + m.e;
          const py = (x * m.b + y * m.d + m.f) * sy;
          let width = 0;
          try {
            width = this.measureText(str).width * m.a;
          } catch {
            // ignore
          }
          const align = this.textAlign;
          if (isTime) {
            if (align === "left" || align === "start") px += width / 2;
            else if (align === "right" || align === "end") px -= width / 2;
          }
          const batch = getBatch(canvas);
          if (isTime) batch.times.push({ text: str, x: px * sx, y: py });
          else {
            const left =
              align === "right" || align === "end"
                ? px - width
                : align === "center"
                  ? px - width / 2
                  : px;
            batch.prices.push({
              text: str,
              y: py,
              left: left * sx,
              ax: px * sx,
              align,
              value: Number(str.replace(/[$,]/g, "")),
            });
          }
        }
      }
    } catch {
      // never break the page's drawing
    }
    return origFillText.call(this, text, x, y, ...rest);
  };
})();
