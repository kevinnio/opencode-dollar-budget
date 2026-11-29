/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { Show, createResource, createSignal, onCleanup } from "solid-js"
import { DollarBudgetRpc } from "./rpc.js"

type Status = { cap: number | null; spent: number; stopped: boolean } | undefined

function money(value: number) {
  return `$${value.toFixed(2)}`
}

function BudgetStatus(props: { sessionID: string }) {
  const context = usePlugin()
  const [tick, setTick] = createSignal(0)

  // The footer is reactive on its own, but cost and cap change on server
  // events, not in the TUI store, so refetch when a session reports progress.
  const stop = context.data.listen(({ details }) => {
    const type = details.type
    if (type === "session.usage.updated" || type === "session.updated" || type === "session.idle") {
      setTick((n) => n + 1)
    }
  })
  onCleanup(stop)

  const [status] = createResource(
    () => ({ id: props.sessionID, n: tick() }),
    async (source) => {
      try {
        return (await context.client.rpc(DollarBudgetRpc).status({
          sessionID: source.id,
        })) as Status
      } catch {
        return undefined
      }
    },
  )

  return (
    <Show when={status()?.cap != null}>
      <text>{`${money(status()?.spent ?? 0)} / ${money(status()?.cap ?? 0)}`}</text>
    </Show>
  )
}

export default Plugin.define({
  id: "dollar-budget.tui",
  setup(context) {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: ({ sessionID }) =>
        sessionID ? <BudgetStatus sessionID={sessionID} /> : <text />,
    })
  },
})
