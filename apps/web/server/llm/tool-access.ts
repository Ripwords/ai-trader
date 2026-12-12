import type { ToolSet } from 'ai'
import type { ToolAccess } from '../../types/agent-config'

/** Removed for agents with "Everything except trading". */
export const TRADING_TOOLS: ReadonlySet<string> = new Set([
  'trade_place_order', 'trade_propose_order', 'trade_modify_order', 'trade_cancel_order',
  'algo_kill', 'algo_unkill',
])

/** The tools an agent may call. */
export function toolsFor<T extends ToolSet>(access: ToolAccess, tools: T): Partial<T> {
  if (access === 'full') return tools
  if (access === 'none') return {}
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !TRADING_TOOLS.has(name))) as Partial<T>
}
