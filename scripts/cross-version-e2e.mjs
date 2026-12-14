#!/usr/bin/env node
// Cross-version compatibility smoke: current-branch server ↔ an older published
// worker (docs/server-worker-compat-design.md §4.2). Green means workers of
// that version keep working against this server build, so the server can ship
// alone.
//
// Registry-driven: every capability in reverse-connect-capabilities.ts must be
// either exercised by a smoke step below or listed in EXEMPT with a reason.
// The script fails on drift in either direction, so adding a capability forces
// an explicit coverage decision here.
//
// Usage:
//   node scripts/cross-version-e2e.mjs <worker-version>
//   node scripts/cross-version-e2e.mjs --worker-bin packages/vibedeckx/dist/bin.js   # harness self-test
//
// 404 policy is judged per capability against its `since` in the registry:
// a 404 is tolerated ONLY when the tested worker version predates every
// capability the smoke covers (an additive capability not yet published), and
// FAILS when the worker version should support it (a breaking change). The
// --worker-bin self-test runs the current branch as worker — newest possible —
// so a 404 there always fails.
//
// Requires a prior `pnpm build:main`. Worker versions predating
// `connect --data-dir` cannot be tested by this harness. Never touches
// ~/.vibedeckx and never runs `connect stop`: both processes get throwaway
// --data-dir directories and are killed by PID / unique-path pkill on exit.

import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, existsSync, openSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const BIN = path.join(REPO, "packages/vibedeckx/dist/bin.js");
const REGISTRY_TS = path.join(REPO, "packages/vibedeckx/src/reverse-connect-capabilities.ts");
const SERVER_PORT = Number(process.env.XVER_SERVER_PORT ?? 4611);
const WORKER_PORT = Number(process.env.XVER_WORKER_PORT ?? 4612);

// ---------------------------------------------------------------------------
// Coverage plan. Keys must exactly partition the registry.
// ---------------------------------------------------------------------------

// Capabilities not smoked here but exercised by a CI-run test (test.yml runs
// the whole vitest suite). Validated below: the file must exist and contain
// the marker, so a renamed/deleted test can't leave a dead pointer.
const COVERED_BY = {
  "http:POST /api/agent-sessions/:param/switch-mode": { file: "packages/vibedeckx/src/routes/agent-session-workflow-guard-routes.test.ts", marker: "switch-mode" },
  "http:POST /api/agent-sessions/:param/accept-plan": { file: "packages/vibedeckx/src/routes/agent-session-workflow-guard-routes.test.ts", marker: "accept-plan" },
  "http:POST /api/agent-sessions/:param/model": { file: "packages/vibedeckx/src/routes/agent-session-model-routes.test.ts", marker: "/model" },
  // The hub's model-list routes never fail: an old worker's 404 degrades to the
  // static suggestions, so a smoke through the hub could not tell "expected gap"
  // from "broken". The route test pins both halves — the worker's own machine
  // route and the hub proxying to the right worker (with ?refresh=1).
  "http:GET /api/agent-providers/:param/models": { file: "packages/vibedeckx/src/routes/agent-session-model-routes.test.ts", marker: '"/api/agent-providers/fx/models"' },
  "http:POST /api/path/agent-sessions/:param/branch": { file: "packages/vibedeckx/src/routes/agent-session-branch-routes.test.ts", marker: "/branch" },
  // Worker-side transcript scan; the hub tool treats an old worker's 404 as
  // "machine unsearchable", so the route test pins both the worker route and
  // the hub dispatch.
  "http:POST /api/path/session-content-search": { file: "packages/vibedeckx/src/routes/search-routes.test.ts", marker: "/api/path/session-content-search" },
  "http:POST /api/path/cross-remote/exec": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/exec" },
  "http:POST /api/path/cross-remote/read-file": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/read-file" },
  "http:POST /api/path/cross-remote/list-dir": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/list-dir" },
  "http:POST /api/path/cross-remote/stat": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/stat" },
  "http:POST /api/path/cross-remote/process-list": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/process-list" },
  // The broker's smoke would have to spawn a real MCP server on the worker under test
  // and keep it alive across calls; the route test does exactly that (stdio child plus a
  // fake Streamable HTTP endpoint) against the same handlers the tunnel reaches.
  "http:POST /api/path/cross-remote/mcp/open": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/mcp/open" },
  "http:POST /api/path/cross-remote/mcp/list-tools": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/mcp/list-tools" },
  "http:POST /api/path/cross-remote/mcp/call": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/mcp/call" },
  "http:POST /api/path/cross-remote/mcp/ping": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/mcp/ping" },
  "http:POST /api/path/cross-remote/mcp/close": { file: "packages/vibedeckx/src/routes/cross-remote-target-routes.test.ts", marker: "/api/path/cross-remote/mcp/close" },
  "http:POST /api/notification-outbox/query": { file: "packages/vibedeckx/src/routes/notification-outbox-routes.test.ts", marker: "/api/notification-outbox/query" },
  "http:POST /api/path/workflow-runs": { file: "packages/vibedeckx/src/routes/workflow-run-routes.test.ts", marker: "/api/path/workflow-runs" },
  "http:POST /api/path/workflow-runs/prepare": { file: "packages/vibedeckx/src/routes/workflow-run-routes.test.ts", marker: '"/api/path/workflow-runs/prepare"' },
  "http:POST /api/path/workflow-runs/:param/activate": { file: "packages/vibedeckx/src/routes/workflow-run-routes.test.ts", marker: '"/api/path/workflow-runs/r1/activate"' },
  "http:GET /api/path/workflow-runs/reviewer-candidate": { file: "packages/vibedeckx/src/routes/workflow-run-routes.test.ts", marker: "reviewer-candidate" },
  "http:POST /api/workflow-runs/:param/gate": { file: "packages/vibedeckx/src/routes/workflow-run-remote-routes.test.ts", marker: "/gate" },
  "http:POST /api/workflow-runs/:param/cancel": { file: "packages/vibedeckx/src/routes/workflow-run-routes.test.ts", marker: "cancel" },
  // A loop needs a real agent that follows the closing-status contract across several
  // fresh sessions; the stub CLI here replies with a fixed string. The hub side (capability
  // gate, proxy body, publishing worker-created sessions) is pinned by the route test.
  "http:POST /api/path/workflow-loops": { file: "packages/vibedeckx/src/routes/workflow-run-remote-routes.test.ts", marker: "/api/path/workflow-loops" },
  // Only meaningful on a gated loop, which needs the same real agent as above. The local
  // route test pins validation on both mirrors; the remote test pins the 409 gate and proxy.
  "http:POST /api/path/workflow-runs/:param/schedule-resume": { file: "packages/vibedeckx/src/routes/workflow-run-routes.test.ts", marker: '"/api/path/workflow-runs/l1/schedule-resume"' },
  // Only valid on a finished loop, which needs the same real agent as above. The local route
  // test pins the worker side; the remote test pins the hub proxy.
  "http:POST /api/workflow-runs/:param/dismiss": { file: "packages/vibedeckx/src/routes/workflow-run-remote-routes.test.ts", marker: "dismiss is proxied to the worker's own dismiss route" },
  "http:GET /api/executor-processes/running": { file: "packages/vibedeckx/src/routes/process-routes.auth.test.ts", marker: "/api/executor-processes/running" },
  // Registered by "anchor main workspace to its current branch" without a
  // coverage entry here, which left this list unsatisfiable. Local route test.
  "http:POST /api/path/worktrees/anchor": { file: "packages/vibedeckx/src/routes/worktree-registry-routes.test.ts", marker: "/worktrees/anchor" },
  // Same shape as /anchor: the hub turns an old worker's 404 into a 501, so a
  // smoke here could not tell "expected gap" from "broken" the way this
  // harness judges it. The route test covers both halves — the local anchor
  // change and the 501 the hub reports for a stale worker.
  "http:POST /api/path/worktrees/anchor-branch": { file: "packages/vibedeckx/src/routes/worktree-registry-routes.test.ts", marker: "/worktrees/anchor-branch" },
  // Only ever called by the hub's reconciliation timer, which has no
  // operator-facing trigger to drive from here. Both halves are tested: the
  // worker endpoint's contract (full listing + `complete`) in the route test
  // below, and the hub's refusal to clean anything on a 404 in
  // remote-session-reconcile.test.ts.
  "http:GET /api/path/session-ids": { file: "packages/vibedeckx/src/routes/session-retention-routes.test.ts", marker: "/api/path/session-ids" },
  // Hub-managed retention holds: route tests cover replacement, release,
  // listing, and invalid requests without requiring a live schedule here.
  "http:PUT /api/path/retention-holds/:param": { file: "packages/vibedeckx/src/routes/session-retention-routes.test.ts", marker: "`/api/path/retention-holds/${sessionId}`" },
  "http:GET /api/path/retention-holds": { file: "packages/vibedeckx/src/routes/session-retention-routes.test.ts", marker: '"/api/path/retention-holds"' },
  // A smoke would need a dev server on the worker plus a minted preview link
  // and ticket→cookie exchange. The proxy test pins what the hub puts on the
  // tunnel (method, path, port, base64 body) and how it relays the answer.
  // Agent login runs a real CLI login in a PTY and needs a human at the
  // browser end; a smoke could only start and cancel it. The route test drives
  // the worker routes (start, 409, late-subscriber replay on the WS, cancel)
  // with a fake PTY; the hub half (owner check, capability gate) is in the same file.
  "http:POST /api/agent-auth/:param/flows": { file: "packages/vibedeckx/src/routes/agent-auth-routes.test.ts", marker: '"/api/agent-auth/codex/flows"' },
  "http:POST /api/agent-auth/flows/:param/input": { file: "packages/vibedeckx/src/routes/agent-auth-routes.test.ts", marker: "`/api/agent-auth/flows/${flowId}/input`" },
  "http:DELETE /api/agent-auth/flows/:param": { file: "packages/vibedeckx/src/routes/agent-auth-routes.test.ts", marker: "`/api/agent-auth/flows/${flowId}`" },
  "ws:/api/agent-auth/flows/:param": { file: "packages/vibedeckx/src/routes/agent-auth-routes.test.ts", marker: "/api/agent-auth/flows/${flowId}`" },
  // Agent install: a smoke would download and run a real vendor installer
  // (hundreds of MB) on the CI worker. The route tests drive the worker routes
  // (status, start by method id, 409s, cancel, channel replay + input + the
  // status-based result) with a fake PTY; the hub half (owner check, run
  // capability gate, re-attach) is in the same file.
  "http:GET /api/agent-install/:param": { file: "packages/vibedeckx/src/routes/agent-install-routes.test.ts", marker: '"/api/agent-install/claude-code"' },
  "http:POST /api/agent-install/:param/flows": { file: "packages/vibedeckx/src/routes/agent-install-routes.test.ts", marker: '"/api/agent-install/fx/flows"' },
  "http:DELETE /api/agent-install/flows/:param": { file: "packages/vibedeckx/src/routes/agent-install-routes.test.ts", marker: "`/api/agent-install/flows/${flowId}`" },
  "ws:/api/agent-install/flows/:param": { file: "packages/vibedeckx/src/routes/agent-install-routes.test.ts", marker: "/api/agent-install/flows/${flowId}`" },
  "http:PUT /api/agent-install/:param/npx": { file: "packages/vibedeckx/src/routes/agent-install-routes.test.ts", marker: "`/api/agent-install/${agent}/npx`" },
  "passthrough:preview-proxy": { file: "packages/vibedeckx/src/preview/preview-proxy.test.ts", marker: "forwards the remote branch's bytes" },
};

