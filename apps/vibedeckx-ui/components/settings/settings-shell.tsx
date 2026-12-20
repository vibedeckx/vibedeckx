"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Info } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

// Settings page primitives, after the Claude Design settings view. Each
// section is a header (icon + title + blurb) above its cards — not a separate
// left column, since the rail already lists the sections. Rows reflow on the
// `settings` container query declared by SettingsLayout. Inside a card, settings are rows — label +
// hint on the left, control on the right — separated by hairlines.

type IconType = React.ComponentType<{ className?: string }>;

interface SettingsSectionProps {
  id: string;
  label: string;
  description?: React.ReactNode;
  Icon?: IconType;
  rightSlot?: React.ReactNode;
  children: React.ReactNode;
}

export function SettingsSection({
  id,
  label,
  description,
  Icon,
  rightSlot,
  children,
}: SettingsSectionProps) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-4 py-8 scroll-mt-2 border-t border-border first:border-t-0 first:pt-0"
    >
      <header className="flex flex-row flex-wrap items-center gap-2.5">
        {Icon && (
          <span
            aria-hidden
            className="grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[8px] bg-accent text-accent-foreground dark:bg-primary/15 dark:text-primary"
          >
            <Icon className="h-[15px] w-[15px]" />
          </span>
        )}
        <div className="min-w-[240px] flex-1">
          <h2
            id={`${id}-heading`}
            className="m-0 text-[15px] font-semibold tracking-[-0.015em] text-foreground"
          >
            {label}
          </h2>
          {description && (
            <p className="mt-1 text-[12.5px] leading-[1.55] text-muted-foreground text-pretty">
              {description}
            </p>
          )}
        </div>
        {rightSlot && <div className="shrink-0">{rightSlot}</div>}
      </header>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  );
}

// Every direct child of a card draws the hairline under itself, so rows,
// free-form blocks and the footer can be mixed in any order.
const CARD_ITEM = "border-b border-border/60 last:border-b-0";

export function SettingsCard({
  title,
  aside,
  className,
  children,
}: {
  title?: React.ReactNode;
  /** Right side of the title bar (e.g. a status pill). */
  aside?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-[10px] border border-border bg-card shadow-[var(--shadow-sm-app)]",
        className,
      )}
    >
      {title && <SettingsCardHeading aside={aside}>{title}</SettingsCardHeading>}
      {children}
    </div>
  );
}

/** Uppercase title bar; also usable mid-card to split one card into groups. */
export function SettingsCardHeading({
  aside,
  children,
}: {
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex items-center justify-between gap-3 bg-muted/50 px-4 py-2.5", CARD_ITEM)}>
      <span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
        {children}
      </span>
      {aside}
    </div>
  );
}

interface SettingsRowProps {
  label: React.ReactNode;
  hint?: React.ReactNode;
  htmlFor?: string;
  mono?: boolean;
  /**
   * `fill` gives the control a 240–400px column (inputs, selects);
   * `fit` lets it shrink to its own width (toggles, segmented controls).
   */
  control?: "fill" | "fit";
  /** Extra content under the label/control pair, spanning the full row. */
  below?: React.ReactNode;
  children: React.ReactNode;
}

export function SettingsRow({
  label,
  hint,
  htmlFor,
  mono,
  control = "fill",
  below,
  children,
}: SettingsRowProps) {
  return (
    <div className={cn("px-[18px] py-3.5", CARD_ITEM)}>
      <div
        className={cn(
          "grid items-center gap-x-8 gap-y-2.5",
          control === "fit"
            ? "grid-cols-[minmax(0,1fr)_auto]"
            : "grid-cols-1 @min-[720px]/settings:grid-cols-[minmax(0,1fr)_minmax(240px,400px)]",
        )}
      >
        <div className="min-w-0">
          <label
            htmlFor={htmlFor}
            className={cn(
              "flex items-center gap-2 text-[12.5px] font-medium text-foreground",
              mono && "font-mono text-[12px] tracking-tight",
            )}
          >
            {label}
          </label>
          {hint && (
            <div className="mt-0.5 text-[11.5px] leading-[1.45] text-muted-foreground text-pretty">
              {hint}
            </div>
          )}
        </div>
        <div
          className={cn(
            "flex min-w-0 items-center",
            control === "fill" ? "justify-start @min-[720px]/settings:justify-end" : "justify-end",
          )}
        >
          {children}
        </div>
      </div>
      {below && <div className="mt-3">{below}</div>}
    </div>
  );
}

