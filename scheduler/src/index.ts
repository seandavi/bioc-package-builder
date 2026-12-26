// The Worker: routes, and the Durable Object that hosts the scheduler (src/core.ts).
import { DurableObject } from "cloudflare:workers";
import { Hono, type Context } from "hono";
import skipList from "../skip-list.json";
import { Refused, SchedulerCore } from "./core.ts";
import { isPackageName } from "./sources.ts";
import { clientKey, readLimited, validBearer, validSignature } from "./webhook.ts";

interface Env {
  SCHEDULER: DurableObjectNamespace<Scheduler>;
  /** Requests per viewer and route that may go past the cache; the numbers are in wrangler.jsonc. */
  PUBLIC_LIMIT: RateLimit;
  /** The same for all viewers together. */
  TOTAL_LIMIT: RateLimit;
  /** The builder's repository, owner/name; in wrangler.jsonc. */
  GITHUB_REPO: string;
  GITHUB_DISPATCH_TOKEN?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  ADMIN_KEY?: string;
}

type Reply = { status: 200 | 400 | 403 | 404 | 409 | 502; body: unknown };

const MINUTE = 60_000;
const MAX_SOCKETS = 200;
/** Per viewer (see clientKey). A few, because colleagues can share an address. */
const MAX_SOCKETS_EACH = 8;
/** The page pings every 20 seconds; browsers slow that to once a minute in a background tab. */
const IDLE_AFTER = 3 * MINUTE;
/** GitHub's run and job events are well under 100 KB. */
const MAX_WEBHOOK_BYTES = 1_000_000;

/** Close code that tells the page to poll /api/state: a browser cannot read why an upgrade was refused. */
const TRY_POLLING = 4429;
function refuseSocket(reason: string): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(TRY_POLLING, reason);
  return new Response(null, { status: 101, webSocket: client });
}

/** The inside of a JSON object whose values are JSON text already. */
const members = (texts: Record<string, string>) => Object.entries(texts).map(([name, text]) => `${JSON.stringify(name)}:${text}`).join();

