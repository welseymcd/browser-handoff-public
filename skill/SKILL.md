---
name: browser-handoff
description: Use when a page in the host's Chrome (the one Browser Handoff serves) shows a gate an agent may not pass by itself (a captcha, an anti-bot puzzle, "verify you are human", a text captcha, a one-time code only the owner receives) and the owner should pass it from their phone. For any workflow that drives a tab of that Chrome.
compatibility: Linux, on the host that runs Browser Handoff. Needs the `browser-handoff` command on the PATH and `browser-handoff.service` running (`systemctl --user is-active browser-handoff`). Works on tabs of the Chrome the service is attached to (debugging port 9222 by default).
---

# Browser handoff

A **handoff** passes one live tab to the owner's phone and gives it back. `browser-handoff request` notifies the owner, they act on the tab in a live view, and the command returns an **outcome**. You pass a **gate** this way; you never solve one yourself.

A handoff passes a gate. It does not approve what comes after it: whether the action behind the gate may happen is your workflow's own rule, settled before you request.

## What goes through a handoff

- **Yes:** whatever the gate itself asks for. A captcha tick or puzzle, a text-captcha answer, a one-time code sent to the owner for a sign-in already under way on that site.
- **Passwords:** fill them yourself from your password manager, outside any handoff. If it has no login for the site, stop and ask the owner to save one there.
- **Card numbers, payment details, recovery codes:** stop and ask the owner outside the handoff.

Your workflow may be stricter than this list; its rule wins.

## 1. Before requesting

1. Finish every check that must precede the gated action. A solved reCAPTCHA tick lasts about two minutes, so the action has to follow the outcome at once.
2. Leave the widget alone: no click, no tick, no script against its frame.
3. Keep the tab where it is, in the background. The live view renders it there; the owner's Chrome window does not change.
4. Scroll the gate into view and measure its rectangle in the viewport, in CSS pixels (`getBoundingClientRect()` of the widget's iframe). Make the rectangle cover the widget plus the space its puzzle opens into: about 500 wide by 640 tall around a 304×78 reCAPTCHA checkbox. With no rectangle to give, leave `--gate` out and the view opens on the whole page.

*Done when:* nothing remains to check before the gated action, and the gate is in view and untouched.

An **invisible captcha** has no widget: it runs when the page's final button is pressed, and passing it completes that action. Treat it as a gate *after* the action: press the button only once the action is approved and final, then request a handoff if a puzzle appears.

## 2. Request

```sh
browser-handoff request --tab <targetId> --consumer <your-workflow> \
  --reason "<gate kind> on <where>" [--gate x,y,width,height]
```

- `--tab`: the tab's CDP target id (32 hex characters). It is the page's `id` in the debugging port's `/json/list`, and the `targetId` your browser tool reports for the tab.
- `--consumer`: your workflow's name. The owner reads it as the notification's title ("<consumer> needs you").
- `--reason`: the owner reads this on their lock screen. Name the gate kind and where it appeared, such as `reCAPTCHA on the sign-up form`. Keep names, titles, account details and the words "sign in" and "payment" out of it.
- Leave `--wait` at its default of 10 minutes unless your workflow says otherwise (1 to 60).

The command blocks until the handoff ends, prints one JSON line (`outcome`, `handoff`, `site`, `detail`) and exits 0 resolved, 10 gave up, 11 timed out, 12 failed, 2 bad arguments. Note the time before and after from your own clock. The tab is the owner's while the command runs: send it nothing until the command returns.

Exit 2 created no handoff: fix the arguments and run it once more; if it is refused again, stop and ask the owner.

## 3. On `resolved` (exit 0)

Read the page (URL, text, frames) without clicking the widget, and take the first case that fits:

1. **The page has already moved on.** The owner often presses the page's own button from the live view. If the page shows the state your action would have produced, the action is done: record it and continue.
2. **Gate before the action, page unchanged.** The gate is cleared when no puzzle frame shows and any checkbox is ticked. Confirm quickly that what you checked in step 1 still holds, then perform the action once, straight away.
3. **Gate after the action.** Cleared only by the page's own success state.
4. **Anything else** (a puzzle still showing, an unticked box, an error): stop and ask the owner.

One handoff per gate, and the gated action at most once.

## 4. On `gave_up`, `timed_out` or `failed` (exit 10, 11, 12)

Stop and ask the owner. Leave the tab open and untouched. Report the gate, the step it appeared at, the outcome and the page's URL. A failure's `detail` says why: `tab-not-found`, `tab-closed`, `browser-restarted`, `service-restarted`, `service-unreachable`, or `no-device` (no phone is registered, so nothing was sent).

## Record

Keep the handoff id, the outcome and your two times wherever your workflow records its work. `browser-handoff log [--since 7d]` prints the service's own record: each handoff's consumer, reason, site, times, device and counts of taps and drags. Nothing typed or shown is kept.
