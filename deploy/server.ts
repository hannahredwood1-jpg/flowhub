// FLOWHUB production server — Bun + Hono, deployed as a single-file Railway Function.
// Build: node deploy/build.mjs  →  deploy/dist/server.js (bundles src/lib/*, keeps hono + zod as npm imports)
//
// Same security model as the Next.js version (see README "Phase 2"):
//  - Discord OAuth2 (identify + guilds.members.read), guild membership required
//  - roles from Discord role IDs, re-synced every 10 minutes (bot token preferred)
//  - session = signed httpOnly cookie holding only the user id; role always read from the DB
//  - members can only touch their own rows; coaches/admins read all, audited
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { sign, verify } from "hono/jwt";
import { ZodError } from "zod";
import { SQL } from "bun";
import { gunzipSync } from "node:zlib";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { fromSignalsWeeks, shareText, type DayStat, type SignalsWeek, type WeeklyWinRate } from "../src/lib/weeklyWinRate";
import { buildDashboard, buildDirectoryRow, sortDirectory, type DirectorySort, type RawAccount } from "../src/lib/viewmodel";
import { RETIRED_STRATEGIES, blendedWinRate, type StrategyKey } from "../src/lib/strategies";
import { accountInput, accountPatch, feedbackInput, journalInput, journalPatch, projectionInput, roadmapSchema, templatePatch, tradingPlanInput } from "../src/lib/validators";
import { todayET, type CatalogFirm, type DashboardData, type PersonDTO, type ProjectionDTO, type RulesDTO } from "../src/lib/types";
import type { Instrument } from "../src/lib/planner";
import { PRACTICE_MODELS, summarizePractice } from "../src/lib/practice";
import { cleanAnswers, cleanModes, isProvable, proofFast, proofNeeded } from "../src/lib/schoolPath";
import { computeGex, estimateBasis, EXPORT_LEGEND, type GexResult } from "../src/lib/gex";
import { clampPace, expectedPassed, nudgeGapDays, paceStatus, PACE_MAX_NUDGES } from "../src/lib/schoolPace";
import { SCHOOL_MODULES, SCHOOL_MODULE_IDS, summarizeSchool, type ModuleProgress, type SchoolAttemptRow, type SchoolState } from "../src/lib/school";
import { cleanPlanModels, type TradingPlanDTO } from "../src/lib/tradingPlan";
import { VAULT_MODULE_IDS, hashCode, makeCode, vaultPassed } from "../src/lib/vault";
import { BASIC_MODULES, BASIC_ONLY_IDS, trackModuleIds, basicOrderSkip, fundamentalsComplete, isLearnPath, LEARN_PATH_NAME, passedOnPath, strategyDone, strategyOpen, trackTotalFor, type LearnPath, EXO_MODULE_IDS, INVERTIX_MODULE_IDS, invertixOpen, isTrack, LUMEN_MODULE_IDS, lumenOpen, nextModule, normalizeOrder, OPEN_FIRST, ORDERFLOW_MODULE_IDS, ORDERFLOW_OPTIONAL_IDS, orderflowComplete, orderflowOpen, vaultStrategiesOpen, passedIn as passedInSet, unwrapState, withPasses, trackModules, trackTotal, TRACK_NAME, TRACK_URL, type TrackId } from "../src/lib/tracks";

// ─────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────
const env = Bun.env;
const ids = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const CFG = {
  publicUrl: (env.PUBLIC_URL ?? "").replace(/\/$/, ""),
  clientId: env.DISCORD_CLIENT_ID ?? "",
  clientSecret: env.DISCORD_CLIENT_SECRET ?? "",
  guildId: env.DISCORD_GUILD_ID ?? "",
  adminRoles: ids(env.DISCORD_ADMIN_ROLE_IDS),
  coachRoles: ids(env.DISCORD_COACH_ROLE_IDS),
  memberRoles: ids(env.DISCORD_MEMBER_ROLE_IDS), // roles allowed in once launched (empty = whole server)
  mentorshipRoles: ids(env.DISCORD_MENTORSHIP_ROLE_IDS), // roles that count as mentorship for the vault (a role whose name contains "mentor" also counts)
  launched: (env.FLOWHUB_LAUNCHED ?? "").toLowerCase() === "true", // false = staff only
  botToken: env.DISCORD_BOT_TOKEN ?? "",
  sessionSecret: env.SESSION_SECRET ?? "",
  encKey: Buffer.from(env.TOKEN_ENCRYPTION_KEY ?? "", "base64"),
};
const discordReady = () => !!(CFG.clientId && CFG.clientSecret && CFG.guildId && CFG.publicUrl);
if (CFG.sessionSecret.length < 32) throw new Error("SESSION_SECRET missing or too short");
if (CFG.encKey.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes base64");

const sql = new SQL({ url: env.DATABASE_URL!, tls: true, max: 8, idleTimeout: 30 });
const DISCORD = "https://discord.com/api/v10";
const ROLE_TTL = 10 * 60 * 1000;
const SESSION_DAYS = 7;

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const n = (v: unknown) => (v == null ? null : Number(v));
/** JS string[] → Postgres array literal, e.g. {"a","b"} (use with ::text[]) */
const pgArray = (xs: string[]) => `{${xs.map((x) => `"${x.replace(/["\\]/g, "\\$&")}"`).join(",")}}`;
/** UPDATE only the provided columns. Keys come from zod-parsed input (unknown keys stripped), so they're a fixed whitelist. */
async function patchRow(table: string, id: string, data: Record<string, unknown>, casts: Record<string, string> = {}) {
  const keys = Object.keys(data).filter((k) => data[k] !== undefined && /^[A-Za-z]+$/.test(k));
  if (!keys.length) return;
  const sets = keys.map((k, i) => `"${k}" = $${i + 1}${casts[k] ? (casts[k] === "date" ? "::date" : `::"${casts[k]}"`) : ""}`);
  await sql.unsafe(`update "${table}" set ${sets.join(", ")}, "updatedAt" = now() where id = $${keys.length + 1}`, [...keys.map((k) => data[k] ?? null), id]);
}

function encrypt(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", CFG.encKey, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), enc.toString("base64url")].join(".");
}
function decrypt(payload: string) {
  const [, iv, tag, enc] = payload.split(".");
  const d = createDecipheriv("aes-256-gcm", CFG.encKey, Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8");
}

type Role = "MEMBER" | "COACH" | "ADMIN";
type UserRow = {
  id: string; discordId: string; username: string; globalName: string | null; avatarHash: string | null; role: Role;
  isGuildMember: boolean; guildRoleIds: string[] | null; accessTokenEnc: string | null; refreshTokenEnc: string | null; tokenExpiresAt: Date | null; rolesSyncedAt: Date | null;
};
const isStaff = (u: { role: Role }) => u.role === "COACH" || u.role === "ADMIN";
const roleFrom = (roleIds: string[]): Role =>
  roleIds.some((r) => CFG.adminRoles.includes(r)) ? "ADMIN" : roleIds.some((r) => CFG.coachRoles.includes(r)) ? "COACH" : "MEMBER";
/** Access gate: staff always; everyone else only after launch and only with an allowed role. */
const accessFor = (roleIds: string[]): "ok" | "soon" | "role" => {
  if (roleFrom(roleIds) !== "MEMBER") return "ok";
  if (!CFG.launched) return "soon";
  if (CFG.memberRoles.length && !roleIds.some((r) => CFG.memberRoles.includes(r))) return "role";
  return "ok";
};

function avatarUrl(discordId: string, hash: string | null) {
  if (!/^\d+$/.test(discordId)) return "https://cdn.discordapp.com/embed/avatars/0.png"; // local (non-Discord) accounts
  if (!hash) return `https://cdn.discordapp.com/embed/avatars/${Number(BigInt(discordId) >> 22n) % 6}.png`;
  return `https://cdn.discordapp.com/avatars/${discordId}/${hash}.${hash.startsWith("a_") ? "gif" : "png"}?size=128`;
}
const person = (u: Pick<UserRow, "id" | "discordId" | "username" | "globalName" | "avatarHash" | "role">): PersonDTO => ({
  id: u.id, name: u.globalName ?? u.username, avatarUrl: avatarUrl(u.discordId, u.avatarHash), role: u.role, discordId: u.discordId,
});

// ─────────────────────────────────────────────────────────────
// Discord
// ─────────────────────────────────────────────────────────────
type Lookup = { status: "member"; roleIds: string[] } | { status: "not_member" } | { status: "error" };

async function dfetch(url: string, init: RequestInit, retried = false): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status === 429 && !retried) {
    const b = (await res.json().catch(() => ({}))) as { retry_after?: number };
    await Bun.sleep(Math.min(5000, (b.retry_after ?? 1) * 1000));
    return dfetch(url, init, true);
  }
  return res;
}
async function toLookup(res: Response): Promise<Lookup> {
  if (res.ok) return { status: "member", roleIds: ((await res.json()) as { roles: string[] }).roles };
  if (res.status === 404) return { status: "not_member" };
  console.error("discord member lookup", res.status, await res.text().catch(() => ""));
  return { status: "error" };
}
const lookupUser = (token: string) => dfetch(`${DISCORD}/users/@me/guilds/${CFG.guildId}/member`, { headers: { Authorization: `Bearer ${token}` } }).then(toLookup);
const ROLE_NAMES = new Map<string, string>();
// Log the server's role names → IDs on boot so the operator can map roles without Developer Mode.
if (CFG.botToken && CFG.guildId)
  fetch(`${DISCORD}/guilds/${CFG.guildId}/roles`, { headers: { Authorization: `Bot ${CFG.botToken}` } })
    .then((r) => (r.ok ? r.json() : r.text().then((t) => Promise.reject(`${r.status} ${t}`))))
    .then((roles: { id: string; name: string }[]) => { for (const x of roles) ROLE_NAMES.set(x.id, x.name); console.log("FLOWHUB roles:", roles.map((x) => `${x.name}=${x.id}`).join(" | ")); })
    .catch((e) => console.error("FLOWHUB roles lookup failed", e));
const lookupBot = (discordId: string) => dfetch(`${DISCORD}/guilds/${CFG.guildId}/members/${discordId}`, { headers: { Authorization: `Bot ${CFG.botToken}` } }).then(toLookup);

async function oauthToken(body: Record<string, string>) {
  const res = await fetch(`${DISCORD}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CFG.clientId, client_secret: CFG.clientSecret, ...body }),
  });
  if (!res.ok) { console.error("oauth token", res.status, await res.text().catch(() => "")); return null; }
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

async function syncRolesIfStale(u: UserRow): Promise<UserRow> {
  if (u.rolesSyncedAt && Date.now() - u.rolesSyncedAt.getTime() < ROLE_TTL) return u;
  let lookup: Lookup = { status: "error" };
  let tokens: { a: string; r: string; e: Date } | null = null;
  if (CFG.botToken) lookup = await lookupBot(u.discordId);
  else if (u.accessTokenEnc) {
    let access = decrypt(u.accessTokenEnc);
    if (u.tokenExpiresAt && u.tokenExpiresAt.getTime() < Date.now() + 60_000 && u.refreshTokenEnc) {
      const fresh = await oauthToken({ grant_type: "refresh_token", refresh_token: decrypt(u.refreshTokenEnc) });
      if (!fresh) {
        const [row] = await sql`update "User" set "isGuildMember" = false, "rolesSyncedAt" = now() where id = ${u.id} returning *`;
        return row as UserRow;
      }
      access = fresh.access_token;
      tokens = { a: encrypt(fresh.access_token), r: encrypt(fresh.refresh_token), e: new Date(Date.now() + fresh.expires_in * 1000) };
    }
    lookup = await lookupUser(access);
  }
  if (lookup.status === "error") return u; // Discord down: keep last known state, never elevate
  const member = lookup.status === "member";
  const roleIds = member ? lookup.roleIds : [];
  if (tokens) await sql`update "User" set "accessTokenEnc" = ${tokens.a}, "refreshTokenEnc" = ${tokens.r}, "tokenExpiresAt" = ${tokens.e} where id = ${u.id}`;
  const [row] = await sql`
    update "User" set "isGuildMember" = ${member}, "guildRoleIds" = ${pgArray(roleIds)}::text[], "role" = ${member ? roleFrom(roleIds) : "MEMBER"}::"Role",
      "rolesSyncedAt" = now()
    where id = ${u.id} returning *`;
  return row as UserRow;
}

// ─────────────────────────────────────────────────────────────
// Data loading (mirrors src/lib/dashboard.ts)
// ─────────────────────────────────────────────────────────────
async function loadDashboard(viewer: UserRow, traderId: string): Promise<DashboardData> {
  const [trader] = await sql`select * from "User" where id = ${traderId}`;
  if (!trader) throw new HttpError(404, "Not found");
  const [[rm], accounts, journal, feedback, [pj], practiceRows, [sp], attempts, [tp]] = await Promise.all([
    sql`select * from "Roadmap" where "userId" = ${traderId}`,
    sql`select *, to_char("startDate", 'YYYY-MM-DD') as "startISO" from "MemberAccount" where "userId" = ${traderId} order by "createdAt"`,
    sql`select j.*, to_char(j."tradeDate", 'YYYY-MM-DD') as "dateISO",
               (select count(*)::int from "CoachFeedback" f where f."journalEntryId" = j.id) as "fb"
        from "JournalEntry" j where j."userId" = ${traderId} and j."tradeDate" >= current_date - 400`,
    sql`select f.*, c."globalName" as "cName", c.username as "cUser", c."discordId" as "cDid", c."avatarHash" as "cAv"
        from "CoachFeedback" f join "User" c on c.id = f."coachId" where f."traderId" = ${traderId} order by f."createdAt" desc limit 100`,
    sql`select name, config, "updatedAt" from "Projection" where "userId" = ${traderId}`,
    sql`select model, drill, ok, tags, "createdAt" from "PracticeRep" where "userId" = ${traderId} and "createdAt" > now() - interval '120 days' order by "createdAt"`,
    sql`select state, unlocks from "SchoolProgress" where "userId" = ${traderId}`,
    sql`select kind, ref, score, total, pass, "createdAt" from "SchoolAttempt" where "userId" = ${traderId} order by "createdAt" desc limit 12`,
    sql`select plan, "updatedAt" from "TradingPlan" where "userId" = ${traderId}`,
  ]);
  const jsonOf = <T,>(v: unknown): T => unwrapState(v) as T;
  const passRefs = new Set(((await sql`select distinct ref from "SchoolAttempt" where "userId" = ${traderId} and kind = 'ex' and pass = true`) as { ref: string }[]).map((r) => r.ref));
  const schoolState = withPasses(sp?.state, SCHOOL_MODULE_IDS.filter((id) => passRefs.has(id)));
  // the goal planner's win-rate assumption (set by the member in the Trading Plan page) replaces the strategy catalog's number in this member's plan maths
  const goalWin = (() => { try { const g = tp ? jsonOf<{ goal?: { winRate?: number } }>(tp.plan)?.goal?.winRate : undefined; return typeof g === "number" ? g : undefined; } catch { return undefined; } })();
  const strategies = ((rm?.strategies ?? []) as StrategyKey[]).filter((k) => !RETIRED_STRATEGIES.includes(k)); // retired NYFLOW / ASIAFLOW setups
  return buildDashboard({
    viewer: person(viewer),
    trader: person(trader as UserRow),
    today: todayET(),
    roadmap: rm
      ? {
          monthlyIncomeGoal: n(rm.monthlyIncomeGoal)!, tradingDaysPerWeek: rm.tradingDaysPerWeek, strategyMode: rm.strategyMode,
          multiSession: rm.multiSession, strategies,
          winRate: goalWin ?? blendedWinRate({ mode: rm.strategyMode, multiSession: rm.multiSession, strategies }),
          avgRR: n(rm.avgRR)!, tradesPerDay: n(rm.tradesPerDay)!, primaryInstrument: rm.primaryInstrument as Instrument, avgStopPoints: n(rm.avgStopPoints)!,
        }
      : null,
    accounts: accounts.map((a: Record<string, any>): RawAccount => ({
      id: a.id, templateId: a.templateId, nickname: a.nickname, stage: a.stage, startDate: a.startISO, quantity: a.quantity,
      targetPassDays: a.targetPassDays, riskPerTradeOverride: n(a.riskPerTradeOverride), dailyLossLimitOverride: a.dailyLossLimitOverride,
      rules: (typeof a.ruleSnapshot === "string" ? JSON.parse(a.ruleSnapshot) : a.ruleSnapshot) as RulesDTO,
    })),
    journal: journal.map((j: Record<string, any>) => ({
      id: j.id, memberAccountId: j.memberAccountId, tradeDate: j.dateISO, ticker: j.ticker, direction: j.direction, setupType: j.setupType,
      contracts: j.contracts, riskPct: n(j.riskPct), riskDollars: n(j.riskDollars), rrPlanned: n(j.rrPlanned), rrRealized: n(j.rrRealized),
      outcome: j.outcome, pnl: n(j.pnl)!, emotion: j.emotion, followedPlan: j.followedPlan, flowCheck: j.flowCheck ?? null, screenshotUrl: j.screenshotUrl, notes: j.notes, feedbackCount: j.fb,
    })),
    feedback: feedback.map((f: Record<string, any>) => ({
      id: f.id, coach: { name: f.cName ?? f.cUser, avatarUrl: avatarUrl(f.cDid, f.cAv) }, kind: f.kind, body: f.body,
      journalEntryId: f.journalEntryId, memberAccountId: f.memberAccountId,
      createdAt: new Date(f.createdAt).toISOString(), readAt: f.readAt ? new Date(f.readAt).toISOString() : null,
    })),
    school: sp || attempts.length ? summarizeSchool(sp || passRefs.size ? (schoolState as SchoolState) : null, sp?.unlocks ?? [], attempts as SchoolAttemptRow[]) : null,
    tradingPlan: tp ? { ...jsonOf<TradingPlanDTO>(tp.plan), models: cleanPlanModels(jsonOf<TradingPlanDTO>(tp.plan).models as string[]), done: true, updatedAt: new Date(tp.updatedAt).toISOString() } : null,
    practice: summarizePractice(practiceRows as { model: string; drill: string; ok: boolean; tags: string[]; createdAt: Date }[]),
    projection: pj
      ? { ...((typeof pj.config === "string" ? JSON.parse(pj.config) : pj.config) as Omit<ProjectionDTO, "name" | "updatedAt">), name: pj.name, updatedAt: new Date(pj.updatedAt).toISOString() }
      : null,
  });
}

async function loadCatalog(): Promise<CatalogFirm[]> {
  const rows = await sql`select t.*, f.name as firm from "AccountTemplate" t join "PropFirm" f on f.id = t."firmId"
                         where t."isActive" order by f.name, t."planName", t."accountSize"`;
  const out: CatalogFirm[] = [];
  for (const t of rows) {
    let f = out.find((x) => x.firm === t.firm);
    if (!f) out.push((f = { firm: t.firm, plans: [] }));
    let p = f.plans.find((x) => x.plan === t.planName);
    if (!p) f.plans.push((p = { plan: t.planName, sizes: [] }));
    p.sizes.push({ id: t.id, accountSize: t.accountSize, profitTarget: t.profitTarget, maxLoss: t.maxLoss, dailyLossLimit: t.dailyLossLimit,
      consistencyPct: t.consistencyPct, minDays: t.minDays, drawdownNote: t.drawdownNote, dataStatus: t.dataStatus,
      drawdownModel: t.drawdownModel, maxMinis: t.maxMinis, maxMicros: t.maxMicros, profitSplit: t.profitSplit, notes: t.notes ?? null });
  }
  return out;
}

const audit = (actorId: string, action: string, targetId: string | null = null, meta: object | null = null) =>
  sql`insert into "AuditLog" (id, "actorId", action, "targetId", meta) values (${randomUUID()}, ${actorId}, ${action}, ${targetId}, ${meta ? JSON.stringify(meta) : null}::jsonb)`;

// ─────────────────────────────────────────────────────────────
// App
// ─────────────────────────────────────────────────────────────
type Env = { Variables: { user: UserRow } };
const app = new Hono<Env>();

const cookieOpts = { httpOnly: true, secure: true, sameSite: "Lax" as const, path: "/" };

async function currentUser(c: Context): Promise<UserRow | null> {
  const token = getCookie(c, "fh_session");
  if (!token) return null;
  try {
    const p = (await verify(token, CFG.sessionSecret, "HS256")) as { uid: string };
    const [u] = await sql`select * from "User" where id = ${p.uid}`;
    if (!u) return null;
    if (String(u.discordId).startsWith("local:")) {
      const [a] = await sql`select disabled, "expiresAt" from "LocalAccount" where "userId" = ${u.id}`;
      return a && !a.disabled && !(a.expiresAt && new Date(a.expiresAt) < new Date()) ? (u as UserRow) : null;
    }
    const synced = await syncRolesIfStale(u as UserRow);
    const gr = synced.guildRoleIds as unknown;
    const roleIds = Array.isArray(gr) ? gr.map(String) : typeof gr === "string" ? gr.replace(/[{}"]/g, "").split(",").filter(Boolean) : [];
    return synced.isGuildMember && accessFor(roleIds) === "ok" ? synced : null;
  } catch { return null; }
}

// Security headers + errors
app.use("*", async (c, next) => {
  await next();
  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("Strict-Transport-Security", "max-age=31536000");
});
app.onError((e, c) => {
  if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
  if (e instanceof ZodError) return c.json({ error: e.issues[0]?.message ?? "Invalid input", issues: e.flatten() }, 400);
  console.error(e);
  return c.json({ error: "Server error" }, 500);
});

// Old Railway address → the custom domain (health checks stay on any host)
app.use("*", async (c, next) => {
  const host = (c.req.header("host") ?? "").toLowerCase();
  if (CFG.publicUrl && host.endsWith(".up.railway.app") && !c.req.path.startsWith("/healthz") && !CFG.publicUrl.includes(host))
    return c.redirect(CFG.publicUrl + c.req.path + (new URL(c.req.url).search || ""), 301);
  await next();
});
app.get("/healthz", async (c) => c.json({ ok: true, db: (await sql`select 1 as ok`)[0].ok === 1, discord: discordReady() }));

// ── Weekly win rate: the FLOWMTD signals results that are entered in the back end (the same numbers as the Weekly results tab on the Signals site) ──
// Read from the weekly-win-rate function of the Signals database. Counts only. Shares are posted with WINRATE_DISCORD_WEBHOOK_URL, or the bot + WINRATE_CHANNEL_ID.
const SIGNALS_WEEKLY = "https://gtzwxamwnuxjnamwmtyn.supabase.co/functions/v1/weekly-win-rate";
let weeklyCache: { at: number; v: WeeklyWinRate } | null = null;
async function signalsWeekly(): Promise<WeeklyWinRate> {
  if (weeklyCache && Date.now() - weeklyCache.at < 60_000) return weeklyCache.v;
  const r = await fetch(SIGNALS_WEEKLY, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new HttpError(502, "Couldn't load the signal results right now.");
  const j = (await r.json()) as { weeks?: SignalsWeek[]; days?: DayStat[] };
  if (!j.weeks?.length) throw new HttpError(502, "Couldn't load the signal results right now.");
  weeklyCache = { at: Date.now(), v: fromSignalsWeeks(j.weeks, j.days) };
  return weeklyCache.v;
}
const WINRATE_ORIGINS = ["https://www.flowmtd.com", "https://flowmtd.com"];
const winrateOrigin = (o: string | undefined) => (o && WINRATE_ORIGINS.includes(o) ? o : WINRATE_ORIGINS[0]);
app.options("/public/weekly-win-rate", (c) => c.body(null, 204, { "Access-Control-Allow-Origin": winrateOrigin(c.req.header("origin")), "Access-Control-Allow-Methods": "GET", Vary: "Origin" }));
app.get("/public/weekly-win-rate", async (c) => {
  c.header("Access-Control-Allow-Origin", winrateOrigin(c.req.header("origin")));
  c.header("Vary", "Origin");
  c.header("Cache-Control", "public, max-age=300");
  const w = await signalsWeekly();
  const pick = ({ label, wins, losses, breakeven, trades, pending, pts, rate }: typeof w.current) => ({ label, wins, losses, breakeven, trades, pending, pts, rate });
  return c.json({ current: pick(w.current), previous: pick(w.previous) });
});

// ── Auth ────────────────────────────────────────────────────
app.get("/auth/discord", (c) => {
  if (!discordReady()) return c.redirect("/#setup");
  const state = randomBytes(16).toString("base64url");
  setCookie(c, "fh_state", state, { ...cookieOpts, maxAge: 600 });
  const q = new URLSearchParams({
    client_id: CFG.clientId, response_type: "code", redirect_uri: `${CFG.publicUrl}/auth/callback`,
    scope: "identify guilds.members.read", state, prompt: "none",
  });
  return c.redirect(`https://discord.com/oauth2/authorize?${q}`);
});

