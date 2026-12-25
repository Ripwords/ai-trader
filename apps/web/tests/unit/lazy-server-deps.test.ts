import { expect, it, vi } from 'vitest'

const loaded = vi.hoisted(() => new Set<string>())
vi.mock('ai', () => { loaded.add('ai'); return { tool: (t: unknown) => t } })
vi.mock('web-push', () => { loaded.add('web-push'); return { default: {} } })
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => { loaded.add('mcp'); return { Client: class {} } })
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => { loaded.add('mcp-http'); return { StreamableHTTPClientTransport: class {} } })

// notifications.ts and holdings.ts are in the server's entry chunk, so a static import here is paid at every boot.
it('loads the MCP SDK, AI SDK and web-push only on first use', async () => {
  const mcp = await import('../../server/llm/mcp')
  await import('../../server/lib/push/web-push')
  expect(await mcp.getGhostfolioTools()).toEqual({})
  expect([...loaded]).toEqual([])
})
