/**
 * Registry of every worker-side capability the hub calls over the reverse-
 * connect tunnel — the application-layer half of the tunnel contract
 * (docs/server-worker-compat-design.md §3.1). The frame envelope alone can't
 * express compatibility: adding a proxied route changes no frame schema, yet
 * an old worker 404s on it.
 *
 * Keys:
 *   "http:<METHOD> <path>"  — HTTP request tunneled to the worker's Fastify API
 *   "ws:<path>"             — virtual WebSocket channel path
 *   "passthrough:<name>"    — raw tunnel use with caller-supplied path/port
 *
 * Path normalization (mirrored by the reconciliation test in
 * reverse-connect-capabilities.test.ts): template `${...}` segments become
 * `:param`; everything from the first `?` is dropped (query strings are not
 * part of route identity).
 *
 * Rules:
 * - Adding an entry is additive: old workers 404 the new route, so the calling
 *   server code must degrade (capability check / 404 tolerance) until the
 *   fleet catches up. Set `since` to the version that ships the worker route.
 * - Renaming/removing an entry is a breaking tunnel change: keep old and new
 *   side by side through a deprecation window, then bump MIN_WORKER_VERSION.
 *
 * Workers report `Object.keys` of this registry in their handshake frames, so
 * the hub can tell which routes a connected worker actually serves.
 */

export interface WorkerCapability {
  /**
   * Package version whose worker first served this. "0.2.0" = baseline: the
   * oldest release that speaks reverse-connect at all (0.1.x cannot connect),
   * verified by the cross-version e2e. The e2e tolerates a 404 from a worker
   * only when its version predates the capability's `since`.
   */
  since: string;
  summary: string;
}