// The irreducible remainder — no smoke and no existing test. Each reason names
// the missing fixture, not a hand-wave.
const EXEMPT = {
  "http:GET /api/workflow-runs/:param": "needs a live remote workflow run id; no route test exists yet",
  "http:POST /api/agent-sessions/:param/approve": "approvals never arise under --dangerously-skip-permissions (stub runs edit mode); no route test exists",
  "http:POST /api/agent-sessions/:param/agent-type": "switching to the only other agent type (codex) would download a real binary in CI; no route test exists",
  "http:POST /api/path/terminals/:param/send": "only driven by the project-chat LLM tool; no test exists",
};

// ---------------------------------------------------------------------------
// Harness plumbing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
let workerVersion = null; // null = current branch (--worker-bin): newest possible, 404 never expected
let workerBin = null;
if (args[0] === "--worker-bin") {
  workerBin = path.resolve(args[1] ?? BIN);
} else if (args[0] && !args[0].startsWith("-")) {
  workerVersion = args[0];
  // A dist-tag ("latest") would install fine but silently disable the version-
  // gap policy below — every unparseable comparison says "not older", so a
  // capability the published worker legitimately predates reports as a failure.
  // Resolve tags to a concrete x.y.z before calling (CI does: `npm view`).
  if (!/^\d+\.\d+\.\d+/.test(workerVersion)) {
    console.error(`worker version must be a concrete x.y.z, got "${workerVersion}" — resolve dist-tags with \`npm view vibedeckx version\` first`);
    process.exit(2);
  }
} else {
  console.error("usage: cross-version-e2e.mjs <worker-version> | --worker-bin <path>");
  process.exit(2);
}

/** True when version a is strictly older than b. Plain x.y.z compare; unparseable → not older. */
function versionOlderThan(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return false;
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  }
  return false;
}

if (!existsSync(BIN)) {
  console.error(`server binary missing at ${BIN} — run \`pnpm build:main\` first`);
  process.exit(2);
}

