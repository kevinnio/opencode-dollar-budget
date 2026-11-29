import test from "node:test"
import assert from "node:assert/strict"
import { createBudget } from "../lib/budget.js"

// ---------------------------------------------------------------------------
// Fake OpenCode context
// ---------------------------------------------------------------------------

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** An async iterable whose events are pushed by the test and closed on abort. */
function createEventFeed({ ignoreAbort = false } = {}) {
  const buffer = []
  const waiters = []
  const finished = deferred()
  let done = false

  function finish() {
    if (done) return
    done = true
    while (waiters.length) waiters.shift()({ value: undefined, done: true })
    finished.resolve()
  }

  return {
    subscribeCalls: [],
    finished: finished.promise,
    close: finish,
    push(event) {
      if (done) return
      const waiter = waiters.shift()
      if (waiter) waiter({ value: event, done: false })
      else buffer.push(event)
    },
    subscribe(args) {
      this.subscribeCalls.push(args)
      if (!ignoreAbort) {
        if (args.signal?.aborted) finish()
        else args.signal?.addEventListener("abort", finish, { once: true })
      }

      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (buffer.length) {
                return Promise.resolve({ value: buffer.shift(), done: false })
              }
              if (done) return Promise.resolve({ value: undefined, done: true })
              const waiter = deferred()
              waiters.push(waiter.resolve)
              return waiter.promise
            },
            return() {
              finish()
              return Promise.resolve({ value: undefined, done: true })
            },
            [Symbol.asyncIterator]() {
              return this
            },
          }
        },
      }
    },
  }
}

function makeCtx({
  options = {},
  store = new Map(),
  sessions = {},
  interruptResults = [{ interrupted: true }],
  interruptError = null,
  syntheticError = null,
  getError = () => false,
  getGate = null,
  sessionExists = () => true,
  storageGetError = null,
  ignoreAbort = false,
} = {}) {
  const calls = { get: [], interrupt: [], synthetic: [] }
  const feed = createEventFeed({ ignoreAbort })
  const commandHolder = { current: null }
  let interruptIndex = 0

  const ctx = {
    options,
    storage: {
      async get(key) {
        if (storageGetError) throw storageGetError
        if (!store.has(key)) return undefined
        return JSON.parse(JSON.stringify(store.get(key)))
      },
      async set(key, value) {
        store.set(key, JSON.parse(JSON.stringify(value)))
      },
    },
    session: {
      async get({ sessionID }) {
        calls.get.push(sessionID)
        const nth = calls.get.filter((id) => id === sessionID).length
        const wait = getGate?.(sessionID, nth)
        if (wait) await wait
        if (getError(sessionID)) throw new Error(`session read failed: ${sessionID}`)
        if (!sessionExists(sessionID)) return undefined
        return { id: sessionID, ...(sessions[sessionID] ?? {}) }
      },
      async interrupt(args) {
        calls.interrupt.push(args)
        if (interruptError) throw interruptError
        const result = interruptResults[Math.min(interruptIndex, interruptResults.length - 1)]
        interruptIndex += 1
        return typeof result === "function" ? result(args) : result
      },
      async synthetic(args) {
        // A failed call never reaches the chat, so do not record it as posted.
        if (syntheticError) throw syntheticError
        calls.synthetic.push(args)
      },
    },
    event: {
      subscribe(args) {
        return feed.subscribe(args)
      },
    },
    command: {
      async transform(register) {
        const editor = {
          add(definition) {
            commandHolder.current = definition
          },
        }
        await register(editor)
        return { dispose() {} }
      },
    },
    calls,
    feed,
    commandHolder,
    store,
  }

  return ctx
}

async function setup(t, options = {}) {
  const ctx = makeCtx(options)
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())
  return { ctx, budget }
}

function runCommand(ctx, text, sessionID = "root") {
  const command = ctx.commandHolder.current
  assert.ok(command, "/budget should be registered")
  return command.execute({ sessionID, prompt: { text }, delivery: {} })
}

function storedState(ctx) {
  return {
    ...(ctx.store.get("state") ?? {}),
    caps: ctx.store.get("caps") ?? {},
  }
}

