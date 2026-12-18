// The whole function: pulls the built FLOWHUB server from the public GitHub repo and serves it.
import postgres from "npm:postgres@3.4.5";
declare const Deno: any;
(globalThis as any).__postgres = postgres;
const SRC = Deno.env.get("BUNDLE_URL") || "https://raw.githubusercontent.com/hannahredwood1-jpg/flowhub/main/deploy/edge/dist/edge.js";
let handler: ((r: Request) => Promise<Response>) | null = null;
let err = "";
async function load() {
  if (handler) return handler;
  const code = await (await fetch(SRC)).text();
  const url = "data:text/javascript;base64," + btoa(unescape(encodeURIComponent(code)));
  handler = (await import(url)).default;
  return handler!;
}
Deno.serve(async (req: Request) => {
  try { return await (await load())(req); }
  catch (e) { err = String((e as Error)?.stack || e); console.error(err); return new Response(JSON.stringify({ error: "starting up", detail: err.slice(0, 600) }), { status: 503, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } }); }
});