export const WORKER_CAPABILITIES: Record<string, WorkerCapability> = {
  // --- Agent sessions ---
  "http:GET /api/path/agent-sessions": { since: "0.2.0", summary: "会话列表(按路径)" },
  // Additive: a worker below 0.3.22 404s it and the hub answers
  // `complete: false`, whereupon the UI falls back to the per-branch listing
  // above — i.e. exactly the behavior it had before this route existed.
  "http:GET /api/path/agent-sessions/alive": { since: "0.3.22", summary: "存活会话列表(全分支)" },
  "http:POST /api/path/agent-sessions": { since: "0.2.0", summary: "创建会话" },
  "http:POST /api/path/agent-sessions/new": { since: "0.2.0", summary: "创建会话(指定 ID)" },
  // Prepared-session lifecycle (docs/superpowers/specs/2026-08-31-prepared-
  // agent-session-lifecycle-design.md §9.2). Additive and explicitly gated:
  // the hub checks for the `prepare` key before using any of the four and
  // otherwise falls back to `/new` → `/message` → `discard-if-empty`.
  "http:POST /api/path/agent-sessions/prepare": { since: "0.3.33", summary: "预备会话身份(不 spawn)" },
  "http:POST /api/path/agent-sessions/start": { since: "0.3.33", summary: "预备+激活会话(单次首发)" },
  "http:POST /api/agent-sessions/:param/activate": { since: "0.3.33", summary: "激活预备会话(首条指令,幂等)" },
  "http:DELETE /api/agent-sessions/:param/preparation": { since: "0.3.33", summary: "取消预备会话(写 tombstone)" },
  "http:GET /api/agent-sessions/:param": { since: "0.2.0", summary: "读会话详情/对话" },
  "http:GET /api/agent-sessions/:param/history-window": { since: "0.3.18", summary: "按 turn 边界读取会话窗口" },
  "http:GET /api/agent-sessions/:param/history-head": { since: "0.3.18", summary: "读取会话历史游标" },
  // Additive: a worker below 0.3.6 404s it and the hub's intent-brief
  // distillation degrades to the deterministic excerpt (tier 2).
  "http:GET /api/agent-sessions/:param/brief-source": { since: "0.3.6", summary: "读会话对话(仅蒸馏用文本)" },
  "http:POST /api/agent-sessions/:param/message": { since: "0.2.0", summary: "发消息给会话" },
  // Additive: older workers return 404 and the hub leaves the empty session
  // intact; no unconditional-delete fallback is safe under a concurrent send.
  "http:POST /api/agent-sessions/:param/discard-if-empty": { since: "0.3.33", summary: "仅在空会话时删除" },
  "http:POST /api/agent-sessions/:param/paste": { since: "0.2.0", summary: "粘贴图片/长文本" },
  // Additive: the hub checks this key (and treats a 404 the same way) before
  // uploading, answering `worker_unsupported` so the UI can tell the user to
  // update the worker instead of silently sending a message without the file.
  "http:POST /api/agent-sessions/:param/attachment": { since: "0.3.37", summary: "非图片附件落临时文件" },
  "http:POST /api/agent-sessions/:param/stop": { since: "0.2.0", summary: "停止会话 turn" },
  "http:POST /api/agent-sessions/:param/restart": { since: "0.2.0", summary: "重启会话进程" },
  "http:POST /api/agent-sessions/:param/agent-type": { since: "0.2.0", summary: "切换 agent 类型" },
  "http:POST /api/agent-sessions/:param/model": { since: "0.2.0", summary: "切换会话模型" },
  // Additive: an older worker 404s it and the hub answers the static
  // MODEL_SUGGESTIONS — exactly the picker the UI had before this route.
  "http:GET /api/agent-providers/:param/models": { since: "0.3.61", summary: "本机 CLI 可用模型列表(fx/claude/codex)" },
  // Additive: an older worker 404s it, and the UI degrades by hiding the
  // "keep running" button — that worker has no park deadline to defuse.
  "http:POST /api/agent-sessions/:param/background-tasks/:param/keep": { since: "0.3.28", summary: "为后台任务背书,免于超时收尾" },
  // Additive alongside /keep, and degrades the same way: an older worker 404s
  // and the UI hides the button.
  "http:POST /api/agent-sessions/:param/background-tasks/:param/stop": { since: "0.3.28", summary: "停止单个后台任务" },
  "http:POST /api/path/agent-sessions/:param/branch": { since: "0.2.0", summary: "从历史分叉会话" },
  "http:POST /api/agent-sessions/:param/switch-mode": { since: "0.2.0", summary: "权限模式切换" },
  "http:POST /api/agent-sessions/:param/accept-plan": { since: "0.2.0", summary: "接受计划(退出 plan 模式)" },
  "http:POST /api/agent-sessions/:param/approve": { since: "0.2.0", summary: "工具审批决定" },
  "http:DELETE /api/agent-sessions/:param": { since: "0.2.0", summary: "删除会话" },
  "http:PATCH /api/agent-sessions/:param/title": { since: "0.2.0", summary: "改会话标题" },
  "http:PATCH /api/agent-sessions/:param/favorite": { since: "0.2.0", summary: "收藏会话" },
  "ws:/api/agent-sessions/:param/stream": { since: "0.2.0", summary: "会话消息流(JSON Patch)" },

  // --- Executors / processes / terminals ---
  "http:POST /api/path/execute": { since: "0.2.0", summary: "启动 executor 进程" },
  "http:POST /api/executor-processes/:param/stop": { since: "0.2.0", summary: "停止 executor 进程" },
  "http:GET /api/executor-processes/running": { since: "0.2.0", summary: "运行中进程列表" },
  "http:POST /api/path/terminals": { since: "0.2.0", summary: "开终端" },
  "http:POST /api/path/terminals/:param/send": { since: "0.2.0", summary: "终端输入" },
  "ws:/api/executor-processes/:param/logs": { since: "0.2.0", summary: "进程日志流" },

  // --- Workflow runs ---
  // Empirically bisected via cross-version e2e: 0.2.4 → 404, 0.2.5 → serves.
  "http:POST /api/path/workflow-runs": { since: "0.2.5", summary: "创建 workflow run" },
  // Both additive, checked as a pair (TWO_PHASE_REVIEW_CAPABILITIES in
  // workflow-run-routes.ts): a worker missing either gets the original
  // single-shot create — the hub distills inline and the submit blocks on it,
  // exactly the pre-two-phase behavior.
  "http:POST /api/path/workflow-runs/prepare": { since: "0.3.30", summary: "两段式 review:准备(占位 run + reviewer session)" },
  "http:POST /api/path/workflow-runs/:param/activate": { since: "0.3.30", summary: "两段式 review:激活(投递 reviewer 首条消息)" },
  "http:GET /api/path/workflow-runs": { since: "0.2.5", summary: "workflow run 列表" },
  "http:GET /api/path/workflow-runs/reviewer-candidate": { since: "0.2.5", summary: "reviewer 候选查询" },
  "http:GET /api/workflow-runs/:param": { since: "0.2.5", summary: "读 workflow run" },
  "http:POST /api/workflow-runs/:param/gate": { since: "0.2.5", summary: "workflow 用户闸门决定" },
  "http:POST /api/workflow-runs/:param/cancel": { since: "0.2.5", summary: "取消 workflow run" },
  // Repeat-until-done loop. Gated explicitly by the hub (REPEAT_LOOP_CAPABILITY
  // in workflow-run-routes.ts): a worker without it gets a 409, never a probe.
  // The loop's pause / resume ride the existing gate route as new `action`
  // values — only a worker that has this route can have a loop to act on.
  "http:POST /api/path/workflow-loops": { since: "0.3.42", summary: "发起 repeat-until-done 循环(引擎在 worker,逐迭代新建 session)" },
  // Additive. Doubles as the marker of every loop-presets cut-two feature
  // shipped in the same worker release (LOOP_V2_CAPABILITY below): the hub
  // 409s a `handoff: true` start and a schedule on a worker without it.
  "http:POST /api/path/workflow-runs/:param/schedule-resume": { since: "0.3.55", summary: "循环闸门定时继续" },
  // Additive; ships with the list route's `awaitingDismissal` field.
  "http:POST /api/workflow-runs/:param/dismiss": { since: "0.3.57", summary: "关闭已完成循环的卡片" },

  // --- Git / worktrees / diff ---
  // Response gained `gitError` (additive): a worker whose Git cannot read the
  // repository marks its root-only fallback list; the hub refuses to reconcile
  // against a marked list. Older workers omit it and the hub cannot tell.
  "http:GET /api/path/worktrees": { since: "0.2.0", summary: "worktree 列表/状态" },
  "http:POST /api/path/worktrees": { since: "0.2.0", summary: "建 worktree" },
  "http:DELETE /api/path/worktrees": { since: "0.2.0", summary: "删 worktree" },
  // Additive: a worker below 0.3.13 404s it and the hub answers 501 with an
  // "update the worker" message instead of proxying the failure through.
  "http:POST /api/path/worktrees/anchor": { since: "0.3.13", summary: "重锚主工作区分支" },
  // Additive: a worker below 0.3.21 404s it and the hub answers 501 with an
  // "update the worker" message. Deliberately not folded into /anchor, whose
  // live-branch guard would reject the very case this serves.
  "http:POST /api/path/worktrees/anchor-branch": { since: "0.3.21", summary: "改主工作区锚点到指定分支" },
  "http:GET /api/path/branches": { since: "0.2.0", summary: "分支列表" },
  "http:GET /api/path/branches/activity": { since: "0.2.0", summary: "分支活动概览" },
  "http:POST /api/path/branches/merge-status": { since: "0.2.0", summary: "分支合并状态检测" },
  "http:GET /api/path/diff": { since: "0.2.0", summary: "工作区/分支 diff" },
  "http:GET /api/path/commits": { since: "0.2.0", summary: "提交列表" },

  // --- Files ---
  "http:GET /api/browse": { since: "0.2.0", summary: "浏览远端目录(server 管理页)" },
  "http:POST /api/mkdir": { since: "0.2.0", summary: "远端建目录" },
  "http:GET /api/path/browse": { since: "0.2.0", summary: "浏览项目目录" },
  "http:GET /api/path/list-files": { since: "0.2.0", summary: "文件树列举" },
  "http:GET /api/path/file-content": { since: "0.2.0", summary: "读文件内容" },
  "http:GET /api/path/symbol-search": { since: "0.2.0", summary: "符号搜索" },
  "http:GET /api/path/file-download": { since: "0.2.0", summary: "文件下载(可二进制)" },
  "http:POST /api/path/upload": { since: "0.2.0", summary: "文件上传" },
  "http:DELETE /api/path/delete": { since: "0.2.0", summary: "删除文件" },

  // --- Session retention (docs/plans/2026-08-08-session-retention.md §3) ---
  // Both additive. A worker below 0.3.14 404s them; the hub reports the worker
  // as "needs upgrade" in the retention settings UI and — critically — the
  // reconciliation pass treats a 404 exactly like an offline worker and cleans
  // NOTHING, so an old worker can never look like it deleted its sessions.
  "http:PUT /api/settings/session-retention/apply": { since: "0.3.14", summary: "下发会话保留天数" },
  "http:GET /api/path/session-ids": { since: "0.3.14", summary: "会话 id 全量清单(对账用)" },
  // Hub-computed hold set (schedules proposed from the session) that keeps a
  // session out of the worker's own retention sweep — retention-holds.ts.
  "http:PUT /api/path/retention-holds/:param": { since: "0.3.45", summary: "下发会话保留锁(防保留期清理)" },
  "http:GET /api/path/retention-holds": { since: "0.3.45", summary: "列出持有保留锁的会话(释放过期锁)" },

  // Resident agent process limit downlink (agent-process-downlink.ts). Reuses
  // the operator PUT that has existed since the resident pool shipped, so no
  // worker release is needed; the worker skips onward fan-out by process mode.
  "http:PUT /api/settings/agent-processes": { since: "0.1.30", summary: "下发常驻 agent 进程上限" },

  // --- Search / notifications / cross-remote ---
  "http:GET /api/path/search-catalog": { since: "0.2.0", summary: "搜索目录快照" },
  // Project Chat content search: substring scan of one project's transcripts.
  // An older worker 404s; the hub tool reports that machine as unsearchable.
  "http:POST /api/path/session-content-search": { since: "0.3.64", summary: "Project Chat:按正文搜索项目会话" },
  // Empirically probed: 0.2.15 → 404, 0.2.16 → 400 (route exists).
  "http:POST /api/notification-outbox/query": { since: "0.2.16", summary: "拉取 worker 通知 outbox" },
  "http:POST /api/path/cross-remote/exec": { since: "0.2.0", summary: "跨远程网关:执行命令" },
  "http:POST /api/path/cross-remote/read-file": { since: "0.2.0", summary: "跨远程网关:读文件" },
  "http:POST /api/path/cross-remote/list-dir": { since: "0.2.0", summary: "跨远程网关:列目录" },
  "http:POST /api/path/cross-remote/stat": { since: "0.2.0", summary: "跨远程网关:stat" },
  "http:POST /api/path/cross-remote/process-list": { since: "0.2.0", summary: "跨远程网关:进程列表" },
  "http:POST /api/path/cross-remote/mcp/open": { since: "0.3.26", summary: "跨远程网关:打开 MCP 会话" },
  "http:POST /api/path/cross-remote/mcp/list-tools": { since: "0.3.26", summary: "跨远程网关:MCP 工具列表" },
  "http:POST /api/path/cross-remote/mcp/call": { since: "0.3.26", summary: "跨远程网关:调用 MCP 工具" },
  "http:POST /api/path/cross-remote/mcp/ping": { since: "0.3.26", summary: "跨远程网关:MCP 心跳" },
  "http:POST /api/path/cross-remote/mcp/close": { since: "0.3.26", summary: "跨远程网关:关闭 MCP 会话" },

  // --- Agent CLI login (.dev/agent-login-design.md §3.3, P1) ---
  // Additive and explicitly gated: the hub checks AGENT_AUTH_CAPABILITY on the
  // machine before starting a flow and otherwise answers `worker_unsupported`.
  // Old workers never put `auth` on an error entry, so their UI shows the
  // plain text hint and never asks — no terminal fallback by design. These
  // routes are registered only on a `vibedeckx connect` worker.
  "http:POST /api/agent-auth/:param/flows": { since: "0.3.63", summary: "agent 登录:在 PTY 中启动登录 flow" },
  "http:POST /api/agent-auth/flows/:param/input": { since: "0.3.63", summary: "agent 登录:结构化步骤输入(ask_text 写 stdin / loopback_paste 校验后对本机回调发一次 GET)" },
  "http:DELETE /api/agent-auth/flows/:param": { since: "0.3.63", summary: "agent 登录:取消 flow(杀进程树)" },
  "ws:/api/agent-auth/flows/:param": { since: "0.3.63", summary: "agent 登录:flow 事件+PTY 字节(首次订阅补发)" },

  // --- Agent CLI install (.dev/agent-install-design.md §3.2, P1) ---
  // Additive and explicitly gated: the hub checks AGENT_INSTALL_CAPABILITY
  // before asking. Old workers never put `install` on an error entry, so
  // their UI shows the plain text and never asks.
  "http:GET /api/agent-install/:param": { since: "0.3.63", summary: "agent 安装:本机是否已装、版本、本机可用的安装方式(装好后带登录状态)" },
  // P2: running an install from the card. Gated separately on
  // AGENT_INSTALL_RUN_CAPABILITY, so a worker with only the status route
  // keeps the manual card (command, Copy, Check again).
  "http:POST /api/agent-install/:param/flows": { since: "0.3.63", summary: "agent 安装:按 method id 在 PTY 中运行规格里写死的安装命令" },
  "http:DELETE /api/agent-install/flows/:param": { since: "0.3.63", summary: "agent 安装:取消安装 flow(杀进程树)" },
  "ws:/api/agent-install/flows/:param": { since: "0.3.63", summary: "agent 安装:安装输出+结果(首次订阅补发)" },
  // Native first: the card's "Run with npx instead", stored on the worker.
  // Gated on AGENT_INSTALL_NPX_CAPABILITY; a worker without it still falls
  // back to npx on its own, so its card never needs to offer it.
  "http:PUT /api/agent-install/:param/npx": { since: "0.3.63", summary: "agent 安装:用户选择不装原生、改用 npx 运行(存于 worker,按 agent)" },

  // --- Raw passthrough ---
  // Preview links (docs/preview-links-design.md) forward caller-supplied
  // paths and ports through the tunnel; the path set is unbounded by design,
  // so it registers as one passthrough capability instead of per-route
  // entries. Workers serving it honour `encoding: "base64"` request bodies,
  // answer binary bodies as base64 on the `port` branch, leave redirects to
  // the browser, and open `ws_open{port}` channels against a local dev
  // server. The mint route refuses a worker without it (no same-origin
  // fallback exists any more); `passthrough:browser-proxy` was removed with
  // its only call site.
  "passthrough:preview-proxy": { since: "0.3.57", summary: "预览链接透传(任意 path+port，二进制体，WS 指定端口)" },
};

