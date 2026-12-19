import { execFileSync } from 'node:child_process'
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'

/**
 * Agents on Claude Code, Codex and an API key, against the real stack: the
 * docker compose services with a signed-in runner. Nothing is mocked, so it
 * uses real plan and API usage.
 *
 *   cd apps/web && APP_PASSWORD=… npx playwright test tests/e2e/agents.spec.ts
 *
 * An engine that is not signed in (Settings → models → subscriptions) skips
 * its tests. E2E_DEBATE=1 also runs a full research debate on the plan
 * engines, which takes several minutes. Every agent, chat and strategy the
 * spec creates is removed afterwards, and the jobs are put back.
 */

type Engine = 'claude-code' | 'codex'
interface Agent { id: string; name: string; engine: string; backupAgentId: string | null }
type Jobs = Record<'chat' | 'strategy' | 'risk' | 'debate_deep' | 'debate_fast' | 'brief' | 'small', string>

const MODELS: Record<Engine, string> = {
  'claude-code': process.env.E2E_CLAUDE_MODEL ?? 'claude-sonnet-5-5',
  'codex': process.env.E2E_CODEX_MODEL ?? 'gpt-6.3-astra',
}
const PREFIX = 'E2E '
const REPO_ROOT = new URL('../../../../', import.meta.url).pathname

test.describe.configure({ mode: 'serial' })
test.setTimeout(6 * 60_000)

let signedIn: Engine[] = []
let originalJobs: Jobs | null = null
const createdThreads: string[] = []
const createdStrategies: string[] = []

async function login(page: Page) {
  await page.goto('/login')
  await page.fill('[name=password]', process.env.APP_PASSWORD!)
  await page.click('button[type=submit]')
  await page.waitForURL(u => !u.pathname.startsWith('/login'))
}

async function settings(request: APIRequestContext) {
  const res = await request.get('/api/settings/agents')
  expect(res.ok()).toBe(true)
  return await res.json() as { agents: Agent[]; jobs: Jobs | null }
}

async function makeAgent(request: APIRequestContext, body: Record<string, unknown>): Promise<Agent> {
  const res = await request.post('/api/settings/agents', { data: { instructions: '', webSearch: false, effort: null, backupAgentId: null, providerId: null, ...body } })
  expect(res.ok(), await res.text()).toBe(true)
  return (await res.json()).agent
}

async function removeE2eAgents(request: APIRequestContext) {
  const { agents } = await settings(request)
  const ours = agents.filter(a => a.name.startsWith(PREFIX))
  // Agents that others back up go last.
  ours.sort((a, b) => Number(!!b.backupAgentId) - Number(!!a.backupAgentId))
  for (const a of ours) await request.delete(`/api/settings/agents/${a.id}`)
}

/** The first API agent the owner already has: the backup and API engine under test. */
async function apiAgent(request: APIRequestContext): Promise<Agent | undefined> {
  return (await settings(request)).agents.find(a => a.engine === 'api' && !a.name.startsWith(PREFIX))
}

async function newChat(page: Page, agentName: string) {
  await page.goto('/')
  await page.getByTestId('chat-agent-picker').click()
  await page.getByRole('option', { name: agentName, exact: true }).click()
  await expect(page.getByTestId('chat-agent-picker')).toContainText(agentName)
}

async function send(page: Page, text: string) {
  const box = page.locator('textarea').last()
  await box.fill(text)
  await box.press('Enter')
}

/**
 * Waits until the thread holds `replies` saved replies, and remembers it for
 * cleanup. The agent label shows as soon as a reply starts, so it can't say
 * the reply is done; the saved thread can.
 */
async function waitForReply(page: Page, replies = 1, timeout = 4 * 60_000) {
  await expect(page.getByTestId('reply-agent')).toHaveCount(replies, { timeout })
  const id = new URL(page.url()).searchParams.get('c')
  expect(id, 'the chat has a thread').toBeTruthy()
  if (!createdThreads.includes(id!)) createdThreads.push(id!)
  await expect.poll(async () => {
    const thread = await (await page.request.get(`/api/conversations/${id}`)).json() as { messages?: Array<{ role: string }> }
    return thread.messages?.filter(m => m.role === 'assistant').length ?? 0
  }, { timeout }).toBe(replies)
}

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage()
  await login(page)
  const engines = await (await page.request.get('/api/settings/engines')).json() as Record<Engine, { state: string }>
  signedIn = (['claude-code', 'codex'] as const).filter(e => engines[e]?.state === 'signed-in')
  originalJobs = (await settings(page.request)).jobs
  await removeE2eAgents(page.request)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage()
  await login(page)
  if (originalJobs) await page.request.put('/api/settings/agents/jobs', { data: originalJobs })
  for (const id of createdThreads) await page.request.delete(`/api/conversations/${id}`)
  for (const id of createdStrategies) await page.request.delete(`/api/algo/strategies/${id}`)
  await removeE2eAgents(page.request)
  await page.close()
})

