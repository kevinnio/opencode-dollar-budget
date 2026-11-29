import plugin from "./tui.tsx"

const claims = []
const ctx = {
  ui: {
    slot(claim) {
      claims.push(claim)
      return () => {}
    },
  },
  data: { listen: () => () => {} },
  client: { rpc: () => ({ status: async () => ({ cap: 5, spent: 1, stopped: false }) }) },
}

const cleanup = await plugin.setup(ctx)
console.log("id:", plugin.id, "slots:", claims.length, "append:", claims[0]?.append)
console.log("cleanup:", typeof cleanup)
