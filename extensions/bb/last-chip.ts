import { discountsOf } from "./prefs.js";

/**
 * What the chip last showed for a thread, kept on this device so a thread opened again shows its
 * figure at once while the first read is under way. Only the chip's face is kept, never figures the
 * card or a budget decision reads: the first answer replaces it.
 */
export interface LastChip {
  tone: "default" | "near" | "over";
  value: string;
  unit: string | null;
  /** The budget suffix (" / $10") of a chip near or over budget; a delta is never kept. */
  budget: string | null;
  progress: number | null;
  tokenOnly: boolean;
  /** The settings the figure was priced and budgeted with; a figure kept under other settings is not shown. */
  basis: string;
  at: number;
}

export const LAST_CHIP_KEY = "burn.chip.last";
/** Threads kept; the ones seen longest ago go first. A kept chip is about 150 bytes. */
export const LAST_CHIP_MAX = 300;
const THREAD_ID = /^thr_[0-9a-z]{6,40}$/;
const TONES = new Set(["default", "near", "over"]);

/** The settings a chip's figure and tone depend on: discounts, price overrides and the Thread budget. */
export function chipBasis(values: Record<string, unknown> | undefined): string {
  const v = values ?? {};
  return JSON.stringify([discountsOf(v), v.priceOverrides ?? null, v.threadBudget ?? null]);
}

const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

function isLastChip(value: unknown): value is LastChip {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.tone === "string" && TONES.has(v.tone) &&
    typeof v.value === "string" && v.value.length > 0 && v.value.length <= 24 &&
    (v.unit === null || typeof v.unit === "string") &&
    (v.budget === null || typeof v.budget === "string") &&
    (v.progress === null || (typeof v.progress === "number" && v.progress >= 0 && v.progress <= 1)) &&
    typeof v.tokenOnly === "boolean" &&
    typeof v.basis === "string" &&
    typeof v.at === "number" && Number.isFinite(v.at)
  );
}

function readAll(): Record<string, LastChip> {
  const raw = localStorage.getItem(LAST_CHIP_KEY);
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const kept: Record<string, LastChip> = {};
    for (const [id, chip] of Object.entries(parsed)) if (THREAD_ID.test(id) && isLastChip(chip)) kept[id] = chip;
    return kept;
  } catch {
    return {};
  }
}

/** The chip last shown for the thread under the same settings, or null. */
export function readLastChip(threadId: string, basis: string): LastChip | null {
  try {
    const chip = readAll()[threadId];
    return chip !== undefined && chip.basis === basis ? chip : null;
  } catch {
    // Storage is blocked in some sandboxed frames; the chip then shows that it is loading.
    return null;
  }
}

/** How often an unchanged chip's time is moved on, so a thread opened often is not the first to go. */
const TOUCH_MS = 24 * 60 * 60_000;

/** Keeps the chip's face for the thread; writes nothing when it is unchanged and was kept within a day. */
export function saveLastChip(threadId: string, chip: LastChip): void {
  try {
    const all = readAll();
    const held = all[threadId];
    if (
      held !== undefined && held.tone === chip.tone && held.value === chip.value && held.unit === chip.unit &&
      held.budget === chip.budget && held.progress === chip.progress && held.tokenOnly === chip.tokenOnly && held.basis === chip.basis &&
      chip.at - held.at < TOUCH_MS
    ) return;
    all[threadId] = chip;
    const ids = Object.keys(all);
    if (ids.length > LAST_CHIP_MAX) {
      ids.sort((a, b) => (all[a]?.at ?? 0) - (all[b]?.at ?? 0));
      for (const id of ids.slice(0, ids.length - LAST_CHIP_MAX)) delete all[id];
    }
    localStorage.setItem(LAST_CHIP_KEY, JSON.stringify(all));
  } catch (cause) {
    console.warn(`Burn: remembering the chip's figure failed: ${errorText(cause)}`);
  }
}

/** Drops the thread's kept chip, as when bb says it has no usage yet. */
export function forgetLastChip(threadId: string): void {
  try {
    const all = readAll();
    if (all[threadId] === undefined) return;
    delete all[threadId];
    localStorage.setItem(LAST_CHIP_KEY, JSON.stringify(all));
  } catch {
    // Nothing kept, or storage is blocked: nothing to drop.
  }
}
