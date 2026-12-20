/**
 * Which setup flows touch an agent's CLI on this worker right now — a sign-in
 * (agent-auth) or an install (agent-install). The two must not overlap for
 * the same agent: an installer replaces the binary a login is running.
 *
 * One registry per worker process, shared through a Fastify decorator by the
 * two route plugins (whichever registers first creates it).
 */
import type { FastifyInstance } from "fastify";
import { AGENT_TYPES, type AgentType } from "../agent-types.js";

export type AgentCliFlowKind = "login" | "install";

export class AgentCliFlowRegistry {
  private readonly sources = new Map<AgentCliFlowKind, (agentType: AgentType) => string | null>();

  register(kind: AgentCliFlowKind, runningFor: (agentType: AgentType) => string | null): void {
    this.sources.set(kind, runningFor);
  }

  /** A live flow of another kind for this agent, if any. */
  other(kind: AgentCliFlowKind, agentType: AgentType): { kind: AgentCliFlowKind; flowId: string } | null {
    for (const [k, runningFor] of this.sources) {
      if (k === kind) continue;
      const flowId = runningFor(agentType);
      if (flowId) return { kind: k, flowId };
    }
    return null;
  }

  /** Whether any install or sign-in is live on this worker, for any agent. */
  anyLive(): boolean {
    for (const runningFor of this.sources.values()) {
      if (AGENT_TYPES.some((agentType) => runningFor(agentType) !== null)) return true;
    }
    return false;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    agentCliFlows?: AgentCliFlowRegistry;
  }
}

export function agentCliFlowsOf(fastify: FastifyInstance): AgentCliFlowRegistry {
  if (!fastify.agentCliFlows) fastify.decorate("agentCliFlows", new AgentCliFlowRegistry());
  return fastify.agentCliFlows!;
}