/** Free-form padded block inside a card (radio groups, notes, pickers). */
export function SettingsCardBlock({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return <div className={cn("px-[18px] py-4", CARD_ITEM, className)}>{children}</div>;
}

/** Inline `code` styling used inside hints. */
export function SettingsCode({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded-[4px] border border-border/60 bg-muted/60 px-1 py-px font-mono text-[10.5px]">
      {children}
    </code>
  );
}

// Pill switch from the design (30×18 track, 14px thumb).
export function SettingsToggle({
  checked,
  onCheckedChange,
  label,
  id,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  id?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative h-[18px] w-[30px] shrink-0 rounded-full transition-colors duration-200",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50",
        checked ? "bg-primary" : "bg-foreground/20",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "absolute left-[2px] top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow-[0_1px_2px_oklch(0_0_0/0.2)] transition-transform duration-200",
          checked && "translate-x-[12px]",
        )}
      />
    </button>
  );
}

export function SettingsSegmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string; Icon?: IconType }>;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex max-w-full flex-wrap gap-0.5 rounded-[8px] border border-border bg-muted/50 p-0.5"
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        const Icon = opt.Icon;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(opt.value)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-[6px] px-3 py-1 text-[12px] font-medium transition-colors",
              "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
              selected
                ? "bg-card text-foreground shadow-[var(--shadow-sm-app)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {Icon && <Icon className="h-3.5 w-3.5" />}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

// Status row used at the bottom of each section to surface inline save/test
// feedback with an icon. Variant controls the color treatment (default /
// success / error) — we lean on the design's status-pill colors.
interface SettingsStatusProps {
  variant?: "default" | "success" | "error";
  icon?: React.ReactNode;
  /** Rendered right after the (truncating) text, so it never gets clipped. */
  trailing?: React.ReactNode;
  children: React.ReactNode;
}

export function SettingsStatus({
  variant = "default",
  icon,
  trailing,
  children,
}: SettingsStatusProps) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-[12px]",
        variant === "default" && "text-muted-foreground bg-muted/40",
        variant === "success" &&
          "text-[color:var(--chart-2)] bg-[color-mix(in_oklch,var(--chart-2)_10%,var(--card))] border border-[color-mix(in_oklch,var(--chart-2)_25%,transparent)]",
        variant === "error" &&
          "text-destructive bg-[color-mix(in_oklch,var(--destructive)_8%,var(--card))] border border-[color-mix(in_oklch,var(--destructive)_25%,transparent)]",
      )}
    >
      {icon && <span className="shrink-0">{icon}</span>}
      <span className="truncate">{children}</span>
      {trailing && <span className="shrink-0 inline-flex">{trailing}</span>}
    </div>
  );
}

// Machines that did not take a per-user setting. One machine reads fine as a
// single line; several would stack into a wall of near-identical rows, so
// they collapse into one summary line with the per-machine detail behind an
// info icon.
export interface SettingsWorkerIssue {
  id: string;
  name: string;
  message: string;
  /** A way to fix it elsewhere (e.g. the machine's Remote Servers row). */
  link?: { label: string; onClick: () => void };
}

function WorkerIssueLink({ link }: { link: NonNullable<SettingsWorkerIssue["link"]> }) {
  return (
    <button
      type="button"
      onClick={link.onClick}
      className="rounded-sm font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      {link.label}
    </button>
  );
}

export function SettingsWorkerIssues({
  issues,
  summary,
}: {
  issues: SettingsWorkerIssue[];
  summary: string;
}) {
  if (issues.length === 0) return null;
  const icon = <AlertTriangle className="h-3.5 w-3.5" />;
  if (issues.length === 1) {
    const [issue] = issues;
    return (
      <SettingsStatus icon={icon} trailing={issue.link && <WorkerIssueLink link={issue.link} />}>
        {issue.name}: {issue.message}
      </SettingsStatus>
    );
  }
  return (
    <SettingsStatus
      icon={icon}
      trailing={
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Show affected machines"
                className="rounded-sm text-muted-foreground/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Info className="h-3.5 w-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-sm text-left text-pretty">
              <ul className="space-y-1">
                {issues.map((issue) => (
                  <li key={issue.id}>
                    <span className="font-medium">{issue.name}</span>: {issue.message}
                    {issue.link && <> · <WorkerIssueLink link={issue.link} /></>}
                  </li>
                ))}
              </ul>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      }
    >
      {summary}
    </SettingsStatus>
  );
}

