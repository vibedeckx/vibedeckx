"use client";

import { useState, type ReactNode } from "react";
import { AlertTriangle, Bot, CheckCircle2, ChevronRight, Clock, Terminal, XCircle } from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";

export interface CommanderEvent {
  title: string;
  /** Shown next to the title: exit code, duration. */
  status: string | null;
  tone: "neutral" | "success" | "failure" | "warning";
  source: "agent" | "executor" | "terminal" | "wait";
  /** One line of what the event carries, for the collapsed card. */
  preview: string | null;
  /** The event's facts, one per line. */
  details: string;
  /** The agent's report (markdown) or the captured output (verbatim). */
  body: string | null;
}

const HEADER = /^\[(?:(Agent|Executor|Terminal) Event: ([^\]\n]+)|(Wait Timeout))\](?:\n|$)/;
/** What opens the quoted block. Its closing `---` is the last one: the content may hold its own. */
const BLOCK_START = /^(?:--- agent's final report .*---|(?:Last output|Output):\n---)$/m;
const BLOCK_END = "\n---\n";
const WARNINGS = new Set(["No Reply", "Delivery Failed", "Start Failed", "Start Unconfirmed", "No New Output"]);

function firstLine(text: string): string | null {
  const line = text.split("\n").map((entry) => entry.trim()).find((entry) => /[\p{L}\p{N}]/u.test(entry));
  return line ? line.replace(/^(?:#+|[-*>])\s+/, "").replace(/\*\*|`/g, "") : null;
}

/**
 * Read an event the hub injected into the Commander chat (see the messages
 * built in chat-session-manager.ts). Null when the text is not one, so it
 * falls back to being shown as is. The instructions to the model that follow
 * a quoted block are left out.
 */
export function parseCommanderEvent(content: string): CommanderEvent | null {
  const header = HEADER.exec(content);
  if (!header) return null;
  const rest = content.slice(header[0].length);
  if (header[3]) {
    const running = rest.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    const preview = running.length > 0 ? running.join("; ") : firstLine(rest);
    return { title: "Wait timed out", status: null, tone: "neutral", source: "wait", preview, details: rest.trim(), body: null };
  }

  const source = header[1].toLowerCase() as "agent" | "executor" | "terminal";
  const kind = header[2];
  const start = BLOCK_START.exec(rest);
  let details = rest.trim();
  let body: string | null = null;
  if (start) {
    details = rest.slice(0, start.index).trim();
    const quoted = rest.slice(start.index + start[0].length);
    const end = quoted.lastIndexOf(BLOCK_END);
    body = (end >= 0 ? quoted.slice(0, end) : quoted).replace(/^\n/, "").trimEnd() || null;
  } else if (source === "agent" && kind === "Task Completed") {
    details = details.replace(/\n*Summarize in 1-2 sentences[^\n]*$/, "");
  }

  const name = /^Executor: "(.*)"$/m.exec(details)?.[1];
  let title = `${header[1]}: ${kind.toLowerCase()}`;
  let status: string | null = null;
  let tone: CommanderEvent["tone"] = WARNINGS.has(kind) ? "warning" : "neutral";
  if (source === "agent" && kind === "Task Completed") {
    title = "Agent finished";
    tone = "success";
    const seconds = /^Duration: ([\d.]+)s/m.exec(details)?.[1];
    if (seconds) status = formatSeconds(Number(seconds));
  } else if (source === "executor") {
    title = `${name ?? "Executor"}: ${kind.toLowerCase()}`;
    const exit = /^Exit Code: (\S+)/m.exec(details)?.[1];
    if (exit) {
      title = `${name ?? "Executor"} finished`;
      status = exit === "unknown" ? "outcome unknown" : `exit ${exit}`;
      tone = exit === "unknown" ? "warning" : exit === "0" ? "success" : "failure";
    }
  }

  // Output says most at its end, a report at its beginning.
  const preview = body === null
    ? (tone === "warning" ? firstLine(details.split("\n").at(-1) ?? "") : null)
    : firstLine(source === "agent" ? body : body.split("\n").reverse().join("\n"));
  return { title, status, tone, source, preview, details, body };
}

function formatSeconds(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  return minutes < 60 ? `${minutes}m ${total % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const SOURCE_ICONS = { agent: Bot, executor: Terminal, terminal: Terminal, wait: Clock };
const TONES = {
  neutral: { icon: null, className: "text-muted-foreground" },
  success: { icon: CheckCircle2, className: "text-emerald-600 dark:text-emerald-400" },
  failure: { icon: XCircle, className: "text-destructive" },
  warning: { icon: AlertTriangle, className: "text-amber-500" },
};

/** Output says most at its end. Module-level so a re-render does not undo the reader's scrolling. */
function scrollToEnd(element: HTMLElement | null) {
  if (element) element.scrollTop = element.scrollHeight;
}

/** An event that woke Commander: one line, expanding to everything it carried. */
export function EventCard({ event, action }: { event: CommanderEvent; action?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { className: toneClass, icon } = TONES[event.tone];
  const Icon = icon ?? SOURCE_ICONS[event.source];
  return (
    <div data-testid="event-card" className="mx-4 my-1 min-w-0 rounded-md border bg-muted/30 text-xs">
      <div className="flex items-center gap-2 pr-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-3 py-2 text-left hover:bg-muted/50"
        >
          <Icon className={cn("h-3.5 w-3.5 shrink-0", toneClass)} />
          <span className="max-w-[60%] shrink-0 truncate font-medium text-foreground">{event.title}</span>
          {event.status && <span className={cn("shrink-0", event.tone === "success" ? "text-muted-foreground" : toneClass)}>{event.status}</span>}
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{!open && event.preview}</span>
          <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        </button>
        {action}
      </div>
      {open && (
        <div className="space-y-2 border-t px-3 py-2" style={{ fontSize: "var(--conv-font-size, 12px)" }}>
          {event.body && (event.source === "agent"
            ? (
              <div data-testid="event-body" className="max-h-96 overflow-auto [overflow-wrap:anywhere]">
                <MessageResponse>{event.body}</MessageResponse>
              </div>
            )
            : (
              <pre ref={scrollToEnd} data-testid="event-body" className="max-h-96 overflow-auto whitespace-pre-wrap rounded bg-muted/50 p-2 [overflow-wrap:anywhere]">
                {event.body}
              </pre>
            ))}
          {event.details && (
            // Ids and stats sit below what the event is about; without a quoted block they are all there is.
            <div className={cn("whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]", event.body && "border-t pt-2 text-[11px]")}>
              {event.details}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
