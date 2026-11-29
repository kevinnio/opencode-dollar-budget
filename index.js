import { Plugin } from "@opencode/plugin"
import { createBudget } from "./lib/budget.js"

/**
 * Dollar budget for a session and its subagents.
 *
 * The cap is a USD amount: `budgetUSD` from the plugin options, or a per-root
 * override set with `/budget`. Spend is the root session's cumulative cost plus
 * the cumulative cost of its descendant sessions. When the total reaches the
 * cap, the root is interrupted once and a synthetic notice is posted.
 */
export default Plugin.define({
  id: "dollar-budget",
  async setup(ctx) {
    const budget = createBudget(ctx)
    await budget.ready
    return () => budget.dispose()
  },
})