function capsOf(ctx) {
  return storedState(ctx).caps ?? {}
}

function notices(ctx) {
  return ctx.calls.synthetic.filter((call) => call.text.includes("Work was stopped"))
}

/** Session ids interrupted so far, sorted so assertion order is stable. */
function interruptedIDs(ctx) {
  return ctx.calls.interrupt.map((call) => call.sessionID).sort()
}

async function waitFor(predicate, timeoutMs = 500) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function silently(fn) {
  const original = console.error
  const logged = []
  console.error = (...args) => logged.push(args)
  try {
    await fn()
  } finally {
    console.error = original
  }
  return logged
}

function loggedWith(logged, text, sessionID) {
  return logged.some(
    (args) => args.includes(text) && (sessionID === undefined || args.includes(sessionID)),
  )
}

// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------

test("no cap never interrupts", async (t) => {
  const { ctx, budget } = await setup(t)

  await budget.handleUsage("root", 100)

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.equal(ctx.calls.synthetic.length, 0)
})

test("crossing the cap interrupts once, on the root, and posts one notice", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  await budget.handleUsage("root", 4.99)
  assert.equal(ctx.calls.interrupt.length, 0)
  assert.equal(notices(ctx).length, 0)

  await budget.handleUsage("root", 5)

  assert.deepEqual(ctx.calls.interrupt, [{ sessionID: "root", resume: false }])
  assert.equal(notices(ctx).length, 1)
  assert.match(notices(ctx)[0].text, /\$5\.00 of \$5\.00/)
  assert.equal(notices(ctx)[0].sessionID, "root")
  assert.equal(notices(ctx)[0].resume, false)
})

test("repeated usage events post one notice and keep the root stopped", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  await budget.handleUsage("root", 5)
  await budget.handleUsage("root", 6)
  await budget.handleUsage("root", 7)

  assert.deepEqual(interruptedIDs(ctx), ["root", "root", "root"])
  assert.equal(notices(ctx).length, 1)
})

test("a child session's cost counts toward the root cap", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 1)
  assert.equal(ctx.calls.interrupt.length, 0)

  await budget.handleUsage("child", 4)

  assert.deepEqual(interruptedIDs(ctx), ["child", "root"])
  assert.equal(notices(ctx).length, 1)
  assert.match(notices(ctx)[0].text, /\$5\.00 of \$5\.00/)
})

test("a child event refreshes root spend that is already at the cap", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { root: { cost: 4 }, child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  // The child's own $1 is below the cap, but root-plus-child is $5.
  await budget.handleUsage("child", 1)

  assert.deepEqual(interruptedIDs(ctx), ["child", "root"])
  assert.equal(notices(ctx).length, 1)
  assert.match(notices(ctx)[0].text, /\$5\.00 of \$5\.00/)
})

test("a cached root refreshes its spend before deciding", async (t) => {
  const sessions = { root: {}, child: { parentID: "root" } }
  const ctx = makeCtx({ options: { budgetUSD: 5 }, sessions })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  // Resolve and cache the tree while the root has no reported cost yet.
  await runCommand(ctx, "/budget 5", "child")

  sessions.root.cost = 4
  await budget.handleUsage("child", 1)

  assert.deepEqual(interruptedIDs(ctx), ["child", "root"])
  assert.equal(notices(ctx).length, 1)
  assert.match(notices(ctx)[0].text, /\$5\.00 of \$5\.00/)
})

test("interrupt returning false retries on the next usage event", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    interruptResults: [{ interrupted: false }, { interrupted: true }],
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 5)

  assert.equal(ctx.calls.interrupt.length, 1)
  assert.equal(notices(ctx).length, 0)

  await budget.handleUsage("root", 5)

  assert.equal(ctx.calls.interrupt.length, 2)
  assert.equal(notices(ctx).length, 1)
})