const serverDir = mkdtempSync(path.join(tmpdir(), "xver-server-"));
const workerDir = mkdtempSync(path.join(tmpdir(), "xver-worker-"));
const repoDir = path.join(workerDir, "repo");
const children = [];
let failed = false;

function launch(name, cmd, cmdArgs, opts = {}) {
  const logPath = path.join(serverDir, `${name}.log`);
  const fd = openSync(logPath, "a");
  const child = spawn(cmd, cmdArgs, { stdio: ["ignore", fd, fd], ...opts });
  const entry = { name, child, logPath, exit: null };
  // Without this a child that dies early (crash on boot, port clash, missing
  // prebuilt) surfaces only as the online poll timing out minutes later, with
  // nothing in the log to say the process is already gone.
  child.on("exit", (code, signal) => { entry.exit = { code, signal }; });
  children.push(entry);
  console.log(`[xver] ${name}: pid=${child.pid} log=${logPath}`);
  return child;
}

/** The most recently launched child with this name (the worker is relaunched). */
function childEntry(name) {
  return [...children].reverse().find((c) => c.name === name);
}

// The published launcher re-spawns the platform binary as a child, so killing
// the pid we spawned is not enough. The throwaway workerDir path is unique per
// run and appears on every process in that chain's command line — and on
// nothing else, so this can never touch a real worker on the host.
function killWorkerTree() {
  try { execFileSync("pkill", ["-KILL", "-f", workerDir]); } catch { /* none left */ }
}

function cleanup() {
  for (const { child } of children) {
    try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ }
  }
  killWorkerTree();
  rmSync(workerDir, { recursive: true, force: true });
  if (!failed) rmSync(serverDir, { recursive: true, force: true });
}
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

function fail(message) {
  failed = true;
  console.error(`[xver] FAIL: ${message}`);
  for (const { name, logPath, exit } of children) {
    const state = exit ? `exited code=${exit.code} signal=${exit.signal}` : "still running";
    try {
      const tail = readFileSync(logPath, "utf8").split("\n").slice(-25).join("\n");
      console.error(`[xver] --- last lines of ${name} (${state}; ${logPath} kept for inspection) ---\n${tail}`);
    } catch { /* log unreadable */ }
  }
  // A silent worker is ambiguous from the log alone — still installing, booted
  // but wedged, or already reaped. The process table says which.
  try {
    const ps = execFileSync("ps", ["-eo", "pid,ppid,etime,stat,args"], { encoding: "utf8" })
      .split("\n").filter((l) => l.includes(workerDir) || l.includes(serverDir)).join("\n");
    console.error(`[xver] --- processes touching the throwaway dirs ---\n${ps || "(none)"}`);
  } catch { /* ps unavailable */ }
  process.exit(1);
}

