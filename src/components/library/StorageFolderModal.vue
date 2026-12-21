<script setup lang="ts">
import { ArrowLeft, FolderCog, FolderOpen, RotateCcw } from 'lucide-vue-next'
import { t } from '@/i18n'

defineProps<{
  open: boolean
  storageDir: string
  storageIsCustom: boolean
  deleteFileOnRemove: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open-folder'): void
  (e: 'change-folder'): void
  (e: 'reset-folder'): void
  (e: 'update:deleteFileOnRemove', value: boolean): void
}>()
</script>

<template>
  <div
    v-if="open"
    data-testid="storage-folder-modal"
    class="fixed inset-0 z-50 w-full h-full flex flex-col overflow-hidden select-none"
    :style="{
      backgroundColor: 'var(--ev-bg)',
      color: 'var(--ev-text)'
    }"
  >
    <!-- Full-Screen Header -->
    <header
      class="pb-3.5 border-b flex items-center justify-between gap-3 shrink-0"
      :style="{
        paddingTop: 'calc(env(safe-area-inset-top, 0px) + 0.875rem)',
        paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
        paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)',
        backgroundColor: 'var(--ev-surface)',
        borderColor: 'var(--ev-border)'
      }"
    >
      <div class="flex items-center gap-3 min-w-0">
        <button
          type="button"
          class="p-2 rounded-xl border flex items-center justify-center hover:border-indigo-500 active:scale-95 transition-all shrink-0"
          :style="{ borderColor: 'var(--ev-border)' }"
          :title="t('common.back')"
          :aria-label="t('common.close')"
          @click="emit('close')"
        >
          <ArrowLeft class="w-4 h-4" />
        </button>

        <div class="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-sm shadow-indigo-500/20 shrink-0">
          <FolderCog class="w-4 h-4" />
        </div>

        <h2 class="text-base font-extrabold tracking-tight truncate">
          {{ t('library.storage.tooltip') }}
        </h2>
      </div>
    </header>

    <!-- Full-Screen Scrollable Body -->
    <main
      class="flex-1 overflow-y-auto pt-4 sm:pt-6"
      :style="{
        paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 2rem)',
        paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
        paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)'
      }"
    >
      <div class="w-full max-w-2xl mx-auto space-y-4 text-sm">
        <!-- Storage Folder Location & Actions -->
        <section
          class="rounded-2xl border p-4 sm:p-5 space-y-4 shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <div class="flex items-center justify-between gap-2">
            <h3 class="flex items-center gap-1.5 text-xs font-semibold">
              <FolderOpen class="w-3.5 h-3.5 text-indigo-500" />
              <span>{{ t('library.storage.tooltip') }}</span>
            </h3>
            <span
              class="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-black/5 dark:bg-white/10 opacity-75 shrink-0"
            >
              {{ storageIsCustom ? t('library.storage.custom') : t('library.storage.default') }}
            </span>
          </div>

          <p
            class="text-xs font-mono break-all leading-relaxed px-3 py-2.5 rounded-xl bg-black/5 dark:bg-white/5 select-text"
            :title="storageDir"
          >
            {{ storageDir }}
          </p>

          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-all"
              @click="emit('open-folder')"
            >
              <FolderOpen class="w-4 h-4" />
              <span>{{ t('library.storage.open') }}</span>
            </button>
            <button
              type="button"
              class="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
              :style="{ borderColor: 'var(--ev-border)' }"
              @click="emit('change-folder')"
            >
              <FolderCog class="w-4 h-4 text-indigo-500" />
              <span>{{ t('library.storage.change') }}</span>
            </button>
            <button
              v-if="storageIsCustom"
              type="button"
              class="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
              :style="{ borderColor: 'var(--ev-border)' }"
              @click="emit('reset-folder')"
            >
              <RotateCcw class="w-4 h-4 opacity-70" />
              <span>{{ t('library.storage.reset') }}</span>
            </button>
          </div>

          <p class="text-[11px] leading-relaxed opacity-60">
            {{ t('library.storage.hint') }}
          </p>
        </section>

        <!-- File Deletion Option -->
        <section
          class="rounded-2xl border p-4 sm:p-5 shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <label class="flex items-start gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              class="mt-0.5 w-4 h-4 shrink-0 accent-indigo-600 cursor-pointer"
              :checked="deleteFileOnRemove"
              @change="
                emit('update:deleteFileOnRemove', ($event.target as HTMLInputElement).checked)
              "
            />
            <span class="text-xs leading-relaxed">
              <span class="font-semibold">{{ t('library.storage.deleteFileOnRemove') }}</span>
              <span class="block text-[11px] opacity-60 mt-0.5">
                {{ t('library.storage.deleteFileOnRemoveHint') }}
              </span>
            </span>
          </label>
        </section>
      </div>
    </main>
  </div>
</template>
