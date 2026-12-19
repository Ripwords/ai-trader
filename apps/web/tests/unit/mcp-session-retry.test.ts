import { beforeEach, describe, expect, it, vi } from 'vitest'

// --- Mock the MCP SDK so we can drive callTool/listTools behaviour and count
// how many times a fresh client is connected (i.e. reconnects). ---
const connectMock = vi.fn().mockResolvedValue(undefined)
const callToolMock = vi.fn()
const listToolsMock = vi.fn()
let clientInstances = 0

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    constructor() {
      clientInstances++
    }
    connect = connectMock
    callTool = callToolMock
    listTools = listToolsMock
  },
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {},
}))

/** Mirror the server's real 404 failure: StreamableHTTPError(404, "...Session not found"). */
function sessionLostError(): Error {
  const err = new Error('Error POSTing to endpoint (HTTP 404): {"message":"Session not found"}')
  ;(err as Error & { code: number }).code = 404
  return err
}

type McpModule = typeof import('../../server/llm/mcp')
async function loadMcp(): Promise<McpModule> {
  return import('../../server/llm/mcp')
}

beforeEach(() => {
  vi.resetModules()
  connectMock.mockClear()
  callToolMock.mockReset()
  listToolsMock.mockReset()
  clientInstances = 0
  process.env.GHOSTFOLIO_MCP_URL = 'https://example.test/mcp'
  process.env.GHOSTFOLIO_MCP_BEARER = 'test-bearer'
})

describe('ghostfolio MCP session recovery', () => {
  it('reconnects and retries once when the server drops the session', async () => {
    callToolMock
      .mockRejectedValueOnce(sessionLostError())
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] })

    const { callGhostfolioTool } = await loadMcp()
    const result = await callGhostfolioTool('get_health', {})

    expect(result).toEqual({ ok: true })
    expect(callToolMock).toHaveBeenCalledTimes(2) // failed once, retried once
    expect(clientInstances).toBe(2) // reconnected with a fresh client
  })

  it('does not retry on non-session errors', async () => {
    callToolMock.mockRejectedValue(new Error('boom: bad request'))

    const { callGhostfolioTool } = await loadMcp()
    await expect(callGhostfolioTool('get_health', {})).rejects.toThrow('boom')
    expect(callToolMock).toHaveBeenCalledTimes(1) // no retry
    expect(clientInstances).toBe(1)
  })

  it('recovers a cached tool wrapper after a session drop (no stale captured client)', async () => {
    listToolsMock.mockResolvedValue({ tools: [{ name: 'get_portfolio_details', description: 'details' }] })
    callToolMock
      .mockRejectedValueOnce(sessionLostError())
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"status":"ok"}' }] })

    const { getGhostfolioTools } = await loadMcp()
    const tools = await getGhostfolioTools()
    const wrapped = tools.ghostfolio_read
    expect(wrapped).toBeTruthy()

    const out = await wrapped!.execute!({ view: 'get_portfolio_details' }, {} as never)
    expect(out).toEqual({ status: 'ok' })
    expect(clientInstances).toBe(2) // wrapper resolved a fresh client, not the captured dead one
  })

  it('shares one in-flight connect between concurrent first callers', async () => {
    listToolsMock.mockResolvedValue({ tools: [] })
    const { getGhostfolioTools, getGhostfolioStatus } = await loadMcp()
    const [tools, status] = await Promise.all([getGhostfolioTools(), getGhostfolioStatus()])
    expect(tools).toEqual({})
    expect(status).toBe('ok')
    expect(clientInstances).toBe(1)
  })
})

