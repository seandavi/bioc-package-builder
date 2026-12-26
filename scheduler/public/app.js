// The dashboard: draws the sections the scheduler sends over /live. Package names, commit
// messages and errors are untrusted, so all text goes in through textContent, never as HTML.

const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat("en-US");

/** h("a", {href, class}, ...children): an element. Strings become text nodes. */
function h(tag, attributes = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) if (value !== null && value !== undefined && value !== false) el.setAttribute(name, value);
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

// ---- Words and marks ----

const STAGE_NAMES = {
  source: "Source", "linux-x86_64": "Linux x86_64", "linux-arm64": "Linux arm64", windows: "Windows",
  macos: "macOS", bioccheck: "BiocCheck", container: "Container",
};
const STATE_WORDS = {
  waiting: "waiting", queued: "queued", running: "running", passed: "passed", advice: "has advice", failed: "failed", lost: "machine lost", none: "not built",
};
const REASONS = { commit: "new commit", epoch: "new build setup", manual: "by hand", dependency: "a dependency has a new version", predicted: "a dependency's new version may break it" };
const VERDICTS = { passed: "passed", failed: "failed", infrastructure: "machine failure", unknown: "result unknown", "dispatch-error": "did not start", closed: "closed by hand" };

// Each state has its own shape, so that color is never the only difference.
const MARKS = {
  waiting: "M8 7.2a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6z",
  queued: "M8 2.8a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 0 0 8 2.8z",
  running: "M4.5 2.8v10.4L13 8z",
  passed: "M2.8 8.6l3.4 3.4 7-8",
  failed: "M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8",
  advice: "M8 2.8v.7M8 7v6.2",
  lost: "M8 2.5v6.5M8 12.2v1.3",
  none: "M4 8h8",
  feed: "M3.5 12.5h.01M3.5 8a4.5 4.5 0 0 1 4.5 4.5M3.5 3.5a9 9 0 0 1 9 9",
  sweep: "M13 8a5 5 0 1 1-1.6-3.7M13 2v3h-3",
  dispatch: "M2.5 8h9M8.5 4.5L12 8l-3.5 3.5",
  manual: "M8 2.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5M3 13.5a5 5 0 0 1 10 0",
};
function mark(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `mark m-${name}`);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", MARKS[name]);
  svg.append(path);
  return svg;
}

// ---- Time: elements carry data-since/data-ago/data-until, and one timer keeps them current ----

let clockOffset = 0; // the scheduler's clock minus this one
const now = () => Date.now() + clockOffset;

