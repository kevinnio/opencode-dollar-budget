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
function createEventFeed() {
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
      if (args.signal?.aborted) finish()
      else args.signal?.addEventListener("abort", finish, { once: true })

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
  storage = new Map(),
  sessions = {},
  interruptResults = [{ interrupted: true }],
  interruptError = null,
  getError = () => false,
} = {}) {
  const calls = { get: [], interrupt: [], synthetic: [] }
  const feed = createEventFeed()
  const commandHolder = { current: null }
  let interruptIndex = 0

  const ctx = {
    options,
    storage: {
      async get(key) {
        if (!storage.has(key)) return undefined
        return JSON.parse(JSON.stringify(storage.get(key)))
      },
      async set(key, value) {
        storage.set(key, JSON.parse(JSON.stringify(value)))
      },
    },
    session: {
      async get({ sessionID }) {
        calls.get.push(sessionID)
        if (getError(sessionID)) throw new Error(`session read failed: ${sessionID}`)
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
    storage,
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

function notices(ctx) {
  return ctx.calls.synthetic.filter((call) => call.text.includes("Work was stopped"))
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
})

test("repeated usage events do not interrupt again", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  await budget.handleUsage("root", 5)
  await budget.handleUsage("root", 6)
  await budget.handleUsage("root", 7)

  assert.equal(ctx.calls.interrupt.length, 1)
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

  assert.deepEqual(ctx.calls.interrupt, [{ sessionID: "root", resume: false }])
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

  await runCommand(ctx, "/budget 10")
  await budget.handleUsage("root", 6)
  assert.equal(ctx.calls.interrupt.length, 1)

  await budget.handleUsage("root", 10)
  assert.equal(ctx.calls.interrupt.length, 2)
  assert.equal(notices(ctx).length, 2)
})

test("clearing the cap stops enforcement, even over a plugin default", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 1)

  await runCommand(ctx, "/budget off")
  assert.equal(ctx.storage.get("budgets").root, null)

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

  assert.equal(ctx.calls.interrupt.length, 1)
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
  assert.ok(logged.length > 0)
  assert.equal(ctx.calls.interrupt.length, 0)

  failReads = false
  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 1)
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
  assert.ok(logged.length >= 2)
})

// ---------------------------------------------------------------------------
// /budget
// ---------------------------------------------------------------------------

test("/budget parses amounts, off, status, empty and garbage", async (t) => {
  const { ctx, budget } = await setup(t)

  const set = await runCommand(ctx, "/budget 5")
  assert.equal(ctx.storage.get("budgets").root, 5)
  assert.match(set, /Cap set to \$5\.00/)

  await runCommand(ctx, "/budget off")
  assert.equal(ctx.storage.get("budgets").root, null)

  await runCommand(ctx, "/budget $5")
  assert.equal(ctx.storage.get("budgets").root, 5)

  const status = await runCommand(ctx, "/budget status")
  assert.match(status, /\$0\.00 spent, \$5\.00/)
  assert.equal(ctx.storage.get("budgets").root, 5)

  const empty = await runCommand(ctx, "/budget")
  assert.match(empty, /\$0\.00 spent, \$5\.00/)
  assert.equal(ctx.storage.get("budgets").root, 5)

  const garbage = await runCommand(ctx, "/budget not-a-number")
  assert.match(garbage, /is not a dollar amount/)
  assert.equal(ctx.storage.get("budgets").root, 5)

  await runCommand(ctx, "/budget off")
  assert.equal(ctx.storage.get("budgets").root, null)

  await budget.handleUsage("root", 100)
  assert.equal(ctx.calls.interrupt.length, 0)
})

test("persisted caps survive a fresh createBudget on the same storage", async (t) => {
  const storage = new Map()

  const firstCtx = makeCtx({ storage })
  const first = createBudget(firstCtx)
  await first.ready
  await runCommand(firstCtx, "/budget 5")
  assert.equal(storage.get("budgets").root, 5)
  first.dispose()

  const secondCtx = makeCtx({ storage })
  const second = createBudget(secondCtx)
  await second.ready
  t.after(() => second.dispose())

  await second.handleUsage("root", 5)

  assert.deepEqual(secondCtx.calls.interrupt, [{ sessionID: "root", resume: false }])
  assert.equal(notices(secondCtx).length, 1)
})

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

test("the event subscription forwards usage events to handleUsage", async (t) => {
  const { ctx, budget } = await setup(t, { options: { budgetUSD: 5 } })

  assert.equal(ctx.feed.subscribeCalls.length, 1)
  assert.deepEqual(ctx.feed.subscribeCalls[0].types, ["session.usage.updated"])

  ctx.feed.push({
    type: "session.usage.updated",
    data: { sessionID: "root", cost: 5 },
  })

  await waitFor(() => ctx.calls.interrupt.length === 1)

  assert.deepEqual(ctx.calls.interrupt, [{ sessionID: "root", resume: false }])
  assert.equal(notices(ctx).length, 1)

  await budget.handleUsage("root", 5)
  assert.equal(ctx.calls.interrupt.length, 1)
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