// Card footer: inline status on the left, actions on the right. Sits as the
// last child of a SettingsCard.
export function SettingsActions({
  status,
  children,
}: {
  status?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-2 bg-muted/30 px-[18px] py-2.5", CARD_ITEM)}>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">{status}</div>
      <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

// ── Layout shell with section nav ───────────────────────────────────────────
// Grouped left rail + scrollable content. The scroller is the `settings`
// container, so sections and rows reflow on the pane's width rather than the
// window's. Active section comes from a scroll-spy on the inner scroller.

export interface SettingsNavItem {
  id: string;
  label: string;
  Icon?: IconType;
  /** Rail group heading; consecutive items with the same group share it. */
  group?: string;
  /** Short pill on the right of the item. */
  badge?: string;
}

interface SettingsLayoutProps {
  nav: SettingsNavItem[];
  children: React.ReactNode;
}

export function SettingsLayout({ nav, children }: SettingsLayoutProps) {
  const [active, setActive] = useState<string>(nav[0]?.id ?? "");
  const scrollRef = useRef<HTMLDivElement>(null);
  // Hold the clicked item active while the smooth scroll passes other
  // sections: a click arms the lock, the first scroll event starts its clock.
  const lockArmed = useRef(false);
  const lockUntil = useRef(0);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onScroll = () => {
      // The view can be mounted while hidden; every rect is 0 then.
      if (root.clientHeight === 0) return;
      if (lockArmed.current) {
        lockArmed.current = false;
        lockUntil.current = Date.now() + 700;
      }
      if (Date.now() < lockUntil.current) {
        // Extend while the smooth scroll is still moving; release once it settles.
        lockUntil.current = Math.max(lockUntil.current, Date.now() + 150);
        return;
      }
      // At the bottom the last sections can never reach the probe line.
      if (root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 4) {
        setActive(nav[nav.length - 1]?.id ?? "");
        return;
      }
      const rootTop = root.getBoundingClientRect().top;
      let current = nav[0]?.id ?? "";
      for (const item of nav) {
        const el = root.querySelector<HTMLElement>(`#${CSS.escape(item.id)}`);
        if (el && el.getBoundingClientRect().top - rootTop <= 120) current = item.id;
      }
      setActive(current);
    };
    onScroll();
    root.addEventListener("scroll", onScroll, { passive: true });
    // Re-measure when the pane is shown or resized (no scroll event fires).
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onScroll);
    resize?.observe(root);
    return () => {
      root.removeEventListener("scroll", onScroll);
      resize?.disconnect();
    };
  }, [nav]);

  const goTo = (id: string) => {
    const root = scrollRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (!el) return;
    const top =
      id === nav[0]?.id
        ? 0
        : el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - 8;
    const target = Math.max(0, Math.min(top, root.scrollHeight - root.clientHeight));
    // Only arm when a scroll will actually happen, or the lock would swallow
    // the user's next manual scroll.
    if (Math.abs(target - root.scrollTop) >= 1) lockArmed.current = true;
    root.scrollTo({ top, behavior: "smooth" });
    setActive(id);
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[232px_minmax(0,1fr)] overflow-hidden">
      <aside className="overflow-y-auto border-r border-border bg-[color:var(--sidebar)]">
        <nav aria-label="Settings sections" className="flex flex-col gap-px px-2.5 py-3.5">
          {nav.map((item, i) => {
            const Icon = item.Icon;
            const isActive = active === item.id;
            const prevGroup = i > 0 ? nav[i - 1].group : undefined;
            const startsGroup = item.group !== prevGroup;
            return (
              <div key={item.id} className="contents">
                {startsGroup &&
                  (item.group ? (
                    <div
                      className={cn(
                        "px-2.5 pb-[5px] text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground",
                        i === 0 ? "pt-0.5" : "pt-3",
                      )}
                    >
                      {item.group}
                    </div>
                  ) : (
                    i > 0 && <div aria-hidden className="mx-1.5 my-2.5 h-px bg-border" />
                  ))}
                <button
                  type="button"
                  onClick={() => goTo(item.id)}
                  aria-current={isActive ? "true" : undefined}
                  className={cn(
                    "flex w-full items-center gap-[9px] rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px]",
                    "transition-colors duration-100",
                    isActive
                      ? "bg-card font-medium text-foreground shadow-[var(--shadow-sm-app)]"
                      : "text-foreground/75 hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  {Icon && (
                    <Icon
                      className={cn(
                        "h-[13px] w-[13px] shrink-0",
                        isActive ? "text-primary" : "text-muted-foreground",
                      )}
                    />
                  )}
                  <span className="truncate">{item.label}</span>
                  {item.badge && (
                    <span className="ml-auto shrink-0 rounded-full bg-[color-mix(in_oklch,var(--chart-3)_14%,transparent)] px-1.5 py-px text-[10.5px] font-medium text-[color:var(--chart-3)]">
                      {item.badge}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </nav>
      </aside>
      <div ref={scrollRef} className="@container/settings relative overflow-y-auto px-10 pt-6 pb-40">
        <div className="mx-auto max-w-[880px]">{children}</div>
      </div>
    </div>
  );
}
