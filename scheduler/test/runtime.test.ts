// The Worker in the real runtime (workerd), with its real configuration: routes, cache, limits,
// sockets, alarm and storage. What it asks for goes nowhere, or to `outside` below (see runtime-worker.ts).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { createTestHarness, experimental_readRawConfig } from "wrangler";

const root = fileURLToPath(new URL("..", import.meta.url));
const { rawConfig } = experimental_readRawConfig({ config: `${root}wrangler.jsonc` });

/** git.bioconductor.org with limma at one commit, and GitHub, which starts a run for every dispatch it gets. */
const HEAD = "d".repeat(40);
const github = { runs: [] as any[], onDispatch: (run: any, res: ServerResponse) => void res.end(JSON.stringify({ workflow_run_id: run.id })) };
const outside = createServer((req, res) => {
  let body = "";
  req.on("data", (part) => (body += part)).on("end", () => {
    const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line;
    if (req.url!.includes("/info/refs")) {
      res.setHeader("content-type", "application/x-git-upload-pack-advertisement");
      res.end(`${pkt("# service=git-upload-pack\n")}0000${pkt(`${HEAD} refs/heads/devel\0agent=git\n`)}0000`);
    } else if (req.url!.endsWith("/api-impact-log.yml/dispatches")) {
      res.end("{}"); // the hourly log, not a build
    } else if (req.url!.endsWith("/dispatches")) {
      const now = new Date().toISOString();
      const run = { id: 900 + github.runs.length, path: ".github/workflows/build-package.yml", event: "workflow_dispatch", head_branch: "main", run_attempt: 1, display_title: `x@y [${JSON.parse(body).inputs.run_id}]`, status: "queued", conclusion: null, created_at: now, updated_at: now };
      github.runs.push(run);
      github.onDispatch(run, res);
    } else if (req.url!.includes("/runs?")) res.end(JSON.stringify({ workflow_runs: github.runs }));
    else if (req.url!.includes("/jobs")) res.end(JSON.stringify({ total_count: 0, jobs: [] }));
    else {
      const run = github.runs.find((r) => req.url!.endsWith(`/runs/${r.id}`));
      res.statusCode = run ? 200 : 503;
      res.end(JSON.stringify(run ?? {}));
    }
  });
});
await new Promise<void>((done) => outside.listen(0, "127.0.0.1", done));
const OUTSIDE = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;

const server = createTestHarness({
  root,
  workers: [{ config: { ...rawConfig, main: "test/runtime-worker.ts", vars: { GITHUB_REPO: "o/builder", GITHUB_WEBHOOK_SECRET: "s", ADMIN_KEY: "k", GITHUB_DISPATCH_TOKEN: "t", OUTSIDE } } }],
});
let object: any;
/** Another object. Asked for again after a crash, because a stub does not outlive one. */
let other: (name: string) => any;
before(async () => {
  await server.listen();
  const { SCHEDULER } = await server.getWorker().getEnv();
  other = (name) => SCHEDULER.get(SCHEDULER.idFromName(name));
  object = other("main");
});
after(async () => {
  await server.close();
  outside.closeAllConnections();
  outside.close();
});

