(() => {
  if (window.__fcnPredictBridge) return;
  window.__fcnPredictBridge = true;

  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "fcn-predict-request") return;

    const { id, query, variables } = data;
    try {
      const res = await fetch("https://graphql.predict.fun/graphql", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        credentials: "include",
        body: JSON.stringify({ query, variables: variables || {} }),
      });
      const result = await res.json();
      window.postMessage(
        { source: "fcn-predict-bridge", id, ok: true, result },
        "*"
      );
    } catch (error) {
      window.postMessage(
        {
          source: "fcn-predict-bridge",
          id,
          ok: false,
          error: String(error && error.message ? error.message : error),
        },
        "*"
      );
    }
  });
})();