app.get("/auth/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state") ?? "";
  const expected = getCookie(c, "fh_state") ?? "";
  deleteCookie(c, "fh_state", { path: "/" });
  if (!code || !expected || state.length !== expected.length || !timingSafeEqual(Buffer.from(state), Buffer.from(expected)))
    return c.redirect("/#denied-signin");

  const tok = await oauthToken({ grant_type: "authorization_code", code, redirect_uri: `${CFG.publicUrl}/auth/callback` });
  if (!tok) return c.redirect("/#denied-signin");
  const meRes = await fetch(`${DISCORD}/users/@me`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
  if (!meRes.ok) return c.redirect("/#denied-discord");
  const me = (await meRes.json()) as { id: string; username: string; global_name?: string | null; avatar?: string | null };

  // Guild gate — not in the FLOWMTD server → no account is created
  const lookup = await lookupUser(tok.access_token);
  if (lookup.status === "not_member") return c.redirect("/#denied-guild");
  if (lookup.status === "error") return c.redirect("/#denied-discord");

  const access = accessFor(lookup.roleIds);
  if (access !== "ok") return c.redirect(`/#denied-${access}`);

  const role = roleFrom(lookup.roleIds);
  const [u] = await sql`
    insert into "User" (id, "discordId", username, "globalName", "avatarHash", role, "guildRoleIds", "isGuildMember",
                        "accessTokenEnc", "refreshTokenEnc", "tokenExpiresAt", "rolesSyncedAt", "lastLoginAt")
    values (${randomUUID()}, ${me.id}, ${me.username}, ${me.global_name ?? null}, ${me.avatar ?? null}, ${role}::"Role", ${pgArray(lookup.roleIds)}::text[], true,
            ${encrypt(tok.access_token)}, ${encrypt(tok.refresh_token)}, ${new Date(Date.now() + tok.expires_in * 1000)}, now(), now())
    on conflict ("discordId") do update set username = excluded.username, "globalName" = excluded."globalName", "avatarHash" = excluded."avatarHash",
      role = excluded.role, "guildRoleIds" = excluded."guildRoleIds", "isGuildMember" = true, "accessTokenEnc" = excluded."accessTokenEnc",
      "refreshTokenEnc" = excluded."refreshTokenEnc", "tokenExpiresAt" = excluded."tokenExpiresAt", "rolesSyncedAt" = now(), "lastLoginAt" = now()
    returning id`;
  const jwt = await sign({ uid: u.id, exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 }, CFG.sessionSecret, "HS256");
  setCookie(c, "fh_session", jwt, { ...cookieOpts, maxAge: SESSION_DAYS * 86400 });
  return c.redirect("/#home");
});

app.get("/auth/logout", (c) => {
  deleteCookie(c, "fh_session", { path: "/" });
  return c.redirect("/");
});


