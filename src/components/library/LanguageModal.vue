<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useSettingsStore } from '@/stores/useSettingsStore'
import {
  AUTO_LANGUAGE,
  availableLanguages,
  currentLanguage,
  errorText,
  loadLanguageFiles,
  resolveLanguage,
  t,
  type LanguageSource
} from '@/i18n'
import {
  canOpenUserLanguagesDir,
  listLanguageFiles,
  openUserLanguagesDir
} from '@/services/platform/languageService'
import { ArrowLeft, Check, FolderOpen, Globe, RefreshCw } from 'lucide-vue-next'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const settingsStore = useSettingsStore()
const canOpenFolder = ref(false)
const feedback = ref('')
const error = ref('')
const isReloading = ref(false)

const preference = computed(() => settingsStore.settings.language || AUTO_LANGUAGE)
const systemLanguage = computed(() =>
  typeof navigator !== 'undefined' ? navigator.language || '-' : '-'
)
/** What "auto" picks on this system (shown even while another language is chosen). */
const autoResolved = computed(() =>
  resolveLanguage(
    AUTO_LANGUAGE,
    typeof navigator !== 'undefined' ? [...(navigator.languages ?? []), navigator.language].filter(Boolean) : [],
    availableLanguages.value.map((p) => p.meta.code)
  )
)

watch(
  () => props.open,
  async (isOpen) => {
    if (!isOpen) return
    feedback.value = ''
    error.value = ''
    try {
      canOpenFolder.value = await canOpenUserLanguagesDir()
    } catch {
      canOpenFolder.value = false
    }
  },
  { immediate: true }
)

function choose(code: string) {
  settingsStore.setLanguage(code)
}

function sourceLabel(source: LanguageSource): string {
  return t(`language.source.${source}`)
}

async function handleOpenFolder() {
  feedback.value = ''
  error.value = ''
  try {
    const path = await openUserLanguagesDir()
    feedback.value = t('language.openedAt', { path })
  } catch (err: unknown) {
    error.value = errorText(err)
  }
}

async function handleReload() {
  feedback.value = ''
  error.value = ''
  isReloading.value = true
  try {
    const rejected = await loadLanguageFiles(listLanguageFiles)
    feedback.value = t('language.reloaded', { count: availableLanguages.value.length })
    if (rejected.length) error.value = t('language.rejected', { files: rejected.join(', ') })
  } finally {
    isReloading.value = false
  }
}
</script>