function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}
function span(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return "less than a minute";
  if (min < 90) return `${min} min`;
  const hours = Math.round(min / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}
const ago = (ms) => (ms < 45000 ? "just now" : `${span(ms)} ago`);
const until = (ms) => (ms < 30000 ? "any moment" : `in ${span(ms)}`);

function clock(kind, at) {
  const el = h("time", { datetime: new Date(at).toISOString(), title: new Date(at).toLocaleString(), [`data-${kind}`]: at });
  setClock(el);
  return el;
}
function setClock(el) {
  const { since, ago: past, until: next } = el.dataset;
  const text = since ? duration(now() - since) : past ? ago(now() - past) : until(next - now());
  if (el.textContent !== text) el.textContent = text;
}

// ---- Pieces ----

const packageUrl = (p, stream) => `https://bioconductor.org/packages/${stream}/${encodeURIComponent(p)}/`;
const commitUrl = (p, sha) => `https://code.bioconductor.org/browse/${encodeURIComponent(p)}/commit/${encodeURIComponent(sha)}`;
const runUrl = (r) => `https://github.com/${state.status.repo}/actions/runs/${Number(r.run_id)}`;

const packageLink = (r) => h("a", { class: "package", href: packageUrl(r.package, r.stream), "data-key": `p-${r.id}` }, r.package);
const commitLink = (r) => h("a", { class: "sha", href: commitUrl(r.package, r.sha), "data-key": `c-${r.id}`, "aria-label": `commit ${r.sha.slice(0, 8)}` }, r.sha.slice(0, 8));
const streamTag = (r) => h("span", { class: `stream ${r.stream}` }, r.stream);
const empty = (...text) => h("p", { class: "empty" }, ...text);
const reason = (r) => (r.reason === "epoch" ? `${REASONS.epoch} (epoch ${r.epoch})` : (REASONS[r.reason] ?? r.reason));

function stageCell(cell) {
  const time = cell.state === "running" && cell.started_at ? clock("since", cell.started_at)
    : cell.started_at && cell.completed_at && cell.state !== "none" ? duration(cell.completed_at - cell.started_at) : null;
  // R CMD check's word when it says more than passed or failed do.
  const verdict = cell.verdict && !["OK", "FAIL"].includes(cell.verdict) && ["passed", "advice", "failed"].includes(cell.state) ? cell.verdict : null;
  return h("li", { class: `cell s-${cell.state}` },
    h("span", { class: "track", "aria-hidden": "true" }),
    h("span", { class: "stage" }, STAGE_NAMES[cell.stage] ?? cell.stage),
    h("span", { class: "state" }, mark(cell.state), STATE_WORDS[cell.state] ?? cell.state),
    h("span", { class: "fine" }, verdict ? h("span", { class: "verdict" }, verdict) : null, verdict && time ? " " : null, time));
}

function inflightRow(r) {
  return h("li", { class: "build" },
    h("div", { class: "who" },
      h("h3", {}, packageLink(r)),
      h("p", {}, streamTag(r), " ", commitLink(r), h("span", { class: "why" }, reason(r))),
      h("p", { class: "fine" },
        r.run_id ? h("a", { href: runUrl(r), "data-key": `r-${r.id}` }, "GitHub run") : "waiting for GitHub to name the run",
        ", ", clock("since", r.dispatched_at))),
    h("ol", { class: "cells" }, r.cells.map(stageCell)));
}

function recentRow(r) {
  // Jobs pass or fail, not packages. Only what the jobs do not show is said about the whole build.
  const note = ["passed", "failed"].includes(r.verdict) ? null : (VERDICTS[r.verdict] ?? "ended, being checked");
  const detail = r.delivery ? null : r.detail;
  const delivery = !r.delivery ? ["", ""]
    : r.delivery === "delivered" ? ["delivered", "delivered"]
    : r.delivery === "undelivered" ? ["undelivered", "undelivered"] : ["pending", "delivery pending"];
  return h("li", { class: "done" },
    h("span", { class: "subject" }, packageLink(r), " ", streamTag(r), " ", commitLink(r)),
    h("span", { class: "fine" },
      r.run_id ? h("a", { href: runUrl(r), "data-key": `r-${r.id}` }, r.started_at ? duration(r.finished_at - r.started_at) : "GitHub run") : null,
      r.run_id ? ", " : null, clock("ago", r.finished_at)),
    h("span", { class: `delivery ${delivery[0]}`, title: r.detail }, delivery[1]),
    h("ol", { class: "strip", "aria-label": "Jobs" }, r.cells.map((c) =>
      h("li", { class: `s-${c.state}`, title: STATE_WORDS[c.state] }, mark(c.state), STAGE_NAMES[c.stage] ?? c.stage, h("span", { class: "visually-hidden" }, ` ${STATE_WORDS[c.state]}`)))),
    note || detail ? h("span", { class: "fine wide" }, [note, detail].filter(Boolean).join(": ")) : null);
}

function wantedRow(r) {
  return h("li", {}, h("span", { class: "subject" }, packageLink(r), " ", streamTag(r), " ", commitLink(r)),
    h("span", { class: "why" }, reason(r)), h("span", { class: "fine" }, clock("ago", r.at)));
}
function queueRow(r) {
  return h("li", {}, h("span", { class: "subject" }, packageLink(r), " ", streamTag(r), " ", commitLink(r)),
    h("span", { class: "why" }, reason(r)), h("span", { class: "fine" }, `waits for ${r.waits_for}, `, clock("since", r.queued_at)));
}

function reviewRow(r) {
  return h("li", {}, h("span", { class: "subject" }, packageLink(r), " ", streamTag(r), " ", commitLink(r)),
    h("span", { class: "why" }, "sent ", clock("ago", r.dispatched_at)), h("code", {}, r.id));
}

function commitRow(r) {
  const words = { feed: "feed", sweep: "sweep", dispatch: "just before a build", manual: "by hand" };
  const other = r.first_signal === "sweep" ? (r.feed_at ? `, feed ${span(r.feed_at - r.first_at)} later` : ", not in the feed yet") : "";
  const unlisted = r.listed === false && state.status?.mode !== "dry-run" ? " · on the skip list" : "";
  return h("li", { "data-commit": r.id },
    h("span", { class: "when fine" }, clock("ago", r.first_at)),
    h("span", { class: "subject" }, packageLink(r), " ", streamTag(r), " ", commitLink(r)),
    r.subject ? h("span", { class: "message" }, r.subject) : null,
    h("span", { class: "signal fine" }, mark(r.first_signal), `${words[r.first_signal] ?? r.first_signal}${other}${unlisted}`));
}

// ---- Sections ----

const state = {}; // section name -> data, as last received
const list = (rows, row, attributes) => h("ol", attributes, rows.map(row));

function show(id, ...content) {
  // Keep the keyboard where it was when a list is redrawn.
  const key = $(id).contains(document.activeElement) ? document.activeElement.dataset.key : null;
  $(id).replaceChildren(...content);
  if (key) $(id).querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

const plural = (n, one, many = `${one}s`) => `${number.format(n)} ${n === 1 ? one : many}`;

function drawStatus() {
  $("source").href = `https://github.com/${state.status.repo}/tree/main/scheduler`;
  const s = state.status;
  if (!s) return;
  const dry = s.mode === "dry-run";
  document.documentElement.dataset.mode = s.mode;
  const building = state.inflight?.length ?? 0;
  const versions = s.streams.map((x) => `${x.stream} (${x.version})`).join(" and ");
  $("headline").textContent = dry
    ? (s.watching ? `Dry run: watching ${plural(s.watching, "package")}, building nothing.` : "Dry run: reading the package list for the first time.")
    : building ? `Building ${plural(building, "package")}${state.queued ? `, ${number.format(state.queued)} waiting` : ""}.`
    : state.queued ? `${plural(state.queued, "build")} waiting.` : "Nothing to build right now.";
  $("mode-note").hidden = false;
  $("mode-note").textContent = dry
    ? `The lists below show what would be built in ${versions} if the scheduler were live. No build is started.`
    : `Live${s.paused ? ", but paused: only builds asked for by hand start" : ""}. Builds up to ${s.max_active} at a time, on new commits only, of the ${number.format(s.watching)} packages in ${versions}${s.skipped ? `, except ${number.format(s.skipped)} on the skip list` : ""}.`;

  const checked = Math.min(...s.feed.map((f) => f.checked_at ?? 0));
  const alerts = [...s.alerts];
  if (checked && now() - checked > 3 * s.feed_every) alerts.unshift(`The scheduler has not read the commit feed for ${span(now() - checked)}. It may have stopped.`);
  $("alerts").hidden = !alerts.length;
  show("alerts", ...alerts.map((a) => h("li", {}, mark("lost"), a)));

  const vital = (name, ...content) => h("div", {}, h("dt", {}, name), h("dd", {}, ...content));
  const last = s.last_sweep;
  let sweep;
  if (s.sweep) {
    const meter = h("progress", { max: s.sweep.total, value: s.sweep.checked, "aria-label": "Sweep progress" });
    sweep = [meter, ` ${number.format(s.sweep.checked)} of ${number.format(s.sweep.total)} packages`, s.sweep.deferred ? `, ${number.format(s.sweep.deferred)} to try again` : ""];
  } else if (last) {
    sweep = [clock("ago", last.finished_at), `, ${plural(last.found, "new commit")}`,
      last.unread ? h("strong", { class: "incomplete" }, `, ${number.format(last.unread)} of ${number.format(last.total)} packages not read`) : "", ". Next ", clock("until", s.next_sweep), "."];
  } else sweep = ["starts soon"];
  const t = state.today;
  const counts = t && (dry
    ? [[t.commits, "commit", "commits"], [t.would_build, "would build"]]
    : [[t.commits, "commit", "commits"], [t.started, "started"], [t.passed + t.failed, "finished"], [t.failed, "with a failed job", "with failed jobs"], [t.infrastructure, "machine failure", "machine failures"], [t.undelivered, "undelivered"]]);
  show("vitals",
    vital("Commit feeds read", checked ? clock("ago", checked) : "not yet", checked ? `, every ${span(s.feed_every)}` : ""),
    vital("Sweep of every branch", ...sweep),
    counts ? vital("Today (UTC)", ...counts.flatMap(([n, one, many = one]) => [h("span", { class: "tally" }, h("b", {}, number.format(n)), ` ${n === 1 ? one : many}`), " "])) : "");

  // In a dry run the page is about what would be built; live, about what is.
  $("inflight-section").hidden = dry && !building;
  $("review-section").hidden = !state.review?.length;
  $("queue-section").hidden = dry && !state.queued;
  $("recent-section").hidden = dry && !state.recent?.length;
  $("would-section").hidden = !dry && !s.skipped;
  $("would-h").textContent = dry ? "Would be built" : "On the skip list";
  $("would-legend").textContent = `Newest first: package, stream, commit, reason, and when it was decided. ${dry ? "In a dry run these are only recorded." : "Commits to packages on the skip list are recorded, and nothing is started."}`;
}

function drawInflight() {
  const rows = state.inflight;
  $("inflight-count").textContent = rows.length ? number.format(rows.length) : "";
  if (!rows.length) return show("inflight", empty("No build is running. The next one starts when a package gets a new commit."));
  const heads = h("div", { class: "heads", "aria-hidden": "true" }, h("span", {}, "Package"), h("div", { class: "cells" }, Object.values(STAGE_NAMES).map((n) => h("span", {}, n))));
  show("inflight", heads, list(rows, inflightRow, { class: "builds" }));
}
function drawReview() {
  show("review", list(state.review, reviewRow, { class: "rows review" }));
}
function drawQueue() {
  const more = state.queued - state.queue.length;
  $("queue-count").textContent = state.queued ? number.format(state.queued) : "";
  show("queue", state.queue.length ? list(state.queue, queueRow, { class: "rows numbered" }) : empty("The queue is empty."),
    more > 0 ? h("p", { class: "fine" }, `and ${number.format(more)} more`) : "");
}
function drawWould() {
  show("would", state.would_build.length ? list(state.would_build, wantedRow, { class: "rows" })
    : empty("Nothing yet. The first look at a package only records where it stands; what comes after that shows here."));
}
function drawRecent() {
  show("recent", state.recent.length ? list(state.recent, recentRow, { class: "finished" }) : empty("No build has finished yet."));
}
let knownCommits = null;
function drawCommits() {
  show("commits", state.commits.length ? list(state.commits, commitRow, { class: "commits" })
    : empty("No new commits seen yet. They usually appear here within minutes of a push."));
  for (const li of $("commits").querySelectorAll("[data-commit]")) if (knownCommits && !knownCommits.has(li.dataset.commit)) li.classList.add("new");
  knownCommits = new Set(state.commits.map((c) => String(c.id)));
}

const DRAW = { status: drawStatus, today: drawStatus, queued: drawStatus, inflight: drawInflight, review: drawReview, queue: drawQueue, would_build: drawWould, recent: drawRecent, commits: drawCommits };

function spoken(r) {
  if (!["passed", "failed"].includes(r.verdict)) return VERDICTS[r.verdict];
  const failed = r.cells.filter((c) => c.state === "failed").map((c) => STAGE_NAMES[c.stage]);
  return failed.length ? `${failed.join(", ")} failed` : "finished";
}

let finishedIds = null;
function announceFinished() {
  // The only spoken updates: builds that ended. Everything else would be noise.
  const judged = state.recent.filter((r) => r.verdict);
  const fresh = finishedIds ? judged.filter((r) => !finishedIds.has(`${r.id} ${r.run_attempt}`)) : [];
  finishedIds = new Set(judged.map((r) => `${r.id} ${r.run_attempt}`));
  if (fresh.length) $("announce").textContent = fresh.map((r) => `${r.package} ${r.stream}: ${spoken(r)}`).join(". ");
}

function receive(message, cached = false) {
  // A cached answer is some seconds old, so it can only show that the scheduler's clock is further ahead.
  const offset = message.now - Date.now();
  clockOffset = cached && lastHeard ? Math.max(clockOffset, offset) : offset;
  lastHeard = Date.now();
  Object.assign(state, message.sections);
  $("main").hidden = $("vitals").hidden = false;
  const draws = new Set(Object.keys(message.sections).map((name) => DRAW[name]).filter(Boolean));
  draws.add(drawStatus); // the headline counts the other sections
  for (const draw of draws) draw();
  if (message.sections.recent) announceFinished();
}

// ---- Connection ----

/** The server's close code for "too many viewers": read the cached state instead. */
const TRY_POLLING = 4429;
const POLL_EVERY = 15000;
let lastHeard = 0;
let socket = null;
let failures = 0;
let retryAt = 0;
let full = false;
let polling = 0;

function setLink(kind) {
  $("link-state").dataset.state = kind;
  document.documentElement.dataset.link = kind;
  $("retry").hidden = kind !== "lost" && kind !== "polling";
  drawLink();
}
function drawLink() {
  const kind = $("link-state").dataset.state;
  const seen = lastHeard ? `last update ${ago(Date.now() - lastHeard)}` : "nothing received yet";
  const text = kind === "live" ? "Live" : kind === "demo" ? "Demo" : kind === "connecting" ? "Connecting"
    : kind === "polling" ? `${full ? "Too many viewers for live updates" : "No live connection"}: updating every ${POLL_EVERY / 1000} seconds.`
    : `Not live, ${seen}. Next try ${retryAt - Date.now() < 1500 ? "now" : `in ${Math.ceil((retryAt - Date.now()) / 1000)}s`}.`;
  if ($("link-text").textContent !== text) $("link-text").textContent = text;
}

/** Without a live connection: read the cached state now and then, while connect() keeps trying. */
async function poll() {
  try {
    const response = await fetch("api/state");
    if (!response.ok) throw new Error(response.status);
    const { now: at, ...sections } = await response.json();
    if (!polling) return; // connected meanwhile
    receive({ now: at, sections }, true);
    setLink("polling");
  } catch {
    if (polling) setLink("lost");
  }
}
function startPolling() {
  if (polling) return;
  polling = setInterval(() => { if (!document.hidden) poll(); }, POLL_EVERY);
  poll();
}
function stopPolling() {
  clearInterval(polling);
  polling = 0;
}

function connect() {
  retryAt = 0;
  socket?.close();
  const mine = (socket = new WebSocket(new URL("live", location.href.replace(/^http/, "ws"))));
  let pong = Date.now();
  let ping = 0;
  const lost = (event) => {
    if (mine !== socket) return; // a newer connection has taken over
    clearInterval(ping);
    socket = null;
    failures++;
    full = event?.code === TRY_POLLING;
    // 1, 2, 4 ... 30 seconds, or two minutes if there is no room; spread out so that viewers do not all return at once.
    retryAt = Date.now() + (full ? 120000 : Math.min(30000, 1000 * 2 ** (failures - 1))) * (0.75 + Math.random() / 2);
    if (full || failures >= 3) startPolling();
    if (!polling) setLink("lost");
    if (failures === 3 && !full) $("announce").textContent = "Live connection lost. The page keeps trying.";
  };
  mine.onmessage = ({ data }) => {
    if (mine !== socket) return;
    pong = Date.now();
    if (data === "pong") return;
    if (failures >= 3) $("announce").textContent = "Connected again.";
    failures = 0;
    stopPolling();
    receive(JSON.parse(data));
    if ($("link-state").dataset.state !== "live") setLink("live");
  };
  mine.onclose = lost;
  // A connection can die without saying so: no answer to a ping means that it has. The server drops a
  // page that has not pinged for 3 minutes; browsers slow this timer to once a minute in the background.
  ping = setInterval(() => {
    if (mine !== socket) return clearInterval(ping);
    if (Date.now() - pong > 90000) { mine.close(); lost(); } else if (mine.readyState === WebSocket.OPEN) mine.send("ping");
  }, 20000);
}

// ---- Start ----

const stateLegend = (states) => states.map((s) => h("span", { class: `key s-${s}` }, mark(s), STATE_WORDS[s]));
show("stage-legend", h("p", {}, "One line per build, from the source package through the platforms to the container image. Under each stage: its time so far or in total, and the check's word when there is one (NOTE, WARNING, ERROR). A queued stage waits for a machine; a waiting one for an earlier stage. A stage is not built when the package has no use for it; there is no macOS build for devel. BiocCheck only advises: a build passes whatever it says."),
  h("p", { class: "keys" }, stateLegend(Object.keys(STATE_WORDS))));
show("recent-legend", h("p", {}, `Each build with how long its run took, when it ended, and whether the registry has it. Below that, its jobs; one name can stand for two architectures, and shows the worse result. "Undelivered" means no receipt after 30 minutes. A machine failure, or a build that did not start, says nothing about the package and is not repeated by itself: a maintainer can build it again. A result is unknown when GitHub did not list the run's jobs within a day.`),
  h("p", { class: "keys" }, stateLegend(["passed", "advice", "failed", "lost", "none"])));
show("signal-legend", h("p", {}, "New branch heads, newest first, and the signal that found each one first."),
  h("p", { class: "keys" }, h("span", { class: "key" }, mark("feed"), "feed, read every 5 minutes"), h("span", { class: "key" }, mark("sweep"), "sweep of all branches, an hour after the last one"), h("span", { class: "key" }, mark("dispatch"), "look at git just before a build is sent"), h("span", { class: "key" }, mark("manual"), "by hand")));

setInterval(() => {
  for (const el of document.querySelectorAll("time[data-since], time[data-ago], time[data-until]")) setClock(el);
  drawLink();
  if (retryAt && Date.now() >= retryAt) connect();
}, 1000);
setInterval(drawStatus, 60000); // notices a scheduler that went quiet

const demo = new URLSearchParams(location.search).get("demo");
if (demo) {
  $("demo-ribbon").hidden = false;
  document.title = `Demo: ${document.title}`;
  setLink("demo");
  (await import("./demo.js")).run(demo, receive);
} else {
  $("retry").onclick = connect;
  addEventListener("online", connect);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && retryAt) connect(); });
  connect();
}
