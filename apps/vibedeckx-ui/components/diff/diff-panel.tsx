'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { RefreshCw, GitBranch, GitMerge, ChevronsUpDown, Cloud } from 'lucide-react';
import { FileDiff } from './file-diff';
import { CommitSelector } from './commit-selector';
import { ExecutionModeToggle, type ExecutionModeTarget } from '@/components/ui/execution-mode-toggle';
import { useProjectRemotesContext } from '@/hooks/project-remotes-context';
import { useDiff } from '@/hooks/use-diff';
import { useCommits } from '@/hooks/use-commits';

interface DiffPanelProps {
  projectId: string | null;
  selectedBranch?: string | null;
  onMergeRequest?: () => void;
  /** The machine the agent (which performs Merge) runs on. */
  agentMachineId?: string | null;
  mergeTarget?: string | null;
  compareRequestNonce?: number;
}

export function DiffPanel({ projectId, selectedBranch, onMergeRequest, agentMachineId, mergeTarget, compareRequestNonce }: DiffPanelProps) {
  const [selectedCommit, setSinceCommit] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState(false);
  const [seenCompareNonce, setSeenCompareNonce] = useState(compareRequestNonce);
  const [seenBranch, setSeenBranch] = useState(selectedBranch);

  // Badge deep-link: a nonce bump means "show the vs-target comparison now".
  // Render-time state adjustment (same pattern as page.tsx branchResetProjectId;
  // the repo's react-hooks/set-state-in-effect rule forbids the effect form).
  // The branch-change reset is deliberately folded in here too, so both
  // triggers are reconciled in ONE pass: a badge deep-link changes branch and
  // nonce in the same commit, and an effect-based branch reset would run after
  // paint and clobber the just-set compare mode.
  const nonceBumped = compareRequestNonce !== undefined && compareRequestNonce !== seenCompareNonce;
  if (nonceBumped) {
    setSeenCompareNonce(compareRequestNonce);
    setCompareMode(true);
    setSinceCommit(null);
  }
  if (selectedBranch !== seenBranch) {
    setSeenBranch(selectedBranch);
    setSinceCommit(null);
    if (!nonceBumped) setCompareMode(false); // plain branch switch resets; deep-link wins
  }

  const { remotes, loaded: remotesLoaded } = useProjectRemotesContext();

  // One toggle entry per machine the project is linked to (primary first).
  const diffTargets: ExecutionModeTarget[] = remotes.map((r) => ({
    id: r.remote_server_id,
    label: r.server_name,
    icon: Cloud,
  }));

  // State holds only the user's explicit pick; the effective machine is derived
  // during render. A pick that no longer exists (project switch, remote removed)
  // falls back to the primary by itself — no reset effect, no stale-value render.
  const [pickedTarget, setPickedTarget] = useState<string | null>(null);
  const diffTarget =
    pickedTarget !== null && diffTargets.some((t) => t.id === pickedTarget) ? pickedTarget : null;
  // The machine the diff is actually read from (null = not known yet).
  const shownMachine = diffTarget ?? diffTargets[0]?.id ?? null;

  // A commit hash belongs to one machine's history: switching machines drops
  // the pick rather than asking the new machine for a commit it may not have.
  // Render-time adjustment, like the branch reset above.
  const [seenMachine, setSeenMachine] = useState(shownMachine);
  if (shownMachine !== seenMachine) {
    setSeenMachine(shownMachine);
    setSinceCommit(null);
  }

  // Merge is carried out by the agent, on the agent's machine. Offering it for
  // another machine's changes would merge something other than what is shown.
  const mergeOnOtherMachine =
    !!agentMachineId && !!shownMachine && diffTargets.length > 1 && shownMachine !== agentMachineId;
  const [allExpanded, setAllExpanded] = useState(true);
  const [expandKey, setExpandKey] = useState(0);

  // Wait for the project's machines before the first fetch: a pick only
  // counts once they are known, and fetching earlier would ask the primary
  // and then ask again — two slow tunnel round-trips, the first discarded.
  const targetReady = remotesLoaded;

  const compareTo = compareMode && mergeTarget ? mergeTarget : null;
  // Always ask for the machine on screen by id. Leaving it out would let the
  // server pick its *current* primary, which another tab may have changed
  // since this tab's machine list loaded — showing B's changes labelled A.
  const { diff, loading, error, refresh } = useDiff(projectId, selectedBranch, selectedCommit, compareTo, shownMachine);
  const { commits, loading: commitsLoading, refetch: refetchCommits } = useCommits(projectId, selectedBranch, undefined, shownMachine);

  useEffect(() => {
    if (!targetReady) return;
    refresh();
  }, [refresh, targetReady]);

  useEffect(() => {
    if (!targetReady) return;
    refetchCommits();
  }, [refetchCommits, targetReady]);

  if (!projectId) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground">
        <div className="text-center">
          <div className="mx-auto w-10 h-10 rounded-xl bg-muted flex items-center justify-center mb-3">
            <GitBranch className="h-5 w-5 text-muted-foreground/50" />
          </div>
          <p className="text-sm">Select a project to view changes</p>
        </div>
      </div>
    );
  }

  const fileCount = diff?.files.length ?? 0;

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center justify-between px-4 py-2 border-b border-border/60 h-10">
        <div className="flex items-center gap-4">
          {fileCount > 0 && (
            <>
              <span className="text-xs text-muted-foreground">
                {fileCount} file{fileCount !== 1 ? 's' : ''} changed
              </span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setAllExpanded(prev => !prev);
                  setExpandKey(prev => prev + 1);
                }}
                title={allExpanded ? 'Collapse all' : 'Expand all'}
              >
                <ChevronsUpDown className="h-4 w-4 mr-1" />
                {allExpanded ? 'Collapse all' : 'Expand all'}
              </Button>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          {diffTargets.length > 1 && (
            <ExecutionModeToggle
              targets={diffTargets}
              activeTarget={shownMachine ?? diffTargets[0].id}
              onTargetChange={setPickedTarget}
              disabled={loading}
            />
          )}
          <span className="text-sm text-muted-foreground whitespace-nowrap">Commit:</span>
          <CommitSelector
            commits={commits}
            selectedCommit={selectedCommit}
            onSelectCommit={(commit) => {
              setCompareMode(false);
              setSinceCommit(commit);
            }}
            compareTarget={mergeTarget}
            compareSelected={compareMode}
            onSelectCompare={() => {
              setCompareMode(true);
              setSinceCommit(null);
            }}
            loading={commitsLoading}
            disabled={loading}
          />
          <Button
            size="sm"
            variant="outline"
            onClick={onMergeRequest}
            disabled={loading || fileCount === 0 || mergeOnOtherMachine}
            title={mergeOnOtherMachine ? "The agent runs on another machine. Switch the Diff to that machine to merge." : undefined}
          >
            <GitMerge className="h-4 w-4 mr-1" />
            Merge
          </Button>
          <Button size="sm" variant="outline" onClick={refresh} disabled={loading}>
            <RefreshCw className={`h-4 w-4 mr-1 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>
      </div>

      <ScrollArea className="flex-1 overflow-hidden">
        <div className="p-4 space-y-4">
          {loading && !diff ? (
            <div className="text-center text-muted-foreground py-8">
              Loading changes...
            </div>
          ) : error ? (
            <div className="text-center text-red-400 py-8">
              {error}
            </div>
          ) : fileCount === 0 ? (
            <div className="text-center text-muted-foreground py-8">
              <p>
                {compareMode && mergeTarget
                  ? `No changes vs ${mergeTarget}`
                  : selectedCommit
                    ? 'No changes in this commit'
                    : 'No uncommitted changes'}
              </p>
            </div>
          ) : (
            diff?.files.map((file, index) => (
              <FileDiff key={`${index}-${expandKey}`} file={file} defaultOpen={allExpanded} />
            ))
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
