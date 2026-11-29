<script setup lang="ts">
import { computed } from 'vue'
import { useSettingsStore } from '@/stores/useSettingsStore'
import type { BookFormat, FontFamilyOption, ThemeMode, ViewMode } from '@/types'
import {
  ArrowLeft,
  BookOpen,
  ScrollText,
  Sun,
  Moon,
  Coffee,
  RotateCcw,
  Minus,
  Plus,
  Settings,
  ListTree,
  ChevronRight
} from 'lucide-vue-next'

defineProps<{
  open: boolean
  bookFormat?: BookFormat
  tocCount?: number
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open-toc-patterns'): void
}>()

const settingsStore = useSettingsStore()

const customTocRuleCount = computed(() => (settingsStore.settings.txtTocRules ?? []).length)

const viewModes: Array<{ value: ViewMode; label: string }> = [
  { value: 'scroll', label: '세로 스크롤' },
  { value: 'paginated', label: '가로 페이지 넘김' }
]

const themes: Array<{ value: ThemeMode; label: string; bgClass: string }> = [
  { value: 'light', label: '라이트', bgClass: 'bg-white text-slate-900 border-slate-300' },
  { value: 'sepia', label: '세피아', bgClass: 'bg-[#f4ecd8] text-[#433422] border-[#d6c3a5]' },
  { value: 'dark', label: '다크', bgClass: 'bg-black text-slate-100 border-slate-700' }
]

const fonts: Array<{ value: FontFamilyOption; label: string; previewClass: string }> = [
  { value: 'sans', label: '고딕 (Pretendard)', previewClass: 'font-sans' },
  { value: 'serif', label: '명조 (나눔명조)', previewClass: 'font-serif' },
  { value: 'mono', label: '코딩 (고정폭)', previewClass: 'font-mono' },
  { value: 'system', label: '시스템 기본', previewClass: 'font-sans' }
]

const previewFontFamily = computed(() => {
  const map: Record<FontFamilyOption, string> = {
    sans: '"Pretendard Variable", Pretendard, "Noto Sans KR", -apple-system, BlinkMacSystemFont, sans-serif',
    serif: '"Nanum Myeongjo", "Noto Serif KR", Georgia, serif',
    mono: '"D2Coding", Consolas, monospace',
    system: 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif'
  }
  return map[settingsStore.settings.fontFamily] || map.sans
})
</script>