// ── Local (non-Discord) accounts: created, limited and removed by coaches and admins ──
// The "LocalAccount" table is created by migration 0008 (the app role cannot create tables).
const loginFails = new Map<string, { n: number; until: number }>();
app.post("/auth/local", async (c) => {
  const origin = c.req.header("origin");
  if (origin && new URL(origin).host !== (c.req.header("host") ?? "")) throw new HttpError(403, "Bad origin");
  const b = (await c.req.json().catch(() => ({}))) as { username?: string; password?: string };
  const username = String(b.username ?? "").trim().toLowerCase().slice(0, 40), pw = String(b.password ?? "").slice(0, 200);
  const key = `${(c.req.header("x-forwarded-for") ?? "").split(",")[0].trim()}|${username}`, f = loginFails.get(key);
  if (f && f.n >= 5 && f.until > Date.now()) throw new HttpError(429, "Too many attempts. Try again in 15 minutes.");
  const [a] = await sql`select "userId", "passwordHash", disabled, "expiresAt" from "LocalAccount" where username = ${username}`;
  if (a && !a.passwordHash) throw new HttpError(403, "Your account is not set up yet. Use the link in your invite email, or ask your coach to resend it.");
  const ok = a ? await Bun.password.verify(pw, a.passwordHash) : (await Bun.password.verify(pw, "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObG1d6wZq7Xz2E").catch(() => false), false);
  if (!ok) { loginFails.set(key, { n: (f && f.until > Date.now() ? f.n : 0) + 1, until: Date.now() + 15 * 60_000 }); throw new HttpError(401, "Invalid username or password"); }
  if (a.disabled || (a.expiresAt && new Date(a.expiresAt) < new Date())) throw new HttpError(403, "Your access has ended. Ask your coach.");
  loginFails.delete(key);
  await sql`update "User" set "lastLoginAt" = now() where id = ${a.userId}`;
  const jwt = await sign({ uid: a.userId, exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 }, CFG.sessionSecret, "HS256");
  setCookie(c, "fh_session", jwt, { ...cookieOpts, maxAge: SESSION_DAYS * 86400 });
  return c.json({ ok: true });
});

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const mailFrom = () => process.env.MAIL_FROM || "FLOWHUB <no-reply@flowmtd.com>";
async function sendMail(to: string, subject: string, html: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ from: mailFrom(), to: [to], subject, html }) });
    if (!r.ok) console.error("mail", r.status, await r.text().catch(() => ""));
    return r.ok;
  } catch (e) { console.error("mail", e); return false; }
}
const baseUrl = () => (CFG.publicUrl || "").replace(/\/$/, "");
async function makeToken(userId: string, kind: "invite" | "reset"): Promise<string> {
  const t = randomBytes(32).toString("base64url");
  await sql`delete from "LocalToken" where "userId" = ${userId} and kind = ${kind}`;
  await sql`insert into "LocalToken" (hash, "userId", kind, "expiresAt") values (${sha(t)}, ${userId}, ${kind}, ${new Date(Date.now() + (kind === "invite" ? 48 : 1) * 3600_000)})`;
  return t;
}
const mailHtml = (name: string, kind: "invite" | "reset", link: string) => `<div style="font-family:Arial,sans-serif;background:#030405;color:#e6ebf2;padding:32px"><div style="max-width:480px;margin:auto"><div style="font-weight:900;font-size:22px;letter-spacing:.02em"><span style="color:#ff6a00">F</span>LOWHUB</div><h2 style="margin:24px 0 8px">${kind === "invite" ? `Welcome, ${name.replace(/[<>&"]/g, "")}` : "Reset your password"}</h2><p style="color:#929fb2;line-height:1.6">${kind === "invite" ? "Your coach has set up your FLOWHUB access. Choose a password to finish setting up your account. This link works once and expires in 48 hours." : "Use the button below to choose a new password. This link works once and expires in 1 hour. If you did not ask for this, you can ignore this email."}</p><p style="margin:24px 0"><a href="${link}" style="background:#ff6a00;color:#160a00;font-weight:700;padding:12px 20px;text-decoration:none;border-radius:8px">${kind === "invite" ? "Set up my account" : "Choose a new password"}</a></p><p style="color:#66717f;font-size:12px;word-break:break-all">${link}</p></div></div>`;
async function inviteMail(userId: string, name: string, email: string, kind: "invite" | "reset") {
  const link = `${baseUrl()}/setup?token=${await makeToken(userId, kind)}`;
  const sent = await sendMail(email, kind === "invite" ? "Set up your FLOWHUB account" : "Reset your FLOWHUB password", mailHtml(name, kind, link));
  return { sent, link };
}
const pageShell = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FLOWHUB</title><meta name="robots" content="noindex"><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#030405;color:#e6ebf2;font:15px/1.5 Inter,system-ui,sans-serif}.c{width:min(420px,92vw);padding:28px;border:1px solid #28313e;background:#0a0d12;border-radius:12px}.l{font:900 24px Archivo,Arial Black,sans-serif;letter-spacing:.01em;margin-bottom:18px}.l b{color:#ff6a00}h1{font-size:20px;margin:0 0 6px}p{color:#929fb2;margin:0 0 16px}input{width:100%;box-sizing:border-box;padding:12px;margin:0 0 10px;border:1px solid #28313e;border-radius:8px;background:#05070a;color:#e6ebf2;font:inherit}button{width:100%;padding:12px;border:0;border-radius:8px;background:#ff6a00;color:#160a00;font-weight:700;font-size:15px;cursor:pointer}#e{color:#ff5d73;margin:8px 0 0;min-height:20px}</style></head><body><div class="c"><div class="l"><b>F</b>LOWHUB</div>${body}</div></body></html>`;
app.get("/setup", async (c) => {
  const t = c.req.query("token") ?? "";
  const [row] = await sql`select t.kind, t."expiresAt", t."usedAt", u."globalName" as name from "LocalToken" t join "User" u on u.id = t."userId" where t.hash = ${sha(t)}`;
  if (!row || row.usedAt || new Date(row.expiresAt) < new Date()) return c.html(pageShell("<h1>This link has expired</h1><p>Ask your coach to send a new invite, or use “Forgot password?” on the sign-in page.</p><p><a href=\"/\" style=\"color:#8cc4ff\">Back to sign in</a></p>"), 410);
  return c.html(pageShell(`<h1>${row.kind === "invite" ? "Set up your account" : "Choose a new password"}</h1><p>Pick a password with at least 8 characters.</p><form id="f"><input id="p" type="password" placeholder="New password" autocomplete="new-password" minlength="8" required><input id="q" type="password" placeholder="Confirm password" autocomplete="new-password" minlength="8" required><button>Continue</button><div id="e"></div></form><script>document.getElementById("f").onsubmit=async function(e){e.preventDefault();var p=document.getElementById("p").value,q=document.getElementById("q").value,er=document.getElementById("e");if(p!==q){er.textContent="Passwords do not match.";return}var r=await fetch("/auth/local/setup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token:${JSON.stringify(t)},password:p})});var j=await r.json().catch(function(){return{}});if(r.ok){location.href="/#home"}else{er.textContent=j.error||"Something went wrong."}}</script>`));
});
app.post("/auth/local/setup", async (c) => {
  const origin = c.req.header("origin");
  if (origin && new URL(origin).host !== (c.req.header("host") ?? "")) throw new HttpError(403, "Bad origin");
  const b = (await c.req.json().catch(() => ({}))) as { token?: string; password?: string };
  const pw = String(b.password ?? "");
  if (pw.length < 8 || pw.length > 100) throw new HttpError(400, "Password must be 8–100 characters");
  const [t] = await sql`select "userId", "expiresAt", "usedAt" from "LocalToken" where hash = ${sha(String(b.token ?? ""))}`;
  if (!t || t.usedAt || new Date(t.expiresAt) < new Date()) throw new HttpError(410, "This link has expired. Ask for a new one.");
  const [a] = await sql`select days, "activatedAt" from "LocalAccount" where "userId" = ${t.userId}`;
  if (!a) throw new HttpError(404, "Account not found");
  const exp = !a.activatedAt && a.days ? new Date(Date.now() + a.days * 86400_000) : null;
  await sql`update "LocalAccount" set "passwordHash" = ${await Bun.password.hash(pw)}, "activatedAt" = coalesce("activatedAt", now()), "expiresAt" = coalesce(${exp}, "expiresAt") where "userId" = ${t.userId}`;
  await sql`update "LocalToken" set "usedAt" = now() where "userId" = ${t.userId}`;
  const [acct] = await sql`select disabled, "expiresAt" from "LocalAccount" where "userId" = ${t.userId}`;
  if (acct.disabled) throw new HttpError(403, "Your access has ended. Ask your coach.");
  await sql`update "User" set "lastLoginAt" = now() where id = ${t.userId}`;
  const jwt = await sign({ uid: t.userId, exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 }, CFG.sessionSecret, "HS256");
  setCookie(c, "fh_session", jwt, { ...cookieOpts, maxAge: SESSION_DAYS * 86400 });
  return c.json({ ok: true });
});
const forgotHits = new Map<string, number[]>();
app.post("/auth/local/forgot", async (c) => {
  const origin = c.req.header("origin");
  if (origin && new URL(origin).host !== (c.req.header("host") ?? "")) throw new HttpError(403, "Bad origin");
  const ip = (c.req.header("x-forwarded-for") ?? "").split(",")[0].trim(), hits = (forgotHits.get(ip) ?? []).filter((x) => x > Date.now() - 3600_000);
  if (hits.length >= 5) throw new HttpError(429, "Too many requests. Try again later.");
  forgotHits.set(ip, [...hits, Date.now()]);
  const email = String(((await c.req.json().catch(() => ({}))) as { email?: string }).email ?? "").trim().toLowerCase().slice(0, 120);
  const [a] = await sql`select a."userId", a.email, a.disabled, a."expiresAt", a."passwordHash", u."globalName" as name from "LocalAccount" a join "User" u on u.id = a."userId" where lower(a.email) = ${email}`;
  if (a && a.email && !a.disabled && !(a.expiresAt && new Date(a.expiresAt) < new Date())) await inviteMail(a.userId, a.name ?? "", a.email, a.passwordHash ? "reset" : "invite");
  return c.json({ ok: true }); // same answer whether or not the address exists
});

// ── API guard: session + same-origin writes ─────────────────
app.use("/api/*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("origin");
    const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
    if (!origin || new URL(origin).host !== host) throw new HttpError(403, "Cross-origin request blocked");
  }
  const user = await currentUser(c);
  if (!user) throw new HttpError(401, "Sign in with Discord");
  c.set("user", user);
  await next();
});
const staffOnly = (c: Context<Env>) => { if (!isStaff(c.get("user"))) throw new HttpError(403, "Coach or Admin role required"); };

app.get("/api/dashboard", async (c) => c.json(await loadDashboard(c.get("user"), c.get("user").id)));
app.get("/api/winrate", async (c) => c.json(await signalsWeekly()));
app.get("/api/catalog", async (c) => c.json(await loadCatalog()));

// Share this week's win rate to Discord (Admin only). The channel is a Discord webhook URL that Hannah pastes once on the card (kept encrypted),
// or WINRATE_DISCORD_WEBHOOK_URL / the bot + WINRATE_CHANNEL_ID from Railway.
const WEBHOOK_RE = /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
async function storedWebhook() {
  const [r] = await sql`select value from "AppSetting" where key = 'winrate_webhook'`;
  try { return r ? decrypt(r.value as string) : ""; } catch { return ""; }
}
const adminOnly = (c: Context<Env>) => { if (c.get("user").role !== "ADMIN") throw new HttpError(403, "Admin role required"); };
// ── Signals results and stats: admin only. The data lives in the Signals database, behind a private function that only this server can call. ──
const SIGNALS_ADMIN = "https://gtzwxamwnuxjnamwmtyn.supabase.co/functions/v1/signals-admin";
async function signalsCall(path: string, init: RequestInit = {}) {
  const secret = env.SIGNALS_ADMIN_SECRET;
  if (!secret) throw new HttpError(503, "Signals isn't connected yet.");
  const r = await fetch(SIGNALS_ADMIN + path, { ...init, headers: { "Content-Type": "application/json", "x-flowhub-secret": secret }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) { console.error("signals-admin", r.status, await r.text().catch(() => "")); throw new HttpError(502, "Couldn't reach the signals data. Try again in a moment."); }
  return r.json();
}
// The Stats page every member sees: trade time, strategy, direction, session and result only (no prices).
let statsCache: { at: number; rows: unknown[] } | null = null;
app.get("/api/signals/stats", async (c) => {
  if (!statsCache || Date.now() - statsCache.at > 60_000) {
    const j = (await signalsCall("?days=120")) as { rows?: Record<string, unknown>[] };
    const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
    statsCache = { at: Date.now(), rows: (j.rows ?? []).map((r) => ({ id: Number(r.id), received_at: r.received_at, indicator: r.indicator ?? null, direction: r.direction ?? null, session_key: r.session_key ?? null, result: r.result ?? null, result_pts: num(r.result_pts), entry_px: null, stop_px: null, target_px: null, headline: null })) };
  }
  return c.json({ rows: statsCache.rows });
});
app.get("/api/coach/signals", async (c) => {
  adminOnly(c);
  const days = Math.max(1, Math.min(400, Number(c.req.query("days")) || 120));
  const j = (await signalsCall(`?days=${days}`)) as { rows?: Record<string, unknown>[] };
  const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
  return c.json({ rows: (j.rows ?? []).map((r) => ({ ...r, id: Number(r.id), entry_px: num(r.entry_px), stop_px: num(r.stop_px), target_px: num(r.target_px), result_pts: num(r.result_pts) })) });
});
app.put("/api/coach/signals/:id/result", async (c) => {
  adminOnly(c);
  const id = Number(c.req.param("id")), b = (await c.req.json().catch(() => ({}))) as { result?: unknown; pts?: unknown };
  const result = b.result === null || b.result === "" ? null : String(b.result);
  if (!Number.isInteger(id) || id < 1 || (result !== null && !["target", "stopped", "be", "manual", "skipped"].includes(result))) throw new HttpError(400, "Bad result");
  const pts = result === "skipped" || b.pts === undefined || b.pts === null || b.pts === "" ? null : Number(b.pts);
  if (pts !== null && !Number.isFinite(pts)) throw new HttpError(400, "Points must be a number");
  await signalsCall("/result", { method: "PUT", body: JSON.stringify({ id, result, pts }) });
  weeklyCache = null; statsCache = null; // the home screen card, the Stats page and the website pick the new result up straight away
  await audit(c.get("user").id, "signals.result", String(id), { result, pts });
  return c.json({ ok: true });
});
app.put("/api/winrate/discord", async (c) => {
  adminOnly(c);
  const url = String(((await c.req.json().catch(() => ({}))) as { url?: string }).url ?? "").trim();
  if (!WEBHOOK_RE.test(url)) throw new HttpError(400, "That doesn't look like a Discord webhook URL. It starts with https://discord.com/api/webhooks/");
  await sql`insert into "AppSetting" (key, value) values ('winrate_webhook', ${encrypt(url)}) on conflict (key) do update set value = excluded.value, "updatedAt" = now()`;
  await audit(c.get("user").id, "winrate.webhook.set");
  return c.json({ ok: true, message: "Discord channel connected." });
});
app.post("/api/winrate/share", async (c) => {
  adminOnly(c);
  const u = c.get("user");
  const w = (await signalsWeekly()).current;
  if (!(w.wins + w.losses)) throw new HttpError(400, "No results entered this week yet");
  const content = shareText(w);
  const hook = env.WINRATE_DISCORD_WEBHOOK_URL || (await storedWebhook()), chan = env.WINRATE_CHANNEL_ID;
  if (!hook && !(CFG.botToken && chan)) throw new HttpError(409, "NOT_CONNECTED");
  const body = JSON.stringify({ content, allowed_mentions: { parse: [] } });
  const res = hook
    ? await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(15_000) })
    : await fetch(`${DISCORD}/channels/${chan}/messages`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bot ${CFG.botToken}` }, body, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) { console.error("winrate share", res.status, await res.text().catch(() => "")); throw new HttpError(502, "Discord didn't accept the post. Paste a fresh webhook URL and try again."); }
  await audit(u.id, "winrate.share", null, { week: w.weekStart });
  return c.json({ ok: true, message: "Posted to Discord." });
});

app.put("/api/roadmap", async (c) => {
  const u = c.get("user");
  const d = roadmapSchema.parse(await c.req.json());
  await sql`
    insert into "Roadmap" (id, "userId", "monthlyIncomeGoal", "tradingDaysPerWeek", "strategyMode", "multiSession", strategies, "avgRR", "tradesPerDay", "primaryInstrument", "avgStopPoints")
    values (${randomUUID()}, ${u.id}, ${d.monthlyIncomeGoal}, ${d.tradingDaysPerWeek}, ${d.strategyMode}::"StrategyMode", ${d.multiSession}, ${pgArray(d.strategies)}::text[],
            ${d.avgRR}, ${d.tradesPerDay}, ${d.primaryInstrument}::"Instrument", ${d.avgStopPoints})
    on conflict ("userId") do update set "monthlyIncomeGoal" = excluded."monthlyIncomeGoal", "tradingDaysPerWeek" = excluded."tradingDaysPerWeek",
      "strategyMode" = excluded."strategyMode", "multiSession" = excluded."multiSession", strategies = excluded.strategies, "avgRR" = excluded."avgRR",
      "tradesPerDay" = excluded."tradesPerDay", "primaryInstrument" = excluded."primaryInstrument", "avgStopPoints" = excluded."avgStopPoints", "updatedAt" = now()`;
  return c.json({ ok: true });
});

// Accounts
app.post("/api/accounts", async (c) => {
  const u = c.get("user");
  const d = accountInput.parse(await c.req.json());
  const [t] = await sql`select t.*, f.name as firm from "AccountTemplate" t join "PropFirm" f on f.id = t."firmId" where t.id = ${d.templateId} and t."isActive"`;
  if (!t) throw new HttpError(400, "Unknown account");
  const snapshot: RulesDTO = {
    firm: t.firm, planName: t.planName, accountSize: t.accountSize, profitTarget: t.profitTarget, maxLoss: t.maxLoss, drawdownModel: t.drawdownModel,
    drawdownNote: t.drawdownNote, dailyLossLimit: t.dailyLossLimit, dailyLossNote: t.dailyLossNote, consistencyPct: t.consistencyPct,
    consistencyNote: t.consistencyNote, minDays: t.minDays, maxMinis: t.maxMinis, maxMicros: t.maxMicros, profitSplit: t.profitSplit,
    notes: t.notes, sourceUrl: t.sourceUrl, dataStatus: t.dataStatus,
  };
  const id = randomUUID();
  await sql`insert into "MemberAccount" (id, "userId", "templateId", nickname, stage, "startDate", quantity, "targetPassDays", "riskPerTradeOverride", "dailyLossLimitOverride", "ruleSnapshot")
            values (${id}, ${u.id}, ${t.id}, ${d.nickname ?? null}, ${d.stage}::"AccountStage", ${d.startDate}::date, ${d.quantity}, ${d.targetPassDays ?? null},
                    ${d.riskPerTradeOverride ?? null}, ${d.dailyLossLimitOverride ?? null}, ${JSON.stringify(snapshot)}::jsonb)`;
  return c.json({ id });
});
async function ownAccount(c: Context<Env>) {
  const [a] = await sql`select id from "MemberAccount" where id = ${c.req.param("id")} and "userId" = ${c.get("user").id}`;
  if (!a) throw new HttpError(404, "Not found");
  return a.id as string;
}
app.patch("/api/accounts/:id", async (c) => {
  const id = await ownAccount(c);
  const d = accountPatch.parse(await c.req.json());
  await patchRow("MemberAccount", id, d, { stage: "AccountStage", startDate: "date" });
  return c.json({ ok: true });
});
app.delete("/api/accounts/:id", async (c) => {
  const id = await ownAccount(c);
  await sql`delete from "MemberAccount" where id = ${id}`;
  return c.json({ ok: true });
});

// Journal
async function checkOwnAccount(userId: string, accountId?: string | null) {
  if (!accountId) return;
  const [a] = await sql`select id from "MemberAccount" where id = ${accountId} and "userId" = ${userId}`;
  if (!a) throw new HttpError(400, "Unknown account");
}
app.post("/api/journal", async (c) => {
  const u = c.get("user");
  const d = journalInput.parse(await c.req.json());
  await checkOwnAccount(u.id, d.memberAccountId);
  const id = randomUUID();
  await sql`insert into "JournalEntry" (id, "userId", "memberAccountId", "tradeDate", ticker, direction, "setupType", contracts, "riskPct", "riskDollars",
              "rrPlanned", "rrRealized", outcome, pnl, emotion, "followedPlan", "flowCheck", "screenshotUrl", notes)
            values (${id}, ${u.id}, ${d.memberAccountId ?? null}, ${d.tradeDate}::date, ${d.ticker}, ${d.direction}::"Direction", ${d.setupType},
              ${d.contracts ?? null}, ${d.riskPct ?? null}, ${d.riskDollars ?? null}, ${d.rrPlanned ?? null}, ${d.rrRealized ?? null},
              ${d.outcome}::"Outcome", ${d.pnl}, ${d.emotion}::"Emotion", ${d.followedPlan}, ${d.flowCheck ?? null}, ${d.screenshotUrl ?? null}, ${d.notes ?? null})`;
  return c.json({ id });
});
async function ownEntry(c: Context<Env>) {
  const [e] = await sql`select id from "JournalEntry" where id = ${c.req.param("id")} and "userId" = ${c.get("user").id}`;
  if (!e) throw new HttpError(404, "Not found"); // coaches can read journals but never edit them
  return e.id as string;
}
app.patch("/api/journal/:id", async (c) => {
  const id = await ownEntry(c);
  const d = journalPatch.parse(await c.req.json());
  await checkOwnAccount(c.get("user").id, d.memberAccountId);
  await patchRow("JournalEntry", id, d, { tradeDate: "date", direction: "Direction", outcome: "Outcome", emotion: "Emotion" });
  return c.json({ ok: true });
});
app.delete("/api/journal/:id", async (c) => {
  const id = await ownEntry(c);
  await sql`delete from "JournalEntry" where id = ${id}`;
  return c.json({ ok: true });
});

// Routine: pre-session checklist + weekly self-review. Private to the member (coaches never see these).
const LOG_KINDS = new Set(["checklist", "review"]);
app.get("/api/log", async (c) => {
  const rows = await sql`select kind, day::text as day, data from "MemberLog" where "userId" = ${c.get("user").id} and day >= (current_date - 120) order by day desc`;
  return c.json(rows.map((r: { kind: string; day: string; data: unknown }) => ({ kind: r.kind, day: r.day, data: typeof r.data === "string" ? JSON.parse(r.data) : r.data })));
});
app.put("/api/log", async (c) => {
  const b = (await c.req.json()) as { kind?: string; day?: string; data?: unknown };
  if (!b.kind || !LOG_KINDS.has(b.kind) || !b.day || !/^\d{4}-\d{2}-\d{2}$/.test(b.day)) throw new HttpError(400, "Bad entry");
  const json = JSON.stringify(b.data ?? {});
  if (json.length > 4000) throw new HttpError(400, "Too long");
  await sql`insert into "MemberLog" (id, "userId", kind, day, data) values (${randomUUID()}, ${c.get("user").id}, ${b.kind}, ${b.day}::date, ${json}::jsonb)
            on conflict ("userId", kind, day) do update set data = excluded.data, "updatedAt" = now()`;
  return c.json({ ok: true });
});

// Practice tab: graded reps (coaches see a summary) + the member's progress state (XP, streak, review queue).
const PRACTICE_MODEL_SET = new Set<string>(PRACTICE_MODELS);
app.get("/api/practice", async (c) => {
  const uid = c.get("user").id;
  const [[st], reps] = await Promise.all([
    sql`select state from "PracticeState" where "userId" = ${uid}`,
    sql`select model, drill, ok, tags, "createdAt" from "PracticeRep" where "userId" = ${uid} and "createdAt" > now() - interval '120 days' order by "createdAt" desc limit 1500`,
  ]);
  const state = st ? unwrapState(st.state) : null;
  return c.json({ state, reps: (reps as { model: string; drill: string; ok: boolean; tags: string[]; createdAt: Date }[]).reverse().map((r) => ({ t: new Date(r.createdAt).getTime(), m: r.model, d: r.drill, ok: r.ok, tags: r.tags ?? [] })) });
});
app.post("/api/practice/rep", async (c) => {
  const b = (await c.req.json()) as { m?: string; d?: string; ok?: boolean; tags?: unknown; xp?: number };
  if (!b.m || !PRACTICE_MODEL_SET.has(b.m) || !b.d || !/^[a-z]{2,20}$/.test(b.d) || typeof b.ok !== "boolean") throw new HttpError(400, "Bad rep");
  const tags = Array.isArray(b.tags) ? b.tags.filter((t): t is string => typeof t === "string" && /^[a-z0-9-]{2,30}$/.test(t)).slice(0, 6) : [];
  const xp = Math.max(0, Math.min(200, Math.round(Number(b.xp) || 0)));
  await sql`insert into "PracticeRep" (id, "userId", model, drill, ok, tags, xp) values (${randomUUID()}, ${c.get("user").id}, ${b.m}, ${b.d}, ${b.ok}, ${pgArray(tags)}::text[], ${xp})`;
  return c.json({ ok: true });
});
app.put("/api/practice/state", async (c) => {
  const json = JSON.stringify((await c.req.json()) ?? {});
  if (json.length > 8000) throw new HttpError(400, "Too long");
  await sql`insert into "PracticeState" ("userId", state) values (${c.get("user").id}, ${json}::jsonb)
            on conflict ("userId") do update set state = excluded.state, "updatedAt" = now()`;
  return c.json({ ok: true });
});


// Trading School: progress synced from the school page, exam attempts, coach unlocks.
// The page saves under `v2`; the Classic school (earlier page) saves ch / dives / ck / ex. Each save only sends its own keys and they are merged.
const SCHOOL_MODULE_SET = new Set(SCHOOL_MODULE_IDS);
const ID_RE = /^[a-z0-9-]{1,20}$/;
const clampInt = (v: unknown, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
function cleanSchoolState(b: unknown): SchoolState {
  const o = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
  const out: SchoolState = {};
  if (o.v2 && typeof o.v2 === "object") {
    const m: Record<string, ModuleProgress> = {};
    for (const [k, v] of Object.entries(((o.v2 as Record<string, unknown>).m && typeof (o.v2 as Record<string, unknown>).m === "object" ? (o.v2 as Record<string, unknown>).m : {}) as Record<string, Record<string, unknown>>).slice(0, 40)) {
      if (!SCHOOL_MODULE_SET.has(k) || !v || typeof v !== "object") continue;
      const s = String(v.s ?? "000");
      m[k] = { s: /^[01]{3,4}$/.test(s) ? s.slice(0, 3) : "000", p: v.p ? 1 : 0, t: v.t ? 1 : 0, sc: clampInt(v.sc, 0, 100), a: clampInt(v.a, 1, 999), n: clampInt(v.n, 0, 999), at: Math.max(0, Number(v.at) || 0) };
    }
    out.v2 = { m };
  }
  if (Array.isArray(o.ch)) out.ch = o.ch.filter((x): x is string => typeof x === "string" && ID_RE.test(x)).slice(0, 60);
  if (o.dives && typeof o.dives === "object") {
    const dives: Record<string, Record<string, number>> = {};
    for (const [k, v] of Object.entries(o.dives as Record<string, unknown>).slice(0, 60)) {
      if (!ID_RE.test(k) || !v || typeof v !== "object") continue;
      dives[k] = Object.fromEntries(Object.keys(v).filter((x) => ID_RE.test(x)).slice(0, 30).map((x) => [x, 1]));
    }
    out.dives = dives;
  }
  const best = (m: unknown) => {
    const res: Record<string, { best: number; pass: boolean; n: number; at: number }> = {};
    for (const [k, v] of Object.entries((m && typeof m === "object" ? m : {}) as Record<string, Record<string, unknown>>).slice(0, 40)) {
      if (!ID_RE.test(k) || !v || typeof v !== "object") continue;
      res[k] = { best: Math.max(0, Math.min(1, Number(v.best) || 0)), pass: v.pass === true, n: Math.max(0, Math.min(10000, Math.round(Number(v.n) || 0))), at: Math.max(0, Number(v.at) || 0) };
    }
    return res;
  };
  if (o.ck && typeof o.ck === "object") out.ck = best(o.ck);
  if (o.ex && typeof o.ex === "object") out.ex = best(o.ex);
  return out;
}
app.get("/api/school", async (c) => {
  const u = c.get("user");
  const [[row], [pace], [acct], [path], proofRows] = await Promise.all([
    sql`select state, unlocks from "SchoolProgress" where "userId" = ${u.id}`,
    sql`select "perWeek", preset, baseline, "startedAt", emails from "SchoolPace" where "userId" = ${u.id} and track = 'fundamentals'`,
    sql`select email from "LocalAccount" where "userId" = ${u.id} and email is not null and not disabled`,
    sql`select modes, answers, "committedAt", "lockedAt" from "SchoolPath" where "userId" = ${u.id}`,
    sql`select ref, score, total, pass, "createdAt" from "SchoolAttempt" where "userId" = ${u.id} and kind = 'po'`,
  ]);
  const js = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  const proofs: Record<string, { pass: boolean; sc: number; at: number }> = {};
  for (const r of proofRows as Record<string, any>[]) proofs[r.ref] = { pass: !!r.pass, sc: Math.round((r.score / r.total) * 100), at: new Date(r.createdAt).getTime() };
  return c.json({
    state: row ? (isStaff(u) ? unwrapState(row.state) : normState(unwrapState(row.state), "fundamentals", new Set((row.unlocks ?? []) as string[]))) : null, unlocks: isStaff(u) ? ["all"] : row?.unlocks ?? [], staff: isStaff(u), name: u.globalName ?? u.username,
    pace: pace ? { perWeek: Number(pace.perWeek), preset: pace.preset, baseline: pace.baseline, startedAt: new Date(pace.startedAt).toISOString(), emails: pace.emails } : null,
    hasEmail: !!acct,
    learnPath: ((await sql`select path from "LearningPath" where "userId" = ${u.id}`)[0]?.path as string | undefined) ?? null,
    path: path ? { modes: js(path.modes), answers: js(path.answers), committedAt: new Date(path.committedAt).toISOString(), locked: !!path.lockedAt } : null,
    proofs,
  });
});
app.put("/api/school", async (c) => {
  const clean = cleanSchoolState(await c.req.json());
  // A module only counts as passed on the server if a passing attempt was logged for it (the fundamentals log their 3/3 practice completion as an 'ex' attempt). A tested-out module needs a passing proof attempt instead.
  const mods = clean.v2?.m;
  if (mods && Object.values(mods).some((x) => x.p === 1 || x.t === 1)) {
    const rows = (await sql`select distinct ref, kind from "SchoolAttempt" where "userId" = ${c.get("user").id} and kind in ('ex', 'po') and pass = true`) as { ref: string; kind: string }[];
    const ex = new Set(rows.filter((r) => r.kind === "ex").map((r) => r.ref)), po = new Set(rows.filter((r) => r.kind === "po").map((r) => r.ref));
    for (const [id, x] of Object.entries(mods)) {
      if (x.t === 1 && !(po.has(id) && isProvable(id))) x.t = 0;
      if (x.p === 1 && !(ex.has(id) || x.t === 1)) { x.p = 0; x.sc = 0; }
    }
  }
  if (clean.v2?.m && !isStaff(c.get("user"))) {
    const [ur] = await sql`select unlocks from "SchoolProgress" where "userId" = ${c.get("user").id}`;
    clean.v2.m = normalizeOrder(SCHOOL_MODULES.map((x) => x.id), clean.v2.m, OPEN_FIRST.fundamentals, new Set(((ur?.unlocks ?? []) as string[]))) as Record<string, ModuleProgress>;
  }
  const json = JSON.stringify(clean);
  if (json.length > 20000) throw new HttpError(400, "Too long");
  // stored as one real object per member (the text cast makes it an object, not a JSON string); an older odd shape is replaced by this save
  await sql`insert into "SchoolProgress" ("userId", state) values (${c.get("user").id}, (${json}::text)::jsonb)
            on conflict ("userId") do update set state = case when jsonb_typeof("SchoolProgress".state) = 'object' then "SchoolProgress".state || excluded.state else excluded.state end, "updatedAt" = now()`;
  return c.json({ ok: true });
});
app.post("/api/school/attempt", async (c) => {
  const b = (await c.req.json()) as { kind?: string; ref?: string; score?: number; total?: number; pass?: boolean; secs?: number };
  const score = Math.round(Number(b.score)), total = Math.round(Number(b.total));
  if ((b.kind !== "ck" && b.kind !== "ex" && b.kind !== "po") || !b.ref || !ID_RE.test(b.ref) || !(total > 0 && total <= 50) || !(score >= 0 && score <= total) || typeof b.pass !== "boolean")
    throw new HttpError(400, "Bad attempt");
  const u = c.get("user"), secs = Math.max(0, Math.min(7200, Math.round(Number(b.secs) || 0)));
  if (b.kind === "ex" && b.pass && (SCHOOL_MODULE_SET.has(b.ref) || [...ORDERFLOW_MODULE_IDS, ...ORDERFLOW_OPTIONAL_IDS].includes(b.ref)) && score < Math.ceil(total * 0.8 - 1e-9)) throw new HttpError(400, "Bad attempt");
  if (b.kind === "po") {
    // A proof exam: only for a module on the student's own prove-it list, once, and never for GEX, INVERTIX or the final read.
    if (!isProvable(b.ref)) throw new HttpError(400, "This module cannot be tested out");
    if (b.pass && score < proofNeeded(total)) throw new HttpError(400, "Bad attempt");
    const [path] = await sql`select modes from "SchoolPath" where "userId" = ${u.id}`;
    const modes = path ? (typeof path.modes === "string" ? JSON.parse(path.modes) : path.modes) : {};
    if (modes[b.ref] !== "prove") throw new HttpError(403, "This module is not on your prove-it list");
    try {
      await sql`insert into "SchoolAttempt" (id, "userId", kind, ref, score, total, pass, secs) values (${randomUUID()}, ${u.id}, 'po', ${b.ref}, ${score}, ${total}, ${b.pass}, ${secs || null})`;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new HttpError(409, "You have already used your proof attempt for this module");
      throw e;
    }
    await sql`update "SchoolPath" set "lockedAt" = coalesce("lockedAt", now()), "updatedAt" = now() where "userId" = ${u.id}`;
    return c.json({ ok: true });
  }
  await sql`insert into "SchoolAttempt" (id, "userId", kind, ref, score, total, pass) values (${randomUUID()}, ${u.id}, ${b.kind}, ${b.ref}, ${score}, ${total}, ${b.pass})`;
  return c.json({ ok: true });
});

// Learning path: the student says where they are; what they already know they do the express way (practice tasks only). Always editable.
app.put("/api/school/path", async (c) => {
  const u = c.get("user"), b = (await c.req.json().catch(() => ({}))) as { modes?: unknown; answers?: unknown };
  const [sp] = await sql`select state from "SchoolProgress" where "userId" = ${u.id}`;
  const st = sp?.state ? (unwrapState(sp.state) as SchoolState | null) : null;
  const passed = new Set(Object.entries(st?.v2?.m ?? {}).filter(([, v]) => (v as { p?: number })?.p === 1).map(([k]) => k));
  const used = new Set(((await sql`select ref from "SchoolAttempt" where "userId" = ${u.id} and kind = 'po'`) as { ref: string }[]).map((r) => r.ref));
  const modes = cleanModes(b.modes, passed, used), answers = cleanAnswers(b.answers);
  await sql`insert into "SchoolPath" ("userId", modes, answers) values (${u.id}, ${JSON.stringify(modes)}::jsonb, ${JSON.stringify(answers)}::jsonb)
            on conflict ("userId") do update set modes = excluded.modes, answers = excluded.answers, "updatedAt" = now()`;
  return c.json({ path: { modes, answers, committedAt: new Date().toISOString(), locked: false } });
});
app.get("/api/coach/paths", async (c) => {
  staffOnly(c);
  const rows = await sql`select u.id, coalesce(u."globalName", u.username) as name, p.modes, p.answers, p."committedAt", p."lockedAt", sp.state
    from "SchoolPath" p join "User" u on u.id = p."userId" left join "SchoolProgress" sp on sp."userId" = u.id order by p."committedAt" desc limit 500`;
  const att = (await sql`select "userId", ref, score, total, pass, secs, "createdAt" from "SchoolAttempt" where kind = 'po' and "userId" = any(${pgArray(rows.map((r: Record<string, any>) => r.id as string))}::text[])`) as Record<string, any>[];
  const [{ n: unbuilt }] = await sql`select count(*)::int as n from "SchoolProgress" sp join "User" u on u.id = sp."userId" where u."isGuildMember" and not exists (select 1 from "SchoolPath" p where p."userId" = sp."userId")`;
  const js = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  const out = rows.map((r: Record<string, any>) => {
    const modes = js(r.modes) as Record<string, string>, ans = js(r.answers) as { start?: string; prop?: string }, mine = att.filter((a) => a.userId === r.id);
    const st = r.state ? (js(r.state) as SchoolState) : null, ms = st?.v2?.m ?? {};
    const tested = Object.values(ms).filter((x) => (x as { p?: number; t?: number }).p === 1 && (x as { t?: number }).t === 1).length;
    const passedAll = Object.values(ms).filter((x) => (x as { p?: number }).p === 1).length;
    const last = mine.length ? new Date(Math.max(...mine.map((a) => new Date(a.createdAt).getTime()))).toISOString() : null;
    return { id: r.id, name: r.name, start: ans.start ?? "", prop: ans.prop ?? "", committedAt: new Date(r.committedAt).toISOString(), locked: !!r.lockedAt,
      prove: Object.values(modes).filter((m) => m === "prove").length, learn: Object.values(modes).filter((m) => m === "learn").length,
      proofPassed: mine.filter((a) => a.pass).length, proofFailed: mine.filter((a) => !a.pass).length, tested, passed: passedAll, total: SCHOOL_MODULES.length,
      fast: mine.filter((a) => a.pass && proofFast(Number(a.secs) || 0, a.total)).length, lastProofAt: last };
  });
  return c.json({ rows: out, unbuilt });
});
app.post("/api/coach/path/:id/reset", async (c) => {
  staffOnly(c);
  await sql`delete from "SchoolPath" where "userId" = ${c.req.param("id")}`; // attempts stay: a used proof attempt is never given back
  return c.json({ ok: true });
});

// ── Trading School pace: chosen modules a week, on/behind status, reminder emails ──
const SETS: Record<TrackId, Set<string>> = { fundamentals: SCHOOL_MODULE_SET, orderflow: new Set(ORDERFLOW_MODULE_IDS), invertix: new Set(INVERTIX_MODULE_IDS), lumen: new Set(LUMEN_MODULE_IDS), exo: new Set(EXO_MODULE_IDS) };
const passedIn = (state: unknown, track: TrackId = "fundamentals"): number => passedInSet(state, SETS[track]);
/** The saved progress of one track for one student (INVERTIX has its own table, the vault keeps its progress with the code). */
async function trackState(userId: string, track: TrackId): Promise<unknown> {
  const [r] = track === "fundamentals" ? await sql`select state from "SchoolProgress" where "userId" = ${userId}`
    : track === "invertix" || track === "orderflow" || track === "lumen" ? await sql`select state from "TrackProgress" where "userId" = ${userId} and track = ${track}`
    : await sql`select state from "VaultAccess" where "userId" = ${userId}`;
  // A passing exam attempt on the server is proof of the pass, even when the saved progress missed it (a failed or stale save must never lock someone out).
  const proven = ((await sql`select distinct ref from "SchoolAttempt" where "userId" = ${userId} and kind = 'ex' and pass = true`) as { ref: string }[]).map((x) => x.ref).filter((x) => SETS[track].has(x) || (BASIC_ONLY_IDS as Record<string, string[]>)[track]?.includes(x));
  return proven.length ? withPasses(r?.state ?? null, proven) : (r?.state ?? null);
}
/** A tiny script that tells a strategy page which path the student is on (placed before the page's own script). */
const pathTag = (p: LearnPath) => (p === "basic" ? '<script>window.LEARN_PATH="basic";</script>' : "");
/** The path a student chose after Foundations. Everyone who has not chosen is on the full Orderflow path (nothing changes for them). */
async function learnPathOf(userId: string): Promise<LearnPath> {
  const [r] = await sql`select path from "LearningPath" where "userId" = ${userId}`;
  return isLearnPath(r?.path) ? r.path : "orderflow";
}
async function pathMap(): Promise<Map<string, LearnPath>> {
  const rows = (await sql`select "userId", path from "LearningPath"`) as { userId: string; path: string }[];
  return new Map(rows.filter((r) => isLearnPath(r.path)).map((r) => [r.userId, r.path as LearnPath]));
}
/** The first lesson of a track the student still has to pass on their path. */
const effPath = (chosen: LearnPath | undefined, ofState: unknown): LearnPath => (orderflowComplete(ofState) ? "orderflow" : chosen ?? "orderflow");
function nextOnPath(t: TrackId, state: unknown, path: LearnPath) {
  if (path === "basic" && (t === "invertix" || t === "lumen" || t === "exo")) {
    const st = unwrapState(state) as { v2?: { m?: Record<string, { p?: number }> } } | null, ids = BASIC_MODULES[t];
    const id = ids.find((x) => st?.v2?.m?.[x]?.p !== 1) ?? ids[ids.length - 1];
    return { title: trackModules(t).find((m) => m.id === id)?.title ?? "" };
  }
  return nextModule(t, state);
}
app.get("/api/learn-path", async (c) => {
  const u = c.get("user"), fs = await trackState(u.id, "fundamentals");
  const [r] = await sql`select path from "LearningPath" where "userId" = ${u.id}`;
  return c.json({ path: isLearnPath(r?.path) ? r.path : null, fundamentalsDone: isStaff(u) || fundamentalsComplete(fs) });
});
app.put("/api/learn-path", async (c) => {
  const u = c.get("user"), b = (await c.req.json().catch(() => ({}))) as { path?: unknown };
  if (!isLearnPath(b.path)) throw new HttpError(400, "Pick a path");
  if (!isStaff(u) && !fundamentalsComplete(await trackState(u.id, "fundamentals"))) throw new HttpError(403, "Finish the Foundations first");
  await sql`insert into "LearningPath" ("userId", path) values (${u.id}, ${b.path}) on conflict ("userId") do update set path = excluded.path, "updatedAt" = now()`;
  return c.json({ path: b.path });
});
/** A saved state with its passes put back in order (nobody skips ahead). Used when state is read and written. */
function normState(state: unknown, track: TrackId, skip: ReadonlySet<string> = new Set()): unknown {
  if (!state) return state;
  const st = unwrapState(state) as { v2?: { m?: Record<string, ModuleProgress> } } | null;
  if (!st?.v2?.m) return st;
  return { ...st, v2: { ...st.v2, m: normalizeOrder(trackModuleIds(track), st.v2.m, OPEN_FIRST[track], skip) } };
}
const trackOf = (v: unknown): TrackId => (isTrack(v) ? v : "fundamentals");
/** One track's saved state and last activity out of a pace row that joined all four progress tables. */
const rowState = (r: Record<string, any>, t: TrackId) => (t === "fundamentals" ? r.fstate : t === "orderflow" ? r.ostate : t === "invertix" ? r.istate : t === "lumen" ? r.lstate : r.xstate);
const rowActive = (r: Record<string, any>, t: TrackId) => (t === "fundamentals" ? r.factive : t === "orderflow" ? r.oactive : t === "invertix" ? r.iactive : t === "lumen" ? r.lactive : r.xactive);
const paceOut = (p: Record<string, unknown>) => ({ perWeek: Number(p.perWeek), preset: p.preset ?? null, baseline: p.baseline as number, startedAt: new Date(p.startedAt as string).toISOString(), emails: !!p.emails });
app.put("/api/school/pace", async (c) => {
  const u = c.get("user"), b = (await c.req.json().catch(() => ({}))) as { track?: unknown; perWeek?: unknown; preset?: unknown; emails?: unknown };
  const track = trackOf(b.track);
  const [old] = await sql`select "perWeek" from "SchoolPace" where "userId" = ${u.id} and track = ${track}`;
  if (b.perWeek == null && !old) throw new HttpError(400, "Pick a pace");
  const perWeek = b.perWeek == null ? Number(old.perWeek) : clampPace(b.perWeek);
  // a student sets their pace once; after that only a coach can change it
  if (old && Number(old.perWeek) !== perWeek && !isStaff(u)) throw new HttpError(403, "Your pace is already set. Ask a coach if it needs to change.");
  const preset = typeof b.preset === "string" && /^[a-z]{3,10}$/.test(b.preset) ? b.preset : "custom";
  const emails = b.emails !== false;
  const baseline = passedIn(await trackState(u.id, track), track);
  const [row] = !old || Number(old.perWeek) !== perWeek
    ? await sql`insert into "SchoolPace" ("userId", track, "perWeek", preset, baseline, emails) values (${u.id}, ${track}, ${perWeek}, ${preset}, ${baseline}, ${emails})
        on conflict ("userId", track) do update set "perWeek" = excluded."perWeek", preset = excluded.preset, baseline = excluded.baseline, "startedAt" = now(), "setAt" = now(), changes = "SchoolPace".changes + 1, emails = excluded.emails, "nudgeStreak" = 0
        returning "perWeek", preset, baseline, "startedAt", emails`
    : await sql`update "SchoolPace" set emails = ${emails} where "userId" = ${u.id} and track = ${track} returning "perWeek", preset, baseline, "startedAt", emails`;
  return c.json({ pace: paceOut(row) });
});
/** The student's pace on one track, plus whether they have an email address for reminders. */
async function paceFor(userId: string, track: TrackId) {
  const [[pace], [acct]] = await Promise.all([
    sql`select "perWeek", preset, baseline, "startedAt", emails from "SchoolPace" where "userId" = ${userId} and track = ${track}`,
    sql`select email from "LocalAccount" where "userId" = ${userId} and email is not null and not disabled`,
  ]);
  return { pace: pace ? paceOut(pace) : null, hasEmail: !!acct };
}
const unsubSig = (id: string) => createHmac("sha256", CFG.sessionSecret).update("pace-unsub:" + id).digest("hex").slice(0, 32);
app.get("/unsub/pace", async (c) => {
  const id = c.req.query("u") ?? "", t = c.req.query("t") ?? "";
  if (!id || t !== unsubSig(id)) return c.html(pageShell("<h1>That link did not work</h1><p>You can turn reminders off any time from “Your pace” inside the Trading School.</p>"), 400);
  await sql`update "SchoolPace" set emails = false where "userId" = ${id}`;
  return c.html(pageShell("<h1>Reminders are off</h1><p>You will not get pace reminder emails any more. You can turn them back on from “Your pace” in the Trading School.</p><p><a href=\"/school\" style=\"color:#8cc4ff\">Back to the school</a></p>"));
});
app.get("/api/coach/pace", async (c) => {
  staffOnly(c);
  const now = new Date();
  const rows = await sql`select u.id, coalesce(u."globalName", u.username) as name, p.track, p."perWeek", p.preset, p.baseline, p."startedAt", p."setAt", p.changes, p.emails, p."lastNudgeAt", p."nudgeCount",
      sp.state as fstate, sp."updatedAt" as factive, tp.state as istate, tp."updatedAt" as iactive, tf.state as ostate, tf."updatedAt" as oactive, tl.state as lstate, tl."updatedAt" as lactive, v.state as xstate, v."updatedAt" as xactive, (a.email is not null and not a.disabled) as "hasEmail"
    from "SchoolPace" p join "User" u on u.id = p."userId" left join "SchoolProgress" sp on sp."userId" = u.id
      left join "TrackProgress" tp on tp."userId" = u.id and tp.track = 'invertix' left join "TrackProgress" tf on tf."userId" = u.id and tf.track = 'orderflow' left join "TrackProgress" tl on tl."userId" = u.id and tl.track = 'lumen' left join "VaultAccess" v on v."userId" = u.id left join "LocalAccount" a on a."userId" = u.id order by p."setAt" desc limit 500`;
  const [{ n: unset }] = await sql`select count(*)::int as n from "SchoolProgress" sp join "User" u on u.id = sp."userId" where u."isGuildMember" and not exists (select 1 from "SchoolPace" p where p."userId" = sp."userId" and p.track = 'fundamentals')`;
  const okRows = (await sql`select "userId", ref from "SchoolAttempt" where kind = 'ex' and pass = true group by "userId", ref`) as { userId: string; ref: string }[];
  const passBy = new Map<string, string[]>();
  for (const a of okRows) if (SCHOOL_MODULE_SET.has(a.ref)) passBy.set(a.userId, [...(passBy.get(a.userId) ?? []), a.ref]);
  const lpm = await pathMap();
  const out = rows.map((r: Record<string, any>) => {
    const track = trackOf(r.track), pth = effPath(lpm.get(r.id), r.ostate), total = trackTotalFor(track, pth), active = rowActive(r, track);
    const state = track === "fundamentals" ? withPasses(rowState(r, track), passBy.get(r.id)) : rowState(r, track);
    const passed = passedOnPath(state, track, pth), perWeek = Number(r.perWeek), exp = expectedPassed(r.baseline, perWeek, new Date(r.startedAt), now, total);
    const left = total - passed, fin = passed >= total ? null : new Date(now.getTime() + (left / perWeek) * 7 * 86400_000).toISOString();
    const act = active ? new Date(active).toISOString() : null;
    return { id: r.id, track, name: r.name, perWeek, preset: r.preset, passed, total, expected: exp, status: paceStatus(passed, exp, total), finish: fin, lastActive: act, setAt: new Date(r.setAt).toISOString(), changes: r.changes,
      emails: !!r.emails, hasEmail: !!r.hasEmail, nudges: r.nudgeCount, lastNudgeAt: r.lastNudgeAt ? new Date(r.lastNudgeAt).toISOString() : null };
  });
  return c.json({ rows: out, unset });
});
app.post("/api/coach/pace/:id", async (c) => {
  staffOnly(c);
  const id = c.req.param("id"), b = (await c.req.json().catch(() => ({}))) as { track?: unknown; perWeek?: unknown; reset?: boolean };
  const track = trackOf(b.track);
  if (b.reset) { await sql`delete from "SchoolPace" where "userId" = ${id} and track = ${track}`; return c.json({ ok: true }); }
  const perWeek = clampPace(b.perWeek);
  const [row] = await sql`update "SchoolPace" set "perWeek" = ${perWeek}, preset = 'custom', baseline = ${passedIn(await trackState(id, track), track)}, "startedAt" = now(), "setAt" = now(), changes = changes + 1, "nudgeStreak" = 0 where "userId" = ${id} and track = ${track} returning "userId"`;
  if (!row) throw new HttpError(404, "This member has not set a pace yet");
  return c.json({ ok: true });
});

// Reminder emails: a short nudge when someone has gone quiet for about one study gap at their pace and is not ahead of it.
const NUDGE_FROM_UTC = 14, NUDGE_TO_UTC = 23; // 10am to 7pm Eastern
const firstName = (n: string) => (n.trim().split(/\s+/)[0] || "there").replace(/[<>&"]/g, "");
const nudgeHtml = (name: string, passed: number, total: number, next: { n: number; title: string }, behind: boolean, perWeek: number, unsub: string, track: TrackId = "fundamentals") =>
  `<div style="font-family:Arial,sans-serif;background:#030405;color:#e6ebf2;padding:32px"><div style="max-width:480px;margin:auto"><div style="font-weight:900;font-size:22px;letter-spacing:.02em"><span style="color:#ff6a00">F</span>LOWHUB</div><h2 style="margin:24px 0 8px">Next up, ${firstName(name)}: Module ${next.n}</h2><p style="color:#929fb2;line-height:1.6;margin:0 0 6px"><b style="color:#e6ebf2">${next.title.replace(/[<>&"]/g, "")}</b></p><p style="color:#929fb2;line-height:1.6">You have passed ${passed} of ${total} modules.${behind ? ` You set a pace of ${perWeek} a week, and one short session gets you back on it.` : " One short session keeps your streak going."}</p><p style="margin:24px 0"><a href="${baseUrl()}${TRACK_URL[track]}" style="background:#ff6a00;color:#160a00;font-weight:700;padding:12px 20px;text-decoration:none;border-radius:8px">Continue ${TRACK_NAME[track]}</a></p><p style="color:#66717f;font-size:12px">Too many emails? <a href="${unsub}" style="color:#8cc4ff">Turn reminders off</a>. You can change your pace any time inside the school.</p></div></div>`;
async function runPaceNudges(now = new Date()): Promise<number> {
  const h = now.getUTCHours();
  if (process.env.PACE_EMAILS !== "on") return 0;   // reminder emails are OFF unless PACE_EMAILS=on is set deliberately
  if (h < NUDGE_FROM_UTC || h >= NUDGE_TO_UTC || !process.env.RESEND_API_KEY) return 0;
  const rows = await sql`select p."userId", p.track, p."perWeek", p.baseline, p."startedAt", p."lastNudgeAt", p."nudgeStreak", u."globalName" as name, a.email,
      sp.state as fstate, sp."updatedAt" as factive, tp.state as istate, tp."updatedAt" as iactive, tf.state as ostate, tf."updatedAt" as oactive, tl.state as lstate, tl."updatedAt" as lactive, v.state as xstate, v."updatedAt" as xactive
    from "SchoolPace" p join "User" u on u.id = p."userId" join "LocalAccount" a on a."userId" = p."userId" and a.email is not null and not a.disabled and (a."expiresAt" is null or a."expiresAt" > now())
    left join "SchoolProgress" sp on sp."userId" = p."userId" left join "TrackProgress" tp on tp."userId" = p."userId" and tp.track = 'invertix' left join "TrackProgress" tf on tf."userId" = p."userId" and tf.track = 'orderflow' left join "TrackProgress" tl on tl."userId" = p."userId" and tl.track = 'lumen' left join "VaultAccess" v on v."userId" = p."userId"
    where p.emails and u.role = 'MEMBER'::"Role" limit 1000`;
  let sent = 0;
  const lpm2 = await pathMap();
  for (const r of rows as Record<string, any>[]) {
    const track = trackOf(r.track), pth = effPath(lpm2.get(r.userId), r.ostate), total = trackTotalFor(track, pth), state = rowState(r, track), activeAt = rowActive(r, track);
    const passed = passedOnPath(state, track, pth);
    if (passed >= total) continue;
    const perWeek = Number(r.perWeek), exp = expectedPassed(r.baseline, perWeek, new Date(r.startedAt), now, total);
    if (paceStatus(passed, exp, total) === "ahead") continue;
    const act = activeAt ? new Date(activeAt) : null, last = r.lastNudgeAt ? new Date(r.lastNudgeAt) : null;
    const streak = act && last && act > last ? 0 : r.nudgeStreak;           // they came back since the last email
    if (streak >= PACE_MAX_NUDGES) continue;
    const quietSince = Math.max(new Date(r.startedAt).getTime(), act?.getTime() ?? 0, last?.getTime() ?? 0);
    if (now.getTime() - quietSince < nudgeGapDays(perWeek) * 86400_000) continue;
    const [claim] = await sql`update "SchoolPace" set "lastNudgeAt" = now(), "nudgeCount" = "nudgeCount" + 1, "nudgeStreak" = ${streak + 1}
      where "userId" = ${r.userId} and track = ${track} and ("lastNudgeAt" is null or "lastNudgeAt" < now() - interval '20 hours') returning "userId"`;
    if (!claim) continue;
    const nextDef = nextModule(track, state);
    const behind = paceStatus(passed, exp, total) === "behind";
    const unsub = `${baseUrl()}/unsub/pace?u=${encodeURIComponent(r.userId)}&t=${unsubSig(r.userId)}`;
    const ok = await sendMail(r.email, `Next up in ${TRACK_NAME[track]}: ${nextDef.title}`, nudgeHtml(r.name ?? "", passed, total, { n: nextDef.n, title: nextDef.title }, behind, perWeek, unsub, track));
    if (ok) sent++; else await sql`update "SchoolPace" set "nudgeCount" = greatest("nudgeCount" - 1, 0), "nudgeStreak" = ${streak}, "lastNudgeAt" = ${last} where "userId" = ${r.userId} and track = ${track}`;
  }
  return sent;
}
setTimeout(() => runPaceNudges().catch((e) => console.error("pace nudges", e)), 120_000);
setInterval(() => runPaceNudges().catch((e) => console.error("pace nudges", e)), 3600_000);

// ── Daily GEX levels: fetched, worked out and saved by the server every weekday at 8:30 AM Eastern ──
const etParts = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, h: +p.hour, m: +p.minute, dow: p.weekday as string };
};
/** CBOE stamps its feed in UTC ("2026-10-19 20:23:54"); this turns it into a real instant. */
const feedInstant = (label: unknown): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(label ?? ""));
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))) : null;
};
const gexHealth: { lastTry: string | null; lastError: string | null; lastOk: string | null } = { lastTry: null, lastError: null, lastOk: null };
async function fetchGexChain() {
  const r = await fetch("https://cdn.cboe.com/api/global/delayed_quotes/options/_NDX.json", { headers: { "User-Agent": "Mozilla/5.0 (compatible; FLOWHUB/1.0)", Accept: "application/json" }, signal: AbortSignal.timeout(45_000) });
  if (!r.ok) throw new Error(`CBOE answered ${r.status}`);
  const j = (await r.json()) as { timestamp?: string; data?: { current_price?: number; last_trade_time?: string; options?: { option: string; open_interest: number; iv: number; gamma: number }[] } };
  const d = j.data;
  if (!d?.options?.length || !(Number(d.current_price) > 0)) throw new Error("CBOE sent no options chain");
  return { spot: Number(d.current_price), label: String(j.timestamp ?? d.last_trade_time ?? ""), options: d.options.map((o) => ({ sym: o.option, oi: Number(o.open_interest), iv: o.iv, gamma: o.gamma })) };
}
async function runGex(): Promise<{ ok: boolean; message: string }> {
  gexHealth.lastTry = new Date().toISOString();
  try {
    const now = new Date(), today = etParts(now).ymd, f = await fetchGexChain();
    const res = computeGex(f.options, f.spot, now);
    if (!res) throw new Error("Not enough option data to work out levels");
    const feedAt = feedInstant(f.label);
    await sql`insert into "GexDaily" (day, symbol, levels, "feedLabel", "feedAt") values (${today}, 'NDX', ${JSON.stringify(res)}::jsonb, ${f.label}, ${feedAt})
              on conflict (day, symbol) do update set levels = excluded.levels, "feedLabel" = excluded."feedLabel", "feedAt" = excluded."feedAt", "fetchedAt" = now()`;
    gexHealth.lastOk = new Date().toISOString(); gexHealth.lastError = null;
    return { ok: true, message: `Saved levels for ${today} (feed ${f.label})` };
  } catch (e) {
    gexHealth.lastError = (e as Error).message;
    console.error("gex", e);
    return { ok: false, message: (e as Error).message };
  }
}
let gexBusy = false;
async function gexTick() {
  const e = etParts();
  if (gexBusy) return;
  const inWindow = !(e.dow === "Sat" || e.dow === "Sun" || e.h < 8 || (e.h === 8 && e.m < 30) || e.h >= 11);
  const [any] = await sql`select 1 as x from "GexDaily" where symbol = 'NDX' limit 1`;
  if (!inWindow && any) return; // outside 8:30-11:00 we only fetch once, the very first time, so there is something to show right away
  const [have] = await sql`select 1 as x from "GexDaily" where day = ${e.ymd} and symbol = 'NDX'`;
  if (have) return;
  if (gexHealth.lastTry && Date.now() - Date.parse(gexHealth.lastTry) < 10 * 60_000) return; // retry every 10 minutes until it works
  gexBusy = true;
  try { await runGex(); } finally { gexBusy = false; }
}
// Daily GEX pull is OFF (removed on request). Set GEX_DAILY=on to bring the 8:30 AM job back.
if (process.env.GEX_DAILY === "on") setInterval(() => gexTick().catch((e) => console.error("gex tick", e)), 60_000);
const gexRow = (r: Record<string, any>) => {
  const lv = (typeof r.levels === "string" ? JSON.parse(r.levels) : r.levels) as GexResult;
  const day = typeof r.day === "string" ? r.day.slice(0, 10) : new Date(r.day).toISOString().slice(0, 10);
  return { day, levels: lv, feedLabel: r.feedLabel ?? null, feedAt: r.feedAt ? new Date(r.feedAt).toISOString() : null, fetchedAt: new Date(r.fetchedAt).toISOString() };
};
app.get("/api/gex/latest", async (c) => {
  const rows = await sql`select day, levels, "feedLabel", "feedAt", "fetchedAt" from "GexDaily" where symbol = 'NDX' order by day desc limit 12`;
  const list = rows.map(gexRow), cur = list[0] ?? null;
  const basis = cur ? Math.round(estimateBasis(cur.levels.spot, new Date(), Number(process.env.GEX_CARRY_RATE ?? 0.035))) : null;
  const u = c.get("user");
  return c.json({ current: cur, history: list.slice(1, 11).map((x) => ({ day: x.day, callWall: x.levels.all.callWall, flip: x.levels.all.flip, putWall: x.levels.all.putWall, spot: x.levels.spot, regime: x.levels.all.regime })), legend: EXPORT_LEGEND, basis, today: etParts().ymd,
    health: isStaff(u) ? gexHealth : undefined });
});
app.post("/api/coach/gex/run", async (c) => { staffOnly(c); if (process.env.GEX_DAILY !== "on") return c.json({ ok: false, message: "Daily GEX levels are turned off." }); return c.json(await runGex()); });