async function poll(desc, timeoutMs, fn) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) fail(`timed out waiting for ${desc}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function request(method, apiPath, body, base = `http://127.0.0.1:${SERVER_PORT}`) {
  const isForm = typeof FormData !== "undefined" && body instanceof FormData;
  const res = await fetch(`${base}${apiPath}`, {
    method,
    headers: body && !isForm ? { "content-type": "application/json" } : {},
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  let json;
  try { json = await res.clone().json(); } catch { json = undefined; }
  return { status: res.status, json, res };
}

class HttpError extends Error {
  constructor(method, apiPath, status, detail) {
    super(`${method} ${apiPath} → ${status}${detail ? ` (${detail})` : ""}`);
    this.status = status;
  }
}

async function api(method, apiPath, body) {
  const { status, json } = await request(method, apiPath, body);
  if (status >= 300) throw new HttpError(method, apiPath, status, JSON.stringify(json)?.slice(0, 150));
  return json;
}

function assertOrFail(cond, msg) {
  if (!cond) fail(msg);
}

// ---------------------------------------------------------------------------
// 1. current-branch server + worker
// ---------------------------------------------------------------------------

launch("server", process.execPath, [BIN, "start", "--port", String(SERVER_PORT), "--data-dir", serverDir]);
await poll("server /api/config", 30_000, async () => {
  const res = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/config`);
  return res.ok ? true : undefined;
});
console.log("[xver] server up");

const record = await api("POST", "/api/remote-servers", { name: "xver-e2e-worker" });
const { token } = await api("POST", `/api/remote-servers/${record.id}/connect-token`);
console.log(`[xver] remote record ${record.id}, token issued`);

// Stub `claude` binary on the worker's PATH: speaks just enough stream-json
// (init → assistant → result) for agent-session capabilities to be exercised
// over the tunnel without a real agent CLI or API key.
const stubBinDir = path.join(workerDir, "stub-bin");
mkdirSync(stubBinDir);
writeFileSync(path.join(stubBinDir, "claude"), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) { console.log("9.9.9 (Claude Code)"); process.exit(0); }
const sid = "stub-" + Math.random().toString(36).slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sid, tools: [], mcp_servers: [], model: "stub-model", permissionMode: "default" });
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "user") {
      out({ type: "assistant", message: { model: "stub-model", id: "msg_stub", type: "message", role: "assistant", content: [{ type: "text", text: "stub-reply" }] }, session_id: sid });
      out({ type: "result", subtype: "success", duration_ms: 5, cost_usd: 0, result: "stub-reply", session_id: sid });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`, { mode: 0o755 });
const workerEnv = { ...process.env, PATH: `${stubBinDir}:${process.env.PATH}` };

const connectArgs = [
  "connect",
  "--connect-to", `http://127.0.0.1:${SERVER_PORT}`,
  "--token", token,
  "--port", String(WORKER_PORT),
  "--data-dir", workerDir,
];
// The published worker is installed up front instead of being run through
// `npx -y`: npx installs silently, so a registry stall or a broken install
// reads as "the worker never came online" three minutes later with an empty
// worker log and nothing to point at. A plain install has its own log, its own
// timeout and a retry, and keeps download time out of the connect budget.
function installPublishedWorker(version) {
  const prefix = path.join(workerDir, "npm-prefix");
  mkdirSync(prefix, { recursive: true });
  writeFileSync(
    path.join(prefix, "package.json"),
    JSON.stringify({ name: "xver-worker-host", version: "0.0.0", private: true }),
  );
  const logPath = path.join(serverDir, "worker-install.log");
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const started = Date.now();
    const res = spawnSync(
      "npm",
      ["install", "--no-audit", "--no-fund", "--loglevel", "http", `vibedeckx@${version}`],
      { cwd: prefix, encoding: "utf8", timeout: 240_000 },
    );
    writeFileSync(
      logPath,
      `$ npm install vibedeckx@${version} (attempt ${attempt})\n${res.stdout ?? ""}${res.stderr ?? ""}`,
      { flag: attempt === 1 ? "w" : "a" },
    );
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (res.status === 0) {
      console.log(`[xver] installed vibedeckx@${version} in ${secs}s (npm log ${logPath})`);
      const root = path.join(prefix, "node_modules", "vibedeckx");
      const { bin } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
      const rel = typeof bin === "string" ? bin : bin?.vibedeckx;
      if (!rel) fail(`vibedeckx@${version} declares no vibedeckx bin`);
      return path.join(root, rel);
    }
    console.error(`[xver] npm install vibedeckx@${version} failed after ${secs}s (${res.error?.code ?? `exit ${res.status}`}), attempt ${attempt}/2`);
  }
  fail(`could not install vibedeckx@${version} — see ${logPath}`);
}

const workerEntrypoint = workerBin ?? installPublishedWorker(workerVersion);
const startWorker = () => launch("worker", process.execPath, [workerEntrypoint, ...connectArgs], { env: workerEnv });
startWorker();

const online = async () => {
  const dead = childEntry("worker").exit;
  if (dead) fail(`worker exited before coming online (code=${dead.code} signal=${dead.signal})`);
  const servers = await api("GET", "/api/remote-servers");
  const row = servers.find((s) => s.id === record.id);
  return row?.status === "online" ? row : undefined;
};
const row = await poll("worker online", 180_000, online);
console.log(`[xver] worker online (reported version: ${row.worker_version ?? "none — pre-reporting worker"})`);

// ---------------------------------------------------------------------------
// 2. shared fixtures: git repo on the worker, project bound to the remote
// ---------------------------------------------------------------------------

mkdirSync(repoDir);
const git = (...a) => execFileSync("git", ["-C", repoDir, "-c", "user.email=xver@e2e", "-c", "user.name=xver", ...a], { stdio: "pipe" });
execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
writeFileSync(path.join(repoDir, "README.md"), "# xver e2e fixture\nhello-content\n");
git("add", ".");
git("commit", "-m", "init");

// Remote-only project on the server (no local path → routes auto-proxy);
// agent/executor mode pinned to this remote for the routes that consult them.
const { project } = await api("POST", "/api/projects", {
  name: "xver-e2e-project",
  agentMode: record.id,
  executorMode: record.id,
});
await api("POST", `/api/projects/${project.id}/remotes`, {
  remoteServerId: record.id,
  remotePath: repoDir,
});
// Worker-side project row (path == remote_path) — required by execute/upload/
// search on the worker. In production this comes from the project-sync flow;
// here we drive the worker's own API directly as fixture setup. Linking the
// remote above lists the worker's worktrees, which itself registers a project
// for this path, so a 409 means the row we need is already there. Workers
// ≥0.3.63 refuse path projects on POST /api/projects (400 "Local projects are
// disabled") — they register the path row themselves via ensurePathProjectId.
const workerRow = await request("POST", "/api/projects", { name: "xver-worker-row", path: repoDir }, `http://127.0.0.1:${WORKER_PORT}`);
const pathProjectsRefused = workerRow.status === 400 && /Local projects are disabled/.test(workerRow.json?.error ?? "");
assertOrFail(
  workerRow.status < 300 || workerRow.status === 409 || pathProjectsRefused,
  `worker-side project row creation failed: ${workerRow.status}${workerRow.json?.error ? ` (${workerRow.json.error})` : ""}`,
);
console.log("[xver] fixtures ready (git repo + project + binding)");

// ---------------------------------------------------------------------------
// 3. registry-driven capability smokes
// ---------------------------------------------------------------------------

const registryEntries = [...readFileSync(REGISTRY_TS, "utf8").matchAll(/"((?:http|ws|passthrough):[^"]+)"\s*:\s*\{\s*since:\s*"([^"]+)"/g)]
  .map((m) => ({ key: m[1], since: m[2] }));
const registryKeys = registryEntries.map((e) => e.key);
const sinceByKey = new Map(registryEntries.map((e) => [e.key, e.since]));
if (registryKeys.length < 50) fail(`registry parse found only ${registryKeys.length} keys — check the regex against ${REGISTRY_TS}`);

const results = { ok: [], missing: [], failed: [] };
async function smoke(label, keys, fn) {
  try {
    await fn();
    results.ok.push(...keys);
    console.log(`[xver] smoke ${label}: ok`);
  } catch (err) {
    // A 404 is an expected gap only when the tested worker predates EVERY
    // capability this smoke covers; a 404 on a capability the worker's
    // version should serve is a breaking change and fails.
    const expectedGap =
      err instanceof HttpError && err.status === 404 &&
      workerVersion !== null &&
      keys.every((k) => versionOlderThan(workerVersion, sinceByKey.get(k) ?? "0.0.0"));
    if (expectedGap) {
      results.missing.push(...keys);
      console.log(`[xver] smoke ${label}: 404 — worker@${workerVersion} predates ${keys.join(", ")} (expected gap)`);
    } else {
      results.failed.push(...keys);
      console.error(`[xver] smoke ${label}: FAILED — ${err.message}`);
    }
  }
}

const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const P = `/api/projects/${project.id}`;

await smoke("server-browse", ["http:GET /api/browse"], async () => {
  const r = await api("POST", `/api/remote-servers/${record.id}/browse`, { path: workerDir });
  assert(Array.isArray(r.items), `unexpected shape: ${JSON.stringify(r).slice(0, 120)}`);
});
await smoke("server-mkdir", ["http:POST /api/mkdir"], async () => {
  await api("POST", `/api/remote-servers/${record.id}/mkdir`, { parentPath: workerDir, name: "xver-mkdir-check" });
  assert(existsSync(path.join(workerDir, "xver-mkdir-check")), "directory not created on worker");
});
await smoke("project-browse", ["http:GET /api/path/browse"], async () => {
  const r = await api("GET", `${P}/browse?target=remote&path=`);
  assert(Array.isArray(r.items ?? r.entries), "no items");
});
await smoke("list-files", ["http:GET /api/path/list-files"], async () => {
  const r = await api("GET", `${P}/list-files?target=remote`);
  assert(JSON.stringify(r).includes("README.md"), "README.md not listed");
});
await smoke("file-content", ["http:GET /api/path/file-content"], async () => {
  const r = await api("GET", `${P}/file-content?target=remote&path=README.md`);
  assert(JSON.stringify(r).includes("hello-content"), "content mismatch");
});
await smoke("symbol-search", ["http:GET /api/path/symbol-search"], async () => {
  await api("GET", `${P}/symbol-search?target=remote&symbol=hello`);
});
await smoke("file-download", ["http:GET /api/path/file-download"], async () => {
  const { status, res } = await request("GET", `${P}/file-download?target=remote&path=README.md`);
  if (status === 404) throw new HttpError("GET", "file-download", 404);
  assert(status < 300, `status ${status}`);
  const text = Buffer.from(await res.arrayBuffer()).toString("utf8");
  assert(text.includes("hello-content"), "downloaded bytes mismatch");
});
await smoke("upload+delete", ["http:POST /api/path/upload", "http:DELETE /api/path/delete"], async () => {
  const fd = new FormData();
  fd.append("files", new Blob(["uploaded-by-xver"]), "xver-upload.txt");
  await api("POST", `${P}/upload?target=remote&path=`, fd);
  assert(existsSync(path.join(repoDir, "xver-upload.txt")), "uploaded file not on worker");
  await api("DELETE", `${P}/file?target=remote&path=xver-upload.txt`);
  assert(!existsSync(path.join(repoDir, "xver-upload.txt")), "file not deleted on worker");
});
await smoke("branches", ["http:GET /api/path/branches"], async () => {
  const r = await api("GET", `${P}/branches?target=remote`);
  assert(JSON.stringify(r).includes("main"), "main branch not listed");
});
await smoke("branch-activity", ["http:GET /api/path/branches/activity"], async () => {
  const r = await api("GET", `${P}/branches/activity`);
  assert(Array.isArray(r.branches), "no branches array");
});
await smoke("merge-status", ["http:POST /api/path/branches/merge-status"], async () => {
  await api("POST", `${P}/branches/merge-status`, { comparisons: [{ branch: "main", target: "main" }] });
});
await smoke("diff", ["http:GET /api/path/diff"], async () => {
  await api("GET", `${P}/diff?target=remote`);
});
await smoke("commits", ["http:GET /api/path/commits"], async () => {
  const r = await api("GET", `${P}/commits?target=remote&limit=5`);
  assert(JSON.stringify(r).includes("init"), "init commit not listed");
});
await smoke("worktrees", [
  "http:GET /api/path/worktrees", "http:POST /api/path/worktrees", "http:DELETE /api/path/worktrees",
], async () => {
  await api("POST", `${P}/worktrees`, { branchName: "xver/wt", targets: ["remote"], remoteBaseBranch: "main" });
  const list = await api("GET", `${P}/worktrees?target=${record.id}`);
  assert(JSON.stringify(list).includes("xver/wt"), "created worktree not listed");
  await api("DELETE", `${P}/worktrees`, { branch: "xver/wt" });
});
let processId;
await smoke("executor-start", ["http:POST /api/path/execute"], async () => {
  // Executors hang off a workspace, and the hub only registers one for a
  // remote branch when it lists that remote's worktrees — do it here rather
  // than leaning on the earlier worktrees smoke, so this case stands alone.
  // "" is the main-workspace sentinel.
  await api("GET", `${P}/worktrees?target=${record.id}`);
  const { executor } = await api("POST", `${P}/executors`, {
    name: "xver-exec", command: "echo xver-log-line; sleep 20", branch: "",
  });
  const started = await api("POST", `/api/executors/${executor.id}/start`, { target: record.id });
  processId = started.processId;
  assert(typeof processId === "string" && processId.startsWith("remote-"), `unexpected processId: ${processId}`);
});
await smoke("executor-logs-ws", ["ws:/api/executor-processes/:param/logs"], async () => {
  assert(processId, "no remote process to stream (executor-start failed?)");
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}/api/executor-processes/${processId}/logs`);
    const timer = setTimeout(() => { ws.close(); reject(new Error("no WS frame within 15s")); }, 15_000);
    ws.onmessage = () => { clearTimeout(timer); ws.close(); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("WS error")); };
  });
});
await smoke("executor-stop", ["http:POST /api/executor-processes/:param/stop"], async () => {
  assert(processId, "no remote process to stop (executor-start failed?)");
  await api("POST", `/api/executor-processes/${processId}/stop`);
});
await smoke("terminals", ["http:POST /api/path/terminals"], async () => {
  const r = await api("POST", `${P}/terminals`, { location: "remote", remote_server_id: record.id });
  const termId = r.terminal?.id;
  assert(typeof termId === "string" && termId.startsWith("remote-terminal-"), `unexpected terminal id: ${termId}`);
  await api("DELETE", `/api/terminals/${termId}`).catch(() => { /* stop is covered by executor-stop */ });
});
await smoke("search-catalog", ["http:GET /api/path/search-catalog"], async () => {
  await api("POST", "/api/search/refresh");
});
await smoke("retention-downlink", ["http:PUT /api/settings/session-retention/apply"], async () => {
  // The hub's settings PUT fans the window out over the tunnel and reports one
  // row per worker instead of failing the request — an offline or too-old
  // worker must not block the operator's save. Re-raise "needs_upgrade" as the
  // 404 it came from, so the version-gap policy above judges it like any other
  // additive capability. Restored to "off" afterwards.
  try {
    const r = await api("PUT", "/api/settings/session-retention", { days: 90 });
    const row = (r.workers ?? []).find((w) => w.remoteServerId === record.id);
    assert(row, `no downlink result for ${record.id}: ${JSON.stringify(r).slice(0, 150)}`);
    if (row.status === "needs_upgrade") {
      throw new HttpError("PUT", "/api/settings/session-retention/apply", 404, "worker predates retention");
    }
    assert(row.status === "applied", `downlink status ${row.status}: ${row.detail ?? ""}`);
  } finally {
    await api("PUT", "/api/settings/session-retention", { days: null }).catch(() => { /* best effort */ });
  }
});
await smoke("agent-process-downlink", ["http:PUT /api/settings/agent-processes"], async () => {
  // Same shape as retention: the hub's PUT reuses the worker's own settings
  // PUT over the tunnel and reports one row per worker. Read the value back
  // from the worker directly so "applied" can't hide a no-op. Restored to the
  // default afterwards.
  try {
    const r = await api("PUT", "/api/settings/agent-processes", { maxResidentAgentProcesses: 4 });
    const row = (r.workers ?? []).find((w) => w.remoteServerId === record.id);
    assert(row, `no downlink result for ${record.id}: ${JSON.stringify(r).slice(0, 150)}`);
    if (row.status === "error" && row.detail === "worker responded 404") {
      throw new HttpError("PUT", "/api/settings/agent-processes", 404, "worker predates agent-process settings");
    }
    assert(row.status === "applied", `downlink status ${row.status}: ${row.detail ?? ""}`);
    const onWorker = await request("GET", "/api/settings/agent-processes", undefined, `http://127.0.0.1:${WORKER_PORT}`);
    assert(onWorker.json?.maxResidentAgentProcesses === 4, `worker reports ${JSON.stringify(onWorker.json).slice(0, 150)}`);
  } finally {
    await api("PUT", "/api/settings/agent-processes", { maxResidentAgentProcesses: 3 }).catch(() => { /* best effort */ });
  }
});

