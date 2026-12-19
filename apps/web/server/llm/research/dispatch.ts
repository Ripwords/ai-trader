import { parseSlashCommand } from './commands'

export interface SlashDispatch { toolName: string; directive: string }

export type StepToolChoice = { type: 'tool'; toolName: string } | 'auto'
/** Force the dispatched tool on the first step only; auto thereafter so the model writes prose. */
export function stepToolChoice(toolName: string, stepNumber: number): StepToolChoice {
  return stepNumber === 0 ? { type: 'tool', toolName } : 'auto'
}

/**
 * Map a slash-command message to a deterministic tool dispatch: the tool to
 * force via streamText toolChoice, plus a directive appended to the system
 * prompt that pins the exact arguments. Returns null for natural-language input.
 */
export function slashDispatch(latestUserText: string): SlashDispatch | null {
  const parsed = parseSlashCommand(latestUserText)
  if (!parsed) return null
  const { command, args } = parsed
  const input = {
    ...Object.fromEntries(Object.entries(args).filter(([, value]) => value.length > 0)),
    ...(command.preset ? { preset: command.preset } : {}),
    ...(command.view ? { view: command.view } : {}),
  }
  const directive =
    `The user invoked /${command.name}. Call ${command.tool} with ${JSON.stringify(input)}. ` +
    'Write the response using the relevant research guidance.'
  return { toolName: command.tool, directive }
}
