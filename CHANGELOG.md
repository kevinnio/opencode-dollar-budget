# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
