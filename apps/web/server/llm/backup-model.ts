import type { LanguageModelV2, LanguageModelV2CallOptions, LanguageModelV2StreamPart } from '@ai-sdk/provider'
import { AgentUnavailableError } from './runner-client'

export interface BackupState {
  /** The backup answered: the primary was at its limit, signed out or unreachable. */
  used: boolean
  /** Why the primary could not answer, when it could not. */
  reason: AgentUnavailableError | null
}

/**
 * The primary agent's model, falling back to the backup only when the
 * primary cannot take a step at all and nothing has been produced yet in this
 * request: no text and no tool call. Later than that, switching could repeat
 * an order or an alert the primary already placed, so the error stands.
 */
export function withBackup(
  primary: LanguageModelV2,
  backup: LanguageModelV2,
  state: BackupState,
  /** Narrows the tools offered to the backup to what its own access allows. */
  backupAllows: (toolName: string) => boolean = () => true,
): LanguageModelV2 {
  const forBackup = (options: LanguageModelV2CallOptions): LanguageModelV2CallOptions => options.tools
    ? { ...options, tools: options.tools.filter(t => t.type !== 'function' || backupAllows(t.name)) }
    : options
  let produced = false
  const watch = (stream: ReadableStream<LanguageModelV2StreamPart>) => stream.pipeThrough(new TransformStream<LanguageModelV2StreamPart, LanguageModelV2StreamPart>({
    transform(part, controller) {
      if ((part.type === 'text-delta' && part.delta) || part.type === 'tool-call') produced = true
      controller.enqueue(part)
    },
  }))
  const pick = async <T>(options: LanguageModelV2CallOptions, run: (m: LanguageModelV2, o: LanguageModelV2CallOptions) => PromiseLike<T>): Promise<T> => {
    if (state.used) return run(backup, forBackup(options))
    try {
      return await run(primary, options)
    }
    catch (err) {
      if (!(err instanceof AgentUnavailableError) || produced) throw err
      state.used = true
      state.reason = err
      return run(backup, forBackup(options))
    }
  }
  return {
    specificationVersion: 'v2',
    provider: primary.provider,
    modelId: primary.modelId,
    supportedUrls: primary.supportedUrls,
    doGenerate: (options: LanguageModelV2CallOptions) => pick(options, (m, o) => m.doGenerate(o)),
    doStream: async (options: LanguageModelV2CallOptions) => {
      const result = await pick(options, (m, o) => m.doStream(o))
      return { ...result, stream: watch(result.stream) }
    },
  }
}