const cron = () => server.getWorker().scheduled({ cron: "*/15 * * * *" });
const get = (path: string, ip = "192.0.2.1", init: any = {}) => server.fetch(path, { ...init, headers: { "cf-connecting-ip": ip, ...init.headers } });
/** Open /live; resolves to the socket, its messages so far, and how it was closed. */
async function live(ip: string) {
  const { webSocket } = (await get("/live", ip, { headers: { upgrade: "websocket" } })) as any;
  const viewer = { socket: webSocket, messages: [] as string[], closed: null as null | { code: number; reason: string } };
  webSocket.addEventListener("message", ({ data }: any) => viewer.messages.push(data));
  webSocket.addEventListener("close", ({ code, reason }: any) => (viewer.closed = { code, reason }));
  webSocket.accept();
  await until(() => viewer.closed || viewer.messages.length);
  return viewer;
}
async function until(what: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (await what()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail(`waited for ${what}`);
}

test("the cron restores a lost alarm on an object that is still in memory", async () => {
  await object.loseAlarm();
  assert.equal(await object.alarmAt(), null);
  await cron();
  assert.ok((await object.alarmAt()) > Date.now() - 1000);
});

test("without a cache: odd query strings get the answer this instance holds", async () => {
  const first = await (await get("/api/state?a=1")).text();
  assert.equal(JSON.parse(first).status.mode, "dry-run");
  for (let i = 0; i < 100; i++) assert.equal(await (await get(`/api/state?x=${i}&x=${i}`)).text(), first); // more than the limit lets through
  const report = await get("/api/dry-run-report?y");
  assert.equal(report.headers.get("cache-control"), "public, max-age=60");
  assert.equal(await (await get("/api/dry-run-report?z")).text(), await report.text());
});

test("one snapshot serves the state and every new viewer until something changes", async () => {
  const admin = (body: object) => get("/admin/settings", "192.0.2.2", { method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer k" } });
  await object.loseAlarm(); // no tick meanwhile
  await object.countSnapshots();
  const viewers = [await live("192.0.2.3"), await live("192.0.2.4")];
  const drawn = await object.snapshotCount();
  assert.ok(drawn <= 1, `${drawn} drawn`);
  for (let i = 0; i < 10; i++) viewers.push(await live(`192.0.2.${10 + i}`));
  const state = JSON.parse(await object.state());
  const { now, ...sections } = state;
  assert.deepEqual(JSON.parse(viewers.at(-1)!.messages[0]!).sections, sections);
  assert.equal(await object.snapshotCount(), drawn);

  assert.equal((await admin({ max_active: 2 })).status, 200);
  await until(() => viewers.every((v) => v.messages.length === 2));
  assert.equal(JSON.parse(viewers[0]!.messages[1]!).sections.status.max_active, 2);
  assert.equal(JSON.parse(await object.state()).status.max_active, 2);
  assert.equal(await object.snapshotCount(), drawn + 1);
  for (const v of viewers) v.socket.close();
});

test("what the cache cannot hold is limited per viewer", async () => {
  let taken = 0;
  while (taken < 200 && (await get(`/api/decisions?before=${taken}`, "192.0.2.50")).status === 200) taken++;
  assert.ok(taken >= 60 && taken <= 120, `${taken} requests`); // 60 a minute, and a minute may end meanwhile
  assert.equal((await get("/api/decisions?before=1000", "192.0.2.51")).status, 200);
});

test("/live: a ping is answered, anything else ends the connection", async () => {
  const viewer = await live("192.0.2.60");
  assert.equal(JSON.parse(viewer.messages[0]!).type, "snapshot");
  viewer.socket.send("ping");
  await until(() => viewer.messages.includes("pong"));
  assert.equal(viewer.closed, null);
  viewer.socket.send("hello");
  await until(() => viewer.closed);
  assert.equal(viewer.closed!.code, 1008);
});

test("/live: capped per viewer and in total, and silent pages are dropped", async () => {
  const mine: Awaited<ReturnType<typeof live>>[] = [];
  for (let i = 0; i < 9; i++) mine.push(await live("192.0.2.70"));
  assert.deepEqual(mine.map((v) => v.closed?.code ?? "open"), [...Array(8).fill("open"), 4429]);
  const others = await Promise.all(Array.from({ length: 200 }, (_, i) => live(`203.0.113.${i}`)));
  assert.equal(others.filter((v) => !v.closed).length, 192);
  assert.equal(others.find((v) => v.closed)!.closed!.code, 4429);
  await object.silence(2 * 60_000);
  assert.equal(await object.openSockets(), 200);
  await object.silence(4 * 60_000);
  assert.equal(await object.openSockets(), 0);
  assert.equal((await live("192.0.2.70")).closed, null, "there is room again");
});

test("/live: connecting over and over is refused before it reaches the object", async () => {
  let taken = 0;
  for (; taken < 200; taken++) {
    const viewer = await live("192.0.2.80");
    if (viewer.closed) break;
    viewer.socket.close();
    await until(() => viewer.closed); // so that the cap on open connections is not what refuses
  }
  assert.ok(taken >= 60 && taken <= 120, `${taken} connections`);
});

test("webhook: unsigned and oversized bodies are refused, a signed one is taken", async () => {
  const send = (body: any, headers = {}) => get("/github/webhook", "192.0.2.90", { method: "POST", body, headers, duplex: "half" });
  const signed = (body: string) => ({ "x-hub-signature-256": `sha256=${createHmac("sha256", "s").update(body).digest("hex")}`, "x-github-event": "workflow_job" });
  assert.equal((await send("{}")).status, 401);
  assert.equal((await send("{}", signed("{ }"))).status, 401);
  const large = () => new ReadableStream({ start(c) { for (let i = 0; i < 30; i++) c.enqueue(new Uint8Array(50_000)); c.close(); } }); // no Content-Length
  assert.equal((await send(large(), signed(""))).status, 413);
  assert.equal((await send(large())).status, 401, "not read at all");
  const body = JSON.stringify({ repository: { full_name: "o/builder" }, workflow_job: { id: 1, run_id: 2, run_attempt: 1, name: "build / source", status: "queued", conclusion: null, created_at: "2026-12-21T10:00:00Z" } });
  const other = body.replace("o/builder", "seandavi/bioc-package-builder");
  assert.deepEqual(await (await send(other, signed(other))).json(), { ignored: "another repository" });
  assert.deepEqual(await (await send(body, signed(body))).json(), { ok: true });
  assert.deepEqual(await object.rows("SELECT queued_at FROM jobs WHERE job_id = 1"), [{ queued_at: Date.UTC(2026, 11, 21, 10) }]);
});

test("a tick that fails still sets the next alarm", async () => {
  await object.failTick();
  assert.ok((await object.alarmAt()) !== null);
});

test("all viewers together are limited too, and that does not shut out the admin", async () => {
  let taken = 0;
  while (taken < 1300 && (await get(`/api/decisions?before=${taken}`, `198.51.100.${taken % 250}`)).status === 200) taken++;
  assert.ok(taken < 1200, `${taken} requests`); // 600 a minute, and a minute may end meanwhile
  assert.equal((await get("/api/decisions?before=5000", "203.0.113.250")).status, 429, "someone new");
  assert.equal((await live("203.0.113.251")).closed!.code, 4429);
  assert.equal((await get("/admin/settings", "203.0.113.252", { method: "POST", body: "{}" })).status, 401);
});

// ---- Crashes around the request that starts a run ----

const HOUR = 3600_000;
const MINUTE = 60_000;
/** An object in live mode that has nothing to do but build limma, and is doing it. */
async function buildLimma(name: string) {
  const it = other(name);
  await it.rows(`INSERT OR REPLACE INTO kv VALUES ('next_config', '4e12'), ('next_feed', '4e12'), ('next_sweep', '4e12'), ('settings', '{"mode": "live"}')`);
  assert.equal((await it.admin("build", { package: "limma", stream: "devel" })).status, 200);
  it.tick().catch(() => {}); // the crash
}
const attempts = (name: string) => other(name).rows("SELECT state, run_id, verdict, reason FROM attempts ORDER BY queued_at") as Promise<any[]>;
const restarted = async (name: string) => until(async () => { try { return await attempts(name); } catch { return false; } });

test("crash after GitHub took the request but before it answered: the run is found, not started again", async () => {
  const before = github.runs.length;
  let accepted = false;
  const answer = github.onDispatch;
  github.onDispatch = () => { accepted = true; }; // and says nothing
  await buildLimma("after");
  await until(() => accepted);
  github.onDispatch = answer;
  await other("after").crash().catch(() => {});
  await restarted("after");
  assert.deepEqual((await attempts("after")).map((a) => a.state), ["dispatching"]);
  await other("after").skip(2 * MINUTE);
  await other("after").tick();
  assert.deepEqual((await attempts("after")).map((a) => [a.state, a.run_id]), [["running", github.runs.at(-1).id]]);
  assert.equal(github.runs.length, before + 1);
});

test("crash just before the request left: the build goes to review, survives there, and is sent again only by hand", async () => {
  const before = github.runs.length;
  await other("before").armCrash();
  await buildLimma("before");
  await until(async () => { try { return (await attempts("before"))[0]?.state === "dispatching"; } catch { return false; } });
  for (let i = 0; i < 6; i++) {
    await other("before").skip(2 * MINUTE);
    await other("before").tick();
  }
  assert.deepEqual((await attempts("before")).map((a) => a.state), ["review"]);
  await other("before").crash().catch(() => {});
  await restarted("before");
  await other("before").skip(8 * HOUR);
  await other("before").tick();
  const [{ id }] = await other("before").rows("SELECT id FROM attempts");
  assert.deepEqual((await attempts("before")).map((a) => a.state), ["review"]);
  assert.equal((await other("before").admin("build", { package: "limma", stream: "devel" })).status, 409);
  assert.equal(github.runs.length, before);
  assert.equal((await other("before").admin("resolve", { id, action: "close" })).status, 200);
  assert.equal((await other("before").admin("build", { package: "limma", stream: "devel" })).status, 200);
  await other("before").tick();
  assert.deepEqual((await attempts("before")).map((a) => [a.state, a.verdict]), [["finished", "closed"], ["running", null]]);
  assert.equal(github.runs.length, before + 1);
});

test("an object with the database of the first version starts, keeps its data and can queue", async () => {
  const old = JSON.parse(readFileSync(new URL("fixtures/database-b7e297b.json", import.meta.url), "utf8")) as { statements: string[] };
  await other("old").restore(old.statements);
  await other("old").crash().catch(() => {});
  await restarted("old");
  const count = async (table: string) => (await other("old").rows(`SELECT count(*) AS n FROM ${table}`))[0].n;
  for (const table of ["heads", "commits", "packages"]) assert.equal(await count(table), old.statements.filter((s) => s.startsWith(`INSERT INTO ${table} `)).length, table);
  assert.deepEqual(await other("old").rows("SELECT value FROM kv WHERE key = 'schema'"), [{ value: "3" }]);
  const { status, body } = await other("old").admin("build", { package: "limma", stream: "devel" });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(JSON.parse(await other("old").report()).commits[0].commits >= 8, true);
});
