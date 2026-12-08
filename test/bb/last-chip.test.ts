// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { chipBasis, forgetLastChip, LAST_CHIP_KEY, LAST_CHIP_MAX, type LastChip, readLastChip, saveLastChip } from "../../extensions/bb/last-chip.js";

const BASIS = chipBasis({});
const chip = (over: Partial<LastChip> = {}): LastChip => ({
  tone: "default", value: "$4.82", unit: null, budget: null, progress: null, tokenOnly: false, basis: BASIS, at: 1_000, ...over,
});
const id = (n: number) => `thr_${String(n).padStart(8, "0")}`;

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("the chip's last figure", () => {
  it("keeps a thread's chip and gives it back under the same settings only", () => {
    saveLastChip(id(1), chip());
    expect(readLastChip(id(1), BASIS)).toEqual(chip());
    expect(readLastChip(id(2), BASIS)).toBeNull();
    expect(readLastChip(id(1), chipBasis({ discount: 20 }))).toBeNull();
    expect(readLastChip(id(1), chipBasis({ threadBudget: 10 }))).toBeNull();
    expect(readLastChip(id(1), chipBasis({ priceOverrides: "{}" }))).toBeNull();
  });

  it("reads nothing from a broken or foreign entry, and keeps the valid threads beside one", () => {
    localStorage.setItem(LAST_CHIP_KEY, "{not json");
    expect(readLastChip(id(1), BASIS)).toBeNull();
    localStorage.setItem(LAST_CHIP_KEY, JSON.stringify({ [id(1)]: { ...chip(), tone: "purple" }, [id(2)]: chip(), "../x": chip() }));
    expect(readLastChip(id(1), BASIS)).toBeNull();
    expect(readLastChip(id(2), BASIS)).toEqual(chip());
    saveLastChip(id(3), chip());
    expect(Object.keys(JSON.parse(localStorage.getItem(LAST_CHIP_KEY) ?? "{}")).sort()).toEqual([id(2), id(3)]);
  });

  it(`keeps the ${LAST_CHIP_MAX} threads seen most recently`, () => {
    for (let n = 0; n <= LAST_CHIP_MAX; n++) saveLastChip(id(n), chip({ at: 1_000 + n }));
    expect(readLastChip(id(0), BASIS)).toBeNull();
    expect(readLastChip(id(1), BASIS)).not.toBeNull();
    expect(readLastChip(id(LAST_CHIP_MAX), BASIS)).not.toBeNull();
    expect(Object.keys(JSON.parse(localStorage.getItem(LAST_CHIP_KEY) ?? "{}"))).toHaveLength(LAST_CHIP_MAX);
  });

  it("writes nothing for an unchanged chip within a day, and moves its time on after one", () => {
    saveLastChip(id(1), chip());
    const set = vi.spyOn(Storage.prototype, "setItem");
    saveLastChip(id(1), chip({ at: 2_000 }));
    expect(set).not.toHaveBeenCalled();
    saveLastChip(id(1), chip({ value: "$5.13", at: 3_000 }));
    expect(set).toHaveBeenCalledTimes(1);
    saveLastChip(id(1), chip({ value: "$5.13", at: 3_000 + 24 * 60 * 60_000 }));
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("forgets a thread's chip", () => {
    saveLastChip(id(1), chip());
    saveLastChip(id(2), chip());
    forgetLastChip(id(1));
    expect(readLastChip(id(1), BASIS)).toBeNull();
    expect(readLastChip(id(2), BASIS)).not.toBeNull();
  });

  it("shows nothing and keeps nothing when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(readLastChip(id(1), BASIS)).toBeNull();
    saveLastChip(id(1), chip());
    forgetLastChip(id(1));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
