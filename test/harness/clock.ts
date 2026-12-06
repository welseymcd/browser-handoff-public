// A fake clock for the service's wait and idle timers: time moves only when a test advances it.
import type { Clock } from "../../src/service";

export function fakeClock(start = Date.parse("2026-12-05T09:00:00Z")) {
  let now = start;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: Clock = {
    setTimeout(fn, ms) {
      timers.set(++next, { at: now + ms, fn });
      return next;
    },
    clearTimeout(t) {
      timers.delete(t as number);
    },
    now: () => now,
  };
  return {
    clock,
    /** How many timers are waiting to fire. */
    pending: () => timers.size,
    /** Moves time forward, firing every timer that falls due, in order. */
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
  };
}