// Trading plan (Trading Plan → Build your plan)
app.get("/api/plan", async (c) => {
  const [row] = await sql`select plan, "updatedAt" from "TradingPlan" where "userId" = ${c.get("user").id}`;
  const plan = row ? { ...(typeof row.plan === "string" ? JSON.parse(row.plan) : row.plan), models: cleanPlanModels((typeof row.plan === "string" ? JSON.parse(row.plan) : row.plan).models), done: true, updatedAt: new Date(row.updatedAt).toISOString() } : null;
  return c.json({ plan });
});
app.put("/api/plan", async (c) => {
  const p = tradingPlanInput.parse(await c.req.json());
  await sql`insert into "TradingPlan" ("userId", plan) values (${c.get("user").id}, ${JSON.stringify(p)}::jsonb)
            on conflict ("userId") do update set plan = excluded.plan, "updatedAt" = now()`;
  return c.json({ ok: true });
});

// Projection (multi-account income plan) — one per member, it becomes their trading plan
app.put("/api/projection", async (c) => {
  const u = c.get("user");
  const { name, ...config } = projectionInput.parse(await c.req.json());
  const ids = [...new Set(config.rows.map((r) => r.templateId))];
  const found = await sql`select id from "AccountTemplate" where id = any(${pgArray(ids)}::text[]) and "isActive"`;
  if (found.length !== ids.length) throw new HttpError(400, "Unknown account");
  await sql`insert into "Projection" (id, "userId", name, config) values (${randomUUID()}, ${u.id}, ${name}, ${JSON.stringify(config)}::jsonb)
            on conflict ("userId") do update set name = excluded.name, config = excluded.config, "updatedAt" = now()`;
  return c.json({ ok: true });
});
app.delete("/api/projection", async (c) => {
  await sql`delete from "Projection" where "userId" = ${c.get("user").id}`;
  return c.json({ ok: true });
});

