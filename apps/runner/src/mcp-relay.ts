import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Turn } from './turns.js'

/**
 * A tool call can wait on the caller for an hour (a debate). The engines'
 * HTTP clients give up on a request that has been silent for 300 s, so the
 * result streams as SSE and a note goes out on it at this interval.
 */
const KEEPALIVE_MS = 30_000

/**
 * The engines reach a turn's tools here. Nothing is executed: every call is
 * handed to the turn, which passes it to the caller and waits for the result.
 * Listens on loopback only, under a per-turn secret path.
 */
export class McpRelay {
  private http: HttpServer | null = null
  private port = 0

  constructor(private lookup: (turnId: string) => Turn | undefined) {}

  async listen(): Promise<void> {
    this.http = createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        console.error('[relay] request failed', err instanceof Error ? err.message : err)
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    await new Promise<void>(resolve => this.http!.listen(0, '127.0.0.1', resolve))
    this.port = (this.http.address() as AddressInfo).port
  }

  urlFor(turn: Turn): string {
    return `http://127.0.0.1:${this.port}/mcp/${turn.id}/${turn.secret}`
  }

  private async handle(req: IncomingMessage, res: import('node:http').ServerResponse) {
    const [, root, turnId, secret] = (req.url ?? '').split('?')[0]!.split('/')
    const turn = root === 'mcp' && turnId ? this.lookup(turnId) : undefined
    if (!turn || turn.isDone || secret !== turn.secret) {
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const body = await readJson(req)
    const server = new Server({ name: 'app', version: '1.0.0' }, { capabilities: { tools: {}, logging: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: turn.req.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object' } })),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const known = turn.req.tools.some(t => t.name === request.params.name)
      if (!known) return { content: [{ type: 'text', text: `Unknown tool ${request.params.name}` }], isError: true }
      const progressToken = extra._meta?.progressToken
      let beats = 0
      const keepalive = setInterval(() => {
        beats++
        const note = progressToken !== undefined
          ? { method: 'notifications/progress' as const, params: { progressToken, progress: beats, message: `${request.params.name} is still running` } }
          : { method: 'notifications/message' as const, params: { level: 'debug' as const, data: `${request.params.name} is still running` } }
        void extra.sendNotification(note).catch(() => {})
      }, KEEPALIVE_MS)
      try {
        const result = await turn.callTool(request.params.name, request.params.arguments ?? {})
        return { content: [{ type: 'text', text: result.output }], isError: result.isError }
      }
      finally {
        clearInterval(keepalive)
      }
    })
    // Stateless: a fresh server and transport per request, so no session to lose.
    // SSE, not a single JSON reply, so a long call can send keepalives.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  close() {
    this.http?.close()
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : undefined
}
