// Lets deploy/server.ts (written for Bun) run on Supabase Edge Functions (Deno) without changing its logic.
// Provides: `bun` SQL (via postgres.js), Bun.env, Bun.password (argon2id), Bun.hash, Bun.sleep, Bun.file (assets from GitHub).
const postgres: any = (globalThis as any).__postgres;   // provided by the function bootstrap (npm:postgres)
import { argon2id, argon2Verify } from "hash-wasm";

declare const Deno: any;
const OV: Record<string, string> = ((globalThis as any).__cfg ??= {});
const E = (k: string) => (OV[k] ?? Deno.env.get(k)) as string | undefined;
(globalThis as any).__penv = new Proxy({}, { get: (_t, k: string) => (typeof k === "string" ? E(k) : undefined), has: (_t, k: string) => E(k) !== undefined });

const toLit = (xs: unknown[]) => `{${xs.map((x) => (x === null ? "NULL" : `"${String(x).replace(/["\\]/g, "\\$&")}"`)).join(",")}}`;
const fix = (v: unknown) => (Array.isArray(v) ? toLit(v) : v);

let pg: any = null;
const conn = () => (pg ??= postgres(E("FLOWHUB_DB_URL") || E("SUPABASE_DB_URL")!, {
  max: 3, idle_timeout: 10, connect_timeout: 15, prepare: false, ssl: "require",
  types: { bigint: { to: 20, from: [20], serialize: (x: unknown) => String(x), parse: (x: string) => Number(x) } },
}));

export class SQL {
  constructor(_opts?: unknown) {
    const f: any = (strings: TemplateStringsArray, ...values: unknown[]) => (conn() as any)(strings, ...values.map(fix));
    f.unsafe = (q: string, params: unknown[] = []) => (conn() as any).unsafe(q, params.map(fix));
    return f;
  }
}

const enc = new TextEncoder();
const Bun = {
  env: new Proxy({}, { get: (_t, k: string) => E(k) }) as Record<string, string | undefined>,
  sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
  hash(data: Uint8Array | string): bigint {
    // small stable non-crypto hash (FNV-1a 64) used only for ETags
    let h = 0xcbf29ce484222325n; const b = typeof data === "string" ? enc.encode(data) : data;
    for (let i = 0; i < b.length; i++) { h ^= BigInt(b[i]); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
    return h;
  },
  password: {
    async hash(pw: string) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      return argon2id({ password: pw, salt, parallelism: 1, iterations: 2, memorySize: 65536, hashLength: 32, outputType: "encoded" });
    },
    async verify(pw: string, hash: string) {
      try { return await argon2Verify({ password: pw, hash }); } catch { return false; }
    },
  },
  // Assets (gzipped pages and bundles) live in the public GitHub repo next to the code.
  file(p: string) {
    const name = p.split("/").pop()!;
    let cached: Promise<Uint8Array | null> | null = null;
    const load = () => (cached ??= (async () => {
      const base = E("ASSET_BASE") || "https://raw.githubusercontent.com/hannahredwood1-jpg/flowhub/main/deploy/app/assets";
      const r = await fetch(`${base}/${name}`).catch(() => null);
      return r && r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    })());
    return { exists: async () => !!(await load()), arrayBuffer: async () => { const b = await load(); return b!.buffer.slice(b!.byteOffset, b!.byteOffset + b!.byteLength); } };
  },
};
(globalThis as any).Bun = Bun;
export default Bun;
