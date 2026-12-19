<script setup lang="ts">
import { computed } from 'vue'
import { briefTitle, formatLocalDate } from '../../../server/lib/briefs/present'
import type { BriefListItem } from '../../../server/lib/briefs/read'
import type { PushDevice } from '../../../server/lib/push/subscriptions'
import type { NotificationSettings } from '../../../types/notifications'
import { BRIEF_STEPS, briefProgress, deliveryNote } from '~/utils/briefs-view'

const props = defineProps<{
  brief: Pick<BriefListItem, 'kind' | 'market' | 'localDate' | 'status' | 'error' | 'checking' | 'startedAt' | 'publishAt' | 'publishBy'>
  timezone: string
}>()

const { data: notifications } = useLazyFetch<{ settings: NotificationSettings; emailConfigured: boolean; pushConfigured: boolean }>(
  '/api/settings/notifications', { key: 'notification-settings', server: false })
const { data: push } = useLazyFetch<{ devices: PushDevice[] }>('/api/push/subscriptions', { key: 'push-devices', server: false })

const title = computed(() => briefTitle(props.brief.kind, props.brief.market))
const progress = computed(() => briefProgress(props.brief, props.timezone))
const delivery = computed(() => notifications.value && push.value
  ? deliveryNote({ ...notifications.value, subscriptionCount: push.value.devices.length })
  : null)
</script>

<template>
  <section
    v-if="progress" tabindex="-1" :aria-label="`${title} in progress`"
    class="surface-1 p-4 space-y-3 text-sm leading-relaxed break-words scroll-mt-4 focus:outline-2 focus:outline-offset-2 focus:outline-[var(--accent)]"
  >
    <h2 class="text-[var(--paper-2)]"><span class="text-base font-semibold text-[var(--paper-0)]">{{ title }}</span> · {{ formatLocalDate(brief.localDate) }}</h2>
    <ol class="grid grid-cols-3 gap-2" aria-label="steps">
      <li
        v-for="(step, i) in BRIEF_STEPS" :key="step" :aria-current="i === progress.step ? 'step' : undefined"
        class="min-w-0 pt-2 border-t-2 leading-snug"
        :class="i === progress.step ? 'border-[var(--accent)] font-semibold text-[var(--paper-0)]' : i < progress.step ? 'border-[var(--paper-3)] text-[var(--paper-2)]' : 'border-dashed border-[var(--ink-line-strong)] text-[var(--paper-3)]'"
      >
        <template v-if="i < progress.step"><span aria-hidden="true">✓ </span>{{ step }}<span class="sr-only">, done</span></template>
        <template v-else>{{ step }}</template>
      </li>
    </ol>
    <div>
      <p class="text-[var(--paper-0)]">{{ progress.note }}</p>
      <p v-if="progress.times" class="text-[var(--paper-2)]">{{ progress.times }}</p>
      <p v-if="delivery" class="text-[var(--paper-2)]">{{ delivery }}</p>
    </div>
  </section>
</template>
