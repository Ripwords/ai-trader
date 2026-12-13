<script setup lang="ts">
import type { FormError } from '@nuxt/ui'
import {
  EFFORTS,
  ENGINE_META,
  TOOL_ACCESS,
  TOOL_ACCESS_META,
  agentInputSchema,
  type Agent,
  type AgentInput,
  type EngineKind,
} from '../../../types/agent-config'
import type { LlmProviderView, ProviderTestResult } from '../../../types/llm'

const props = defineProps<{ agent?: Agent; agents: Agent[]; providers: LlmProviderView[] }>()
const emit = defineEmits<{ close: [saved: Agent | null] }>()

const editing = props.agent
const state = reactive({
  name: editing?.name ?? '',
  engine: (editing?.engine ?? (props.providers.length ? 'api' : 'claude-code')) as EngineKind,
  providerId: editing?.providerId ?? props.providers[0]?.id ?? null,
  modelId: editing?.modelId ?? '',
  effort: editing?.effort ?? 'default',
  instructions: editing?.instructions ?? '',
  toolAccess: editing?.toolAccess ?? 'read',
  webSearch: editing?.webSearch ?? false,
  backupAgentId: editing?.backupAgentId ?? 'none',
})
const saving = ref(false)
const serverError = ref<string | null>(null)

const engineItems = computed(() => [
  ...(props.providers.length ? [{ label: 'API key', value: 'api' }] : []),
  { label: `${ENGINE_META['claude-code'].label} (Claude plan)`, value: 'claude-code' },
  { label: `${ENGINE_META.codex.label} (ChatGPT plan)`, value: 'codex' },
])
const providerItems = computed(() => props.providers.map(p => ({ label: p.label, value: p.id })))
const effortItems = [{ label: 'Engine default', value: 'default' }, ...EFFORTS.map(e => ({ label: e, value: e }))]
const accessItems = TOOL_ACCESS.map(a => ({ label: TOOL_ACCESS_META[a].label, value: a, description: TOOL_ACCESS_META[a].description }))
const onPlan = computed(() => state.engine !== 'api')

// A backup cannot have a backup of its own, and an agent that is another's
// backup cannot get one.
const isSomeonesBackup = computed(() => !!editing && props.agents.some(a => a.backupAgentId === editing.id))
const backupItems = computed(() => [
  { label: 'None', value: 'none' },
  ...props.agents
    .filter(a => a.id !== editing?.id && !a.backupAgentId)
    .map(a => ({ label: a.name, value: a.id })),
])

const models = ref<string[]>([])
const modelsNote = ref<string | null>(null)
let modelsRequest = 0
async function loadModels(): Promise<void> {
  const request = ++modelsRequest
  models.value = []
  modelsNote.value = null
  try {
    let list: string[] = []
    if (state.engine === 'api') {
      if (!state.providerId) return
      const result = await $fetch<ProviderTestResult>(`/api/settings/llm/providers/${state.providerId}/test`, { method: 'POST', body: {} })
      list = result.ok ? result.models : []
    }
    else {
      list = (await $fetch<{ models: string[] }>(`/api/settings/engines/${state.engine}/models`)).models
    }
    // A slower answer for an engine or provider you've since switched away from is dropped.
    if (request !== modelsRequest) return
    models.value = list
    // A subscription engine lists its default first; fill it in so a new agent has a model.
    if (state.engine !== 'api' && !state.modelId && list[0]) state.modelId = list[0]
  }
  catch (err) {
    if (request !== modelsRequest) return
    modelsNote.value = (err as { statusMessage?: string }).statusMessage ?? 'Could not list models; type a model id.'
  }
}
watch(() => [state.engine, state.providerId], () => void loadModels(), { immediate: true })
watch(() => state.engine, (engine, previous) => {
  if (previous && engine !== previous && !editing) state.modelId = ''
  if (engine === 'api') state.webSearch = false
})

function input(): AgentInput | null {
  const parsed = agentInputSchema.safeParse({
    name: state.name,
    engine: state.engine,
    providerId: state.engine === 'api' ? state.providerId : null,
    modelId: state.modelId,
    effort: onPlan.value && state.effort !== 'default' ? state.effort : null,
    instructions: state.instructions,
    toolAccess: state.toolAccess,
    webSearch: onPlan.value && state.webSearch,
    backupAgentId: state.backupAgentId === 'none' ? null : state.backupAgentId,
  })
  return parsed.success ? parsed.data : null
}