test("raising the cap clears the stopped state", async (t) => {
  const { ctx, budget } = await setup(t)

  await runCommand(ctx, "/budget 5")
  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 1)
  assert.deepEqual(storedState(ctx).stopped, ["root"])

  await runCommand(ctx, "/budget 10")
  assert.deepEqual(storedState(ctx).stopped, [])

  await budget.handleUsage("root", 10)
  assert.equal(ctx.calls.interrupt.length, 2)
  assert.equal(notices(ctx).length, 2)
  assert.deepEqual(storedState(ctx).stopped, ["root"])
})

test("lowering the cap below spend stops on the next usage event", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 10 } })

  await budget.handleUsage("root", 6)
  assert.equal(ctx.calls.interrupt.length, 0)

  await runCommand(ctx, "/budget 3")
  assert.equal(ctx.calls.interrupt.length, 0)
  assert.equal(notices(ctx).length, 0)

  await budget.handleUsage("root", 6)

  assert.deepEqual(ctx.calls.interrupt, [{ sessionID: "root", resume: false }])
  assert.equal(notices(ctx).length, 1)
  assert.match(notices(ctx)[0].text, /\$6\.00 of \$3\.00/)

  await budget.handleUsage("root", 6)
  assert.equal(ctx.calls.interrupt.length, 2)
  assert.equal(notices(ctx).length, 1)
})

test("clearing the cap stops enforcement, even over a plugin default", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 1)

  await runCommand(ctx, "/budget off")
  assert.equal(capsOf(ctx).root, null)

  await budget.handleUsage("root", 100)

  assert.equal(ctx.calls.interrupt.length, 1)
  assert.equal(notices(ctx).length, 1)
})

test("lower, negative or malformed reported costs never lower known spend", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 10 },
    sessions: { child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 6)
  await budget.handleUsage("root", 2) // stale/lower
  await budget.handleUsage("root", -3) // invalid
  await budget.handleUsage("root", "9") // malformed
  assert.equal(ctx.calls.interrupt.length, 0)

  await budget.handleUsage("child", 4)

  assert.deepEqual(interruptedIDs(ctx), ["child", "root"])
  assert.match(notices(ctx)[0].text, /\$10\.00 of \$10\.00/)
})

test("a rejected session read does not kill usage handling", async (t) => {
  let failReads = true
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    getError: (sessionID) => failReads && sessionID === "root",
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  const logged = await silently(() => budget.handleUsage("root", 1))
  assert.ok(loggedWith(logged, "could not read session", "root"))
  assert.equal(ctx.calls.interrupt.length, 0)

  failReads = false
  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 1)
})

test("a failed root read during a descendant event never interrupts the child", async (t) => {
  let failReads = true
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { child: { parentID: "root" } },
    getError: (sessionID) => failReads && sessionID === "root",
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  const logged = await silently(() => budget.handleUsage("child", 6))
  assert.equal(ctx.calls.interrupt.length, 0)
  assert.ok(!ctx.calls.interrupt.some((call) => call.sessionID === "child"))
  assert.ok(loggedWith(logged, "could not read session", "root"))

  let commandLog
  commandLog = await silently(() => runCommand(ctx, "/budget 3", "child"))
  assert.equal(ctx.calls.synthetic.length, 0)
  assert.ok(loggedWith(commandLog, "could not read session", "root"))
  assert.equal(capsOf(ctx).child, undefined)
  assert.equal(capsOf(ctx).root, undefined)

  failReads = false
  await budget.handleUsage("child", 6)

  assert.deepEqual(interruptedIDs(ctx), ["child", "root"])
  assert.equal(notices(ctx).length, 1)
  assert.match(notices(ctx)[0].text, /\$6\.00 of \$5\.00/)
})

test("interrupt errors are logged, not thrown, and the next event retries", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    interruptError: new Error("server busy"),
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  const logged = await silently(async () => {
    await budget.handleUsage("root", 5)
    await budget.handleUsage("root", 5)
  })

  assert.equal(ctx.calls.interrupt.length, 2)
  assert.equal(notices(ctx).length, 0)
  assert.ok(loggedWith(logged, "could not interrupt", "root"))
})

test("a failed notice is not retried on later usage events", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    syntheticError: new Error("chat busy"),
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  const logged = await silently(async () => {
    await budget.handleUsage("root", 5)
    await budget.handleUsage("root", 6)
  })

  assert.equal(ctx.calls.interrupt.length, 2)
  assert.equal(notices(ctx).length, 0)
  assert.ok(loggedWith(logged, "could not post the budget notice", "root"))
})

