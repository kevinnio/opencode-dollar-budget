/**
 * Dollar-budget controller.
 *
 * Everything that needs OpenCode lives behind the small `ctx` surface passed to
 * `createBudget`, so the enforcement logic can be exercised with a fake `ctx`
 * and plain `node:test` - no server and no SDK required.
 */

const LEGACY_KEY = "budgets"
const CAPS_KEY = "caps"
const STATE_KEY = "state"
const LOG = "[dollar-budget]"
const OFF_WORDS = new Set(["off", "none", "clear", "unset"])

// A full currency amount: an optional `$`, whole dollars with optional
// thousands separators, and at most two decimal places.
const AMOUNT = /^\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*$/

/**
 * A cap is a positive, finite USD amount. A session override may also be
 * `null`, which means "explicitly off" (and outranks the plugin default).
 */
function normalizeCap(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Reported costs are cumulative USD. Anything that is not a non-negative finite
 * number is ignored rather than trusted; callers keep the spend they know.
 */
function normalizeCost(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function parseAmount(raw) {
  const match = AMOUNT.exec(String(raw))
  if (!match) return null
  const whole = match[1].replace(/,/g, "")
  const value = Number(match[2] === undefined ? whole : `${whole}.${match[2]}`)
  return Number.isFinite(value) && value > 0 ? value : null
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function noticeText(total, cap) {
  return (
    `**Dollar budget reached** — $${total.toFixed(2)} of $${cap.toFixed(2)} spent. ` +
    "Work was stopped. Raise the cap with `/budget <usd>`, or clear it with " +
    "`/budget off`, then resume the goal to continue."
  )
}

/**
 * @param {object} ctx OpenCode plugin context (or a fake with the same shape).
 * @returns {{ ready: Promise<void>, handleUsage: (sessionID: string, costUSD: unknown) => Promise<void>, dispose: () => void }}
 */
export function createBudget(ctx) {
  const options = ctx.options ?? {}
  const defaultBudget = normalizeCap(options.budgetUSD)

  // Explicit per-root overrides. A stored `null` means "off for this root",
  // which must win over `budgetUSD`.
  const caps = new Map()

  const spend = new Map() // sessionID -> highest cumulative USD seen
  const rootOf = new Map() // sessionID -> root sessionID
  const members = new Map() // rootID -> Set<sessionID>
  const stopped = new Set() // rootIDs already interrupted for the current cap
  const revisions = new Map() // rootID -> counter bumped by every cap mutation

  const abort = new AbortController()
  let disposed = false
  let registration = null
  let chain = Promise.resolve()
  let writeChain = Promise.resolve()

  const logError = (...args) => console.error(LOG, ...args)

  function addMember(root, id) {
    let set = members.get(root)
    if (!set) {
      set = new Set([root])
      members.set(root, set)
    }
    set.add(id)
  }

  function revisionFor(root) {
    return revisions.get(root) ?? 0
  }

  function bumpRevision(root) {
    revisions.set(root, revisionFor(root) + 1)
  }

  // Walk parentID links to the session the user is actually watching. Cache
  // successful walks. If any read fails, abort this check instead of guessing:
  // falling back to the event's session id could interrupt a child.
  //
  // Costs returned during the walk are retained too, so the root's
  // authoritative figure is available without a second read. `cost` is null
  // when the walk was cached or the root had no usable cost.
  async function rootFor(sessionID) {
    const cached = rootOf.get(sessionID)
    if (cached !== undefined) return { root: cached, cost: null }

    let id = sessionID
    const seen = new Set([sessionID])
    const infos = new Map()
    for (;;) {
      let info
      try {
        info = await ctx.session.get({ sessionID: id })
      } catch (err) {
        logError("could not read session", id, err)
        return { root: null, cost: null }
      }
      if (info == null) {
        logError("could not read session", id, "session not found")
        return { root: null, cost: null }
      }
      infos.set(id, info)
      const parent = info.parentID
      if (typeof parent !== "string" || parent === "" || seen.has(parent)) break
      seen.add(parent)
      id = parent
    }

    let changed = false
    for (const member of seen) {
      if (rootOf.get(member) !== id) changed = true
      rootOf.set(member, id)
      if (!members.get(id)?.has(member)) changed = true
      addMember(id, member)

      const cost = normalizeCost(infos.get(member)?.cost)
      if (cost !== null && cost > (spend.get(member) ?? 0)) {
        spend.set(member, cost)
        changed = true
      }
    }
    if (changed) await persist()

    return { root: id, cost: normalizeCost(infos.get(id)?.cost) }
  }

  function capFor(root) {
    return caps.has(root) ? caps.get(root) : defaultBudget
  }

  /**
   * Caps are also written by other OpenCode server instances that share this
   * storage. Re-read them before enforcing, so a cap cleared or raised in one
   * instance is not still enforced by a stale copy in another.
   */
  async function refreshCaps() {
    try {
      let data = await ctx.storage.get(CAPS_KEY)
      if (!isObject(data)) {
        const legacy = await ctx.storage.get(LEGACY_KEY)
        if (!isObject(legacy)) return
        data = Object.prototype.hasOwnProperty.call(legacy, "caps")
          ? isObject(legacy.caps)
            ? legacy.caps
            : {}
          : legacy
      }
      const next = new Map()
      for (const [id, value] of Object.entries(data)) {
        if (value === null) next.set(id, null)
        else {
          const cap = normalizeCap(value)
          if (cap !== null) next.set(id, cap)
        }
      }
      caps.clear()
      for (const [id, value] of next) caps.set(id, value)
    } catch (err) {
      logError("could not refresh caps", err)
    }
  }

  function totalFor(root) {
    let total = 0
    for (const id of members.get(root) ?? [root]) total += spend.get(id) ?? 0
    return total
  }

  function snapshot() {
    return {
      spend: Object.fromEntries(spend),
      roots: Object.fromEntries(rootOf),
      stopped: [...stopped],
    }
  }

  // Writes are serialized and snapshot the state when they run, so a slow
  // check write can never overwrite a newer command mutation with old caps.
  function persist() {
    const task = writeChain.then(async () => {
      try {
        await ctx.storage.set(STATE_KEY, snapshot())
      } catch (err) {
        logError("could not save budgets", err)
      }
    })
    writeChain = task
    return task
  }

  // Caps live under their own key so a spend write from one OpenCode server
  // instance cannot resurrect a cap another instance cleared.
  function persistCaps() {
    const task = writeChain.then(async () => {
      try {
        await ctx.storage.set(CAPS_KEY, Object.fromEntries(caps))
      } catch (err) {
        logError("could not save caps", err)
      }
    })
    writeChain = task
    return task
  }

  async function refreshRootCost(root) {
    try {
      const info = await ctx.session.get({ sessionID: root })
      if (info == null) return
      const cost = normalizeCost(info.cost)
      if (cost !== null && cost > (spend.get(root) ?? 0)) {
        spend.set(root, cost)
        await persist()
      }
    } catch (err) {
      logError("could not read session cost", root, err)
    }
  }

  async function interruptSession(sessionID) {
    try {
      const result = await ctx.session.interrupt({ sessionID, resume: false })
      return result?.interrupted === true
    } catch (err) {
      // The session may be idle or the server may be busy; the next usage
      // event retries instead of taking down the subscription.
      logError("could not interrupt", sessionID, err)
      return false
    }
  }

  async function check(sessionID, reportedCost) {
    const cost = normalizeCost(reportedCost)
    if (cost !== null && cost > (spend.get(sessionID) ?? 0)) {
      // `max` keeps a stale, delta-shaped or out-of-order report from lowering
      // what we already know about the session.
      spend.set(sessionID, cost)
      await persist()
    }

    const { root, cost: walkedRootCost } = await rootFor(sessionID)
    if (disposed || root === null) return

    // Every cap mutation bumps this counter. A check that sees a newer
    // revision after an await has been superseded by `/budget` and must not
    // interrupt against the cap it captured.
    const revision = revisionFor(root)
    let cap = capFor(root)
    if (cap == null) {
      if (stopped.delete(root)) await persist()
      return
    }

    // The root's own cumulative figure is authoritative. Refresh it before
    // deciding, even when this event came from a descendant whose own cost is
    // still below the cap; otherwise a root already at the limit would never
    // be stopped by child events.
    if (walkedRootCost === null) {
      await refreshRootCost(root)
      if (disposed) return
      if (revisionFor(root) !== revision) return
    }

    cap = capFor(root)
    if (cap == null) {
      if (stopped.delete(root)) await persist()
      return
    }

    let total = totalFor(root)
    if (total < cap) {
      if (stopped.delete(root)) await persist()
      return
    }

    // The cap that says "stop" may belong to a stale copy: another OpenCode
    // server instance may have cleared or raised it since this one loaded.
    await refreshCaps()
    if (disposed) return
    cap = capFor(root)
    if (cap == null) {
      if (stopped.delete(root)) await persist()
      return
    }
    total = totalFor(root)
    if (total < cap) {
      if (stopped.delete(root)) await persist()
      return
    }

    const alreadyStopped = stopped.has(root)

    // Cut off everything that can still spend. Once the cap is hit that is the
    // root, the session that reported this usage, and every known descendant:
    // a subagent job keeps burning tokens on its own after the root stops.
    const targets = new Set([sessionID])
    if (!alreadyStopped) {
      targets.add(root)
      for (const id of members.get(root) ?? []) targets.add(id)
    }
    // Root first, so an OpenChamber goal pauses before its children are cut.
    const ordered = [root, ...[...targets].filter((id) => id !== root)]

    let rootInterrupted = false
    for (const id of ordered) {
      const interrupted = await interruptSession(id)
      if (id === root) rootInterrupted = interrupted
      if (disposed) return
      if (revisionFor(root) !== revision) return
    }

    // A stopped root keeps enforcing: later usage events still interrupt the
    // session that is spending, whether that is a subagent or a resumed root.
    if (alreadyStopped) return

    // `interrupted: false` on the root means there was nothing running. Do not
    // latch the stop: the next usage event retries against the same cap.
    if (!rootInterrupted) return

    stopped.add(root)
    await persist()
    if (disposed) return
    // `/budget` may have cleared the stop while the latch was writing.
    if (revisionFor(root) !== revision) return

    total = totalFor(root)
    try {
      await ctx.session.synthetic({
        sessionID: root,
        text: noticeText(total, cap),
        resume: false,
      })
    } catch (err) {
      logError("could not post the budget notice", root, err)
    }
  }

  /**
   * Record a usage event and enforce the cap for its root session. Calls are
   * serialized so concurrent events cannot double-interrupt.
   */
  function enqueue(task) {
    const run = chain.then(async () => {
      await ready
      if (disposed) return undefined
      try {
        return await task()
      } catch (err) {
        logError("check failed", err)
        return undefined
      }
    })
    chain = run.catch((err) => logError("check failed", err))
    return run
  }

  async function statusFor(sessionID) {
    const { root } = await rootFor(sessionID)
    if (root === null) return { cap: null, spent: 0, stopped: false }
    await refreshRootCost(root)
    if (disposed) return { cap: null, spent: 0, stopped: false }
    const cap = capFor(root)
    return {
      cap: cap ?? null,
      spent: Math.round(totalFor(root) * 1e6) / 1e6,
      stopped: stopped.has(root),
    }
  }

  /**
   * Current state for a session tree, for the TUI status line. Never throws and
   * never changes enforcement state.
   */
  async function status(sessionID) {
    const empty = { cap: null, spent: 0, stopped: false }
    if (typeof sessionID !== "string" || sessionID === "") return empty
    return (await enqueue(() => statusFor(sessionID))) ?? empty
  }

  function handleUsage(sessionID, costUSD) {
    if (typeof sessionID !== "string" || sessionID === "") return Promise.resolve()
    return enqueue(() => check(sessionID, costUSD))
  }

  /**
   * A subagent session created under a tree that is already at or over its cap
   * must not get a single step. Its parent chain decides, not its own cost.
   */
  function handleSessionCreated(sessionID, parentID) {
    if (typeof sessionID !== "string" || sessionID === "") return Promise.resolve()
    if (typeof parentID !== "string" || parentID === "") return Promise.resolve()
    return enqueue(async () => {
      const { root } = await rootFor(parentID)
      if (disposed || root === null) return
      if (rootOf.get(sessionID) !== root) {
        rootOf.set(sessionID, root)
        addMember(root, sessionID)
        await persist()
      }
      await refreshRootCost(root)
      if (disposed) return
      await refreshCaps()
      if (disposed) return
      const cap = capFor(root)
      if (cap == null) return
      // A stop persisted for a cap that has since been raised is stale: clear it
      // instead of interrupting on the strength of the old stop.
      if (totalFor(root) < cap) {
        if (stopped.delete(root)) await persist()
        return
      }
      await interruptSession(sessionID)
    })
  }

  /**
   * Backstop for a session that starts running in an over-cap tree, including
   * one created before the cap was reached and resumed afterwards.
   */
  function handleExecutionStarted(sessionID) {
    if (typeof sessionID !== "string" || sessionID === "") return Promise.resolve()
    return enqueue(async () => {
      const { root } = await rootFor(sessionID)
      if (disposed || root === null) return
      await refreshRootCost(root)
      if (disposed) return
      // The instance that stopped the session may not be this one: re-read the
      // caps another server wrote before interrupting a turn that just started.
      await refreshCaps()
      if (disposed) return
      const cap = capFor(root)
      if (cap == null) return
      if (totalFor(root) < cap) {
        if (stopped.delete(root)) await persist()
        return
      }
      await interruptSession(sessionID)
    })
  }

  async function executeBudgetCommand({ sessionID, prompt }) {
    const raw = String(prompt?.text ?? "")
      .replace(/^\s*\/budget\b/i, "")
      .trim()
    const lower = raw.toLowerCase()
    const { root } = await rootFor(sessionID)

    // Without a resolved root, a child command must not fall back to writing
    // a cap under the child's own id. Leave everything untouched; the TUI status
    // line is where the state is visible, so there is nothing to post.
    if (root === null) return

    if (OFF_WORDS.has(lower)) {
      caps.set(root, null)
      bumpRevision(root)
      stopped.delete(root)
      await persistCaps()
      await persist()
      return
    }

    if (raw === "" || lower === "status") return

    const value = parseAmount(raw)
    if (value === null) return

    caps.set(root, value)
    bumpRevision(root)
    stopped.delete(root)
    await persistCaps()
    await persist()
  }

  async function consumeEvents() {
    let stream
    try {
      stream = ctx.event.subscribe({
        types: ["session.usage.updated", "session.created", "session.execution.started"],
        signal: abort.signal,
      })
    } catch (err) {
      if (!abort.signal.aborted) logError("could not subscribe to usage events", err)
      return
    }

    try {
      for await (const event of stream) {
        const data = event?.data
        if (typeof data?.sessionID !== "string") continue
        if (event.type === "session.created") {
          void handleSessionCreated(data.sessionID, data.parentID)
        } else if (event.type === "session.execution.started") {
          void handleExecutionStarted(data.sessionID)
        } else if (event.type === "session.usage.updated") {
          void handleUsage(data.sessionID, data.cost)
        }
      }
    } catch (err) {
      if (!abort.signal.aborted) logError("event stream failed", err)
    }
  }

  const ready = (async () => {
    try {
      const [capsRaw, stateRaw] = await Promise.all([
        ctx.storage.get(CAPS_KEY),
        ctx.storage.get(STATE_KEY),
      ])
      if (disposed) return

      // Older releases kept caps and state in one "budgets" object. Read it
      // whenever either new key is missing, so a partial migration never drops
      // a cap.
      let legacy = null
      if (!isObject(capsRaw) || !isObject(stateRaw)) {
        const stored = await ctx.storage.get(LEGACY_KEY)
        if (isObject(stored)) legacy = stored
      }

      const hasLegacyShape = isObject(legacy) && Object.prototype.hasOwnProperty.call(legacy, "caps")
      const legacyCaps = isObject(legacy)
        ? hasLegacyShape
          ? isObject(legacy.caps)
            ? legacy.caps
            : {}
          : legacy
        : null
      const legacyState = hasLegacyShape ? legacy : null
      const capsData = isObject(capsRaw) ? capsRaw : isObject(legacyCaps) ? legacyCaps : {}
      const stateData = isObject(stateRaw) ? stateRaw : isObject(legacyState) ? legacyState : {}
      const spendData = isObject(stateData.spend) ? stateData.spend : {}
      const rootsData = isObject(stateData.roots) ? stateData.roots : {}
      const stoppedData = Array.isArray(stateData.stopped) ? stateData.stopped : []

      for (const [id, value] of Object.entries(capsData)) {
        if (value === null) caps.set(id, null)
        else {
          const cap = normalizeCap(value)
          if (cap !== null) caps.set(id, cap)
        }
      }

      for (const [id, value] of Object.entries(spendData)) {
        const cost = normalizeCost(value)
        if (id !== "" && cost !== null) spend.set(id, cost)
      }

      for (const [id, root] of Object.entries(rootsData)) {
        if (id === "" || typeof root !== "string" || root === "") continue
        rootOf.set(id, root)
        addMember(root, id)
      }

      for (const id of stoppedData) {
        if (typeof id === "string" && id !== "") stopped.add(id)
      }
      // A restored root is its own root; this avoids a needless lookup on
      // the first event after a restart.
      for (const root of members.keys()) {
        if (!rootOf.has(root)) rootOf.set(root, root)
      }

      if (legacy) {
        // Migrate once so later writes never touch the combined key again.
        await persistCaps()
        await persist()
      }
    } catch (err) {
      logError("could not load budgets", err)
    }

    if (disposed) return

    void consumeEvents()

    try {
      const result = await ctx.command.transform((editor) => {
        editor.add({
          name: "budget",
          description: "Show or set this session's dollar budget",
          execute: executeBudgetCommand,
        })
      })
      if (disposed) {
        try {
          result?.dispose?.()
        } catch {
          // Nothing useful to do while shutting down.
        }
      } else {
        registration = result
      }
    } catch (err) {
      logError("could not register /budget", err)
    }
  })()

  function dispose() {
    if (disposed) return
    disposed = true
    abort.abort()
    try {
      registration?.dispose?.()
    } catch (err) {
      logError("could not dispose /budget", err)
    }
  }

  return { ready, handleUsage, status, dispose }
}
