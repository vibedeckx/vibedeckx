/**
 * Masks values the user typed into a login (a pasted authorization code, an
 * API key) out of the CLI's output before it is buffered for replay or sent
 * on the flow channel: `claude auth login` and `fx login grok` echo the
 * pasted code back (recorded 2026-12-12).
 *
 * Streaming-safe: output arrives in arbitrary chunks, so a tail that could be
 * the start of a secret is held back until the next chunk decides it — a
 * secret split across chunks is still masked whole, however long the gap.
 * Time never releases a held tail; `flush` (the process ended) masks it.
 */
export const REDACTED = "••••••";

export class SecretRedactor {
  private secrets: string[] = [];
  private held = "";

  add(secret: string): void {
    if (secret && !this.secrets.includes(secret)) {
      this.secrets.push(secret);
      // Longest first, so a secret containing another is masked whole.
      this.secrets.sort((a, b) => b.length - a.length);
    }
  }

  /** The part of `held + chunk` that can be released now, masked. */
  push(chunk: string): string {
    let text = this.mask(this.held + chunk);
    const keep = this.pendingPrefixLength(text);
    this.held = keep ? text.slice(text.length - keep) : "";
    text = keep ? text.slice(0, text.length - keep) : text;
    return text;
  }

  /**
   * The process ended: whatever is still held back is a possible start of a
   * secret and nothing can decide it any more, so it is masked, not released.
   */
  flush(): string {
    const rest = this.held ? REDACTED : "";
    this.held = "";
    return rest;
  }

  hasHeld(): boolean {
    return this.held.length > 0;
  }

  private mask(text: string): string {
    for (const s of this.secrets) if (text.includes(s)) text = text.split(s).join(REDACTED);
    return text;
  }

  /** Length of the longest suffix of `text` that is a proper prefix of some secret. */
  private pendingPrefixLength(text: string): number {
    let best = 0;
    for (const s of this.secrets) {
      for (let n = Math.min(s.length - 1, text.length); n > best; n--) {
        if (text.endsWith(s.slice(0, n))) { best = n; break; }
      }
    }
    return best;
  }
}