test("concurrent usage events still produce one interrupt", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  await Promise.all([budget.handleUsage("root", 5), budget.handleUsage("root", 5)])

  assert.deepEqual(interruptedIDs(ctx), ["root", "root"])
  assert.equal(notices(ctx).length, 1)
})

// ---------------------------------------------------------------------------
// Session trees
// ---------------------------------------------------------------------------

test("a chain deeper than one level counts every generation", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: {
      child: { parentID: "root" },
      grand: { parentID: "child" },
    },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 1)
  await budget.handleUsage("grand", 4)

  assert.deepEqual(interruptedIDs(ctx), ["child", "grand", "root"])
  assert.equal(notices(ctx).length, 1)
  assert.match(notices(ctx)[0].text, /\$5\.00 of \$5\.00/)

  await runCommand(ctx, "/budget 3", "grand")
  assert.equal(capsOf(ctx).root, 3)
  assert.equal(capsOf(ctx).grand, undefined)
})

test("multiple roots are enforced and keyed independently", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  await runCommand(ctx, "/budget 5", "a")
  await runCommand(ctx, "/budget 5", "b")

  await budget.handleUsage("a", 5)
  assert.deepEqual(ctx.calls.interrupt, [{ sessionID: "a", resume: false }])
  assert.match(notices(ctx)[0].text, /\$5\.00 of \$5\.00/)

  await budget.handleUsage("b", 4)
  assert.equal(ctx.calls.interrupt.length, 1)

  await budget.handleUsage("b", 5)
  assert.deepEqual(ctx.calls.interrupt, [
    { sessionID: "a", resume: false },
    { sessionID: "b", resume: false },
  ])
  assert.equal(notices(ctx).length, 2)
  assert.match(notices(ctx)[1].text, /\$5\.00 of \$5\.00/)
})

test("a failed ancestry read leaves an unknown session alone", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessionExists: (sessionID) => sessionID !== "ghost",
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  const logged = await silently(() => budget.handleUsage("ghost", 10))

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.ok(loggedWith(logged, "session not found", "ghost"))
})

test("a cap cleared by another server instance is not enforced", async (t) => {
  const { ctx, budget } = await setup(t)

  await runCommand(ctx, "/budget 5")
  await budget.handleUsage("root", 4)
  assert.equal(ctx.calls.interrupt.length, 0)

  // Another OpenCode server sharing the storage clears the cap.
  ctx.store.set("caps", { root: null })

  await budget.handleUsage("root", 9)

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.deepEqual(await budget.status("root"), { cap: null, spent: 9, stopped: false })
})

test("a cleared cap does not interrupt a turn that just started", async (t) => {
  const ctx = makeCtx({ options: { budgetUSD: 5 }, sessions: { root: { cost: 9 } } })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  ctx.store.set("caps", { root: null })

  ctx.feed.push({ type: "session.execution.started", data: { sessionID: "root" } })
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.equal(ctx.calls.interrupt.length, 0)
})

// ---------------------------------------------------------------------------
// Cap changes racing an in-flight check
// ---------------------------------------------------------------------------

test("clearing the cap while the root-cost read is pending does not interrupt", async (t) => {
  const gate = deferred()
  let rootReads = 0
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    getGate: (sessionID) => {
      if (sessionID !== "root") return null
      rootReads += 1
      return rootReads === 2 ? gate.promise : null
    },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  const usage = budget.handleUsage("root", 5)
  await waitFor(() => rootReads === 2)

  await runCommand(ctx, "/budget off")
  gate.resolve()
  await usage

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.equal(notices(ctx).length, 0)
  assert.equal(capsOf(ctx).root, null)
})

