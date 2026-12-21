<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useBookStore } from '@/stores/useBookStore'
import { errorText, t } from '@/i18n'
import type { BookMeta, WebDavConnection, WebDavItem } from '@/types'
import {
  downloadWebDavFile,
  listWebDavDirectory,
  loadWebDavHistory,
  removeWebDavConnection,
  saveWebDavConnection
} from '@/services/network/webdavService'
import { getPlatformCapabilities, platformCredential } from '@/services/platform'
import {
  describeTlsConsent,
  grantHostConsent,
  RemoteFetchConsentError
} from '@/services/network/remoteFetch'
import {
  ArrowLeft,
  Globe,
  Server,
  Download,
  Loader2,
  CheckCircle2,
  AlertCircle,
  X,
  Folder,
  FileText,
  BookOpen,
  Trash2,
  Clock,
  CornerLeftUp,
  RefreshCw,
  Plus,
  Search,
  ArrowUp,
  ArrowDown,
  ArrowUpDown
} from 'lucide-vue-next'

const props = defineProps<{
  open: boolean
  initialTab?: 'url' | 'webdav'
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'downloaded', book: BookMeta): void
}>()

const router = useRouter()
const bookStore = useBookStore()

const activeTab = ref<'url' | 'webdav'>(props.initialTab || 'url')

// 1. Direct URL Download State
const remoteUrl = ref('')
const isDownloading = ref(false)
const progressPercent = ref(0)
const errorMessage = ref('')

// 2. WebDAV Connection & History State
const webdavUrl = ref('')
const webdavPath = ref('/')
const webdavUsername = ref('')
const webdavPassword = ref('')
const rememberPassword = ref(false)
const webStorageConsent = ref(false)
const hasSecureCredentialStore = ref(false)
const webdavHistory = ref<WebDavConnection[]>([])
const pendingConsentPrompt = ref<{
  kind: 'private' | 'tls'
  url: string
  origin: string
  source: 'url' | 'webdav'
  fingerprint?: string
  certChanged?: boolean
} | null>(null)

// 3. Full-Screen WebDAV Explorer State (shown as a new Full Screen upon connection success)
const isWebDavConnecting = ref(false)
const isWebDavExplorerOpen = ref(false)
const currentBrowsePath = ref('/')
const webdavItems = ref<WebDavItem[]>([])
const explorerSearchQuery = ref('')
const explorerSortKey = ref<'name' | 'date' | 'size'>('name')
const explorerSortOrder = ref<'asc' | 'desc'>('asc')
const downloadingItemPath = ref('')
const downloadedPaths = ref<Set<string>>(new Set())
const webdavError = ref('')
const webdavSuccessMsg = ref('')
const explorerToast = ref('')

function toggleExplorerSort(key: 'name' | 'date' | 'size') {
  if (explorerSortKey.value === key) {
    explorerSortOrder.value = explorerSortOrder.value === 'asc' ? 'desc' : 'asc'
  } else {
    explorerSortKey.value = key
    explorerSortOrder.value = key === 'name' ? 'asc' : 'desc'
  }
}

function getItemTimestamp(rawDate?: string): number {
  if (!rawDate) return 0
  const parsed = Date.parse(rawDate)
  return Number.isNaN(parsed) ? 0 : parsed
}

const activeServerLabel = computed(() => {
  try {
    return new URL(webdavUrl.value.trim()).host
  } catch {
    return webdavUrl.value.trim() || t('download.webdavServer')
  }
})

const currentFolderName = computed(() => {
  const parts = currentBrowsePath.value.split('/').filter(Boolean)
  if (parts.length > 0) {
    return parts[parts.length - 1]
  }
  try {
    const urlParts = decodeURIComponent(new URL(webdavUrl.value.trim()).pathname)
      .split('/')
      .filter(Boolean)
    if (urlParts.length > 0) {
      return urlParts[urlParts.length - 1]
    }
  } catch {
    // ignore URL parse error
  }
  return t('download.root')
})

const filteredWebdavItems = computed(() => {
  const q = explorerSearchQuery.value.trim().toLowerCase()
  const baseList = q
    ? webdavItems.value.filter((item) => item.name.toLowerCase().includes(q))
    : [...webdavItems.value]

  const key = explorerSortKey.value
  const dir = explorerSortOrder.value === 'asc' ? 1 : -1

  return baseList.sort((a, b) => {
    // Keep folders above files
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1
    }

    let cmp = 0
    if (key === 'name') {
      cmp = a.name.localeCompare(b.name, 'ko', { numeric: true, sensitivity: 'base' })
    } else if (key === 'date') {
      cmp = getItemTimestamp(a.lastModified) - getItemTimestamp(b.lastModified)
      if (cmp === 0) {
        cmp = a.name.localeCompare(b.name, 'ko', { numeric: true, sensitivity: 'base' })
      }
    } else if (key === 'size') {
      cmp = (a.size || 0) - (b.size || 0)
      if (cmp === 0) {
        cmp = a.name.localeCompare(b.name, 'ko', { numeric: true, sensitivity: 'base' })
      }
    }

    return cmp * dir
  })
})

