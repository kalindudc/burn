export interface Coalesced<Input, Output> {
  (input: Input): Promise<Output>;
  /** Forget passes now in flight that `match` picks, so a call after an update starts a fresh pass instead of joining them. */
  invalidate(match?: (key: string) => boolean): void;
}

/**
 * One pass per distinct key: a read already under way is joined instead of
 * started again. A pass is forgotten on invalidation or once it settles, so a
 * call after an update never receives figures from before that update.
 */
export function coalesce<Input, Output>(key: (input: Input) => string, run: (input: Input) => Promise<Output>): Coalesced<Input, Output> {
  const pending = new Map<string, Promise<Output>>();
  const call = (input: Input): Promise<Output> => {
    const id = key(input);
    const under = pending.get(id);
    if (under !== undefined) return under;
    const tracked = run(input).finally(() => {
      if (pending.get(id) === tracked) pending.delete(id);
    });
    pending.set(id, tracked);
    return tracked;
  };
  call.invalidate = (match: (key: string) => boolean = () => true): void => {
    for (const id of [...pending.keys()]) if (match(id)) pending.delete(id);
  };
  return call;
}

export interface Throttled {
  /** The run started now, or undefined when the call was folded into the window's last run. */
  (key: string): Promise<void> | undefined;
  /** Close the key's window without its trailing run, as when its thread is deleted. */
  cancel(key: string): void;
  /** Drop every window still open, so nothing runs after the plugin stops. */
  dispose(): void;
}

/**
 * Runs `run(key)` at once for a key not called within the last `ms`, and folds
 * every later call for that key inside the window into one run when it ends.
 * A thread's events arrive up to once a second while its agent works; its
 * figures do not need to follow every one of them.
 */
export function throttleByKey(ms: number, run: (key: string) => Promise<void> | void): Throttled {
  const open = new Map<string, { again: boolean; timer: ReturnType<typeof setTimeout> }>();
  const start = (key: string): void => {
    const timer = setTimeout(() => {
      const held = open.get(key);
      open.delete(key);
      if (held?.again) {
        start(key);
        void Promise.resolve(run(key)).catch(() => undefined);
      }
    }, ms);
    open.set(key, { again: false, timer });
  };
  const call = (key: string): Promise<void> | undefined => {
    if (ms > 0) {
      const held = open.get(key);
      if (held !== undefined) {
        held.again = true;
        return undefined;
      }
      start(key);
    }
    return Promise.resolve(run(key));
  };
  call.cancel = (key: string): void => {
    const held = open.get(key);
    if (held === undefined) return;
    clearTimeout(held.timer);
    open.delete(key);
  };
  call.dispose = (): void => {
    for (const held of open.values()) clearTimeout(held.timer);
    open.clear();
  };
  return call;
}