test("raising the cap while the root-cost read is pending does not interrupt", async (t) => {
  const gate = deferred()
  let rootReads = 0
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    getGate: (sessionID) => {
      if (sessionID !== "root") return null
      rootReads += 1
      return rootReads === 2 ? gate.promise : null
    },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  const usage = budget.handleUsage("root", 5)
  await waitFor(() => rootReads === 2)

  await runCommand(ctx, "/budget 10")
  gate.resolve()
  await usage

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.equal(notices(ctx).length, 0)

  await budget.handleUsage("root", 10)
  assert.deepEqual(ctx.calls.interrupt, [{ sessionID: "root", resume: false }])
  assert.match(notices(ctx)[0].text, /\$10\.00 of \$10\.00/)
})

// ---------------------------------------------------------------------------
// /budget
// ---------------------------------------------------------------------------

test("/budget parses amounts, off, status, empty and garbage", async (t) => {
  const { ctx, budget } = await setup(t)

  await runCommand(ctx, "/budget 5")
  assert.equal(capsOf(ctx).root, 5)

  await runCommand(ctx, "/budget off")
  assert.equal(capsOf(ctx).root, null)

  await runCommand(ctx, "/budget $5")
  assert.equal(capsOf(ctx).root, 5)

  await runCommand(ctx, "/budget status")
  assert.equal(capsOf(ctx).root, 5)

  await runCommand(ctx, "/budget")
  assert.equal(capsOf(ctx).root, 5)

  await runCommand(ctx, "/budget not-a-number")
  assert.equal(capsOf(ctx).root, 5)

  await runCommand(ctx, "/budget off")
  assert.equal(capsOf(ctx).root, null)

  await budget.handleUsage("root", 100)
  assert.equal(ctx.calls.interrupt.length, 0)
})

test("/budget never posts a chat message", async (t) => {
  const { ctx } = await setup(t)

  const result = await runCommand(ctx, "/budget 5")

  assert.equal(result, undefined)
  assert.equal(ctx.calls.synthetic.length, 0)
})

test("/budget accepts whitespace, thousands and cents but rejects malformed amounts", async (t) => {
  const { ctx } = await setup(t)

  await runCommand(ctx, "/budget   5  ")
  assert.equal(capsOf(ctx).root, 5)

  await runCommand(ctx, "/budget\t$5")
  assert.equal(capsOf(ctx).root, 5)

  await runCommand(ctx, "/budget $1,234.56")
  assert.equal(capsOf(ctx).root, 1234.56)

  await runCommand(ctx, "/budget 0.5")
  assert.equal(capsOf(ctx).root, 0.5)

  for (const bad of [
    "/budget 1 2",
    "/budget 5.123",
    "/budget 1,23",
    "/budget 1e3",
    "/budget -5",
    "/budget $5 extra",
  ]) {
    await runCommand(ctx, bad)
    assert.equal(capsOf(ctx).root, 0.5)
  }
})

test("status() reports the root's authoritative cost", async (t) => {
  const { ctx, budget } = await setup(t, { sessions: { root: { cost: 2.5 } } })

  assert.deepEqual(await budget.status("root"), { cap: null, spent: 2.5, stopped: false })
  assert.ok(ctx.calls.get.includes("root"))
})

test("status() reports the tree's cap and spend without changing anything", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { root: { cost: 1 }, child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 1)
  await budget.handleUsage("child", 0.5)

  const fromRoot = await budget.status("root")
  const fromChild = await budget.status("child")

  assert.deepEqual(fromRoot, { cap: 5, spent: 1.5, stopped: false })
  assert.deepEqual(fromChild, { cap: 5, spent: 1.5, stopped: false })
  assert.equal(ctx.calls.interrupt.length, 0)
})

test("status() reports a stopped tree and an unset cap", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  assert.deepEqual(await budget.status("root"), { cap: 5, spent: 0, stopped: false })

  await budget.handleUsage("root", 5)
  assert.deepEqual(await budget.status("root"), { cap: 5, spent: 5, stopped: true })

  await runCommand(ctx, "/budget off")
  assert.deepEqual(await budget.status("root"), { cap: null, spent: 5, stopped: false })
})

test("status() tolerates an unknown session and bad input", async (t) => {
  const { budget } = await setup(t, { sessionExists: () => false })

  assert.deepEqual(await budget.status("ghost"), { cap: null, spent: 0, stopped: false })
  assert.deepEqual(await budget.status(""), { cap: null, spent: 0, stopped: false })
  assert.deepEqual(await budget.status(null), { cap: null, spent: 0, stopped: false })
})

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

