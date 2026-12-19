<script setup lang="ts">
import { computed } from 'vue'
import BriefSources from './BriefSources.vue'
import BriefText from './BriefText.vue'
import { ACTION_LABELS, agentsLine, callNotes, positionOf } from '../../../server/lib/briefs/present'
import type { BriefCallView } from '../../../server/lib/briefs/read'
import type { BriefContent, BriefSource } from '../../../types/briefs'
import { callPriceLine, gradeLine, proposalLine, reviewLabel, TEXT_LIMITS } from '~/utils/briefs-view'

const props = defineProps<{
  call: BriefCallView
  /** What the brief recorded about its calls. Left out for a hold, which needs neither figures nor a debate. */
  content?: Pick<BriefContent, 'figures' | 'research' | 'ideas'>
  sources: BriefSource[]
  timezone: string
}>()

const tone = computed(() => {
  if (props.call.action === 'buy' || props.call.action === 'add') return 'text-[var(--tape-up)]'
  return 'text-[var(--tape-down)]'
})
const isHold = computed(() => props.call.action === 'hold')
const notes = computed(() => callNotes(props.call, props.content?.figures, props.content?.ideas))
const agents = computed(() => agentsLine(props.call.symbol, props.content?.research, props.timezone))
const salesUnread = computed(() => positionOf(props.call.symbol, props.content?.figures)?.salesRead === false)
</script>

<template>
  <li class="px-4 pt-4 pb-1">
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div class="min-w-0 flex-1 basis-60 space-y-1">
        <div class="flex flex-wrap items-baseline gap-x-3">
          <h3 class="font-mono text-base flex flex-wrap gap-x-2 min-w-0">
            <span v-if="!isHold" class="uppercase" :class="tone">{{ ACTION_LABELS[call.action] }}</span>
            <span class="text-[var(--paper-0)] break-all">{{ call.symbol }}</span>
          </h3>
          <p v-if="notes.length > 0" class="min-w-0 text-sm text-[var(--paper-1)] break-words">{{ notes.join(' · ') }}</p>
        </div>
        <BriefText :text="call.reason" :limit="TEXT_LIMITS.reason" class="text-sm text-[var(--paper-1)]" />
        <p v-if="agents" class="text-sm"><NuxtLink :to="agents.path" class="tap text-[var(--paper-2)] underline underline-offset-2 hover:text-[var(--paper-0)]">{{ agents.text }}</NuxtLink></p>
      </div>
      <UButton v-if="call.proposal?.status === 'pending'" to="/orders?tab=approvals" :label="reviewLabel(call.proposal)" size="md" class="tap" />
    </div>
    <p v-if="call.proposal && call.proposal.status !== 'pending'" class="mt-1 text-sm leading-relaxed text-[var(--paper-1)] break-words">{{ proposalLine(call.proposal) }}</p>
    <details>
      <summary class="py-3 cursor-pointer text-sm text-[var(--paper-2)]">details</summary>
      <div class="pb-3 space-y-2 text-sm leading-relaxed text-[var(--paper-2)]">
        <p>confidence <span class="font-mono">{{ call.confidence }}%</span></p>
        <p class="break-words"><span class="text-[var(--paper-0)]">Wrong if:</span> {{ call.invalidation }}</p>
        <p>{{ callPriceLine(call, timezone) }}</p>
        <p v-if="salesUnread">Some of your recent trades could not be read.</p>
        <p v-for="g in call.grades" :key="g.horizon">{{ gradeLine(g) }}</p>
        <BriefSources :ids="call.sourceIds" :sources="sources" :timezone="timezone" />
      </div>
    </details>
  </li>
</template>
