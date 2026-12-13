import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Turn } from './turns.js'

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
    const server = new Server({ name: 'app', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: turn.req.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object' } })),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const known = turn.req.tools.some(t => t.name === request.params.name)
      if (!known) return { content: [{ type: 'text', text: `Unknown tool ${request.params.name}` }], isError: true }
      const result = await turn.callTool(request.params.name, request.params.arguments ?? {})
      return { content: [{ type: 'text', text: result.output }], isError: result.isError }
    })
    // Stateless: a fresh server and transport per request, so no session to lose.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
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
