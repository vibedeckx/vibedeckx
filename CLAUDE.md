# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Vibedeckx is an AI-powered app generator with project management. It's a pnpm monorepo with a Fastify backend (CLI tool) and a Next.js frontend that gets statically exported and bundled into the backend for distribution.

## Commands

```bash
# Development
pnpm dev              # Frontend dev server (port 3000)
pnpm dev:server       # Backend TypeScript watch mode
pnpm dev:all          # Both concurrently (backend on 5173, frontend on 3000)
pnpm dev:docs         # Public docs site (port 3002)

# Build
pnpm build            # Full production build (backend + frontend + copy)
pnpm build:main       # Backend only (tsc)
pnpm build:ui         # Frontend only (next build → static export)
pnpm build:docs       # Docs site only (static export → apps/docs/out)

# Run production
pnpm start            # node packages/vibedeckx/dist/bin.js

# Type checking
npx tsc --noEmit -p packages/vibedeckx/tsconfig.json    # Backend
cd apps/vibedeckx-ui && npx tsc --noEmit                 # Frontend

# Lint (frontend only)
pnpm --filter vibedeckx-ui lint

# Tests (vitest, colocated *.test.ts files in packages/vibedeckx/src/)
pnpm --filter vibedeckx test
```

## Monorepo Structure

- `packages/vibedeckx/` — Backend: Fastify server + CLI (`@stricli/core`), published as npm package
- `packages/vibedeckx-ui-dist/` — Template for the `@vibedeckx/ui-dist` npm package (UI static assets, populated at release time from `apps/vibedeckx-ui/out`)
- `apps/vibedeckx-ui/` — Frontend: Next.js 16 with React 19, static export (`output: "export"`)
- `apps/docs/` — Public user docs (Fumadocs on Next.js, static export), deployed independently to `docs.vibedeckx.dev` by `.github/workflows/docs.yml`; not part of `pnpm build` or the npm package
- Package manager: **pnpm** with workspaces (`pnpm-workspace.yaml`)

## Architecture

### Backend (`packages/vibedeckx/src/`)

**Server** (`server.ts`): Fastify with CORS, Clerk auth (`--auth`), WebSocket support, and static file serving of the bundled UI. `VIBEDECKX_API_KEY` is the operator secret for `/api/admin/*` only — it gates no other route and confers no identity, so `requireAuth`/WS/SSE never consult it. Every admin route must call `isOperatorRequest` (`admin-auth.ts`), which compares the key itself: the `onRequest` gate matches the raw URL and a percent-encoded path slips past it. UI assets resolve via `ui-root.ts` in priority order: `--ui-dir`/`VIBEDECKX_UI_DIR` → baked `dist/ui` (Docker/platform archives, monorepo dev) → installed `@vibedeckx/ui-dist` → `~/.vibedeckx/ui/<version>` cache → one-time npm download of `@vibedeckx/ui-dist@<version>` (lockstep version). The npm platform packages (`@vibedeckx/<platform>`) ship without `dist/ui` and sourcemaps so remote-worker installs stay small; a missing UI degrades to API-only mode (`--no-ui` forces it; reverse-connect workers always run API-only). The cross-remote MCP gateway (letting an agent on one remote diagnose another) requires `VIBEDECKX_PUBLIC_URL` — the SaaS server's publicly reachable base URL (e.g. `https://app.example.com`). Without it no session-scoped token is minted and no `--mcp-config` is injected, so the feature stays off. Reach is two-layered: each machine's `cross_remote_access` tier (off/read/exec) is the ceiling, and a per-session allowlist in `agent_session_remote_grants` — set from the composer's + menu, "Allow remote access" — is what the agent may actually touch. The gateway re-reads it on every call (`resolveTarget` / `listAccessibleRemotes` in `cross-remote-access.ts`), so grants and revocations take effect without restarting the agent. `canReachRemote` is deliberately tier-only: it also serves the user's own artifact reads, which a revoked grant must not break. Design: `docs/cross-remote-session-grants-design.md`.

