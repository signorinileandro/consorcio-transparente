// Library entry point: the framework-agnostic core, importable from a backend
// or a browser frontend.
//
//   import { Consorcio, ConsorcioReader } from "consorcio-transparente-off-chain";
//
// Node-only helpers (environment, deployment file, mnemonic wallet) live
// behind the "consorcio-transparente-off-chain/node" subpath.
export * from "./codec.js";
export * from "./consorcio.js";
export * from "./settings.js";
export * from "./provider.js";
export * from "./history.js";