function validate(): FormError[] {
  const errors: FormError[] = []
  if (!state.name.trim()) errors.push({ name: 'name', message: 'Give the agent a name.' })
  if (!state.modelId.trim()) errors.push({ name: 'modelId', message: 'Pick or type a model.' })
  if (state.engine === 'api' && !state.providerId) errors.push({ name: 'providerId', message: 'Pick a provider.' })
  return errors
}

async function onSubmit(): Promise<void> {
  const body = input()
  if (!body) return
  saving.value = true
  serverError.value = null
  try {
    const { agent } = editing
      ? await $fetch<{ agent: Agent }>(`/api/settings/agents/${editing.id}`, { method: 'PUT', body })
      : await $fetch<{ agent: Agent }>('/api/settings/agents', { method: 'POST', body })
    emit('close', agent)
  }
  catch (err) {
    serverError.value = (err as { statusMessage?: string }).statusMessage ?? 'Saving failed.'
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal
    :title="editing ? `Edit ${editing.name}` : 'Add an agent'"
    description="An agent is a model on an engine, with the tools it may use."
    :close="{ onClick: () => emit('close', null) }"
    :ui="{ footer: 'justify-end' }"
  >
    <template #body>
      <UForm id="agent-form" :state="state" :validate="validate" class="space-y-4" @submit="onSubmit">
        <UFormField name="name" label="Name">
          <UInput v-model="state.name" placeholder="e.g. Trader" class="w-full" />
        </UFormField>
        <UFormField name="engine" label="Runs on">
          <USelect v-model="state.engine" :items="engineItems" class="w-full" />
        </UFormField>
        <UFormField v-if="state.engine === 'api'" name="providerId" label="Provider">
          <USelect v-if="providerItems.length > 1" :model-value="state.providerId ?? undefined" :items="providerItems" class="w-full" @update:model-value="state.providerId = $event" />
          <div v-else class="text-sm text-[var(--paper-1)] py-1.5">{{ providerItems[0]?.label }}</div>
        </UFormField>
        <UFormField name="modelId" label="Model" :help="modelsNote ?? 'Pick from the list or type any model id.'">
          <UInputMenu
            v-model="state.modelId"
            :items="models"
            create-item
            :placeholder="models[0] ? `e.g. ${models[0]}` : 'Type a model id'"
            class="w-full"
            @create="state.modelId = $event"
          />
        </UFormField>
        <UFormField v-if="onPlan" name="effort" label="Reasoning effort">
          <USelect v-model="state.effort" :items="effortItems" class="w-full" />
        </UFormField>
        <UFormField name="toolAccess" label="Tools" :help="TOOL_ACCESS_META[state.toolAccess].description">
          <USelect v-model="state.toolAccess" :items="accessItems" class="w-full" />
        </UFormField>
        <template v-if="onPlan">
          <USwitch
            v-model="state.webSearch"
            label="Web search"
            description="Lets the engine search the web itself, besides the app's news and research tools."
          />
          <UAlert
            v-if="state.webSearch && state.toolAccess === 'full'"
            color="warning"
            variant="subtle"
            description="Web pages can carry hidden instructions. This agent can also place orders; real-money orders still need your typed confirmation, but consider giving it everything except trading."
          />
        </template>
        <UFormField name="instructions" label="Extra instructions" help="Added to each job's own instructions.">
          <UTextarea v-model="state.instructions" :rows="3" autoresize class="w-full" />
        </UFormField>
        <UFormField
          name="backupAgentId"
          label="Backup"
          :help="isSomeonesBackup ? 'This agent is another agent\'s backup, so it cannot have one.' : 'Answers only when this agent is at its plan limit, signed out or unreachable, before anything was written. Replies say when it did.'"
        >
          <USelect v-model="state.backupAgentId" :items="backupItems" :disabled="isSomeonesBackup" class="w-full" />
        </UFormField>
        <UAlert v-if="serverError" color="error" variant="subtle" :description="serverError" />
      </UForm>
    </template>
    <template #footer>
      <UButton label="cancel" color="neutral" variant="outline" @click="emit('close', null)" />
      <UButton type="submit" form="agent-form" :label="editing ? 'save' : 'add agent'" :loading="saving" />
    </template>
  </UModal>
</template>
