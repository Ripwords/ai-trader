// Values from these packages are imported on first use: this module is in the server's entry chunk.
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Tool, tool } from 'ai'
import { z } from 'zod'
import { GHOSTFOLIO_PURPOSES, GHOSTFOLIO_TOOL_ALLOWLIST } from './tool-names'

export { GHOSTFOLIO_TOOL_ALLOWLIST }

// MCP tool args are dynamic (JSON Schema from the server), so we deliberately
// erase the type to align with how `streamText` consumes the merged tool record.
type McpTool = Tool

/** Cached singleton — opening an MCP connection is non-trivial; we don't
 *  want to do it per request. The in-flight connect is memoised too, so two
 *  concurrent first callers share one client instead of opening two. */
let _client: Client | null = null
let _connecting: Promise<Client | null> | null = null
let _toolsCache: Record<string, McpTool> | null = null
// Every chat message asks for the client, so a down server would otherwise
// cost each message a full connect attempt before the model starts.
let _failedAt: number | null = null

const CONNECT_TIMEOUT_MS = 3_000
const FAILED_CONNECT_TTL_MS = 60_000

async function loadSdk() {
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  ])
  return { Client, StreamableHTTPClientTransport }
}

/** Loads the MCP client if Ghostfolio is set up, so a deadline on connecting need not cover it. Never rejects. */
export async function warmGhostfolio(): Promise<void> {
  if (!process.env.GHOSTFOLIO_MCP_URL || !process.env.GHOSTFOLIO_MCP_BEARER) return
  await loadSdk().catch(() => {}) // getClient reports it
}

async function getClient(): Promise<Client | null> {
  if (_client) return _client
  if (_connecting) return _connecting
  if (_failedAt !== null && Date.now() - _failedAt < FAILED_CONNECT_TTL_MS) return null
  const url = process.env.GHOSTFOLIO_MCP_URL
  const bearer = process.env.GHOSTFOLIO_MCP_BEARER
  if (!url || !bearer) return null
  _connecting = (async () => {
    let client: Client | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const { Client, StreamableHTTPClientTransport } = await loadSdk()
      client = new Client({ name: 'ai-trader', version: '0.1.0' }, { capabilities: {} })
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      })
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`connect timed out after ${CONNECT_TIMEOUT_MS} ms`)), CONNECT_TIMEOUT_MS)
        }),
      ])
      _client = client
      _failedAt = null
      return client
    } catch (err) {
      console.warn('[mcp] ghostfolio connect failed:', err instanceof Error ? err.message : String(err))
      _failedAt = Date.now()
      void client?.close().catch(() => {})
      return null
    } finally {
      clearTimeout(timer)
      _connecting = null
    }
  })()
  return _connecting
}

interface ViewSchema {
  properties?: Record<string, unknown>
  required?: string[]
  additionalProperties?: unknown
}

function describeArgument(schema: unknown): string {
  if (!schema || typeof schema !== 'object') return 'unknown'
  const field = schema as Record<string, unknown>
  const choices = field.anyOf ?? field.oneOf
  if (Array.isArray(choices)) return choices.map(describeArgument).join(' | ')
  const type = field.items ? `array of ${describeArgument(field.items)}` : String(field.type ?? 'unknown')
  if (Array.isArray(field.enum)) return `${type} ${JSON.stringify(field.enum)}`
  if ('const' in field) return `${type} ${JSON.stringify(field.const)}`
  return type
}

function describeView(name: string, schema: ViewSchema, description?: string): string {
  const sentence = description?.trim().replace(/\s+/g, ' ').split(/(?<=[.!?]) /, 1)[0] || GHOSTFOLIO_PURPOSES[name]!
  const purpose = sentence.length > 120 ? `${sentence.slice(0, 119).trimEnd()}…` : sentence
  const keys = new Set([...Object.keys(schema.properties ?? {}), ...(schema.required ?? [])])
  const args = [...keys].map((key) => {
    const required = schema.required?.includes(key) ? 'required' : 'optional'
    return `${key} (${describeArgument(schema.properties?.[key])}, ${required})`
  })
  return `${name}: ${purpose} Args: ${args.join(', ') || 'none listed'}`
}

function foldViewArgs(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const { view, args, ...extra } = input as Record<string, unknown>
  if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) return input
  return { view, args: { ...extra, ...args } }
}

