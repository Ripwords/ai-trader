<script setup lang="ts">
import { computed } from 'vue'
import BriefCall from './BriefCall.vue'
import BriefSources from './BriefSources.vue'
import BriefText from './BriefText.vue'
import { isWeekendBrief } from '../../../server/lib/briefs/calendar'
import {
  briefTitle, callGroups, countOf, EVIDENCE_LABELS, figureItems, formatLocalDate, GENERAL_NOTE, ideasNote, isDataOnly, readGaps, storyGroups,
} from '../../../server/lib/briefs/present'
import type { BriefDetail } from '../../../server/lib/briefs/read'
import { formatInZone } from '../../../types/zoned-time'
import { statusNote, TEXT_LIMITS } from '~/utils/briefs-view'

const props = defineProps<{ brief: BriefDetail & { timezone: string } }>()

const content = computed(() => props.brief.content)
const groups = computed(() => callGroups(props.brief.calls, content.value?.ideas))
const dataOnly = computed(() => !!content.value && isDataOnly(content.value))
const noIdea = computed(() => content.value && ideasNote(props.brief.kind, content.value))
const gaps = computed(() => content.value ? readGaps(content.value) : [])
const figures = computed(() => figureItems(content.value?.figures))
const weekend = computed(() => isWeekendBrief(props.brief))
const sections = computed(() => storyGroups(content.value?.developments ?? [], weekend.value))
/** Keep uncited filings and earnings available even when the analyst did not finish. */
const uncited = computed(() => {
  if (!dataOnly.value) return []
  const used = new Set([...(content.value?.developments ?? []), ...props.brief.calls].flatMap(x => x.sourceIds))
  for (const id of content.value?.general?.sourceIds ?? []) used.add(id)
  return props.brief.sources.map(s => s.id).filter(id => !used.has(id))
})
const noView = computed(() => dataOnly.value ? [] : groups.value.noView)
const hasFolds = computed(() => [groups.value.holds, noView.value, uncited.value, content.value?.watch ?? [], gaps.value].some(x => x.length > 0))
const moveTone = (direction: number) => direction > 0 ? 'text-[var(--tape-up)]' : direction < 0 ? 'text-[var(--tape-down)]' : 'text-[var(--paper-1)]'
</script>

