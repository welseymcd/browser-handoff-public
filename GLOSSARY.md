# Browser Handoff

Lets an agent pass a live browser tab to its owner when a page needs a human, and take the tab back afterwards.

## Language

**Handoff**:
A bounded transfer of control of one live browser tab from an agent to the owner, ending when control returns to the agent.
_Avoid_: Share, takeover, session

**Gate**:
A page state an agent is not allowed to pass by itself, such as a CAPTCHA, an anti-bot challenge or an SMS verification.
_Avoid_: Challenge, wall, block

**Owner**:
The person who resolves gates from their phone.
_Avoid_: User, operator, human

**Consumer**:
An agent workflow that requests handoffs for its own browser.
_Avoid_: Client, caller

**Live view**:
The owner's view of the one tab being handed off, through which they act on it.
_Avoid_: Remote view, viewer, screencast, stream

**Outcome**:
How a handoff ended, as reported to the consumer: resolved, gave up, timed out, or failed.
_Avoid_: Result, status, verdict

**Handoff link**:
The per-handoff address that shows the live view while the handoff is open, and only its outcome afterwards.
_Avoid_: Session URL, view URL, token

**Driving device**:
The one device that opened a handoff first and is the only one allowed to act on it.
_Avoid_: Controller, active viewer

**Cancelled**:
How a handoff ends when every request waiting on it has gone away. It is not an outcome, because no consumer is left to receive one.
_Avoid_: Aborted, abandoned