const folderCount = computed(() => filteredWebdavItems.value.filter((i) => i.isDirectory).length)
const fileCount = computed(() => filteredWebdavItems.value.filter((i) => !i.isDirectory).length)

function showExplorerToast(msg: string) {
  explorerToast.value = msg
  setTimeout(() => {
    if (explorerToast.value === msg) {
      explorerToast.value = ''
    }
  }, 3000)
}

watch(
  () => [props.open, props.initialTab] as const,
  async ([isOpen, tab]) => {
    if (isOpen) {
      if (tab) {
        activeTab.value = tab
      }
      errorMessage.value = ''
      webdavError.value = ''
      webdavSuccessMsg.value = ''
      isWebDavExplorerOpen.value = false
      webdavHistory.value = await loadWebDavHistory()
    }
  }
)

onMounted(async () => {
  const caps = await getPlatformCapabilities()
  hasSecureCredentialStore.value = caps.hasSecureCredentialStore
  webdavHistory.value = await loadWebDavHistory()
})

async function approvePendingConsent() {
  const prompt = pendingConsentPrompt.value
  if (!prompt) return
  pendingConsentPrompt.value = null
  await grantHostConsent(prompt.url, {
    allowPrivateNetwork: prompt.kind === 'private' ? true : undefined,
    allowSelfSignedTls: prompt.kind === 'tls' ? true : undefined
  })
  if (prompt.source === 'url') {
    await handleUrlDownload()
  } else {
    await handleConnectWebDav()
  }
}

async function handleUrlDownload() {
  if (!remoteUrl.value.trim() || isDownloading.value) return
  errorMessage.value = ''
  pendingConsentPrompt.value = null
  isDownloading.value = true
  progressPercent.value = 5

  try {
    const book = await bookStore.importFromUrl(remoteUrl.value, (prog) => {
      progressPercent.value = prog.percent
    })
    remoteUrl.value = ''
    emit('downloaded', book)
    emit('close')
  } catch (err: any) {
    if (
      err instanceof RemoteFetchConsentError &&
      (err.code === 'PRIVATE_NETWORK_CONFIRM_REQUIRED' ||
        err.code === 'SELF_SIGNED_TLS_CONFIRM_REQUIRED')
    ) {
      pendingConsentPrompt.value = {
        kind: err.code === 'PRIVATE_NETWORK_CONFIRM_REQUIRED' ? 'private' : 'tls',
        url: remoteUrl.value.trim(),
        origin: err.origin,
        fingerprint: err.certFingerprint,
        certChanged: err.certChanged,
        source: 'url'
      }
    }
    errorMessage.value = errorText(err, 'download.url.failed')
  } finally {
    isDownloading.value = false
  }
}

async function handleSaveWebDavOnly() {
  const url = webdavUrl.value.trim()
  if (!url) {
    webdavError.value = t('download.webdav.urlRequired')
    return
  }
  if (rememberPassword.value && !hasSecureCredentialStore.value && !webStorageConsent.value) {
    webdavError.value = t('sync.form.consentRequired')
    return
  }
  webdavError.value = ''
  webdavHistory.value = await saveWebDavConnection({
    alias: '',
    url,
    username: webdavUsername.value.trim(),
    password: webdavPassword.value,
    initialPath: webdavPath.value.trim() || '/',
    rememberPassword: rememberPassword.value,
    webStorageConsent: webStorageConsent.value
  })
  webdavSuccessMsg.value = t('download.webdav.saved')
}

