// Keys from the live view, built into Chrome input here. The phone sends `{ t: "key", text }` (printable
// characters, typed or pasted) or `{ t: "key", key }` (one of the Keys panel's keys), and nothing else:
// any other key, any extra field (a modifier, a code, an event type) or a control character refuses the
// whole message. Nothing here is ever logged.

export type ChromeCall = { method: string; params: Record<string, unknown> };

const SHIFT = 8;

/** The Keys panel's keys: DOM key name (also its code) and Windows virtual key code. */
const PANEL: Record<string, number> = {
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  Tab: 9,
  Escape: 27,
  Enter: 13,
  Backspace: 8,
};

/** Printable US-layout keys: character → [code, virtual key code, shifted]. */
const US = new Map<string, [string, number, boolean]>();
for (let i = 0; i < 26; i++) {
  const up = String.fromCharCode(65 + i);
  US.set(up.toLowerCase(), [`Key${up}`, 65 + i, false]);
  US.set(up, [`Key${up}`, 65 + i, true]);
}
for (const [plain, shifted, code, vk] of [
  ["1", "!", "Digit1", 49],
  ["2", "@", "Digit2", 50],
  ["3", "#", "Digit3", 51],
  ["4", "$", "Digit4", 52],
  ["5", "%", "Digit5", 53],
  ["6", "^", "Digit6", 54],
  ["7", "&", "Digit7", 55],
  ["8", "*", "Digit8", 56],
  ["9", "(", "Digit9", 57],
  ["0", ")", "Digit0", 48],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
  ["`", "~", "Backquote", 192],
] as const) {
  US.set(plain, [code, vk, false]);
  US.set(shifted, [code, vk, true]);
}
US.set(" ", ["Space", 32, false]);

/** Longest text one message may carry: a paste, a one-time code, a dictated sentence. */
const MAX_TEXT = 1000;
// Control characters (including newline and tab) and line or paragraph separators are not printable.
const NOT_PRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const keyEvent = (params: Record<string, unknown>): ChromeCall => ({
  method: "Input.dispatchKeyEvent",
  params,
});

/** The Chrome calls for one key message, or null when it is refused. */
export function keyCalls(m: Record<string, unknown>): ChromeCall[] | null {
  const fields = Object.keys(m).filter((k) => k !== "t");
  if (fields.length !== 1) return null;
  if (typeof m.key === "string") return Object.hasOwn(PANEL, m.key) ? panelKey(m.key) : null;
  const text = m.text;
  if (typeof text !== "string" || text === "" || text.length > MAX_TEXT || NOT_PRINTABLE.test(text))
    return null;
  return typed(text);
}

/** A panel key: a key that inserts nothing, except Enter, which types a return as a keyboard does. */
function panelKey(key: string): ChromeCall[] {
  const vk = PANEL[key] as number;
  const base = { key, code: key, windowsVirtualKeyCode: vk };
  return [
    keyEvent(
      key === "Enter"
        ? { type: "keyDown", ...base, text: "\r", unmodifiedText: "\r" }
        : { type: "rawKeyDown", ...base },
    ),
    keyEvent({ type: "keyUp", ...base }),
  ];
}

/**
 * Typed text, in order: each character a US keyboard has is a key press (keydown, input, keyup on the
 * page); a run of characters it has not (accented letters, emoji) is inserted as text.
 */
function typed(text: string): ChromeCall[] {
  const calls: ChromeCall[] = [];
  let other = "";
  const flush = () => {
    if (other) calls.push({ method: "Input.insertText", params: { text: other } });
    other = "";
  };
  for (const ch of text) {
    const us = US.get(ch);
    if (!us) {
      other += ch;
      continue;
    }
    flush();
    const [code, vk, shifted] = us;
    const base = { key: ch, code, windowsVirtualKeyCode: vk, modifiers: shifted ? SHIFT : 0 };
    calls.push(keyEvent({ type: "keyDown", ...base, text: ch, unmodifiedText: ch }));
    calls.push(keyEvent({ type: "keyUp", ...base }));
  }
  flush();
  return calls;
}

/** Page scroll from the Keys panel: a mouse wheel over the middle of the page, so no key reaches a focused field. */
export function scrollCall(m: Record<string, unknown>, frame: { w: number; h: number }): ChromeCall | null {
  const { dir } = m;
  if (Object.keys(m).length !== 2 || (dir !== "up" && dir !== "down")) return null;
  const deltaY = Math.round(frame.h * 0.8) * (dir === "up" ? -1 : 1);
  return {
    method: "Input.dispatchMouseEvent",
    params: {
      type: "mouseWheel",
      x: Math.round(frame.w / 2),
      y: Math.round(frame.h / 2),
      deltaX: 0,
      deltaY,
      pointerType: "mouse",
    },
  };
}
