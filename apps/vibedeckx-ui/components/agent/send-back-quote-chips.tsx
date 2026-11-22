"use client";

import { useState } from "react";
import { CornerUpLeft, RotateCcw, TextQuote, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { isQuoteEdited, type SendBackQuote } from "@/lib/send-back-quote";

interface SendBackQuoteChipsProps {
  quotes: SendBackQuote[];
  onChange: (key: string, text: string) => void;
  onRemove: (key: string) => void;
  /** Unwrap into the composer text as a Markdown quote. */
  onUnwrap: (key: string) => void;
}

const footerButton =
  "inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

/**
 * Quoted branch answers waiting in the source session's composer, as pills in
 * the composer's chip row — an attachment, not a second box inside the input.
 * No hover preview — a long answer never fits one; a click opens the editor
 * as a popover above the composer, so the comment textarea stays visible while trimming.
 * Edits apply as typed: closing never discards.
 *
 * Renders bare pills (no row of its own): the caller owns the shared chip row.
 */
export function SendBackQuoteChips({ quotes, onChange, onRemove, onUnwrap }: SendBackQuoteChipsProps) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  if (quotes.length === 0) return null;
  return (
    <>
      {quotes.map((quote) => {
        const open = openKey === quote.key;
        const edited = isQuoteEdited(quote);
        return (
          <Popover key={quote.key} open={open} onOpenChange={(next) => setOpenKey(next ? quote.key : null)}>
            <span
              data-send-back-quote={quote.key}
              className={cn(
                "inline-flex max-w-56 shrink-0 items-center rounded-full text-xs font-medium transition-colors",
                "bg-amber-500/10 text-amber-700 dark:text-amber-300",
                open && "bg-amber-500/20",
              )}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label="Edit quote"
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-l-full py-0.5 pl-2.5 pr-1 hover:bg-amber-500/10"
                >
                  <CornerUpLeft className="size-3 shrink-0" />
                  <span className="truncate">{quote.agentName} answer</span>
                  {edited && <span className="shrink-0 font-normal opacity-70">· edited</span>}
                </button>
              </PopoverTrigger>
              <button
                type="button"
                onClick={() => onRemove(quote.key)}
                aria-label="Remove quote"
                className="shrink-0 rounded-r-full py-0.5 pl-1 pr-2 hover:bg-amber-500/10"
              >
                <X className="size-3" />
              </button>
            </span>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={8}
              collisionPadding={16}
              className="flex w-[min(560px,calc(100vw-2rem))] flex-col"
              aria-label="Quoted answer"
            >
              <div className="flex items-center gap-1.5 border-b px-3 py-2 text-xs">
                <CornerUpLeft className="size-3 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="font-medium">{quote.agentName}</span>
                <span className="text-muted-foreground">· answer from the branch session</span>
                {edited && <span className="text-muted-foreground">· edited</span>}
                <button
                  type="button"
                  onClick={() => setOpenKey(null)}
                  aria-label="Close"
                  className="ml-auto rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </div>
              <textarea
                value={quote.text}
                onChange={(e) => onChange(quote.key, e.target.value)}
                onKeyDown={(e) => {
                  // The popover is portalled but React events still bubble to
                  // the composer: Enter here is a newline, never a send. That
                  // also stops Radix's document-level Escape, so close by hand.
                  e.stopPropagation();
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setOpenKey(null);
                  }
                }}
                autoFocus
                aria-label="Quoted answer text"
                className="block max-h-[50vh] min-h-40 w-full resize-none bg-transparent px-3 py-2.5 leading-relaxed outline-none [field-sizing:content]"
                style={{ fontSize: "var(--conv-font-size, 14px)" }}
              />
              <div className="flex items-center gap-1 border-t px-2 py-1.5">
                <button
                  type="button"
                  onClick={() => onChange(quote.key, quote.original)}
                  disabled={!edited}
                  className={footerButton}
                >
                  <RotateCcw className="size-3" />
                  Reset to original
                </button>
                <button
                  type="button"
                  onClick={() => { setOpenKey(null); onUnwrap(quote.key); }}
                  className={footerButton}
                >
                  <TextQuote className="size-3" />
                  Convert to text
                </button>
                <button
                  type="button"
                  onClick={() => setOpenKey(null)}
                  className="ml-auto rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  Done
                </button>
              </div>
            </PopoverContent>
          </Popover>
        );
      })}
    </>
  );
}