export class Scheduler extends DurableObject<Env> {
  protected core: SchedulerCore;
  /** The snapshot's sections as JSON text: drawn once per change, however many ask. Null: out of date. */
  private drawn: Record<string, string> | null = null;
  /** The sections last sent, to send only what changed. Lost on hibernation: then all are sent. */
  private sent: Record<string, string> = {};
  /** The feed report, kept for a minute. */
  private lastReport = { until: 0, text: "" };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new SchedulerCore({
      sql: (query, ...args) => ctx.storage.sql.exec(query, ...args).toArray(),
      fetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      skipList,
      repo: env.GITHUB_REPO,
      githubToken: env.GITHUB_DISPATCH_TOKEN,
      changed: () => this.broadcast(),
    });
    // Answered without waking the object; the dashboard uses it to notice a dead connection.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await this.schedule();
    });
  }

  private schedule() {
    let due: number;
    try {
      due = this.core.nextDue();
    } catch (e) {
      console.error("could not work out when to wake:", e);
      due = Date.now() + 5 * MINUTE;
    }
    // At least a second apart, so that no mistake can turn the alarm into a busy loop.
    return this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, due));
  }

  override async alarm() {
    try {
      this.dropIdle();
      await this.core.tick();
    } catch (e) {
      console.error("tick failed:", e);
    } finally {
      await this.schedule();
    }
  }

  /** For the cron: set the alarm again, whether it is missing, overdue or fine. */
  async wake() {
    await this.schedule();
  }

  private sections() {
    return (this.drawn ??= Object.fromEntries(Object.entries(this.core.snapshot()).map(([name, value]) => [name, JSON.stringify(value)])));
  }
  // These answer with JSON text rather than objects: every caller serializes it anyway.
  state() {
    return `{"now":${Date.now()},${members(this.sections())}}`;
  }
  report() {
    if (this.lastReport.until <= Date.now()) this.lastReport = { until: Date.now() + MINUTE, text: JSON.stringify(this.core.dryRunReport()) };
    return this.lastReport.text;
  }
  decisions(before: number | null, limit: number, pkg: string | null) {
    return JSON.stringify(this.core.decisions(before, limit, pkg));
  }

  async github(event: "workflow_run" | "workflow_job", payload: any) {
    if (event === "workflow_run") this.core.onRun(payload);
    else this.core.onJob(payload);
    await this.schedule();
  }

  async admin(action: string, body: any): Promise<Reply> {
    try {
      const result =
        action === "settings" ? this.core.setSettings(body)
        : action === "versions" ? await this.core.setVersions(body)
        : action === "epoch" ? await this.core.bumpEpoch(body.stream, body.confirm)
        : action === "resolve" ? await this.core.resolveReview(body.id, body.action, body.run_id)
        : action === "build" ? await this.core.buildNow(body.package, body.stream)
        : null;
      await this.schedule();
      return result ? { status: 200, body: result } : { status: 404, body: { error: "no such action" } };
    } catch (e) {
      if (e instanceof Refused) return { status: e.status, body: { error: e.message } };
      throw e;
    }
  }

  // ---- Live updates ----

  private viewers(client?: string) {
    return this.ctx.getWebSockets(client).filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  override async fetch(request: Request): Promise<Response> {
    const client = clientKey(request.headers.get("cf-connecting-ip"));
    this.dropIdle();
    if (this.viewers().length >= MAX_SOCKETS || this.viewers(client).length >= MAX_SOCKETS_EACH) return refuseSocket("too many viewers");
    const { 0: socket, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [client]);
    server.serializeAttachment(Date.now());
    server.send(`{"type":"snapshot","now":${Date.now()},"sections":{${members(this.sections())}}}`);
    return new Response(null, { status: 101, webSocket: socket });
  }

  /** Close connections whose page no longer pings. The runtime answers and dates the pings by itself. */
  protected dropIdle(now = Date.now()) {
    for (const socket of this.viewers()) {
      const heard = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? (socket.deserializeAttachment() as number);
      if (now - heard > IDLE_AFTER) socket.close(1001, "idle");
    }
  }

  private broadcast() {
    this.drawn = null;
    const sockets = this.viewers();
    if (!sockets.length) {
      this.sent = {}; // the next viewer starts from a snapshot, which `sent` would not describe
      return;
    }
    const sections = this.sections();
    const changed = Object.fromEntries(Object.entries(sections).filter(([name, text]) => this.sent[name] !== text));
    this.sent = sections;
    if (!Object.keys(changed).length) return;
    const message = `{"type":"delta","now":${Date.now()},"sections":{${members(changed)}}}`;
    for (const socket of sockets) {
      try {
        socket.send(message);
      } catch {
        // Already closing.
      }
    }
  }

  /** Viewers have nothing to say: "ping" is answered without coming here, and anything else ends it. */
  override webSocketMessage(socket: WebSocket) {
    socket.close(1008, "this connection only sends");
  }
  override webSocketClose(socket: WebSocket, code: number) {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // Already closed.
    }
  }
}

// Near git.bioconductor.org, which nearly all of its requests go to.
const scheduler = (env: Env) => env.SCHEDULER.get(env.SCHEDULER.idFromName("main"), { locationHint: "enam" });
const viewer = (c: Context) => clientKey(c.req.header("cf-connecting-ip"));
const allowed = async (c: Context<{ Bindings: Env }>, route: string) => (await c.env.PUBLIC_LIMIT.limit({ key: `${route} ${viewer(c)}` })).success;
/** Whether a public request may go on to the object: limited per viewer first, so that one alone cannot use up what all share. */
const admitted = async (c: Context<{ Bindings: Env }>, route: string) => (await allowed(c, route)) && (await c.env.TOTAL_LIMIT.limit({ key: "public" })).success;

/** Answers held by this instance of the Worker, because Cloudflare's cache does nothing on workers.dev. */
const held = new Map<string, { until: number; text: string }>();

/**
 * A public answer, from memory or this data center's cache if possible. `path` names the answer, not
 * the request, so that extra or reordered query parameters cannot get past them. What does get past
 * is limited before it reaches the object.
 */
