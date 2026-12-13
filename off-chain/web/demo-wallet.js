// The demo sponsor wallet: a CIP-30 wallet served by the local demo server
// (DEMO_WALLET=1), so the dashboard can be recorded without an extension.
// The server holds the key and signs only transactions it built itself.
(() => {
  const call = async (path, body) => {
    const res = await fetch(`/api/demo-wallet${path}`, body === undefined ? {} : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json;
  };
  const api = {
    getNetworkId: async () => 0,
    getChangeAddress: async () => (await call("")).address,
    getUsedAddresses: async () => [(await call("")).address],
    getUtxos: async () => (await call("")).utxos,
    signTx: async (tx) => (await call("/sign", { tx })).witness,
  };
  let enabled = false;
  window.cardano = window.cardano ?? {};
  window.cardano.weirdemo = {
    name: "Demo sponsor wallet",
    icon: "weir-icon.svg",
    apiVersion: "0.1.0",
    enable: async () => ((enabled = true), api),
    isEnabled: async () => enabled,
  };
})();
