import { isValidTimeZone } from '../../types/notifications'
import { PROMPT_GROUP_LABELS, type PromptGroup, type PromptView } from '../../types/prompts'

export const SETTINGS_TABS = [
  { value: 'models', label: 'models' },
  { value: 'briefs', label: 'briefs' },
  { value: 'notifications', label: 'notifications' },
  { value: 'trading', label: 'trading' },
  { value: 'memory', label: 'memory' },
  { value: 'prompts', label: 'prompts' },
] as const

export type SettingsTab = typeof SETTINGS_TABS[number]['value']

export function parseSettingsTab(q: unknown): SettingsTab {
  return SETTINGS_TABS.find(t => t.value === q)?.value ?? 'models'
}

const GROUP_ORDER: PromptGroup[] = ['chat', 'research', 'news', 'algo', 'agents']

export interface PromptGroupView {
  group: PromptGroup
  label: string
  prompts: PromptView[]
}

/** Prompts in Settings order, one entry per non-empty group. */
export function groupPrompts(prompts: PromptView[]): PromptGroupView[] {
  return GROUP_ORDER
    .map(group => ({ group, label: PROMPT_GROUP_LABELS[group], prompts: prompts.filter(p => p.group === group) }))
    .filter(g => g.prompts.length > 0)
}

/**
 * Zones for the picker. Browsers list one name per zone and leave out the
 * others (Asia/Kolkata, UTC), so a valid name that is typed is offered too.
 */
export function timezoneOptions(supported: string[], current: string, typed: string): string[] {
  const list = supported.includes('UTC') ? [...supported] : ['UTC', ...supported]
  const wanted = typed.trim()
  for (const zone of [current, /^[a-z]/i.test(wanted) && isValidTimeZone(wanted) ? wanted : '']) {
    if (zone && !list.some(z => z.toLowerCase() === zone.toLowerCase())) list.unshift(zone)
  }
  return list
}