test("persisted caps survive a fresh createBudget on the same storage", async (t) => {
  const store = new Map()

  const firstCtx = makeCtx({ store })
  const first = createBudget(firstCtx)
  await first.ready
  await runCommand(firstCtx, "/budget 5")
  assert.equal(capsOf(firstCtx).root, 5)
  first.dispose()

  const secondCtx = makeCtx({ store })
  const second = createBudget(secondCtx)
  await second.ready
  t.after(() => second.dispose())

  await second.handleUsage("root", 5)

  assert.deepEqual(secondCtx.calls.interrupt, [{ sessionID: "root", resume: false }])
  assert.equal(notices(secondCtx).length, 1)
})

test("a stopped root stays stopped across a restart", async (t) => {
  const store = new Map()

  const firstCtx = makeCtx({ store, options: { budgetUSD: 5 } })
  const first = createBudget(firstCtx)
  await first.ready
  await first.handleUsage("root", 5)
  assert.equal(firstCtx.calls.interrupt.length, 1)
  assert.equal(notices(firstCtx).length, 1)
  assert.deepEqual(storedState(firstCtx).stopped, ["root"])
  first.dispose()

  const secondCtx = makeCtx({ store, options: { budgetUSD: 5 } })
  const second = createBudget(secondCtx)
  await second.ready
  t.after(() => second.dispose())

  // The restart must not re-notify, and the cap still stops a new run.
  await second.handleUsage("root", 5)

  assert.deepEqual(interruptedIDs(secondCtx), ["root"])
  assert.equal(notices(secondCtx).length, 0)
})

test("completed subagent spend survives a restart without another child event", async (t) => {
  const store = new Map()

  const firstCtx = makeCtx({
    store,
    sessions: { child: { parentID: "root" } },
  })
  const first = createBudget(firstCtx)
  await first.ready
  await first.handleUsage("root", 3)
  await first.handleUsage("child", 2)
  assert.equal(firstCtx.calls.interrupt.length, 0)
  first.dispose()

  const secondCtx = makeCtx({
    store,
    options: { budgetUSD: 5 },
    sessions: { child: { parentID: "root" } },
  })
  const second = createBudget(secondCtx)
  await second.ready
  t.after(() => second.dispose())

  // The finished child never emits again; its $2 must still count.
  await second.handleUsage("root", 3)

  assert.deepEqual(interruptedIDs(secondCtx), ["child", "root"])
  assert.equal(notices(secondCtx).length, 1)
  assert.match(notices(secondCtx)[0].text, /\$5\.00 of \$5\.00/)
})

test("legacy flat stored caps still load", async (t) => {
  const store = new Map([["budgets", { root: 5 }]])
  const ctx = makeCtx({ store })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 5)

  assert.equal(ctx.calls.interrupt.length, 1)
})

test("corrupt stored budgets are ignored", async (t) => {
  const store = new Map([
    ["budgets", { caps: "junk", spend: { root: "nope" }, roots: { child: 42 } }],
  ])
  const ctx = makeCtx({ store, options: { budgetUSD: 5 } })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 5)

  assert.equal(ctx.calls.interrupt.length, 1)
})

test("a storage read failure does not stop startup", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    storageGetError: new Error("disk unavailable"),
  })
  const budget = createBudget(ctx)
  const logged = await silently(() => budget.ready)
  t.after(() => budget.dispose())

  assert.ok(loggedWith(logged, "could not load budgets"))

  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 1)
})