/**
 * Loop-presets design §4.3/§6: a worker serving schedule-resume also parses
 * `handoff` on a loop start. Gate on the value being true, never on presence.
 */
export const LOOP_V2_CAPABILITY = "http:POST /api/path/workflow-runs/:param/schedule-resume";

/**
 * Feature-level capability markers a worker reports next to the per-route
 * keys — one name for a feature that spans several routes and a channel.
 * Not tunnel call sites, so they live outside the registry the
 * reconciliation test checks.
 */
export const AGENT_AUTH_CAPABILITY = "agent-auth:v1";
export const AGENT_INSTALL_CAPABILITY = "agent-install:v1";
/** The worker can run an install from the card (start/cancel/stream), not just report status. */
export const AGENT_INSTALL_RUN_CAPABILITY = "http:POST /api/agent-install/:param/flows";
/** The worker keeps the user's npx choice and no longer falls back to npx unasked. */
export const AGENT_INSTALL_NPX_CAPABILITY = "http:PUT /api/agent-install/:param/npx";
/**
 * The worker acts on `upgrade_policy` frames: it stages, waits for idle,
 * activates and rolls back on its own (.dev/worker-auto-upgrade-design.md §9).
 * The hub sends `upgrade_policy` only to workers reporting it. Not reported
 * yet: the worker-side reconcile loop (auto-upgrade task 5) adds it to
 * WORKER_FEATURE_CAPABILITIES when it ships, so no worker claims an ability
 * it does not have.
 */
