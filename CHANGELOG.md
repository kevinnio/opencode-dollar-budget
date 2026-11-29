# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-11-29

### Fixed

- A cap cleared in one OpenCode server instance is no longer still enforced by
  another instance that loaded it earlier. Caps are re-read from storage before
  a stop decision, so `/budget off` takes effect across instances.
- Caps and spend/state now live under separate storage keys. A spend update from
  one instance can no longer resurrect a cap another instance cleared, and a
  partial migration from the old combined key no longer drops a cap.

## [0.2.0] - 2026-11-29

### Added

- The TUI prompt status line shows tree spend and the cap, `$1.24 / $5.00`,
  while a cap is set, and refreshes as usage is reported. The TUI part reads it
  through a small RPC (`status`); enforcement does not depend on the TUI.

### Changed

- `/budget` no longer posts a synthetic message. OpenCode treats a synthetic
  message with `resume: false` as inbox input, so the old replies were invisible
  until the session ran and then entered the model's context. The command now
  changes state silently and the status line shows the result.

## [0.1.1] - 2026-11-29

### Fixed

- The cap now stops subagent sessions, not only the root. An OpenCode subagent
  job keeps spending on its own after its root is interrupted, so enforcement
  now interrupts every known descendant when the cap is hit, and interrupts any
  session in the tree that keeps reporting usage while the tree is stopped.
- New subagents of an over-cap tree are interrupted on creation and on
  execution start, so they do not get a full step.
- The cap stays enforced after a restart instead of trusting the persisted stop.
- A stop persisted for a cap that was raised across a restart is cleared instead
  of interrupting on the strength of the old stop.

## [0.1.0] - 2026-11-29

### Added

- USD spending cap per root session, set with `budgetUSD` in the plugin options
  or per session with `/budget <usd>`.
- Spend tracking across the root session and every descendant (subagent)
  session, using the root's cumulative cost as the authoritative figure.
- Enforcement on `session.usage.updated`: at the cap the root is interrupted
  once with `resume: false` and a synthetic notice is posted without resuming
  the session.
- `/budget` command: show status, set a cap, or clear it with
  `off` / `none` / `clear` / `unset`.
- Persisted caps, per-session high-water spend, root membership and stopped
  state, so caps and counts survive an OpenCode server restart.
- Guards against stale, delta-shaped and out-of-order cost reports, and against
  cap changes that land while a check or interrupt is in flight.
- Tests with `node:test` and `node:assert`, and a GitHub Actions CI workflow on
  Node 20, 22 and 24.
