<script setup lang="ts">
import AgentFormModal from '~/components/settings/AgentFormModal.vue'
import ConfirmModal from '~/components/settings/ConfirmModal.vue'
import {
  ENGINE_META,
  JOBS,
  JOB_META,
  PLAN_ENGINES,
  type Agent,
  type EngineStatus,
  type Job,
  type JobAssignments,
  type PlanEngine,
} from '../../../types/agent-config'
import type { LlmProviderView } from '../../../types/llm'

const props = defineProps<{ providers: LlmProviderView[] }>()

const overlay = useOverlay()
const toast = useToast()

const { data, pending, error, refresh } = useFetch<{ agents: Agent[]; jobs: JobAssignments | null }>('/api/settings/agents', { key: 'agents' })
const agents = computed(() => data.value?.agents ?? [])
// The runner can take a while to answer while an engine starts, so the page does not wait on it.
const { data: engines, pending: enginesPending, refresh: refreshEngines } = useFetch<Record<PlanEngine, EngineStatus>>(
  '/api/settings/engines',
  { key: 'engines', server: false, lazy: true },
)

const errorText = (err: unknown, fallback: string) => (err as { statusMessage?: string; data?: { statusMessage?: string } }).data?.statusMessage
  ?? (err as { statusMessage?: string }).statusMessage ?? fallback

// --- Engines

const claudeToken = ref('')
const savingToken = ref(false)
async function saveClaudeToken(): Promise<void> {
  savingToken.value = true
  try {
    await $fetch('/api/settings/engines/claude-code/token', { method: 'POST', body: { token: claudeToken.value } })
    claudeToken.value = ''
    await refreshEngines()
    toast.add({ title: 'Claude Code token saved', color: 'success' })
  }
  catch (err) {
    toast.add({ title: 'could not save the token', description: errorText(err, 'Saving failed.'), color: 'error' })
  }
  finally {
    savingToken.value = false
  }
}

const codexLogin = ref<{ loginId: string; verificationUrl: string; userCode: string } | null>(null)
const startingLogin = ref(false)
let poll: ReturnType<typeof setInterval> | null = null
function stopPolling(): void {
  if (poll) clearInterval(poll)
  poll = null
}
onBeforeUnmount(stopPolling)

async function startCodexLogin(): Promise<void> {
  startingLogin.value = true
  try {
    codexLogin.value = await $fetch('/api/settings/engines/codex/login', { method: 'POST' })
    stopPolling()
    poll = setInterval(async () => {
      if (!codexLogin.value) return stopPolling()
      const { state } = await $fetch<{ state: string }>(`/api/settings/engines/codex/login/${codexLogin.value.loginId}`).catch(() => ({ state: 'pending' }))
      if (state === 'pending') return
      stopPolling()
      codexLogin.value = null
      await refreshEngines()
      if (state === 'done') toast.add({ title: 'Codex signed in', color: 'success' })
      else toast.add({ title: 'Codex sign-in did not finish', description: 'Start it again and enter the new code.', color: 'error' })
    }, 3000)
  }
  catch (err) {
    toast.add({ title: 'could not start Codex sign-in', description: errorText(err, 'The runner did not answer.'), color: 'error' })
  }
  finally {
    startingLogin.value = false
  }
}

async function signOut(engine: PlanEngine): Promise<void> {
  const modal = overlay.create(ConfirmModal, { destroyOnClose: true })
  const confirmed = await modal.open({
    title: `sign ${ENGINE_META[engine].label} out?`,
    description: 'Agents on it stop answering until you sign in again.',
    confirmLabel: 'sign out',
  }).result
  if (!confirmed) return
  try {
    await $fetch(`/api/settings/engines/${engine}`, { method: 'DELETE' })
    await refreshEngines()
  }
  catch (err) {
    toast.add({ title: 'could not sign out', description: errorText(err, 'The runner did not answer.'), color: 'error' })
  }
}

const statusLabel = (s: EngineStatus | undefined) => {
  if (!s) return 'checking…'
  switch (s.state) {
    case 'signed-in': return s.detail ?? 'signed in'
    case 'signed-out': return 'not signed in'
    case 'unreachable': return 'the agent runner is not running'
    case 'error': return s.detail ?? 'error'
  }
}
const statusColor = (s: EngineStatus | undefined) =>
  s?.state === 'signed-in' ? 'text-[var(--tape-up)]' : s?.state === 'signed-out' || !s ? 'text-[var(--paper-2)]' : 'text-[var(--tape-down)]'
const runnerDown = computed(() => engines.value?.['claude-code']?.state === 'unreachable')

// --- Agents

const engineLabel = (a: Agent) => a.engine === 'api'
  ? (props.providers.find(p => p.id === a.providerId)?.label ?? 'missing provider')
  : ENGINE_META[a.engine].label
