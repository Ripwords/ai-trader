// Real-login smoke test for a running runner: one tool-using turn and one
// structured-output turn per engine. Usage:
//   RUNNER_URL=http://127.0.0.1:8080 RUNNER_SECRET=... node scripts/smoke.mjs [claude-code|codex] [model]
const base = process.env.RUNNER_URL ?? 'http://127.0.0.1:8080'
const headers = { 'authorization': `Bearer ${process.env.RUNNER_SECRET}`, 'content-type': 'application/json' }
const engines = process.argv[2] ? [process.argv[2]] : ['claude-code', 'codex']
const MODELS = { 'claude-code': process.argv[3] ?? 'claude-sonnet-5-5', 'codex': process.argv[3] ?? 'gpt-6.3-astra' }

const tools = [{
  name: 'get_quote',
  description: 'Latest price for one stock symbol.',
  inputSchema: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] },
}]

async function* ndjson(res) {
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  let buf = ''
  for await (const chunk of res.body) {
    buf += Buffer.from(chunk).toString('utf8')
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (line.trim()) yield JSON.parse(line)
    }
  }
}

async function turn(body) {
  const events = []
  let res = await fetch(`${base}/turns`, { method: 'POST', headers, body: JSON.stringify(body) })
  for (;;) {
    const calls = []
    let paused = null
    for await (const ev of ndjson(res)) {
      events.push(ev)
      if (ev.type === 'tool-call') calls.push(ev)
      if (ev.type === 'paused') paused = ev.turnId
    }
    if (!paused) return events
    const results = calls.map(c => ({ callId: c.callId, output: JSON.stringify({ symbol: c.input.symbol, price: c.input.symbol === 'NVDA' ? 123 : 456 }) }))
    res = await fetch(`${base}/turns/${paused}/results`, { method: 'POST', headers, body: JSON.stringify({ results }) })
  }
}

let failed = false
for (const engine of engines) {
  const model = MODELS[engine]
  const t0 = Date.now()
  const a = await turn({ engine, model, system: 'You are a terse assistant. Use the tools for prices.', transcript: 'What are the prices of NVDA and AAPL? Reply with both numbers.', tools, webSearch: false })
  const text = a.filter(e => e.type === 'text-delta').map(e => e.delta).join('')
  const calls = a.filter(e => e.type === 'tool-call')
  const finish = a.find(e => e.type === 'finish')
  const usage = a.find(e => e.type === 'usage')
  const ok1 = calls.length >= 2 && text.includes('123') && text.includes('456') && finish?.outcome.kind === 'finished' && usage?.inputTokens > 0
  console.log(`${engine} tools: ${ok1 ? 'PASS' : 'FAIL'} calls=${calls.map(c => `${c.name}(${JSON.stringify(c.input)})`).join(',')} pauses=${a.filter(e => e.type === 'paused').length} text=${JSON.stringify(text.slice(0, 160))} finish=${JSON.stringify(finish?.outcome)} usage=${JSON.stringify(usage)} ${Date.now() - t0}ms`)

  const schema = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false }
  const b = await turn({ engine, model, system: 'Name things.', transcript: 'Give a 3-word title for a chat about NVDA earnings.', tools: [], webSearch: false, outputSchema: schema })
  const bf = b.find(e => e.type === 'finish')
  const btext = b.filter(e => e.type === 'text-delta').map(e => e.delta).join('')
  let parsed = bf?.output
  if (parsed === undefined) { try { parsed = JSON.parse(btext) } catch {} }
  const ok2 = bf?.outcome.kind === 'finished' && typeof parsed?.title === 'string'
  console.log(`${engine} structured: ${ok2 ? 'PASS' : 'FAIL'} output=${JSON.stringify(bf?.output)} text=${JSON.stringify(btext.slice(0, 120))} finish=${JSON.stringify(bf?.outcome)}`)
  failed ||= !ok1 || !ok2
}
process.exit(failed ? 1 : 0)
