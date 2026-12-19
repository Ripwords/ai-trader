<script setup lang="ts">
import { computed } from 'vue'
import BriefCall from './BriefCall.vue'
import BriefSources from './BriefSources.vue'
import { briefTitle, callGroups, DATA_ONLY_GAP, EVIDENCE_LABELS, formatLocalDate, isDataOnly } from '../../../server/lib/briefs/present'
import type { BriefDetail } from '../../../server/lib/briefs/read'
import { formatInZone } from '../../../types/zoned-time'
import { statusNote } from '~/utils/briefs-view'

const props = defineProps<{ brief: BriefDetail & { timezone: string } }>()

const content = computed(() => props.brief.content)
const groups = computed(() => callGroups(props.brief.calls))
const dataOnly = computed(() => !!content.value && isDataOnly(content.value))
const gaps = computed(() => (content.value?.gaps ?? []).filter(g => g !== DATA_ONLY_GAP))
/** A data-only brief lists what arrived without judging it, so nothing cites those sources. */
const uncited = computed(() => {
  const used = new Set([...(content.value?.developments ?? []), ...props.brief.calls].flatMap(x => x.sourceIds))
  return props.brief.sources.map(s => s.id).filter(id => !used.has(id))
})
</script>

<template>
  <article class="space-y-8 min-w-0">
    <header class="space-y-3">
      <p class="text-sm text-[var(--paper-2)]">
        {{ briefTitle(brief.kind, brief.market) }} · {{ formatLocalDate(brief.localDate) }}
        <template v-if="brief.finishedAt && content"> · finished {{ formatInZone(brief.finishedAt, brief.timezone) }}</template>
      </p>
      <template v-if="content">
        <h1 class="text-xl sm:text-2xl font-semibold leading-snug text-[var(--paper-0)] break-words">{{ content.headline }}</h1>
        <p v-if="brief.trigger" class="text-sm leading-relaxed text-[var(--paper-1)]"><span class="text-[var(--paper-0)]">Why now:</span> {{ brief.trigger }}</p>
        <p class="text-base leading-relaxed text-[var(--paper-1)] whitespace-pre-line break-words">{{ content.summary }}</p>
      </template>
      <p v-else class="brief-notice" :role="brief.status === 'failed' ? 'alert' : 'status'">{{ statusNote(brief) ?? 'This brief has no content.' }}</p>
      <p v-if="dataOnly" class="brief-notice" role="status">
        Data only. The analysis could not be completed, so nothing here is a view on what to do.
      </p>
    </header>

    <template v-if="content">
      <section v-if="!dataOnly || groups.decisions.length > 0" class="space-y-3">
        <h2 class="brief-heading">calls for you to decide</h2>
        <p v-if="groups.decisions.length === 0" class="text-sm text-[var(--paper-2)]">No call needs a decision.</p>
        <ul v-else class="surface-1 divide-y divide-[var(--ink-line)]">
          <BriefCall v-for="c in groups.decisions" :key="c.symbol" :call="c" :sources="brief.sources" :timezone="brief.timezone" />
        </ul>
      </section>

      <section v-if="content.developments.length > 0" class="space-y-3">
        <h2 class="brief-heading">what happened and what it means</h2>
        <ul class="surface-1 divide-y divide-[var(--ink-line)]">
          <li v-for="(d, i) in content.developments" :key="i" class="p-4 space-y-2">
            <h3 class="text-base leading-snug text-[var(--paper-0)] break-words">{{ d.title }}</h3>
            <p class="text-sm text-[var(--paper-2)] break-words">
              {{ EVIDENCE_LABELS[d.evidence] }} · {{ d.isNew ? 'new' : 'already reported' }}<template v-if="d.symbols.length > 0"> · <span class="font-mono">{{ d.symbols.join(', ') }}</span></template>
            </p>
            <p class="text-sm leading-relaxed text-[var(--paper-1)] break-words">{{ d.meaning }}</p>
            <p class="text-sm leading-relaxed text-[var(--paper-2)] break-words"><span class="text-[var(--paper-0)]">On the other hand:</span> {{ d.counterpoint }}</p>
            <BriefSources :ids="d.sourceIds" :sources="brief.sources" :timezone="brief.timezone" />
          </li>
        </ul>
      </section>

      <section v-if="groups.holds.length > 0" class="space-y-3">
        <h2 class="brief-heading">holds</h2>
        <ul class="surface-1 divide-y divide-[var(--ink-line)]">
          <BriefCall v-for="c in groups.holds" :key="c.symbol" :call="c" :sources="brief.sources" :timezone="brief.timezone" />
        </ul>
      </section>

      <section v-if="content.watch.length > 0" class="space-y-3">
        <h2 class="brief-heading">what to watch</h2>
        <ul class="surface-1 p-4 space-y-2 text-sm leading-relaxed text-[var(--paper-1)]">
          <li v-for="(w, i) in content.watch" :key="i" class="break-words">{{ w }}</li>
        </ul>
      </section>

      <section v-if="dataOnly && uncited.length > 0" class="space-y-3">
        <h2 class="brief-heading">arrived, not judged</h2>
        <div class="surface-1 p-4"><BriefSources :ids="uncited" :sources="brief.sources" :timezone="brief.timezone" /></div>
      </section>

      <section v-if="gaps.length > 0" class="space-y-3">
        <h2 class="brief-heading">could not be read</h2>
        <ul class="surface-1 p-4 space-y-2 text-sm leading-relaxed text-[var(--paper-1)]">
          <li v-for="(g, i) in gaps" :key="i" class="break-words">{{ g }}</li>
        </ul>
      </section>

      <details v-if="groups.noView.length > 0" class="surface-1 p-4">
        <summary class="cursor-pointer text-sm text-[var(--paper-1)]">
          {{ groups.noView.length }} {{ groups.noView.length === 1 ? 'holding' : 'holdings' }} with no view
        </summary>
        <ul class="mt-3 space-y-3">
          <li v-for="c in groups.noView" :key="c.symbol" class="text-sm leading-relaxed text-[var(--paper-2)] break-words">
            <span class="font-mono text-[var(--paper-0)]">{{ c.symbol }}</span> {{ c.reason }}
          </li>
        </ul>
      </details>
    </template>
  </article>
</template>

<style scoped>
.brief-heading {
  font-family: var(--font-mono);
  font-size: 0.875rem;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--paper-3);
}
.brief-notice {
  padding: 0.75rem 1rem;
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--radius-card);
  font-size: 0.875rem;
  line-height: 1.6;
  color: var(--paper-1);
  overflow-wrap: anywhere;
}
</style>
