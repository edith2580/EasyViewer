<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useBookStore } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'
import {
  getPlatformCapabilities,
  isSupportedBookFileName,
  MAX_LOCAL_BOOK_BYTES,
  platformDialog,
  platformDragDrop,
  platformStorage,
  type DroppedBookInput
} from '@/services/platform'
import type { BookFormat, BookMeta } from '@/types'
import NetworkDownloadModal from '@/components/library/NetworkDownloadModal.vue'
import SyncModal from '@/components/library/SyncModal.vue'
import AppInfoModal from '@/components/library/AppInfoModal.vue'
import LanguageModal from '@/components/library/LanguageModal.vue'
import { errorText, t } from '@/i18n'
import {
  BookOpen,
  FileText,
  Upload,
  Download,
  RefreshCw,
  Trash2,
  Sun,
  Moon,
  Coffee,
  Search,
  Sparkles,
  FolderOpen,
  FolderCog,
  Globe,
  RotateCcw,
  ArrowUp,
  ArrowDown,
  Info
} from 'lucide-vue-next'

const router = useRouter()
const bookStore = useBookStore()
const settingsStore = useSettingsStore()

const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragging = ref(false)
let unlistenDragDrop: (() => void) | null = null
type BookSortKey = 'recent' | 'name' | 'progress'
type BookSortOrder = 'asc' | 'desc'

const filterFormat = ref<'all' | BookFormat>('all')
const sortBy = ref<BookSortKey>('recent')
const sortOrder = ref<BookSortOrder>('desc')
const searchQuery = ref('')

function selectSort(key: BookSortKey) {
  if (sortBy.value === key) {
    sortOrder.value = sortOrder.value === 'asc' ? 'desc' : 'asc'
  } else {
    sortBy.value = key
    sortOrder.value = key === 'name' ? 'asc' : 'desc'
  }
}
const showDownloadModal = ref(false)
const showSyncModal = ref(false)
const showInfoModal = ref(false)
const showLanguageModal = ref(false)
const toastMessage = ref('')

// Storage folder (Windows/macOS app only)
const isDesktop = ref(false)
const showStoragePanel = ref(false)
const storageDir = ref('')
const storageIsCustom = ref(false)

async function refreshStorageDir() {
  storageDir.value = await platformStorage.getStorageDir()
  storageIsCustom.value = await platformStorage.isCustomStorageDir()
}


async function openStorageFolder() {
  try {
    await platformStorage.openStorageDir()
  } catch (err) {
    showToast(t('library.toast.openFolderFailed', { error: errorText(err) }))
  }
}

async function changeStorageFolder() {
  try {
    const picked = await platformDialog.pickStorageDirectory(storageDir.value || undefined)
    if (!picked) return
    await platformStorage.setStorageDir(picked)
    await refreshStorageDir()
    showToast(t('library.toast.storageChanged'))
  } catch (err) {
    showToast(t('library.toast.storageChangeFailed', { error: errorText(err) }))
  }
}

async function resetStorageFolder() {
  try {
    await platformStorage.setStorageDir(null)
    await refreshStorageDir()
    showToast(t('library.toast.storageReset'))
  } catch (err) {
    showToast(t('library.toast.storageResetFailed', { error: errorText(err) }))
  }
}

/** Trash button: removes the book from the library (and its file, if that option is on). */
async function handleRemoveBook(book: BookMeta) {
  const deleteFile = await bookStore.willDeleteFileOnRemove(book.id)
  if (isDesktop.value && deleteFile) {
    // The file is permanently deleted from a user-visible folder: confirm first.
    try {
      const ok = await platformDialog.confirmAction({
        title: t('library.delete.title'),
        message: t('library.delete.withFileMessage', { title: book.title }),
        kind: 'warning',
        confirmLabel: t('common.delete'),
        cancelLabel: t('common.cancel')
      })
      if (!ok) return
    } catch {
      return
    }
  }
  // With a sync server, the book (e.g. an old "1-190" edition) can go from every device at once.
  let everywhere = false
  if (bookStore.isSyncConfigured()) {
    try {
      everywhere = await platformDialog.confirmAction({
        title: t('library.deleteEverywhere.title'),
        message: t('library.deleteEverywhere.message', { title: book.title }),
        kind: 'warning',
        confirmLabel: t('library.deleteEverywhere.confirm'),
        cancelLabel: t('library.deleteEverywhere.cancel')
      })
    } catch {
      everywhere = false
    }
  }
  const fileDeleted = everywhere
    ? await bookStore.removeBookEverywhere(book.id)
    : await bookStore.removeBook(book.id)
  if (isDesktop.value) {
    const where = everywhere ? t('library.toast.alsoOtherDevices') : ''
    showToast(
      (fileDeleted
        ? t('library.toast.removedWithFile')
        : t('library.toast.removedKeptFile')) + where
    )
  } else if (everywhere) {
    showToast(t('library.toast.removedEverywhere'))
  }
}

