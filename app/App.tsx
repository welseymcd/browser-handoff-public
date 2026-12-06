// Browser Handoff: a thin shell around the live view page the service serves at each handoff link.
import * as Notifications from "expo-notifications";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  FlatList,
  Linking,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { handoffLink, linkFromAppUrl, originOf, withDevice } from "./src/handoff-link";
import { installationId } from "./src/installation";
import { onNotificationTap, showWhileInFront } from "./src/notifications";
import { register } from "./src/registration";
import { color, radius, space, type } from "./src/theme";
import { Glyph, Mark, Notice, pressedMove, useReducedMotion, Waiting as Spinner } from "./src/ui";
import { age, fetchWaiting, type Waiting } from "./src/waiting";

type Screen =
  | { kind: "list" } // opened by hand: the handoffs waiting now
  | { kind: "refused" }
  | { kind: "opening"; link: string }
  | { kind: "live"; link: string; device: string }
  /** `link` is null when it was the list that could not be fetched. */
  | { kind: "unreachable"; link: string | null }
  | { kind: "ended"; how: string; detail: string }
  | { kind: "not-found" };

const HOW: Record<string, string> = {
  resolved: "Resolved",
  gave_up: "Gave up",
  timed_out: "Timed out",
  failed: "Failed",
  cancelled: "Cancelled",
};
const said = (how: string, detail: string) =>
  `${HOW[how] ?? how.replaceAll("_", " ")}${detail ? ` (${detail})` : ""}`;
/** The ended screen's mark takes the live view's colours: sky blue when resolved, red when failed. */
const HOW_TINT: Record<string, string> = { resolved: color.action, failed: color.danger };
/** An outcome is reported to the consumer; a cancelled handoff had no consumer left (GLOSSARY.md). */
const told = (how: string) =>
  how === "cancelled" ? "No agent was still waiting for it." : "The agent that asked has been told.";

// The web view's own pinch zoom is off whatever the page's viewport says, so the page handles pinch.
const NO_ZOOM = `(function () {
  var m = document.querySelector('meta[name="viewport"]');
  if (!m) { m = document.createElement("meta"); m.name = "viewport"; (document.head || document.documentElement).appendChild(m); }
  var c = (m.content || "width=device-width,initial-scale=1").replace(/,?\\s*(minimum-scale|maximum-scale|user-scalable)\\s*=[^,]*/g, "");
  m.content = c + ",minimum-scale=1,maximum-scale=1,user-scalable=no";
})(); true;`;

/** The list refreshes this often while it is on screen. */
const LIST_REFRESH_MS = 15_000;

