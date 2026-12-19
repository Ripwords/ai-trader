import type { Dossier } from './gather'
import { parseListing } from './listing'

const MAX_SEARCH_CHARS = 120
/** Below this a bare figure is as likely a count, a percent or an index name as the owner's money. */
const SMALLEST_BARE_AMOUNT = 1_000
const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mn: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 }
const CURRENCY = 'US\\$|HK\\$|S\\$|\\$|RMB|RM|USD|MYR|HKD|SGD|JPY|CNY|¥'
const AMOUNT = new RegExp(`(?:(?<![a-z])(${CURRENCY})\\s*)?(?:[+−-]\\s*)?(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k|thousand|mn|m|million|bn|b|billion)?(?:\\s?(${CURRENCY}))?(?![a-z\\d])`, 'gi')

/** Figures that read as money: any size with a currency beside it, else only large ones that are not a year. */
function amountsIn(text: string): number[] {
  return [...text.matchAll(AMOUNT)].flatMap(([, before, digits = '', unit, after]) => {
    const value = Number(digits.replace(/,/g, '')) * (unit ? SCALE[unit.toLowerCase()]! : 1)
    const isYear = !unit && /^(19|20)\d\d$/.test(digits)
    return before || after || (value >= SMALLEST_BARE_AMOUNT && !isYear) ? [value] : []
  })
}

/** Every sum of money that says what the owner has, owes or saves. Share counts and public prices are not among them. */
export function ownerAmounts({ investments: inv, netWorth, plan, monthlyContribution, memories }: Dossier): number[] {
  const money: Array<number | null | undefined> = [
    monthlyContribution,
    inv?.total_market_value_reporting, inv?.total_day_change_reporting, inv?.total_unrealized_pl_reporting, inv?.total_cost_basis_reporting,
    ...Object.values(inv?.cash_by_currency ?? {}),
    ...(inv?.by_currency ?? []).flatMap(c => [c.market_value, c.day_change_value, c.unrealized_pl]),
    ...(inv?.positions ?? []).flatMap(p => [p.market_value, p.day_change_value, p.cost_basis, p.unrealized_pl]),
    netWorth?.net_worth_total, netWorth?.cash_total, netWorth?.positions_value,
    ...(netWorth?.accounts ?? []).flatMap(a => [a.balance, a.value_in_base]),
    ...(netWorth?.positions ?? []).flatMap(p => [p.market_value, p.investment]),
    ...(netWorth ? [...netWorth.moomoo_live, ...netWorth.moomoo_paper].map(p => p.market_value) : []),
    ...Object.values(netWorth?.moomoo_live_cash ?? {}),
    ...(plan
      ? [
          plan.net_worth_adjusted, plan.investable_total, plan.locked.total, ...plan.locked.holdings.map(h => h.value),
          ...plan.allocation_rows.flatMap(r => [r.current_value, r.target_value, r.action_value]),
          ...plan.goals.flatMap(g => [g.current_value, g.target_value]),
          plan.liabilities.total_balance, plan.liabilities.monthly_minimum_payment, ...plan.liabilities.rows.flatMap(r => [r.balance, r.minimum_payment]),
          plan.cashflow.monthly_income, plan.cashflow.monthly_expenses, plan.cashflow.monthly_savings, plan.cashflow.monthly_surplus,
        ]
      : []),
    ...memories.flatMap(amountsIn),
  ]
  return money.flatMap(n => n ? [Math.abs(n)] : [])
}

export function holdsOwnerAmount(text: string | number, owned: readonly number[]): boolean {
  const amounts = typeof text === 'number' ? [Math.abs(text)] : amountsIn(text)
  return amounts.some(said => owned.some(n => Math.abs(said / n - 1) < 0.005))
}

/** `1155.KL` and `HK.00700` are public names, whatever number they hold. */
const withoutListings = (text: string): string => text.split(/\s+/).filter((word) => {
  const listing = parseListing(word)
  return listing.kind !== 'listed' || listing.bare
}).join(' ')

/** Why a text may not be sent to a search provider, or null when it may. */
export function refuseToSend(text: string | number, owned: readonly number[]): string | null {
  if (typeof text === 'number') return holdsOwnerAmount(text, owned) ? 'Do not send an amount belonging to the owner.' : null
  if (text.length > MAX_SEARCH_CHARS) return `A search may have at most ${MAX_SEARCH_CHARS} characters. Use a few public keywords.`
  if (/\S+@\S+\.\S+/.test(text)) return 'A search may not hold an email address.'
  if (/:\/\/|\bwww\./i.test(text)) return 'A search may not hold a link.'
  if (holdsOwnerAmount(withoutListings(text), owned)) return 'A search may not hold an amount of the owner\'s. Search for the company or topic instead.'
  return null
}
