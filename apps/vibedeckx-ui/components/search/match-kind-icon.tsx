"use client";

/**
 * The icon tile of a content-search excerpt: the same icon and hue the
 * conversation gives that kind of message (agent-message.tsx MessageRow
 * calls, the user/agent avatars, cross-remote-tools.tsx), so a result reads
 * like the row it opens — and every tile has the same width, which keeps the
 * excerpts aligned. The worker's `kind` is the tool name for tool calls,
 * "<tool> output" for their results, else user / assistant / thinking /
 * system / error / approval.
 */
import {
  AlertCircle, Brain, CalendarClock, Cloud, Eye, FileCheck, FilePenLine, FilePlus2, FileText, FolderSearch,
  Globe, Globe2, HelpCircle, Info, ListPlus, ListTodo, PencilLine, Search, ShieldAlert, Sparkles, Terminal,
  User, Workflow, Wrench, type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { getAgentMetadata } from "@/lib/agent-metadata";
import { isCrossRemoteTool } from "@/components/agent/cross-remote-tools";

interface KindVisual {
  Icon: LucideIcon;
  /** Tile background + icon colour. */
  tone: string;
}

// Full class names, so Tailwind sees them.
const TOOL_VISUALS: Record<string, KindVisual> = {
  Read: { Icon: FileText, tone: "bg-sky-500/10 text-sky-500" },
  Edit: { Icon: FilePenLine, tone: "bg-sky-500/10 text-sky-500" },
  Write: { Icon: FilePlus2, tone: "bg-sky-500/10 text-sky-500" },
  FileChange: { Icon: FilePenLine, tone: "bg-sky-500/10 text-sky-500" },
  ImageView: { Icon: Eye, tone: "bg-sky-500/10 text-sky-500" },
  Bash: { Icon: Terminal, tone: "bg-emerald-500/10 text-emerald-500" },
  Grep: { Icon: Search, tone: "bg-orange-500/10 text-orange-500" },
  Glob: { Icon: FolderSearch, tone: "bg-teal-500/10 text-teal-500" },
  Task: { Icon: Workflow, tone: "bg-purple-500/10 text-purple-500" },
  Agent: { Icon: Workflow, tone: "bg-purple-500/10 text-purple-500" },
  TaskOutput: { Icon: Workflow, tone: "bg-purple-500/10 text-purple-500" },
  WebFetch: { Icon: Globe, tone: "bg-blue-500/10 text-blue-500" },
  WebSearch: { Icon: Globe2, tone: "bg-indigo-500/10 text-indigo-500" },
  Skill: { Icon: Sparkles, tone: "bg-pink-500/10 text-pink-500" },
  AskUserQuestion: { Icon: HelpCircle, tone: "bg-violet-500/10 text-violet-500" },
  ExitPlanMode: { Icon: FileCheck, tone: "bg-green-500/10 text-green-500" },
  TodoWrite: { Icon: ListTodo, tone: "bg-cyan-500/10 text-cyan-500" },
  TaskCreate: { Icon: ListTodo, tone: "bg-cyan-500/10 text-cyan-500" },
  TaskUpdate: { Icon: ListTodo, tone: "bg-cyan-500/10 text-cyan-500" },
  TaskList: { Icon: ListTodo, tone: "bg-cyan-500/10 text-cyan-500" },
  TaskGet: { Icon: ListTodo, tone: "bg-cyan-500/10 text-cyan-500" },
  mcp__vibedeckx__propose_schedule: { Icon: CalendarClock, tone: "bg-amber-500/10 text-amber-500" },
  mcp__vibedeckx__propose_task: { Icon: ListPlus, tone: "bg-violet-500/10 text-violet-500" },
  mcp__vibedeckx__propose_task_update: { Icon: PencilLine, tone: "bg-violet-500/10 text-violet-500" },
};

const FIXED_VISUALS: Record<string, KindVisual> = {
  user: { Icon: User, tone: "bg-primary/10 text-primary" },
  thinking: { Icon: Brain, tone: "bg-blue-500/10 text-blue-500" },
  system: { Icon: Info, tone: "bg-muted text-muted-foreground" },
  error: { Icon: AlertCircle, tone: "bg-red-500/10 text-red-500" },
  approval: { Icon: ShieldAlert, tone: "bg-amber-500/10 text-amber-500" },
};

const GENERIC_TOOL: KindVisual = { Icon: Wrench, tone: "bg-amber-500/10 text-amber-500" };
const CROSS_REMOTE: KindVisual = { Icon: Cloud, tone: "bg-violet-500/10 text-violet-500" };

export function matchKindVisual(kind: string, agentType: string | null): KindVisual {
  if (kind === "assistant") {
    const agent = getAgentMetadata(agentType ?? "claude-code");
    return { Icon: agent.Icon, tone: `${agent.avatarBackground} ${agent.accentText}` };
  }
  const fixed = FIXED_VISUALS[kind];
  if (fixed) return fixed;
  // A tool result's kind is "<tool> output"; it shows its tool's icon.
  const tool = kind.endsWith(" output") ? kind.slice(0, -" output".length) : kind;
  if (isCrossRemoteTool(tool)) return CROSS_REMOTE;
  return TOOL_VISUALS[tool] ?? GENERIC_TOOL;
}

export function MatchKindIcon({ kind, agentType, label }: { kind: string; agentType: string | null; label: string }) {
  const { Icon, tone: toneClass } = matchKindVisual(kind, agentType);
  return (
    <span
      className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded-md", toneClass)}
      title={label}
      aria-label={label}
      role="img"
      data-match-kind={kind}
    >
      <Icon className="h-3.5 w-3.5" />
    </span>
  );
}
