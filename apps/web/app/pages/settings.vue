<script setup lang="ts">
/* Hallmark · genre: modern-minimal · macrostructure: page header, tabs (models: providers list with modal editor, daily spending limit, plan sign-ins, agents with modal editor, job assignments; briefs: schedule, markets, order queue; notifications; trading: debate proposals; memory: saved facts list with modal editor; prompts: grouped editable prompts) · design-system: design.md · designed-as-app */
import ConfirmModal from '~/components/settings/ConfirmModal.vue'
import ProviderFormModal from '~/components/settings/ProviderFormModal.vue'
import AgentsSettings from '~/components/settings/AgentsSettings.vue'
import SpendingSettings from '~/components/settings/SpendingSettings.vue'
import { settingsErrorMessage } from '../../composables/providerForm'
import { SETTINGS_TABS, parseSettingsTab, type SettingsTab } from '../utils/settings-view'
import {
  PROVIDER_KIND_META,
  type LlmProviderView,
  type ProviderTestResult,
} from '../../types/llm'

const overlay = useOverlay()
const toast = useToast()
const route = useRoute()
const router = useRouter()

const tab = computed<SettingsTab>({
  get: () => parseSettingsTab(route.query.tab),
  set: (value) => {
    void router.replace({ query: { ...route.query, tab: value === 'models' ? undefined : value } })
  },
})
const tabItems = SETTINGS_TABS.map(t => ({ label: t.label, value: t.value }))
const tabs = useTemplateRef<{ $el: HTMLElement }>('tabs')
onMounted(() => {
  tabs.value?.$el.querySelector('[role="tab"][data-state="active"]')?.scrollIntoView({ block: 'nearest', inline: 'center' })
})

const { data: providerData, pending, error, refresh: refreshProviders } = useFetch<{ providers: LlmProviderView[] }>(
  '/api/settings/llm/providers',
  { key: 'llm-providers' },
)
const providers = computed(() => providerData.value?.providers ?? [])

const testOutcomes = reactive<Record<string, { ok: boolean; message: string }>>({})
const testing = reactive<Record<string, boolean>>({})

/** Checks the key by listing the provider's models. Agents are tested on their own. */
async function testProvider(provider: LlmProviderView): Promise<void> {
  testing[provider.id] = true
  try {
    const result = await $fetch<ProviderTestResult>(`/api/settings/llm/providers/${provider.id}/test`, { method: 'POST', body: {} })
    testOutcomes[provider.id] = result.ok
      ? { ok: true, message: `Connected. ${result.models.length} models available.` }
      : { ok: false, message: result.error }
  }
  catch (err) {
    testOutcomes[provider.id] = { ok: false, message: settingsErrorMessage(err, 'Test failed.') }
  }
  finally {
    testing[provider.id] = false
  }
}

async function openProviderForm(provider?: LlmProviderView): Promise<void> {
  const modal = overlay.create(ProviderFormModal, { destroyOnClose: true })
  const saved = await modal.open({ provider }).result
  if (!saved) return
  // The key or base URL may have changed, so earlier results no longer apply.
  delete testOutcomes[saved.id]
  await refreshProviders()
  toast.add({ title: provider ? 'provider saved' : 'provider added', color: 'success' })
}

async function removeProvider(provider: LlmProviderView): Promise<void> {
  const modal = overlay.create(ConfirmModal, { destroyOnClose: true })
  const confirmed = await modal.open({
    title: `remove ${provider.label}?`,
    description: 'its stored API key is deleted with it.',
    confirmLabel: 'remove',
  }).result
  if (!confirmed) return
  try {
    await $fetch(`/api/settings/llm/providers/${provider.id}`, { method: 'DELETE' })
    delete testOutcomes[provider.id]
    await refreshProviders()
  }
  catch (err) {
    toast.add({ title: 'could not remove provider', description: (err as { statusMessage?: string }).statusMessage, color: 'error' })
  }
}

</script>

<template>
  <div class="flex-1 flex flex-col min-w-0">
    <PageHeader>
      <template #lead>
        <span>settings</span>
      </template>
    </PageHeader>

    <main class="flex-1 min-h-0 overflow-y-auto scroll-hidden">
      <div class="max-w-3xl mx-auto page-pad space-y-8">
        <!-- Six tabs do not fit a phone; they scroll sideways instead of truncating. -->
        <UTabs
          ref="tabs"
          v-model="tab"
          :items="tabItems"
          :content="false"
          variant="link"
          :ui="{ list: 'overflow-x-auto scroll-hidden', trigger: 'shrink-0 grow', indicator: 'bottom-0' }"
        />

        <div v-if="tab === 'models'" class="space-y-10">
          <section class="space-y-4">
            <div class="flex items-end justify-between gap-4">
              <div>
                <h2 class="font-mono text-xs uppercase tracking-[0.18em] text-[var(--paper-3)]">api keys</h2>
                <p class="text-sm text-[var(--paper-2)] mt-1">API keys are encrypted with your server's encryption key and never shown again.</p>
              </div>
              <UButton icon="i-lucide-plus" label="add provider" class="tap shrink-0" @click="openProviderForm()" />
            </div>

            <PageState v-if="pending && !providerData" kind="loading" message="loading providers…" />
            <PageState v-else-if="error" kind="error" :message="`providers failed to load: ${error.message}`" @retry="refreshProviders()" />
            <div v-else-if="providers.length === 0" class="surface-1 p-6 text-sm text-[var(--paper-2)]">
              No API key yet. Add one here, or run agents on a Claude or ChatGPT plan below.
            </div>

            <ul v-else class="space-y-3">
              <li v-for="provider in providers" :key="provider.id" class="surface-1 p-4 space-y-3">
                <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div class="min-w-0 flex-1">
                    <div class="text-[var(--paper-0)]">{{ provider.label }}</div>
                    <div class="font-mono text-xs text-[var(--paper-3)] mt-1 break-words">
                      {{ PROVIDER_KIND_META[provider.kind].label }}
                      <template v-if="provider.baseUrl"> · {{ provider.baseUrl }}</template>
                      · <span class="whitespace-nowrap">key {{ provider.apiKeyHint }}</span>
                    </div>
                  </div>
                  <div class="flex flex-wrap items-center gap-2 sm:shrink-0">
                    <UButton
                      label="test connection"
                      color="neutral"
                      variant="outline"
                      size="sm"
                      class="tap"
                      :loading="testing[provider.id]"
                      @click="testProvider(provider)"
                    />
                    <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" class="tap" :aria-label="`edit ${provider.label}`" @click="openProviderForm(provider)" />
                    <UButton icon="i-lucide-trash-2" color="error" variant="ghost" class="tap" :aria-label="`remove ${provider.label}`" @click="removeProvider(provider)" />
                  </div>
                </div>
                <p
                  v-if="testOutcomes[provider.id] && !testing[provider.id]"
                  class="font-mono text-xs break-words"
                  :class="testOutcomes[provider.id]!.ok ? 'text-[var(--tape-up)]' : 'text-[var(--tape-down)]'"
                >
                  {{ testOutcomes[provider.id]!.message }}
                </p>
              </li>
            </ul>
          </section>

          <SpendingSettings />

          <AgentsSettings :providers="providers" />
        </div>

        <NotificationsSettings v-else-if="tab === 'notifications'" />
        <TradingSettings v-else-if="tab === 'trading'" />
        <MemorySettings v-else-if="tab === 'memory'" />
        <PromptsSettings v-else-if="tab === 'prompts'" />
        <KeepAlive>
          <BriefsSettings v-if="tab === 'briefs'" />
        </KeepAlive>
      </div>
    </main>
  </div>
</template>
