import { Plugin } from "@opencode/plugin"
import { createBudget } from "./lib/budget.js"
import { DollarBudgetRpc } from "./rpc.js"

/**
 * Dollar budget for a session and its subagents.
 *
 * The cap is a USD amount: `budgetUSD` from the plugin options, or a per-root
 * override set with `/budget`. Spend is the root session's cumulative cost plus
 * the cumulative cost of its descendant sessions. When the total reaches the
 * cap, the root and every known descendant are interrupted.
 *
 * The RPC is what the TUI status line reads; enforcement does not depend on it.
 */
export default Plugin.define({
  id: "dollar-budget",
  async setup(ctx) {
    const budget = createBudget(ctx)
    await budget.ready

    let registration = null
    if (typeof ctx.rpc?.register === "function") {
      try {
        registration = await ctx.rpc.register(DollarBudgetRpc, {
          status: async (input) => budget.status(input.sessionID),
        })
      } catch (err) {
        console.error("[dollar-budget] could not register the status RPC", err)
      }
    }

    return () => {
      try {
        registration?.dispose?.()
      } catch {
        // Nothing useful to do while shutting down.
      }
      budget.dispose()
    }
  },
})