function ghostfolioTools(
  advertised: { name: string; description?: string; inputSchema?: ViewSchema }[],
  read: typeof callGhostfolioTool,
  makeTool: typeof tool,
): Record<string, McpTool> {
  const views = new Map(advertised
    .filter(t => GHOSTFOLIO_TOOL_ALLOWLIST.has(t.name))
    .map(({ name, description, inputSchema: schema = {} }) => [
      name, { schema, description: describeView(name, schema, description) },
    ]))
  if (!views.size) return {}
  const names = [...views.keys()] as [string, ...string[]]
  return {
    ghostfolio_read: makeTool({
      description: [
        'Read the Ghostfolio net-worth tracker. Choose a view and pass its arguments in args.',
        ...Array.from(views.values(), v => v.description),
      ].join('\n'),
      inputSchema: z.preprocess(foldViewArgs, z.object({
        view: z.enum(names),
        args: z.record(z.string(), z.unknown()).optional(),
      })),
      execute: async ({ view, args: nested, ...flat }) => {
        const selected = views.get(view)
        if (!selected) return { error: `Unknown Ghostfolio view. Choose one of ${names.join(', ')}.` }
        const args = { ...flat, ...nested }
        const { required, properties, additionalProperties } = selected.schema
        const missing = required?.filter(key => !Object.hasOwn(args, key)) ?? []
        const extra = properties && additionalProperties === false
          ? Object.keys(args).filter(key => !Object.hasOwn(properties, key))
          : []
        if (missing.length || extra.length) {
          return { error: [
            missing.length ? `Missing required arguments: ${missing.join(', ')}.` : '',
            extra.length ? `Unknown arguments: ${extra.join(', ')}.` : '',
            selected.description,
          ].filter(Boolean).join(' ') }
        }
        return read(view, args)
      },
    }) as McpTool,
  }
}

export async function getGhostfolioTools(): Promise<Record<string, McpTool>> {
  if (_toolsCache) return _toolsCache
  if (!(await getClient())) return {}

  try {
    const list = await withSessionRetry(c => c.listTools())
    const advertised = new Set(list.tools.map(t => t.name))
    const missing = [...GHOSTFOLIO_TOOL_ALLOWLIST].filter(name => !advertised.has(name))
    if (missing.length > 0) {
      // A server upgrade that renames a tool would otherwise degrade chat silently.
      console.warn('[mcp] ghostfolio server no longer advertises allowlisted tools:', missing.join(', '))
    }
    const { tool } = await import('ai')
    _toolsCache = ghostfolioTools(list.tools, callGhostfolioTool, tool)
    return _toolsCache
  } catch (err) {
    console.warn('[mcp] ghostfolio listTools failed:', err instanceof Error ? err.message : String(err))
    return {}
  }
}

/** Force a reconnect on next call — useful if the user rotates credentials. */
export function resetMcp() {
  _client = null
  _connecting = null
  _toolsCache = null
  _failedAt = null
}

/**
 * Detects the one error worth transparently retrying: the remote server
 * dropped our session (restart / idle timeout). The StreamableHTTP transport
 * surfaces this as a 404 whose body is `{"message":"Session not found"}` and
 * does NOT clear its dead session id, so without intervention every later call
 * fails forever. Auth failures (401/403) and ordinary tool errors are left to
 * propagate — retrying those would be pointless or, for writes, unsafe.
 */
function isSessionLost(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  if (/session not found/i.test(msg)) return true
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return (err as { code: unknown }).code === 404
  }
  return false
}

/**
 * Runs an MCP operation against the live client, resolving the client fresh
 * each attempt (never capturing a possibly-dead reference). If the server
 * dropped our session, resets the cached singleton and reconnects once. A
 * 404 means the request was rejected before processing, so retrying a write
 * is safe.
 */
async function withSessionRetry<T>(op: (client: Client) => Promise<T>): Promise<T> {
  const client = await getClient()
  if (!client) throw new Error('ghostfolio MCP unavailable')
  try {
    return await op(client)
  } catch (err) {
    if (!isSessionLost(err)) throw err
    resetMcp()
    const fresh = await getClient()
    if (!fresh) throw new Error('ghostfolio MCP unavailable')
    return await op(fresh)
  }
}

export type GhostfolioStatus = 'ok' | 'failing' | 'not_configured'

/**
 * Tri-state Ghostfolio probe so callers can distinguish "user never set this
 * up" from "configured but the connection is broken right now". The chat
 * system prompt uses this to surface MCP failures explicitly to the agent.
 */
export async function getGhostfolioStatus(): Promise<GhostfolioStatus> {
  if (!process.env.GHOSTFOLIO_MCP_URL || !process.env.GHOSTFOLIO_MCP_BEARER) return 'not_configured'
  const client = await getClient()
  return client ? 'ok' : 'failing'
}

/**
 * Direct MCP tool invocation that bypasses the Vercel AI SDK wrapper. Used
 * by the holdings aggregator which needs raw tool calls (not chat-shaped
 * `tool()` definitions). Throws if the MCP is unavailable so callers can
 * catch and downgrade to a `failing` status.
 */
export async function callGhostfolioTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await withSessionRetry(c => c.callTool({ name, arguments: args }))
  const blocks = result.content as Array<{ type: string; text?: string; data?: unknown }>
  const text = blocks
    .filter(b => b.type === 'text' && b.text)
    .map(b => b.text!)
    .join('\n')
  if (text) {
    try { return JSON.parse(text) } catch { return { text } }
  }
  return result
}
