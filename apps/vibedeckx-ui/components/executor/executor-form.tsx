"use client";

import { useState, useEffect } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api, PROMPT_PROVIDERS, PROMPT_PROVIDER_LABELS, type Executor, type ExecutorLifecycle, type ExecutorPreset, type ExecutorType, type PromptProvider } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Terminal, MessageSquare, ChevronDown, ChevronRight } from "lucide-react";

interface ExecutorFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  executor?: Executor;
  onSubmit: (data: { name: string; command: string; executor_type?: ExecutorType; prompt_provider?: PromptProvider | null; cwd?: string; pty?: boolean; lifecycle?: ExecutorLifecycle }) => Promise<void>;
}

export function ExecutorForm({
  open,
  onOpenChange,
  executor,
  onSubmit,
}: ExecutorFormProps) {
  const [name, setName] = useState(executor?.name ?? "");
  const [executorType, setExecutorType] = useState<ExecutorType>(executor?.executor_type ?? "command");
  const [promptProvider, setPromptProvider] = useState<PromptProvider>(executor?.prompt_provider ?? "claude");
  const [command, setCommand] = useState(executor?.command ?? "");
  const [cwd, setCwd] = useState(executor?.cwd ?? "");
  const [pty, setPty] = useState(executor?.pty ?? true);
  const [service, setService] = useState(executor?.lifecycle === "service");
  const [loading, setLoading] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState<ExecutorPreset | null>(null);
  const [expandedPreset, setExpandedPreset] = useState<string | null>(null);
  const [presetFilter, setPresetFilter] = useState("");
  // The hub owns the preset list (Commander's createExecutor uses it too);
  // null = not loaded yet.
  const [presets, setPresets] = useState<ExecutorPreset[] | null>(null);
  const [presetsError, setPresetsError] = useState(false);

  useEffect(() => {
    if (!showPresets || presets !== null) return;
    let cancelled = false;
    setPresetsError(false);
    api.getExecutorPresets()
      .then((list) => { if (!cancelled) setPresets(list); })
      .catch(() => { if (!cancelled) setPresetsError(true); });
    return () => { cancelled = true; };
  }, [showPresets, presets]);

  const isEdit = !!executor;

  // Sync form values only when dialog opens
  useEffect(() => {
    if (open) {
      setShowPresets(false);
      setSelectedPreset(null);
      setExpandedPreset(null);
      setPresetFilter("");
      if (executor) {
        setName(executor.name);
        setExecutorType(executor.executor_type ?? "command");
        setPromptProvider(executor.prompt_provider ?? "claude");
        setCommand(executor.command);
        setCwd(executor.cwd ?? "");
        setPty(executor.pty);
        setService(executor.lifecycle === "service");
      }
    }
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !command.trim()) return;

    setLoading(true);
    try {
      await onSubmit({
        name: name.trim(),
        command: command.trim(),
        executor_type: executorType,
        prompt_provider: executorType === "prompt" ? promptProvider : null,
        cwd: cwd.trim() || undefined,
        pty: executorType === "prompt" ? true : pty,
        lifecycle: executorType === "command" && service ? "service" : "oneshot",
      });
      onOpenChange(false);
      if (!isEdit) {
        setName("");
        setExecutorType("command");
        setPromptProvider("claude");
        setCommand("");
        setCwd("");
        setPty(true);
        setService(false);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <div className="flex items-center justify-between pr-6">
            <DialogTitle>{showPresets ? "Select Preset" : isEdit ? "Edit Executor" : "Add Executor"}</DialogTitle>
            {!isEdit && !showPresets && (
              <button
                type="button"
                className="text-sm text-muted-foreground hover:text-foreground transition-colors"
                onClick={() => setShowPresets(true)}
              >
                Select from presets
              </button>
            )}
          </div>
        </DialogHeader>
        <div className="h-[420px] flex flex-col">
        {!showPresets && (
        <form onSubmit={handleSubmit} className="space-y-4 flex-1 flex flex-col">
          <div className="space-y-2">
            <label className="text-sm font-medium">Name</label>
            <Input
              placeholder="e.g., Dev Server"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Type</label>
            <div className="flex rounded-md border border-input overflow-hidden">
              <button
                type="button"
                className={cn(
                  "flex-1 px-3 py-1.5 text-sm font-medium transition-colors",
                  executorType === "command"
                    ? "bg-primary text-primary-foreground"
                    : "bg-background text-muted-foreground hover:bg-muted"
                )}
                onClick={() => setExecutorType("command")}
              >
                Command
              </button>
              <button
                type="button"
                className={cn(
                  "flex-1 px-3 py-1.5 text-sm font-medium transition-colors border-l border-input",
                  executorType === "prompt"
                    ? "bg-primary text-primary-foreground"
                    : "bg-background text-muted-foreground hover:bg-muted"
                )}
                onClick={() => setExecutorType("prompt")}
              >
                Prompt
              </button>
            </div>
          </div>
          {executorType === "prompt" && (
            <div className="flex gap-3">
              <div className="w-[140px] shrink-0 space-y-2">
                <label className="text-sm font-medium">Provider</label>
                <Select value={promptProvider} onValueChange={(v) => setPromptProvider(v as PromptProvider)}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PROMPT_PROVIDERS.map((p) => (
                      <SelectItem key={p} value={p}>{PROMPT_PROVIDER_LABELS[p]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex-1 space-y-2">
                <label className="text-sm font-medium">
                  Working Directory{" "}
                  <span className="text-muted-foreground">(optional)</span>
                </label>
                <Input
                  placeholder="Relative to worktree root"
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                />
              </div>
            </div>
          )}
          <div className="space-y-2">
            <label className="text-sm font-medium">
              {executorType === "prompt" ? "Prompt" : "Command"}
            </label>
            {executorType === "prompt" ? (
              <textarea
                className="flex min-h-[90px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 resize-y"
                placeholder="e.g., Review the code and suggest improvements"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                required
              />
            ) : (
              <Input
                placeholder="e.g., npm run dev"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                required
              />
            )}
          </div>
          {executorType === "command" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">
                Working Directory{" "}
                <span className="text-muted-foreground">(optional)</span>
              </label>
              <Input
                placeholder="Relative to worktree root (leave empty for root)"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
              />
            </div>
          )}
          {executorType === "command" && (
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <label className="text-sm font-medium">Terminal Mode (PTY)</label>
                <p className="text-xs text-muted-foreground">
                  Enable for interactive commands like top, vim, htop
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={pty}
                onClick={() => setPty(!pty)}
                className={cn(
                  "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  pty ? "bg-primary" : "bg-input"
                )}
              >
                <span
                  className={cn(
                    "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-background shadow-lg ring-0 transition-transform",
                    pty ? "translate-x-5" : "translate-x-0"
                  )}
                />
              </button>
            </div>
          )}
          {executorType === "command" && (
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <label className="text-sm font-medium">Long-running service</label>
                <p className="text-xs text-muted-foreground">
                  For dev servers and watchers: Commander treats it as done once it starts, instead of waiting for it to exit
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={service}
                aria-label="Long-running service"
                onClick={() => setService(!service)}
                className={cn(
                  "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  service ? "bg-primary" : "bg-input"
                )}
              >
                <span
                  className={cn(
                    "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-background shadow-lg ring-0 transition-transform",
                    service ? "translate-x-5" : "translate-x-0"
                  )}
                />
              </button>
            </div>
          )}
          <div className="flex-1" />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            {/* Label stays put while saving: the disabled state is the feedback,
                and success closes the dialog. */}
            <Button
              type="submit"
              aria-busy={loading}
              disabled={loading || !name.trim() || !command.trim()}
            >
              {isEdit ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </form>
        )}
        {showPresets && (
          <div className="space-y-4 flex-1 flex flex-col min-h-0">
            <Input
              placeholder="Search presets..."
              value={presetFilter}
              onChange={(e) => setPresetFilter(e.target.value)}
              autoFocus
            />
            <div className="flex-1 overflow-y-auto min-h-0 space-y-1">
              {presets === null && (
                <p className="px-3 py-2 text-sm text-muted-foreground">
                  {presetsError ? "Could not load presets." : "Loading presets…"}
                </p>
              )}
              {(presets ?? []).filter((preset) => {
                if (!presetFilter.trim()) return true;
                const q = presetFilter.toLowerCase();
                return (
                  preset.name.toLowerCase().includes(q) ||
                  preset.command.toLowerCase().includes(q) ||
                  (preset.description?.toLowerCase().includes(q) ?? false)
                );
              }).map((preset) => {
                const isSelected = selectedPreset?.command === preset.command;
                const isExpanded = expandedPreset === preset.command;
                return (
                  <div key={preset.command} className="rounded-md overflow-hidden">
                    <button
                      type="button"
                      className={cn(
                        "w-full flex items-center gap-2 px-3 py-2 text-sm transition-colors",
                        isSelected
                          ? "bg-primary/10 text-primary"
                          : "hover:bg-muted"
                      )}
                      onClick={() => setSelectedPreset(preset)}
                    >
                      {preset.executor_type === "command" ? (
                        <Terminal className="h-4 w-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <MessageSquare className="h-4 w-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="font-medium flex-1 text-left">{preset.name}</span>
                      <button
                        type="button"
                        className="shrink-0 p-0.5 rounded hover:bg-muted-foreground/10 transition-colors"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedPreset(isExpanded ? null : preset.command);
                        }}
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-4 w-4 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="h-4 w-4 text-muted-foreground" />
                        )}
                      </button>
                    </button>
                    {isExpanded && (
                      <div className={cn(
                        "px-3 pb-2 pt-1 text-xs text-muted-foreground space-y-1 border-t border-border/50",
                        isSelected ? "bg-primary/5" : "bg-muted/50"
                      )}>
                        {preset.description && <p>{preset.description}</p>}
                        <pre className="whitespace-pre-wrap break-all bg-muted/50 rounded px-2 py-1 font-mono">{preset.command}</pre>
                        <div className="flex gap-3">
                          <span>Type: <span className="font-medium text-foreground/70">{preset.executor_type}</span></span>
                          <span>PTY: <span className="font-medium text-foreground/70">{preset.pty ? "on" : "off"}</span></span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setShowPresets(false);
                  setSelectedPreset(null);
                  setExpandedPreset(null);
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={!selectedPreset}
                onClick={() => {
                  if (selectedPreset) {
                    setName(selectedPreset.name);
                    setCommand(selectedPreset.command);
                    setExecutorType(selectedPreset.executor_type);
                    setPty(selectedPreset.pty);
                    setService(selectedPreset.lifecycle === "service");
                    setShowPresets(false);
                    setSelectedPreset(null);
                    setExpandedPreset(null);
                  }
                }}
              >
                Select
              </Button>
            </DialogFooter>
          </div>
        )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