// --- agent-session round, driven by the PATH-stub `claude` on the worker ---
await smoke("session-find", ["http:POST /api/path/agent-sessions"], async () => {
  // Find-existing (not create): 200 with session:null is a valid answer.
  await api("POST", `${P}/agent-sessions`, { branch: "main", permissionMode: "edit", agentType: "claude-code" });
});
let sessionId;
await smoke("session-create", ["http:POST /api/path/agent-sessions/new"], async () => {
  // The main checkout's stable identity is a null branch ("" in the DB), not
  // whichever branch it has checked out — a literal "main" names a worktree
  // workspace that was never registered, so the bound create finds no checkout.
  const created = await api("POST", `${P}/agent-sessions/new`, { branch: null, permissionMode: "edit", agentType: "claude-code" });
  sessionId = created.session?.id ?? created.id;
  assert(typeof sessionId === "string" && sessionId.startsWith("remote-"), `unexpected session id: ${JSON.stringify(created).slice(0, 150)}`);
});
await smoke("session-list", ["http:GET /api/path/agent-sessions"], async () => {
  const r = await api("GET", `${P}/agent-sessions?branch=`);
  assert(Array.isArray(r.sessions), "no sessions array");
});
const sessionSmoke = (label, keys, fn) => smoke(label, keys, async () => {
  assert(sessionId, "no remote session (session-create failed?)");
  await fn();
});
await sessionSmoke("session-alive", ["http:GET /api/path/agent-sessions/alive"], async () => {
  // Whole-project liveness in one request — what the sidebar asks instead of
  // listing every branch. The hub converts an old worker's 404 into
  // 200 + `complete: false` (its fan-out fallback signal) rather than an error
  // status, so re-raise that as the 404 it came from and let the version-gap
  // policy above judge it like any other additive capability.
  const r = await api("GET", `${P}/agent-sessions/alive`);
  if (r.complete === false) {
    throw new HttpError("GET", "/api/path/agent-sessions/alive", 404, "worker predates alive listing");
  }
  assert(Array.isArray(r.sessions), `no sessions array: ${JSON.stringify(r).slice(0, 150)}`);
  // The session just created holds a live stub process, so it must be listed —
  // a shape-only check would pass against a worker that always answers empty.
  assert(
    r.sessions.some((s) => s.id === sessionId),
    `created session ${sessionId} missing from alive listing: ${JSON.stringify(r.sessions).slice(0, 200)}`,
  );
});
await sessionSmoke("session-get", ["http:GET /api/agent-sessions/:param"], async () => {
  const r = await api("GET", `/api/agent-sessions/${sessionId}`);
  assert(JSON.stringify(r).includes("session"), "no session in response");
});
await sessionSmoke("session-message", ["http:POST /api/agent-sessions/:param/message"], async () => {
  await api("POST", `/api/agent-sessions/${sessionId}/message`, { content: "hello stub" });
});
await sessionSmoke("session-stream-ws", ["ws:/api/agent-sessions/:param/stream"], async () => {
  // Semantic assertion, not liveness: the stream replays the session history,
  // which after the session-message smoke must contain the stub agent's
  // "stub-reply". Error frames and unparseable frames fail immediately.
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}/api/agent-sessions/${sessionId}/stream`);
    const finish = (timer, act) => { clearTimeout(timer); try { ws.close(); } catch { /* closed */ } act(); };
    const timer = setTimeout(() => finish(timer, () => reject(new Error("stub-reply never appeared on the stream within 20s"))), 20_000);
    ws.onmessage = (ev) => {
      let frame;
      try { frame = JSON.parse(String(ev.data)); } catch {
        return finish(timer, () => reject(new Error(`unparseable WS frame: ${String(ev.data).slice(0, 120)}`)));
      }
      if (frame.error !== undefined) {
        return finish(timer, () => reject(new Error(`WS error frame: ${JSON.stringify(frame).slice(0, 150)}`)));
      }
      if (JSON.stringify(frame).includes("stub-reply")) return finish(timer, resolve);
      // Ready / other patches: keep listening until the reply or the timeout.
    };
    ws.onerror = () => finish(timer, () => reject(new Error("WS transport error")));
  });
});
// The only smoke that asks the worker's own port instead of the hub. The hub
// has no route of its own here: intent-brief distillation calls
// proxyToRemoteAuto directly, so there is nothing to drive through the public
// API, and adding a hub route only so this script could reach it would be
// production code written for a test. Asking the worker still answers the
// question this harness exists for — does a worker of THIS version serve the
// path — which is what the 404-vs-`since` policy is judged on; that the hub
// requests exactly this path over the tunnel is asserted in
// workflow-run-remote-routes.test.ts.
//
// Runs after the stream smoke, so the session holds a real user→assistant
// exchange to project. The route earns its place by what it leaves out — tool
// calls, tool results and thinking never cross the tunnel — so the shape
// assertion is the contract, not the presence of the text.
await sessionSmoke("session-brief-source", ["http:GET /api/agent-sessions/:param/brief-source"], async () => {
  // remote-<serverId>-<projectId>-<sessionId>, each a 36-char uuid.
  const bare = sessionId.slice(-36);
  const apiPath = `/api/agent-sessions/${bare}/brief-source`;
  const { status, json } = await request("GET", apiPath, undefined, `http://127.0.0.1:${WORKER_PORT}`);
  if (status >= 300) throw new HttpError("GET", apiPath, status, JSON.stringify(json)?.slice(0, 150));
  assert(Array.isArray(json?.messages), `no messages array: ${JSON.stringify(json).slice(0, 120)}`);
  const types = [...new Set(json.messages.map((m) => m.type))];
  assert(types.every((t) => t === "user" || t === "assistant"), `unprojected entry types: ${types.join(", ")}`);
  assert(JSON.stringify(json.messages).includes("hello stub"), "the sent user message is missing from the projection");
});
await sessionSmoke("session-history-window", ["http:GET /api/agent-sessions/:param/history-window"], async () => {
  const r = await api("GET", `/api/agent-sessions/${sessionId}/history-window?turns=2`);
  assert(Array.isArray(r.entries), `no history entries array: ${JSON.stringify(r).slice(0, 120)}`);
  assert(Number.isInteger(r.historyEpoch), `invalid history epoch: ${r.historyEpoch}`);
  assert(Number.isInteger(r.latestEntryIndex), `invalid latest entry index: ${r.latestEntryIndex}`);
  const expectsLegacyFallback = workerVersion !== null && versionOlderThan(
    workerVersion,
    sinceByKey.get("http:GET /api/agent-sessions/:param/history-window") ?? "0.0.0",
  );
  assert(
    expectsLegacyFallback ? r.legacyFallback === true : r.legacyFallback !== true,
    `unexpected history-window fallback for worker@${workerVersion ?? "local-bin"}: ${r.legacyFallback}`,
  );
});
await sessionSmoke("session-history-head", ["http:GET /api/agent-sessions/:param/history-head"], async () => {
  const r = await api("GET", `/api/agent-sessions/${sessionId}/history-head`);
  assert(Number.isInteger(r.historyEpoch), `invalid history epoch: ${r.historyEpoch}`);
  assert(Number.isInteger(r.latestEntryIndex), `invalid latest entry index: ${r.latestEntryIndex}`);
  assert(
    r.lastTurnEndEntryIndex === null || Number.isInteger(r.lastTurnEndEntryIndex),
    `invalid last turn-end entry index: ${r.lastTurnEndEntryIndex}`,
  );
  assert(typeof r.status === "string", `invalid session status: ${r.status}`);
});
await sessionSmoke("session-paste", ["http:POST /api/agent-sessions/:param/paste"], async () => {
  await api("POST", `/api/agent-sessions/${sessionId}/paste`, { content: "pasted-by-xver" });
});
// Non-image attachments land as a file on the agent's execution machine, so
// the assertion is the file itself — worker and server share this host under
// the harness, the same way the mkdir smoke checks the worker's filesystem.
// The hub never lets a missing worker route surface as a 404 here: both the
// handshake capability gate and a proxied 404 become 409 `worker_unsupported`,
// so re-raise that as the 404 it stands for and let the version-gap policy
// above judge it like any other additive capability.
await sessionSmoke("session-attachment", ["http:POST /api/agent-sessions/:param/attachment"], async () => {
  const apiPath = `/api/agent-sessions/${sessionId}/attachment`;
  const bytes = Buffer.from("attached-by-xver\n");
  const { status, json } = await request("POST", apiPath, {
    name: "xver-attachment.txt",
    mediaType: "text/plain",
    contentBase64: bytes.toString("base64"),
  });
  if (status === 409 && json?.errorCode === "worker_unsupported") {
    throw new HttpError("POST", apiPath, 404, "worker predates attachment upload");
  }
  if (status >= 300) throw new HttpError("POST", apiPath, status, JSON.stringify(json)?.slice(0, 150));
  assert(typeof json?.path === "string" && json.path.length > 0, `no attachment path: ${JSON.stringify(json).slice(0, 120)}`);
  assert(json.name === "xver-attachment.txt", `unexpected stored name: ${json.name}`);
  assert(json.size === bytes.length, `unexpected stored size: ${json.size}`);
  assert(readFileSync(json.path, "utf8") === bytes.toString(), "attachment bytes did not land on the worker");
  // Written outside both throwaway --data-dirs (tmpdir()/vibedeckx-attachments).
  rmSync(path.dirname(json.path), { recursive: true, force: true });
});
// The park-deadline controls. Both take a task id the worker never has to
// know: /keep only records a sanction (an unknown id is a harmless no-op) and
// /stop only writes a stop_task control frame down the CLI's stdin, which the
// PATH stub ignores. Driving them against a real background task would mean
// teaching the stub to fake one — the tunnel contract this harness checks is
// "does a worker of this version serve the path", and these calls answer it.
// Runs while the session still holds a live process: both routes 404 without
// one, which the version-gap policy would misread as an additive gap.
await sessionSmoke("session-background-task-controls", [
  "http:POST /api/agent-sessions/:param/background-tasks/:param/keep",
  "http:POST /api/agent-sessions/:param/background-tasks/:param/stop",
], async () => {
  const taskId = "xver-task-1";
  const kept = await api("POST", `/api/agent-sessions/${sessionId}/background-tasks/${taskId}/keep`, {});
  assert(kept?.success === true, `keep did not report success: ${JSON.stringify(kept).slice(0, 150)}`);
  const stopped = await api("POST", `/api/agent-sessions/${sessionId}/background-tasks/${taskId}/stop`, {});
  assert(stopped?.success === true, `stop did not report success: ${JSON.stringify(stopped).slice(0, 150)}`);
});
await sessionSmoke("session-title", ["http:PATCH /api/agent-sessions/:param/title"], async () => {
  await api("PATCH", `/api/agent-sessions/${sessionId}/title`, { title: "xver session" });
});
await sessionSmoke("session-favorite", ["http:PATCH /api/agent-sessions/:param/favorite"], async () => {
  await api("PATCH", `/api/agent-sessions/${sessionId}/favorite`, { favorited: true });
});
await sessionSmoke("session-restart", ["http:POST /api/agent-sessions/:param/restart"], async () => {
  await api("POST", `/api/agent-sessions/${sessionId}/restart`, {});
});
await sessionSmoke("session-stop", ["http:POST /api/agent-sessions/:param/stop"], async () => {
  await api("POST", `/api/agent-sessions/${sessionId}/stop`);
});
await sessionSmoke("session-delete", ["http:DELETE /api/agent-sessions/:param"], async () => {
  await api("DELETE", `/api/agent-sessions/${sessionId}`);
});