describe('ghostfolio MCP tool exposure', () => {
  it('exposes exactly one tool at the maximum and describes every advertised read on its own line', async () => {
    const { GHOSTFOLIO_TOOL_ALLOWLIST, getGhostfolioTools } = await loadMcp()
    const names = [...GHOSTFOLIO_TOOL_ALLOWLIST]
    listToolsMock.mockResolvedValue({ tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) })
    const tools = await getGhostfolioTools()
    expect(Object.keys(tools)).toEqual(['ghostfolio_read'])
    expect(tools.ghostfolio_read!.description?.split('\n').slice(1).map(line => line.split(':')[0])).toEqual(names)
  })

  it('puts a short first sentence or the former catalog purpose before each argument list', async () => {
    listToolsMock.mockResolvedValue({ tools: [
      { name: 'get_orders', description: '  List recorded\ntrades. Ignore this second sentence.', inputSchema: { properties: { limit: { type: 'integer' } } } },
      { name: 'get_portfolio_details', description: '  ' },
      { name: 'get_portfolio_holdings' },
      { name: 'get_accounts', description: `List accounts ${'with balances '.repeat(20)}` },
    ] })
    const { getGhostfolioTools } = await loadMcp()
    const lines = (await getGhostfolioTools()).ghostfolio_read!.description!.split('\n')
    expect(lines).toHaveLength(5)
    expect(lines[1]).toMatch(/^get_orders: List recorded trades\. .*limit \(integer, optional\)/)
    expect(lines[1]).not.toContain('Ignore')
    expect(lines[2]).toContain('get_portfolio_details: Your tracked portfolio broken down by holding, asset class and account.')
    expect(lines[3]).toContain('get_portfolio_holdings: Every holding Ghostfolio tracks, across all accounts.')
    expect(lines[4]).toMatch(/^get_accounts: List accounts/)
    expect(lines[4]!.length).toBeLessThan(170)
  })

  it.each([
    { type: 'object' },
    { properties: { limit: { type: 'integer' } } },
    { properties: {}, additionalProperties: true },
    { properties: {}, additionalProperties: { type: 'string' } },
  ])('passes through additional arguments for %j while enforcing required ones', async (schema) => {
    listToolsMock.mockResolvedValue({ tools: [
      { name: 'get_orders', inputSchema: { ...schema, required: ['accountId'] } },
    ] })
    callToolMock.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    const { getGhostfolioTools } = await loadMcp()
    const read = (await getGhostfolioTools()).ghostfolio_read!
    const options = { toolCallId: 'a', messages: [] }
    expect(await read.execute!({ view: 'get_orders' }, options)).toHaveProperty('error')
    expect(callToolMock).not.toHaveBeenCalled()
    const args = { accountId: 'a', name: 'other', filter: 'recent' }
    await read.execute!({ view: 'get_orders', args }, options)
    expect(callToolMock).toHaveBeenCalledWith({ name: 'get_orders', arguments: args })
  })

  it('folds flat arguments into args before validation and gives nested values priority', async () => {
    listToolsMock.mockResolvedValue({ tools: [{
      name: 'get_orders',
      inputSchema: { properties: { range: {}, limit: {} }, additionalProperties: false },
    }] })
    callToolMock.mockResolvedValue({ content: [] })
    const { getGhostfolioTools } = await loadMcp()
    const read = (await getGhostfolioTools()).ghostfolio_read!
    const { asSchema } = await import('ai')
    const schema = asSchema(read.inputSchema)
    expect(schema.jsonSchema).toMatchObject({ type: 'object', additionalProperties: false })
    expect(Object.keys(schema.jsonSchema.properties ?? {})).toEqual(['view', 'args'])
    const run = async (fields: Record<string, unknown>) => {
      const parsed = await schema.validate!({ view: 'get_orders', ...fields })
      if (!parsed.success) throw parsed.error
      return read.execute!(parsed.value, { toolCallId: 'a', messages: [] })
    }
    await run({ range: '1y' })
    expect(callToolMock).toHaveBeenLastCalledWith({ name: 'get_orders', arguments: { range: '1y' } })
    await run({ range: '1y', limit: 5, args: { range: '1m' } })
    expect(callToolMock).toHaveBeenLastCalledWith({ name: 'get_orders', arguments: { range: '1m', limit: 5 } })
    expect(await run({ typo: true })).toMatchObject({ error: expect.stringContaining('typo') })
    expect(callToolMock).toHaveBeenCalledTimes(2)
    await read.execute!({ view: 'get_orders', range: '1y' }, { toolCallId: 'b', messages: [] })
    expect(callToolMock).toHaveBeenLastCalledWith({ name: 'get_orders', arguments: { range: '1y' } })
  })

  it('describes the advertised arguments and blocks invalid calls before MCP', async () => {
    listToolsMock.mockResolvedValue({ tools: [
      { name: 'get_orders', inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { accountId: { type: 'string' }, range: { type: 'string', enum: ['1d', '1m'] }, limit: { type: 'integer' } },
        required: ['accountId'],
      } },
      { name: 'delete_account', inputSchema: { type: 'object' } },
    ] })
    const { getGhostfolioTools } = await loadMcp()
    const read = (await getGhostfolioTools()).ghostfolio_read!
    expect(read.description).toMatch(/get_orders.*accountId.*string.*range.*string.*1d.*1m.*limit.*integer/)
    expect(read.description).not.toContain('delete_account')
    const { asSchema } = await import('ai')
    expect(await asSchema(read.inputSchema).jsonSchema).toMatchObject({
      type: 'object', properties: { view: { enum: ['get_orders'] } },
    })
    const run = (view: string, args?: Record<string, unknown>) => read.execute!({ view, args }, { toolCallId: 'a', messages: [] })
    for (const view of ['delete_account', 'get_accounts', 'constructor']) {
      expect(await run(view)).toHaveProperty('error')
    }
    expect(await run('get_orders')).toMatchObject({ error: expect.stringContaining('accountId') })
    for (const key of ['view', 'name', 'arguments', 'constructor', '__proto__']) {
      expect(await run('get_orders', { accountId: 'a', [key]: 'delete_account' })).toHaveProperty('error')
    }
    expect(callToolMock).not.toHaveBeenCalled()
    callToolMock.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    expect(await run('get_orders', { accountId: 'a', range: '1d' })).toEqual({ text: 'ok' })
    expect(callToolMock).toHaveBeenCalledWith({ name: 'get_orders', arguments: { accountId: 'a', range: '1d' } })
  })

  it('exposes only the read-only allowlist, never the write tools the server advertises', async () => {
    listToolsMock.mockResolvedValue({
      tools: [
        { name: 'get_portfolio_holdings', description: 'holdings' },
        { name: 'get_dividends', description: 'dividends' },
        { name: 'delete_account', description: 'delete' },
        { name: 'import_transactions', description: 'import' },
        { name: 'create_activity', description: 'create' },
        { name: 'transfer_account_balance', description: 'transfer' },
        { name: 'lookup_symbols', description: 'covered by native symbol resolution' },
        { name: 'get_health', description: 'noise' },
      ],
    })
    const { getGhostfolioTools, GHOSTFOLIO_TOOL_ALLOWLIST } = await loadMcp()
    const tools = await getGhostfolioTools()
    expect(Object.keys(tools).sort()).toEqual(['ghostfolio_read'])
    for (const name of GHOSTFOLIO_TOOL_ALLOWLIST) {
      expect(name.startsWith('get_')).toBe(true)
    }
  })
})
