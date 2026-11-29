# opencode-dollar-budget

A USD spending cap for an OpenCode session and its subagent sessions. Set a
dollar amount; when the root session's cumulative cost reaches it, the plugin
interrupts that session once and posts a notice in the chat.

It exists for long-running Session Goals: token limits and turn limits do not
map cleanly to money, and a goal can keep taking steps long after it has spent
more than you intended. A dollar cap stops it at a number you choose.

## Install

### As a project plugin

Copy `index.js` and `lib/` into a folder under `.opencode/plugins/`:

```text
.opencode/plugins/dollar-budget/
├── index.js
└── lib/
    └── budget.js
```

OpenCode loads a local plugin in `.opencode/plugins/<name>/` automatically. No
`opencode.json` entry is needed.

### As a package plugin

```sh
npm install opencode-dollar-budget
```

Add it to `opencode.json`:

```json
{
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

## Usage

The cap applies to the root session you are chatting in. A cap set from a
subagent session is stored against that session's root, so it applies to the
whole tree.

| Command | Effect |
| --- | --- |
| `/budget` or `/budget status` | Show current spend and cap for this session. |
| `/budget 5` or `/budget $5` | Set the cap to $5 for this session. |
| `/budget off` | Remove the cap for this session, including the `budgetUSD` default. `none`, `clear` and `unset` work too. |
| `/budget <anything else>` | Reject the value, leave the cap unchanged, and show the current status. |

Per-session caps are persisted by root session id, so they survive a restart of
the OpenCode server.

## Behavior

- **What counts:** the root session's cumulative cost plus the cumulative cost
  of every descendant (subagent) session.
- **At the cap:** the root is interrupted with `resume: false`, one synthetic
  notice is posted, and the root is remembered as stopped. Later usage events do
  not interrupt it again.
- **Already idle:** if the interrupt reports `interrupted: false`, the root is
  not marked stopped. The next usage event retries against the same cap.
- **Raising or clearing the cap** clears the stopped state. Lowering the cap
  below current spend stops the session on its next usage event, not inside the
  `/budget` command itself.
- **Invalid usage data** (missing, negative, non-numeric or lower cumulative
  costs) never lowers the spend the plugin already knows about.
- **Session read or interrupt failures** are logged. A failed session read does
  not end the event subscription, and an interrupt error does not throw out of
  the plugin.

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
- **Only the root is interrupted.** Descendant sessions are counted toward the
  cap, but the plugin does not interrupt each child individually.
- **Spend is rebuilt from reports.** Caps are persisted, but the in-memory spend
  cache is not; after a restart it is relearned from usage events and the root
  session's cumulative cost as they arrive.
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