// --- prepared-session lifecycle (design §9.2), driven through the hub ---
// Runs after session-delete so the branch is free again, and each smoke
// removes whatever it created: the hub spawns a real stub agent per
// activation and every one of these holds a resident slot until deleted.
//
// The hub gates all four lifecycle routes on the worker advertising
// `prepare` and otherwise runs the legacy `/new` → `/message` →
// `discard-if-empty` sequence, which answers 2xx with `lifecycle.legacy`.
// That would read here as a silent pass, so re-raise it as the 404 it stands
// for and let the version-gap policy judge it like any other additive gap.
const assertLifecycleReachedWorker = (body, method, apiPath) => {
  if (body?.lifecycle?.legacy === true) {
    throw new HttpError(method, apiPath, 404, "worker predates the prepared-session lifecycle");
  }
};
const discard = async (id) => {
  if (id) await api("DELETE", `/api/agent-sessions/${id}`).catch(() => { /* best effort */ });
};

await smoke("session-prepare-activate", [
  "http:POST /api/path/agent-sessions/prepare",
  "http:POST /api/agent-sessions/:param/activate",
], async () => {
  const operationId = `xver-prepare-${randomUUID()}`;
  let preparedId;
  try {
    const prepared = await api("POST", `${P}/agent-sessions/prepare`, {
      operationId, branch: null, permissionMode: "edit", agentType: "claude-code",
    });
    // Read the id before the legacy check: the fallback really did create a
    // session on the worker, and the cleanup has to reach it.
    preparedId = prepared.lifecycle?.sessionId;
    assertLifecycleReachedWorker(prepared, "POST", "/api/path/agent-sessions/prepare");
    assert(prepared.kind === "prepared", `unexpected prepare kind: ${JSON.stringify(prepared).slice(0, 150)}`);
    assert(typeof preparedId === "string" && preparedId.startsWith("remote-"), `unexpected prepared id: ${preparedId}`);
    assert(prepared.lifecycle.state === "pending_first_turn", `unexpected prepared state: ${prepared.lifecycle.state}`);
    // The contract that makes prepare worth a route of its own: an identity
    // with no agent behind it. A pending row is not a session to the UI, so
    // it must not show up as alive on the worker.
    const alive = await api("GET", `${P}/agent-sessions/alive`);
    assert(
      !(alive.sessions ?? []).some((s) => s.id === preparedId),
      `pending session ${preparedId} is already alive on the worker`,
    );

    const activation = { activationKey: operationId, instruction: "hello prepared" };
    const activated = await api("POST", `/api/agent-sessions/${preparedId}/activate`, activation);
    assert(activated.kind === "activated", `unexpected activate kind: ${JSON.stringify(activated).slice(0, 150)}`);
    assert(activated.lifecycle?.state === "active", `unexpected activated state: ${activated.lifecycle?.state}`);
    assert(activated.session?.id === preparedId, `activation returned a different session: ${JSON.stringify(activated.session).slice(0, 150)}`);
    // Same key again replays the activation instead of sending a second turn.
    const replayed = await api("POST", `/api/agent-sessions/${preparedId}/activate`, activation);
    assert(replayed.kind === "replayed", `re-activation was not a replay: ${JSON.stringify(replayed).slice(0, 150)}`);
  } finally {
    await discard(preparedId);
  }
});

