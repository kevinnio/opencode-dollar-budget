# opencode-dollar-budget

A USD spending cap for an OpenCode session tree: the root session you are
chatting in plus every subagent session it starts. When their combined
cumulative cost reaches the cap, the plugin interrupts the root and every known
subagent, keeps the cap enforced while it stays reached, and posts one notice in
the chat.

In the OpenCode TUI, the prompt status line shows `spent / cap` while a cap is
set, so the budget is visible as it depletes.

It exists for long-running Session Goals: token limits and turn limits do not
map cleanly to money, and a goal can keep taking steps long after it has spent
more than you intended. A dollar cap stops it at a number you choose.

## Install

### As a project plugin

Copy `index.js`, `rpc.js`, `tui.tsx` and `lib/` into a folder under
`.opencode/plugins/`:

```text
.opencode/plugins/dollar-budget/
├── index.js
├── rpc.js
├── tui.tsx
└── lib/
    └── budget.js
```

OpenCode loads a local plugin in `.opencode/plugins/<name>/` automatically. No
`opencode.json` entry is needed.

The local copy imports `@opencode/plugin`, so install that package once in the
project so Node can resolve it from `.opencode/plugins/dollar-budget/`:

```sh
npm install @opencode/plugin
```

### As a package plugin

Not on npm yet; install it from the repository:

```sh
npm install github:kevinnio/opencode-dollar-budget
```

Add it to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-dollar-budget",
      "options": { "budgetUSD": 5 }
    }
  ]
}
```

`budgetUSD` is optional. It is the default cap for sessions that have no
per-session cap, and it must be a positive number; anything else leaves the
default unset, so no session is capped until `/budget` is used. Options are read
when the plugin starts.

OpenCode caches which parts a package provides when it first scans it. After
upgrading a package that adds a part, such as this plugin's `./tui` status line,
restart OpenCode once so the new part is picked up; reloading the plugin alone
is not enough.

## Usage

The cap applies to the root session you are chatting in. A cap set from a
subagent session is stored against that session's root, so it applies to the
whole tree.

| Command | Effect |
| --- | --- |
| `/budget` or `/budget status` | Accepted, no output; the status line shows spend and cap. |
| `/budget 5` or `/budget $5` | Set the cap to $5 for this session. |
| `/budget off` | Remove the cap for this session, including the `budgetUSD` default. `none`, `clear` and `unset` work too. |
| `/budget <anything else>` | Reject the value, leave the cap unchanged, and show the current status. |

`/budget` never posts a chat message. In the TUI the status line shows the
result immediately; in other clients the cap is still applied.

## Status line

With a cap set, the prompt status line gets one extra entry:

```text
156.2K (15%) · $0.70 · $1.24 / $5.00   ctrl+p commands
```

- The first number is the OpenCode session cost; the second is the cap entry:
  tree spend / cap, including subagent sessions.
- It refreshes on session status and usage events, so it depletes as the session
  works.
- It disappears when the cap is cleared with `/budget off`.
- TUI only. OpenChamber web and VS Code have no prompt status line; there the cap
  is enforced but not displayed.

Per-session caps are persisted by root session id, so they survive a restart of
the OpenCode server. The highest cost seen for each session and its root
membership are persisted too, so a finished subagent's spend still counts after
a restart even if it never emits another usage event. A root stopped at its cap
stays stopped: after a restart the cap is still enforced, but the notice is not
posted again until the cap is raised or cleared.

## Behavior

- **What counts:** the root session's cumulative cost plus the cumulative cost
  of every descendant (subagent) session.
- **At the cap:** the root is interrupted with `resume: false`, so is every
  known descendant and the session that reported the spend. A subagent job keeps
  spending on its own after its root stops, so stopping only the root is not
  enough. One synthetic notice is posted without resuming the session, and the
  root is remembered as stopped.
- **After the stop:** the cap keeps being enforced. Any session in the tree that
  reports usage is interrupted again, so resuming the goal without raising the
  cap does not let it spend. The notice is posted once per cap.
- **New subagents:** a session created under an over-cap tree is interrupted as
  soon as it is created, and again if it starts executing, so it does not get a
  full step.
- **Already idle:** if the interrupt reports `interrupted: false`, the root is
  not marked stopped. The next usage event retries against the same cap.
- **Raising or clearing the cap** clears the stopped state, including the
  persisted copy. Lowering the cap below current spend stops the session on its
  next usage event, not inside the `/budget` command itself.
- **Command replies** are not posted. `/budget` changes state silently so it
  never injects text into the model's context; the TUI status line is where the
  result is visible.
- **Invalid usage data** (missing, negative, non-numeric or lower cumulative
  costs) never lowers the spend the plugin already knows about.
- **Session read or interrupt failures** are logged. A failed session read does
  not end the event subscription; the check is skipped and retried on the next
  usage event, and an interrupt error does not throw out of the plugin.

## Session Goals in OpenChamber

OpenChamber treats a user-style abort as a pause for a Session Goal. When the
cap is hit, the plugin aborts the root session, so the goal stops instead of
continuing to the next step. Raise the cap with `/budget <usd>` or clear it with
`/budget off`, then resume the goal. Because the stop was a real interrupt, the
goal does not silently resume on its own.

## Limitations

- **A guardrail, not billing.** The plugin reads the cost OpenCode reports; it
  cannot control what a provider charges. Your invoice and OpenCode's cost
  figure may differ.
- **One in-flight step may overshoot.** The cap is checked after a step reports
  usage, so a single step can finish above the cap before the interrupt lands.
- **Cost is known only after it is reported.** There is no pre-step estimate or
  reservation, and no way to stop a step before it spends.
- **Coverage is the tree the plugin knows.** Every session that reports usage is
  counted and stopped, and new children of an over-cap tree are stopped on
  creation. A session the plugin has never seen, such as work started outside
  this tree, is not covered.
- **Spend is a high-water mark.** Known per-session spend and root membership
  are persisted, but the plugin can only count costs OpenCode has reported.
  Spend that was never reported, or sessions the plugin has never seen, cannot
  be reconstructed after a restart.
- **The status line is TUI-only.** OpenChamber web and VS Code enforce the cap but
  do not show it in a prompt footer.
- **Not a provider-side hard limit.** It cannot prevent spending outside a
  session or usage that OpenCode never reports.

## Development

Plain ESM, no build step. Tests use `node:test` and `node:assert` only.

```sh
node --test
npm pack --dry-run
```

The enforcement logic lives in `lib/budget.js` behind `createBudget(ctx)`, which
returns `{ ready, handleUsage, dispose }`. `index.js` only wires it into the
OpenCode plugin API.

## License

MIT
