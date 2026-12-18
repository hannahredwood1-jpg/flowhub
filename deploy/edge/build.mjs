import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [path.join(here, "entry.ts")],
  outfile: path.join(here, "dist/edge.js"),
  bundle: true, format: "esm", platform: "neutral", target: "esnext", minify: true,
  mainFields: ["module", "main"], conditions: ["import", "module", "worker"],
  alias: { bun: path.join(here, "shim.ts") },
  external: ["node:*"],
  define: { "process.env": "globalThis.__penv", "import.meta.dir": JSON.stringify("/app") },
  logLevel: "info",
});
