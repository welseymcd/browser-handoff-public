// The app's presentational pieces, in the live view's look: one primary and one secondary button, the round
// mark its end screens carry, line glyphs drawn on the page's 24-unit grid, and the screen that holds a mark,
// a title, a line of explanation and one next step.
import { useEffect, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from "react-native";
import { CONTROL, color, radius, space, type } from "./theme";

/** Whether Reduce Motion is on: pressed controls then change colour only, and never move. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled().then((r) => live && setReduced(r));
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    return () => {
      live = false;
      sub.remove();
    };
  }, []);
  return reduced;
}

/** How a pressed control answers: it sinks a point and shrinks a little, as the live view's buttons do. */
export const pressedMove = (reduced: boolean): ViewStyle =>
  reduced ? {} : { transform: [{ translateY: 1 }, { scale: 0.985 }] };

export function Button({
  label,
  onPress,
  primary = false,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
}) {
  const reduced = useReducedMotion();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.button,
        primary ? styles.primary : styles.secondary,
        pressed && (primary ? styles.primaryPressed : styles.secondaryPressed),
        pressed && pressedMove(reduced),
      ]}
    >
      <Text style={[styles.buttonText, primary && styles.primaryText]} maxFontSizeMultiplier={2}>
        {label}
      </Text>
    </Pressable>
  );
}

// ---- Glyphs: strokes on a 24-unit grid with round ends, 1.75 units wide, like the page's icons.

type Stroke =
  | { s: [number, number, number, number] } // a segment from (x1, y1) to (x2, y2)
  | { ring: [number, number, number] } // a circle at (cx, cy) with radius r
  | { rect: [number, number, number, number, number] }; // x, y, width, height, corner radius

const GLYPHS = {
  check: [{ s: [5, 12.5, 9.5, 17] }, { s: [9.5, 17, 19, 7.5] }],
  chevron: [{ s: [9.5, 6, 15.5, 12] }, { s: [15.5, 12, 9.5, 18] }],
  search: [{ ring: [10.5, 10.5, 6.5] }, { s: [15.4, 15.4, 20, 20] }],
  ban: [{ ring: [12, 12, 9] }, { s: [5.64, 5.64, 18.36, 18.36] }],
  warn: [
    { s: [12, 3.5, 2.5, 20] },
    { s: [2.5, 20, 21.5, 20] },
    { s: [21.5, 20, 12, 3.5] },
    { s: [12, 10, 12, 14.25] },
    { s: [12, 17.25, 12, 17.25] },
  ],
  // The app's own mark: a browser window with a tab being handed on, as on its icon.
  handoff: [
    { rect: [2.5, 4.5, 19, 15, 2.5] },
    { s: [2.5, 8.75, 21.5, 8.75] },
    { s: [8, 14.25, 15.5, 14.25] },
    { s: [12.5, 11.25, 15.5, 14.25] },
    { s: [15.5, 14.25, 12.5, 17.25] },
  ],
} satisfies Record<string, Stroke[]>;

export type GlyphName = keyof typeof GLYPHS;

export function Glyph({ name, size = 22, tint = color.muted }: { name: GlyphName; size?: number; tint?: string }) {
  const k = size / 24;
  const w = 1.75 * k;
  return (
    <View style={{ width: size, height: size }} accessible={false} importantForAccessibility="no-hide-descendants">
      {(GLYPHS[name] as Stroke[]).map((p, i) => {
        if ("s" in p) {
          const [x1, y1, x2, y2] = p.s;
          const len = Math.hypot(x2 - x1, y2 - y1) * k + w;
          return (
            <View
              key={i}
              style={{
                position: "absolute",
                left: ((x1 + x2) / 2) * k - len / 2,
                top: ((y1 + y2) / 2) * k - w / 2,
                width: len,
                height: w,
                borderRadius: w / 2,
                backgroundColor: tint,
                transform: [{ rotate: `${Math.atan2(y2 - y1, x2 - x1)}rad` }],
              }}
            />
          );
        }
        if ("ring" in p) {
          const [cx, cy, r] = p.ring;
          const d = 2 * r * k + w;
          return (
            <View
              key={i}
              style={{
                position: "absolute",
                left: cx * k - d / 2,
                top: cy * k - d / 2,
                width: d,
                height: d,
                borderRadius: d / 2,
                borderWidth: w,
                borderColor: tint,
              }}
            />
          );
        }
        const [x, y, rw, rh, rr] = p.rect;
        return (
          <View
            key={i}
            style={{
              position: "absolute",
              left: x * k - w / 2,
              top: y * k - w / 2,
              width: rw * k + w,
              height: rh * k + w,
              borderRadius: rr * k + w / 2,
              borderWidth: w,
              borderColor: tint,
            }}
          />
        );
      })}
    </View>
  );
}

