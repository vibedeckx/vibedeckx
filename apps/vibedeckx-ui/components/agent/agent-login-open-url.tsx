"use client";

import { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AgentAuthStep } from "@/lib/api";

type OpenUrlStep = Extract<AgentAuthStep, { kind: "open_url" }>;

/** "14:32" / "1:05:00" — the time left on a one-time code. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Re-renders every second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/**
 * A device-code sign-in the agent CLI started on the machine: open the
 * verification page in the user's own browser, enter (or confirm) the code
 * there. The CLI on the machine notices the approval by itself; the card
 * turns to success when the flow's `done` arrives.
 */
export function AgentLoginOpenUrl({ step, waiting }: {
  step: OpenUrlStep;
  /** The flow channel is open, so an approval will be noticed. */
  waiting: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const now = useNow(step.expiresAt !== undefined);
  const remaining = step.expiresAt !== undefined ? step.expiresAt - now : null;
  const expired = remaining !== null && remaining <= 0;

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(id);
  }, [copied]);

  const copy = async () => {
    if (!step.code || !navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(step.code);
      setCopied(true);
    } catch { /* permission denied: the code is selectable */ }
  };

  return (
    <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5" data-testid="agent-login-open-url">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button asChild size="sm" className="h-7">
          <a href={step.url} target="_blank" rel="noopener noreferrer">
            <ExternalLink className="mr-1.5 h-3.5 w-3.5" />Open sign-in page
          </a>
        </Button>
        <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={step.url}>{step.url}</span>
      </div>

      {step.code && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11.5px] text-muted-foreground">Code</span>
          <code
            className="select-all rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[15px] font-semibold tracking-[0.12em] text-foreground"
            data-testid="agent-login-code"
          >
            {step.code}
          </code>
          <Button size="sm" variant="outline" className="h-7" onClick={copy} aria-label="Copy code">
            {copied ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <Copy className="mr-1.5 h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy"}
          </Button>
          {remaining !== null && !expired && (
            <span className="text-[11.5px] tabular-nums text-muted-foreground">Expires in {formatRemaining(remaining)}</span>
          )}
        </div>
      )}

      {expired ? (
        <p className="text-[11.5px] text-destructive">This code has expired. Cancel and sign in again for a new one.</p>
      ) : waiting && (
        <p className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Waiting for you to approve in the browser…
        </p>
      )}
    </div>
  );
}