onMounted(async () => {
  await settingsStore.initSettings()
  settingsStore.setSystemBarSurface('library')
  await bookStore.initLibrary()
  void bookStore.autoSyncOnStartup()

  const caps = await getPlatformCapabilities()
  isDesktop.value = caps.canPickStorageDir
  if (isDesktop.value) await refreshStorageDir()

  unlistenDragDrop = await platformDragDrop.subscribe({
    onDragStateChange: (dragging) => {
      isDragging.value = dragging
    },
    onFilesDropped: async (items) => {
      await processDroppedItems(items)
    },
    onError: (err) => {
      showToast(errorText(err))
    }
  })
})

onBeforeUnmount(() => {
  unlistenDragDrop?.()
})

const filteredBooks = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  const filtered = bookStore.sortedBooks.filter((book) => {
    if (filterFormat.value !== 'all' && book.format !== filterFormat.value) {
      return false
    }
    if (q) {
      return (
        book.title.toLowerCase().includes(q) ||
        book.author.toLowerCase().includes(q) ||
        (book.fileName ? book.fileName.toLowerCase().includes(q) : false)
      )
    }
    return true
  })

  const dir = sortOrder.value === 'asc' ? 1 : -1
  return [...filtered].sort((a, b) => {
    if (sortBy.value === 'name') {
      const nameA = a.fileName || a.title
      const nameB = b.fileName || b.title
      const cmp = nameA.localeCompare(nameB, 'ko', { numeric: true, sensitivity: 'base' })
      if (cmp !== 0) return cmp * dir
    } else if (sortBy.value === 'progress') {
      const pctA = a.lastLocation?.percentage ?? 0
      const pctB = b.lastLocation?.percentage ?? 0
      if (pctA !== pctB) return (pctA - pctB) * dir
    } else {
      const timeA = a.lastOpenedAt || a.addedAt
      const timeB = b.lastOpenedAt || b.addedAt
      if (timeA !== timeB) return (timeA - timeB) * dir
    }
    return (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt)
  })
})

function showToast(msg: string) {
  toastMessage.value = msg
  setTimeout(() => {
    if (toastMessage.value === msg) {
      toastMessage.value = ''
    }
  }, 3000)
}

function openBook(book: BookMeta) {
  router.push({ name: 'reader', params: { id: book.id } })
}

async function handleFileSelect(e: Event) {
  const input = e.target as HTMLInputElement
  if (!input.files || input.files.length === 0) return
  await processFiles(Array.from(input.files))
  input.value = ''
}

async function processDroppedItems(items: DroppedBookInput[]) {
  let added = 0
  let failedCount = 0
  for (const item of items) {
    try {
      await bookStore.addBookFromBuffer(item.buffer, item.fileName, undefined, undefined, item.sourcePath)
      added++
    } catch (err) {
      failedCount++
      showToast(t('library.toast.addFailed', { error: errorText(err) }))
    }
  }
  if (added > 0) {
    showToast(t('library.toast.added', { count: added }))
  } else if (failedCount === 0) {
    showToast(t('library.toast.unsupported'))
  }
}

async function processFiles(files: File[]) {
  let added = 0
  let rejectedReason = ''
  for (const file of files) {
    if (!isSupportedBookFileName(file.name)) {
      continue
    }
    if (file.size > MAX_LOCAL_BOOK_BYTES) {
      rejectedReason = t('library.toast.tooLarge', { name: file.name })
      continue
    }
    try {
      const buffer = await file.arrayBuffer()
      await bookStore.addBookFromBuffer(buffer, file.name)
      added++
    } catch (err) {
      rejectedReason = t('library.toast.addFailed', { error: errorText(err) })
    }
  }
  if (added > 0) {
    showToast(t('library.toast.added', { count: added }))
  } else if (rejectedReason) {
    showToast(rejectedReason)
  } else {
    showToast(t('library.toast.unsupported'))
  }
}

