// Imported before providers can capture global fetch. Only the isolated build defines this.
// Binding methods (D1, KV, R2, DO and Worker loopback) do not use global fetch.
declare const BAYES_DISABLE_OUTBOUND_FETCH: boolean;

if (typeof BAYES_DISABLE_OUTBOUND_FETCH !== "undefined" && BAYES_DISABLE_OUTBOUND_FETCH) {
  globalThis.fetch = async () => {
    throw new Error("Outbound HTTP is disabled in this Worker");
  };
}

export {};