async function handleConnectWebDav() {
  const url = webdavUrl.value.trim()
  if (!url || isWebDavConnecting.value) return

  if (rememberPassword.value && !hasSecureCredentialStore.value && !webStorageConsent.value) {
    webdavError.value = t('sync.form.consentRequired')
    return
  }

  webdavError.value = ''
  webdavSuccessMsg.value = ''
  pendingConsentPrompt.value = null
  isWebDavConnecting.value = true

  const startPath = webdavPath.value.trim() || '/'

  try {
    // Save / update in recent connections list whenever connection info is submitted
    webdavHistory.value = await saveWebDavConnection({
      alias: '',
      url,
      username: webdavUsername.value.trim(),
      password: webdavPassword.value,
      initialPath: startPath,
      rememberPassword: rememberPassword.value,
      webStorageConsent: webStorageConsent.value
    })

    // Check if the user entered a direct .epub or .txt file URL on WebDAV
    const cleanUrlNoQuery = url.split('?')[0].toLowerCase()
    if (cleanUrlNoQuery.endsWith('.epub') || cleanUrlNoQuery.endsWith('.txt')) {
      const downloaded = await downloadWebDavFile(
        url,
        '',
        webdavUsername.value.trim(),
        webdavPassword.value
      )
      const book = await bookStore.addBookFromBuffer(
        downloaded.buffer,
        `${downloaded.filename}.${downloaded.format}`,
        downloaded.format,
        downloaded.sourceUrl
      )
      emit('downloaded', book)
      emit('close')
      return
    }

    const items = await listWebDavDirectory(
      url,
      startPath,
      webdavUsername.value.trim(),
      webdavPassword.value
    )
    webdavItems.value = items
    currentBrowsePath.value = startPath.startsWith('/') ? startPath : `/${startPath}`
    explorerSearchQuery.value = ''
    // Open the dedicated Full Screen WebDAV Explorer view
    isWebDavExplorerOpen.value = true
  } catch (err: any) {
    if (
      err instanceof RemoteFetchConsentError &&
      (err.code === 'PRIVATE_NETWORK_CONFIRM_REQUIRED' ||
        err.code === 'SELF_SIGNED_TLS_CONFIRM_REQUIRED')
    ) {
      pendingConsentPrompt.value = {
        kind: err.code === 'PRIVATE_NETWORK_CONFIRM_REQUIRED' ? 'private' : 'tls',
        url,
        origin: err.origin,
        fingerprint: err.certFingerprint,
        certChanged: err.certChanged,
        source: 'webdav'
      }
    }
    webdavError.value = errorText(err, 'download.webdav.connectFailed')
  } finally {
    isWebDavConnecting.value = false
  }
}

async function selectRecentConnection(conn: WebDavConnection, autoConnect = true) {
  webdavUrl.value = conn.url
  webdavPath.value = conn.initialPath || '/'
  webdavUsername.value = conn.username
  rememberPassword.value = Boolean(conn.rememberPassword)
  webStorageConsent.value = conn.credentialScope === 'web-acknowledged'
  webdavPassword.value = await platformCredential.getPassword(conn.id)
  webdavError.value = ''
  webdavSuccessMsg.value = ''

  if (autoConnect) {
    await handleConnectWebDav()
  }
}

async function handleDeleteRecentConnection(id: string) {
  webdavHistory.value = await removeWebDavConnection(id)
}

async function navigateWebDavFolder(targetPath: string) {
  if (isWebDavConnecting.value) return
  webdavError.value = ''
  isWebDavConnecting.value = true
  try {
    const items = await listWebDavDirectory(
      webdavUrl.value.trim(),
      targetPath,
      webdavUsername.value.trim(),
      webdavPassword.value
    )
    webdavItems.value = items
    currentBrowsePath.value = targetPath
    explorerSearchQuery.value = ''
  } catch (err: any) {
    webdavError.value = errorText(err, 'download.webdav.listFailed')
  } finally {
    isWebDavConnecting.value = false
  }
}

async function navigateUpFolder() {
  const segments = currentBrowsePath.value.split('/').filter(Boolean)
  if (segments.length === 0) return
  segments.pop()
  const parentPath = segments.length > 0 ? `/${segments.join('/')}` : '/'
  await navigateWebDavFolder(parentPath)
}

