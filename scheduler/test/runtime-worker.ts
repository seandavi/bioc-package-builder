// The Worker with a few handles for test/runtime.test.ts: things only the object itself can do.
import worker, { Scheduler as Real } from "../src/index.ts";

interface Handles {
  OUTSIDE: string;
}

// The object "main" has no network: every site it asks is out of order. The others see test/runtime.test.ts's
// own small world at OUTSIDE, over real requests, so that the runtime's rules about storage and requests hold.
const network = globalThis.fetch;
const outside = (base: string, url: string, init?: RequestInit) => network(`${base}/${url.replace("https://", "")}`, init);

// As on workers.dev, where the deployed scheduler lives: the cache accepts everything and keeps nothing.
Object.defineProperty(caches, "default", { value: { match: async () => undefined, put: async () => {} } });

/** How far the scheduler's clock is ahead. Outlives an object that is restarted. */
let ahead = 0;

export class Scheduler extends Real {
  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    const { deps } = this.core as any;
    deps.now = () => Date.now() + ahead;
    deps.fetch = async (url: string, init?: RequestInit) => {
      if (ctx.id.name === "main") return new Response("", { status: 503 });
      if (this.crashBeforePost && init?.method === "POST" && url.includes("/build-package.yml/")) {
        await ctx.storage.sync(); // what was written before the request is stored; the request never leaves
        this.crash();
      }
      return outside((env as Handles).OUTSIDE, url, init);
    };
    // limma is in the manifest, which the object otherwise reads from the network.
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO packages VALUES ('limma', 1, 1)");
  }
  private crashBeforePost = false;
  armCrash() {
    this.crashBeforePost = true;
  }
  /** Gone from memory in the middle of whatever it was doing; the next call starts it again from its storage. */
  crash() {
    this.ctx.abort("crashed on purpose");
  }
  skip(ms: number) {
    ahead += ms;
  }
  tick() {
    return this.core.tick();
  }
  rows(query: string) {
    return this.ctx.storage.sql.exec(query).toArray();
  }
  /** Become an object that holds this database. */
  async restore(statements: string[]) {
    await this.ctx.storage.deleteAll();
    for (const statement of statements) this.ctx.storage.sql.exec(statement);
    await this.ctx.storage.sync();
  }

  async loseAlarm() {
    await this.ctx.storage.deleteAlarm();
  }
  alarmAt() {
    return this.ctx.storage.getAlarm();
  }
  /** As if every page had stopped pinging this long ago. */
  silence(ms: number) {
    this.dropIdle(Date.now() + ms);
  }
  openSockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN).length;
  }
  async failTick() {
    this.core.tick = () => Promise.reject(new Error("broken on purpose"));
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }
  countSnapshots() {
    const snapshot = this.core.snapshot.bind(this.core);
    this.core.snapshot = () => {
      this.snapshots++;
      return snapshot();
    };
  }
  snapshots = 0;
  snapshotCount() {
    return this.snapshots;
  }
}

export default worker;