<template>
  <!-- Keyed so that what was opened in one brief is not open in the next. -->
  <article :key="brief.id" class="space-y-6 min-w-0">
    <header class="space-y-3">
      <p class="text-sm text-[var(--paper-2)]">{{ briefTitle(brief.kind, brief.market) }} · {{ formatLocalDate(brief.localDate) }}</p>
      <template v-if="content">
        <h1 class="text-xl sm:text-2xl font-semibold leading-snug text-[var(--paper-0)] break-words">{{ content.headline }}</h1>
        <p v-if="dataOnly" class="brief-notice" role="status">Data only. The analysis could not be completed.<span v-if="content.general"> The general view comes from your plan.</span></p>
        <p v-if="brief.trigger" class="text-sm leading-relaxed text-[var(--paper-1)]"><span class="text-[var(--paper-0)]">Why now:</span> {{ brief.trigger }}</p>
        <BriefText :text="content.summary" :limit="TEXT_LIMITS.summary" class="text-base text-[var(--paper-1)] whitespace-pre-line" />
        <ul v-if="figures.length > 0" class="flex flex-wrap gap-x-5 gap-y-1 text-sm" aria-label="figures">
          <li v-if="weekend" class="text-[var(--paper-2)]">Last session</li>
          <li v-for="f in figures" :key="f.label" class="min-w-0 break-words text-[var(--paper-2)]">{{ f.label }} <span class="font-mono" :class="moveTone(f.direction)">{{ f.value }}</span></li>
        </ul>
      </template>
      <p v-else class="brief-notice" :role="brief.status === 'failed' ? 'alert' : 'status'">{{ statusNote(brief) ?? 'This brief has no content.' }}</p>
    </header>

    <template v-if="content">
      <section v-for="section in sections" :key="section.title" class="space-y-3">
        <h2 class="brief-heading">{{ section.title }}</h2>
        <ul class="surface-1 divide-y divide-[var(--ink-line)]">
          <li v-for="(d, i) in section.stories" :key="i" class="px-4 pt-4 pb-1">
            <h3 class="text-base leading-snug break-words" :class="d.isNew ? 'text-[var(--paper-0)]' : 'text-[var(--paper-2)]'">{{ d.title }}</h3>
            <p v-if="d.evidence !== 'confirmed' || !d.isNew" class="text-sm text-[var(--paper-2)]">
              {{ [d.evidence === 'confirmed' ? '' : EVIDENCE_LABELS[d.evidence], d.isNew ? '' : 'already reported'].filter(Boolean).join(' · ') }}
            </p>
            <BriefText :text="d.meaning" :limit="TEXT_LIMITS.meaning" class="mt-1 text-sm" :class="d.isNew ? 'text-[var(--paper-1)]' : 'text-[var(--paper-2)]'" />
            <details>
              <summary class="brief-fold">why, and sources</summary>
              <div class="pb-3 space-y-2 text-sm leading-relaxed text-[var(--paper-2)]">
                <p class="break-words"><span class="text-[var(--paper-0)]">On the other hand:</span> {{ d.counterpoint }}</p>
                <p v-if="d.symbols.length > 0" class="break-words">Affects <span class="font-mono">{{ d.symbols.join(', ') }}</span></p>
                <BriefSources :ids="d.sourceIds" :sources="brief.sources" :timezone="brief.timezone" />
              </div>
            </details>
          </li>
        </ul>
      </section>

      <section v-if="groups.decisions.length > 0" class="space-y-3">
        <h2 class="brief-heading">to decide</h2>
        <ul class="surface-1 divide-y divide-[var(--ink-line)]">
          <BriefCall v-for="c in groups.decisions" :key="c.symbol" :call="c" :content="content" :sources="brief.sources" :timezone="brief.timezone" />
        </ul>
      </section>
      <section v-else-if="content.general" class="space-y-3">
        <h2 class="brief-heading">general view</h2>
        <div class="surface-1 px-4 py-3 text-sm leading-relaxed">
          <p class="break-words text-[var(--paper-1)]">{{ content.general.text }}</p>
          <p class="mt-1 text-[var(--paper-2)]">{{ GENERAL_NOTE }}</p>
          <details v-if="content.general.sourceIds.length">
            <summary class="brief-fold">sources</summary>
            <BriefSources :ids="content.general.sourceIds" :sources="brief.sources" :timezone="brief.timezone" />
          </details>
        </div>
      </section>
      <p v-else-if="!dataOnly && groups.ideas.length === 0" class="text-sm text-[var(--paper-2)]">No call needs a decision.</p>

      <section v-if="groups.ideas.length > 0" class="space-y-3">
        <h2 class="brief-heading">new idea</h2>
        <ul class="surface-1 divide-y divide-[var(--ink-line)]">
          <BriefCall v-for="c in groups.ideas" :key="c.symbol" :call="c" :content="content" :sources="brief.sources" :timezone="brief.timezone" />
        </ul>
      </section>
      <p v-else-if="noIdea" class="text-sm text-[var(--paper-2)]">{{ noIdea }}</p>

      <div v-if="hasFolds" class="surface-1 divide-y divide-[var(--ink-line)]">
        <details v-if="dataOnly && gaps.length > 0" open class="px-4">
          <summary class="brief-fold">{{ countOf(gaps.length, 'thing', 'things') }} not to rely on</summary>
          <ul class="brief-lines">
            <li v-for="(g, i) in gaps" :key="i">{{ g }}</li>
          </ul>
        </details>
        <details v-if="groups.holds.length > 0">
          <summary class="brief-fold px-4">{{ countOf(groups.holds.length, 'hold', 'holds') }}, no change</summary>
          <ul class="border-t border-[var(--ink-line)] divide-y divide-[var(--ink-line)]">
            <BriefCall v-for="c in groups.holds" :key="c.symbol" :call="c" :sources="brief.sources" :timezone="brief.timezone" />
          </ul>
        </details>
        <details v-if="noView.length > 0" class="px-4">
          <summary class="brief-fold">{{ countOf(noView.length, 'holding', 'holdings') }} with no view</summary>
          <ul class="brief-lines">
            <li v-for="c in noView" :key="c.symbol"><span class="font-mono text-[var(--paper-0)]">{{ c.symbol }}</span> {{ c.reason }}</li>
          </ul>
        </details>
        <details v-if="uncited.length > 0" class="px-4">
          <summary class="brief-fold">{{ countOf(uncited.length, 'source', 'sources') }} not judged</summary>
          <BriefSources :ids="uncited" :sources="brief.sources" :timezone="brief.timezone" class="pb-4" />
        </details>
        <details v-if="content.watch.length > 0" class="px-4">
          <summary class="brief-fold">{{ countOf(content.watch.length, 'thing', 'things') }} to watch</summary>
          <ul class="brief-lines">
            <li v-for="(w, i) in content.watch" :key="i">{{ w }}</li>
          </ul>
        </details>
        <details v-if="!dataOnly && gaps.length > 0" class="px-4">
          <summary class="brief-fold">{{ countOf(gaps.length, 'thing', 'things') }} not to rely on</summary>
          <ul class="brief-lines">
            <li v-for="(g, i) in gaps" :key="i">{{ g }}</li>
          </ul>
        </details>
      </div>

      <p v-if="brief.finishedAt" class="text-sm text-[var(--paper-2)]">Finished {{ formatInZone(brief.finishedAt, brief.timezone) }}</p>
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
.brief-fold {
  padding-block: 0.75rem;
  font-size: 0.875rem;
  color: var(--paper-2);
  cursor: pointer;
}
.brief-lines {
  padding-bottom: 1rem;
  display: grid;
  gap: 0.5rem;
  font-size: 0.875rem;
  line-height: 1.6;
  color: var(--paper-1);
  overflow-wrap: anywhere;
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
