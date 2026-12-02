import { type PluginThreadHeaderActionProps, useBbNavigate, useSettings } from "@get-bb/plugin-sdk/app";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { budgetFraction, budgetState } from "../../src/budget.js";
import { formatAgo, formatAmount, formatBudget, formatCost, formatDelta, formatTokens, isTokenOnly } from "../../src/format.js";
import { BurnCard } from "./card.js";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover.js";
import type { UsageAnswer } from "./contract.js";
import { useFooterMount } from "./footer.js";
import { FlameIcon } from "./icon.js";
import { chipBasis, forgetLastChip, type LastChip, readLastChip, saveLastChip } from "./last-chip.js";
import { cn } from "./lib/utils.js";
import { openPanelIn, registerPanelOpener } from "./panel-requests.js";
import { readPrefs } from "./prefs.js";
import { copySummary } from "./summary.js";
import { useNow, useUsage } from "./usage.js";

/** A working thread whose figures have not changed for this long says so in the chip's tooltip. */
export const STALE_MS = 5 * 60_000;
const FRESH_MS = 6000;
const FADE_MS = 600;

export type ChipTone = "default" | "near" | "over" | "waiting" | "loading";

export interface ChipView {
  tone: ChipTone;
  value: string;
  unit: string | null;
  /** The delta or the budget (" / $10"). */
  suffix: { kind: "delta" | "budget"; text: string } | null;
  /** How far along the budget (at most 1), for the line under a chip near or over it. */
  progress: number | null;
  running: boolean;
  /**
   * Working with no new usage for STALE_MS. Only the tooltip says so: a long tool call is quiet
   * too, and bb, not the log, says whether the thread is working.
   */
  stale: boolean;
  tokenOnly: boolean;
  /**
   * The first read for the thread is under way. The chip shows the figure it last showed here, if any,
   * and pulses softly until the answer replaces it.
   */
  loading: boolean;
  label: string;
  title: string;
}

const WAITING_TITLE = "Waiting for the first model call. Burn shows the thread's cost once it has used a model.";

/** What the chip shows for an answer; pure so every state can be tested. */
export function chipView(answer: UsageAnswer | null, opts: { now: number; fresh: boolean; chipShows: "delta" | "cost" }): ChipView {
  const report = answer?.report ?? null;
  const missing = answer?.missingLog ?? null;
  if (report === null && missing !== null) {
    const where = missing.searched.length > 0 ? ` It looked in ${missing.searched.join(", ")}.` : "";
    return {
      tone: "waiting",
      value: "—",
      unit: null,
      suffix: null,
      progress: null,
      running: false,
      stale: false,
      tokenOnly: false,
      loading: false,
      label: "Thread cost: Burn cannot find this thread's session log. Click for details.",
      title: `Burn cannot find this thread's pi session log, though the thread has finished a turn.${where} Click for details.`,
    };
  }
  if (report === null) {
    return {
      tone: "waiting",
      value: "—",
      unit: null,
      suffix: null,
      progress: null,
      running: false,
      stale: false,
      tokenOnly: false,
      loading: false,
      label: "Thread cost: waiting for the first model call. Click for details.",
      title: WAITING_TITLE,
    };
  }
  const tokenOnly = isTokenOnly(report);
  const t = report.tokens;
  const value = tokenOnly ? formatTokens(t.input + t.output + t.cacheRead + t.cacheWrite) : formatCost(report);
  const reportedAt = answer?.reportedAt ?? opts.now;
  // A Claude Code turn can run for minutes before bb records its usage, so silence there is not a stall.
  const stale = answer?.source !== "events" && report.running && opts.now - reportedAt >= STALE_MS;
  const budget = answer?.budget?.amount ?? null;
  const budgetCost = answer?.budget?.includeChildren ? answer.family.total : report.cost.total;
  const state = tokenOnly ? "none" : budgetState(budgetCost, budget);
  const tone: ChipTone = state === "near" || state === "over" ? state : "default";
  const running = report.running;
  let suffix: ChipView["suffix"] = null;
  if (tone !== "default" && budget !== null) suffix = { kind: "budget", text: `/ ${formatBudget(budget)}` };
  else if (opts.chipShows === "delta" && !tokenOnly && (running || opts.fresh)) suffix = { kind: "delta", text: formatDelta(answer?.family.lastTurnCost ?? report.lastTurnCost) };
  const total = `${value}${tokenOnly ? " tok" : ""}`;
  const budgetNote = budget !== null && !tokenOnly
    ? answer?.budget?.includeChildren ? `; ${formatAmount(budgetCost, answer.family.estimated)} of ${formatBudget(budget)} including children` : ` of ${formatBudget(budget)}`
    : "";
  const estimate = report.estimated ? " Estimated from list prices." : "";
  const quiet = stale ? ` Burn has seen no new usage for ${formatAgo(reportedAt, opts.now)}.` : "";
  return {
    tone,
    value,
    unit: tokenOnly ? "tok" : null,
    suffix,
    progress: tone === "default" ? null : Math.min(1, budgetFraction(budgetCost, budget) ?? 0),
    running,
    stale,
    tokenOnly,
    loading: false,
    label: `Thread cost ${total}${budgetNote}. Click for the breakdown.`,
    title: `Thread cost ${total}${budgetNote}${running ? ", the thread is working" : ""}.${quiet} Click for the breakdown.${estimate}`,
  };
}