<template>
  <div
    v-if="open"
    data-testid="language-modal"
    class="fixed inset-0 z-50 w-full h-full flex flex-col overflow-hidden select-none"
    :style="{ backgroundColor: 'var(--ev-bg)', color: 'var(--ev-text)' }"
  >
    <header
      class="pb-3.5 border-b flex items-center gap-3 shrink-0"
      :style="{
        paddingTop: 'calc(env(safe-area-inset-top, 0px) + 0.875rem)',
        paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
        paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)',
        backgroundColor: 'var(--ev-surface)',
        borderColor: 'var(--ev-border)'
      }"
    >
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
        <Globe class="w-4 h-4" />
      </div>
      <h2 class="text-base font-extrabold tracking-tight truncate">{{ t('language.title') }}</h2>
    </header>

    <main
      class="flex-1 overflow-y-auto pt-4 sm:pt-6"
      :style="{
        paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 2rem)',
        paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
        paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)'
      }"
    >
      <div class="w-full max-w-2xl mx-auto space-y-4 text-sm">
        <section
          class="rounded-2xl border p-4 sm:p-5 space-y-2 shadow-xs"
          :style="{ backgroundColor: 'var(--ev-surface)', borderColor: 'var(--ev-border)' }"
        >
          <h3 class="text-xs font-semibold opacity-80 mb-1">{{ t('language.listTitle') }}</h3>
          <ul class="space-y-2" data-testid="language-list">
            <li>
              <button
                type="button"
                data-testid="language-option-auto"
                class="w-full flex items-start gap-3 p-3 rounded-xl border text-left transition-colors"
                :class="preference === AUTO_LANGUAGE ? 'border-indigo-500 bg-indigo-500/10' : 'hover:border-indigo-500'"
                :style="preference === AUTO_LANGUAGE ? undefined : { borderColor: 'var(--ev-border)' }"
                :aria-pressed="preference === AUTO_LANGUAGE"
                @click="choose(AUTO_LANGUAGE)"
              >
                <div class="min-w-0 flex-1">
                  <div class="text-xs font-semibold">{{ t('language.auto') }}</div>
                  <div class="text-[11px] opacity-60 mt-0.5">
                    {{ t('language.autoHint', { system: systemLanguage, resolved: autoResolved }) }}
                  </div>
                  <div class="text-[11px] opacity-60">{{ t('language.autoFallback') }}</div>
                </div>
                <Check v-if="preference === AUTO_LANGUAGE" class="w-4 h-4 text-indigo-500 shrink-0" />
              </button>
            </li>
            <li v-for="pack in availableLanguages" :key="pack.meta.code">
              <button
                type="button"
                :data-testid="`language-option-${pack.meta.code}`"
                class="w-full flex items-start gap-3 p-3 rounded-xl border text-left transition-colors"
                :class="preference === pack.meta.code ? 'border-indigo-500 bg-indigo-500/10' : 'hover:border-indigo-500'"
                :style="preference === pack.meta.code ? undefined : { borderColor: 'var(--ev-border)' }"
                :aria-pressed="preference === pack.meta.code"
                @click="choose(pack.meta.code)"
              >
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-xs font-semibold">{{ pack.meta.name }}</span>
                    <span class="text-[10px] px-1.5 py-0.5 rounded-md bg-black/5 dark:bg-white/10 font-mono">{{ pack.meta.code }}</span>
                    <span class="text-[10px] px-1.5 py-0.5 rounded-md bg-indigo-500/10 text-indigo-500">{{ sourceLabel(pack.source) }}</span>
                    <span
                      v-if="currentLanguage === pack.meta.code"
                      class="text-[10px] px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-600 font-semibold"
                    >
                      {{ t('language.current') }}
                    </span>
                  </div>
                  <div class="text-[11px] opacity-60 mt-0.5 truncate">
                    <template v-if="pack.meta.author">{{ t('language.author', { author: pack.meta.author }) }}</template>
                    <template v-if="pack.meta.author && pack.meta.appVersion"> · </template>
                    <template v-if="pack.meta.appVersion">{{ t('language.appVersion', { version: pack.meta.appVersion }) }}</template>
                  </div>
                </div>
                <Check v-if="preference === pack.meta.code" class="w-4 h-4 text-indigo-500 shrink-0" />
              </button>
            </li>
          </ul>
          <p class="text-[11px] opacity-60 leading-relaxed">{{ t('language.missingFallback') }}</p>
        </section>

        <section
          class="rounded-2xl border p-4 sm:p-5 space-y-3 shadow-xs"
          :style="{ backgroundColor: 'var(--ev-surface)', borderColor: 'var(--ev-border)' }"
        >
          <h3 class="text-xs font-semibold opacity-80">{{ t('language.userFolderTitle') }}</h3>
          <p class="text-[11px] opacity-60 leading-relaxed">{{ t('language.userFolderHint') }}</p>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-if="canOpenFolder"
              type="button"
              data-testid="language-open-folder"
              class="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors"
              @click="handleOpenFolder"
            >
              <FolderOpen class="w-4 h-4" />
              <span>{{ t('language.openUserFolder') }}</span>
            </button>
            <button
              type="button"
              data-testid="language-reload"
              :disabled="isReloading"
              class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 disabled:opacity-60 transition-colors"
              :style="{ borderColor: 'var(--ev-border)' }"
              @click="handleReload"
            >
              <RefreshCw class="w-4 h-4" :class="{ 'animate-spin': isReloading }" />
              <span>{{ t('language.reload') }}</span>
            </button>
          </div>
          <p v-if="!canOpenFolder" class="text-[11px] opacity-60">{{ t('language.mobileFolderNote') }}</p>
          <div
            v-if="error"
            data-testid="language-error"
            role="alert"
            class="p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs font-medium break-all"
          >
            {{ error }}
          </div>
          <div
            v-if="feedback"
            data-testid="language-feedback"
            role="status"
            class="p-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 text-xs font-medium break-all"
          >
            {{ feedback }}
          </div>
        </section>
      </div>
    </main>
  </div>
</template>