export const SELF_UPGRADE_CAPABILITY = "self-upgrade:v1";
export const WORKER_FEATURE_CAPABILITIES: readonly string[] = [AGENT_AUTH_CAPABILITY, AGENT_INSTALL_CAPABILITY];

export const WORKER_CAPABILITY_KEYS = [...Object.keys(WORKER_CAPABILITIES), ...WORKER_FEATURE_CAPABILITIES];

/**
 * Control-channel frames and frame fields added on top of the original
 * tunnel envelope — the frame-level half of the contract the route registry
 * above cannot express. Same rules: adding is additive (an old peer ignores an
 * unknown frame type or field, so the sender must not depend on it being
 * understood); renaming or removing one is breaking. Snapshotted by
 * reverse-connect-capabilities.test.ts.
 *
 * Keys: "frame:<direction> <type>" or "field:<type>.<field>".
 */
export const CONTROL_FRAME_CONTRACT: Record<string, WorkerCapability> = {
  "field:status.version": { since: "0.3.3", summary: "worker 版本上报(握手)" },
  "field:status.capabilities": { since: "0.3.3", summary: "worker 能力上报(握手)" },
  "field:machine_auth.version": { since: "0.3.3", summary: "worker 版本上报(可靠载体)" },
  "field:machine_auth.capabilities": { since: "0.3.3", summary: "worker 能力上报(可靠载体)" },
  // Worker auto-upgrade (.dev/worker-auto-upgrade-design.md §3.1-§3.2, §9).
  // Additive: a hub predating them drops the fields and logs a re-sent status
  // frame; a worker predating `upgrade_policy` ignores the frame, and the hub
  // only sends it to workers reporting SELF_UPGRADE_CAPABILITY anyway.
  "field:status.installMode": { since: "0.3.66", summary: "安装方式上报(native-service/docker/manual)" },
  "field:status.upgrade": { since: "0.3.66", summary: "升级状态上报;握手后状态变化时重发 status 帧" },
  "field:machine_auth.installMode": { since: "0.3.66", summary: "安装方式上报(可靠载体)" },
  "field:machine_auth.upgrade": { since: "0.3.66", summary: "升级状态上报(可靠载体)" },
  "frame:hub->worker upgrade_policy": { since: "0.3.66", summary: "下发期望升级状态(目标版本/是否允许/用户操作)" },
};