async function cached(c: Context<{ Bindings: Env }>, path: string, seconds: number, make: () => Promise<string>): Promise<Response> {
  const answer = (text: string) => new Response(text, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${seconds}`, "access-control-allow-origin": "*" },
  });
  const known = held.get(path);
  if (known && known.until > Date.now()) return answer(known.text);
  const key = new URL(path, c.req.url).href;
  const hit = await caches.default.match(key);
  if (hit) return hit;
  if (!(await admitted(c, path.split("?")[0]!))) return c.json({ error: "too many requests; try again in a minute" }, 429, { "retry-after": "60" });
  const text = await make();
  if (!path.includes("?")) held.set(path, { until: Date.now() + seconds * 1000, text }); // only the few fixed ones
  const response = answer(text);
  c.executionCtx.waitUntil(caches.default.put(key, response.clone()));
  return response;
}

const app = new Hono<{ Bindings: Env }>();

app.get("/api/state", (c) => cached(c, "/api/state", 5, () => scheduler(c.env).state()));
app.get("/api/dry-run-report", (c) => cached(c, "/api/dry-run-report", 60, () => scheduler(c.env).report()));
app.get("/api/decisions", (c) => {
  const number = (name: string) => (/^\d{1,15}$/.test(c.req.query(name) ?? "") ? Number(c.req.query(name)) : null);
  const before = number("before");
  const limit = Math.min(Math.max(number("limit") ?? 50, 1), 200);
  const pkg = c.req.query("package") ?? null;
  if (pkg !== null && !isPackageName(pkg)) return c.json({ error: "not a package name" }, 400);
  return cached(c, `/api/decisions?before=${before ?? ""}&limit=${limit}&package=${pkg ?? ""}`, 5, () => scheduler(c.env).decisions(before, limit, pkg));
});
app.get("/live", async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "this is a WebSocket; see /api/state" }, 426);
  if (!(await admitted(c, "/live"))) return refuseSocket("too many connections");
  return scheduler(c.env).fetch(c.req.raw);
});

app.post("/github/webhook", async (c) => {
  if (!c.env.GITHUB_WEBHOOK_SECRET) return c.json({ error: "no webhook secret is configured" }, 503);
  const signature = c.req.header("x-hub-signature-256");
  if (!signature) return c.json({ error: "not signed" }, 401); // before reading anything
  const body = await readLimited(c.req.raw.body, MAX_WEBHOOK_BYTES);
  if (!body) return c.json({ error: "too large" }, 413);
  if (!(await validSignature(c.env.GITHUB_WEBHOOK_SECRET, body, signature))) return c.json({ error: "bad signature" }, 401);
  const event = c.req.header("x-github-event");
  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return c.json({ error: "not JSON; set the webhook's content type to application/json" }, 400);
  }
  if (payload.repository?.full_name !== c.env.GITHUB_REPO) return c.json({ ignored: "another repository" });
  if (event === "workflow_run" && payload.workflow_run) {
    // The core decides whether the run is one of ours.
    const { id, path, event: trigger, head_branch, run_attempt, display_title, status, conclusion, created_at, run_started_at, updated_at } = payload.workflow_run;
    await scheduler(c.env).github("workflow_run", { id, path, event: trigger, head_branch, run_attempt, display_title, status, conclusion, created_at, run_started_at, updated_at });
  } else if (event === "workflow_job" && payload.workflow_job) {
    const { id, run_id, run_attempt, name, status, conclusion, created_at, started_at, completed_at, steps } = payload.workflow_job;
    await scheduler(c.env).github("workflow_job", {
      id, run_id, run_attempt, name, status, conclusion, created_at, started_at, completed_at,
      steps: (steps ?? []).map((s: any) => ({ name: s.name, conclusion: s.conclusion })),
    });
  } else return c.json({ ignored: event ?? "no event" });
  return c.json({ ok: true });
});

app.post("/admin/:action", async (c) => {
  if (!c.env.ADMIN_KEY) return c.json({ error: "no admin key is configured" }, 503);
  if (!(await allowed(c, "/admin"))) return c.json({ error: "too many requests" }, 429);
  if (!(await validBearer(c.env.ADMIN_KEY, c.req.header("authorization")))) return c.json({ error: "bad admin key" }, 401);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "send a JSON object" }, 400);
  const reply = (await scheduler(c.env).admin(c.req.param("action"), body)) as Reply;
  return c.json(reply.body as object, reply.status);
});

app.notFound((c) => c.json({ error: "not found" }, 404));

export default {
  fetch: app.fetch,
  scheduled: (_event, env) => scheduler(env).wake() as Promise<void>,
} satisfies ExportedHandler<Env>;
