<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useBookStore } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'
import { DEFAULT_WEBDAV_SYNC_FOLDER, MAX_BOOK_UPLOAD_BYTES } from '@/services/sync/webdavSync'
import { getSyncWebDavPassword } from '@/services/sync/syncAccount'
import { transferKindLabel, type TransferKind } from '@/services/sync/transferQueue'
import { getPlatformCapabilities } from '@/services/platform'
import {
  describeTlsConsent,
  grantHostConsent,
  RemoteFetchConsentError
} from '@/services/network/remoteFetch'
import {
  ArrowLeft,
  RefreshCw,
  Cloud,
  Download,
  Upload,
  Check,
  HardDrive,
  Smartphone,
  Pencil,
  Unlink,
  Eye,
  EyeOff,
  ChevronRight,
  Trash2
} from 'lucide-vue-next'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const bookStore = useBookStore()
const settingsStore = useSettingsStore()

const syncSnapshotJson = ref('')
const feedbackMsg = ref('')
const errorMsg = ref('')
const copied = ref(false)

// ---- Sync WebDAV account (separate from the download WebDAV connections) ----------------------

const hasSecureCredentialStore = ref(false)
/** Whether a password for the sync account is available right now (keychain, browser or session). */
const hasStoredPassword = ref(false)
const isEditing = ref(false)
const isSaving = ref(false)
const confirmDisconnect = ref(false)
const showPassword = ref(false)
const form = ref({
  url: '',
  username: '',
  password: '',
  folder: DEFAULT_WEBDAV_SYNC_FOLDER,
  rememberPassword: true,
  webStorageConsent: false
})
const formError = ref('')

const syncAccount = computed(() => {
  const s = settingsStore.settings
  if (!s.syncWebDavUrl) return null
  return {
    url: s.syncWebDavUrl,
    username: s.syncWebDavUsername ?? '',
    folder: s.syncWebDavFolder || DEFAULT_WEBDAV_SYNC_FOLDER,
    rememberPassword: s.syncWebDavRememberPassword !== false
  }
})

const showForm = computed(() => isEditing.value || !syncAccount.value)
const passwordMissing = computed(
  () => Boolean(syncAccount.value?.username) && !hasStoredPassword.value
)

async function refreshPasswordState() {
  try {
    hasStoredPassword.value = Boolean(await getSyncWebDavPassword())
  } catch {
    hasStoredPassword.value = false
  }
}

function startEditing() {
  const account = syncAccount.value
  form.value = {
    url: account?.url ?? '',
    username: account?.username ?? '',
    password: '',
    folder: account?.folder ?? (settingsStore.settings.syncWebDavFolder || DEFAULT_WEBDAV_SYNC_FOLDER),
    rememberPassword: account ? account.rememberPassword : true,
    // A remembered web password means consent was already given; do not ask again on every edit.
    webStorageConsent: Boolean(account?.rememberPassword && !hasSecureCredentialStore.value)
  }
  formError.value = ''
  showPassword.value = false
  confirmDisconnect.value = false
  isEditing.value = true
}

function cancelEditing() {
  isEditing.value = false
  formError.value = ''
  form.value.password = ''
}

async function handleSaveAccount() {
  formError.value = ''
  const f = form.value
  if (!f.url.trim()) {
    formError.value = 'WebDAV 서버 주소를 입력해 주세요.'
    return
  }
  const isNewAccount = !syncAccount.value
  if (f.username.trim() && !f.password && (isNewAccount || !hasStoredPassword.value)) {
    formError.value = '비밀번호를 입력해 주세요.'
    return
  }
  if (f.rememberPassword && !hasSecureCredentialStore.value && !f.webStorageConsent) {
    formError.value = '웹 환경에서 비밀번호를 기억하려면 브라우저 저장소 안내에 동의해 주세요.'
    return
  }
  isSaving.value = true
  try {
    await bookStore.saveSyncWebDavAccount({
      url: f.url,
      username: f.username,
      password: f.password,
      folder: f.folder,
      rememberPassword: f.rememberPassword,
      webStorageConsent: f.webStorageConsent
    })
  } catch (err: unknown) {
    formError.value = err instanceof Error ? err.message : '동기화 서버를 저장하지 못했습니다.'
    return
  } finally {
    isSaving.value = false
  }
  form.value.password = ''
  isEditing.value = false
  await refreshPasswordState()
  // Sync right away so a wrong address or password shows up now.
  await handleRunSync()
}

async function handleDisconnect() {
  if (!confirmDisconnect.value) {
    confirmDisconnect.value = true
    return
  }
  confirmDisconnect.value = false
  await bookStore.disconnectSyncWebDav()
  await refreshPasswordState()
  startEditing() // a blank form for registering again
  feedbackMsg.value = '동기화 서버 연결을 해제했습니다. 이 기기의 서재와 읽기 위치는 그대로 남습니다.'
  errorMsg.value = ''
  pendingConsentPrompt.value = null
}

