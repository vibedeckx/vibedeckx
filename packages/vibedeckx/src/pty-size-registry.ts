/**
 * Shared PTY geometry for terminals watched from several pages at once.
 *
 * A PTY has exactly one size, and whatever a program prints (`ls` columns,
 * the prompt wrap, a TUI) is laid out for that size, so pages cannot each
 * render at their own width. Instead one page drives — the one the user last
 * acted in — and every other page renders at the driver's size.
 *
 * Two kinds of resize reach the hub. A claim (`claim: true`) is the user
 * acting in a page: it always wins and makes that page the driver. A plain
 * resize is the driver's own layout changing and is honoured only from the
 * driver — so a late resize from a page that has since lost the terminal, or
 * from a stale tab running an older UI, cannot take it back. The one
 * exception is a terminal nobody has sized yet, which any page may size.
 *
 * The hub sees every page attached to a process (all streams pass through
 * it), so the registry lives here. It is in-memory and per hub process: after
 * a restart nobody owns any terminal and the first visible page claims again.
 */

export type PtySizeOwner = "you" | "other" | null;

/** What one attached page is told: the PTY size and who drives it. */
export interface PtySizeView {
  cols: number;
  rows: number;
  owner: PtySizeOwner;
  /**
   * Whether this page answers the program's terminal queries (cursor
   * position, DA, colours). Every attached xterm parses the same output, so
   * exactly one must reply: the driver, or — while nobody drives — the
   * earliest page still attached.
   */
  answers: boolean;
}

export interface PtySizeClient {
  /**
   * Apply a resize from this page. Returns whether it was accepted — only
   * then may it reach the PTY.
   */
  resize: (cols: number, rows: number, claim: boolean) => boolean;
  /** Stop notifying this page. If it was the driver, the size becomes unowned. */
  detach: () => void;
}

interface Entry {
  cols: number;
  rows: number;
  ownerId: string | null;
  clients: Map<string, (view: PtySizeView) => void>;
}

// Smaller is a layout transient (a hidden or collapsing panel), not a
// terminal anyone works in; the UI never sends it, but stale tabs running an
// older UI did (10×6 from a page whose Terminal tab was hidden).
export const MIN_PTY_COLS = 20;
export const MIN_PTY_ROWS = 4;
const MAX_DIMENSION = 2000;

function validSize(cols: unknown, rows: unknown): boolean {
  return (
    typeof cols === "number" && Number.isInteger(cols) && cols >= MIN_PTY_COLS && cols <= MAX_DIMENSION &&
    typeof rows === "number" && Number.isInteger(rows) && rows >= MIN_PTY_ROWS && rows <= MAX_DIMENSION
  );
}

export class PtySizeRegistry {
  private readonly entries = new Map<string, Entry>();
  private nextClientId = 0;

  /**
   * Attach a page to a process. `notify` is called right away when the size
   * is already known, then on every change of size or driver.
   */
  attach(processId: string, notify: (view: PtySizeView) => void): PtySizeClient {
    const clientId = String(++this.nextClientId);
    let entry = this.entries.get(processId);
    if (!entry) {
      entry = { cols: 0, rows: 0, ownerId: null, clients: new Map() };
      this.entries.set(processId, entry);
    }
    entry.clients.set(clientId, notify);
    if (entry.cols > 0) notify(this.view(entry, clientId));

    let detached = false;
    return {
      resize: (cols, rows, claim) => {
        if (detached || !validSize(cols, rows)) return false;
        const current = this.entries.get(processId);
        if (!current) return false;
        const unsized = current.cols === 0;
        if (!claim && !unsized && current.ownerId !== clientId) return false;
        if (current.ownerId === clientId && current.cols === cols && current.rows === rows) return true;
        current.cols = cols;
        current.rows = rows;
        current.ownerId = clientId;
        this.broadcast(current);
        return true;
      },
      detach: () => {
        if (detached) return;
        detached = true;
        const current = this.entries.get(processId);
        if (!current) return;
        const answered = this.answererId(current) === clientId;
        current.clients.delete(clientId);
        if (current.clients.size === 0) {
          this.entries.delete(processId);
          return;
        }
        if (current.ownerId === null && answered) {
          // Hand the replies to the next page.
          this.broadcast(current);
        } else if (current.ownerId === clientId) {
          // The size stays (the PTY has not changed) and so does every other
          // page's view of it until someone acts: a driver that only dropped
          // its connection must not have the terminal re-wrapped under it.
          current.ownerId = null;
          this.broadcast(current);
        }
      },
    };
  }

  /** Number of processes with at least one attached page (for tests/diagnostics). */
  get size(): number {
    return this.entries.size;
  }

  private answererId(entry: Entry): string | undefined {
    return entry.ownerId ?? entry.clients.keys().next().value;
  }

  private view(entry: Entry, clientId: string): PtySizeView {
    return {
      cols: entry.cols,
      rows: entry.rows,
      owner: entry.ownerId === null ? null : entry.ownerId === clientId ? "you" : "other",
      answers: this.answererId(entry) === clientId,
    };
  }

  private broadcast(entry: Entry): void {
    if (entry.cols <= 0) return;
    for (const [clientId, notify] of entry.clients) {
      try {
        notify(this.view(entry, clientId));
      } catch {
        /* a closed socket must not stop the others */
      }
    }
  }
}