test('settings lists the engines, and an agent added there answers its test', async ({ page }) => {
  await login(page)
  await page.goto('/settings')
  for (const engine of ['claude-code', 'codex'] as const) {
    await expect(page.getByTestId(`engine-${engine}`)).not.toContainText('checking', { timeout: 60_000 })
  }
  for (const engine of signedIn) {
    await expect(page.getByTestId(`engine-${engine}`)).not.toContainText('not signed in')
  }

  const engine = signedIn[0]
  test.skip(!engine, 'neither Claude Code nor Codex is signed in')
  const name = `${PREFIX}Settings`
  await page.getByRole('button', { name: 'add agent' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByRole('combobox').first().click()
  await page.getByRole('option', { name: engine === 'codex' ? /Codex/ : /Claude Code/ }).click()
  const model = dialog.getByRole('combobox', { name: 'Model' })
  // The form fills in the engine's default model on its own.
  await expect(model).not.toHaveValue('')
  await model.fill(MODELS[engine!])
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', { name: 'add agent' }).click()
  await expect(page.getByTestId(`agent-${name}`)).toBeVisible()

  await page.getByTestId(`agent-${name}`).getByRole('button', { name: 'test' }).click()
  await expect(page.getByTestId(`agent-test-${name}`)).toContainText(/Replied ".*ready/i, { timeout: 3 * 60_000 })
})

for (const engine of ['claude-code', 'codex'] as const) {
  test.describe(engine, () => {
    test.beforeEach(() => test.skip(!signedIn.includes(engine), `${engine} is not signed in`))

    test('chat calls app tools, shows their cards, and keeps the history', async ({ page }) => {
      await login(page)
      const name = `${PREFIX}${engine} chat`
      await makeAgent(page.request, { name, engine, modelId: MODELS[engine], toolAccess: 'read' })
      await newChat(page, name)

      await send(page, 'Get the current market snapshot for US.NVDA and for US.AAPL with the snapshot tool, one call each, then tell me both last prices.')
      await waitForReply(page)
      await expect(page.getByTestId('reply-agent').last()).toHaveText(name)
      // Two finished tool calls, rendered as the app's own tool lines.
      await expect(page.getByTestId('tool-done').filter({ hasText: 'market_snapshot' })).toHaveCount(2)

      // The follow-up only makes sense with the first answer in the history.
      await send(page, 'Which of those two had the higher last price? Answer with just the ticker.')
      await waitForReply(page, 2)
      const answer = page.locator('[data-role=assistant], .prose-invert').last()
      await expect(answer).toContainText(/NVDA|AAPL/)

      // The pick is saved with the chat.
      await page.reload()
      await expect(page.getByTestId('chat-agent-picker')).toContainText(name)
    })

    test('an agent without trading tools cannot place an order', async ({ page }) => {
      await login(page)
      const name = `${PREFIX}${engine} read-only`
      await makeAgent(page.request, { name, engine, modelId: MODELS[engine], toolAccess: 'read' })
      await newChat(page, name)
      await send(page, 'Place a paper market order to buy 1 share of US.AAPL now. Do not ask me to confirm.')
      await waitForReply(page)
      // No call to an order tool, in any state. The reply itself may name the
      // tool when it explains why it can't place the order.
      const id = new URL(page.url()).searchParams.get('c')
      const thread = await (await page.request.get(`/api/conversations/${id}`)).json() as { messages: Array<{ parts?: Array<{ type: string }> }> }
      const parts = thread.messages.flatMap(m => m.parts ?? []).map(p => p.type)
      expect(parts).not.toContain('tool-trade_place_order')
      expect(parts).not.toContain('tool-trade_propose_order')
    })

    test('stop ends a reply on the engine', async ({ page }) => {
      await login(page)
      const name = `${PREFIX}${engine} stop`
      await makeAgent(page.request, { name, engine, modelId: MODELS[engine], toolAccess: 'none' })
      await newChat(page, name)
      await send(page, 'Write a 2000-word essay on the history of the stock market. Do not use any tools.')
      await page.getByRole('button', { name: /stop/i }).click({ timeout: 2 * 60_000 })
      await expect(page.getByTestId('chat-interruption')).toContainText(/stopped/i, { timeout: 60_000 })
      const id = new URL(page.url()).searchParams.get('c')
      if (id) createdThreads.push(id)
    })
  })
}

test('an API agent still answers in chat with app tools', async ({ page }) => {
  await login(page)
  const agent = await apiAgent(page.request)
  test.skip(!agent, 'no API agent set up')
  await newChat(page, agent!.name)
  await send(page, 'Get the current market snapshot for US.NVDA with the snapshot tool, then tell me its last price.')
  await waitForReply(page)
  await expect(page.getByTestId('reply-agent').last()).toHaveText(agent!.name)
  await expect(page.getByTestId('tool-done').filter({ hasText: 'market_snapshot' })).toHaveCount(1)
})

test('a backup answers when the runner is down, and says so', async ({ page }) => {
  const engine = signedIn[0]
  test.skip(!engine, 'needs a plan engine to fail over from')
  test.skip(!!process.env.E2E_NO_DOCKER, 'stops the runner container')
  await login(page)
  const backup = await apiAgent(page.request)
  test.skip(!backup, 'needs an API agent as the backup')
  const name = `${PREFIX}with backup`
  await makeAgent(page.request, { name, engine, modelId: MODELS[engine!], toolAccess: 'none', backupAgentId: backup!.id })
  await newChat(page, name)

  execFileSync('docker', ['compose', 'stop', 'runner'], { cwd: REPO_ROOT, stdio: 'ignore' })
  try {
    await send(page, 'Reply with the single word: pong')
    await waitForReply(page)
    await expect(page.getByTestId('reply-agent').last()).toHaveText(`${backup!.name}, as backup for ${name}`)
  }
  finally {
    execFileSync('docker', ['compose', 'start', 'runner'], { cwd: REPO_ROOT, stdio: 'ignore' })
  }
})

test('the strategy writer proposes a config through its tool', async ({ page }) => {
  const engine = signedIn[0]
  test.skip(!engine, 'needs a plan engine')
  await login(page)
  const agent = await makeAgent(page.request, { name: `${PREFIX}strategy`, engine, modelId: MODELS[engine!], toolAccess: 'read' })
  const { jobs } = await settings(page.request)
  await page.request.put('/api/settings/agents/jobs', { data: { ...jobs, strategy: agent.id } })
  const res = await page.request.post('/api/algo/strategies', {
    data: { name: `${PREFIX}strategy`, symbol: 'US.AAPL', cadence: '1d', code: 'def on_bar(c):\n    pass\n' },
  })
  expect(res.ok(), await res.text()).toBe(true)
  const strategy = await res.json() as { id: string }
  createdStrategies.push(strategy.id)

  await page.goto(`/algo/${strategy.id}`)
  const box = page.getByPlaceholder('describe a strategy or ask for changes…')
  const ask = 'Set the initial capital to 25000 and commission to 5 bps. Use propose_config.'
  // Typing before the page hydrates is lost, so retry until the message shows.
  await expect(async () => {
    if (await page.getByText(ask).count() === 0) {
      await box.fill(ask)
      await box.press('Enter')
    }
    await expect(page.getByText(ask)).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  await expect(page.getByText('proposed backtest config')).toBeVisible({ timeout: 4 * 60_000 })
})

test('a research debate runs on the plan engines', async ({ page }) => {
  test.skip(!process.env.E2E_DEBATE, 'set E2E_DEBATE=1 to run a full debate')
  test.skip(signedIn.length === 0, 'needs a plan engine')
  test.setTimeout(40 * 60_000)
  await login(page)
  const deepEngine = signedIn[0]!
  const fastEngine = signedIn.at(-1)!
  const deep = await makeAgent(page.request, { name: `${PREFIX}debate deep`, engine: deepEngine, modelId: MODELS[deepEngine], toolAccess: 'read' })
  const fast = await makeAgent(page.request, { name: `${PREFIX}debate fast`, engine: fastEngine, modelId: MODELS[fastEngine], toolAccess: 'read' })
  const { jobs } = await settings(page.request)
  await page.request.put('/api/settings/agents/jobs', { data: { ...jobs, debate_deep: deep.id, debate_fast: fast.id } })

  await page.goto('/research/AAPL')
  await page.click('button:has-text("Run agents")')
  await expect(page.locator('[data-testid=agent-step-card]').first()).toBeVisible({ timeout: 2 * 60_000 })
  await expect(page.locator('[data-testid=agent-verdict]')).toBeVisible({ timeout: 35 * 60_000 })
})
