import type {
  LanguageModelV2,
  LanguageModelV2CallOptions,
  LanguageModelV2CallWarning,
  LanguageModelV2Content,
  LanguageModelV2FinishReason,
  LanguageModelV2Prompt,
  LanguageModelV2StreamPart,
  LanguageModelV2ToolResultOutput,
  LanguageModelV2Usage,
} from '@ai-sdk/provider'
import type { PlanEngine } from '../../types/agent-config'
import {
  AgentUnavailableError,
  cancelTurn,
  resumeTurn,
  startTurn,
  type RunnerEvent,
  type RunnerTool,
  type TurnClass,
} from './runner-client'

/** Tool output kept per call when earlier turns are replayed as text. */
const HISTORY_TOOL_OUTPUT_CHARS = 2_000
/** Tool output handed back to the engine for the call it is waiting on. */
const LIVE_TOOL_OUTPUT_CHARS = 200_000

export interface RunnerModelSettings {
  engine: PlanEngine
  modelId: string
  effort: string | null
  /** Appended to the job's own system prompt. */
  instructions: string
  webSearch: boolean
  turnClass: TurnClass
}

function outputText(output: LanguageModelV2ToolResultOutput): { text: string; isError: boolean } {
  switch (output.type) {
    case 'text': return { text: output.value, isError: false }
    case 'json': return { text: JSON.stringify(output.value), isError: false }
    case 'error-text': return { text: output.value, isError: true }
    case 'error-json': return { text: JSON.stringify(output.value), isError: true }
    case 'content': return { text: output.value.map(v => v.type === 'text' ? v.text : `[${v.mediaType}]`).join('\n'), isError: false }
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [${text.length - max} more characters]` : text
}

function renderMessage(m: LanguageModelV2Prompt[number]): string {
  switch (m.role) {
    case 'system': return ''
    case 'user':
      return `Owner: ${m.content.map(p => p.type === 'text' ? p.text : `[attached ${p.mediaType}]`).join('')}`
    case 'assistant':
      return `Assistant: ${m.content.map((p) => {
        if (p.type === 'text') return p.text
        if (p.type === 'tool-call') return `[called ${p.toolName}(${JSON.stringify(p.input)})]`
        return ''
      }).filter(Boolean).join('\n')}`
    case 'tool':
      return m.content.map((r) => {
        const { text, isError } = outputText(r.output)
        return `[${r.toolName} ${isError ? 'failed' : 'returned'}: ${clip(text, HISTORY_TOOL_OUTPUT_CHARS)}]`
      }).join('\n')
  }
}

/**
 * The engine sees one fresh session per turn, seeded with the conversation
 * as text. Earlier turns are fenced off so the owner's current message is
 * unambiguous; tool calls and results in them are summarised.
 */
export function renderPrompt(prompt: LanguageModelV2Prompt, instructions: string): { system: string; transcript: string } {
  const system = [...prompt.filter(m => m.role === 'system').map(m => m.content), instructions.trim()].filter(Boolean).join('\n\n')
  const rest = prompt.filter(m => m.role !== 'system')
  let lastUser = -1
  rest.forEach((m, i) => { if (m.role === 'user') lastUser = i })
  const earlier = rest.slice(0, Math.max(lastUser, 0)).map(renderMessage).filter(Boolean)
  const current = lastUser >= 0 ? rest[lastUser]! : null
  const after = rest.slice(lastUser + 1).map(renderMessage).filter(Boolean)
  const parts: string[] = []
  if (earlier.length) {
    parts.push(`<earlier_conversation>\nThis is the conversation so far, for context. Tool results in it are shortened; call the tool again if you need the full data.\n\n${earlier.join('\n\n')}\n</earlier_conversation>`)
  }
  if (current && current.role === 'user') {
    parts.push(`Current message from the owner:\n${current.content.map(p => p.type === 'text' ? p.text : `[attached ${p.mediaType}]`).join('')}`)
  }
  if (after.length) {
    parts.push(`<progress_this_turn>\nYou already did this for the current message:\n\n${after.join('\n\n')}\n</progress_this_turn>\nContinue from there.`)
  }
  return { system, transcript: parts.join('\n\n') }
}

const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }

function addUsage(a: typeof EMPTY_USAGE, b: { inputTokens: number; outputTokens: number }): typeof EMPTY_USAGE {
  const inputTokens = a.inputTokens + b.inputTokens
  const outputTokens = a.outputTokens + b.outputTokens
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

/**
 * A Claude Code or Codex turn, presented to the AI SDK as an ordinary model.
 *
 * The engine runs its own tool loop, but its tools are only relayed by the
 * runner: each call pauses the turn and comes back here as a `tool-call`
 * with finish reason `tool-calls`. The AI SDK then runs the tool exactly as
 * it would for any provider and calls this model again with the result,
 * which resumes the paused turn instead of starting a new one. One instance
 * serves one request; call `release()` when the request ends.
 */
export class RunnerLanguageModel implements LanguageModelV2 {
  readonly specificationVersion = 'v2'
  readonly provider: string
  readonly modelId: string
  readonly supportedUrls = {}
  private paused: { turnId: string; callIds: Set<string> } | null = null
  /** Used by a turn that was cancelled before it could report it. The next step counts it. */
  private unreported = EMPTY_USAGE
  /** True once this instance has streamed any text or tool call. */
  produced = false

  constructor(private settings: RunnerModelSettings) {
    this.provider = settings.engine
    this.modelId = settings.modelId
  }

  async doGenerate(options: LanguageModelV2CallOptions): Promise<Awaited<ReturnType<LanguageModelV2['doGenerate']>>> {
    const { stream } = await this.doStream(options)
    const content: LanguageModelV2Content[] = []
    let text = ''
    let usage: LanguageModelV2Usage = EMPTY_USAGE
    let finishReason: LanguageModelV2FinishReason = 'unknown'
    const warnings: LanguageModelV2CallWarning[] = []
    const reader = stream.getReader()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.type === 'text-delta') text += value.delta
      else if (value.type === 'tool-call') content.push(value)
      else if (value.type === 'finish') {
        usage = value.usage
        finishReason = value.finishReason
      }
      else if (value.type === 'error') throw value.error
      else if (value.type === 'stream-start') warnings.push(...value.warnings)
    }
    if (text) content.unshift({ type: 'text', text })
    return { content, finishReason, usage, warnings }
  }

  async doStream(options: LanguageModelV2CallOptions): Promise<Awaited<ReturnType<LanguageModelV2['doStream']>>> {
    const warnings: LanguageModelV2CallWarning[] = []
    if (options.toolChoice && options.toolChoice.type !== 'auto') warnings.push({ type: 'unsupported-setting', setting: 'toolChoice' })
    const last = options.prompt[options.prompt.length - 1]
    const paused = this.paused
    // Structured output arrives whole at the end, after whatever the engine said on the way.
    const wantsJson = options.responseFormat?.type === 'json'
    let events: AsyncGenerator<RunnerEvent>
    let first: IteratorResult<RunnerEvent>
    if (paused && last?.role === 'tool' && last.content.every(r => paused.callIds.has(r.toolCallId))) {
      this.paused = null
      const results = last.content.map((r) => {
        const { text, isError } = outputText(r.output)
        return { callId: r.toolCallId, output: clip(text, LIVE_TOOL_OUTPUT_CHARS), isError }
      })
      try {
        events = await resumeTurn(paused.turnId, results, options.abortSignal)
        first = await events.next()
      }
      catch (err) {
        await this.cancel(paused.turnId)
        throw err
      }
    }
    else {
      if (paused) await this.release()
      const { system, transcript } = renderPrompt(options.prompt, this.settings.instructions)
      const tools: RunnerTool[] = (options.tools ?? []).flatMap(t => t.type === 'function'
        ? [{ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema as Record<string, unknown> }]
        : [])
      const outputSchema = options.responseFormat?.type === 'json' && options.responseFormat.schema
        ? options.responseFormat.schema as Record<string, unknown>
        : null
      events = await startTurn({
        engine: this.settings.engine,
        model: this.settings.modelId,
        effort: this.settings.effort,
        system,
        transcript,
        tools,
        webSearch: this.settings.webSearch,
        outputSchema,
      }, this.settings.turnClass, options.abortSignal)
      first = await events.next()
    }

    // Read up to the first event, so an engine that cannot take the turn at
    // all fails here, where a backup can still answer instead.
    if (!first.done && first.value.type === 'finish') {
      const o = first.value.outcome
      if (o.kind === 'limit' || o.kind === 'signed-out') {
        throw new AgentUnavailableError(o.kind, o.message, o.kind === 'limit' ? o.resetsAt : undefined)
      }
    }

    const self = this
    const stream = new ReadableStream<LanguageModelV2StreamPart>({
      async start(controller) {
        controller.enqueue({ type: 'stream-start', warnings })
        let textId: string | null = null
        let reasoningId: string | null = null
        let n = 0
        let usage = self.unreported
        self.unreported = EMPTY_USAGE
        let wroteText = false
        let heldText = ''
        const closeText = () => {
          if (textId) controller.enqueue({ type: 'text-end', id: textId })
          textId = null
        }
        const closeReasoning = () => {
          if (reasoningId) controller.enqueue({ type: 'reasoning-end', id: reasoningId })
          reasoningId = null
        }
        const writeText = (delta: string) => {
          if (!textId) {
            textId = `t${n++}`
            controller.enqueue({ type: 'text-start', id: textId })
          }
          controller.enqueue({ type: 'text-delta', id: textId, delta })
          if (delta) {
            wroteText = true
            self.produced = true
          }
        }
        const callIds = new Set<string>()
        try {
          let next = first
          while (!next.done) {
            const ev = next.value
            switch (ev.type) {
              case 'text-delta':
                closeReasoning()
                if (wantsJson) heldText += ev.delta
                else writeText(ev.delta)
                break
              case 'reasoning-delta':
                if (!reasoningId) {
                  reasoningId = `r${n++}`
                  controller.enqueue({ type: 'reasoning-start', id: reasoningId })
                }
                controller.enqueue({ type: 'reasoning-delta', id: reasoningId, delta: ev.delta })
                break
              case 'tool-call':
                closeText()
                closeReasoning()
                callIds.add(ev.callId)
                self.produced = true
                controller.enqueue({ type: 'tool-call', toolCallId: ev.callId, toolName: ev.name, input: JSON.stringify(ev.input ?? {}) })
                break
              case 'usage':
                usage = addUsage(usage, ev)
                break
              case 'paused':
                closeText()
                closeReasoning()
                self.paused = { turnId: ev.turnId, callIds }
                controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage })
                controller.close()
                return
              case 'finish': {
                closeReasoning()
                if (ev.output !== undefined && !wroteText) {
                  const id = textId ?? `t${n++}`
                  if (!textId) controller.enqueue({ type: 'text-start', id })
                  textId = id
                  controller.enqueue({ type: 'text-delta', id, delta: JSON.stringify(ev.output) })
                }
                else if (heldText) writeText(heldText)
                closeText()
                const o = ev.outcome
                if (o.kind === 'finished') controller.enqueue({ type: 'finish', finishReason: 'stop', usage })
                else if (o.kind === 'stopped') controller.enqueue({ type: 'finish', finishReason: 'other', usage })
                else {
                  const error = o.kind === 'failed' ? new Error(o.message) : new AgentUnavailableError(o.kind, o.message, o.kind === 'limit' ? o.resetsAt : undefined)
                  controller.enqueue({ type: 'error', error })
                  controller.enqueue({ type: 'finish', finishReason: 'error', usage })
                }
                controller.close()
                return
              }
              case 'web-search':
                break
            }
            next = await events.next()
          }
          closeText()
          controller.enqueue({ type: 'error', error: new Error('The agent runner closed the turn without finishing it.') })
          controller.enqueue({ type: 'finish', finishReason: 'error', usage })
          controller.close()
        }
        catch (err) {
          controller.enqueue({ type: 'error', error: err })
          controller.enqueue({ type: 'finish', finishReason: 'error', usage })
          controller.close()
        }
      },
    })
    return { stream }
  }

  /** Cancels a turn left paused, e.g. when the step limit or Stop ends the request. */
  async release(): Promise<void> {
    const paused = this.paused
    this.paused = null
    if (paused) await this.cancel(paused.turnId)
  }

  private async cancel(turnId: string): Promise<void> {
    const left = await cancelTurn(turnId)
    if (left) this.unreported = addUsage(this.unreported, left)
  }
}