watch(
  () => props.open,
  async (isOpen) => {
    if (!isOpen) return
    isEditing.value = false
    confirmDisconnect.value = false
    formError.value = ''
    try {
      hasSecureCredentialStore.value = (await getPlatformCapabilities()).hasSecureCredentialStore
    } catch {
      hasSecureCredentialStore.value = false
    }
    await refreshPasswordState()
    if (!syncAccount.value) startEditing()
    await bookStore.refreshRemoteOnlyFromCache()
    // Opening this screen is a sync: the list of books read elsewhere is always current
    // without pressing "지금 동기화" (errors and approval requests show as for a manual sync).
    if (syncAccount.value && !passwordMissing.value) void handleRunSync()
  },
  { immediate: true }
)

function formatTime(ms: number): string {
  if (!ms) return '-'
  return new Date(ms).toLocaleString('ko-KR', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

const pendingConsentPrompt = ref<{
  kind: 'private' | 'tls'
  url: string
  origin: string
  fingerprint?: string
  certChanged?: boolean
} | null>(null)

async function approveSyncConsent() {
  const prompt = pendingConsentPrompt.value
  if (!prompt) return
  pendingConsentPrompt.value = null
  await grantHostConsent(prompt.url, {
    allowPrivateNetwork: prompt.kind === 'private' ? true : undefined,
    allowSelfSignedTls: prompt.kind === 'tls' ? true : undefined
  })
  await handleRunSync()
}

async function handleRunSync() {
  feedbackMsg.value = ''
  errorMsg.value = ''
  pendingConsentPrompt.value = null
  try {
    const res = await bookStore.syncNow()
    feedbackMsg.value = res.message
  } catch (err: unknown) {
    if (
      err instanceof RemoteFetchConsentError &&
      (err.code === 'PRIVATE_NETWORK_CONFIRM_REQUIRED' ||
        err.code === 'SELF_SIGNED_TLS_CONFIRM_REQUIRED')
    ) {
      pendingConsentPrompt.value = {
        kind: err.code === 'PRIVATE_NETWORK_CONFIRM_REQUIRED' ? 'private' : 'tls',
        // Consent is granted for the sync WebDAV server's host.
        url: syncAccount.value?.url ?? '',
        origin: err.origin,
        fingerprint: err.certFingerprint,
        certChanged: err.certChanged
      }
    }
    errorMsg.value = err instanceof Error ? err.message : '동기화 중 오류가 발생했습니다.'
  }
}

// ---- Books read on other devices: download into this library ----------------------------------

const remoteDownloadMsg = ref('')
const remoteDownloadError = ref('')
/** syncKeys ticked in the "read on other devices" list. */
const selectedKeys = ref<string[]>([])

const downloadableBooks = computed(() => bookStore.remoteOnlyBooks.filter((item) => item.fileOnServer))
/** Ticked books whose file is on the server (only these can be downloaded). */
const selectedDownloadable = computed(() =>
  downloadableBooks.value.filter((item) => selectedKeys.value.includes(item.info.syncKey))
)
const allSelected = computed(
  () =>
    bookStore.remoteOnlyBooks.length > 0 &&
    bookStore.remoteOnlyBooks.every((item) => selectedKeys.value.includes(item.info.syncKey))
)
const confirmDeleteEverywhere = ref(false)
const isDeletingEverywhere = ref(false)

// Drop ticks for books that left the list (downloaded, or gone after a sync).
watch(
  () => bookStore.remoteOnlyBooks,
  (list) => {
    const available = new Set(list.map((i) => i.info.syncKey))
    selectedKeys.value = selectedKeys.value.filter((key) => available.has(key))
  }
)

function toggleSelectAll() {
  selectedKeys.value = allSelected.value ? [] : bookStore.remoteOnlyBooks.map((item) => item.info.syncKey)
  confirmDeleteEverywhere.value = false
}

// Changing the selection cancels a half-confirmed delete.
watch(selectedKeys, () => {
  confirmDeleteEverywhere.value = false
})

/**
 * Deletes the ticked books on every device (two presses): other devices remove them from their
 * library on their next sync, and their files are deleted from the sync folder on the server.
 */
async function handleDeleteSelectedEverywhere() {
  if (selectedKeys.value.length === 0 || isDeletingEverywhere.value) return
  if (!confirmDeleteEverywhere.value) {
    confirmDeleteEverywhere.value = true
    return
  }
  confirmDeleteEverywhere.value = false
  remoteDownloadMsg.value = ''
  remoteDownloadError.value = ''
  const keys = [...selectedKeys.value]
  isDeletingEverywhere.value = true
  try {
    await bookStore.deleteRemoteBooksEverywhere(keys)
    remoteDownloadMsg.value =
      `${keys.length}권을 모든 기기에서 삭제하도록 기록했습니다. ` +
      '다른 기기의 서재와 서버의 책 파일에서는 다음 동기화 때 삭제됩니다.'
  } catch (err: unknown) {
    remoteDownloadError.value = err instanceof Error ? err.message : '삭제하지 못했습니다.'
  } finally {
    isDeletingEverywhere.value = false
  }
}

/** syncKey → "waiting" / "running" for books whose download is queued. */
const queuedDownloads = computed(() => {
  const map = new Map<string, 'waiting' | 'running'>()
  const t = bookStore.transfers
  for (const job of t.jobs) if (job.kind === 'download') map.set(job.key, 'waiting')
  if (t.current?.kind === 'download') map.set(t.current.key, 'running')
  return map
})

/** Queues the ticked books with a file on the server; the background queue downloads them in order. */
async function handleDownloadSelected() {
  remoteDownloadMsg.value = ''
  remoteDownloadError.value = ''
  // Keep the list order, not the order the boxes were ticked in.
  const keys = selectedDownloadable.value
    .map((i) => i.info.syncKey)
    .filter((key) => !queuedDownloads.value.has(key))
  if (keys.length === 0) return
  const added = await bookStore.queueDownloads(keys)
  selectedKeys.value = selectedKeys.value.filter((key) => !keys.includes(key))
  remoteDownloadMsg.value =
    `${added}권을 받기 대기열에 넣었습니다. 백그라운드에서 한 권씩 차례로 받아 서재에 추가합니다.`
}

// ---- Background transfer queue (status) --------------------------------------------------------

const transferWaiting = computed(() => bookStore.transfers.jobs.filter((j) => j.id !== bookStore.transfers.current?.id))
const showTransferPanel = computed(
  () =>
    bookStore.transfers.jobs.length > 0 ||
    bookStore.transfers.current !== null ||
    bookStore.transfers.history.length > 0
)
const transferPaused = computed(() => bookStore.transfers.pausedUntil > Date.now() && !bookStore.transfers.current)

function transferVerb(kind: TransferKind): string {
  return kind === 'upload' ? '올리는 중' : kind === 'download' ? '받는 중' : '서버에서 삭제하는 중'
}

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

// Snapshot messages are shown next to the snapshot section, not at the top of the screen.
const snapshotMsg = ref('')
const snapshotError = ref('')
const isImporting = ref(false)

async function handleExportJson() {
  snapshotMsg.value = ''
  snapshotError.value = ''
  try {
    syncSnapshotJson.value = await bookStore.exportSyncSnapshot()
  } catch (err: unknown) {
    snapshotError.value = err instanceof Error ? err.message : '스냅샷을 만들지 못했습니다.'
    return
  }
  let clipboardOk = false
  try {
    await navigator.clipboard.writeText(syncSnapshotJson.value)
    clipboardOk = true
    copied.value = true
    setTimeout(() => {
      copied.value = false
    }, 2000)
  } catch {
    // Clipboard permission denied: the text stays in the box to copy by hand.
  }
  snapshotMsg.value = clipboardOk
    ? '스냅샷을 만들어 클립보드에 복사했습니다. 다른 기기의 이 칸에 붙여넣고 "가져와서 병합"을 누르세요.'
    : '스냅샷을 만들었습니다. 아래 텍스트를 직접 복사해 다른 기기에 붙여넣으세요.'
}

async function handleImportJson() {
  snapshotMsg.value = ''
  snapshotError.value = ''
  if (!syncSnapshotJson.value.trim()) {
    snapshotError.value = '가져올 스냅샷이 없습니다. 다른 기기에서 "내보내기"한 텍스트를 위 칸에 붙여넣어 주세요.'
    return
  }
  isImporting.value = true
  try {
    const res = await bookStore.importSyncSnapshot(syncSnapshotJson.value)
    const parts = [`읽은 위치 ${res.updatedCount}권 갱신`]
    if (res.bookmarkCount > 0) parts.push(`책갈피 ${res.bookmarkCount}개 추가`)
    if (res.missingBooks > 0) parts.push(`이 기기 서재에 없는 책 ${res.missingBooks}권은 건너뜀`)
    snapshotMsg.value =
      res.updatedCount === 0 && res.bookmarkCount === 0
        ? `병합했지만 바뀐 내용이 없습니다 (이 기기의 기록이 같거나 더 최신입니다${
            res.missingBooks > 0 ? ` · 서재에 없는 책 ${res.missingBooks}권` : ''
          }).`
        : `병합했습니다: ${parts.join(' · ')}.`
  } catch (err: unknown) {
    snapshotError.value = err instanceof Error ? err.message : '스냅샷을 가져오지 못했습니다.'
  } finally {
    isImporting.value = false
  }
}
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
          title="서재로 돌아가기"
          aria-label="닫기"
          @click="emit('close')"
        >
          <ArrowLeft class="w-4 h-4" />
        </button>

        <div class="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-sm shadow-indigo-500/20 shrink-0">
          <Cloud class="w-4 h-4" />
        </div>

        <h2 class="text-base font-extrabold tracking-tight truncate">
          동기화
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
        <!-- WebDAV Sync Section -->
        <section
          class="rounded-2xl border p-4 sm:p-5 space-y-4 shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <div>
            <h3 class="flex items-center gap-1.5 text-xs font-semibold">
              <HardDrive class="w-3.5 h-3.5 text-indigo-500" />
              <span>동기화용 WebDAV 서버</span>
            </h3>
            <p class="mt-1 text-[11px] opacity-60 leading-relaxed">
              NAS·Nextcloud 같은 내 WebDAV 저장소를 거쳐 여러 기기의 읽던 위치와 책갈피를 맞춥니다.
              책 다운로드용 WebDAV 연결과는 따로 관리하며, 동기화 서버는 하나만 등록합니다.
            </p>
          </div>

          <!-- Registered account -->
          <div
            v-if="!showForm && syncAccount"
            data-testid="sync-webdav-summary"
            class="p-3 rounded-xl border text-xs space-y-1.5"
            :style="{ borderColor: 'var(--ev-border)' }"
          >
            <dl class="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1">
              <dt class="opacity-60">서버</dt>
              <dd class="font-medium break-all select-text" data-testid="sync-webdav-summary-url">{{ syncAccount.url }}</dd>
              <dt class="opacity-60">아이디</dt>
              <dd class="break-all">{{ syncAccount.username || '(없음)' }}</dd>
              <dt class="opacity-60">폴더</dt>
              <dd class="break-all">{{ syncAccount.folder }}</dd>
              <dt class="opacity-60">비밀번호</dt>
              <dd>
                <template v-if="!syncAccount.username">사용 안 함</template>
                <span v-else-if="passwordMissing" class="text-amber-600 font-medium">없음</span>
                <template v-else-if="syncAccount.rememberPassword">
                  저장됨 ({{ hasSecureCredentialStore ? 'OS 키체인' : '브라우저 저장소' }})
                </template>
                <template v-else>앱 실행 중에만 기억</template>
              </dd>
            </dl>
            <p
              v-if="passwordMissing"
              data-testid="sync-webdav-password-hint"
              class="text-[11px] text-amber-600 leading-relaxed"
            >
              비밀번호가 없어 동기화할 수 없습니다. "수정"을 눌러 비밀번호를 다시 입력해 주세요.
            </p>
            <p
              v-else-if="syncAccount.username && !syncAccount.rememberPassword"
              class="text-[11px] text-amber-600 leading-relaxed"
            >
              비밀번호를 기억하지 않으므로 앱을 다시 시작하면 자동 동기화가 멈춥니다.
            </p>
            <div class="flex flex-wrap justify-end gap-1.5 pt-1">
              <button
                type="button"
                data-testid="sync-webdav-edit"
                class="flex items-center gap-1 px-3 py-1.5 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-colors"
                :style="{ borderColor: 'var(--ev-border)' }"
                @click="startEditing"
              >
                <Pencil class="w-3.5 h-3.5" />
                <span>수정</span>
              </button>
              <button
                type="button"
                data-testid="sync-webdav-disconnect"
                class="flex items-center gap-1 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors"
                :class="confirmDisconnect ? 'border-rose-500 bg-rose-500 text-white' : 'hover:border-rose-500'"
                :style="confirmDisconnect ? undefined : { borderColor: 'var(--ev-border)' }"
                @click="handleDisconnect"
              >
                <Unlink class="w-3.5 h-3.5" />
                <span>{{ confirmDisconnect ? '한 번 더 누르면 해제' : '연결 해제' }}</span>
              </button>
            </div>
          </div>

          <!-- Register / edit form -->
          <form
            v-if="showForm"
            data-testid="sync-webdav-form"
            class="space-y-3"
            autocomplete="off"
            @submit.prevent="handleSaveAccount"
          >
            <div>
              <label class="block text-xs font-semibold mb-1.5 opacity-80" for="sync-webdav-url">서버 주소</label>
              <input
                id="sync-webdav-url"
                v-model="form.url"
                data-testid="sync-webdav-url"
                type="url"
                inputmode="url"
                autocapitalize="off"
                spellcheck="false"
                placeholder="https://nas.example.com/webdav"
                class="w-full px-3 py-2.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500 select-text"
                :style="{ borderColor: 'var(--ev-border)' }"
              />
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class="block text-xs font-semibold mb-1.5 opacity-80" for="sync-webdav-username">아이디</label>
                <input
                  id="sync-webdav-username"
                  v-model="form.username"
                  data-testid="sync-webdav-username"
                  type="text"
                  autocapitalize="off"
                  spellcheck="false"
                  autocomplete="off"
                  placeholder="인증이 없으면 비워 두기"
                  class="w-full px-3 py-2.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500 select-text"
                  :style="{ borderColor: 'var(--ev-border)' }"
                />
              </div>
              <div>
                <label class="block text-xs font-semibold mb-1.5 opacity-80" for="sync-webdav-password">비밀번호</label>
                <div class="relative">
                  <input
                    id="sync-webdav-password"
                    v-model="form.password"
                    data-testid="sync-webdav-password"
                    :type="showPassword ? 'text' : 'password'"
                    autocomplete="new-password"
                    :placeholder="syncAccount && hasStoredPassword ? '바꾸지 않으려면 비워 두기' : ''"
                    class="ev-no-native-reveal w-full pl-3 pr-9 py-2.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500 select-text"
                    :style="{ borderColor: 'var(--ev-border)' }"
                  />
                  <button
                    type="button"
                    class="absolute inset-y-0 right-0 px-2.5 flex items-center opacity-60 hover:opacity-100"
                    :aria-label="showPassword ? '비밀번호 숨기기' : '비밀번호 보기'"
                    @click="showPassword = !showPassword"
                  >
                    <EyeOff v-if="showPassword" class="w-3.5 h-3.5" />
                    <Eye v-else class="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
            <div>
              <label class="block text-xs font-semibold mb-1.5 opacity-80" for="sync-webdav-folder">동기화 폴더</label>
              <input
                id="sync-webdav-folder"
                v-model="form.folder"
                data-testid="sync-webdav-folder"
                type="text"
                autocapitalize="off"
                spellcheck="false"
                :placeholder="DEFAULT_WEBDAV_SYNC_FOLDER"
                class="w-full px-3 py-2.5 rounded-xl border text-xs bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500 select-text"
                :style="{ borderColor: 'var(--ev-border)' }"
              />
              <p class="mt-1.5 text-[11px] opacity-60 leading-relaxed">
                모든 기기에서 같은 서버·폴더를 지정하세요. 기기마다
                <code>{{ form.folder || DEFAULT_WEBDAV_SYNC_FOLDER }}/sync-v2/devices/&lt;기기ID&gt;.json</code>
                파일 하나에 읽기 위치(목차 위치 포함)·책갈피·읽는 책 정보를 저장하고, 다른 기기의 파일을 읽어
                최신 위치를 합칩니다. 책은 파일 내용(SHA-256)으로 맞추므로 파일 이름이 달라도 됩니다.
              </p>
              <p class="mt-1 text-[11px] opacity-60 leading-relaxed">
                Synology 같은 NAS는 서버 최상위에 폴더를 만들 수 없으니 이미 있는 공유 폴더 안을 지정하세요
                (예: <code>/home/easyviewer</code>, <code>/&lt;공유폴더&gt;/easyviewer</code>).
              </p>
            </div>
            <div class="space-y-1.5 text-xs">
              <label class="flex items-center gap-2 cursor-pointer select-none">
                <input
                  v-model="form.rememberPassword"
                  data-testid="sync-webdav-remember"
                  type="checkbox"
                  class="w-4 h-4 accent-indigo-600"
                />
                <span>
                  비밀번호 기억
                  <span class="opacity-65">
                    ({{ hasSecureCredentialStore ? 'OS 키체인에 안전하게 저장' : '브라우저 저장소에 저장' }} · 자동 동기화에 필요)
                  </span>
                </span>
              </label>
              <label
                v-if="form.rememberPassword && !hasSecureCredentialStore"
                class="flex items-start gap-2 p-2 rounded-lg bg-amber-500/10 border border-amber-500/25 cursor-pointer select-none text-[11px]"
              >
                <input
                  v-model="form.webStorageConsent"
                  data-testid="sync-webdav-consent"
                  type="checkbox"
                  class="mt-0.5 rounded border-gray-400"
                />
                <span>
                  웹 브라우저에서는 OS 키체인을 쓸 수 없어 비밀번호가 브라우저 로컬 저장소(IndexedDB)에 보관됩니다.
                  개인 기기에서만 사용함을 확인하고 동의합니다.
                </span>
              </label>
            </div>
            <div
              v-if="formError"
              data-testid="sync-webdav-form-error"
              class="p-2.5 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs font-medium"
            >
              {{ formError }}
            </div>
            <div class="flex justify-end gap-1.5">
              <button
                v-if="syncAccount"
                type="button"
                data-testid="sync-webdav-cancel"
                class="px-4 py-2.5 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-colors"
                :style="{ borderColor: 'var(--ev-border)' }"
                @click="cancelEditing"
              >
                취소
              </button>
              <button
                type="submit"
                data-testid="sync-webdav-save"
                :disabled="isSaving || bookStore.isSyncing"
                class="flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white text-xs font-semibold transition-colors"
              >
                <Check class="w-3.5 h-3.5" />
                <span>{{ syncAccount ? '저장하고 동기화' : '등록하고 동기화' }}</span>
              </button>
            </div>
          </form>

          <div
            v-if="syncAccount && !showForm"
            class="flex flex-col sm:flex-row sm:items-center justify-between gap-2"
          >
            <label class="flex items-center gap-2 text-xs font-medium cursor-pointer">
              <input
                v-model="settingsStore.settings.autoSync"
                type="checkbox"
                data-testid="sync-auto-toggle"
                class="w-4 h-4 accent-indigo-600"
              />
              <span>자동 동기화 (앱 시작·읽기 위치 변경 30초 후·앱 전환 시)</span>
            </label>
            <button
              type="button"
              data-testid="run-sync-btn"
              :disabled="bookStore.isSyncing"
              class="flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white text-xs font-semibold shrink-0 transition-colors"
              @click="handleRunSync"
            >
              <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': bookStore.isSyncing }" />
              <span>지금 동기화</span>
            </button>
          </div>
          <!-- Background auto-sync errors are not repeated here: opening this screen syncs again and
               shows the current error in the banner below. -->
          <p v-if="bookStore.lastSyncTime" class="text-[11px] opacity-60">
            마지막 동기화: {{ formatTime(bookStore.lastSyncTime) }}
          </p>

          <!-- Background book-file transfers (one at a time, in order) -->
          <div
            v-if="syncAccount && !showForm && showTransferPanel"
            data-testid="transfer-panel"
            class="p-3 rounded-xl border text-xs space-y-1.5"
            :style="{ borderColor: 'var(--ev-border)' }"
          >
            <div class="font-semibold opacity-80">책 파일 전송 (백그라운드에서 한 개씩 차례로)</div>
            <div v-if="bookStore.transfers.current" data-testid="transfer-current" class="flex items-center gap-1.5 min-w-0">
              <RefreshCw class="w-3.5 h-3.5 shrink-0 animate-spin text-indigo-500" />
              <span class="truncate">{{ transferVerb(bookStore.transfers.current.kind) }}: {{ bookStore.transfers.current.title }}</span>
            </div>
            <div v-if="transferWaiting.length > 0" data-testid="transfer-waiting" class="opacity-70">
              대기 {{ transferWaiting.length }}개
              <template v-if="transferWaiting.length <= 3">
                — {{ transferWaiting.map((j) => `${j.title} (${transferKindLabel(j.kind)})`).join(', ') }}
              </template>
            </div>
            <div
              v-if="transferPaused"
              data-testid="transfer-paused"
              class="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-amber-500/10 border border-amber-500/25"
            >
              <span class="leading-relaxed">
                오류로 잠시 멈춤 — {{ formatClock(bookStore.transfers.pausedUntil) }}에 다시 시도합니다.
                <span class="opacity-70">({{ bookStore.transfers.lastError }})</span>
              </span>
              <button
                type="button"
                data-testid="transfer-retry"
                class="px-2.5 py-1 rounded-lg border text-[11px] font-semibold hover:border-indigo-500"
                :style="{ borderColor: 'var(--ev-border)' }"
                @click="bookStore.retryTransfersNow()"
              >
                지금 다시 시도
              </button>
            </div>
            <ul v-if="bookStore.transfers.history.length > 0" data-testid="transfer-history" class="space-y-0.5 opacity-70">
              <li v-for="event in bookStore.transfers.history.slice(0, 4)" :key="`${event.at}-${event.title}`" class="truncate">
                <span :class="event.ok ? 'text-emerald-500' : 'text-rose-500'">{{ event.ok ? '✓' : '✕' }}</span>
                {{ event.title }} — {{ event.message }}
              </li>
            </ul>
          </div>


          <div
            v-if="pendingConsentPrompt"
            data-testid="sync-consent-banner"
            class="flex flex-col gap-2 p-3 rounded-xl border text-xs"
            :style="{
              backgroundColor: 'var(--ev-surface)',
              borderColor: 'var(--ev-border)',
              color: 'var(--ev-text)'
            }"
          >
            <span>
              {{
                pendingConsentPrompt.kind === 'private'
                  ? `사설 네트워크(${pendingConsentPrompt.origin}) 동기화 서버 연결을 신뢰하고 허용하시겠습니까?`
                  : describeTlsConsent(pendingConsentPrompt)
              }}
            </span>
            <div class="flex justify-end">
              <button
                type="button"
                data-testid="approve-sync-consent-btn"
                class="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold"
                @click="approveSyncConsent"
              >
                신뢰하고 다시 시도
              </button>
            </div>
          </div>

          <div
            v-if="errorMsg"
            data-testid="sync-error-banner"
            class="p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs font-medium"
            :style="{ color: 'var(--ev-text)' }"
          >
            {{ errorMsg }}
          </div>

          <div
            v-if="feedbackMsg"
            class="p-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 text-xs font-medium"
            :style="{ color: 'var(--ev-text)' }"
          >
            {{ feedbackMsg }}
          </div>
        </section>

        <!-- WebDAV: devices & books read elsewhere -->
        <section
          v-if="bookStore.syncDevices.length > 0 || bookStore.remoteOnlyBooks.length > 0"
          data-testid="sync-webdav-overview"
          class="rounded-2xl border p-4 sm:p-5 space-y-4 shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <div v-if="bookStore.syncDevices.length > 0">
            <h3 class="text-xs font-semibold opacity-80 mb-2">동기화된 기기</h3>
            <ul class="space-y-1.5">
              <li
                v-for="device in bookStore.syncDevices"
                :key="device.deviceId"
                class="flex items-center justify-between gap-2 text-xs"
              >
                <span class="flex items-center gap-1.5 min-w-0">
                  <Smartphone class="w-3.5 h-3.5 shrink-0 opacity-70" />
                  <span class="truncate">{{ device.deviceLabel }}</span>
                  <span v-if="device.isThisDevice" class="text-[10px] px-1.5 py-0.5 rounded-md bg-indigo-500/15 text-indigo-500 font-semibold shrink-0">이 기기</span>
                </span>
                <span class="opacity-60 shrink-0">{{ formatTime(device.updatedAt) }}</span>
              </li>
            </ul>
          </div>

          <div v-if="bookStore.remoteOnlyBooks.length > 0">
            <h3 class="text-xs font-semibold opacity-80 mb-1">다른 기기에서 읽는 중 (이 기기에 없는 책)</h3>
            <p class="text-[11px] opacity-60 mb-2 leading-relaxed">
              받을 책을 골라 "선택한 책 받기"를 누르면 서재에 추가되고, 다른 기기에서 읽던 위치부터 바로
              이어 읽습니다. 필요 없는 책(예: 편수가 적은 옛 버전)은 "모든 기기에서 삭제"로 한 번에 지울 수
              있습니다.
            </p>
            <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
              <label class="flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
                <input
                  type="checkbox"
                  data-testid="remote-book-select-all"
                  class="w-4 h-4 accent-indigo-600"
                  :checked="allSelected"
                  @change="toggleSelectAll"
                />
                <span>전체 선택 ({{ bookStore.remoteOnlyBooks.length }}권)</span>
              </label>
              <div class="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="remote-book-delete-everywhere"
                :disabled="selectedKeys.length === 0 || isDeletingEverywhere"
                class="flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border text-xs font-semibold disabled:opacity-50 transition-colors"
                :class="confirmDeleteEverywhere ? 'border-rose-500 bg-rose-500 text-white' : 'hover:border-rose-500'"
                :style="confirmDeleteEverywhere ? undefined : { borderColor: 'var(--ev-border)' }"
                @click="handleDeleteSelectedEverywhere"
              >
                <Trash2 class="w-3.5 h-3.5" />
                <span>
                  {{
                    confirmDeleteEverywhere
                      ? `한 번 더 누르면 ${selectedKeys.length}권 삭제`
                      : `모든 기기에서 삭제 (${selectedKeys.length})`
                  }}
                </span>
              </button>
              <button
                type="button"
                data-testid="remote-book-download-selected"
                :disabled="selectedDownloadable.length === 0"
                class="flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold transition-colors"
                @click="handleDownloadSelected"
              >
                <Download class="w-3.5 h-3.5" />
                <span>선택한 {{ selectedDownloadable.length }}권 받기</span>
              </button>
              </div>
            </div>
            <p v-if="confirmDeleteEverywhere" class="mb-2 text-[11px] text-rose-500 leading-relaxed">
              선택한 책이 이 책을 가진 모든 기기의 서재에서 다음 동기화 때 삭제되고, 동기화 서버(NAS)의 책
              파일도 삭제됩니다. 되돌릴 수 없습니다.
            </p>
            <ul class="space-y-2" data-testid="sync-remote-only-list">
              <li
                v-for="item in bookStore.remoteOnlyBooks"
                :key="item.info.syncKey"
                class="p-2.5 rounded-xl border text-xs"
                :style="{ borderColor: 'var(--ev-border)' }"
              >
                <label
                  class="flex items-start gap-2 cursor-pointer"
                >
                <input
                  v-model="selectedKeys"
                  type="checkbox"
                  data-testid="remote-book-select"
                  :value="item.info.syncKey"
                  :disabled="queuedDownloads.has(item.info.syncKey)"
                  class="w-4 h-4 shrink-0 mt-0.5 accent-indigo-600"
                />
                <div class="min-w-0 flex-1">
                  <div class="font-semibold truncate">{{ item.info.title }}</div>
                  <!-- [TXT] 63.5% · chapter (the file name repeated the title, so it is not shown) -->
                  <div data-testid="remote-book-progress" class="mt-0.5 opacity-80 truncate">
                    <span class="font-semibold">[{{ item.info.format.toUpperCase() }}]</span>
                    <template v-if="item.location">
                      {{ ` ${item.location.percentage}%` }}<template v-if="item.location.chapterTitle"> · {{ item.location.chapterTitle }}</template>
                    </template>
                  </div>
                  <div v-if="item.location || item.bookmarkCount > 0" class="opacity-60 truncate">
                    <template v-if="item.location">
                      {{ item.deviceLabel || '다른 기기' }} {{ formatTime(item.location.updatedAt) }}
                    </template>
                    <template v-if="item.location && item.bookmarkCount > 0"> · </template>
                    <template v-if="item.bookmarkCount > 0">책갈피 {{ item.bookmarkCount }}개</template>
                  </div>
                  <div
                    v-if="!item.fileOnServer"
                    data-testid="remote-book-no-file"
                    class="mt-1 text-[11px] opacity-60 leading-relaxed"
                  >
                    {{
                      item.info.fileSize > MAX_BOOK_UPLOAD_BYTES
                        ? '파일이 64MB보다 커서 서버에 올리지 않습니다. 같은 파일을 직접 추가해 주세요.'
                        : '아직 서버에 파일이 없습니다. 이 책을 읽은 기기에서 동기화하면 올라옵니다.'
                    }}
                  </div>
                </div>
                <span
                  v-if="queuedDownloads.has(item.info.syncKey)"
                  data-testid="remote-book-queued"
                  class="flex items-center gap-1 shrink-0 text-[11px] font-semibold text-indigo-500"
                >
                  <RefreshCw
                    v-if="queuedDownloads.get(item.info.syncKey) === 'running'"
                    class="w-3.5 h-3.5 animate-spin"
                  />
                  {{ queuedDownloads.get(item.info.syncKey) === 'running' ? '받는 중' : '받기 대기' }}
                </span>
                </label>
              </li>
            </ul>
            <div
              v-if="remoteDownloadError"
              data-testid="remote-book-error"
              role="alert"
              class="mt-2 p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs font-medium"
            >
              {{ remoteDownloadError }}
            </div>
            <div
              v-if="remoteDownloadMsg"
              data-testid="remote-book-feedback"
              role="status"
              class="mt-2 p-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 text-xs font-medium"
            >
              {{ remoteDownloadMsg }}
            </div>
          </div>
          <div
            v-else-if="remoteDownloadMsg"
            data-testid="remote-book-feedback"
            role="status"
            class="p-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 text-xs font-medium"
          >
            {{ remoteDownloadMsg }}
          </div>
        </section>

        <!-- Manual backup: JSON snapshot export / import (only needed without a WebDAV server) -->
        <details
          data-testid="snapshot-panel"
          class="group rounded-2xl border p-4 sm:p-5 shadow-xs"
          :style="{
            backgroundColor: 'var(--ev-surface)',
            borderColor: 'var(--ev-border)'
          }"
        >
          <summary class="cursor-pointer select-none text-xs font-semibold opacity-80 list-none [&::-webkit-details-marker]:hidden flex items-center gap-1.5">
            <ChevronRight class="w-3.5 h-3.5 transition-transform group-open:rotate-90" />
            <span>수동 백업 (JSON 내보내기 / 가져오기)</span>
          </summary>
          <div class="mt-3 space-y-3">
          <p class="text-[11px] opacity-60 leading-relaxed">
            WebDAV 동기화를 쓰면 필요 없습니다. 서버 없이 두 기기 사이에 읽은 위치를 직접 옮기거나 백업할 때만 쓰세요.
          </p>
          <div class="flex flex-wrap items-center justify-end gap-2">
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                class="flex items-center gap-1 px-3 py-1.5 rounded-xl border text-xs font-semibold hover:border-indigo-500 transition-colors"
                :style="{ borderColor: 'var(--ev-border)' }"
                @click="handleExportJson"
              >
                <Check v-if="copied" class="w-3.5 h-3.5 text-emerald-500" />
                <Upload v-else class="w-3.5 h-3.5" />
                <span>{{ copied ? '복사됨' : '내보내기' }}</span>
              </button>
              <button
                type="button"
                data-testid="snapshot-import-btn"
                :disabled="isImporting"
                class="flex items-center gap-1 px-3 py-1.5 rounded-xl border text-xs font-semibold hover:border-indigo-500 disabled:opacity-60 transition-colors"
                :style="{ borderColor: 'var(--ev-border)' }"
                @click="handleImportJson"
              >
                <Download class="w-3.5 h-3.5" />
                <span>가져와서 병합</span>
              </button>
            </div>
          </div>
          <textarea
            v-model="syncSnapshotJson"
            data-testid="snapshot-json"
            rows="6"
            placeholder="내보내기를 누르면 이 기기의 읽은 위치(목차 위치 포함)와 책갈피가 JSON으로 나옵니다. 다른 기기의 이 칸에 붙여넣고 '가져와서 병합'을 누르면 더 최신 위치만 반영됩니다. 책은 파일 내용으로 맞추므로 파일 이름이 달라도 됩니다."
            class="w-full p-3 rounded-xl border text-xs font-mono bg-transparent focus:outline-none focus:ring-2 focus:ring-indigo-500 select-text"
            :style="{ borderColor: 'var(--ev-border)' }"
          />
          <div
            v-if="snapshotError"
            data-testid="snapshot-error"
            role="alert"
            class="p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs font-medium"
          >
            {{ snapshotError }}
          </div>
          <div
            v-if="snapshotMsg"
            data-testid="snapshot-feedback"
            role="status"
            class="p-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 text-xs font-medium"
          >
            {{ snapshotMsg }}
          </div>
          </div>
        </details>
      </div>
    </main>
  </div>
</template>

