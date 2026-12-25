import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { runnerHome } from './env.js'
import { ENGINES, type Engine, type RunEngine, type ToolResult, type TurnClass, type TurnEvent, type TurnRequest } from './protocol.js'
import { TurnRegistry, type Turn } from './turns.js'
import { McpRelay } from './mcp-relay.js'
import { runClaude } from './engines/claude.js'
import { runCodex } from './engines/codex.js'
import {
  CLAUDE_MODELS, clearClaudeToken, claudeStatus, codexLoginState, codexLogout, codexModels, codexStatus,
  saveClaudeToken, shutdownAuth, startCodexLogin,
} from './auth.js'

const SECRET = process.env.RUNNER_SECRET ?? ''
if (SECRET.length < 32) {
  console.error('[runner] RUNNER_SECRET must be at least 32 characters')
  process.exit(1)
}
const PORT = Number(process.env.RUNNER_PORT || 8080)
const HOST = process.env.RUNNER_BIND || '0.0.0.0'

const ENGINE_RUN: Record<Engine, RunEngine> = { 'claude-code': runClaude, 'codex': runCodex }
// All four analysts can hold their turns while waiting for the same tool step.
const MIN_DEBATE_SLOTS = 4
const configuredSlots = Number(process.env.RUNNER_MAX_BACKGROUND || MIN_DEBATE_SLOTS)
const slots = Number.isSafeInteger(configuredSlots) && configuredSlots >= MIN_DEBATE_SLOTS ? configuredSlots : MIN_DEBATE_SLOTS
if (slots !== configuredSlots) console.warn(`[runner] RUNNER_MAX_BACKGROUND must be an integer of at least ${MIN_DEBATE_SLOTS}. Using ${slots}.`)
const registry = new TurnRegistry(slots)
const relay = new McpRelay(id => registry.get(id))

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const digest = (v: string) => createHash('sha256').update(v).digest()
function authorized(req: IncomingMessage): boolean {
  return timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${SECRET}`))
}

async function readBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {} as T
  try { return JSON.parse(text) as T }
  catch { throw new HttpError(400, 'body must be JSON') }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function parseTurn(body: Partial<TurnRequest>): TurnRequest {
  if (!body.engine || !ENGINES.includes(body.engine)) throw new HttpError(400, 'engine must be claude-code or codex')
  if (typeof body.model !== 'string' || !body.model) throw new HttpError(400, 'model is required')
  if (typeof body.system !== 'string' || typeof body.transcript !== 'string') throw new HttpError(400, 'system and transcript are required')
  const tools = Array.isArray(body.tools) ? body.tools : []
  for (const t of tools) {
    if (!t || typeof t.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(t.name)) throw new HttpError(400, `bad tool name ${String(t?.name)}`)
  }
  return {
    engine: body.engine,
    model: body.model,
    effort: typeof body.effort === 'string' ? body.effort : null,
    system: body.system,
    transcript: body.transcript,
    tools,
    webSearch: body.webSearch === true,
    outputSchema: body.outputSchema && typeof body.outputSchema === 'object' ? body.outputSchema : null,
  }
}

/** Streams one segment as NDJSON. A caller that goes away mid-segment stops the turn. */
async function streamSegment(turn: Turn, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-turn-id': turn.id })
  res.flushHeaders()
  let ended = false
  res.on('close', () => {
    if (!ended) turn.cancel()
  })
  for await (const event of turn.segment()) {
    res.write(`${JSON.stringify(event satisfies TurnEvent)}\n`)
  }
  ended = true
  res.end()
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://runner')
  const parts = url.pathname.split('/').filter(Boolean)
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true })
  if (!authorized(req)) throw new HttpError(401, 'unauthorized')

  // Turns
  if (parts[0] === 'turns') {
    if (req.method === 'POST' && parts.length === 1) {
      const body = parseTurn(await readBody<Partial<TurnRequest>>(req))
      const header = req.headers['x-turn-class']
      const cls: TurnClass = header === 'debate' || header === 'small' ? header : 'chat'
      const gone = new AbortController()
      const disconnect = () => gone.abort()
      res.once('close', disconnect)
      if (res.destroyed) gone.abort()
      const turn = await registry.create(body, cls, gone.signal)
      res.off('close', disconnect)
      if (!turn) return
      if (gone.signal.aborted) return turn.cancel()
      turn.start(ENGINE_RUN[body.engine], t => relay.urlFor(t))
      return streamSegment(turn, req, res)
    }
    const turn = parts[1] ? registry.get(parts[1]) : undefined
    if (!turn) throw new HttpError(404, 'no such turn; it may have ended or timed out')
    if (req.method === 'POST' && parts[2] === 'results') {
      const body = await readBody<{ results?: ToolResult[] }>(req)
      if (!Array.isArray(body.results)) throw new HttpError(400, 'results must be an array')
      if (turn.isStreaming) throw new HttpError(409, 'this turn is already streaming')
      turn.resolve(body.results.map(r => ({ callId: String(r.callId), output: String(r.output ?? ''), isError: r.isError === true })))
      return streamSegment(turn, req, res)
    }
    if (req.method === 'DELETE' && parts.length === 2) {
      turn.cancel()
      return json(res, 200, { ok: true, usage: turn.takeUsage() })
    }
  }

  // Engines and sign-in
  if (parts[0] === 'engines') {
    if (req.method === 'GET' && parts.length === 1) {
      const [claude, codex] = await Promise.all([claudeStatus(), codexStatus()])
      return json(res, 200, { 'claude-code': claude, 'codex': codex })
    }
    const engine = parts[1]
    if (engine === 'claude-code') {
      if (req.method === 'POST' && parts[2] === 'token') {
        const { token } = await readBody<{ token?: string }>(req)
        try { await saveClaudeToken(String(token ?? '')) }
        catch (err) { throw new HttpError(400, err instanceof Error ? err.message : 'bad token') }
        return json(res, 200, await claudeStatus())
      }
      if (req.method === 'DELETE' && parts.length === 2) {
        await clearClaudeToken()
        return json(res, 200, await claudeStatus())
      }
      if (req.method === 'GET' && parts[2] === 'models') return json(res, 200, CLAUDE_MODELS)
    }
    if (engine === 'codex') {
      if (req.method === 'POST' && parts[2] === 'login') return json(res, 200, await startCodexLogin())
      if (req.method === 'GET' && parts[2] === 'login' && parts[3]) return json(res, 200, { state: codexLoginState(parts[3]) })
      if (req.method === 'DELETE' && parts.length === 2) {
        await codexLogout()
        return json(res, 200, await codexStatus())
      }
      if (req.method === 'GET' && parts[2] === 'models') return json(res, 200, await codexModels())
    }
  }
  throw new HttpError(404, 'not found')
}

// Engines refuse to start when their home folders are missing.
for (const dir of [runnerHome(), process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]) {
  if (dir) await mkdir(dir, { recursive: true })
}
await relay.listen()
const server = createServer((req, res) => {
  route(req, res).catch((err: unknown) => {
    const status = err instanceof HttpError ? err.status : 500
    if (status === 500) console.error('[runner]', err)
    if (res.headersSent) {
      res.end()
      return
    }
    json(res, status, { error: err instanceof Error ? err.message : String(err) })
  })
})
server.requestTimeout = 0
server.listen(PORT, HOST, () => console.log(`[runner] listening on ${HOST}:${PORT}`))

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    registry.cancelAll()
    shutdownAuth()
    relay.close()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  })
}