/** The round mark above a title, as on the live view's ended and "another device" screens. */
export function Mark({ glyph, tint = color.muted }: { glyph: GlyphName; tint?: string }) {
  return (
    <View style={styles.mark}>
      <Glyph name={glyph} size={30} tint={tint} />
    </View>
  );
}

/**
 * A screen that says one thing: a mark, a title, a line or two of explanation, and the one next step in thumb
 * reach at the foot. It scrolls when a large text size makes it taller than the screen.
 */
export function Notice({
  glyph,
  tint,
  title,
  lead,
  body,
  action,
}: {
  glyph: GlyphName;
  tint?: string;
  title: string;
  /** A line in full ink under the title: how a handoff ended. */
  lead?: string;
  body?: string;
  action?: { label: string; onPress: () => void; primary?: boolean };
}) {
  return (
    <View style={styles.fill}>
      <ScrollView contentContainerStyle={styles.noticeBody} alwaysBounceVertical={false}>
        <Mark glyph={glyph} tint={tint} />
        <Text style={styles.title} accessibilityRole="header" maxFontSizeMultiplier={2}>
          {title}
        </Text>
        {lead ? <Text style={styles.lead}>{lead}</Text> : null}
        {body ? <Text style={styles.body}>{body}</Text> : null}
      </ScrollView>
      {action ? (
        <View style={styles.foot}>
          <Button {...action} />
        </View>
      ) : null}
    </View>
  );
}

/** Something is on its way: the spinner in the accent, with a word on what it is waiting for. */
export function Waiting({ label }: { label: string }) {
  return (
    <View style={[styles.fill, styles.center]} accessible accessibilityLabel={label} accessibilityRole="progressbar">
      <ActivityIndicator color={color.action} size="large" />
      <Text style={styles.waiting}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center", gap: space.md, padding: space.xl },
  button: {
    minHeight: CONTROL,
    paddingHorizontal: space.xl,
    paddingVertical: space.md,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  primary: { backgroundColor: color.action, borderColor: "transparent" },
  primaryPressed: { backgroundColor: color.actionPressed },
  secondary: { backgroundColor: color.raised, borderColor: color.line },
  secondaryPressed: { backgroundColor: color.raised2 },
  buttonText: { color: color.ink, fontSize: type.ui, fontWeight: "500", textAlign: "center" },
  primaryText: { color: color.actionInk, fontWeight: "700" },
  mark: {
    width: 64,
    height: 64,
    borderRadius: 32,
    marginBottom: space.md,
    backgroundColor: color.raised,
    borderWidth: 1,
    borderColor: color.line,
    alignItems: "center",
    justifyContent: "center",
  },
  noticeBody: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    paddingHorizontal: space.xl,
    paddingTop: space.xxl,
    paddingBottom: 72, // sits a little above the middle, where the eye expects it
  },
  title: {
    color: color.ink,
    fontSize: type.title,
    fontWeight: "700",
    lineHeight: Math.round(type.title * 1.25),
    textAlign: "center",
  },
  lead: { color: color.ink, fontSize: type.ui, textAlign: "center" },
  body: { color: color.muted, fontSize: type.body, lineHeight: Math.round(type.body * 1.35), textAlign: "center", maxWidth: 320 },
  foot: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.lg },
  waiting: { color: color.muted, fontSize: type.body, textAlign: "center" },
});
