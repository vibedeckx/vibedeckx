"use client";

import { useEffect, useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  api,
  ProjectDeleteBusyError,
  type Project,
  type ProjectBusyBody,
  type ProjectDeleteSummary,
} from "@/lib/api";

interface DeleteProjectSectionProps {
  project: Project;
  onDelete: (id: string) => Promise<void>;
}

/** What the hub said is still running, one line each. */
function BusyList({ busy }: { busy: ProjectBusyBody }) {
  const lines = [
    ...busy.sessions.map((s) =>
      `Session "${s.title || "Untitled"}" on ${s.machine} (${s.branch ?? "main workspace"})`),
    ...busy.executors.map((e) => {
      const label = e.kind === "schedule" ? "Scheduled run" : "Executor";
      const name = e.name ? ` "${e.name}"` : ` ${e.id}`;
      const where = e.branch ? `${e.machine}, ${e.branch}` : e.machine;
      return `${label}${name} on ${where}`;
    }),
  ];
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-sm">
      {lines.map((line, i) => <li key={i}>{line}</li>)}
    </ul>
  );
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * Settings' danger zone. Deleting removes the project from Vibedeckx only —
 * code and worktrees on the machines stay — and the hub refuses while anything
 * in the project runs, so the dialog shows what to stop instead.
 */
export function DeleteProjectSection({ project, onDelete }: DeleteProjectSectionProps) {
  const [open, setOpen] = useState(false);
  const [confirmName, setConfirmName] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState<ProjectBusyBody | null>(null);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<ProjectDeleteSummary | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [project.id]);

  // Counted fresh each time the dialog opens: it is the last look before the data goes.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSummary(null);
    setSummaryFailed(false);
    api.getProjectDeleteSummary(project.id).then(
      (next) => { if (!cancelled) setSummary(next); },
      () => { if (!cancelled) setSummaryFailed(true); },
    );
    return () => { cancelled = true; };
  }, [open, project.id]);

  const openDialog = () => {
    setConfirmName("");
    setBusy(null);
    setError("");
    setOpen(true);
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError("");
    setBusy(null);
    try {
      await onDelete(project.id);
      setOpen(false);
    } catch (e) {
      if (e instanceof ProjectDeleteBusyError) {
        setBusy(e.body);
      } else {
        setError(e instanceof Error ? e.message : "Failed to delete project");
      }
    } finally {
      setDeleting(false);
    }
  };

  const confirmed = confirmName.trim() === project.name;

  return (
    <>
      <section className="mt-10 rounded-lg border border-destructive/40 p-4">
        <h2 className="text-sm font-semibold text-destructive">Danger zone</h2>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 basis-[320px]">
            <p className="text-sm font-medium">Delete this project</p>
            <p className="text-xs text-muted-foreground">
              Removes the project and its sessions, tasks and schedules from Vibedeckx.
              Code and worktrees on your machines are not touched.
            </p>
          </div>
          <Button variant="destructive" size="sm" onClick={openDialog}>
            <Trash2 className="h-3.5 w-3.5" />
            Delete project
          </Button>
        </div>
      </section>

      <Dialog open={open} onOpenChange={(next) => { if (!deleting) setOpen(next); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {project.name}?</DialogTitle>
            <DialogDescription>
              This permanently removes the project from Vibedeckx, including all of its
              session history, tasks, schedules and Project Chat threads. Files on your
              machines, including worktrees, stay where they are.
            </DialogDescription>
          </DialogHeader>

          <div className="rounded-md border p-3 text-sm" data-testid="delete-project-summary">
            {summary ? (
              <>
                <p className="mb-1 font-medium">This deletes:</p>
                <ul className="list-disc space-y-0.5 pl-5">
                  <li>{plural(summary.sessions, "session")}</li>
                  <li>{plural(summary.tasks, "task")}</li>
                  <li>{plural(summary.schedules, "schedule")}</li>
                </ul>
              </>
            ) : summaryFailed ? (
              <p className="text-muted-foreground">Could not count what this project holds.</p>
            ) : (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Counting…
              </p>
            )}
          </div>

          {busy ? (
            <div className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/5 p-3">
              <p className="text-sm font-medium">Still running — stop these first:</p>
              <BusyList busy={busy} />
            </div>
          ) : null}

          <div className="space-y-2">
            <label className="text-sm" htmlFor="delete-project-confirm">
              Type <span className="font-mono font-semibold">{project.name}</span> to confirm
            </label>
            <Input
              id="delete-project-confirm"
              value={confirmName}
              autoComplete="off"
              onChange={(e) => setConfirmName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && confirmed && !deleting) void handleDelete();
              }}
            />
          </div>

          {error && <p className="text-sm text-red-500">{error}</p>}

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={deleting}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDelete} disabled={!confirmed || deleting}>
              {deleting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {busy ? "Try again" : "Delete project"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