test("a stop persisted for a raised cap does not interrupt after a restart", async (t) => {
  const store = new Map([
    ["budgets", { caps: {}, spend: { root: 5 }, roots: {}, stopped: ["root"] }],
  ])
  const ctx = makeCtx({
    store,
    options: { budgetUSD: 10 },
    sessions: { root: { cost: 5 }, child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  // The old stop belongs to a $5 cap; the default is now $10 and spend is $5.
  ctx.feed.push({ type: "session.execution.started", data: { sessionID: "root" } })
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.deepEqual(storedState(ctx).stopped, [])
})

test("a stale stop does not interrupt a new subagent after a restart", async (t) => {
  const store = new Map([
    ["budgets", { caps: {}, spend: { root: 5 }, roots: {}, stopped: ["root"] }],
  ])
  const ctx = makeCtx({
    store,
    options: { budgetUSD: 10 },
    sessions: { root: { cost: 5 }, child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  ctx.feed.push({
    type: "session.created",
    data: { sessionID: "child", parentID: "root" },
  })
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.deepEqual(storedState(ctx).stopped, [])
})

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

test("the event subscription forwards usage events to handleUsage", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  assert.equal(ctx.feed.subscribeCalls.length, 1)
  assert.deepEqual(ctx.feed.subscribeCalls[0].types, [
    "session.usage.updated",
    "session.created",
    "session.execution.started",
  ])

  ctx.feed.push({
    type: "session.usage.updated",
    data: { sessionID: "root", cost: 5 },
  })

  await waitFor(() => ctx.calls.interrupt.length === 1)

  assert.deepEqual(ctx.calls.interrupt, [{ sessionID: "root", resume: false }])
  assert.equal(notices(ctx).length, 1)

  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 2)
})

test("a subagent created under an over-cap tree is interrupted immediately", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { root: { cost: 5 }, child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  ctx.feed.push({
    type: "session.created",
    data: { sessionID: "child", parentID: "root" },
  })

  await waitFor(() => ctx.calls.interrupt.length === 1)

  assert.deepEqual(interruptedIDs(ctx), ["child"])
})

test("a subagent created under an under-cap tree is left alone", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { root: { cost: 1 }, child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  ctx.feed.push({
    type: "session.created",
    data: { sessionID: "child", parentID: "root" },
  })
  await new Promise((resolve) => setTimeout(resolve, 30))

  assert.equal(ctx.calls.interrupt.length, 0)
})

test("an execution that starts in an over-cap tree is interrupted at once", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { root: { cost: 5 }, child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  ctx.feed.push({
    type: "session.execution.started",
    data: { sessionID: "child" },
  })

  await waitFor(() => ctx.calls.interrupt.length === 1)

  assert.deepEqual(interruptedIDs(ctx), ["child"])
})

test("a subagent that keeps spending after the cap is interrupted again", async (t) => {
  const ctx = makeCtx({
    options: { budgetUSD: 5 },
    sessions: { child: { parentID: "root" } },
  })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => budget.dispose())

  await budget.handleUsage("root", 5)
  assert.deepEqual(interruptedIDs(ctx), ["root"])
  assert.equal(notices(ctx).length, 1)

  ctx.feed.push({
    type: "session.usage.updated",
    data: { sessionID: "child", cost: 0.5 },
  })

  await waitFor(() => interruptedIDs(ctx).includes("child"))

  assert.equal(interruptedIDs(ctx).filter((id) => id === "child").length, 1)
  assert.equal(notices(ctx).length, 1)
})

test("dispose aborts the subscription", async (t) => {
  const { ctx, budget } = await setup(t)

  assert.equal(ctx.feed.subscribeCalls.length, 1)
  assert.equal(ctx.feed.subscribeCalls[0].signal.aborted, false)

  budget.dispose()

  assert.equal(ctx.feed.subscribeCalls[0].signal.aborted, true)
  await ctx.feed.finished

  // Idempotent cleanup.
  budget.dispose()
  assert.equal(ctx.feed.subscribeCalls[0].signal.aborted, true)
})

test("dispose stops handling usage even if the feed ignores abort", async (t) => {
  const ctx = makeCtx({ options: { budgetUSD: 5 }, ignoreAbort: true })
  const budget = createBudget(ctx)
  await budget.ready
  t.after(() => ctx.feed.close())

  budget.dispose()
  await budget.handleUsage("root", 100)

  ctx.feed.push({
    type: "session.usage.updated",
    data: { sessionID: "root", cost: 100 },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(ctx.calls.interrupt.length, 0)
  assert.equal(ctx.calls.synthetic.length, 0)
})