export default function App() {
  const [screen, setScreen] = useState<Screen>({ kind: "list" });
  const attempt = useRef(0);
  /** Bumped when a handoff notification arrives in front, so the list refreshes at once. */
  const [arrivals, setArrivals] = useState(0);

  /**
   * Opens a handoff link: asks the service what the link answers first, so a dead link and an unreachable
   * service get the app's own screens. Links from the URL scheme, notification taps and list rows all come
   * here, already through the link check. The live view loads it with `?device=<installation id>`.
   */
  const open = useCallback(async (link: string) => {
    const mine = ++attempt.current;
    const settle = (s: Screen) => mine === attempt.current && setScreen(s);
    setScreen({ kind: "opening", link });
    const device = await installationId();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10_000);
    try {
      // A page load claims nothing; only the live view's connection does.
      const res = await fetch(link, { cache: "no-store", signal: abort.signal });
      const ended = res.headers.get("x-handoff-ended");
      if (ended) settle({ kind: "ended", how: ended, detail: res.headers.get("x-handoff-detail") ?? "" });
      else if (res.status === 404) settle({ kind: "not-found" });
      else if (res.ok) settle({ kind: "live", link, device });
      else settle({ kind: "unreachable", link }); // e.g. 502: the proxy answers but the service does not
    } catch {
      settle({ kind: "unreachable", link });
    } finally {
      clearTimeout(timer);
    }
  }, []);

  const receive = useCallback(
    async (url: string | null | undefined) => {
      if (!url) return;
      const raw = linkFromAppUrl(url);
      const link = raw === null ? null : handoffLink(raw, await installationId());
      if (link) open(link);
      // A link the app may not open never replaces a handoff on screen.
      else setScreen((s) => (s.kind === "live" || s.kind === "opening" ? s : { kind: "refused" }));
    },
    [open],
  );

  useEffect(() => {
    Linking.getInitialURL().then(receive);
    const sub = Linking.addEventListener("url", (e) => receive(e.url));
    return () => sub.remove();
  }, [receive]);

  // A tapped notification opens its handoff, whether the app was closed, in the background or in front.
  // Its link goes through the same check as every other; one that fails it opens nothing.
  useEffect(
    () =>
      onNotificationTap(async (raw) => {
        const link = raw === null ? null : handoffLink(raw, await installationId());
        if (link) open(link);
      }),
    [open],
  );
  useEffect(() => showWhileInFront(() => setArrivals((n) => n + 1)), []);

  // Registration: now, each time the app comes to the front, and whenever iOS hands over a new token.
  useEffect(() => {
    void register();
    const state = AppState.addEventListener("change", (s) => s === "active" && void register());
    const token = Notifications.addPushTokenListener((t) => {
      if (typeof t.data === "string") void register(t.data);
    });
    return () => {
      state.remove();
      token.remove();
    };
  }, []);

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.root} edges={["top", "bottom", "left", "right"]}>
        <Body screen={screen} open={open} setScreen={setScreen} arrivals={arrivals} />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function Body({
  screen,
  open,
  setScreen,
  arrivals,
}: {
  screen: Screen;
  open: (link: string) => void;
  setScreen: (s: Screen) => void;
  arrivals: number;
}) {
  const toList = { label: "Back to waiting handoffs", onPress: () => setScreen({ kind: "list" }) };
  switch (screen.kind) {
    case "list":
      return (
        <WaitingList
          open={open}
          arrivals={arrivals}
          unreachable={() => setScreen({ kind: "unreachable", link: null })}
        />
      );
    case "refused":
      return (
        <Notice
          glyph="ban"
          title="Not a handoff link"
          body={"Browser Handoff opens only links from its handoff service."}
          action={toList}
        />
      );
    case "opening":
      return <Spinner label="Opening the handoff" />;
    case "unreachable":
      return (
        <Notice
          glyph="warn"
          tint={color.caution}
          title="Can't reach the handoff service. Turn on Tailscale"
          body={"Browser Handoff reaches the handoff service only over your tailnet."}
          action={{
            label: "Retry",
            primary: true,
            onPress: () => (screen.link ? open(screen.link) : setScreen({ kind: "list" })),
          }}
        />
      );
    case "ended":
      return (
        <Notice
          glyph="check"
          tint={HOW_TINT[screen.how]}
          title="Handoff ended"
          lead={said(screen.how, screen.detail)}
          body={told(screen.how)}
          action={toList}
        />
      );
    case "not-found":
      return (
        <Notice
          glyph="search"
          title="Handoff not found"
          body="This link is unknown or too old."
          action={toList}
        />
      );
    case "live":
      return <LiveView link={screen.link} device={screen.device} setScreen={setScreen} />;
  }
}

/**
 * The handoffs waiting now, when the app is opened by hand: consumer, reason, site and age; a tap opens one.
 * Refreshed on arrival, when the app comes to the front, on pull, when a notification arrives, and every
 * 15 s while on screen. No history: a handoff someone opened, or one that ended, is simply not there.
 */
