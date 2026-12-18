// Edge entry: Bun shim first, then the FLOWHUB server, then a thin wrapper that makes the browser <-> API conversation work
// from a static site on another domain (cookies travel as headers; redirects become JSON).
import "./shim";
import server from "../server";

const ORIGINS = (((globalThis as any).Deno?.env.get("ALLOWED_ORIGINS")) || "https://hub.flowmtd.com,https://hannahredwood1-jpg.github.io,https://www.flowmtd.com,https://flowmtd.com").split(",");
const BASE = "/flowhub";

const cors = (origin: string | null) => ({
  "Access-Control-Allow-Origin": origin && ORIGINS.includes(origin) ? origin : ORIGINS[0],
  "Access-Control-Allow-Headers": "content-type, x-cookies, x-loader, authorization",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "x-set-cookies, x-redirect",
  "Access-Control-Max-Age": "600",
  Vary: "Origin",
});

export default async function handle(req: Request): Promise<Response> {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  const u = new URL(req.url);
  let path = u.pathname;
  const i = path.indexOf(BASE);
  path = i >= 0 ? path.slice(i + BASE.length) || "/" : path;
  const url = new URL(path + u.search, "https://hub.flowmtd.com");   // the app thinks it lives at the public address

  const h = new Headers(req.headers);
  const jar = req.headers.get("x-cookies");
  if (jar) h.set("cookie", jar);
  h.set("origin", "https://hub.flowmtd.com");
  h.delete("x-cookies");
  h.set("host", "hub.flowmtd.com");
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  const inner = new Request(url, { method: req.method, headers: h, body, redirect: "manual" });
  let res = await (server as any).fetch(inner);

  // cookies the app wants to set -> header the page script keeps
  const jarOut: Record<string, string | null> = {};
  const setc: string[] = (res.headers as any).getSetCookie?.() ?? [];
  for (const c of setc) {
    const m = /^([^=]+)=([^;]*)/.exec(c);
    if (!m) continue;
    const gone = /max-age=0/i.test(c) || /expires=thu, 01 jan 1970/i.test(c) || m[2] === "";
    jarOut[m[1]] = gone ? null : m[2];
  }
  const out = new Headers(res.headers);
  out.delete("set-cookie");
  for (const [k, v] of Object.entries(cors(origin))) out.set(k, v);
  if (Object.keys(jarOut).length) out.set("x-set-cookies", btoa(JSON.stringify(jarOut)));
  if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
    out.set("x-redirect", res.headers.get("location")!);
    out.delete("location");
    return new Response(null, { status: 200, headers: out });
  }
  out.delete("content-length");
  return new Response(res.body, { status: res.status, headers: out });
}
