'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

/** A command or path in full, wrapped, with a Copy button. */
export function CopyField({ value, shown, label }: {
  value: string;
  /** What to display when it differs from what is copied (a masked token). */
  shown?: string;
  /** Names the button: "Copy {label}". */
  label: string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [revealed, setRevealed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      setState('failed');
      return;
    }
    setState('copied');
    setRevealed(false);
    timer.current = setTimeout(() => setState('idle'), 2000);
  };

  return (
    <div>
      <div className="flex items-start gap-2 rounded-[8px] border border-border bg-muted/40 py-1.5 pr-1.5 pl-2.5">
        <code className="min-w-0 flex-1 py-[3px] font-mono text-[11.5px] leading-[1.55] text-foreground/80 wrap-anywhere">
          {revealed ? value : shown ?? value}
        </code>
        <Button type="button" variant="outline" size="xs" className="h-[26px] text-[12px]" aria-label={`Copy ${label}`} onClick={() => void copy()}>
          {state === 'copied' ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {state === 'failed' && (
        <p role="alert" className="mt-1 text-[12px] text-destructive">
          Couldn’t copy.{' '}
          {/* The full text may hold a secret: only the user puts it on screen. */}
          {shown !== undefined && (
            <button
              type="button"
              className="rounded-sm font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => setRevealed(!revealed)}
            >
              {revealed ? 'Hide the token' : 'Show the full text, including the token'}
            </button>
          )}
          {(revealed || shown === undefined) && ' Select the text and copy it yourself.'}
        </p>
      )}
    </div>
  );
}
