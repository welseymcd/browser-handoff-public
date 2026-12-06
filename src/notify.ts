// What the owner's devices are told about a handoff, and when: once when it is created, once more
// with sound at half the wait if nobody has opened it, and silently with how it ended. All three
// share the handoff id as collapse id, so each replaces the one before. Nothing from the page.
import { type apnsSender, deviceGone, NoAnswer, type Push, type PushResult } from "./apns";
import type { Device, Environment, openDevices } from "./devices";

export type Notice = {
  id: string;
  consumer: string;
  reason: string;
  site: string;
  link: string;
  /** Unix ms when the wait runs out; Apple stops delivering the first two after that. */
  waitEnds: number;
};

const ENDED: Record<string, string> = {
  resolved: "Done",
  gave_up: "Can't solve",
  timed_out: "Timed out",
  cancelled: "Cancelled",
  failed: "Failed",
};

/**
 * Delays before the second, third and fourth try of a push that got no answer from Apple, or a 429
 * or 5xx: four tries over about 65 s. That is well inside every push's expiration (the wait for the
 * first two, which a handoff's end supersedes anyway; 24 hours for the end update), so no expiration
 * check is needed. Anything else Apple says (400, 403, 410, a dead token) is final.
 */
export const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

/** Timers the retries wait on; the service's injectable clock. */
type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void };

const retryable = (r: PushResult | Error) =>
  r instanceof Error ? r instanceof NoAnswer : r.status === 429 || r.status >= 500;

export function notifier(
  devices: ReturnType<typeof openDevices>,
  sender: ReturnType<typeof apnsSender>,
  clock: Timers,
) {
  /**
   * Per handoff, the newest push (`gen`), retries waiting to fire, and tries on their way to Apple.
   * A newer push for the handoff drops the older one's waiting retries, and is sent only once the
   * older one's tries in flight have settled, so Apple always gets the newest one last.
   */
  type Lane = { gen: number; waiting: Map<unknown, () => void>; inFlight: Set<Promise<unknown>> };
  const lanes = new Map<string, Lane>();
  let stopped = false;
  const drop = (lane: Lane) => {
    for (const [t, cancel] of lane.waiting) {
      clock.clearTimeout(t);
      cancel();
    }
    lane.waiting.clear();
  };

  /** Sends one push to each device; resolves to the names of the devices Apple accepted it for. */
  async function toEach(
    kind: string,
    n: Notice,
    targets: Device[],
    push: Push,
    onSent?: (name: string) => void,
  ): Promise<string[]> {
    let lane = lanes.get(n.id);
    if (!lane) lanes.set(n.id, (lane = { gen: 0, waiting: new Map(), inFlight: new Set() }));
    const l = lane;
    const gen = ++l.gen;
    drop(l);
    await Promise.all(l.inFlight);
    // A newer push came while this one waited. (Stopping still lets a first try out: the end
    // update the service sends for each handoff as it stops.)
    if (gen !== l.gen) return [];
    const current = () => gen === l.gen && !stopped;

    /** The device's name once Apple accepts the push, or null. */
    async function deliver(d: Device): Promise<string | null> {
      const said = `push ${kind} for ${n.id} to ${d.name}`;
      for (let attempt = 1; ; attempt++) {
        const p = sender.send(d.environment, d.token, push).catch((e: Error) => e);
        l.inFlight.add(p);
        const r = await p;
        l.inFlight.delete(p);
        if (!(r instanceof Error) && r.status === 200) {
          onSent?.(d.name);
          return d.name;
        }
        const what =
          r instanceof Error ? ` failed: ${r.message}` : `: Apple answered ${r.status} ${r.reason}`.trimEnd();
        const delay = RETRY_DELAYS_MS[attempt - 1];
        if (!retryable(r) || delay === undefined || !current()) {
          const end = !retryable(r)
            ? ""
            : !current()
              ? `; not retried, ${stopped ? "the service is stopping" : "a newer push replaces it"}`
              : `; gave up after ${attempt} tries`;
          console.error(`${said}${what}${end}`);
          if (!(r instanceof Error) && deviceGone(r)) {
            devices.remove(d.token);
            console.error(`device ${d.name} removed: Apple says it is gone (${r.reason || r.status})`);
          }
          return null;
        }
        console.error(
          `${said}${what}; try ${attempt + 1} of ${RETRY_DELAYS_MS.length + 1} in ${delay / 1000} s`,
        );
        const go = await new Promise<boolean>((resolve) => {
          const t = clock.setTimeout(() => {
            l.waiting.delete(t);
            resolve(true);
          }, delay);
          l.waiting.set(t, () => resolve(false));
        });
        if (!go) {
          console.error(
            `${said}: retry dropped, ${stopped ? "the service is stopping" : "a newer push replaces it"}`,
          );
          return null;
        }
      }
    }

    const off = new Set<Environment>();
    const sent = await Promise.all(
      targets.map((d) => {
        if (sender.has(d.environment)) return deliver(d);
        off.add(d.environment);
        return null;
      }),
    );
    if (gen === l.gen) lanes.delete(n.id);
    for (const e of off)
      console.error(`pushes are off for ${e} devices: no ${e} Apple push key in the environment`);
    const names = sent.filter((s): s is string => s !== null);
    if (names.length) console.error(`push ${kind} for ${n.id} sent to ${names.join(", ")}`);
    return names;
  }

  const alert = (n: Notice, sound: boolean, extra: object = {}) => ({
    aps: {
      alert: { title: `${n.consumer} needs you`, body: `${n.reason} on ${n.site}` },
      "interruption-level": "time-sensitive",
      ...(sound && { sound: "default" }),
    },
    handoff: n.id,
    link: n.link,
    ...extra,
  });
  const until = (ms: number) => Math.ceil(ms / 1000);

  return {
    /** Drops every waiting retry and starts no new one; tries already on their way finish. */
    stop() {
      stopped = true;
      for (const l of lanes.values()) drop(l);
    },
    /** There is somebody to tell. With no registered device a handoff is not created. */
    any: () => devices.list().length > 0,
    /** `onSent` hears each device Apple accepts it for, including on a later try. */
    created: (n: Notice, onSent?: (name: string) => void) =>
      toEach(
        "created",
        n,
        devices.list(),
        {
          collapseId: n.id,
          payload: alert(n, true),
          priority: 10,
          expiration: until(n.waitEnds),
        },
        onSent,
      ),
    reminder: (n: Notice) =>
      toEach("reminder", n, devices.list(), {
        collapseId: n.id,
        payload: alert(n, true, { reminder: true }),
        priority: 10,
        expiration: until(n.waitEnds),
      }),
    /**
     * The silent update with how it ended, to every device the owner was not on. A device that drove
     * the handoff to Done or Can't solve is left alone; one that drove it to a time-out is told.
     */
    ended(n: Notice, how: string, detail: string, drivenBy: string | null, now: number) {
      const skip = (how === "resolved" || how === "gave_up") && drivenBy;
      const said = `${ENDED[how] ?? how}${detail ? ` (${detail})` : ""}`;
      return toEach(
        "ended",
        n,
        devices.list().filter((d) => !(skip && d.installation === drivenBy)),
        {
          collapseId: n.id,
          payload: {
            aps: {
              alert: { title: `${n.consumer}: handoff ended`, body: `${said}. ${n.reason} on ${n.site}` },
              "interruption-level": "passive",
            },
            handoff: n.id,
            link: n.link,
            ended: how,
          },
          priority: 5,
          expiration: until(now + 24 * 60 * 60_000),
        },
      );
    },
  };
}
