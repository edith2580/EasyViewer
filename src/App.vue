<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { RouterView } from 'vue-router'
import { useBookStore } from '@/stores/useBookStore'

const bookStore = useBookStore()

/** Leaving the app (background / tab hidden): send pending reading positions right away. */
function handleVisibilityChange() {
  if (document.visibilityState === 'hidden') void bookStore.flushAutoSync()
}

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})
</script>

<template>
  <div
    class="pointer-events-none fixed top-0 left-0 right-0 z-50"
    :style="{
      height: 'env(safe-area-inset-top, 0px)',
      backgroundColor: 'var(--ev-surface)'
    }"
  />
  <RouterView />
</template>

