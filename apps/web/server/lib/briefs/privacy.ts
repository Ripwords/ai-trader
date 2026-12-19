import type { Dossier } from './gather'

const MAX_SEARCH_CHARS = 120
/** Below this a figure is as likely a count, a percent or an index name as the owner's money. */
const SMALLEST_AMOUNT = 1_000
const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mn: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 }

function amountsIn(text: string): number[] {
  return [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|mn|m|million|bn|b|billion)?(?![a-z\d])/gi)].flatMap(([, digits = '', unit]) => {
    const value = Number(digits.replace(/,/g, '')) * (unit ? SCALE[unit.toLowerCase()]! : 1)
    const isYear = !unit && /^(19|20)\d\d$/.test(digits)
    return value >= SMALLEST_AMOUNT && !isYear ? [value] : []
  })
}

function numbersUnder(value: unknown): number[] {
  if (typeof value === 'number') return [Math.abs(value)]
  return value && typeof value === 'object' ? Object.values(value).flatMap(numbersUnder) : []
}

/** Every figure that could say what the owner has, owes or saves. */
export function ownerAmounts(d: Dossier): number[] {
  return [
    ...numbersUnder([d.investments, d.netWorth, d.plan, d.monthlyContribution]).filter(n => n >= SMALLEST_AMOUNT),
    ...d.memories.flatMap(amountsIn),
  ]
}

export function holdsOwnerAmount(text: string, owned: readonly number[]): boolean {
  return amountsIn(text).some(said => owned.some(n => Math.abs(said / n - 1) < 0.005))
}

/** Why a text may not be sent to a search provider, or null when it may. */
export function refuseToSend(text: string, owned: readonly number[]): string | null {
  if (text.length > MAX_SEARCH_CHARS) return `A search may have at most ${MAX_SEARCH_CHARS} characters. Use a few public keywords.`
  if (/\S+@\S+\.\S+/.test(text)) return 'A search may not hold an email address.'
  if (/:\/\/|\bwww\./i.test(text)) return 'A search may not hold a link.'
  if (holdsOwnerAmount(text, owned)) return 'A search may not hold an amount of the owner\'s. Search for the company or topic instead.'
  return null
}
