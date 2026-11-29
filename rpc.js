import { Rpc } from "@opencode/plugin/rpc"

/**
 * Status contract for the TUI footer: the cap and spend of the session tree the
 * given session belongs to.
 */
export const DollarBudgetRpc = Rpc.define({
  id: "dollar-budget",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          cap: { type: ["number", "null"] },
          spent: { type: "number" },
          stopped: { type: "boolean" },
        },
        required: ["cap", "spent", "stopped"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
