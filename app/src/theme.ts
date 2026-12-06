// The app's design tokens: the same "Night and sky blue" palette, radius scale and type sizes as the live view
// page (src/live-view.html, its :root block), so opening a handoff never changes product. Dark only.

export const color = {
  ground: "#0a0d14", // every screen's background, as the live view's picture area
  surface: "#131824",
  raised: "#1e2533", // cards and the secondary button
  raised2: "#283042", // a pressed secondary button or row
  line: "rgba(233, 237, 243, 0.13)",
  lineStrong: "rgba(233, 237, 243, 0.28)",
  ink: "#e9edf3",
  muted: "#9aa3b2", // 6:1 on raised, 7.6:1 on ground
  action: "#5ab9fc", // the one accent: the primary button, the spinner, a resolved handoff
  actionPressed: "#4aa0dc",
  actionInk: "#0a0d14", // 9:1 on action
  danger: "#ff8a7a", // a failed handoff, a refused link
  caution: "#f2b544", // the handoff service not answering
} as const;

export const radius = { sm: 8, md: 12, lg: 20, pill: 999 } as const;

/**
 * Point sizes at the default text size, matching the page's rem scale on an iPhone (1rem = 17 pt there).
 * React Native scales every one of them with Dynamic Type.
 */
export const type = {
  cap: 13,
  body: 17,
  ui: 18,
  title: 23,
  large: 34, // the list's large title, as iOS draws one
} as const;

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;

/** The height of a finger-sized control; the live view's Done and Can't solve are this tall. */
export const CONTROL = 52;
