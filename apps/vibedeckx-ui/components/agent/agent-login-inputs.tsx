"use client";

import { useState, type FormEvent } from "react";
import { Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { submitAgentAuthInput, type AgentAuthStep } from "@/lib/api";

type AskTextStep = Extract<AgentAuthStep, { kind: "ask_text" }>;
type LoopbackStep = Extract<AgentAuthStep, { kind: "loopback_paste" }>;

const inputClass =
  "h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-[12px] text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40";

/**
 * One line the user pastes and sends to the sign-in on the machine. The value
 * stays in this component only until it is sent; on success the field is
 * cleared — nothing is kept or shown again.
 */
function PasteField({ flowId, stepId, label, placeholder, secret, sentText, testId, describeResult }: {
  flowId: string;
  stepId: string;
  label: string;
  placeholder: string;
  secret: boolean;
  sentText: string;
  testId: string;
  /** Turns a delivered-but-refused answer into an error (loopback: the CLI's HTTP status). */
  describeResult?: (res: { httpStatus?: number }) => string | null;
}) {
  const [value, setValue] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim() || state === "sending") return;
    setState("sending");
    setError(null);
    try {
      const res = await submitAgentAuthInput(flowId, stepId, value);
      const refused = describeResult?.(res) ?? null;
      if (refused) {
        setError(refused);
        setState("idle");
        return;
      }
      setValue("");
      setState("sent");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't send it to the machine.");
      setState("idle");
    }
  };

  return (
    <form onSubmit={submit} className="space-y-1.5" data-testid={testId}>
      <label className="block text-[11.5px] text-muted-foreground">{label}</label>
      <div className="flex items-center gap-2">
        <input
          type={secret ? "password" : "text"}
          value={value}
          onChange={(e) => { setValue(e.target.value); if (state === "sent") setState("idle"); }}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          className={inputClass}
          aria-label={label}
        />
        <Button type="submit" size="sm" className="h-7" disabled={!value.trim() || state === "sending"}>
          {state === "sending" && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          Submit
        </Button>
      </div>
      {state === "sent" && (
        <p className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <Check className="h-3.5 w-3.5" />{sentText}
        </p>
      )}
      {error && <p className="text-[11.5px] text-destructive break-words">{error}</p>}
    </form>
  );
}

/** The CLI asks for a line of text — the authorization code its sign-in page shows. */
export function AgentLoginAskText({ step, flowId, agentName }: { step: AskTextStep; flowId: string; agentName: string }) {
  return (
    <PasteField
      flowId={flowId}
      stepId={step.id}
      label={`${step.label} — copy it from the page after you sign in, then paste it here.`}
      placeholder="Paste the code"
      secret={step.secret}
      sentText={`Sent. Waiting for ${agentName} to finish signing in…`}
      testId="agent-login-ask-text"
    />
  );
}

/**
 * A browser sign-in whose last redirect goes to the MACHINE's localhost —
 * which the user's own browser can't reach, so it shows an error page. The
 * user copies that page's address and pastes it here; the machine delivers it
 * to the waiting CLI (after checking it belongs to this sign-in).
 */
export function AgentLoginLoopbackPaste({ step, flowId, agentName }: { step: LoopbackStep; flowId: string; agentName: string }) {
  return (
    <div className="space-y-1.5">
      <p className="text-[11.5px] leading-relaxed text-muted-foreground">
        After you approve, the browser goes to a page that won&apos;t load
        (<code className="font-mono text-[11px] text-foreground">localhost:{step.port}</code> — it&apos;s on the machine,
        not on this computer). That&apos;s expected: copy that page&apos;s full address from the address bar and paste it here.
      </p>
      <PasteField
        flowId={flowId}
        stepId={step.id}
        label="Address of the page that didn't load"
        placeholder={`http://localhost:${step.port}/…`}
        secret={false}
        sentText={`Delivered. Waiting for ${agentName} to finish signing in…`}
        testId="agent-login-loopback"
        describeResult={({ httpStatus }) => (httpStatus !== undefined && httpStatus >= 400
          ? `The sign-in on the machine didn't accept that address (HTTP ${httpStatus}). Approve in the browser again and paste the new address, or cancel and start over.`
          : null)}
      />
    </div>
  );
}

/** An API-key method: the key is collected before the sign-in starts and sent once. */
export function AgentLoginSecretForm({ label, note, busy, onSubmit }: {
  label: string;
  /** One line under the field: where the key ends up. */
  note: string;
  busy: boolean;
  onSubmit(secret: string): void;
}) {
  const [value, setValue] = useState("");
  return (
    <form
      className="space-y-1.5"
      data-testid="agent-login-secret"
      onSubmit={(e) => {
        e.preventDefault();
        if (!value.trim() || busy) return;
        onSubmit(value);
        setValue("");
      }}
    >
      <label className="block text-[11.5px] font-medium text-foreground">{label}</label>
      <div className="flex items-center gap-2">
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={`Paste the ${label}`}
          autoComplete="off"
          spellCheck={false}
          className={inputClass}
          aria-label={label}
        />
        <Button type="submit" size="sm" className="h-7" disabled={!value.trim() || busy}>
          {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          Save key
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">{note}</p>
    </form>
  );
}