const agentName = (id: string | null) => agents.value.find(a => a.id === id)?.name
const ACCESS_SUMMARY = { full: 'all tools', read: 'no trading tools', none: 'no tools' } as const
function agentSummary(a: Agent): string {
  const parts = [engineLabel(a), a.modelId, ACCESS_SUMMARY[a.toolAccess]]
  if (a.effort) parts.push(`${a.effort} effort`)
  if (a.webSearch) parts.push('web search')
  if (a.backupAgentId) parts.push(`backup: ${agentName(a.backupAgentId) ?? 'missing'}`)
  return parts.join(' · ')
}

const testing = reactive<Record<string, boolean>>({})
const testOutcomes = reactive<Record<string, { ok: boolean; message: string }>>({})
async function testAgent(a: Agent): Promise<void> {
  testing[a.id] = true
  try {
    testOutcomes[a.id] = await $fetch<{ ok: boolean; message: string }>(`/api/settings/agents/${a.id}/test`, { method: 'POST' })
  }
  catch (err) {
    testOutcomes[a.id] = { ok: false, message: errorText(err, 'The test failed.') }
  }
  finally {
    testing[a.id] = false
  }
}

async function openAgentForm(agent?: Agent): Promise<void> {
  const modal = overlay.create(AgentFormModal, { destroyOnClose: true })
  const saved = await modal.open({ agent, agents: agents.value, providers: props.providers }).result
  if (!saved) return
  delete testOutcomes[saved.id]
  await refresh()
  toast.add({ title: agent ? 'agent saved' : 'agent added', color: 'success' })
}

async function removeAgent(agent: Agent): Promise<void> {
  const modal = overlay.create(ConfirmModal, { destroyOnClose: true })
  const confirmed = await modal.open({ title: `remove ${agent.name}?`, confirmLabel: 'remove' }).result
  if (!confirmed) return
  try {
    await $fetch(`/api/settings/agents/${agent.id}`, { method: 'DELETE' })
    await refresh()
  }
  catch (err) {
    toast.add({ title: 'could not remove agent', description: errorText(err, 'Removing failed.'), color: 'error' })
  }
}

// --- Jobs

const jobsDraft = reactive<Partial<JobAssignments>>({})
watch(() => data.value?.jobs, (jobs) => {
  if (jobs) Object.assign(jobsDraft, jobs)
}, { immediate: true })
const agentItems = computed(() => agents.value.map(a => ({ label: a.name, value: a.id })))
const jobsDirty = computed(() => !!data.value?.jobs && JOBS.some(j => jobsDraft[j] !== data.value!.jobs![j]))
const savingJobs = ref(false)
async function saveJobs(): Promise<void> {
  savingJobs.value = true
  try {
    await $fetch('/api/settings/agents/jobs', { method: 'PUT', body: { ...jobsDraft } })
    await refresh()
    toast.add({ title: 'jobs saved', color: 'success' })
  }
  catch (err) {
    toast.add({ title: 'could not save jobs', description: errorText(err, 'Saving failed.'), color: 'error' })
  }
  finally {
    savingJobs.value = false
  }
}
const jobAgentName = (job: Job) => agentName(jobsDraft[job] ?? null) ?? ''
</script>