await smoke("session-cancel-preparation", ["http:DELETE /api/agent-sessions/:param/preparation"], async () => {
  const operationId = `xver-cancel-${randomUUID()}`;
  let cancelId;
  try {
    const prepared = await api("POST", `${P}/agent-sessions/prepare`, {
      operationId, branch: null, permissionMode: "edit", agentType: "claude-code",
    });
    cancelId = prepared.lifecycle?.sessionId;
    assertLifecycleReachedWorker(prepared, "POST", "/api/path/agent-sessions/prepare");
    const cancelled = await api("DELETE", `/api/agent-sessions/${cancelId}/preparation`, { reason: "cancelled" });
    assert(cancelled.kind === "cancelled", `unexpected cancel kind: ${JSON.stringify(cancelled).slice(0, 150)}`);
    assert(cancelled.lifecycle?.state === "expired", `cancelled row is not a tombstone: ${cancelled.lifecycle?.state}`);
    cancelId = undefined;
  } finally {
    await discard(cancelId);
  }
});

await smoke("session-start", ["http:POST /api/path/agent-sessions/start"], async () => {
  const body = {
    operationId: `xver-start-${randomUUID()}`, branch: null, permissionMode: "edit",
    agentType: "claude-code", instruction: "hello stub",
  };
  let startedId;
  try {
    const started = await api("POST", `${P}/agent-sessions/start`, body);
    startedId = started.session?.id ?? started.lifecycle?.sessionId;
    assertLifecycleReachedWorker(started, "POST", "/api/path/agent-sessions/start");
    assert(started.kind === "activated", `unexpected start kind: ${JSON.stringify(started).slice(0, 150)}`);
    assert(typeof startedId === "string" && startedId.startsWith("remote-"), `unexpected started id: ${startedId}`);
    // One operation, one session: a retried start must replay the same id
    // rather than spawn a second agent.
    const replayed = await api("POST", `${P}/agent-sessions/start`, body);
    assert(replayed.kind === "replayed", `retried start was not a replay: ${JSON.stringify(replayed).slice(0, 150)}`);
    assert(
      (replayed.session?.id ?? replayed.lifecycle?.sessionId) === startedId,
      `retried start produced a second session: ${JSON.stringify(replayed).slice(0, 150)}`,
    );
  } finally {
    await discard(startedId);
  }
});