async function handleDownloadWebDavItem(item: WebDavItem, openImmediately = false) {
  if (item.isDirectory) {
    await navigateWebDavFolder(item.path)
    return
  }
  if (downloadingItemPath.value) return

  webdavError.value = ''
  downloadingItemPath.value = item.path
  try {
    const downloaded = await downloadWebDavFile(
      webdavUrl.value.trim(),
      item.path,
      webdavUsername.value.trim(),
      webdavPassword.value
    )
    const fileName = item.name.toLowerCase().endsWith(`.${downloaded.format}`)
      ? item.name
      : `${item.name}.${downloaded.format}`
    const book = await bookStore.addBookFromBuffer(
      downloaded.buffer,
      fileName,
      downloaded.format,
      downloaded.sourceUrl
    )
    downloadedPaths.value.add(item.path)
    emit('downloaded', book)

    if (openImmediately) {
      emit('close')
      router.push({ name: 'reader', params: { id: book.id } })
    } else {
      showExplorerToast(t('download.webdav.savedBook', { title: book.title }))
    }
  } catch (err: any) {
    webdavError.value = err?.message ? errorText(err) : t('download.webdav.fileFailed', { name: item.name })
  } finally {
    downloadingItemPath.value = ''
  }
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDate(ts: number): string {
  const d = new Date(ts)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`
}

function formatItemDate(rawDate?: string): string {
  if (!rawDate) return ''
  const parsed = new Date(rawDate)
  if (Number.isNaN(parsed.getTime())) return rawDate
  const yyyy = parsed.getFullYear()
  const mm = String(parsed.getMonth() + 1).padStart(2, '0')
  const dd = String(parsed.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 w-full h-full flex flex-col overflow-hidden"
    :style="{
      backgroundColor: 'var(--ev-bg)',
      color: 'var(--ev-text)'
    }"
  >
    <!-- ========================================================================= -->
    <!-- SCREEN 2: FULL-SCREEN WEBDAV DIRECTORY EXPLORER (Opened after connecting) -->
    <!-- ========================================================================= -->
    <template v-if="activeTab === 'webdav' && isWebDavExplorerOpen">
      <!-- Explorer Top Header -->
      <header
        class="pb-3.5 border-b flex flex-wrap items-center justify-between gap-3 shrink-0"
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
            :title="t('download.webdav.backToSettings')"
            @click="isWebDavExplorerOpen = false"
          >
            <ArrowLeft class="w-4 h-4" />
          </button>

          <div class="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-sm shadow-indigo-500/20 shrink-0">
            <Server class="w-4 h-4" />
          </div>

          <div class="min-w-0">
            <h1 class="text-base font-extrabold tracking-tight flex items-center gap-2 truncate">
              <span class="truncate">{{ activeServerLabel }}</span>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
                {{ t('download.webdav.connected') }}
              </span>
            </h1>
          </div>
        </div>
      </header>

      <!-- Explorer Path, Sort Filter & Search Sub-header -->
      <div
        class="py-3 border-b shrink-0"
        :style="{
          paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
          paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)',
          backgroundColor: 'var(--ev-surface)',
          borderColor: 'var(--ev-border)'
        }"
      >
        <div class="w-full max-w-2xl mx-auto flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2 min-w-0">
          <button
            type="button"
            class="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-colors"
            :style="{ borderColor: 'var(--ev-border)' }"
            :title="t('download.explorer.refreshTooltip')"
            @click="navigateWebDavFolder(currentBrowsePath)"
          >
            <RefreshCw class="w-4 h-4 text-indigo-500" :class="{ 'animate-spin': isWebDavConnecting }" />
            <span class="hidden sm:inline">{{ t('download.explorer.refresh') }}</span>
          </button>
          
          <button
            v-if="currentBrowsePath !== '/'"
            type="button"
            class="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-semibold hover:border-indigo-500 shrink-0 transition-colors"
            :style="{ borderColor: 'var(--ev-border)' }"
            @click="navigateUpFolder"
          >
            <CornerLeftUp class="w-3.5 h-3.5 text-indigo-500" />
            <span>{{ t('download.explorer.up') }}</span>
          </button>

          <span class="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-xs font-bold break-all">
            {{ currentFolderName }}
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-2.5 w-full sm:w-auto justify-between sm:justify-end">
          <span class="text-xs opacity-65 shrink-0">
            {{ t('download.explorer.counts', { folders: folderCount, files: fileCount }) }}
          </span>

          <!-- Sort Filter Buttons (이름 / 날짜 / 용량 + 오름차순·내림차순) -->
          <div class="flex items-center gap-1 p-1 rounded-xl bg-black/5 dark:bg-white/5 shrink-0">
            <button
              v-for="opt in ([
                { key: 'name', label: t('download.explorer.sort.name') },
                { key: 'date', label: t('download.explorer.sort.date') },
                { key: 'size', label: t('download.explorer.sort.size') }
              ] as const)"
              :key="opt.key"
              type="button"
              class="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all"
              :class="
                explorerSortKey === opt.key
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'opacity-70 hover:opacity-100'
              "
              :title="t('download.explorer.sortTooltip', { label: opt.label, order: explorerSortKey === opt.key && explorerSortOrder === 'asc' ? t('library.sort.asc') : t('library.sort.desc') })"
              @click="toggleExplorerSort(opt.key)"
            >
              <span>{{ opt.label }}</span>
              <template v-if="explorerSortKey === opt.key">
                <ArrowUp v-if="explorerSortOrder === 'asc'" class="w-3 h-3" />
                <ArrowDown v-else class="w-3 h-3" />
              </template>
            </button>
          </div>

          <div class="relative w-full sm:w-56">
            <Search class="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
            <input
              v-model="explorerSearchQuery"
              type="text"
              :placeholder="t('download.explorer.searchPlaceholder')"
              class="w-full pl-8 pr-3 py-1.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500"
              :style="{ borderColor: 'var(--ev-border)' }"
            />
          </div>
        </div>
        </div>
      </div>

      <!-- Error Banner inside Explorer -->
      <div
        v-if="webdavError"
        class="pt-4 shrink-0"
        :style="{
          paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
          paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)'
        }"
      >
        <div class="w-full max-w-2xl mx-auto flex items-start gap-2 p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 text-red-500 text-xs">
          <AlertCircle class="w-4 h-4 shrink-0 mt-0.5" />
          <span>{{ webdavError }}</span>
        </div>
      </div>

      <!-- Full-Screen Directory & File List -->
      <main
        class="flex-1 overflow-y-auto pt-4 sm:pt-6"
        :style="{
          paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 2rem)',
          paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
          paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)'
        }"
      >
        <div class="w-full max-w-2xl mx-auto">
          <!-- Loading Indicator -->
          <div
            v-if="isWebDavConnecting"
            class="h-72 flex flex-col items-center justify-center gap-3 opacity-75"
          >
            <Loader2 class="w-8 h-8 animate-spin text-indigo-500" />
            <p class="text-sm font-semibold">{{ t('download.explorer.loading') }}</p>
          </div>

          <!-- Empty Directory State -->
          <div
            v-else-if="filteredWebdavItems.length === 0"
            class="h-72 rounded-3xl border-2 border-dashed flex flex-col items-center justify-center text-center p-6"
            :style="{ borderColor: 'var(--ev-border)' }"
          >
            <Folder class="w-12 h-12 mb-3 opacity-30" />
            <p class="text-sm font-bold mb-1">{{ t('download.explorer.empty') }}</p>
            <p class="text-xs opacity-60 mb-4">
              {{ t('download.explorer.emptyHint') }}
            </p>
            <button
              v-if="currentBrowsePath !== '/'"
              type="button"
              class="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold"
              @click="navigateUpFolder"
            >
              <CornerLeftUp class="w-4 h-4" />
              <span>{{ t('download.explorer.goUp') }}</span>
            </button>
          </div>

          <!-- Items Table / Card List -->
          <div
            v-else
            class="rounded-2xl border overflow-hidden divide-y shadow-xs"
            :style="{
              backgroundColor: 'var(--ev-surface)',
              borderColor: 'var(--ev-border)'
            }"
          >
            <button
              v-for="item in filteredWebdavItems"
              :key="item.path"
              type="button"
              :disabled="downloadingItemPath === item.path"
              class="w-full px-4 sm:px-6 py-3.5 flex items-start sm:items-center gap-3.5 text-left hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-50 transition-colors"
              @click="handleDownloadWebDavItem(item, false)"
            >
              <div
                class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                :class="
                  item.isDirectory
                    ? 'bg-amber-500/15 text-amber-500'
                    : item.format === 'epub'
                      ? 'bg-indigo-500/15 text-indigo-500'
                      : 'bg-emerald-500/15 text-emerald-500'
                "
              >
                <Loader2
                  v-if="downloadingItemPath === item.path"
                  class="w-5 h-5 animate-spin text-indigo-500"
                />
                <Folder v-else-if="item.isDirectory" class="w-5 h-5" />
                <BookOpen v-else-if="item.format === 'epub'" class="w-5 h-5" />
                <FileText v-else class="w-5 h-5" />
              </div>

              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <p class="text-sm font-bold break-all whitespace-normal leading-snug">
                    {{ item.name }}
                  </p>
                  <span
                    v-if="downloadedPaths.has(item.path)"
                    class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0"
                  >
                    <CheckCircle2 class="w-3 h-3" />
                    {{ t('download.explorer.saved') }}
                  </span>
                </div>
                <p
                  v-if="(!item.isDirectory && item.size) || item.lastModified"
                  class="text-xs opacity-60 mt-1 font-mono flex flex-wrap items-center gap-1.5"
                >
                  <span v-if="!item.isDirectory && item.size">{{ formatSize(item.size) }}</span>
                  <span v-if="!item.isDirectory && item.size && item.lastModified">·</span>
                  <span v-if="item.lastModified">{{ formatItemDate(item.lastModified) }}</span>
                </p>
              </div>
            </button>
          </div>
        </div>
      </main>

      <!-- Explorer Toast -->
      <div
        v-if="explorerToast"
        class="fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-medium shadow-xl flex items-center gap-2"
      >
        <CheckCircle2 class="w-4 h-4 text-emerald-400" />
        <span>{{ explorerToast }}</span>
      </div>
    </template>

    <!-- ========================================================================= -->
    <!-- SCREEN 1: FULL-SCREEN DOWNLOAD & WEBDAV CONNECTION SETUP                  -->
    <!-- ========================================================================= -->
    <template v-else>
      <!-- Full-Screen Header -->
      <header
        class="pb-3.5 border-b flex flex-wrap items-center justify-between gap-3 shrink-0"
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
            @click="emit('close')"
          >
            <ArrowLeft class="w-4 h-4" />
          </button>

          <div class="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-sm shadow-indigo-500/20 shrink-0">
            <Download class="w-4 h-4" />
          </div>

          <div>
            <h1 class="text-base font-extrabold tracking-tight">{{ t('download.title') }}</h1>
          </div>
        </div>

        <!-- Mode Switcher Tabs in Header -->
        <div class="flex items-center gap-1 p-1 rounded-xl bg-black/5 dark:bg-white/5">
          <button
            type="button"
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all"
            :class="
              activeTab === 'url'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'opacity-70 hover:opacity-100'
            "
            @click="activeTab = 'url'"
          >
            <Globe class="w-4 h-4" />
            <span>{{ t('download.tab.url') }}</span>
          </button>

          <button
            type="button"
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all"
            :class="
              activeTab === 'webdav'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'opacity-70 hover:opacity-100'
            "
            @click="activeTab = 'webdav'"
          >
            <Server class="w-4 h-4" />
            <span>{{ t('download.tab.webdav') }}</span>
            <span
              v-if="webdavHistory.length > 0"
              class="px-1.5 py-0.2 rounded-full text-[10px] font-mono"
              :class="activeTab === 'webdav' ? 'bg-white/20 text-white' : 'bg-indigo-500/15 text-indigo-500'"
            >
              {{ webdavHistory.length }}
            </span>
          </button>
        </div>
      </header>

      <!-- Full-Screen Main Content -->
      <main
        class="flex-1 overflow-y-auto pt-4 sm:pt-6"
        :style="{
          paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 2rem)',
          paddingLeft: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
          paddingRight: 'calc(env(safe-area-inset-right, 0px) + 1rem)'
        }"
      >
        <!-- TAB 1: URL 다운로드 (Full Screen Layout) -->
        <div v-if="activeTab === 'url'" class="w-full max-w-2xl mx-auto space-y-4 text-sm">
          <div
            class="rounded-2xl border p-4 sm:p-5 shadow-xs"
            :style="{
              backgroundColor: 'var(--ev-surface)',
              borderColor: 'var(--ev-border)'
            }"
          >
            <div class="flex items-center gap-2 mb-3">
              <Globe class="w-4 h-4 text-indigo-500" />
              <h2 class="text-sm font-bold">{{ t('download.url.title') }}</h2>
            </div>

            <form class="space-y-4" @submit.prevent="handleUrlDownload">
              <div>
                <label class="block text-xs font-semibold mb-1.5 opacity-80">
                  {{ t('download.url.label') }}
                </label>
                <input
                  v-model="remoteUrl"
                  type="url"
                  required
                  placeholder="https://example.com/books/novel.epub"
                  class="w-full px-3.5 py-2 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  :style="{ borderColor: 'var(--ev-border)' }"
                />
                <p class="mt-1.5 text-xs opacity-65">
                  {{ t('download.url.hint') }}
                </p>
              </div>

              <!-- Progress bar -->
              <div v-if="isDownloading" class="space-y-1.5">
                <div class="flex items-center justify-between text-xs font-medium">
                  <span class="flex items-center gap-1.5 text-indigo-500">
                    <Loader2 class="w-3.5 h-3.5 animate-spin" />
                    {{ t('download.url.downloading') }}
                  </span>
                  <span class="font-mono">{{ progressPercent }}%</span>
                </div>
                <div class="w-full h-2 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                  <div
                    class="h-full bg-indigo-600 transition-all duration-200"
                    :style="{ width: `${progressPercent}%` }"
                  />
                </div>
              </div>

              <!-- Error Alert -->
              <div
                v-if="errorMessage"
                class="flex items-start gap-2 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-500 text-xs"
              >
                <AlertCircle class="w-4 h-4 shrink-0 mt-0.5" />
                <span>{{ errorMessage }}</span>
              </div>

              <div
                v-if="pendingConsentPrompt && pendingConsentPrompt.source === 'url'"
                class="flex flex-col gap-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-300 text-xs"
              >
                <span>
                  {{
                    pendingConsentPrompt.kind === 'private'
                      ? t('download.consent.private', { origin: pendingConsentPrompt.origin })
                      : describeTlsConsent(pendingConsentPrompt)
                  }}
                </span>
                <div class="flex justify-end">
                  <button
                    type="button"
                    class="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold"
                    @click="approvePendingConsent"
                  >
                    {{ t('sync.consent.trustRetry') }}
                  </button>
                </div>
              </div>

              <div class="flex items-center justify-end gap-2 pt-3 border-t" :style="{ borderColor: 'var(--ev-border)' }">
                <button
                  type="submit"
                  :disabled="isDownloading || !remoteUrl.trim()"
                  class="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold shadow-xs transition-colors"
                >
                  <Download v-if="!isDownloading" class="w-3.5 h-3.5" />
                  <CheckCircle2 v-else class="w-3.5 h-3.5" />
                  <span>{{ t('library.download') }}</span>
                </button>
              </div>
            </form>
          </div>
        </div>

        <!-- TAB 2: WebDAV 연결 설정 및 최근 접속내역 -->
        <div v-else class="w-full max-w-2xl mx-auto space-y-4 text-sm">
          <!-- WebDAV Connection Form -->
          <section
            class="rounded-2xl border p-4 sm:p-5 shadow-xs"
            :style="{
              backgroundColor: 'var(--ev-surface)',
              borderColor: 'var(--ev-border)'
            }"
          >
              <div class="flex items-center gap-2 mb-3">
                <Server class="w-4 h-4 text-indigo-500" />
                <h2 class="text-sm font-bold">{{ t('download.webdav.formTitle') }}</h2>
              </div>

              <form class="space-y-2.5" @submit.prevent="handleConnectWebDav">
                <div>
                  <label class="block text-[11px] font-semibold mb-1 opacity-80">{{ t('download.webdav.urlLabel') }}</label>
                  <input
                    v-model="webdavUrl"
                    type="url"
                    required
                    placeholder="https://example.synology.me"
                    class="w-full px-3 py-1.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    :style="{ borderColor: 'var(--ev-border)' }"
                  />
                </div>

                <div class="grid grid-cols-3 gap-2">
                  <div>
                    <label class="block text-[11px] font-semibold mb-1 opacity-80">{{ t('download.webdav.initialPath') }}</label>
                    <input
                      v-model="webdavPath"
                      type="text"
                      placeholder="/"
                      class="w-full px-3 py-1.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      :style="{ borderColor: 'var(--ev-border)' }"
                    />
                  </div>

                  <div>
                    <label class="block text-[11px] font-semibold mb-1 opacity-80">{{ t('sync.server.username') }}</label>
                    <input
                      v-model="webdavUsername"
                      type="text"
                      autocomplete="username"
                      :placeholder="t('sync.server.username')"
                      class="w-full px-3 py-1.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      :style="{ borderColor: 'var(--ev-border)' }"
                    />
                  </div>

                  <div>
                    <label class="block text-[11px] font-semibold mb-1 opacity-80">{{ t('sync.server.password') }}</label>
                    <input
                      v-model="webdavPassword"
                      type="password"
                      autocomplete="current-password"
                      :placeholder="t('sync.server.password')"
                      class="w-full px-3 py-1.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      :style="{ borderColor: 'var(--ev-border)' }"
                    />
                  </div>
                </div>

                <!-- Credential Persistence Controls -->
                <div class="space-y-1.5 pt-1 text-xs">
                  <label class="flex items-center gap-2 cursor-pointer select-none">
                    <input v-model="rememberPassword" type="checkbox" class="rounded border-gray-400" />
                    <span>
                      {{ t('sync.form.remember') }}
                      <span class="opacity-65">
                        ({{ hasSecureCredentialStore ? t('download.webdav.rememberKeychain') : t('download.webdav.rememberSession') }})
                      </span>
                    </span>
                  </label>
                  <label
                    v-if="rememberPassword && !hasSecureCredentialStore"
                    class="flex items-start gap-2 p-2 rounded-lg bg-amber-500/10 border border-amber-500/25 cursor-pointer select-none text-[11px]"
                  >
                    <input v-model="webStorageConsent" type="checkbox" class="mt-0.5 rounded border-gray-400" />
                    <span>
                      {{ t('sync.form.webConsent') }}
                    </span>
                  </label>
                </div>

                <!-- Alerts -->
                <div
                  v-if="webdavError"
                  class="flex items-start gap-2 p-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-red-500 text-xs"
                >
                  <AlertCircle class="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{{ webdavError }}</span>
                </div>

                <div
                  v-if="pendingConsentPrompt && pendingConsentPrompt.source === 'webdav'"
                  class="flex flex-col gap-2 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-300 text-xs"
                >
                  <span>
                    {{
                      pendingConsentPrompt.kind === 'private'
                        ? t('download.consent.nas', { origin: pendingConsentPrompt.origin })
                        : describeTlsConsent(pendingConsentPrompt)
                    }}
                  </span>
                  <div class="flex justify-end">
                    <button
                      type="button"
                      class="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold"
                      @click="approvePendingConsent"
                    >
                      {{ t('download.consent.trustReconnect') }}
                    </button>
                  </div>
                </div>

                <div
                  v-if="webdavSuccessMsg"
                  class="flex items-center gap-2 p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 text-xs"
                >
                  <CheckCircle2 class="w-4 h-4 shrink-0" />
                  <span>{{ webdavSuccessMsg }}</span>
                </div>

                <div class="flex flex-wrap items-center justify-end gap-2 pt-2.5 border-t" :style="{ borderColor: 'var(--ev-border)' }">
                  <button
                    type="submit"
                    :disabled="isWebDavConnecting || !webdavUrl.trim()"
                    class="flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold shadow-xs transition-colors"
                  >
                    <Loader2 v-if="isWebDavConnecting" class="w-3.5 h-3.5 animate-spin" />
                    <Server v-else class="w-3.5 h-3.5" />
                    <span>{{ t('download.webdav.connect') }}</span>
                  </button>
                </div>
              </form>
          </section>

          <!-- Recent WebDAV Connections History -->
          <section
            class="rounded-2xl border p-4 sm:p-5 shadow-xs flex flex-col"
            :style="{
              backgroundColor: 'var(--ev-surface)',
              borderColor: 'var(--ev-border)'
            }"
          >
              <div class="flex items-center justify-between mb-2.5">
                <div class="flex items-center gap-2">
                  <Clock class="w-4 h-4 text-indigo-500" />
                  <h2 class="text-sm font-bold">{{ t('download.recent.title', { count: webdavHistory.length }) }}</h2>
                </div>
              </div>

              <div
                v-if="webdavHistory.length === 0"
                class="flex-1 min-h-40 rounded-xl border border-dashed flex flex-col items-center justify-center p-4 text-center text-xs opacity-60"
                :style="{ borderColor: 'var(--ev-border)' }"
              >
                <Server class="w-7 h-7 mb-1.5 opacity-40" />
                <p>{{ t('download.recent.empty') }}</p>
                <p class="mt-0.5">{{ t('download.recent.emptyHint') }}</p>
              </div>

              <div v-else class="space-y-2 overflow-y-auto max-h-[75vh] pr-1">
                <div
                  v-for="conn in webdavHistory"
                  :key="conn.id"
                  class="group rounded-xl border p-2.5 sm:p-3 flex items-center justify-between gap-2.5 hover:border-indigo-500/60 transition-all cursor-pointer"
                  :style="{ borderColor: 'var(--ev-border)' }"
                  @click="selectRecentConnection(conn, false)"
                >
                  <div class="min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-2 mb-0.5">
                      <span class="text-xs font-bold break-all font-mono">{{ conn.url }}</span>
                      <span
                        v-if="conn.username"
                        class="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-indigo-500/10 text-indigo-500 shrink-0"
                      >
                        {{ conn.username }}
                      </span>
                    </div>
                    <p class="text-[10px] opacity-55">
                      {{ t('download.recent.path', { path: conn.initialPath || '/' }) }} · {{ formatDate(conn.lastConnectedAt) }}
                    </p>
                  </div>

                  <div class="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      :disabled="isWebDavConnecting"
                      class="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold transition-colors"
                      @click.stop="selectRecentConnection(conn, true)"
                    >
                      {{ t('download.recent.connect') }}
                    </button>
                    <button
                      type="button"
                      class="p-1.5 rounded-lg opacity-60 hover:opacity-100 hover:bg-red-500/10 hover:text-red-500 transition-colors"
                      :title="t('download.recent.delete')"
                      @click.stop="handleDeleteRecentConnection(conn.id)"
                    >
                      <Trash2 class="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
          </section>
        </div>
      </main>
    </template>
  </div>
</template>
