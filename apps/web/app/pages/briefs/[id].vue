<script setup lang="ts">
definePageMeta({ section: 'briefs' })
useHead({ title: 'brief' })

const route = useRoute()
const id = computed(() => String(route.params.id))
</script>

<template>
  <div class="flex-1 flex flex-col min-w-0">
    <PageHeader>
      <template #lead>
        <NuxtLink to="/briefs" class="hover:text-[var(--accent)]">briefs</NuxtLink>
      </template>
      <template #actions>
        <UButton to="/briefs" icon="i-lucide-arrow-left" label="all briefs" color="neutral" variant="ghost" size="md" />
      </template>
    </PageHeader>
    <main class="flex-1 min-h-0 overflow-y-auto scroll-hidden">
      <div class="max-w-3xl mx-auto page-pad">
        <BriefLoader :id="id" />
      </div>
    </main>
  </div>
</template>