function WaitingList({
  open,
  arrivals,
  unreachable,
}: {
  open: (link: string) => void;
  arrivals: number;
  unreachable: () => void;
}) {
  const [rows, setRows] = useState<Waiting[] | null>(null);
  const [pulling, setPulling] = useState(false);
  const [now, setNow] = useState(Date.now());
  const live = useRef(true);
  const offline = useRef(unreachable);
  offline.current = unreachable;

  const load = useCallback(async () => {
    const list = await fetchWaiting();
    if (!live.current) return;
    if (list === null) return offline.current();
    setRows(list);
    setNow(Date.now());
  }, []);

  useEffect(() => {
    void load();
  }, [load, arrivals]);
  useEffect(() => {
    live.current = true;
    const timer = setInterval(() => void load(), LIST_REFRESH_MS);
    const state = AppState.addEventListener("change", (s) => s === "active" && void load());
    return () => {
      live.current = false;
      clearInterval(timer);
      state.remove();
    };
  }, [load]);

  const pull = async () => {
    setPulling(true);
    await load();
    if (live.current) setPulling(false);
  };

  if (rows === null) return <Spinner label="Checking for waiting handoffs" />;
  const checked = new Date(now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <FlatList
      style={styles.fill}
      data={rows}
      keyExtractor={(r) => r.link}
      refreshControl={<RefreshControl refreshing={pulling} onRefresh={pull} tintColor={color.muted} />}
      ListHeaderComponent={
        <View style={styles.header}>
          <Text style={styles.heading} accessibilityRole="header" maxFontSizeMultiplier={1.6}>
            Waiting handoffs
          </Text>
          <Text style={styles.checked} maxFontSizeMultiplier={1.6}>
            {rows.length > 0 ? `${rows.length} waiting · ` : ""}Checked at {checked}
          </Text>
        </View>
      }
      contentContainerStyle={[styles.listBody, rows.length === 0 && styles.fillGrow]}
      ItemSeparatorComponent={() => <View style={styles.gap} />}
      ListEmptyComponent={
        <View style={styles.empty}>
          <Mark glyph="handoff" />
          <Text style={styles.emptyTitle} accessibilityRole="header" maxFontSizeMultiplier={2}>
            No handoffs waiting
          </Text>
          <Text style={styles.emptyBody}>
            When an agent needs you to finish a step in its browser, it shows up here and as a notification.
          </Text>
          <Text style={styles.emptyHint}>Pull down to check again.</Text>
        </View>
      }
      renderItem={({ item }) => <Row item={item} now={now} open={open} />}
    />
  );
}

/** One waiting handoff, a card that reads as one button: who asked, why, on which site, and for how long. */
function Row({ item, now, open }: { item: Waiting; now: number; open: (link: string) => void }) {
  const reduced = useReducedMotion();
  const waited = age(item.created, now);
  // At the larger text sizes the age joins the site's line rather than wrapping under the name.
  const roomy = useWindowDimensions().fontScale <= 1.35;
  return (
    <Pressable
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed, pressed && pressedMove(reduced)]}
      onPress={() => open(item.link)}
      accessibilityRole="button"
      accessibilityLabel={`${item.consumer}, ${item.reason}, ${item.site} · ${waited}`}
      accessibilityHint="Opens the live view"
    >
      <View style={styles.rowText}>
        <View style={styles.rowTop}>
          <Text style={styles.rowTitle}>{item.consumer}</Text>
          {roomy ? <Text style={styles.rowAge}>{waited}</Text> : null}
        </View>
        <Text style={styles.rowReason}>{item.reason}</Text>
        <Text style={styles.rowSite}>{roomy ? item.site : `${item.site} · ${waited}`}</Text>
      </View>
      <Glyph name="chevron" size={20} />
    </Pressable>
  );
}