/**
 * What the chip shows before the thread's first answer: the figure it last showed here, or a dash.
 * Both pulse while the read is under way; after a failed read the last figure stays, still and marked as such.
 */
export function loadingView(last: LastChip | null, opts: { now: number; failed?: string | null }): ChipView {
  const failed = opts.failed ?? null;
  if (last === null) {
    return {
      tone: "loading",
      value: "—",
      unit: null,
      suffix: null,
      progress: null,
      running: false,
      stale: false,
      tokenOnly: false,
      loading: failed === null,
      label: failed === null ? "Thread cost: loading. Click for details." : "Thread cost unavailable. Click for details.",
      title: failed === null ? "Loading the thread's cost." : `Burn could not load the figures: ${failed}`,
    };
  }
  const total = `${last.value}${last.tokenOnly ? " tok" : ""}`;
  const seen = formatAgo(last.at, opts.now);
  return {
    tone: last.tone,
    value: last.value,
    unit: last.unit,
    suffix: last.budget !== null && last.tone !== "default" ? { kind: "budget", text: last.budget } : null,
    progress: last.tone === "default" ? null : last.progress,
    running: false,
    stale: failed !== null,
    tokenOnly: last.tokenOnly,
    loading: failed === null,
    label: failed === null
      ? `Thread cost ${total} when last seen, updating. Click for the breakdown.`
      : `Thread cost ${total} when last seen; Burn could not update it. Click for details.`,
    title: failed === null
      ? `Thread cost ${total} when last seen here ${seen}; updating.`
      : `Thread cost ${total} when last seen here ${seen}. Burn could not update it: ${failed}`,
  };
}

/** The chip's face to keep for the next time the thread is opened, or null for one with no figure yet. */
export function lastChipOf(view: ChipView, basis: string, now: number): LastChip | null {
  if (view.loading || view.tone === "waiting" || view.tone === "loading") return null;
  return {
    tone: view.tone,
    value: view.value,
    unit: view.unit,
    budget: view.suffix?.kind === "budget" ? view.suffix.text : null,
    progress: view.progress,
    tokenOnly: view.tokenOnly,
    basis,
    at: now,
  };
}

/** "in" for a few seconds after the total changes (not on the first report), then "out" while it fades. */
function useFreshness(total: number | null): "in" | "out" | null {
  const [phase, setPhase] = useState<"in" | "out" | null>(null);
  const last = useRef<number | null>(null);
  useEffect(() => {
    const prev = last.current;
    last.current = total;
    if (prev === null || total === null || total === prev) return;
    setPhase("in");
    const fade = setTimeout(() => setPhase("out"), FRESH_MS - FADE_MS);
    const gone = setTimeout(() => setPhase(null), FRESH_MS);
    return () => {
      clearTimeout(fade);
      clearTimeout(gone);
    };
  }, [total]);
  return phase;
}

const TONES: Record<ChipTone, { chip: string; flame: string }> = {
  default: { chip: "bg-state-hover text-foreground", flame: "text-warning" },
  near: { chip: "bg-warning/15 text-warning-text", flame: "text-warning" },
  over: { chip: "bg-destructive/15 text-destructive-text", flame: "text-destructive" },
  waiting: { chip: "border-dashed border-border bg-transparent text-muted-foreground", flame: "text-muted-foreground" },
  loading: { chip: "bg-state-hover text-muted-foreground", flame: "text-muted-foreground" },
};

/** "compact" is the flame alone, for a phone's header, where the full chip leaves no room for the title. */
type Placement = "footer" | "header" | "compact";

function ChipFace({ view, fresh, placement }: { view: ChipView; fresh: "in" | "out" | null; placement: Placement }) {
  const tone = TONES[view.tone];
  const suffix = view.suffix;
  const flame = view.tokenOnly ? "text-muted-foreground" : tone.flame;
  if (placement === "compact") return <FlameIcon className={cn("size-4", flame)} />;
  return (
    <>
      <FlameIcon className={flame} />
      <b className="font-semibold">{view.value}</b>
      {view.unit !== null ? <span className="text-muted-foreground">{view.unit}</span> : null}
      {suffix !== null ? (
        <span
          data-suffix={suffix.kind}
          className={cn(
            suffix.kind === "delta" ? "text-muted-foreground" : "opacity-80",
            suffix.kind === "delta" && fresh === "in" && !view.running && "text-success animate-in fade-in-0 slide-in-from-bottom-1 duration-300",
            suffix.kind === "delta" && fresh === "out" && !view.running && "text-success opacity-0 transition-opacity duration-500",
            "motion-reduce:animate-none motion-reduce:transition-none",
          )}
        >
          {suffix.text}
        </span>
      ) : null}
      {view.progress !== null ? (
        <i
          aria-hidden="true"
          className="absolute bottom-0 left-0 h-0.5 bg-current opacity-70"
          style={{ width: `${view.progress * 100}%` }}
        />
      ) : null}
      {view.running ? <span aria-hidden="true" data-burn-shimmer="" data-placement={placement} className="pointer-events-none absolute inset-0" /> : null}
    </>
  );
}

