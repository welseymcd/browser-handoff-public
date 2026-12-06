// Handoff notifications as the app meets them: shown while the app is in front, and tapped from any state.
// The service puts `handoff` and `link` (and `ended` on the end update) beside `aps`; nothing else is read.
import * as Notifications from "expo-notifications";

/**
 * While the app is in front, a handoff notification still shows as a banner (and in Notification Center)
 * with its sound, exactly as it would elsewhere; the owner taps it to open the handoff. The end update stays
 * quiet, as the service sends it. `onArrive` lets the list refresh at once.
 */
export function showWhileInFront(onArrive: () => void) {
  Notifications.setNotificationHandler({
    handleNotification: async (n) => {
      onArrive();
      const ended = payloadOf(n.request.trigger)?.ended !== undefined;
      return { shouldShowBanner: true, shouldShowList: true, shouldPlaySound: !ended, shouldSetBadge: false };
    },
  });
  return () => Notifications.setNotificationHandler(null);
}

/** A remote push's full payload. expo-notifications puts only Expo's own `body` key in `content.data`. */
function payloadOf(trigger: unknown): Record<string, unknown> | null {
  const t = trigger as { type?: unknown; payload?: unknown } | null;
  if (!t || typeof t.payload !== "object" || t.payload === null) return null;
  return t.payload as Record<string, unknown>;
}

/** The raw link a tapped notification carries, still to be checked with `handoffLink`, or null. */
export function linkOf(r: Notifications.NotificationResponse): string | null {
  if (r.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return null;
  const link = payloadOf(r.notification.request.trigger)?.link;
  return typeof link === "string" ? link : null;
}

/**
 * Calls `onTap` with each tapped notification's link: the one that launched the app (closed), and each tap
 * while it runs (background or in front). Each response is handled once.
 */
export function onNotificationTap(onTap: (rawLink: string | null) => void) {
  const seen = new Set<string>();
  const handle = (r: Notifications.NotificationResponse | null) => {
    if (!r) return;
    const key = `${r.notification.request.identifier}:${r.notification.date}`;
    if (seen.has(key)) return;
    seen.add(key);
    Notifications.clearLastNotificationResponse();
    onTap(linkOf(r));
  };
  handle(Notifications.getLastNotificationResponse());
  const sub = Notifications.addNotificationResponseReceivedListener(handle);
  return () => sub.remove();
}