app.post("/api/feedback/:id/read", async (c) => {
  const r = await sql`update "CoachFeedback" set "readAt" = now() where id = ${c.req.param("id")} and "traderId" = ${c.get("user").id} returning id`;
  if (!r.length) throw new HttpError(404, "Not found");
  return c.json({ ok: true });
});

// Usage tracking: the dashboard, school and practice pages send a small heartbeat (seconds spent in a section); coaches read it back.
const USAGE_AREAS = new Set(["dashboard", "school", "practice", "vault", "invertix", "orderflow", "lumen"]);
app.post("/api/usage", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { sid?: string; area?: string; section?: string; secs?: number };
  if (!b.sid || !/^[A-Za-z0-9-]{8,48}$/.test(b.sid) || !b.area || !USAGE_AREAS.has(b.area)) throw new HttpError(400, "Bad usage ping");
  const section = String(b.section ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 80) || "Other";
  const secs = clampInt(b.secs, 0, 120);
  const uid = c.get("user").id;
  await sql`insert into "UsageSession" (id, "userId", seconds) values (${b.sid}, ${uid}, ${secs})
            on conflict (id) do update set "lastSeenAt" = now(), seconds = "UsageSession".seconds + ${secs} where "UsageSession"."userId" = ${uid}`;
  if (secs > 0)
    await sql`insert into "UsageDaily" ("userId", day, area, section, seconds) values (${uid}, (now() at time zone 'America/New_York')::date, ${b.area}, ${section}, ${secs})
              on conflict ("userId", day, area, section) do update set seconds = "UsageDaily".seconds + ${secs}, "updatedAt" = now()`;
  return c.json({ ok: true });
});
app.get("/api/coach/usage", async (c) => {
  staffOnly(c);
  const rows = await sql`
    select u.id, coalesce(u."globalName", u.username) as name, u.role, u."lastLoginAt",
           max(s."lastSeenAt") as "lastSeen",
           count(s.id) filter (where s."startedAt" > now() - interval '7 days')::int as sessions7,
           coalesce(sum(s.seconds) filter (where s."startedAt" > now() - interval '7 days'), 0)::int as secs7
    from "User" u left join "UsageSession" s on s."userId" = u.id
    where u."isGuildMember" or exists (select 1 from "UsageSession" x where x."userId" = u.id)
    group by u.id order by max(s."lastSeenAt") desc nulls last, u.username limit 500`;
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return c.json(rows.map((r: Record<string, unknown>) => ({ id: r.id, name: r.name, role: r.role, lastSeen: iso(r.lastSeen), lastLogin: iso(r.lastLoginAt), sessions7: r.sessions7, minutes7: Math.round(Number(r.secs7) / 60) })));
});
app.get("/api/coach/usage/:id", async (c) => {
  staffOnly(c);
  const id = c.req.param("id"), days = clampInt(c.req.query("days") ?? 30, 1, 120);
  const [sessions, sections] = await Promise.all([
    sql`select "startedAt", "lastSeenAt", seconds from "UsageSession" where "userId" = ${id} order by "startedAt" desc limit 25`,
    sql`select area, section, sum(seconds)::int as seconds, max(day) as "lastDay" from "UsageDaily" where "userId" = ${id} and day > (now() at time zone 'America/New_York')::date - ${days}::int group by area, section order by sum(seconds) desc limit 200`,
  ]);
  const iso = (v: unknown) => new Date(v as string).toISOString();
  return c.json({
    days,
    sessions: sessions.map((s: Record<string, unknown>) => ({ startedAt: iso(s.startedAt), lastSeenAt: iso(s.lastSeenAt), minutes: Math.round(Number(s.seconds) / 60) })),
    sections: sections.map((s: Record<string, unknown>) => ({ area: s.area, section: s.section, minutes: Math.round((Number(s.seconds) / 60) * 10) / 10, lastDay: String(s.lastDay).slice(0, 10) })),
  });
});

