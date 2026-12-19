<script setup lang="ts">
import { computed } from 'vue'
import BriefSources from './BriefSources.vue'
import { ACTION_LABELS } from '../../../server/lib/briefs/present'
import type { BriefCallView } from '../../../server/lib/briefs/read'
import type { BriefSource } from '../../../types/briefs'
import { callPriceLine, gradeLine, proposalLine } from '~/utils/briefs-view'

const props = defineProps<{ call: BriefCallView; sources: BriefSource[]; timezone: string }>()

const tone = computed(() => {
  if (props.call.action === 'buy' || props.call.action === 'add') return 'text-[var(--tape-up)]'
  if (props.call.action === 'trim' || props.call.action === 'sell') return 'text-[var(--tape-down)]'
  return 'text-[var(--paper-1)]'
})
</script>

<template>
  <li class="p-4 space-y-2">
    <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h3 class="font-mono text-base flex flex-wrap gap-x-2 min-w-0">
        <span class="uppercase" :class="tone">{{ ACTION_LABELS[call.action] }}</span>
        <span class="text-[var(--paper-0)] break-all">{{ call.symbol }}</span>
      </h3>
      <span class="text-sm text-[var(--paper-2)]">confidence <span class="font-mono">{{ call.confidence }}%</span></span>
    </div>
    <p class="text-sm leading-relaxed text-[var(--paper-1)] break-words">{{ call.reason }}</p>
    <component :is="call.action === 'hold' ? 'details' : 'div'">
      <summary v-if="call.action === 'hold'" class="cursor-pointer text-sm text-[var(--paper-2)]">what would change this, price and sources</summary>
      <div class="space-y-2" :class="call.action === 'hold' ? 'pt-2' : undefined">
        <p class="text-sm leading-relaxed text-[var(--paper-2)] break-words"><span class="text-[var(--paper-0)]">Wrong if:</span> {{ call.invalidation }}</p>
        <p class="text-sm text-[var(--paper-2)]">{{ callPriceLine(call, timezone) }}</p>
        <p v-for="g in call.grades" :key="g.horizon" class="text-sm text-[var(--paper-2)]">{{ gradeLine(g) }}</p>
        <BriefSources :ids="call.sourceIds" :sources="sources" :timezone="timezone" />
      </div>
    </component>
    <div v-if="call.proposal" class="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p class="min-w-0 text-sm text-[var(--paper-1)] break-words">{{ proposalLine(call.proposal) }}</p>
      <UButton v-if="call.proposal.status === 'pending'" to="/orders?tab=approvals" label="review order" size="md" class="tap" />
    </div>
  </li>
</template>
