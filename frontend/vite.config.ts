import { defineConfig, loadEnv, type ProxyOptions } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The off-chain library (MeshJS) expects Node's Buffer and a few built-in
// modules in the browser; the polyfills plugin and src/polyfills.ts provide
// them. The library is a linked local package, so it is pre-bundled explicitly. `fs.allow` lets the page read the
// public deployment file in ../deployments.
//
// Koios answers without CORS headers, so the page reaches it through /koios on
// this server. The proxy adds KOIOS_API_KEY when set (it never reaches the page).
export default defineConfig(({ mode }) => {
  // This folder's .env files first, then the project's (../.env.local holds
  // the keys of ../.env.example; ../.env has CARDANO_NETWORK).
  const env: Record<string, string> = { ...loadEnv(mode, "..", "") };
  for (const [key, value] of Object.entries(loadEnv(mode, process.cwd(), ""))) {
    if (value) env[key] = value; // a blank key here does not hide the project's
  }
  const network = env.VITE_CARDANO_NETWORK || env.CARDANO_NETWORK || "preprod";
  const host = network === "mainnet" ? "api.koios.rest" : `${network}.koios.rest`;
  const token = (env.KOIOS_API_KEY ?? "").trim();
  const koios: ProxyOptions = {
    target: `https://${host}`,
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/koios/, "/api/v1"),
    configure: (proxy) => {
      proxy.on("proxyReq", (req) => {
        req.removeHeader("origin");
        req.removeHeader("referer");
        if (token) req.setHeader("authorization", `Bearer ${token}`);
        else req.removeHeader("authorization");
      });
    },
  };
  return {
    plugins: [
      nodePolyfills({
        include: ["buffer", "process", "util", "stream", "events", "crypto"],
        // The globals are set in src/polyfills.ts instead: the plugin's injected
        // shim imports do not resolve from the linked library's folder.
        globals: { Buffer: false, process: false, global: false },
      }),
    ],
    define: {
      global: "globalThis",
      "import.meta.env.VITE_CARDANO_NETWORK": JSON.stringify(network),
    },
    optimizeDeps: {
      include: ["consorcio-transparente-off-chain"],
      esbuildOptions: { target: "es2022" },
    },
    build: { target: "es2022", chunkSizeWarningLimit: 8000 },
    server: { port: 5173, fs: { allow: [".."] }, proxy: { "/koios": koios } },
    preview: { port: 4173, proxy: { "/koios": koios } },
  };
});