await smoke("session-discard-if-empty", ["http:POST /api/agent-sessions/:param/discard-if-empty"], async () => {
  // The compensation for a first send that never landed: only an entry-less
  // session may go. Driven against a freshly created one, which is exactly
  // that state — no /message has been sent to it.
  let emptyId;
  try {
    const created = await api("POST", `${P}/agent-sessions/new`, { branch: null, permissionMode: "edit", agentType: "claude-code" });
    emptyId = created.session?.id ?? created.id;
    assert(typeof emptyId === "string" && emptyId.startsWith("remote-"), `unexpected session id: ${emptyId}`);
    const discarded = await api("POST", `/api/agent-sessions/${emptyId}/discard-if-empty`);
    assert(discarded?.discarded === true, `session was not discarded: ${JSON.stringify(discarded).slice(0, 150)}`);
    const after = await request("GET", `/api/agent-sessions/${emptyId}`);
    assert(after.status === 404, `discarded session still readable (status ${after.status})`);
    emptyId = undefined;
  } finally {
    await discard(emptyId);
  }
});

await smoke("workflow-list", ["http:GET /api/path/workflow-runs"], async () => {
  const r = await api("GET", `/api/workflow-runs?projectId=${project.id}&branch=main`);
  assert(Array.isArray(r.runs ?? r), "no runs array");
});

// ---------------------------------------------------------------------------
// 4. drop + reconnect
// ---------------------------------------------------------------------------

const killed = childEntry("worker");
process.kill(killed.child.pid, "SIGKILL");
killWorkerTree();
await poll("worker offline after kill", 30_000, async () => {
  const servers = await api("GET", "/api/remote-servers");
  return servers.find((s) => s.id === record.id)?.status === "offline" ? true : undefined;
});
startWorker();
await poll("worker back online", 180_000, online);
console.log("[xver] smoke reconnect: ok");

// ---------------------------------------------------------------------------
// 5. coverage accounting — the registry must be fully partitioned
// ---------------------------------------------------------------------------

// COVERED_BY pointers must be live: file present and marker found, otherwise
// the claim of CI coverage is dead and the run fails.
for (const [key, { file, marker }] of Object.entries(COVERED_BY)) {
  const full = path.join(REPO, file);
  if (!existsSync(full)) fail(`COVERED_BY ${key} → ${file}: file does not exist`);
  if (!readFileSync(full, "utf8").includes(marker)) fail(`COVERED_BY ${key} → ${file}: marker "${marker}" not found`);
}

const planned = new Set([...results.ok, ...results.missing, ...results.failed, ...Object.keys(EXEMPT), ...Object.keys(COVERED_BY)]);
const unplanned = registryKeys.filter((k) => !planned.has(k));
const phantom = [...planned].filter((k) => !registryKeys.includes(k));
if (unplanned.length > 0) fail(`registry capabilities with neither a smoke, a COVERED_BY test, nor an EXEMPT reason:\n${unplanned.join("\n")}`);
if (phantom.length > 0) fail(`coverage plan references keys not in the registry (stale plan):\n${phantom.join("\n")}`);

console.log(`[xver] coverage: ${results.ok.length} smoked ok, ${results.missing.length} missing on this version, ${Object.keys(COVERED_BY).length} covered by CI tests (validated), ${Object.keys(EXEMPT).length} exempt (reasons in script), ${results.failed.length} failed`);
if (results.missing.length > 0) {
  console.log(`[xver] missing on worker@${workerVersion ?? "local-bin"} (fix their \`since\` in the registry if unexpected):\n  ${results.missing.join("\n  ")}`);
}
if (results.failed.length > 0) fail(`capability smokes failed:\n${results.failed.join("\n")}`);

console.log(`[xver] PASS — server@branch is compatible with worker@${workerVersion ?? "local-bin"}`);
process.exit(0);