function cycleTheme() {
  const order: Array<'light' | 'sepia' | 'dark'> = ['light', 'sepia', 'dark']
  const idx = order.indexOf(settingsStore.settings.theme)
  const next = order[(idx + 1) % order.length]
  settingsStore.setTheme(next)
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
</script>

<template>
  <div class="h-full w-full flex flex-col overflow-hidden select-none">
    <!-- Header -->
    <header
      class="px-4 sm:px-8 pb-4 border-b flex flex-wrap items-center justify-between gap-3 shrink-0"
      :style="{
        paddingTop: 'calc(env(safe-area-inset-top, 0px) + 1rem)',
        backgroundColor: 'var(--ev-surface)',
        borderColor: 'var(--ev-border)'
      }"
    >
      <div class="flex items-center gap-3">
        <div class="w-10 h-10 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shadow-md shadow-indigo-500/20">
          <BookOpen class="w-5 h-5" />
        </div>
        <div>
          <h1 class="text-lg font-extrabold tracking-tight flex items-center gap-2">
            <span>EasyViewer</span>
            <span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
              TXT · EPUB
            </span>
          </h1>
        </div>
      </div>

      <!-- Action Buttons -->
      <div class="flex items-center gap-2">
        <input
          ref="fileInputRef"
          type="file"
          accept=".txt,.epub"
          multiple
          class="hidden"
          @change="handleFileSelect"
        />

        <button
          type="button"
          class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
          :style="{ borderColor: 'var(--ev-border)' }"
          @click="fileInputRef?.click()"
        >
          <FolderOpen class="w-4 h-4 text-indigo-500" />
          <span>{{ t('library.openFile') }}</span>
        </button>

        <button
          type="button"
          class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
          :style="{ borderColor: 'var(--ev-border)' }"
          @click="showDownloadModal = true"
        >
          <Download class="w-4 h-4 text-indigo-500" />
          <span>{{ t('library.download') }}</span>
        </button>

        <!-- Storage folder: open in Explorer/Finder or change it (desktop app only) -->
        <div v-if="isDesktop" class="relative">
          <button
            type="button"
            class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
            :style="{ borderColor: showStoragePanel ? '#6366f1' : 'var(--ev-border)' }"
            :title="t('library.storage.tooltip')"
            :aria-expanded="showStoragePanel"
            @click="showStoragePanel = !showStoragePanel"
          >
            <FolderCog class="w-4 h-4 text-indigo-500" />
            <span>{{ t('library.storage.button') }}</span>
          </button>

          <template v-if="showStoragePanel">
            <div class="fixed inset-0 z-30" @click="showStoragePanel = false" />
            <div
              class="absolute right-0 top-full mt-2 z-40 w-80 max-w-[calc(100vw-2rem)] p-4 rounded-2xl border shadow-xl"
              :style="{ backgroundColor: 'var(--ev-surface)', borderColor: 'var(--ev-border)' }"
            >
              <p class="text-xs font-bold mb-1.5">
                {{ t('library.storage.tooltip') }}
                <span
                  class="ml-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-black/5 dark:bg-white/10 opacity-70"
                >
                  {{ storageIsCustom ? t('library.storage.custom') : t('library.storage.default') }}
                </span>
              </p>
              <p
                class="text-[11px] font-mono break-all leading-relaxed px-2.5 py-2 rounded-lg bg-black/5 dark:bg-white/5 select-text"
                :title="storageDir"
              >
                {{ storageDir }}
              </p>

              <div class="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  class="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-all"
                  @click="openStorageFolder"
                >
                  <FolderOpen class="w-4 h-4" />
                  <span>{{ t('library.storage.open') }}</span>
                </button>
                <button
                  type="button"
                  class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
                  :style="{ borderColor: 'var(--ev-border)' }"
                  @click="changeStorageFolder"
                >
                  <FolderCog class="w-4 h-4 text-indigo-500" />
                  <span>{{ t('library.storage.change') }}</span>
                </button>
                <button
                  v-if="storageIsCustom"
                  type="button"
                  class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
                  :style="{ borderColor: 'var(--ev-border)' }"
                  @click="resetStorageFolder"
                >
                  <RotateCcw class="w-4 h-4 opacity-70" />
                  <span>{{ t('library.storage.reset') }}</span>
                </button>
              </div>

              <p class="mt-3 text-[11px] leading-relaxed opacity-60">
                {{ t('library.storage.hint') }}
              </p>

              <label
                class="mt-3 pt-3 border-t flex items-start gap-2.5 cursor-pointer select-none"
                :style="{ borderColor: 'var(--ev-border)' }"
              >
                <input
                  type="checkbox"
                  class="mt-0.5 w-4 h-4 shrink-0 accent-indigo-600 cursor-pointer"
                  :checked="bookStore.deleteFileOnRemove"
                  @change="
                    bookStore.setDeleteFileOnRemove(($event.target as HTMLInputElement).checked)
                  "
                />
                <span class="text-xs leading-relaxed">
                  <span class="font-semibold">{{ t('library.storage.deleteFileOnRemove') }}</span>
                  <span class="block text-[11px] opacity-60">
                    {{ t('library.storage.deleteFileOnRemoveHint') }}
                  </span>
                </span>
              </label>
            </div>
          </template>
        </div>

        <button
          type="button"
          data-testid="open-sync-btn"
          class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-all"
          :style="{ borderColor: 'var(--ev-border)' }"
          :title="t('library.sync')"
          @click="showSyncModal = true"
        >
          <RefreshCw class="w-4 h-4 text-indigo-500" :class="{ 'animate-spin': bookStore.isSyncing }" />
          <span class="hidden sm:inline">{{ t('library.sync') }}</span>
        </button>

        <button
          type="button"
          data-testid="open-language-btn"
          class="p-2 rounded-xl border hover:border-indigo-500 transition-all"
          :style="{ borderColor: 'var(--ev-border)' }"
          :title="t('language.title')"
          :aria-label="t('language.title')"
          @click="showLanguageModal = true"
        >
          <Globe class="w-4 h-4 text-indigo-500" />
        </button>

        <button
          type="button"
          class="p-2 rounded-xl border hover:border-indigo-500 transition-all"
          :style="{ borderColor: 'var(--ev-border)' }"
          :title="t('library.themeTooltip', { theme: settingsStore.settings.theme.toUpperCase() })"
          @click="cycleTheme"
        >
          <Sun v-if="settingsStore.settings.theme === 'light'" class="w-4 h-4 text-amber-500" />
          <Coffee v-else-if="settingsStore.settings.theme === 'sepia'" class="w-4 h-4 text-amber-800" />
          <Moon v-else class="w-4 h-4 text-indigo-400" />
        </button>

        <button
          type="button"
          class="p-2 rounded-xl border hover:border-indigo-500 transition-all"
          :style="{ borderColor: 'var(--ev-border)' }"
          :title="t('library.infoTooltip')"
          @click="showInfoModal = true"
        >
          <Info class="w-4 h-4 text-indigo-500" />
        </button>
      </div>
    </header>

    <!-- Sub-toolbar: Filter, Sort & Search -->
    <div class="px-4 sm:px-8 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
      <div class="flex flex-wrap items-center gap-2">
        <div class="flex items-center gap-1.5 p-1 rounded-xl bg-black/5 dark:bg-white/5">
          <button
            v-for="tab in ([
              { key: 'all', label: t('library.filter.all') },
              { key: 'epub', label: 'EPUB' },
              { key: 'txt', label: 'TXT' }
            ] as const)"
            :key="tab.key"
            type="button"
            class="px-3 py-1.5 rounded-lg text-xs font-semibold transition-all"
            :class="
              filterFormat === tab.key
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'opacity-70 hover:opacity-100'
            "
            @click="filterFormat = tab.key"
          >
            {{ tab.label }}
          </button>
        </div>

        <div class="flex items-center gap-1 p-1 rounded-xl bg-black/5 dark:bg-white/5">
          <button
            v-for="opt in ([
              { key: 'name', label: t('library.sort.name') },
              { key: 'recent', label: t('library.sort.recent') },
              { key: 'progress', label: t('library.sort.progress') }
            ] as const)"
            :key="opt.key"
            type="button"
            class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all"
            :class="
              sortBy === opt.key
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'opacity-70 hover:opacity-100'
            "
            :title="
              sortBy === opt.key
                ? t('library.sort.activeTooltip', { label: opt.label, order: sortOrder === 'asc' ? t('library.sort.asc') : t('library.sort.desc') })
                : t('library.sort.tooltip', { label: opt.label })
            "
            @click="selectSort(opt.key)"
          >
            <span>{{ opt.label }}</span>
            <template v-if="sortBy === opt.key">
              <ArrowUp v-if="sortOrder === 'asc'" class="w-3 h-3" />
              <ArrowDown v-else class="w-3 h-3" />
            </template>
          </button>
        </div>
      </div>

      <div class="relative w-full sm:w-64">
        <Search class="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
        <input
          v-model="searchQuery"
          type="text"
          :placeholder="t('library.searchPlaceholder')"
          class="w-full pl-9 pr-3 py-1.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500"
          :style="{ borderColor: 'var(--ev-border)' }"
        />
      </div>
    </div>

    <!-- Main Library Grid -->
    <main
      class="flex-1 overflow-y-auto px-4 sm:px-8 pb-10"
      :style="{
        paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 2.5rem)'
      }"
    >
      <!-- Empty state -->
      <div
        v-if="filteredBooks.length === 0"
        class="h-80 rounded-3xl border-2 border-dashed flex flex-col items-center justify-center text-center p-6"
        :style="{ borderColor: 'var(--ev-border)' }"
      >
        <BookOpen class="w-12 h-12 mb-3 opacity-30" />
        <p class="text-sm font-semibold mb-1">{{ t('library.empty.title') }}</p>
        <p class="text-xs opacity-60 mb-4">
          {{ t('library.empty.hint') }}
        </p>
        <button
          type="button"
          class="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold"
          @click="bookStore.seedSampleBooks()"
        >
          <Sparkles class="w-4 h-4" />
          <span>{{ t('library.empty.samples') }}</span>
        </button>
      </div>

      <!-- Book Cards Grid -->
      <div v-else class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        <div
          v-for="book in filteredBooks"
          :key="book.id"
          class="group relative rounded-2xl border p-4 flex flex-col justify-between transition-all hover:-translate-y-0.5 hover:shadow-lg hover:border-indigo-500/60 cursor-pointer"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
          @click="openBook(book)"
        >
          <div>
            <!-- Format Badge & Delete -->
            <div class="flex items-center justify-between gap-2 mb-3">
              <div class="flex items-center gap-1.5">
                <span
                  class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide"
                  :class="
                    book.format === 'epub'
                      ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400'
                      : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                  "
                >
                  <BookOpen v-if="book.format === 'epub'" class="w-3 h-3" />
                  <FileText v-else class="w-3 h-3" />
                  {{ book.format }}
                </span>
              </div>

              <button
                type="button"
                class="p-1.5 rounded-lg opacity-0 group-hover:opacity-70 hover:!opacity-100 hover:bg-red-500/10 hover:text-red-500 transition-all"
                :title="
                  isDesktop && book.storedPath
                    ? bookStore.deleteFileOnRemove
                      ? t('library.removeTooltip.withFile')
                      : t('library.removeTooltip.keepFile')
                    : t('library.removeTooltip.plain')
                "
                @click.stop="handleRemoveBook(book)"
              >
                <Trash2 class="w-4 h-4" />
              </button>
            </div>

            <!-- Title & Author -->
            <h2 class="text-base font-bold line-clamp-2 mb-1 group-hover:text-indigo-500 transition-colors">
              {{ book.title }}
            </h2>
            <p class="text-xs opacity-65 truncate mb-4">
              {{ book.author }} · {{ formatFileSize(book.fileSize) }}
            </p>
          </div>

          <!-- Reading Progress Footer -->
          <div class="pt-3 border-t" :style="{ borderColor: 'var(--ev-border)' }">
            <div class="flex items-center justify-between text-xs mb-1.5">
              <span class="truncate opacity-75 max-w-[70%]">
                {{ book.lastLocation?.chapterTitle || t('library.notStarted') }}
              </span>
              <span class="font-mono font-bold text-indigo-600 dark:text-indigo-400">
                {{ (book.lastLocation?.percentage ?? 0).toFixed(1) }}%
              </span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
              <div
                class="h-full bg-indigo-600 rounded-full transition-all duration-300"
                :style="{ width: `${book.lastLocation?.percentage ?? 0}%` }"
              />
            </div>
          </div>
        </div>
      </div>
    </main>

    <!-- Drag & Drop Overlay -->
    <div
      v-if="isDragging"
      class="fixed inset-0 z-50 bg-indigo-600/20 backdrop-blur-xs border-4 border-dashed border-indigo-500 flex items-center justify-center pointer-events-none"
    >
      <div class="px-8 py-6 rounded-2xl bg-slate-900 text-white shadow-2xl flex items-center gap-3">
        <Upload class="w-6 h-6 text-indigo-400 animate-bounce" />
        <span class="text-base font-bold">{{ t('library.dropHint') }}</span>
      </div>
    </div>

    <!-- Toast Notification -->
    <div
      v-if="toastMessage"
      class="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-medium shadow-xl"
    >
      {{ toastMessage }}
    </div>

    <!-- Modals -->
    <NetworkDownloadModal
      :open="showDownloadModal"
      @close="showDownloadModal = false"
      @downloaded="(b) => showToast(t('library.toast.downloaded', { title: b.title }))"
    />

    <SyncModal
      :open="showSyncModal"
      @close="showSyncModal = false"
    />

    <AppInfoModal
      :open="showInfoModal"
      @close="showInfoModal = false"
    />

    <LanguageModal
      :open="showLanguageModal"
      @close="showLanguageModal = false"
    />
  </div>
</template>