// ─────────────────────────────────────────────────────────────
// The vault (ECHO and ORBIT): its own page, served only to members Hannah approved (mentorship role + a code she issued).
// The lessons never reach the browser of anyone else: they are not in the school page, the practice page or any public asset.
// ─────────────────────────────────────────────────────────────
/** Coaches and admins can open every course. These links are how they get there. */
const staffCourseLinks = (u: UserRow) => (isStaff(u) ? '<a href="/orderflow">Orderflow</a><a href="/invertix">INVERTIX</a><a href="/lumen">LUMEN</a><a href="/vault">ECHO x ORBIT</a>' : "");
const rolesOf = (u: { guildRoleIds?: unknown }): string[] => {
  const gr = u.guildRoleIds;
  return Array.isArray(gr) ? gr.map(String) : typeof gr === "string" ? gr.replace(/[{}"]/g, "").split(",").filter(Boolean) : [];
};
const hasMentorRole = (u: { guildRoleIds?: unknown }) => rolesOf(u).some((id) => CFG.mentorshipRoles.includes(id) || /mentor/i.test(ROLE_NAMES.get(id) ?? ""));
type VaultRow = { userId: string; codeHash: string; codeHint: string; redeemedAt: Date | null; revokedAt: Date | null; mentorshipOverride: boolean; orderflow: boolean; state: unknown };
// "orderflow": the member has the mentorship role and the code, but has not passed the Orderflow tests yet
type VaultAccess = { level: "open" | "code" | "orderflow" | "lumen" | "none"; orderflow: boolean; row: VaultRow | null; path?: LearnPath };
async function vaultAccess(u: UserRow): Promise<VaultAccess> {
  if (isStaff(u)) return { level: "open", orderflow: u.role === "ADMIN", row: null }; // staff can look around; only an admin sees the sealed room
  const [row] = (await sql`select * from "VaultAccess" where "userId" = ${u.id}`) as VaultRow[];
  if (!row || row.revokedAt || !(hasMentorRole(u) || row.mentorshipOverride)) return { level: "none", orderflow: false, row: row ?? null };
  if (!row.redeemedAt) return { level: "code", orderflow: false, row };
  // every strategy is behind the Orderflow tests (someone already partway through the vault keeps their way in)
  const [os, fs, chosen] = await Promise.all([trackState(u.id, "orderflow"), trackState(u.id, "fundamentals"), learnPathOf(u.id)]);
  if (!strategyOpen(os, fs, chosen)) return { level: "orderflow", orderflow: false, row };
  const eff: LearnPath = orderflowComplete(os) ? "orderflow" : chosen, ls = await trackState(u.id, "lumen");
  // the strategies go in order: ECHO x ORBIT opens when LUMEN is passed (someone already partway through the vault keeps their way in)
  if (!strategyDone(ls, "lumen", eff) && !(row.state && passedIn(row.state, "exo") > 0)) return { level: "lumen", orderflow: false, row, path: eff };
  return { level: "open", orderflow: !!row.orderflow, row, path: eff };
}
const readPrivate = async (name: string) => {
  const f = Bun.file(`${import.meta.dir}/assets/${name}`);
  return (await f.exists()) ? new Uint8Array(await f.arrayBuffer()) : null;
};
let vaultHtml: { etag: string; html: string } | null = null;
const tries = new Map<string, { n: number; reset: number }>();
const LOCK_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>The Vault · FLOWHUB</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@900&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500&display=swap">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(ellipse at 50% 38%,#0f141b 0,#05070a 58%,#020304 100%);color:#e6ebf2;font:15px/1.5 Inter,system-ui,sans-serif;overflow:hidden}
a{color:#8cc4ff}.back{position:fixed;top:18px;left:20px;font-size:13px;text-decoration:none;color:#929fb2}
.wrap{text-align:center;padding:24px;max-width:460px}
.door{position:relative;width:224px;height:224px;margin:0 auto 26px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#232b36,#10151c 60%,#0a0d12);box-shadow:0 0 0 2px #28313e,0 0 0 10px #0b0f14,0 0 0 11px #28313e,0 24px 60px rgba(0,0,0,.7);transition:transform 1.1s cubic-bezier(.6,0,.2,1),opacity .9s}
.door:before{content:"";position:absolute;inset:22px;border-radius:50%;border:2px dashed #2f3a48}
.door:after{content:"";position:absolute;inset:60px;border-radius:50%;background:#0a0d12;box-shadow:inset 0 0 0 2px #28313e}
.bolts i{position:absolute;width:10px;height:10px;border-radius:50%;background:#394555;left:107px;top:7px;transform-origin:5px 105px}
.dial{position:absolute;z-index:2;inset:74px;border-radius:50%;border:2px solid #ff6a00;transition:transform 1.1s cubic-bezier(.6,0,.2,1)}
.dial:before{content:"";position:absolute;left:50%;top:-8px;width:3px;height:16px;margin-left:-1.5px;background:#ff6a00}
.open .dial{transform:rotate(720deg)}.open .door{transform:scale(1.6);opacity:0}
h1{font:900 26px Archivo,Arial Black,sans-serif;letter-spacing:.02em;margin:0 0 8px}p{color:#929fb2;margin:0 0 20px}
form{display:flex;gap:8px;justify-content:center}input{width:210px;background:#0a0d12;border:1px solid #28313e;color:#e6ebf2;border-radius:3px;padding:11px 12px;font:500 16px "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;text-align:center}
input:focus{outline:2px solid #ff6a00;outline-offset:1px}button{background:#ff6a00;color:#fff;border:0;border-radius:3px;padding:11px 18px;font:600 14px Inter,sans-serif;cursor:pointer}button:disabled{opacity:.5}
.msg{min-height:22px;margin-top:14px;font-size:14px;color:#ff5d73}.fine{margin-top:26px;font-size:12.5px;color:#66717f}
</style></head><body><a class="back" href="/">← FLOWHUB home</a>
<div class="wrap" id="w"><div class="door" aria-hidden="true"><span class="bolts"><i style="transform:rotate(0)"></i><i style="transform:rotate(45deg)"></i><i style="transform:rotate(90deg)"></i><i style="transform:rotate(135deg)"></i><i style="transform:rotate(180deg)"></i><i style="transform:rotate(225deg)"></i><i style="transform:rotate(270deg)"></i><i style="transform:rotate(315deg)"></i></span><div class="dial"></div></div>
<h1>ECHO and ORBIT</h1><p>The vault is by invitation: mentorship members only. Enter the code Hannah gave you.</p>
<form id="f"><input id="c" placeholder="FH-XXXXX-XXXXX" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="16" aria-label="Vault code"><button id="b" type="submit">Open</button></form>
<div class="msg" id="m" role="status"></div><p class="fine">No code yet? If you are in mentorship, send Hannah a message on Discord. Everything in the vault stays inside it.</p></div>
<script>
const f=document.getElementById('f'),c=document.getElementById('c'),m=document.getElementById('m'),b=document.getElementById('b'),w=document.getElementById('w');
f.addEventListener('submit',async e=>{e.preventDefault();m.textContent='';b.disabled=true;
 try{const r=await fetch('/api/vault/redeem',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({code:c.value})}),j=await r.json().catch(()=>({}));
  if(r.ok){w.classList.add('open');m.style.color='#3ee0a1';m.textContent='Opening…';setTimeout(()=>location.reload(),1250)}else{m.textContent=j.error||'That code did not work.';b.disabled=false}}
 catch(x){m.textContent='Could not reach FLOWHUB. Try again.';b.disabled=false}});
</script></body></html>`;
app.get("/vault", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/");
  const acc = await vaultAccess(user);
  if (acc.level === "orderflow") {
    const os = await trackState(user.id, "orderflow");
    return c.html(pageShell(`<h1>ECHO and ORBIT open after Foundations on the Basic Path, or with your Orderflow certificate</h1><p>Your vault code is in. Choose your path in the Trading School, or pass every Orderflow test. You have passed <b>${passedIn(os, "orderflow")} of ${trackTotal("orderflow")}</b> modules.</p><p><a href="/orderflow" style="color:#8cc4ff">Continue Orderflow →</a></p><p><a href="/" style="color:#66717f">FLOWHUB home</a></p>`), 200, { "Cache-Control": "no-store" });
  }
  if (acc.level === "lumen") {
    const ls = await trackState(user.id, "lumen");
    return c.html(pageShell(`<h1>ECHO and ORBIT open when you pass LUMEN</h1><p>Your vault code is in. The strategies go in order. You have passed <b>${passedOnPath(ls, "lumen", acc.path ?? "orderflow")} of ${trackTotalFor("lumen", acc.path ?? "orderflow")}</b> LUMEN lessons.</p><p><a href="/lumen" style="color:#8cc4ff">Continue LUMEN →</a></p><p><a href="/" style="color:#66717f">FLOWHUB home</a></p>`), 200, { "Cache-Control": "no-store" });
  }
  if (acc.level !== "open") return c.html(LOCK_PAGE, 200, { "Cache-Control": "no-store" });
  const gz = await readPrivate("vault.html.gz");
  if (!gz) return c.text("The vault is not installed yet.", 404);
  const etag = String(Bun.hash(gz));
  if (!vaultHtml || vaultHtml.etag !== etag) vaultHtml = { etag, html: gunzipSync(gz).toString("utf8") };
  const nav = `<nav class="fh-nav" aria-label="FLOWHUB"><a href="/school">Trading School</a><a href="/practice">Practice</a><a href="/#plan">Trading Plan</a><a href="/#stats">Stats</a>${isStaff(user) ? '<a href="/#coach">Coach Portal</a>' : ""}</nav>`;
  return c.html(vaultHtml.html.replace("<!--FH_NAV-->", nav + pathTag(acc.path ?? "orderflow")), 200, { "Cache-Control": "no-store" });
});
app.post("/api/vault/redeem", async (c) => {
  const u = c.get("user");
  const now = Date.now(), t = tries.get(u.id);
  if (t && t.reset > now && t.n >= 8) throw new HttpError(429, "Too many tries. Wait a few minutes and try again.");
  const bump = () => tries.set(u.id, t && t.reset > now ? { n: t.n + 1, reset: t.reset } : { n: 1, reset: now + 10 * 60 * 1000 });
  const b = (await c.req.json().catch(() => ({}))) as { code?: string };
  const acc = await vaultAccess(u);
  const bad = () => { bump(); return new HttpError(400, "That code did not work."); };
  if (acc.level === "open") return c.json({ ok: true });
  if (acc.level !== "code" || !acc.row || !b.code) throw bad();
  const want = Buffer.from(acc.row.codeHash, "hex"), got = Buffer.from(hashCode(b.code, CFG.sessionSecret), "hex");
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw bad();
  await sql`update "VaultAccess" set "redeemedAt" = now(), "updatedAt" = now() where "userId" = ${u.id}`;
  await audit(u.id, "VAULT_OPEN", u.id);
  tries.delete(u.id);
  return c.json({ ok: true });
});
// what the home screen shows: the open door, the code door (a code was issued), or a dim "restricted" tile
app.get("/api/vault/status", async (c) => {
  const acc = await vaultAccess(c.get("user"));
  return c.json({ status: acc.level === "open" ? "open" : acc.level === "code" ? "code" : acc.level === "orderflow" ? "orderflow" : acc.level === "lumen" ? "lumen" : "restricted" });
});
app.get("/api/vault/progress", async (c) => {
  const u = c.get("user"), acc = await vaultAccess(u);
  if (acc.level !== "open") throw new HttpError(403, "Not open");
  const [row] = acc.row ? await sql`select state from "VaultAccess" where "userId" = ${u.id}` : [];
  const state = row?.state ? normState(row.state, "exo", acc.path === "basic" ? basicOrderSkip("exo") : undefined) : null;
  return c.json({ state, unlocks: isStaff(u) ? ["all"] : [], name: u.globalName ?? u.username, orderflow: acc.orderflow, ...(await paceFor(u.id, "exo")) });
});
app.put("/api/vault/progress", async (c) => {
  const u = c.get("user"), acc = await vaultAccess(u);
  if (acc.level !== "open") throw new HttpError(403, "Not open");
  if (!acc.row) return c.json({ ok: true }); // staff preview: nothing is saved
  const set = new Set([...VAULT_MODULE_IDS, ...BASIC_ONLY_IDS.exo]), o = (await c.req.json().catch(() => ({}))) as { v2?: { m?: Record<string, Record<string, unknown>> } };
  const m: Record<string, ModuleProgress> = {};
  for (const [k, v] of Object.entries(o.v2?.m ?? {}).slice(0, 30)) {
    if (!set.has(k) || !v || typeof v !== "object") continue;
    const s = String(v.s ?? "000");
    m[k] = { s: /^[01]{3,4}$/.test(s) ? s.slice(0, 3) : "000", p: v.p ? 1 : 0, t: v.t ? 1 : 0, sc: clampInt(v.sc, 0, 100), a: clampInt(v.a, 1, 999), n: clampInt(v.n, 0, 999), at: Math.max(0, Number(v.at) || 0) };
  }
  const mv = isStaff(u) ? m : normalizeOrder(trackModuleIds("exo"), m, 0, acc.path === "basic" ? basicOrderSkip("exo") : undefined);
  await sql`update "VaultAccess" set state = ${JSON.stringify({ v2: { m: mv } })}::jsonb, "updatedAt" = now() where "userId" = ${u.id}`;
  return c.json({ ok: true });
});
// ─────────────────────────────────────────────────────────────
// ORDERFLOW: its own page, opened by the fundamentals certificate. Every module has an exam. Passing all of them is what opens the strategies:
// INVERTIX here, and ECHO and ORBIT in the vault. Coaches and admins can always open all of them.
// ─────────────────────────────────────────────────────────────
async function orderflowAccess(u: UserRow) {
  const [fs, os] = await Promise.all([trackState(u.id, "fundamentals"), trackState(u.id, "orderflow")]);
  const earned = orderflowOpen(fs);
  return { open: isStaff(u) || earned, earned, staff: isStaff(u), fPassed: passedIn(fs, "fundamentals"), fTotal: trackTotal("fundamentals"), oPassed: passedIn(os, "orderflow"), oTotal: trackTotal("orderflow"), state: os };
}
let ofHtml: { etag: string; html: string } | null = null;
app.get("/orderflow", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/");
  const acc = await orderflowAccess(user);
  if (!acc.open) return c.html(pageShell(`<h1>Orderflow opens with your fundamentals certificate</h1><p>Finish the Trading Fundamentals to open Orderflow. You have passed <b>${acc.fPassed} of ${acc.fTotal}</b> modules.</p><p><a href="/school" style="color:#8cc4ff">Continue the fundamentals →</a></p><p><a href="/" style="color:#66717f">FLOWHUB home</a></p>`), 200, { "Cache-Control": "no-store" });
  const gz = await readPrivate("orderflow.html.gz");
  if (!gz) return c.text("Orderflow is not installed yet.", 404);
  const etag = String(Bun.hash(gz));
  if (!ofHtml || ofHtml.etag !== etag) ofHtml = { etag, html: gunzipSync(gz).toString("utf8") };
  const nav = `<nav class="fh-nav" aria-label="FLOWHUB"><a href="/school">Trading School</a><a href="/practice">Practice</a><a href="/#plan">Trading Plan</a><a href="/#stats">Stats</a>${isStaff(user) ? '<a href="/#coach">Coach Portal</a>' : ""}</nav>`;
  return c.html(ofHtml.html.replace("<!--FH_NAV-->", nav), 200, { "Cache-Control": "no-store" });
});
app.get("/api/orderflow/status", async (c) => {
  const acc = await orderflowAccess(c.get("user"));
  return c.json({ status: acc.earned ? "open" : "locked", staffBypass: acc.staff && !acc.earned, fundamentals: { passed: acc.fPassed, total: acc.fTotal }, orderflow: { passed: acc.oPassed, total: acc.oTotal } });
});
app.get("/api/orderflow/progress", async (c) => {
  const u = c.get("user"), acc = await orderflowAccess(u);
  if (!acc.open) throw new HttpError(403, "Not open");
  const state = acc.state ? (isStaff(u) ? acc.state : normState(acc.state, "orderflow")) : null;
  return c.json({ state, unlocks: isStaff(u) ? ["all"] : [], name: u.globalName ?? u.username, ...(await paceFor(u.id, "orderflow")) });
});
app.put("/api/orderflow/progress", async (c) => {
  const u = c.get("user"), acc = await orderflowAccess(u);
  if (!acc.open) throw new HttpError(403, "Not open");
  const set = new Set([...ORDERFLOW_MODULE_IDS, ...ORDERFLOW_OPTIONAL_IDS]), o = (await c.req.json().catch(() => ({}))) as { v2?: { m?: Record<string, Record<string, unknown>> } };
  // These exams are the key to every strategy, so a module only counts as passed if a passing exam attempt (80% or better) was logged for it on the server.
  const rows = (await sql`select distinct ref from "SchoolAttempt" where "userId" = ${u.id} and kind = 'ex' and pass = true`) as { ref: string }[];
  const passedRefs = new Set(rows.map((r) => r.ref));
  const m: Record<string, ModuleProgress> = {};
  for (const [k, v] of Object.entries(o.v2?.m ?? {}).slice(0, 30)) {
    if (!set.has(k) || !v || typeof v !== "object") continue;
    const s = String(v.s ?? "000"), p = v.p && passedRefs.has(k) ? 1 : 0;
    m[k] = { s: /^[01]{3,4}$/.test(s) ? s.slice(0, 3) : "000", p, sc: p ? clampInt(v.sc, 0, 100) : 0, a: clampInt(v.a, 1, 999), n: clampInt(v.n, 0, 999), at: Math.max(0, Number(v.at) || 0) };
  }
  // a saved pass is never taken back by a stale page
  const [old] = await sql`select state from "TrackProgress" where "userId" = ${u.id} and track = 'orderflow'`;
  const prev = old?.state ? (unwrapState(old.state) as { v2?: { m?: Record<string, ModuleProgress> } } | null) : null;
  for (const [k, v] of Object.entries(prev?.v2?.m ?? {})) if (set.has(k) && v?.p === 1 && m[k]?.p !== 1) m[k] = { ...(m[k] ?? { s: "111", a: 1, n: 1, at: 0 }), ...v };
  const mo = isStaff(u) ? m : normalizeOrder(ORDERFLOW_MODULE_IDS, m, 0);
  await sql`insert into "TrackProgress" ("userId", track, state) values (${u.id}, 'orderflow', ${JSON.stringify({ v2: { m: mo } })}::jsonb)
            on conflict ("userId", track) do update set state = excluded.state, "updatedAt" = now()`;
  return c.json({ ok: true });
});
// ─────────────────────────────────────────────────────────────
// INVERTIX: its own page, opened by the Orderflow certificate (every Orderflow module test passed). A student who had already passed an INVERTIX
// module before the gate existed keeps their way in. Coaches and admins can always open it.
// ─────────────────────────────────────────────────────────────
async function invertixAccess(u: UserRow) {
  const [os, is, fs, path] = await Promise.all([trackState(u.id, "orderflow"), trackState(u.id, "invertix"), trackState(u.id, "fundamentals"), learnPathOf(u.id)]);
  const earned = strategyOpen(os, fs, path);
  return { path: orderflowComplete(os) ? ("orderflow" as LearnPath) : path, open: isStaff(u) || earned, earned, staff: isStaff(u), oPassed: passedIn(os, "orderflow"), oTotal: trackTotal("orderflow"), iPassed: passedIn(is, "invertix"), iTotal: trackTotal("invertix"), state: is };
}
let invHtml: { etag: string; html: string } | null = null;
app.get("/invertix", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/");
  const acc = await invertixAccess(user);
  if (!acc.open) return c.html(pageShell(`<h1>INVERTIX opens after Foundations on the Basic Path, or with your Orderflow certificate</h1><p>Finish the Foundations and choose your path, or pass every Orderflow test. You have passed <b>${acc.oPassed} of ${acc.oTotal}</b> modules.</p><p><a href="/orderflow" style="color:#8cc4ff">Continue Orderflow →</a></p><p><a href="/" style="color:#66717f">FLOWHUB home</a></p>`), 200, { "Cache-Control": "no-store" });
  const gz = await readPrivate("invertix.html.gz");
  if (!gz) return c.text("INVERTIX is not installed yet.", 404);
  const etag = String(Bun.hash(gz));
  if (!invHtml || invHtml.etag !== etag) invHtml = { etag, html: gunzipSync(gz).toString("utf8") };
  const nav = `<nav class="fh-nav" aria-label="FLOWHUB"><a href="/school">Trading School</a><a href="/practice">Practice</a><a href="/#plan">Trading Plan</a><a href="/#stats">Stats</a>${isStaff(user) ? '<a href="/#coach">Coach Portal</a>' : ""}</nav>`;
  return c.html(invHtml.html.replace("<!--FH_NAV-->", nav + pathTag(acc.path)), 200, { "Cache-Control": "no-store" });
});
// what the home screen shows: the open door, or the locked door with how far along the fundamentals are
app.get("/api/invertix/status", async (c) => {
  const acc = await invertixAccess(c.get("user"));
  return c.json({ status: acc.earned ? "open" : "locked", staffBypass: acc.staff && !acc.earned, orderflow: { passed: acc.oPassed, total: acc.oTotal }, invertix: { passed: acc.iPassed, total: acc.iTotal } });
});
app.get("/api/invertix/progress", async (c) => {
  const u = c.get("user"), acc = await invertixAccess(u);
  if (!acc.open) throw new HttpError(403, "Not open");
  const state = acc.state ? normState(acc.state, "invertix", acc.path === "basic" ? basicOrderSkip("invertix") : undefined) : null;
  return c.json({ state, unlocks: isStaff(u) ? ["all"] : [], name: u.globalName ?? u.username, ...(await paceFor(u.id, "invertix")) });
});
app.put("/api/invertix/progress", async (c) => {
  const u = c.get("user"), acc = await invertixAccess(u);
  if (!acc.open) throw new HttpError(403, "Not open");
  const set = new Set(trackModuleIds("invertix")), o = (await c.req.json().catch(() => ({}))) as { v2?: { m?: Record<string, Record<string, unknown>> } };
  const m: Record<string, ModuleProgress> = {};
  for (const [k, v] of Object.entries(o.v2?.m ?? {}).slice(0, 30)) {
    if (!set.has(k) || !v || typeof v !== "object") continue;
    const s = String(v.s ?? "000");
    m[k] = { s: /^[01]{3,4}$/.test(s) ? s.slice(0, 3) : "000", p: v.p ? 1 : 0, sc: clampInt(v.sc, 0, 100), a: clampInt(v.a, 1, 999), n: clampInt(v.n, 0, 999), at: Math.max(0, Number(v.at) || 0) };
  }
  const mi = isStaff(u) ? m : normalizeOrder(trackModuleIds("invertix"), m, 0, acc.path === "basic" ? basicOrderSkip("invertix") : undefined);
  await sql`insert into "TrackProgress" ("userId", track, state) values (${u.id}, 'invertix', ${JSON.stringify({ v2: { m: mi } })}::jsonb)
            on conflict ("userId", track) do update set state = excluded.state, "updatedAt" = now()`;
  return c.json({ ok: true });
});
// ─────────────────────────────────────────────────────────────
// LUMEN: its own page, opened by the Orderflow certificate (every Orderflow test passed). Coaches and admins can always open it.
// ─────────────────────────────────────────────────────────────
async function lumenAccess(u: UserRow) {
  const [os, ls, fs, path, is] = await Promise.all([trackState(u.id, "orderflow"), trackState(u.id, "lumen"), trackState(u.id, "fundamentals"), learnPathOf(u.id), trackState(u.id, "invertix")]);
  const eff: LearnPath = orderflowComplete(os) ? "orderflow" : path, doorOpen = strategyOpen(os, fs, path);
  // the strategies go in order: LUMEN opens when INVERTIX is passed (someone already partway through LUMEN keeps their way in)
  const earned = doorOpen && (strategyDone(is, "invertix", eff) || passedIn(ls, "lumen") > 0);
  return { path: eff, doorOpen, prev: { passed: passedOnPath(is, "invertix", eff), total: trackTotalFor("invertix", eff) }, open: isStaff(u) || earned, earned, staff: isStaff(u), oPassed: passedIn(os, "orderflow"), oTotal: trackTotal("orderflow"), lPassed: passedIn(ls, "lumen"), lTotal: trackTotal("lumen"), state: ls };
}
let lumHtml: { etag: string; html: string } | null = null;
app.get("/lumen", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/");
  const acc = await lumenAccess(user);
  if (!acc.open && acc.doorOpen) return c.html(pageShell(`<h1>LUMEN opens when you pass INVERTIX</h1><p>The strategies go in order. You have passed <b>${acc.prev.passed} of ${acc.prev.total}</b> INVERTIX lessons.</p><p><a href="/invertix" style="color:#8cc4ff">Continue INVERTIX →</a></p><p><a href="/" style="color:#66717f">FLOWHUB home</a></p>`), 200, { "Cache-Control": "no-store" });
  if (!acc.open) return c.html(pageShell(`<h1>LUMEN opens after Foundations on the Basic Path, or with your Orderflow certificate</h1><p>Finish the Foundations and choose your path, or pass every Orderflow test. You have passed <b>${acc.oPassed} of ${acc.oTotal}</b> modules.</p><p><a href="/orderflow" style="color:#8cc4ff">Continue Orderflow →</a></p><p><a href="/" style="color:#66717f">FLOWHUB home</a></p>`), 200, { "Cache-Control": "no-store" });
  const gz = await readPrivate("lumen.html.gz");
  if (!gz) return c.text("LUMEN is not installed yet.", 404);
  const etag = String(Bun.hash(gz));
  if (!lumHtml || lumHtml.etag !== etag) lumHtml = { etag, html: gunzipSync(gz).toString("utf8") };
  const nav = `<nav class="fh-nav" aria-label="FLOWHUB"><a href="/school">Trading School</a><a href="/practice">Practice</a><a href="/#plan">Trading Plan</a><a href="/#stats">Stats</a>${isStaff(user) ? '<a href="/#coach">Coach Portal</a>' : ""}</nav>`;
  return c.html(lumHtml.html.replace("<!--FH_NAV-->", nav + pathTag(acc.path)), 200, { "Cache-Control": "no-store" });
});
app.get("/api/lumen/status", async (c) => {
  const acc = await lumenAccess(c.get("user"));
  return c.json({ status: acc.earned ? "open" : "locked", staffBypass: acc.staff && !acc.earned, orderflow: { passed: acc.oPassed, total: acc.oTotal }, lumen: { passed: acc.lPassed, total: acc.lTotal } });
});
app.get("/api/lumen/progress", async (c) => {
  const u = c.get("user"), acc = await lumenAccess(u);
  if (!acc.open) throw new HttpError(403, "Not open");
  const state = acc.state ? normState(acc.state, "lumen", acc.path === "basic" ? basicOrderSkip("lumen") : undefined) : null;
  return c.json({ state, unlocks: isStaff(u) ? ["all"] : [], name: u.globalName ?? u.username, ...(await paceFor(u.id, "lumen")) });
});
app.put("/api/lumen/progress", async (c) => {
  const u = c.get("user"), acc = await lumenAccess(u);
  if (!acc.open) throw new HttpError(403, "Not open");
  const set = new Set(trackModuleIds("lumen")), o = (await c.req.json().catch(() => ({}))) as { v2?: { m?: Record<string, Record<string, unknown>> } };
  const m: Record<string, ModuleProgress> = {};
  for (const [k, v] of Object.entries(o.v2?.m ?? {}).slice(0, 30)) {
    if (!set.has(k) || !v || typeof v !== "object") continue;
    const s = String(v.s ?? "000");
    m[k] = { s: /^[01]{3,4}$/.test(s) ? s.slice(0, 3) : "000", p: v.p ? 1 : 0, sc: clampInt(v.sc, 0, 100), a: clampInt(v.a, 1, 999), n: clampInt(v.n, 0, 999), at: Math.max(0, Number(v.at) || 0) };
  }
  const ml = isStaff(u) ? m : normalizeOrder(trackModuleIds("lumen"), m, 0, acc.path === "basic" ? basicOrderSkip("lumen") : undefined);
  await sql`insert into "TrackProgress" ("userId", track, state) values (${u.id}, 'lumen', ${JSON.stringify({ v2: { m: ml } })}::jsonb)
            on conflict ("userId", track) do update set state = excluded.state, "updatedAt" = now()`;
  return c.json({ ok: true });
});
// the sealed Orderflow room's lessons: sent only to a member with the separate orderflow approval
app.get("/api/vault/orderflow.js", async (c) => {
  const acc = await vaultAccess(c.get("user"));
  if (acc.level !== "open" || !acc.orderflow) return c.text("", 403);
  const gz = await readPrivate("vault-orderflow.js.gz");
  if (!gz) return c.text("", 404);
  return c.body(gz as unknown as ArrayBuffer, 200, { "Content-Type": "text/javascript; charset=utf-8", "Content-Encoding": "gzip", "Cache-Control": "no-store" });
});

// Coach / Admin
app.get("/api/coach/members", async (c) => {
  staffOnly(c);
  const q = (c.req.query("q") ?? "").slice(0, 50);
  const sortQ = c.req.query("sort");
  const sort: DirectorySort = sortQ === "recent" || sortQ === "consistency" ? sortQ : "drawdown";
  const like = `%${q}%`;
  const members = await sql`select id from "User" where "isGuildMember" and (${q} = '' or username ilike ${like} or "globalName" ilike ${like}) limit 500`;
  const rows = [];
  for (const m of members) rows.push(buildDirectoryRow(await loadDashboard(c.get("user"), m.id)));
  // where each member is on the five-course path, and when they were last in FLOWHUB
  const ids = pgArray(members.map((m: Record<string, any>) => m.id as string));
  const [sp, tp, va, us] = await Promise.all([
    sql`select "userId", state from "SchoolProgress" where "userId" = any(${ids}::text[])`,
    sql`select "userId", track, state from "TrackProgress" where "userId" = any(${ids}::text[])`,
    sql`select "userId", state from "VaultAccess" where "userId" = any(${ids}::text[])`,
    sql`select "userId", max("lastSeenAt") as seen from "UsageSession" where "userId" = any(${ids}::text[]) group by "userId"`,
  ]);
  const st = new Map<string, Record<string, unknown>>();
  const put = (uid: string, t: string, state: unknown) => st.set(uid, { ...(st.get(uid) ?? {}), [t]: state });
  for (const r of sp as Record<string, any>[]) put(r.userId, "fundamentals", r.state);
  for (const r of tp as Record<string, any>[]) put(r.userId, r.track, r.state);
  for (const r of va as Record<string, any>[]) put(r.userId, "exo", r.state);
  const seen = new Map((us as Record<string, any>[]).map((r) => [r.userId as string, r.seen ? new Date(r.seen).toISOString() : null]));
  const ok = (await sql`select "userId", ref from "SchoolAttempt" where kind = 'ex' and pass = true and "userId" = any(${ids}::text[]) group by "userId", ref`) as { userId: string; ref: string }[];
  const passBy = new Map<string, string[]>();
  for (const r of ok) if (SCHOOL_MODULE_SET.has(r.ref)) passBy.set(r.userId, [...(passBy.get(r.userId) ?? []), r.ref]);
  const COURSES: [TrackId, string][] = [["fundamentals", "Foundations"], ["orderflow", "Orderflow"], ["invertix", "INVERTIX"], ["lumen", "LUMEN"], ["exo", "ECHO x ORBIT"]];
  const lpm3 = await pathMap();
  for (const r of rows) {
    const mine = { ...(st.get(r.trader.id) ?? {}) };
    mine.fundamentals = withPasses(mine.fundamentals, passBy.get(r.trader.id));
    const chosen = lpm3.get(r.trader.id), pth = effPath(chosen, mine.orderflow);
    r.learnPath = chosen ?? null;
    r.path = COURSES.map(([id, name]) => ({ id, name, passed: passedOnPath(mine[id], id, pth), total: trackTotalFor(id, pth), next: nextOnPath(id, mine[id], pth).title }));
    r.lastActive = seen.get(r.trader.id) ?? null;
  }
  return c.json(sortDirectory(rows, sort));
});
app.get("/api/coach/members/:id", async (c) => {
  staffOnly(c);
  const d = await loadDashboard(c.get("user"), c.req.param("id"));
  await audit(c.get("user").id, "VIEW_MEMBER", c.req.param("id"));
  return c.json(d);
});
app.post("/api/coach/members/:id/unlock", async (c) => {
  staffOnly(c);
  const b = (await c.req.json()) as { level?: string; on?: boolean };
  if (!b.level || !SCHOOL_MODULE_SET.has(b.level) || typeof b.on !== "boolean") throw new HttpError(400, "Bad module");
  const id = c.req.param("id");
  if (!(await sql`select 1 from "User" where id = ${id}`).length) throw new HttpError(404, "Not found");
  if (b.on)
    await sql`insert into "SchoolProgress" ("userId", unlocks) values (${id}, ${pgArray([b.level])}::text[])
              on conflict ("userId") do update set unlocks = array(select distinct unnest("SchoolProgress".unlocks || ${pgArray([b.level])}::text[])), "updatedAt" = now()`;
  else await sql`update "SchoolProgress" set unlocks = array_remove(unlocks, ${b.level}), "updatedAt" = now() where "userId" = ${id}`;
  await audit(c.get("user").id, b.on ? "SCHOOL_UNLOCK" : "SCHOOL_RELOCK", id, { level: b.level });
  return c.json({ ok: true });
});
// Vault access, from the coach portal
app.get("/api/coach/vault", async (c) => {
  staffOnly(c);
  const rows = await sql`select u.id, coalesce(u."globalName", u.username) as name, u.role, u."guildRoleIds", v."codeHint", v."issuedAt", v."redeemedAt", v."revokedAt", v."mentorshipOverride", v.orderflow, v.state
    from "User" u left join "VaultAccess" v on v."userId" = u.id
    where u."isGuildMember" or v."userId" is not null order by (v."userId" is null), v."issuedAt" desc nulls last, u.username limit 500`;
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return c.json(rows.map((r: Record<string, unknown>) => ({
    id: r.id, name: r.name, role: r.role, mentorship: hasMentorRole(r as { guildRoleIds?: unknown }), override: !!r.mentorshipOverride,
    code: r.issuedAt ? (r.revokedAt ? "revoked" : r.redeemedAt ? "opened" : "issued") : "none", hint: r.codeHint ?? null, issuedAt: iso(r.issuedAt), redeemedAt: iso(r.redeemedAt),
    orderflow: !!r.orderflow, passed: vaultPassed(r.state ? unwrapState(r.state) : null),
  })));
});
app.post("/api/coach/vault/:id/code", async (c) => {
  staffOnly(c);
  const id = c.req.param("id"), b = (await c.req.json().catch(() => ({}))) as { mentorship?: boolean };
  const [t] = await sql`select id, "guildRoleIds" from "User" where id = ${id}`;
  if (!t) throw new HttpError(404, "Not found");
  const role = hasMentorRole(t as { guildRoleIds?: unknown }), override = !role && b.mentorship === true;
  if (!role && !override) throw new HttpError(400, "This member does not have the mentorship role. Tick \"Mark as mentorship\" to confirm they are in mentorship.");
  const code = makeCode(randomBytes(10));
  await sql`insert into "VaultAccess" ("userId", "codeHash", "codeHint", "issuedBy", "mentorshipOverride")
            values (${id}, ${hashCode(code, CFG.sessionSecret)}, ${code.slice(-3)}, ${c.get("user").id}, ${override})
            on conflict ("userId") do update set "codeHash" = excluded."codeHash", "codeHint" = excluded."codeHint", "issuedBy" = excluded."issuedBy", "issuedAt" = now(),
              "redeemedAt" = null, "revokedAt" = null, "mentorshipOverride" = "VaultAccess"."mentorshipOverride" or excluded."mentorshipOverride", "updatedAt" = now()`;
  await audit(c.get("user").id, "VAULT_CODE", id);
  return c.json({ code }); // shown once: only the hash is kept
});
app.post("/api/coach/vault/:id/revoke", async (c) => {
  staffOnly(c);
  const r = await sql`update "VaultAccess" set "revokedAt" = now(), "updatedAt" = now() where "userId" = ${c.req.param("id")} returning "userId"`;
  if (!r.length) throw new HttpError(404, "Not found");
  await audit(c.get("user").id, "VAULT_REVOKE", c.req.param("id"));
  return c.json({ ok: true });
});
app.post("/api/coach/vault/:id/orderflow", async (c) => {
  staffOnly(c);
  if (c.get("user").role !== "ADMIN") throw new HttpError(403, "Only an admin can open the Orderflow room");
  const b = (await c.req.json().catch(() => ({}))) as { on?: boolean };
  if (typeof b.on !== "boolean") throw new HttpError(400, "Bad request");
  const r = await sql`update "VaultAccess" set orderflow = ${b.on}, "updatedAt" = now() where "userId" = ${c.req.param("id")} returning "userId"`;
  if (!r.length) throw new HttpError(404, "Issue a vault code first");
  await audit(c.get("user").id, b.on ? "ORDERFLOW_OPEN" : "ORDERFLOW_CLOSE", c.req.param("id"));
  return c.json({ ok: true });
});
app.post("/api/coach/feedback", async (c) => {
  staffOnly(c);
  const d = feedbackInput.parse(await c.req.json());
  if (d.journalEntryId && !(await sql`select 1 from "JournalEntry" where id = ${d.journalEntryId} and "userId" = ${d.traderId}`).length)
    throw new HttpError(400, "Trade doesn't belong to this trader");
  if (d.memberAccountId && !(await sql`select 1 from "MemberAccount" where id = ${d.memberAccountId} and "userId" = ${d.traderId}`).length)
    throw new HttpError(400, "Account doesn't belong to this trader");
  const id = randomUUID();
  await sql`insert into "CoachFeedback" (id, "coachId", "traderId", "journalEntryId", "memberAccountId", kind, body)
            values (${id}, ${c.get("user").id}, ${d.traderId}, ${d.journalEntryId ?? null}, ${d.memberAccountId ?? null}, ${d.kind}::"FeedbackKind", ${d.body})`;
  await audit(c.get("user").id, "FEEDBACK_CREATE", d.traderId, { feedbackId: id });
  return c.json({ id });
});
app.patch("/api/admin/catalog/:id", async (c) => {
  staffOnly(c);
  const d = templatePatch.parse(await c.req.json());
  const [before] = await sql`select * from "AccountTemplate" where id = ${c.req.param("id")}`;
  if (!before) throw new HttpError(404, "Not found");
  await patchRow("AccountTemplate", before.id, { ...d, updatedById: c.get("user").id });
  await sql`update "AccountTemplate" set "lastVerifiedAt" = now() where id = ${before.id}`;
  await audit(c.get("user").id, "CATALOG_UPDATE", before.id, { changes: d });
  return c.json({ ok: true });
});
// Local accounts (coach portal)
const expiryFrom = (days: unknown): Date | null => { if (days === null || days === undefined || days === "") return null; const n = Math.round(Number(days)); if (!(n >= 1 && n <= 3650)) throw new HttpError(400, "Days must be 1–3650, or blank for no limit"); return new Date(Date.now() + n * 86400_000); };
app.get("/api/local-accounts", async (c) => {
  staffOnly(c);
  const rows = await sql`select u.id, a.username, a.email, u."globalName" as name, a.disabled, a."expiresAt", a.days, (a."passwordHash" is not null) as active, u."lastLoginAt", a."createdAt" from "LocalAccount" a join "User" u on u.id = a."userId" order by a."createdAt" desc`;
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return c.json(rows.map((r: Record<string, unknown>) => ({ ...r, expiresAt: iso(r.expiresAt), lastLoginAt: r.active ? iso(r.lastLoginAt) : null, createdAt: iso(r.createdAt) })));
});
app.post("/api/local-accounts", async (c) => {
  staffOnly(c);
  const b = (await c.req.json()) as { email?: string; name?: string; days?: unknown };
  const email = String(b.email ?? "").trim().toLowerCase(), name = String(b.name ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) throw new HttpError(400, "Enter a valid email address");
  if (name.length < 1 || name.length > 60) throw new HttpError(400, "Enter a name");
  const days = b.days === null || b.days === undefined || b.days === "" ? null : Math.round(Number(b.days));
  if (days !== null && !(days >= 1 && days <= 3650)) throw new HttpError(400, "Days must be 1–3650, or blank for no limit");
  const [dupe] = await sql`select 1 as x from "LocalAccount" where username = ${email} or lower(email) = ${email}`;
  if (dupe) throw new HttpError(409, "That email already has an account");
  const id = randomUUID();
  await sql`insert into "User" (id, "discordId", username, "globalName", role, "guildRoleIds", "isGuildMember", "rolesSyncedAt", "lastLoginAt")
            values (${id}, ${"local:" + email}, ${email}, ${name}, 'MEMBER'::"Role", ${pgArray([])}::text[], true, now(), now())`;
  await sql`insert into "LocalAccount" ("userId", username, email, days, "createdById") values (${id}, ${email}, ${email}, ${days}, ${c.get("user").id})`;
  const m = await inviteMail(id, name, email, "invite");
  return c.json({ id, emailed: m.sent, link: m.sent ? undefined : m.link });
});
app.patch("/api/local-accounts/:id", async (c) => {
  staffOnly(c);
  const id = c.req.param("id"), b = (await c.req.json()) as { disabled?: boolean; days?: unknown; resend?: boolean; name?: string };
  const [a] = await sql`select "userId", email, "passwordHash" from "LocalAccount" where "userId" = ${id}`;
  if (!a) throw new HttpError(404, "Not found");
  if (typeof b.disabled === "boolean") await sql`update "LocalAccount" set disabled = ${b.disabled} where "userId" = ${id}`;
  if ("days" in b) { const d = b.days === null || b.days === "" ? null : Math.round(Number(b.days)); if (d !== null && !(d >= 1 && d <= 3650)) throw new HttpError(400, "Days must be 1–3650, or blank for no limit");
    await sql`update "LocalAccount" set days = ${d}, "expiresAt" = ${a.passwordHash && d ? new Date(Date.now() + d * 86400_000) : null} where "userId" = ${id}`; }
  if (b.name !== undefined && b.name.trim()) await sql`update "User" set "globalName" = ${b.name.trim().slice(0, 60)} where id = ${id}`;
  if (b.resend) {
    if (!a.email) throw new HttpError(400, "This account has no email address");
    const [u] = await sql`select "globalName" as name from "User" where id = ${id}`;
    const m = await inviteMail(id, u.name ?? "", a.email, a.passwordHash ? "reset" : "invite");
    return c.json({ ok: true, emailed: m.sent, link: m.sent ? undefined : m.link });
  }
  return c.json({ ok: true });
});
app.all("/api/*", () => { throw new HttpError(404, "Not found"); });

// ── Static app: gzipped files shipped next to server.js (repo deploys), else the "AppAsset" table ─
const ASSET_TYPES: Record<string, string> = { "app.js": "text/javascript; charset=utf-8", "app.css": "text/css; charset=utf-8", "school.html": "text/html; charset=utf-8", "practice.html": "text/html; charset=utf-8" };
const assetCache = new Map<string, { type: string; body: Uint8Array; etag: string }>();
async function asset(path: string) {
  const hit = assetCache.get(path);
  if (hit) return hit;
  if (ASSET_TYPES[path]) {
    const f = Bun.file(`${import.meta.dir}/assets/${path}.gz`);
    if (await f.exists()) {
      const body = new Uint8Array(await f.arrayBuffer());
      const a = { type: ASSET_TYPES[path], body, etag: `"${Bun.hash(body).toString(36)}"` };
      assetCache.set(path, a);
      return a;
    }
  }
  const [row] = await sql`select "contentType", body, extract(epoch from "updatedAt")::bigint as v from "AppAsset" where path = ${path}`;
  if (!row) return null;
  const a = { type: row.contentType as string, body: Buffer.from(row.body as string, "base64"), etag: `"${row.v}"` };
  assetCache.set(path, a);
  return a;
}
app.get("/assets/:name", async (c) => {
  const name = c.req.param("name");
  // the Trading School and Practice pages are for signed-in members only, so their raw files need a session too
  if ((name === "school.html" || name === "practice.html") && !(await currentUser(c))) return c.text("Not found", 404);
  const a = await asset(name);
  if (!a) return c.text("Not found", 404);
  if (c.req.header("if-none-match") === a.etag) return c.body(null, 304);
  return c.body(a.body as unknown as ArrayBuffer, 200, {
    "Content-Type": a.type, "Content-Encoding": "gzip", ETag: a.etag, "Cache-Control": "public, max-age=300", Vary: "Accept-Encoding",
  });
});

const SHELL = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>FLOWHUB · FLOWMTD Trading</title>
<meta name="robots" content="noindex">
<meta name="theme-color" content="#0b0d10">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' fill='%23030405'/%3E%3Ctext x='16' y='25' font-family='Arial Black,Arial' font-weight='900' font-size='24' text-anchor='middle' fill='%23ff6a00'%3EF%3C/text%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:ital,wdth,wght@0,100..125,700..900;1,100..125,700..900&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&family=Orbitron:wght@500;700&family=Rajdhani:wght@500;600;700&display=swap">
<script>try{document.documentElement.dataset.theme=localStorage.getItem("fh-theme")||"light"}catch(e){document.documentElement.dataset.theme="light"}</script>
<style>:root{color-scheme:light;--font-archivo:"Archivo";--font-orbitron:"Orbitron";--font-rajdhani:"Rajdhani";--font-inter:"Inter";--font-jetbrains:"JetBrains Mono"}html,body{margin:0;background:#f4f6f9;color:#0e1319}html[data-theme=dark],html[data-theme=dark] body{background:#07090c;color:#eaeef3}#boot{font:14px/1.4 Inter,system-ui,sans-serif;color:#7b8696;padding:40px 16px;text-align:center}</style>
<link rel="stylesheet" href="/assets/app.css?v=__V__">
</head><body><div id="root"><div id="boot">Loading…</div></div>
<script type="importmap">{"imports":{
  "react":"https://esm.sh/react@19.1.1",
  "react/jsx-runtime":"https://esm.sh/react@19.1.1/jsx-runtime",
  "react-dom":"https://esm.sh/react-dom@19.1.1?deps=react@19.1.1",
  "react-dom/client":"https://esm.sh/react-dom@19.1.1/client?deps=react@19.1.1"
}}</script>
<script type="module" src="/assets/app.js?v=__V__"></script>
</body></html>`;
// Trading School + Practice: their own pages, members only, with the FLOWHUB tabs filled in.
const pageHtml = new Map<string, string>();
const fhNav = (user: UserRow, current: "school" | "practice") =>
  `<nav class="fh-nav" aria-label="FLOWHUB"><a href="/school"${current === "school" ? ' aria-current="page"' : ""}>Trading School</a><a href="/practice"${current === "practice" ? ' aria-current="page"' : ""}>Practice</a><a href="/#plan">Trading Plan</a><a href="/#stats">Stats</a>` +
  `${isStaff(user) ? '<a href="/#coach">Coach Portal</a>' : ""}</nav>`;
const PAGES: [asset: string, route: string, current: "school" | "practice"][] = [["school", "/school", "school"], ["practice", "/practice", "practice"]];
for (const [name, route, current] of PAGES) {
  app.get(route, async (c) => {
    const user = await currentUser(c);
    if (!user) return c.redirect("/");
    const a = await asset(`${name}.html`);
    if (!a) return c.text("This page isn't installed yet.", 404);
    const key = `${name}:${a.etag}`;
    if (!pageHtml.has(key)) pageHtml.set(key, gunzipSync(a.body).toString("utf8"));
    return c.html(pageHtml.get(key)!.replace("<!--FH_NAV-->", fhNav(user, current)), 200, { "Cache-Control": "no-cache" });
  });
}

app.get("*", async (c) => {
  const js = await asset("app.js");
  return c.html(SHELL.replaceAll("__V__", js?.etag.replaceAll('"', "") ?? "0"), 200, { "Cache-Control": "no-cache" });
});

export default { port: Number(env.PORT ?? 3000), fetch: app.fetch };
console.log("FLOWHUB up · discord", discordReady() ? "configured" : "NOT configured");
