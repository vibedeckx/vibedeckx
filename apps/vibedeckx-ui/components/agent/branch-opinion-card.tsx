"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, CornerUpLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { AgentMarkdown } from "./agent-markdown";

/** Collapsed height of a long opinion; taller ones get a Show more toggle. */
const COLLAPSED_PX = 240;

/**
 * A branch session's answer quoted into a sent user message (`<branch-opinion>`),
 * shown as the agent's markdown in a card instead of raw tags — the same amber
 * as the composer chip it was sent from.
 */
export function BranchOpinionCard({ agentName, edited, text }: { agentName: string; edited: boolean; text: string }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => setOverflows(el.scrollHeight > COLLAPSED_PX + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);

  const collapsed = overflows && !expanded;
  return (
    <div data-branch-opinion="" className="my-1.5 overflow-hidden rounded-lg border border-amber-500/25 bg-amber-500/[0.04]">
      <div data-reveal-ignore="" className="flex items-center gap-1.5 border-b border-amber-500/15 px-3 py-1.5 conv-text-xs">
        <CornerUpLeft className="size-3 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="truncate font-medium text-amber-700 dark:text-amber-300">{agentName}</span>
        <span className="shrink-0 text-muted-foreground">· answer from the branch session</span>
        {edited && <span className="shrink-0 text-muted-foreground">· edited</span>}
      </div>
      <div className="relative">
        <div
          ref={bodyRef}
          className={cn(
            "px-3 py-2 prose prose-sm dark:prose-invert max-w-none break-words [&_pre]:overflow-x-auto [&_pre]:max-w-full [&_code]:break-all [&_p]:break-words",
            collapsed && "overflow-hidden",
          )}
          style={{ fontSize: "var(--conv-font-size, 14px)", maxHeight: collapsed ? COLLAPSED_PX : undefined }}
        >
          <AgentMarkdown>{text}</AgentMarkdown>
        </div>
        {collapsed && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-background to-transparent" />
        )}
      </div>
      {overflows && (
        <button
          data-reveal-ignore=""
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="flex w-full items-center justify-center gap-1 border-t border-amber-500/15 py-1 conv-text-xs text-muted-foreground transition-colors hover:bg-amber-500/5 hover:text-foreground"
        >
          <ChevronDown className={cn("size-3 transition-transform", expanded && "rotate-180")} />
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}