<template>
  <div class="space-y-10">
    <section class="space-y-4" data-testid="engines">
      <div>
        <h2 class="font-mono text-xs uppercase tracking-[0.18em] text-[var(--paper-3)]">subscriptions</h2>
        <p class="text-sm text-[var(--paper-2)] mt-1">
          Run agents on your Claude or ChatGPT plan instead of an API key. Sign-ins stay on this server's agent runner; nothing is sent to a cloud session.
        </p>
      </div>
      <UAlert
        v-if="runnerDown"
        color="warning"
        variant="subtle"
        title="The agent runner is not running"
        description="Set RUNNER_SECRET in .env, then start it with docker compose up -d runner."
      />
      <ul v-else class="space-y-3">
        <li v-for="engine in PLAN_ENGINES" :key="engine" class="surface-1 p-4 space-y-3" :data-testid="`engine-${engine}`">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div class="min-w-0 flex-1">
              <div class="text-[var(--paper-0)]">{{ ENGINE_META[engine].label }}</div>
              <div class="text-sm mt-1 break-words" :class="statusColor(engines?.[engine])">
                {{ enginesPending && !engines ? 'checking…' : statusLabel(engines?.[engine]) }}
              </div>
            </div>
            <UButton
              v-if="engines?.[engine]?.state === 'signed-in'"
              label="sign out"
              color="neutral"
              variant="outline"
              class="tap sm:shrink-0"
              @click="signOut(engine)"
            />
          </div>

          <form
            v-if="engine === 'claude-code' && engines?.[engine] && engines[engine].state !== 'signed-in'"
            class="space-y-2"
            @submit.prevent="saveClaudeToken"
          >
            <p class="text-sm text-[var(--paper-2)]">
              On any computer signed in to your Claude account, run <code class="font-mono">claude setup-token</code> and paste the token it prints.
            </p>
            <div class="flex flex-col gap-2 sm:flex-row">
              <UInput v-model="claudeToken" type="password" autocomplete="off" placeholder="sk-ant-oat01-…" class="flex-1 min-w-0" aria-label="Claude Code token" />
              <UButton type="submit" label="save token" class="tap" :disabled="!claudeToken.trim()" :loading="savingToken" />
            </div>
          </form>

          <div v-if="engine === 'codex' && engines?.[engine] && engines[engine].state !== 'signed-in'" class="space-y-2">
            <div v-if="codexLogin" class="space-y-2">
              <p class="text-sm text-[var(--paper-1)]">
                Open <a :href="codexLogin.verificationUrl" target="_blank" rel="noopener" class="underline">{{ codexLogin.verificationUrl }}</a>
                and enter this code:
              </p>
              <div class="font-mono text-lg tracking-widest text-[var(--paper-0)]" data-testid="codex-code">{{ codexLogin.userCode }}</div>
              <p class="text-sm text-[var(--paper-2)]">Waiting for you to finish signing in…</p>
            </div>
            <UButton v-else label="sign in with ChatGPT" class="tap" :loading="startingLogin" @click="startCodexLogin" />
          </div>
        </li>
      </ul>
    </section>

    <section class="space-y-4" data-testid="agents">
      <div class="flex items-end justify-between gap-4">
        <div class="min-w-0">
          <h2 class="font-mono text-xs uppercase tracking-[0.18em] text-[var(--paper-3)]">agents</h2>
          <p class="text-sm text-[var(--paper-2)] mt-1">Each agent is a model on an engine, with the tools it may use.</p>
        </div>
        <UButton icon="i-lucide-plus" label="add agent" class="tap shrink-0" @click="openAgentForm()" />
      </div>

      <PageState v-if="pending && !data" kind="loading" message="loading agents…" />
      <PageState v-else-if="error" kind="error" :message="`agents failed to load: ${error.message}`" @retry="refresh()" />
      <div v-else-if="agents.length === 0" class="surface-1 p-6 text-sm text-[var(--paper-2)]">
        No agent yet. Add one to start chatting and running research.
      </div>
      <ul v-else class="space-y-3">
        <li v-for="agent in agents" :key="agent.id" class="surface-1 p-4 space-y-3" :data-testid="`agent-${agent.name}`">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div class="min-w-0 flex-1">
              <div class="text-[var(--paper-0)]">{{ agent.name }}</div>
              <div class="text-sm text-[var(--paper-2)] mt-1 break-words">{{ agentSummary(agent) }}</div>
            </div>
            <div class="flex flex-wrap items-center gap-2 sm:shrink-0">
              <UButton label="test" color="neutral" variant="outline" class="tap" :loading="testing[agent.id]" @click="testAgent(agent)" />
              <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" class="tap" :aria-label="`edit ${agent.name}`" @click="openAgentForm(agent)" />
              <UButton icon="i-lucide-trash-2" color="error" variant="ghost" class="tap" :aria-label="`remove ${agent.name}`" @click="removeAgent(agent)" />
            </div>
          </div>
          <p
            v-if="testOutcomes[agent.id] && !testing[agent.id]"
            class="text-sm break-words"
            :class="testOutcomes[agent.id]!.ok ? 'text-[var(--tape-up)]' : 'text-[var(--tape-down)]'"
            :data-testid="`agent-test-${agent.name}`"
          >
            {{ testOutcomes[agent.id]!.message }}
          </p>
        </li>
      </ul>
    </section>

    <!-- Reka's SelectValue renders empty on the server, so the selectors mount client-side. -->
    <ClientOnly>
      <section v-if="agents.length > 0 && data?.jobs" class="space-y-4" data-testid="jobs">
        <div>
          <h2 class="font-mono text-xs uppercase tracking-[0.18em] text-[var(--paper-3)]">jobs</h2>
          <p class="text-sm text-[var(--paper-2)] mt-1">Which agent does what. Chat can also switch agents per conversation.</p>
        </div>
        <div class="surface-1 divide-y divide-[var(--ink-2)]">
          <div v-for="job in JOBS" :key="job" class="p-4 grid gap-2 sm:grid-cols-[1fr_14rem] sm:items-center">
            <div class="min-w-0">
              <div class="text-[var(--paper-0)]">{{ JOB_META[job].label }}</div>
              <p class="text-sm text-[var(--paper-2)] mt-0.5">{{ JOB_META[job].description }}</p>
            </div>
            <USelect
              v-if="agentItems.length > 1"
              v-model="jobsDraft[job]"
              :items="agentItems"
              class="w-full"
              :aria-label="JOB_META[job].label"
            />
            <div v-else class="text-sm text-[var(--paper-1)]">{{ jobAgentName(job) }}</div>
          </div>
        </div>
        <div v-if="agentItems.length > 1" class="flex justify-end">
          <UButton label="save jobs" class="tap" :disabled="!jobsDirty" :loading="savingJobs" @click="saveJobs" />
        </div>
      </section>
    </ClientOnly>
  </div>
</template>
