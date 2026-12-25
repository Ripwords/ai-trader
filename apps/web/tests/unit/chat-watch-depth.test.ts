import { Chat } from '@ai-sdk/vue'
import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai'
import { nextTick, watch } from 'vue'
import { expect, it } from 'vitest'

/** The chat page watches messages one level deep, so every update has to replace a message, not change it in place. */
it('replaces the message on every streamed piece, tool result and ending', async () => {
  let push!: (chunk: UIMessageChunk) => void
  let end!: () => void
  const transport: ChatTransport<UIMessage> = {
    sendMessages: async () => new ReadableStream<UIMessageChunk>({
      start(c) {
        push = chunk => c.enqueue(chunk)
        end = () => c.close()
      },
    }),
    reconnectToStream: async () => null,
  }
  const chat = new Chat<UIMessage>({ transport })
  let changes = 0
  const stop = watch(() => chat.messages, () => { changes++ }, { deep: 1 })
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 5))
    await nextTick()
  }

  const sent = chat.sendMessage({ text: 'hi' })
  await settle()
  expect(changes).toBeGreaterThan(0)

  const chunks: UIMessageChunk[] = [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'one' },
    { type: 'text-delta', id: 't', delta: ' two' },
    { type: 'text-end', id: 't' },
    { type: 'tool-input-available', toolCallId: 'k', toolName: 'market_kline', input: {} },
    { type: 'tool-output-available', toolCallId: 'k', output: { bars: [1] } },
  ]
  push({ type: 'start', messageId: 'a' })
  await settle()
  for (const chunk of chunks) {
    const before = changes
    push(chunk)
    await settle()
    expect(changes, chunk.type).toBeGreaterThan(before)
  }
  end()
  await sent
  stop()
})
