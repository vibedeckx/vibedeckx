"use client";

import { cn } from "@/lib/utils";
import { ClipboardList, Pencil } from "lucide-react";
import type { MouseEvent } from "react";

export interface ModeInteraction {
  source: "mouse" | "touch" | "pen" | "keyboard-or-assistive" | "script" | "unknown";
  isTrusted: boolean;
  eventTimeMs: number;
  pageStartedAtMs: number;
  sequence: number;
}

let sequence = 0;

// Capture at activation, before the request can wait on auth or a prior switch.
function describeInteraction(event: MouseEvent<HTMLButtonElement>): ModeInteraction {
  const native = event.nativeEvent;
  const pointer = "pointerType" in native ? native.pointerType : undefined;
  // A zero-detail trusted click can also come from assistive technology.
  const source = !native.isTrusted ? "script"
    : pointer === "mouse" || pointer === "touch" || pointer === "pen" ? pointer
    : native.detail === 0 ? "keyboard-or-assistive" : "unknown";
  return {
    source,
    isTrusted: native.isTrusted,
    eventTimeMs: Math.round(native.timeStamp >= performance.timeOrigin
      ? native.timeStamp : performance.timeOrigin + native.timeStamp),
    pageStartedAtMs: Math.round(performance.timeOrigin),
    sequence: ++sequence,
  };
}

interface PermissionModeToggleProps {
  mode: "plan" | "edit";
  onModeChange: (mode: "plan" | "edit", interaction: ModeInteraction) => void;
  disabled?: boolean;
}

export function PermissionModeToggle({
  mode,
  onModeChange,
  disabled,
}: PermissionModeToggleProps) {
  return (
    <div className="inline-flex items-center rounded-md border bg-muted/50 px-0.5 text-xs">
      <button
        type="button"
        aria-pressed={mode === "plan"}
        onClick={(event) => { if (mode !== "plan") onModeChange("plan", describeInteraction(event)); }}
        disabled={disabled}
        className={cn(
          "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 transition-colors",
          mode === "plan"
            ? "bg-primary text-primary-foreground font-medium shadow-sm"
            : "text-muted-foreground hover:text-foreground",
          "disabled:opacity-50 disabled:cursor-not-allowed"
        )}
      >
        <ClipboardList className="h-3 w-3" />
        Plan
      </button>
      <button
        type="button"
        aria-pressed={mode === "edit"}
        onClick={(event) => { if (mode !== "edit") onModeChange("edit", describeInteraction(event)); }}
        disabled={disabled}
        className={cn(
          "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 transition-colors",
          mode === "edit"
            ? "bg-primary text-primary-foreground font-medium shadow-sm"
            : "text-muted-foreground hover:text-foreground",
          "disabled:opacity-50 disabled:cursor-not-allowed"
        )}
      >
        <Pencil className="h-3 w-3" />
        Edit
      </button>
    </div>
  );
}
