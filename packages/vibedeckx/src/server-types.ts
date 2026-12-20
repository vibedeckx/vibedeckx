import type { Storage } from "./storage/types.js";
import type { EventFanout } from "./event-fanout.js";
import type { ProcessManager } from "./process-manager.js";
import type { AgentSessionManager } from "./agent-session-manager.js";
import type { AgentSessionLifecycleService } from "./agent-session-lifecycle.js";
import type { ChatSessionManager } from "./chat-session-manager.js";
import type { ProjectChatManager } from "./project-chat-manager.js";
import type { EventBus } from "./event-bus.js";
import type { ProxyManager } from "./utils/proxy-manager.js";
import type { RemotePatchCache } from "./remote-patch-cache.js";
import type { ReverseConnectManager } from "./reverse-connect-manager.js";
import type { WorkerUpgradeDispatcher } from "./worker-upgrade-dispatcher.js";
import type { PreviewHostConfig } from "./preview/preview-host.js";
import type { PreviewAuth } from "./preview/preview-auth.js";
import type { RemoteExecutorStarts } from "./remote-executor-starts.js";
import type { RemoteExecutorMonitor } from "./remote-executor-monitor.js";
import type { SchedulerService } from "./scheduler.js";
import type { NotificationService } from "./notification-service.js";
import type { RemoteNotificationSync } from "./remote-notification-sync.js";
import type { SessionRetentionSweeper } from "./session-retention.js";
import type { RetentionHoldSync } from "./retention-holds.js";
import type { RemoteSessionReconciler } from "./remote-session-reconcile-service.js";
import type { RemoteLivenessTracker } from "./remote-liveness-reconcile.js";
import type { RemoteMcpSessionManager } from "./remote-mcp-session-manager.js";

export interface RemoteExecutorInfo {
  remoteServerId: string;
  remoteProcessId: string;
  executorId: string;
  projectId?: string;
  branch?: string | null;
  /** Set to true after executor:stopped has been emitted to prevent double emission */
  stoppedEmitted?: boolean;
}

export interface RemoteSessionInfo {
  remoteServerId: string;
  remoteSessionId: string;
  branch?: string | null;
}

/** Preview links (docs/preview-links-design.md): host config + ticket/cookie authority. */
export interface PreviewLinkService {
  config: PreviewHostConfig;
  auth: PreviewAuth;
}

declare module "fastify" {
  interface FastifyInstance {
    storage: Storage;
    processManager: ProcessManager;
    agentSessionManager: AgentSessionManager;
    chatSessionManager: ChatSessionManager;
    projectChatManager: ProjectChatManager;
    remoteExecutorMap: Map<string, RemoteExecutorInfo>;
    remoteExecutorMonitor: RemoteExecutorMonitor;
    /** Shared idempotent remote-executor starter (one pending map per hub). */
    remoteExecutorStarts: RemoteExecutorStarts;
    remoteSessionMap: Map<string, RemoteSessionInfo>;
    eventBus: EventBus;
    proxyManager: ProxyManager;
    remotePatchCache: RemotePatchCache;
    /** Last alive answer served per remote project — the baseline the tunnel-restore liveness reconcile diffs against. */
    remoteLiveness: RemoteLivenessTracker;
    reverseConnectManager: ReverseConnectManager;
    /** Hub side of worker auto-upgrade: computes and sends `upgrade_policy` frames. */
    workerUpgrades: WorkerUpgradeDispatcher;
    /** Routes GlobalEvents to `/api/events` SSE connections; decorated by event-routes.ts. */
    eventFanout: EventFanout;
    authEnabled: boolean;
    /** `remote_servers.id` of this hub's running built-in worker (builtin-worker.ts); null when it has none. */
    builtinRemoteServerId: string | null;
    /** True in `vibedeckx connect` (reverse-connect worker) mode; false on a hub. */
    isReverseConnectWorker: boolean;
    /** Build fingerprint of the UI assets this server serves; undefined = API-only or pre-build-id bundle. */
    uiBuildId: string | undefined;
    /** Null when no preview host is configured (feature off). */
    previewLinks: PreviewLinkService | null;
    scheduler: SchedulerService;
    notificationService: NotificationService;
    remoteNotificationSync: RemoteNotificationSync;
    sessionRetention: SessionRetentionSweeper;
    retentionHolds: RetentionHoldSync;
    agentSessionLifecycle: AgentSessionLifecycleService;
    remoteSessionReconciler: RemoteSessionReconciler;
    remoteMcpSessionManager: RemoteMcpSessionManager;
    workflowEngine: import("./workflow-engine.js").WorkflowEngine;
  }
}