function BurnChip({ threadId, answer, error, placement }: { threadId: string; answer: UsageAnswer | null; error: string | null; placement: Placement }) {
  const settings = useSettings().values;
  const prefs = readPrefs(settings);
  const basis = chipBasis(settings);
  const navigate = useBbNavigate();
  const now = useNow(30_000);
  const fresh = useFreshness(answer?.report ? answer.report.cost.total + (answer.family.total ?? 0) : null);
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const answered = answer !== null;
  // Read once per thread and settings, before the first paint, so a thread opened again never flashes a dash.
  const last = useMemo(() => (answered ? null : readLastChip(threadId, basis)), [threadId, basis, answered]);
  // Before the first answer: the last figure (or a dash) while loading; after a failed read, the last figure if there is one.
  const view = answer === null
    ? loadingView(last, { now, failed: error })
    : chipView(answer, { now, fresh: fresh !== null, chipShows: prefs.chipShows });
  // Keep the settings stamp captured when this answer arrived.
  const answerBasis = useMemo(() => basis, [threadId, answer]);
  const kept = answer === null ? null : lastChipOf(view, answerBasis, Date.now());
  const keptKey = kept === null ? null : JSON.stringify([kept.tone, kept.value, kept.unit, kept.budget, kept.progress, kept.tokenOnly, kept.basis]);
  const noUsage = answer !== null && answer.report === null;
  // `kept` is rebuilt every render; keptKey says when what it holds changed.
  useEffect(() => {
    if (kept !== null) saveLastChip(threadId, kept);
    else if (noUsage) forgetLastChip(threadId);
  }, [threadId, keptKey, noUsage]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-burn-chip-button=""
          data-placement={placement}
          data-tone={view.tone}
          data-running={view.running ? "" : undefined}
          data-loading={view.loading ? "" : undefined}
          aria-busy={view.loading || undefined}
          aria-label={view.label}
          title={view.title}
          className={cn(
            "relative inline-flex shrink-0 cursor-pointer items-center overflow-hidden rounded-full border border-transparent text-xs whitespace-nowrap tabular-nums",
            "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:ring-1 data-[state=open]:ring-ring",
            placement === "compact" ? "size-7 justify-center" : "gap-1 pr-2 pl-1.5",
            placement === "footer" ? "h-5" : placement === "header" && "h-6",
            TONES[view.tone].chip,
          )}
        >
          <ChipFace view={view} fresh={fresh} placement={placement} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        side={placement === "footer" ? "top" : "bottom"}
        align="end"
        className="w-[340px] p-0"
        aria-label="Burn: what this thread cost"
        onOpenAutoFocus={(event) => {
          // Start on the dialog, not the price button: its focus opens the calculation.
          // Tab still reaches the price and exposes the tooltip intentionally.
          event.preventDefault();
          contentRef.current?.focus();
        }}
      >
        <BurnCard
          answer={answer}
          loading={answer === null && error === null}
          error={error}
          threadId={threadId}
          defaultBudget={prefs.threadBudget}
          discounted={prefs.discounted}
          now={now}
          onOpenDetails={() => {
            setOpen(false);
            openPanelIn(navigate, null);
          }}
          onCopy={async () => (answer?.report ? copySummary(answer.report, answer.title, answer.budget) : false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * A thread header action, which bb always mounts, unlike a prompt-box action. It shows the chip beside
 * the context circle under the prompt box, or here in the header when that row is not on screen. A phone
 * shows that row only while the prompt box is expanded, and its header is too narrow for the chip, so
 * there the header gets the flame alone. It stays mounted either way, so the chip moves to the row once it appears.
 */
export function BurnHeaderAction({ threadId, isCompactViewport }: PluginThreadHeaderActionProps): ReactNode {
  const prefs = readPrefs(useSettings().values);
  const navigate = useBbNavigate();
  const { answer, error } = useUsage(threadId, { withChildren: true });
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const mount = useFooterMount(prefs.chip ? anchor : null);
  useEffect(() => registerPanelOpener(threadId, (params) => openPanelIn(navigate, params)), [threadId, navigate]);
  const placement: Placement = mount !== null ? "footer" : isCompactViewport ? "compact" : "header";
  const chip = prefs.chip ? <BurnChip threadId={threadId} answer={answer} error={error} placement={placement} /> : null;
  return (
    <span ref={setAnchor} className={prefs.chip && mount === null ? "inline-flex items-center" : "hidden"}>
      {chip !== null && mount !== null ? createPortal(chip, mount) : chip}
    </span>
  );
}