function LiveView({
  link,
  device,
  setScreen,
}: {
  link: string;
  device: string;
  setScreen: (s: Screen) => void;
}) {
  // Bumped to load the page again in a fresh web view after its content process dies.
  const [generation, setGeneration] = useState(0);
  const origin = originOf(link);
  // The link with exactly this install's id, so the service knows which device drives.
  const uri = withDevice(link, device);

  const onMessage = (e: WebViewMessageEvent) => {
    if (handoffLink(e.nativeEvent.url, device) !== link) return;
    try {
      const m = JSON.parse(e.nativeEvent.data) as { t?: unknown; how?: unknown; detail?: unknown };
      if (m.t === "ended" && typeof m.how === "string") {
        // Unmounting the web view also drops the last picture of the page.
        setScreen({ kind: "ended", how: m.how, detail: typeof m.detail === "string" ? m.detail : "" });
      }
    } catch {}
  };

  return (
    <WebView
      key={generation}
      style={styles.web}
      source={{ uri }}
      originWhitelist={[origin]}
      // The web view shows the handoff link with this install's id and nothing else: no other query, no
      // navigation away, no new windows.
      onShouldStartLoadWithRequest={(r: { url: string }) => r.url === uri}
      javaScriptCanOpenWindowsAutomatically={false}
      setSupportMultipleWindows={false}
      allowsBackForwardNavigationGestures={false}
      allowsLinkPreview={false}
      dataDetectorTypes="none"
      // The page handles gestures: no bounce, and NO_ZOOM turns off the web view's pinch zoom.
      bounces={false}
      overScrollMode="never"
      contentInsetAdjustmentBehavior="never"
      automaticallyAdjustContentInsets={false}
      injectedJavaScript={NO_ZOOM}
      keyboardDisplayRequiresUserAction={false}
      // Site storage must persist: the page keeps the driving device's claim in localStorage. So never
      // `incognito`, and never `cacheEnabled={false}`, which also switches to a throwaway data store.
      onMessage={onMessage}
      onError={() => setScreen({ kind: "unreachable", link })}
      onHttpError={(e: { nativeEvent: { statusCode: number } }) =>
        setScreen(e.nativeEvent.statusCode === 404 ? { kind: "not-found" } : { kind: "unreachable", link })
      }
      onContentProcessDidTerminate={() => setGeneration((g) => g + 1)}
      webviewDebuggingEnabled={__DEV__}
    />
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.ground },
  web: { flex: 1, backgroundColor: color.ground },
  fill: { flex: 1 },
  fillGrow: { flexGrow: 1 },
  header: { paddingTop: space.sm, paddingBottom: space.lg, gap: space.xs },
  heading: { color: color.ink, fontSize: type.large, fontWeight: "700", letterSpacing: 0.2 },
  checked: { color: color.muted, fontSize: type.body },
  listBody: { paddingHorizontal: space.lg, paddingBottom: space.xxl },
  gap: { height: space.md },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 44,
    paddingVertical: space.lg,
    paddingLeft: space.lg,
    paddingRight: space.md,
    borderRadius: radius.md,
    backgroundColor: color.raised,
    borderWidth: 1,
    borderColor: color.line,
  },
  rowPressed: { backgroundColor: color.raised2 },
  rowText: { flex: 1, gap: space.xs },
  rowTop: { flexDirection: "row", alignItems: "baseline", gap: space.md },
  rowTitle: { flexShrink: 1, color: color.ink, fontSize: type.ui, fontWeight: "700" },
  rowAge: { marginLeft: "auto", color: color.muted, fontSize: type.body, fontVariant: ["tabular-nums"] },
  rowReason: { color: color.ink, fontSize: type.body, lineHeight: Math.round(type.body * 1.35) },
  rowSite: { color: color.muted, fontSize: type.body },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.sm, paddingBottom: 64 },
  emptyTitle: { color: color.ink, fontSize: type.title, fontWeight: "700", textAlign: "center" },
  emptyBody: { color: color.muted, fontSize: type.body, lineHeight: Math.round(type.body * 1.35), textAlign: "center", maxWidth: 320 },
  emptyHint: { marginTop: space.sm, color: color.muted, fontSize: type.body, textAlign: "center" },
});
