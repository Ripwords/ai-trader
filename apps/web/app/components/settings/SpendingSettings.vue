<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { apiErrorMessage } from '~/lib/api-error'
import { MAX_DAILY_LIMIT_USD, type AiSpendingSettings } from '../../../types/ai-spending'

const { data, pending, error, refresh } = useFetch<{ settings: AiSpendingSettings }>('/api/settings/ai-spending', { key: 'ai-spending-settings' })

// An emptied number input holds ''.
const draft = ref<number | ''>('')
watch(data, (d) => {
  if (d) draft.value = d.settings.dailyLimitUsd
}, { immediate: true })

const valid = computed(() => typeof draft.value === 'number' && draft.value >= 0 && draft.value <= MAX_DAILY_LIMIT_USD)
const dirty = computed(() => data.value != null && draft.value !== data.value.settings.dailyLimitUsd)

const saving = ref(false)
const saveMessage = ref<{ ok: boolean; text: string } | null>(null)
async function save() {
  if (!dirty.value || !valid.value) return
  saving.value = true
  saveMessage.value = null
  try {
    await $fetch('/api/settings/ai-spending', { method: 'PUT', body: { dailyLimitUsd: draft.value } })
    await refresh()
    saveMessage.value = { ok: true, text: 'saved' }
  }
  catch (e) {
    saveMessage.value = { ok: false, text: apiErrorMessage(e, 'save failed') }
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="space-y-4">
    <div>
      <h2 class="font-mono text-sm uppercase tracking-[0.18em] text-[var(--paper-3)]">spending limit</h2>
      <p class="text-sm text-[var(--paper-2)] mt-1">
        Once the day's calls on your API keys reach this amount, new ones are refused until midnight. Agents on a Claude or
        ChatGPT plan keep working.
      </p>
    </div>

    <PageState v-if="pending && !data" kind="loading" message="loading spending limit…" />
    <PageState v-else-if="error" kind="error" :message="`spending limit failed to load: ${error.message}`" @retry="refresh()" />

    <form v-else-if="data" class="surface-1 p-4 space-y-4" @submit.prevent="save">
      <UFormField
        label="Daily limit (USD)"
        help="0 switches off every call on an API key."
        :error="valid ? false : `enter an amount from 0 to ${MAX_DAILY_LIMIT_USD}`"
      >
        <UInput v-model.number="draft" type="number" min="0" :max="MAX_DAILY_LIMIT_USD" step="any" size="md" class="w-full sm:w-48" :ui="{ base: 'font-mono' }" />
      </UFormField>
      <div class="flex flex-wrap items-center justify-end gap-3">
        <span v-if="saveMessage" class="text-sm" :class="saveMessage.ok ? 'text-[var(--tape-up)]' : 'text-[var(--tape-down)]'">{{ saveMessage.text }}</span>
        <UButton type="submit" label="save" size="md" class="tap" :disabled="!dirty || !valid" :loading="saving" />
      </div>
    </form>
  </section>
</template>
