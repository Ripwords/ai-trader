// Never expose MCP writes to chat. They would bypass the approval flow.
export const GHOSTFOLIO_PURPOSES: Readonly<Record<string, string>> = {
  get_accounts: 'The accounts Ghostfolio tracks (brokers, banks, cash) with their balances.',
  get_account_balances: 'The balance history of a Ghostfolio account.',
  get_portfolio_details: 'Your tracked portfolio broken down by holding, asset class and account.',
  get_portfolio_holdings: 'Every holding Ghostfolio tracks, across all accounts.',
  get_portfolio_performance: 'Ghostfolio\'s own performance figures for your tracked portfolio over a range.',
  get_position: 'One holding as Ghostfolio records it: quantity, cost and value.',
  get_orders: 'The transactions recorded in Ghostfolio.',
  get_dividends: 'Dividends Ghostfolio has recorded.',
  get_investments: 'How much you have put in over time.',
  get_benchmarks: 'The benchmarks Ghostfolio can compare you against.',
  get_benchmark_performance: 'A benchmark\'s performance over a range.',
}
export const GHOSTFOLIO_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(Object.keys(GHOSTFOLIO_PURPOSES))

const replacements = new Map([
  ['search_news', 'search_web(kind="news", topic=...)'],
  ['thesis_tracker', 'research_get(view="history")'],
  ['dyp_ask', 'investment_research(preset="question")'],
  ['ghostfolio_*', 'ghostfolio_read'],
])
for (const view of GHOSTFOLIO_TOOL_ALLOWLIST) {
  replacements.set(`ghostfolio_${view}`, `ghostfolio_read(view="${view}")`)
}

export function retiredToolWarnings(override: string | null): string[] {
  if (!override) return []
  const names = new Set(override.match(/\bghostfolio_\*|\b\w+\b/g))
  const warnings: string[] = []
  for (const [name, replacement] of replacements) {
    if (names.has(name)) warnings.push(`${name} was retired. Use ${replacement}.`)
  }
  return warnings
}
