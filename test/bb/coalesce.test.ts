import { describe, expect, it, vi } from "vitest";
import { coalesce, throttleByKey } from "../../extensions/bb/coalesce.js";

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

describe("coalesce", () => {
  it("joins identical calls until the pass settles, then starts a fresh one", async () => {
    const gates = [deferred<string>(), deferred<string>()];
    const keys: string[] = [];
    const read = coalesce(
      (id: string) => id,
      async (id: string) => {
        keys.push(id);
        return gates[keys.length - 1]?.promise as Promise<string>;
      },
    );
    const calls = [read("a"), read("a"), read("a")];
    expect(keys).toEqual(["a"]);
    gates[0]?.resolve("one");
    expect(await Promise.all(calls)).toEqual(["one", "one", "one"]);

    const later = read("a");
    expect(keys).toEqual(["a", "a"]);
    gates[1]?.resolve("two");
    expect(await later).toBe("two");
  });

  it("keeps different keys apart and preserves each result", async () => {
    const read = coalesce(
      (ids: string[]) => JSON.stringify(ids),
      async (ids: string[]) => ids.join(","),
    );
    expect(await Promise.all([read(["a", "b"]), read(["b", "a"]), read(["a", "b"])])).toEqual(["a,b", "b,a", "a,b"]);
  });

  it("starts a new pass after invalidate, and the old pass settling does not clear it", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    let passes = 0;
    const read = coalesce(
      () => "all",
      async () => {
        const pass = passes++ === 0 ? first : second;
        return pass.promise;
      },
    );
    const before = read(undefined);
    read.invalidate();
    const after = read(undefined);
    expect(passes).toBe(2);
    first.resolve("before");
    expect(await before).toBe("before");
    // The invalidated pass settling must not remove the pass that replaced it.
    expect(read(undefined)).toBe(after);
    second.resolve("after");
    expect(await after).toBe("after");
    expect(await read(undefined)).toBe("after");
  });

  it("forgets a rejected pass so the next call retries", async () => {
    let attempts = 0;
    const read = coalesce(
      () => "one",
      async () => {
        attempts++;
        if (attempts === 1) throw new Error("nope");
        return "ok";
      },
    );
    await expect(read(undefined)).rejects.toThrow("nope");
    expect(await read(undefined)).toBe("ok");
    expect(attempts).toBe(2);
  });
});

describe("throttleByKey", () => {
  it("runs a key at once, folds calls inside the window into one run at its end, and keeps keys apart", async () => {
    vi.useFakeTimers();
    try {
      const runs: string[] = [];
      const throttled = throttleByKey(1_000, (key) => void runs.push(key));
      await throttled("a");
      expect(throttled("a")).toBeUndefined();
      throttled("a");
      await throttled("b");
      expect(runs).toEqual(["a", "b"]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runs).toEqual(["a", "b", "a"]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runs).toEqual(["a", "b", "a"]);
      throttled("a");
      throttled("a");
      throttled.dispose();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runs).toEqual(["a", "b", "a", "a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels one key's window without its trailing run and leaves the others", async () => {
    vi.useFakeTimers();
    try {
      const runs: string[] = [];
      const throttled = throttleByKey(1_000, (key) => void runs.push(key));
      await throttled("a");
      await throttled("b");
      throttled("a");
      throttled("b");
      throttled.cancel("a");
      throttled.cancel("missing");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runs).toEqual(["a", "b", "b"]);
      // A fresh call after cancel runs at once instead of waiting for the old window.
      await throttled("a");
      expect(runs).toEqual(["a", "b", "b", "a"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
