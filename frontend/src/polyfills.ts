// Node globals the Cardano libraries use in the browser. Imported first by
// main.ts, so they exist before any of those libraries is evaluated.
import { Buffer } from "buffer";
import process from "process";

const g = globalThis as unknown as { Buffer?: typeof Buffer; process?: typeof process };
g.Buffer ??= Buffer;
g.process ??= process;
