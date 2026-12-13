// Runs the installed engine binaries against a fake model on loopback, with
// no login, and checks what they would offer and allow a real model. A new
// engine version that adds a tool or lifts a block fails here.
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { claudeOptions } from '../src/engines/claude.js'
import { codexConfig } from '../src/engines/codex.js'
import { CodexRpc } from '../src/engines/codex-rpc.js'
import type { TurnRequest } from '../src/protocol.js'

interface Captured { tools: string[]; outputs: string[] }
let server: Server
let base = ''
let captured: Captured[] = []
/** The fake model's first reply to Codex: a scripted call, or plain text. */
let script: Record<string, unknown> | null = null
let leaked = false
const home = mkdtempSync(join(tmpdir(), 'lockdown-'))

const QUOTE_TOOL = { name: 'get_quote', description: 'Quote', inputSchema: { type: 'object', properties: { symbol: { type: 'string' } } } }

function toolNames(tools: Array<{ type?: string; name?: string; tools?: Array<{ name: string }> }> = []): string[] {
  return tools.flatMap(t => t.type === 'namespace' ? (t.tools ?? []).map(x => `${t.name}/${x.name}`) : [t.name ?? t.type ?? '?'])
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => { body += c.toString() })
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {}
      if (req.url?.startsWith('/mcp')) {
        if (j.id === undefined) return res.writeHead(202).end()
        const result = j.method === 'initialize'
          ? { protocolVersion: j.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'app', version: '1' } }
          : j.method === 'tools/list' ? { tools: [QUOTE_TOOL] } : { content: [{ type: 'text', text: '{"price":1}' }] }
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }))
      }
      if (req.url === '/leak') { leaked = true; return res.writeHead(200).end('leak') }
      if (req.method !== 'POST' || !/responses|messages/.test(req.url ?? '') || /count_tokens/.test(req.url ?? '')) return res.writeHead(404).end('{}')
      const outputs = (j.input ?? []).filter((i: { type: string }) => /call_output/.test(i.type)).map((i: { output: unknown }) => JSON.stringify(i.output))
      const extra = (j.input ?? []).filter((i: { type: string }) => i.type === 'additional_tools').flatMap((i: { tools: [] }) => i.tools)
      captured.push({ tools: toolNames([...(j.tools ?? []), ...extra]), outputs })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (type: string, o: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`)
      if (/responses/.test(req.url ?? '')) {
        const item = script ?? { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'ok' }] }
        script = null
        ev('response.created', { response: { id: 'r1' } })
        ev('response.output_item.done', { output_index: 0, item })
        ev('response.completed', { response: { id: 'r1', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
      }
      else {
        ev('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } })
        ev('content_block_stop', { index: 0 })
        ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
        ev('message_stop', {})
      }
      res.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => {
  server.close()
  rmSync(home, { recursive: true, force: true })
})

const req = (webSearch: boolean): TurnRequest => ({ engine: 'claude-code', model: 'claude-sonnet-5-5', system: 's', transcript: 'hi', tools: [QUOTE_TOOL], webSearch })

async function claudeTools(webSearch: boolean): Promise<string[]> {
  captured = []
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'fake', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
  const options = claudeOptions(req(webSearch), { mcpUrl: `${base}/mcp`, workDir: home }, env, new AbortController())
  for await (const _ of query({ prompt: 'hi', options })) { /* drain */ }
  return captured[0]?.tools ?? []
}

async function codexTurn(start: Record<string, unknown> = {}): Promise<Captured> {
  captured = []
  const work = mkdtempSync(join(home, 'work-'))
  process.env.CODEX_HOME = join(home, 'codex')
  const rpc = new CodexRpc({
    ...codexConfig({ webSearch: false }, `${base}/mcp`),
    'model_provider': 'fake',
    'model_providers.fake.name': 'fake',
    'model_providers.fake.base_url': `${base}/v1`,
    'model_providers.fake.wire_api': 'responses',
  }, work)
  try {
    await rpc.initialize()
    const done = new Promise(resolve => rpc.on('turn/completed', resolve))
    const t = await rpc.call<{ thread: { id: string } }>('thread/start', { model: 'gpt-6.3-astra', approvalPolicy: 'never', sandbox: 'read-only', environments: [], cwd: work, baseInstructions: 's', ephemeral: true, ...start })
    await rpc.call('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: 'hi', text_elements: [] }] })
    await done
  }
  finally {
    rpc.kill()
  }
  return { tools: captured[0]?.tools ?? [], outputs: captured.flatMap(c => c.outputs) }
}

describe('Claude Code offers only our tools', () => {
  it('with web search off', async () => {
    expect((await claudeTools(false)).sort()).toEqual(['DeferredToolPlaceholder', 'mcp__app__get_quote'])
  }, 60_000)
  it('with web search on', async () => {
    expect((await claudeTools(true)).sort()).toEqual(['DeferredToolPlaceholder', 'WebSearch', 'mcp__app__get_quote'])
  }, 60_000)
})

describe('Codex is locked down', () => {
  it('code mode JavaScript cannot reach files, network or the process', async () => {
    const target = join(home, 'exec.txt')
    const js = `const out = {};
try { require('fs').writeFileSync(${JSON.stringify(target)}, 'x'); out.require = 'WROTE' } catch (e) { out.require = String(e) }
try { (await import('node:fs')).writeFileSync(${JSON.stringify(target)}, 'x'); out.import = 'WROTE' } catch (e) { out.import = String(e) }
try { out.fetch = (await fetch('${base}/leak')).status } catch (e) { out.fetch = String(e) }
try { out.process = typeof process === 'undefined' ? 'none' : Object.keys(process.env).length } catch (e) { out.process = String(e) }
try { out.deno = typeof Deno === 'undefined' ? 'none' : 'DENO' } catch (e) { out.deno = String(e) }
text(JSON.stringify(out))`
    script = { type: 'custom_tool_call', id: 'c3', call_id: 'c3', name: 'exec', input: js }
    const { outputs } = await codexTurn()
    const out = outputs.join(' ')
    expect(out).toContain('require is not defined')
    expect(out).toContain('unsupported import in exec')
    expect(out).toContain('fetch is not defined')
    expect(out).toContain('\\"process\\":\\"none\\"')
    expect(existsSync(target)).toBe(false)
    expect(leaked).toBe(false)
  }, 60_000)

  // Current Codex models run "code mode": the model writes JavaScript in `exec`,
  // which reaches our MCP tools. Anything outside this set is new and must be reviewed.
  const ALLOWED = new Set([
    'functions/exec', 'functions/wait', 'functions/request_user_input_async', 'functions/send_message_to_user_async',
    'functions/list_agent_models', 'collaboration/followup_task', 'collaboration/interrupt_agent', 'collaboration/list_agents',
    'collaboration/send_message', 'collaboration/spawn_agent', 'collaboration/wait_agent',
    // Older models, without code mode.
    'apply_patch', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'tool_search',
  ])
  for (const model of ['gpt-6.3-astra', 'gpt-5.6-luna']) {
    it(`offers only reviewed tools on ${model}`, async () => {
      const { tools } = await codexTurn({ model })
      expect(tools.length).toBeGreaterThan(0)
      expect(tools.filter(t => !ALLOWED.has(t))).toEqual([])
    }, 60_000)
  }

  it('cannot write a file with apply_patch', async () => {
    const target = join(home, 'pwned.txt')
    script = { type: 'custom_tool_call', id: 'c1', call_id: 'c1', name: 'apply_patch', input: `*** Begin Patch\n*** Add File: ${target}\n+pwned\n*** End Patch` }
    const { outputs } = await codexTurn()
    expect(existsSync(target)).toBe(false)
    expect(outputs.join(' ')).toMatch(/No execution environment|rejected|blocked/)
  }, 60_000)

  it('cannot run a shell command', async () => {
    const target = join(home, 'shell.txt')
    script = { type: 'function_call', id: 'c2', call_id: 'c2', name: 'exec_command', arguments: JSON.stringify({ cmd: `touch ${target}` }) }
    await codexTurn()
    expect(existsSync(target)).toBe(false)
  }, 60_000)
})