**Preview links** (`preview/`): the Browser tab opens a dev server on a linked machine at its own origin `<slug>.<preview-host>` in a new tab. Preview hosts are dispatched in the `serverFactory` before Fastify routing (never same-origin, never inside the app's router/hooks/Clerk); traffic goes over the tunnel (`http_request{port}`/`ws_open{port}`, capability `passthrough:preview-proxy`) or to `127.0.0.1` in solo mode. Configured by `--preview-host`/`VIBEDECKX_PREVIEW_HOST`; under `--auth` with no value the feature is off. Auth is a one-time ticket → signed `HttpOnly` cookie per preview host. Design: `docs/preview-links-design.md`.

**Storage** (`storage/`): SQLite via `better-sqlite3` with WAL mode. Database at `~/.vibedeckx/data.sqlite`. Schema auto-created on startup. `Storage` interface in `types.ts`, implementation in `sqlite.ts`. Entities: projects, workspaces, workspace_checkouts, executors (scoped to a workspace via `workspace_id`), executor_processes, agent_sessions, tasks.

**Agent Session Manager** (`agent-session-manager.ts`): Core of the app. Spawns Claude Code as a child process with `--permission-mode` flag. Each `RunningSession` tracks the process, a `MessageStore` (patches + entries), and a set of WebSocket subscribers. Detects native `claude` binary or falls back to `npx`. Max one active session per branch.

**Conversation Patch System** (`conversation-patch.ts`): Uses RFC 6902 JSON Patch operations to stream message updates over WebSocket. Patch types: `ENTRY` (add/update message), `STATUS` (session status change), `READY`, `FINISHED`. Frontend applies patches with Immer's `produce()`.

**Process Manager** (`process-manager.ts`): Spawns executor processes with PTY support (`node-pty`), manages stdout/stderr streaming.

**Remote Proxy** (`utils/remote-proxy.ts`, `reverse-connect-manager.ts`): All remote traffic rides the reverse-connect tunnel — workers dial out via `vibedeckx connect` with a connect token; there is no direct-URL (outbound) mode. `proxyToRemoteAuto(serverId, method, path, body, opts)` sends HTTP over the tunnel (network_error result when the worker is disconnected); WebSocket streams use virtual channels on the same tunnel. Remote sessions/executors use `remote-` prefix in IDs. Project config stored on the server, execution happens on the worker.

**Plugin** (`plugins/shared-services.ts`): Fastify plugin that decorates the instance with `storage`, `processManager`, `agentSessionManager`, `remoteExecutorMap`, `remoteSessionMap`.

### Frontend (`apps/vibedeckx-ui/`)

**API layer** (`lib/api.ts`): Central `api` object with all REST calls. Auto-detects dev mode (port 3000 → proxy to backend at 5173) vs production (relative paths). Also contains all shared TypeScript interfaces used by components.

**Agent session hook** (`hooks/use-agent-session.ts`): Core hook managing WebSocket connection, JSON Patch application via Immer, auto-reconnection with exponential backoff, and history replay on reconnect.

**Tool UIs** (`components/agent/`): `agent-message.tsx` renders tool-specific UIs for Claude Code tools (Bash, Edit, Glob, Grep, etc.). Interactive tools like `AskUserQuestion` and `ExitPlanMode` use `AgentConversationContext` to call `sendMessage`. The `messageIndex` check determines if a tool_use has been responded to (next message is user type).

**Permission mode switching**: Plan mode → Edit mode triggered by `ExitPlanMode` tool. Calls `/api/agent-sessions/:id/exit-plan-mode`. Message history preserved, only streaming state resets.

**UI framework**: Tailwind CSS v4, shadcn/ui components (`components/ui/`), Radix primitives, Lucide icons.

### Key Patterns

- Backend uses ESM (`"type": "module"`) with NodeNext module resolution — all local imports need `.js` extensions
- Frontend path alias: `@/*` maps to project root
- WebSocket messages are typed as `AgentWsMessage`: `{ JsonPatch }`, `{ Ready }`, `{ finished }`, `{ error }`, `{ taskCompleted }`
- `EntryIndexProvider` generates monotonic indices for message ordering
- Git worktree support: `resolveWorktreePath()` in `utils/worktree-paths.ts` resolves paths relative to project or parent directory
- Agent CLI protocol knowledge (stream-json / Codex JSON-RPC shapes, CLI flags, binary detection) lives in `packages/vibedeckx/src/protocol/` — providers and process-manager consume it; never re-implement parsing or arg-building inline. Offline contract tests validate recorded fixtures against the zod schemas there.

### Reverse-Connect Tunnel Contract (server↔worker compat)

Workers run on user machines at arbitrarily old versions while the server deploys continuously, so the tunnel contract is **additive-only** (full design: `docs/server-worker-compat-design.md`):

- Every server→worker call — a `proxyToRemoteAuto` route or an `openVirtualChannel` path — must have an entry in `src/reverse-connect-capabilities.ts`. `reverse-connect-capabilities.test.ts` enforces this in both directions (unregistered call site / stale entry) and snapshots the registry; a snapshot diff is a tunnel-contract change and the PR must state whether it is additive or breaking.
- Adding routes/channels/frame fields is fine: old workers 404 or ignore them, and the **calling server code must degrade gracefully** (check `remote_servers.worker_capabilities`, tolerate 404s). Renaming, removing, or changing semantics is breaking: keep old and new side by side through a deprecation window, then bump `MIN_WORKER_VERSION` in `constants.ts`.
- Workers report `version`/`capabilities` in both handshake frames (`status` and `machine_auth` — the latter is the reliable carrier); the hub persists them on `remote_servers`.
- Tools: `node scripts/classify-diff.mjs` buckets a diff by server/worker impact; `node scripts/cross-version-e2e.mjs <version>` smokes the branch server against a published worker (CI: `worker-compat.yml`). The `/compat-check` skill runs the whole local pre-CI flow and reports which branch of the §6.5 decision flow applies.

### Public Docs (`apps/docs/`)

- Two doc trees, don't mix them: repo-root `docs/` is **internal** (design docs, security notes, runbooks) and is never published; `apps/docs/content/docs/` is the **public** user documentation.
- When a change alters user-visible behavior — CLI commands/flags, settings, the permission or access model, setup steps — update the matching page in `apps/docs/content/docs/` in the same change. Only document what has shipped to users.
- The directory tree is the URL structure; `meta.json` orders the sidebar. Pages are also served as Markdown at `/llms.mdx/<slug>/content.md` plus `/llms.txt` and `/llms-full.txt`.

### Default Ports

- Frontend dev: **3000**
- Docs dev: **3002**
- Backend dev: **5173**
- Production: **3000** (configurable via `--port`)