<template>
  <div
    v-if="open"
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
          title="닫기"
          aria-label="닫기"
          @click="emit('close')"
        >
          <ArrowLeft class="w-4 h-4" />
        </button>

        <div class="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-sm shadow-indigo-500/20 shrink-0">
          <Settings class="w-4 h-4" />
        </div>

        <div class="min-w-0">
          <h2 class="text-base font-extrabold tracking-tight truncate">뷰어 보기 옵션</h2>
        </div>
      </div>

      <button
        type="button"
        class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 active:scale-95 transition-all shrink-0"
        :style="{ borderColor: 'var(--ev-border)' }"
        title="기본값 초기화"
        @click="settingsStore.resetSettings()"
      >
        <RotateCcw class="w-3.5 h-3.5" />
        <span>초기화</span>
      </button>
    </header>

    <!-- Full-Screen Scrollable Content -->
    <main
      class="flex-1 overflow-y-auto pt-4 sm:pt-6"
      :style="{
        paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 2rem)',
        paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
        paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)'
      }"
    >
      <div class="w-full max-w-2xl mx-auto space-y-4 text-sm">
        <!-- 실시간 읽기 미리보기 -->
        <section
          class="rounded-2xl border overflow-hidden shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-reader-bg)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <div
            class="px-4 py-2 border-b flex items-center justify-between text-[11px] font-semibold opacity-70"
            :style="{
              backgroundColor: 'var(--ev-surface)',
              borderColor: 'var(--ev-border)'
            }"
          >
            <span>미리보기</span>
            <span class="font-mono">
              {{ settingsStore.settings.fontSize }}px · 줄간격 {{ settingsStore.settings.lineHeight.toFixed(2) }} · 여백 {{ settingsStore.settings.pageMargin }}px
            </span>
          </div>
          <div
            class="py-4 overflow-hidden transition-all"
            :style="{
              fontFamily: previewFontFamily,
              fontSize: `${settingsStore.settings.fontSize}px`,
              lineHeight: settingsStore.settings.lineHeight,
              paddingLeft: `${settingsStore.settings.pageMargin}px`,
              paddingRight: `${settingsStore.settings.pageMargin}px`,
              WebkitTextSizeAdjust: '100%',
              textSizeAdjust: '100%'
            }"
          >
            <p class="break-words">
              바람이 지나간 자리에 잔잔한 물결이 남았다. EasyViewer에서 편안한 글꼴과 여백으로 문서를 읽어 보세요.
            </p>
          </div>
        </section>

        <!-- 1. 화면 및 테마 -->
        <section
          class="rounded-2xl border p-4 sm:p-5 space-y-5 shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <!-- 보기 모드 (세로 스크롤 / 가로 페이지 넘김) -->
          <div>
            <label class="block text-xs font-semibold uppercase tracking-wider mb-2.5 opacity-75">
              페이지 넘김 방식
            </label>
            <div class="grid grid-cols-2 gap-2.5">
              <button
                v-for="mode in viewModes"
                :key="mode.value"
                type="button"
                class="flex items-center justify-center gap-2 py-3 px-3 rounded-xl border font-medium transition-all"
                :class="
                  settingsStore.settings.viewMode === mode.value
                    ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 ring-1 ring-indigo-500'
                    : 'border-transparent bg-black/5 dark:bg-white/5 opacity-80 hover:opacity-100'
                "
                @click="settingsStore.setViewMode(mode.value)"
              >
                <BookOpen v-if="mode.value === 'paginated'" class="w-4 h-4" />
                <ScrollText v-else class="w-4 h-4" />
                <span>{{ mode.label }}</span>
              </button>
            </div>
          </div>

          <!-- 테마 (라이트 / 세피아 / 다크 모드) -->
          <div>
            <label class="block text-xs font-semibold uppercase tracking-wider mb-2.5 opacity-75">
              컬러 테마
            </label>
            <div class="grid grid-cols-3 gap-2.5">
              <button
                v-for="t in themes"
                :key="t.value"
                type="button"
                class="flex items-center justify-center gap-1.5 py-3 px-3 rounded-xl border font-medium transition-all"
                :class="[
                  t.bgClass,
                  settingsStore.settings.theme === t.value
                    ? 'ring-2 ring-indigo-500 font-bold shadow-sm'
                    : 'opacity-80 hover:opacity-100'
                ]"
                @click="settingsStore.setTheme(t.value)"
              >
                <Sun v-if="t.value === 'light'" class="w-4 h-4" />
                <Coffee v-else-if="t.value === 'sepia'" class="w-4 h-4" />
                <Moon v-else class="w-4 h-4" />
                <span>{{ t.label }}</span>
              </button>
            </div>
          </div>
        </section>

        <!-- 2. 글꼴 및 레이아웃 -->
        <section
          class="rounded-2xl border p-4 sm:p-5 space-y-5 shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <!-- 글꼴 종류 -->
          <div>
            <label class="block text-xs font-semibold uppercase tracking-wider mb-2.5 opacity-75">
              글꼴 종류
            </label>
            <div class="grid grid-cols-2 gap-2.5">
              <button
                v-for="f in fonts"
                :key="f.value"
                type="button"
                class="py-2.5 px-3.5 rounded-xl border text-left transition-all"
                :class="[
                  f.previewClass,
                  settingsStore.settings.fontFamily === f.value
                    ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-semibold'
                    : 'border-transparent bg-black/5 dark:bg-white/5 opacity-80 hover:opacity-100'
                ]"
                @click="settingsStore.setFontFamily(f.value)"
              >
                {{ f.label }}
              </button>
            </div>
          </div>

          <!-- 글자 크기 -->
          <div>
            <div class="flex items-center justify-between mb-2">
              <label class="text-xs font-semibold uppercase tracking-wider opacity-75">글자 크기</label>
              <span class="text-xs font-mono font-semibold">{{ settingsStore.settings.fontSize }}px</span>
            </div>
            <div class="flex items-center gap-3">
              <button
                type="button"
                class="p-2.5 rounded-xl bg-black/5 dark:bg-white/10 hover:bg-black/10"
                @click="settingsStore.setFontSize(settingsStore.settings.fontSize - 1)"
              >
                <Minus class="w-4 h-4" />
              </button>
              <input
                type="range"
                min="12"
                max="36"
                step="1"
                :value="settingsStore.settings.fontSize"
                class="flex-1 accent-indigo-600"
                @input="settingsStore.setFontSize(Number(($event.target as HTMLInputElement).value))"
              />
              <button
                type="button"
                class="p-2.5 rounded-xl bg-black/5 dark:bg-white/10 hover:bg-black/10"
                @click="settingsStore.setFontSize(settingsStore.settings.fontSize + 1)"
              >
                <Plus class="w-4 h-4" />
              </button>
            </div>
          </div>

          <!-- 줄 간격 -->
          <div>
            <div class="flex items-center justify-between mb-2">
              <label class="text-xs font-semibold uppercase tracking-wider opacity-75">줄 간격</label>
              <span class="text-xs font-mono font-semibold">{{ settingsStore.settings.lineHeight.toFixed(2) }}</span>
            </div>
            <div class="flex items-center gap-3">
              <button
                type="button"
                class="p-2.5 rounded-xl bg-black/5 dark:bg-white/10 hover:bg-black/10"
                @click="settingsStore.setLineHeight(settingsStore.settings.lineHeight - 0.1)"
              >
                <Minus class="w-4 h-4" />
              </button>
              <input
                type="range"
                min="1.2"
                max="2.5"
                step="0.05"
                :value="settingsStore.settings.lineHeight"
                class="flex-1 accent-indigo-600"
                @input="settingsStore.setLineHeight(Number(($event.target as HTMLInputElement).value))"
              />
              <button
                type="button"
                class="p-2.5 rounded-xl bg-black/5 dark:bg-white/10 hover:bg-black/10"
                @click="settingsStore.setLineHeight(settingsStore.settings.lineHeight + 0.1)"
              >
                <Plus class="w-4 h-4" />
              </button>
            </div>
          </div>

          <!-- 페이지 여백 -->
          <div>
            <div class="flex items-center justify-between mb-2">
              <label class="text-xs font-semibold uppercase tracking-wider opacity-75">좌우 여백</label>
              <span class="text-xs font-mono font-semibold">{{ settingsStore.settings.pageMargin }}px</span>
            </div>
            <input
              type="range"
              min="12"
              max="80"
              step="4"
              :value="settingsStore.settings.pageMargin"
              class="w-full accent-indigo-600"
              @input="settingsStore.setPageMargin(Number(($event.target as HTMLInputElement).value))"
            />
          </div>
        </section>

        <!-- 3. TXT 목차 패턴 추가 버튼 (별도 전체화면으로 이동) -->
        <section
          v-if="bookFormat === 'txt'"
          class="rounded-2xl border overflow-hidden shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <button
            type="button"
            class="w-full flex items-center justify-between gap-3 px-4 sm:px-5 py-4 text-left hover:bg-black/[0.03] dark:hover:bg-white/[0.04] transition-colors"
            @click="emit('open-toc-patterns')"
          >
            <span class="flex items-center gap-3 min-w-0">
              <span class="w-9 h-9 rounded-xl bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                <ListTree class="w-4 h-4" />
              </span>
              <span class="min-w-0">
                <span class="block text-sm font-bold">목차 패턴 추가</span>
                <span class="block text-xs opacity-60 mt-0.5">
                  등록됨 {{ customTocRuleCount }}개<template v-if="typeof tocCount === 'number'"> · 인식된 목차 {{ tocCount }}개</template>
                </span>
              </span>
            </span>
            <ChevronRight class="w-5 h-5 opacity-50 shrink-0" />
          </button>
        </section>
      </div>
    </main>
  </div>
</template>

