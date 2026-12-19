export interface Section {
  key: 'chat' | 'briefs' | 'research' | 'portfolio' | 'orders' | 'algo' | 'usage' | 'settings'
  to: string
  label: string
  // One-line blurb shown in the mobile drawer; never on desktop.
  blurb: string
}

export const SECTIONS: readonly Section[] = [
  { key: 'chat',      to: '/',          label: 'chat',      blurb: 'copilot — charts, news, paper writes' },
  { key: 'briefs',    to: '/briefs',    label: 'briefs',    blurb: 'what changed and what to decide' },
  { key: 'research',  to: '/research',  label: 'research',  blurb: 'multi-agent debate · per-symbol verdict' },
  { key: 'portfolio', to: '/portfolio', label: 'portfolio', blurb: 'cross-broker net worth' },
  { key: 'orders',    to: '/orders',    label: 'orders',    blurb: 'open orders · approval queue' },
  { key: 'algo',      to: '/algo',      label: 'algo',      blurb: 'strategies, backtests, scheduler' },
  { key: 'usage',     to: '/usage',     label: 'usage',     blurb: 'LLM tokens & cost' },
  { key: 'settings',  to: '/settings',  label: 'settings',  blurb: 'model providers & keys' },
] as const

/** Resolve which section the current path belongs to. Longest-prefix wins
 *  so `/research/runs` correctly highlights `research`. The chat
 *  section (`/`) only matches an exact `/`. */
export function activeSectionKey(path: string): Section['key'] {
  const exact = SECTIONS.find(s => s.to === path)
  if (exact) return exact.key
  const prefix = SECTIONS
    .filter(s => s.to !== '/' && path.startsWith(`${s.to}/`))
    .sort((a, b) => b.to.length - a.to.length)[0]
  return prefix?.key ?? 'chat'
}
