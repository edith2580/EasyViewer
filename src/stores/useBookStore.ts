import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type {
  BookFormat,
  BookMeta,
  BookmarkItem,
  DeviceSyncDocument,
  ReadingLocation,
  RemoteBookState,
  SyncDeviceSummary,
  SyncPayload
} from '@/types'
import {
  getAppRuntimeInfo,
  isDesktopApp,
  platformPath,
  platformStorage,
  type RuntimeOs
} from '@/services/platform'
import {
  applyMergedState,
  bookDisplayFileName,
  bookSyncKey,
  buildDeviceDocument,
  clearWebDavSyncCache,
  bookFileName,
  deleteBookFile,
  downloadBookFile,
  markServerFiles,
  MAX_BOOK_UPLOAD_BYTES,
  updateCachedBookFiles,
  uploadBookFile,
  remoteBookSha256,
  mergeDeviceDocuments,
  sanitizeDeviceDocument,
  DEFAULT_WEBDAV_SYNC_FOLDER,
  getCachedRemoteState,
  loadWebDavSyncCache,
  reconcileWithCurrent,
  synchronizeWithWebDav,
  type BookmarkTombstones
} from '@/services/sync/webdavSync'
import {
  getSyncWebDavPassword,
  normalizeSyncFolder,
  normalizeSyncServerUrl,
  removeSyncWebDavPassword,
  setSyncWebDavPassword,
  type SyncWebDavAccountInput
} from '@/services/sync/syncAccount'
import {
  PermanentTransferError,
  TransferQueue,
  type TransferJob,
  type TransferQueueState
} from '@/services/sync/transferQueue'
import { extractEpubMetadata } from '@/engines/epub/epubEngine'
import { createSampleEpubBook, createSampleTxtBook } from '@/services/sampleBooks'
import { downloadRemoteBook, type DownloadProgress } from '@/services/network/downloadService'
import {
  getOrCreateDeviceId,
  sanitizeBookmarks,
  sanitizeReadingPositions
} from '@/services/sync/syncService'
import { useSettingsStore } from './useSettingsStore'
import { t } from '@/i18n'

const BOOKS_META_KEY = 'library_books_v1'
const POSITIONS_KEY = 'reading_positions_v1'
const BOOKMARKS_KEY = 'bookmarks_v1'
const SAMPLES_SEEDED_KEY = 'samples_seeded_v1'
const DELETE_FILE_ON_REMOVE_KEY = 'delete_file_on_remove_v1'
const BOOKMARK_TOMBSTONES_KEY = 'bookmark_tombstones_v1'
/** syncKey → time a book was deleted on every device (shared through WebDAV sync). */
const BOOK_DELETIONS_KEY = 'book_deletions_v1'
/** syncKey → deleted book file name (e.g. `소설 1-190.txt`), for transfer logs. */
const BOOK_DELETION_NAMES_KEY = 'book_deletion_names_v1'
/** Book-file transfers waiting to run (WebDAV sync). */
const TRANSFER_QUEUE_KEY = 'sync_transfer_queue_v1'

/** Entries of `mine` that are newer than (or missing from) `theirs`. */
function newerEntries(mine: Record<string, number>, theirs: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, at] of Object.entries(mine)) {
    if ((theirs[key] ?? -Infinity) < at) out[key] = at
  }
  return out
}
/** Reading-position changes are batched: auto-sync runs this long after the last change. */
export const AUTO_SYNC_DELAY_MS = 30_000
/** A book opened within this time after a successful sync uses that sync's result. */
export const OPEN_SYNC_COOLDOWN_MS = 2 * 60_000
/** Automatic syncs pause after a failure: 30 s, then doubling up to 10 minutes. */
export const SYNC_BACKOFF_BASE_MS = 30_000
export const SYNC_BACKOFF_MAX_MS = 10 * 60_000

const DEVICE_LABELS: Record<RuntimeOs, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
  ios: 'iOS',
  web: 'Web'
}

/**
 * Generates a deterministic fingerprint ID from file name and byte size / head bytes
 */
async function computeBookHash(name: string, buffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(buffer)
  const sampleSize = Math.min(bytes.length, 4096)
  let hash = 2166136261
  for (let i = 0; i < sampleSize; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 16777619)
  }
  const cleanName = name.replace(/\.(epub|txt)$/i, '').trim().toLowerCase()
  for (let i = 0; i < cleanName.length; i++) {
    hash ^= cleanName.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `book-${(hash >>> 0).toString(16)}-${buffer.byteLength}`
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string | undefined> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer)
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return undefined
  }
}

/** Placeholder authors written when a book has none (in any language the app ever used). */
function isPlaceholderAuthor(author: string): boolean {
  return ['TXT 문서', 'TXT document', t('book.txtDocument')].includes(author)
}

/** Placeholder titles written for an EPUB without a title. */
function isPlaceholderTitle(title: string): boolean {
  return ['제목 없는 EPUB', 'Untitled EPUB', t('book.untitledEpub')].includes(title)
}

/** File name for a book imported before original names were kept (rebuilt from its metadata). */
function legacyFileName(book: BookMeta): string {
  const hasAuthor = book.format === 'txt' && book.author && !isPlaceholderAuthor(book.author)
  const base = hasAuthor ? `${book.title} - ${book.author}` : book.title
  return `${base}.${book.format}`
}

export const useBookStore = defineStore('books', () => {
  const books = ref<BookMeta[]>([])
  const positions = ref<Record<string, ReadingLocation>>({})
  const bookmarks = ref<Record<string, BookmarkItem[]>>({})
  const isInitialized = ref(false)
  const isSyncing = ref(false)
  const lastSyncTime = ref<number | null>(null)
  const syncStatusMessage = ref<string>('')
  /** Last automatic sync failure (manual syncs throw instead). */
  const lastSyncError = ref<string>('')
  /** bookId → bookmark locator → deletion time; shared with other devices so deletions stick. */
  const bookmarkTombstones = ref<BookmarkTombstones>({})
  /** Books other devices are reading that are not in this library (WebDAV sync). */
  const remoteOnlyBooks = ref<RemoteBookState[]>([])
  const syncDevices = ref<SyncDeviceSummary[]>([])
  /** syncKey → time the book was deleted on every device; passed on to other devices. */
  const bookDeletions = ref<Record<string, number>>({})
  /** syncKey → original file name of a book deleted on every device, for readable transfer logs. */
  const bookDeletionNames = ref<Record<string, string>>({})
  /** Background book-file transfers (uploads, downloads, server deletions), for display. */
  const transfers = ref<TransferQueueState>({ jobs: [], current: null, pausedUntil: 0, lastError: '', history: [] })
  /**
   * Desktop app: also delete the book's file from the storage folder when it is removed from
   * the library. Off by default (the folder is user-visible and may hold the user's own files).
   * On mobile/web book files are internal app storage and are always deleted.
   */
  const deleteFileOnRemove = ref(false)

  const sortedBooks = computed(() =>
    [...books.value].sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt))
  )

  async function initLibrary() {
    if (isInitialized.value) return
    books.value = await platformStorage.getItem<BookMeta[]>(BOOKS_META_KEY, [])
    positions.value = await platformStorage.getItem<Record<string, ReadingLocation>>(POSITIONS_KEY, {})
    deleteFileOnRemove.value = await platformStorage.getItem<boolean>(DELETE_FILE_ON_REMOVE_KEY, false)
    bookmarks.value = await platformStorage.getItem<Record<string, BookmarkItem[]>>(BOOKMARKS_KEY, {})
    bookmarkTombstones.value = await platformStorage.getItem<BookmarkTombstones>(BOOKMARK_TOMBSTONES_KEY, {})
    bookDeletions.value = await platformStorage.getItem<Record<string, number>>(BOOK_DELETIONS_KEY, {})
    bookDeletionNames.value = await platformStorage.getItem<Record<string, string>>(BOOK_DELETION_NAMES_KEY, {})

    await prepareBookFiles()

    const seeded = await platformStorage.getItem<boolean>(SAMPLES_SEEDED_KEY, false)
    if (!seeded && books.value.length === 0) {
      await seedSampleBooks()
      await platformStorage.setItem(SAMPLES_SEEDED_KEY, true)
    }

    // Attach latest reading locations to book metadata
    for (const book of books.value) {
      if (positions.value[book.id]) {
        book.lastLocation = positions.value[book.id]
      }
    }

    isInitialized.value = true
    await refreshRemoteOnlyFromCache()
    await transferQueue.load()
    transferQueue.kick()
  }

  async function persistAll() {
    await platformStorage.setItem(BOOKS_META_KEY, books.value)
    await platformStorage.setItem(POSITIONS_KEY, positions.value)
    await platformStorage.setItem(BOOKMARKS_KEY, bookmarks.value)
    await platformStorage.setItem(BOOKMARK_TOMBSTONES_KEY, bookmarkTombstones.value)
    await platformStorage.setItem(BOOK_DELETIONS_KEY, bookDeletions.value)
    await platformStorage.setItem(BOOK_DELETION_NAMES_KEY, bookDeletionNames.value)
  }

  /** Rebuilds the "read on other devices" list from the last WebDAV sync (no network). */
  async function refreshRemoteOnlyFromCache() {
    try {
      const cache = await loadWebDavSyncCache()
      const merged = await getCachedRemoteState()
      syncDevices.value = cache?.devices ?? []
      remoteOnlyBooks.value = merged
        ? markServerFiles(
            applyMergedState(
              {
                books: books.value,
                positions: positions.value,
                bookmarks: bookmarks.value,
                tombstones: bookmarkTombstones.value,
                deletedBooks: bookDeletions.value
              },
              merged
            ).remoteOnly,
            cache?.bookFiles ?? []
          )
        : []
    } catch {
      remoteOnlyBooks.value = []
    }
  }

  /**
   * A newly imported book that another device is already reading starts at that device's
   * position (and gets its bookmarks), using the last WebDAV sync's data.
   */
  async function adoptCachedRemoteState(book: BookMeta) {
    try {
      const merged = await getCachedRemoteState()
      if (!merged) return
      const key = bookSyncKey(book)
      const remoteLoc = merged.positions[key]
      const localLoc = positions.value[book.id]
      if (remoteLoc && (!localLoc || remoteLoc.updatedAt > localLoc.updatedAt)) {
        positions.value[book.id] = { ...remoteLoc, bookId: book.id }
        book.lastLocation = positions.value[book.id]
      }
      const remoteMarks = merged.bookmarks[key]
      if (remoteMarks?.length && !(bookmarks.value[book.id]?.length)) {
        bookmarks.value[book.id] = remoteMarks.map((b) => ({ ...b, bookId: book.id }))
      }
      if (merged.tombstones[key]) {
        bookmarkTombstones.value[book.id] = { ...merged.tombstones[key] }
      }
    } catch {
      // Cache unreadable: the next sync brings the data anyway.
    }
  }

  /**
   * App only: re-allows every folder that holds library books (a storage folder chosen earlier
   * may be outside the app data directory) and renames books stored the old way
   * (`books/<id>.bin`) to their readable file names.
   */
  async function prepareBookFiles() {
    // Desktop only: Android/iOS keep the internal `books/<id>.bin` files as they are.
    if (!(await isDesktopApp())) return
    const dirs: string[] = [await platformStorage.getStorageDir()]
    for (const book of books.value) {
      if (book.storedPath) {
        try {
          const parent = await platformPath.dirname(book.storedPath)
          if (parent) dirs.push(parent)
        } catch {
          // Ignore malformed paths
        }
      }
    }
    await platformStorage.allowStorageDirs(dirs)

    let migrated = false
    for (const book of books.value) {
      if (book.storedPath) continue
      const fileName = book.fileName || legacyFileName(book)
      const newPath = await platformStorage.migrateLegacyBookFile(book.id, fileName)
      if (newPath) {
        book.storedPath = newPath
        book.fileName = fileName
        migrated = true
      }
    }
    if (migrated) await platformStorage.setItem(BOOKS_META_KEY, books.value)
  }

  async function seedSampleBooks() {
    const epubBuffer = await createSampleEpubBook()
    await addBookFromBuffer(epubBuffer, 'EasyViewer 완벽 가이드 및 샘플 북.epub', 'epub')

    const txtBuffer = createSampleTxtBook()
    await addBookFromBuffer(txtBuffer, '윤동주 시선 - 별 헤는 밤.txt', 'txt')
  }

  async function addBookFromBuffer(
    buffer: ArrayBuffer,
    filename: string,
    explicitFormat?: BookFormat,
    sourceUrl?: string,
    /** Where the file is on disk, when known (drag & drop in the app). */
    sourcePath?: string
  ): Promise<BookMeta> {
    const lower = filename.toLowerCase()
    const format: BookFormat =
      explicitFormat || (lower.endsWith('.epub') ? 'epub' : 'txt')

    let id = await computeBookHash(filename, buffer)
    const fileName = /\.(epub|txt)$/i.test(filename) ? filename : `${filename}.${format}`
    const contentSha256 = await sha256Hex(buffer)
    let previous = books.value.find((b) => b.id === id)
    // The id only covers name, size and the first 4 KB, so a *different* book can share it. Then
    // it gets its own id instead of overwriting the existing book's file and reading data.
    if (previous && contentSha256 && !(await isSameBookContent(previous, contentSha256))) {
      id = `${id}-${contentSha256.slice(0, 12)}`
      previous = books.value.find((b) => b.id === id)
    }
    const storedPath = await platformStorage.saveBookFile(
      id,
      fileName,
      buffer,
      previous?.storedPath,
      sourcePath
    )

    let title = filename.replace(/\.(epub|txt)$/i, '')
    let author = format === 'epub' ? t('book.epubDocument') : t('book.txtDocument')
    let coverUrl: string | undefined

    if (format === 'epub') {
      const epubMeta = await extractEpubMetadata(buffer)
      if (epubMeta.title && !isPlaceholderTitle(epubMeta.title)) {
        title = epubMeta.title
      }
      if (epubMeta.author) {
        author = epubMeta.author
      }
      coverUrl = epubMeta.coverUrl
    } else if (title.includes(' - ')) {
      const parts = title.split(' - ')
      title = parts[0].trim()
      author = parts.slice(1).join(' - ').trim()
    }

    const now = Date.now()
    const existingIdx = books.value.findIndex((b) => b.id === id)
    const meta: BookMeta = {
      id,
      title,
      author,
      format,
      fileSize: buffer.byteLength,
      coverUrl,
      sourceUrl,
      fileName,
      storedPath,
      ...(contentSha256 ? { contentSha256 } : {}),
      addedAt: existingIdx >= 0 ? books.value[existingIdx].addedAt : now,
      lastOpenedAt: now,
      lastLocation: positions.value[id]
    }

    if (existingIdx >= 0) {
      books.value[existingIdx] = meta
    } else {
      books.value.unshift(meta)
    }

    if (remoteOnlyBooks.value.length) {
      await adoptCachedRemoteState(meta)
    }
    await persistAll()
    if (remoteOnlyBooks.value.length) await refreshRemoteOnlyFromCache()
    await queueUploads([meta])
    return meta
  }

  /** Whether `book` (an existing library entry) holds exactly the content with `sha256`. */
  async function isSameBookContent(book: BookMeta, sha256: string): Promise<boolean> {
    if (book.contentSha256) return book.contentSha256 === sha256
    // Entry imported before hashes were stored: compare with its file, if it is still there.
    try {
      const existing = await platformStorage.loadBookBinary(book.id, book.storedPath)
      if (!existing) return true
      return (await sha256Hex(existing)) === sha256
    } catch {
      return true
    }
  }

  async function importFromUrl(
    url: string,
    onProgress?: (progress: DownloadProgress) => void
  ): Promise<BookMeta> {
    const result = await downloadRemoteBook(url, onProgress)
    return await addBookFromBuffer(
      result.buffer,
      `${result.filename}.${result.format}`,
      result.format,
      result.sourceUrl
    )
  }

  /** Whether removing this book from the library also deletes its file on disk. */
  async function willDeleteFileOnRemove(bookId: string): Promise<boolean> {
    const storedPath = books.value.find((b) => b.id === bookId)?.storedPath
    if (!storedPath || !(await isDesktopApp())) return true
    return deleteFileOnRemove.value
  }

  /** Removes a book from the library; returns whether its file was deleted too. */
  async function removeBook(bookId: string): Promise<boolean> {
    const storedPath = books.value.find((b) => b.id === bookId)?.storedPath
    const deleteFile = await willDeleteFileOnRemove(bookId)
    books.value = books.value.filter((b) => b.id !== bookId)
    if (deleteFile) await platformStorage.removeBookBinary(bookId, storedPath)
    await persistAll()
    await refreshRemoteOnlyFromCache()
    await transferQueue.remove((job) => job.kind === 'upload' && job.bookId === bookId)
    return deleteFile
  }

  /**
   * Drops a book and its reading data from this library without saving (the caller persists).
   * Its file is deleted under the same rule as the trash button. Returns false if not found.
   */
  async function removeBookLocally(bookId: string): Promise<boolean> {
    const book = books.value.find((b) => b.id === bookId)
    if (!book) return false
    const deleteFile = await willDeleteFileOnRemove(bookId)
    books.value = books.value.filter((b) => b.id !== bookId)
    delete positions.value[bookId]
    delete bookmarks.value[bookId]
    delete bookmarkTombstones.value[bookId]
    if (deleteFile) {
      try {
        await platformStorage.removeBookBinary(bookId, book.storedPath)
      } catch {
        // The file may already be gone; the library entry is removed either way.
      }
    }
    return true
  }

  /** Whether a sync server is registered (deletions "on every device" need one). */
  function isSyncConfigured(): boolean {
    return Boolean(useSettingsStore().settings.syncWebDavUrl)
  }

  /** Syncs in the background right away when a sync server is registered (errors → lastSyncError). */
  function syncSoon() {
    if (!isSyncConfigured()) return
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer)
      autoSyncTimer = null
    }
    void syncNow().then(
      () => {
        lastSyncError.value = ''
      },
      (err: unknown) => {
        lastSyncError.value = err instanceof Error ? err.message : String(err)
      }
    )
  }

  /**
   * Removes a book here and records it as deleted on every device: on their next sync, other
   * devices remove their copy and the book file is deleted from the sync folder on the server.
   */
  async function removeBookEverywhere(bookId: string): Promise<boolean> {
    const book = books.value.find((b) => b.id === bookId)
    if (!book) return false
    const key = bookSyncKey(book)
    const displayName = book.fileName?.trim() || legacyFileName(book)
    bookDeletions.value = { ...bookDeletions.value, [key]: Date.now() }
    bookDeletionNames.value = { ...bookDeletionNames.value, [key]: displayName }
    const fileDeleted = await removeBook(bookId)
    syncSoon()
    return fileDeleted
  }

  /** Deletes books that only other devices have (by syncKey) on every device. */
  async function deleteRemoteBooksEverywhere(syncKeys: string[]): Promise<void> {
    if (syncKeys.length === 0) return
    const now = Date.now()
    const next = { ...bookDeletions.value }
    const nextNames = { ...bookDeletionNames.value }
    const remoteByKey = new Map(remoteOnlyBooks.value.map((r) => [r.info.syncKey, r.info]))
    for (const key of syncKeys) {
      next[key] = now
      const info = remoteByKey.get(key)
      if (info) nextNames[key] = bookDisplayFileName(info)
    }
    bookDeletions.value = next
    bookDeletionNames.value = nextNames
    await platformStorage.setItem(BOOK_DELETIONS_KEY, bookDeletions.value)
    await platformStorage.setItem(BOOK_DELETION_NAMES_KEY, bookDeletionNames.value)
    await refreshRemoteOnlyFromCache()
    syncSoon()
  }

  async function setDeleteFileOnRemove(value: boolean) {
    deleteFileOnRemove.value = value
    await platformStorage.setItem(DELETE_FILE_ON_REMOVE_KEY, value)
  }

  let cachedDeviceId: string | null = null
  let saveLocationTimer: ReturnType<typeof setTimeout> | null = null

  async function saveReadingLocation(
    bookId: string,
    locator: string,
    percentage: number,
    chapterTitle?: string
  ) {
    if (!cachedDeviceId) {
      cachedDeviceId = await getOrCreateDeviceId()
    }
    const now = Date.now()
    const previous = positions.value[bookId]
    // Re-reporting the same spot (e.g. just opening the book) is not "newer reading": keeping its
    // timestamp stops it from overriding a position another device moved to in the meantime.
    const unchanged = previous?.locator === locator
    const location: ReadingLocation = {
      bookId,
      locator,
      percentage: Math.min(100, Math.max(0, Math.round(percentage * 10) / 10)),
      chapterTitle,
      updatedAt: unchanged ? previous.updatedAt : now,
      deviceId: unchanged ? previous.deviceId : cachedDeviceId
    }
    positions.value[bookId] = location
    if (!unchanged) scheduleAutoSync()

    const target = books.value.find((b) => b.id === bookId)
    if (target) {
      target.lastLocation = location
      target.lastOpenedAt = now
    }

    if (saveLocationTimer) {
      clearTimeout(saveLocationTimer)
    }
    saveLocationTimer = setTimeout(async () => {
      await platformStorage.setItem(POSITIONS_KEY, positions.value)
      await platformStorage.setItem(BOOKS_META_KEY, books.value)
    }, 400)
  }

  function getBookBookmarks(bookId: string): BookmarkItem[] {
    return bookmarks.value[bookId] || []
  }

  async function addBookmark(
    bookId: string,
    locator: string,
    percentage: number,
    title: string,
    excerpt: string
  ): Promise<BookmarkItem> {
    const list = bookmarks.value[bookId] ? [...bookmarks.value[bookId]] : []
    const existing = list.find((b) => b.locator === locator)
    if (existing) return existing

    const item: BookmarkItem = {
      id: `bm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      bookId,
      locator,
      percentage: Math.round(percentage * 10) / 10,
      title: title || t('bookmark.defaultTitle'),
      excerpt: excerpt.slice(0, 120),
      createdAt: Date.now()
    }
    list.unshift(item)
    bookmarks.value[bookId] = list
    await platformStorage.setItem(BOOKMARKS_KEY, bookmarks.value)
    scheduleAutoSync()
    return item
  }

  async function removeBookmark(bookId: string, bookmarkId: string) {
    if (!bookmarks.value[bookId]) return
    const removed = bookmarks.value[bookId].find((b) => b.id === bookmarkId)
    bookmarks.value[bookId] = bookmarks.value[bookId].filter((b) => b.id !== bookmarkId)
    if (removed) {
      // Remembered so other devices drop their copy instead of syncing it back.
      bookmarkTombstones.value[bookId] = {
        ...(bookmarkTombstones.value[bookId] || {}),
        [removed.locator]: Math.max(Date.now(), removed.createdAt)
      }
      await platformStorage.setItem(BOOKMARK_TOMBSTONES_KEY, bookmarkTombstones.value)
    }
    await platformStorage.setItem(BOOKMARKS_KEY, bookmarks.value)
    scheduleAutoSync()
  }

  // ---- Sync ----------------------------------------------------------------------------------

  type SyncOutcome = { updatedCount: number; message: string }
  let inflightSync: Promise<SyncOutcome> | null = null
  /** Last successful sync (ms); a book opened soon after uses that result instead of syncing. */
  let lastSyncSucceededAt = 0
  /** Failures in a row; automatic syncs pause for a growing while after each one. */
  let consecutiveSyncFailures = 0
  let syncBackoffUntil = 0

  /** Whether automatic syncs are pausing after recent failures (manual syncs always run). */
  function isSyncBackingOff(): boolean {
    return Date.now() < syncBackoffUntil
  }
  let autoSyncTimer: ReturnType<typeof setTimeout> | null = null
  let startupSyncDone = false
  let deviceLabel: string | null = null

  /** Whether auto-sync is on and a sync WebDAV server is set up. */
  function isAutoSyncActive(): boolean {
    const s = useSettingsStore().settings
    return Boolean(s.autoSync && s.syncWebDavUrl)
  }

  function scheduleAutoSync(delayMs = AUTO_SYNC_DELAY_MS) {
    if (!isAutoSyncActive()) return
    if (autoSyncTimer) clearTimeout(autoSyncTimer)
    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null
      void runAutoSync()
    }, delayMs)
  }

  /** Background sync: never throws, failures land in `lastSyncError`. */
  async function runAutoSync(): Promise<boolean> {
    if (!isAutoSyncActive()) return false
    // After failures, wait instead of hammering the server (or a network filter in the way).
    if (isSyncBackingOff()) return false
    try {
      await syncNow()
      lastSyncError.value = ''
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastSyncError.value = msg
      syncStatusMessage.value = t('sync.autoFailed', { error: msg })
      return false
    }
  }

  /** Runs a pending debounced auto-sync right away (app going to the background). */
  async function flushAutoSync(): Promise<void> {
    if (!autoSyncTimer) return
    clearTimeout(autoSyncTimer)
    autoSyncTimer = null
    await runAutoSync()
  }

  /** Once per app launch, when the library first appears. */
  async function autoSyncOnStartup(): Promise<boolean> {
    if (startupSyncDone) return false
    startupSyncDone = true
    return runAutoSync()
  }

  async function resolveDeviceLabel(): Promise<string> {
    if (deviceLabel) return deviceLabel
    try {
      const os = (await getAppRuntimeInfo()).os
      deviceLabel = os === 'web' ? t('device.web') : DEVICE_LABELS[os] || t('device.unknown')
    } catch {
      deviceLabel = t('device.unknown')
    }
    return deviceLabel
  }

  /** Books imported before hashes were stored get their SHA-256 once (it is their sync key). */
  async function backfillContentHashes(): Promise<void> {
    let changed = false
    for (const book of books.value) {
      if (book.contentSha256) continue
      try {
        const buffer = await platformStorage.loadBookBinary(book.id, book.storedPath)
        const hash = buffer ? await sha256Hex(buffer) : undefined
        if (hash) {
          book.contentSha256 = hash
          changed = true
        }
      } catch {
        // File missing: the book syncs under its local id.
      }
    }
    if (changed) await platformStorage.setItem(BOOKS_META_KEY, books.value)
  }

  /** The registered sync server, folder and credentials; throws a user-facing message if incomplete. */
  async function resolveSyncTarget() {
    const settings = useSettingsStore().settings
    const serverUrl = settings.syncWebDavUrl
    if (!serverUrl) {
      throw new Error(t('sync.serverRequired'))
    }
    const username = settings.syncWebDavUsername ?? ''
    const password = await getSyncWebDavPassword()
    if (!password && username) {
      throw new Error(
        t('sync.passwordRequired')
      )
    }
    return {
      serverUrl,
      folder: settings.syncWebDavFolder || DEFAULT_WEBDAV_SYNC_FOLDER,
      auth: { username, password }
    }
  }

  async function runWebDavSync(options: { syncBookFiles?: boolean } = {}): Promise<SyncOutcome> {
    const syncTarget = await resolveSyncTarget()

    await backfillContentHashes()
    const result = await synchronizeWithWebDav(
      {
        ...syncTarget,
        deviceLabel: await resolveDeviceLabel(),
        syncBookFiles: options.syncBookFiles !== false
      },
      {
        books: books.value,
        positions: { ...positions.value },
        bookmarks: { ...bookmarks.value },
        tombstones: { ...bookmarkTombstones.value },
        deletedBooks: { ...bookDeletions.value },
        deletedBookNames: { ...bookDeletionNames.value }
      }
    )

    const next = reconcileWithCurrent(
      { positions: positions.value, bookmarks: bookmarks.value, tombstones: bookmarkTombstones.value },
      result
    )
    positions.value = next.positions
    bookmarks.value = next.bookmarks
    bookmarkTombstones.value = next.tombstones
    // Keep deletions made here while the sync was running.
    const mergedDeletions = { ...result.deletedBooks, ...newerEntries(bookDeletions.value, result.deletedBooks) }
    bookDeletions.value = mergedDeletions
    const mergedDeletionNames: Record<string, string> = {}
    for (const key of Object.keys(mergedDeletions)) {
      const name = bookDeletionNames.value[key] || result.deletedBookNames[key]
      if (name) mergedDeletionNames[key] = name
    }
    bookDeletionNames.value = mergedDeletionNames
    remoteOnlyBooks.value = result.remoteOnly
    syncDevices.value = result.devices
    // Books another device deleted on every device leave this library too.
    let removedHere = 0
    for (const bookId of result.removedBookIds) {
      if (await removeBookLocally(bookId)) removedHere++
    }
    for (const book of books.value) {
      if (positions.value[book.id]) book.lastLocation = positions.value[book.id]
    }
    await persistAll()

    const otherDevices = result.devices.length - 1
    const parts = [t('sync.result.devices', { count: otherDevices }), t('sync.result.updated', { count: result.updatedCount })]
    if (removedHere > 0) parts.push(t('sync.result.removed', { count: removedHere }))
    // Book files are not transferred here: they go to the background queue, one at a time.
    const uploadsQueued = await queueUploads(
      books.value.filter((book) => result.uploadBookIds.includes(book.id))
    )
    const deletesQueued = await transferQueue.enqueue(
      result.deleteFileNames.map((name) => ({
        kind: 'delete' as const,
        key: name,
        title: mergedDeletionNames[`sha256:${name.slice(0, 64)}`] || name
      }))
    )
    if (uploadsQueued > 0) parts.push(t('sync.result.uploadsQueued', { count: uploadsQueued }))
    if (deletesQueued > 0) parts.push(t('sync.result.deletesQueued', { count: deletesQueued }))
    const uploadNote = result.bookFilesError ? ` · ${result.bookFilesError}` : ''
    return {
      updatedCount: result.updatedCount,
      message: `${t('sync.result.done', { parts: parts.join(' · ') })}${uploadNote}`
    }
  }

  /**
   * Downloads a book another device is reading (its file is in the sync folder) into this library.
   * It opens at that device's position: the import picks up the last sync's data.
   */
  async function downloadSyncedBook(syncKey: string): Promise<BookMeta> {
    const item = remoteOnlyBooks.value.find((r) => r.info.syncKey === syncKey)
    const sha = item ? remoteBookSha256(item) : undefined
    if (!item || !sha) {
      throw new PermanentTransferError(t('transfer.err.notDownloadable'))
    }
    const buffer = await downloadBookFile(await resolveSyncTarget(), sha, item.info.format)
    if (!buffer) {
      throw new PermanentTransferError(t('transfer.err.notOnServer'))
    }
    if ((await sha256Hex(buffer)) !== sha) {
      throw new PermanentTransferError(t('transfer.err.hashMismatch'))
    }
    const name = item.info.fileName || `${item.info.title}.${item.info.format}`
    const added = await addBookFromBuffer(buffer, name, item.info.format, item.info.sourceUrl)
    await refreshRemoteOnlyFromCache()
    return added
  }

  // ---- Book-file transfer queue ----------------------------------------------------------------

  /** Does one queued transfer; returns a short note for the history. */
  async function runTransfer(job: TransferJob): Promise<string> {
    if (job.kind === 'download') {
      const book = await downloadSyncedBook(job.key)
      const loc = positions.value[book.id]
      return loc ? t('transfer.note.addedAt', { percent: loc.percentage }) : t('transfer.note.added')
    }
    const target = await resolveSyncTarget()
    if (job.kind === 'delete') {
      await deleteBookFile(target, job.key)
      await updateCachedBookFiles({ remove: job.key })
      await refreshRemoteOnlyFromCache()
      return t('transfer.note.deleted')
    }
    const book = books.value.find((b) => b.id === job.bookId)
    if (!book || !book.contentSha256) throw new PermanentTransferError(t('transfer.err.notInLibrary'))
    if (bookDeletions.value[bookSyncKey(book)] !== undefined && bookDeletions.value[bookSyncKey(book)] >= Math.max(book.addedAt, book.lastOpenedAt)) {
      throw new PermanentTransferError(t('transfer.err.deletedEverywhere'))
    }
    const name = bookFileName(book.contentSha256, book.format)
    const cache = await loadWebDavSyncCache()
    if (cache?.bookFiles?.includes(name)) return t('transfer.note.alreadyThere')
    const buffer = await platformStorage.loadBookBinary(book.id, book.storedPath)
    if (!buffer) throw new PermanentTransferError(t('transfer.err.unreadable'))
    await uploadBookFile(target, book, buffer)
    await updateCachedBookFiles({ add: name })
    return t('transfer.note.uploaded')
  }

  const transferQueue = new TransferQueue({
    storageKey: TRANSFER_QUEUE_KEY,
    run: runTransfer,
    // Only with a sync server, after the library is loaded, and never alongside a sync.
    canRun: () => isInitialized.value && isSyncConfigured() && !inflightSync,
    onChange: (state) => {
      transfers.value = state
    }
  })

  /** Queues uploads of library books (only those that can be shared through the server). */
  async function queueUploads(list: BookMeta[]): Promise<number> {
    if (!isSyncConfigured()) return 0
    // Files the server is known to have (e.g. a book just downloaded from it) are not queued.
    const onServer = new Set((await loadWebDavSyncCache())?.bookFiles ?? [])
    return transferQueue.enqueue(
      list
        .filter((book) => book.contentSha256 && book.fileSize <= MAX_BOOK_UPLOAD_BYTES)
        .filter((book) => !onServer.has(bookFileName(book.contentSha256!, book.format)))
        .map((book) => ({ kind: 'upload' as const, key: bookSyncKey(book), title: book.title, bookId: book.id }))
    )
  }

  /** Queues downloads of books read on other devices (by syncKey); they run one at a time. */
  async function queueDownloads(syncKeys: string[]): Promise<number> {
    const titles = new Map(remoteOnlyBooks.value.map((r) => [r.info.syncKey, r.info.title]))
    return transferQueue.enqueue(
      syncKeys.map((key) => ({ kind: 'download' as const, key, title: titles.get(key) ?? key }))
    )
  }

  /** Ends a pause after failures and continues the queue now ("지금 다시 시도"). */
  function retryTransfersNow() {
    transferQueue.resume()
  }

  /** Resolves when no transfer is queued or running (tests). */
  function whenTransfersIdle(timeoutMs?: number) {
    return transferQueue.whenIdle(timeoutMs)
  }

  /** Forgets what the last sync saw (devices, books read elsewhere): used when the target changes. */
  async function resetSyncView(): Promise<void> {
    await transferQueue.clear()
    await clearWebDavSyncCache()
    syncDevices.value = []
    remoteOnlyBooks.value = []
    lastSyncError.value = ''
  }

  /**
   * Registers (or edits) the WebDAV server used for sync. It is a single account of its own,
   * separate from the WebDAV connections saved for downloading books. An empty password keeps the
   * stored one.
   */
  async function saveSyncWebDavAccount(input: SyncWebDavAccountInput): Promise<void> {
    const settings = useSettingsStore().settings
    const url = normalizeSyncServerUrl(input.url)
    const folder = normalizeSyncFolder(input.folder, DEFAULT_WEBDAV_SYNC_FOLDER)
    const username = input.username.trim()
    const remember = Boolean(input.rememberPassword)
    const password = input.password || (username ? await getSyncWebDavPassword() : '')

    // Re-store even an unchanged password so a changed "remember" choice takes effect.
    await removeSyncWebDavPassword()
    if (password) {
      await setSyncWebDavPassword(password, {
        remember,
        webStorageConsent: input.webStorageConsent
      })
    }

    const targetChanged =
      url !== (settings.syncWebDavUrl ?? '') ||
      folder !== (settings.syncWebDavFolder || DEFAULT_WEBDAV_SYNC_FOLDER)
    settings.syncWebDavUrl = url
    settings.syncWebDavUsername = username
    settings.syncWebDavRememberPassword = remember
    settings.syncWebDavFolder = folder
    if (targetChanged) await resetSyncView()
  }

  /** Removes the sync WebDAV account and its password; this device's library is untouched. */
  async function disconnectSyncWebDav(): Promise<void> {
    const settings = useSettingsStore().settings
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer)
      autoSyncTimer = null
    }
    await removeSyncWebDavPassword()
    settings.syncWebDavUrl = ''
    settings.syncWebDavUsername = ''
    await resetSyncView()
  }

  /**
   * Syncs with the sync WebDAV server. A call made while a sync is running joins that sync
   * instead of starting a second one.
   */
  async function syncNow(options: { syncBookFiles?: boolean } = {}): Promise<SyncOutcome> {
    if (inflightSync) return inflightSync
    isSyncing.value = true
    inflightSync = (async () => {
      try {
        // One connection at a time: let a book-file transfer that is running finish first.
        await transferQueue.waitForCurrent()
        const outcome = await runWebDavSync(options)
        lastSyncTime.value = Date.now()
        lastSyncSucceededAt = Date.now()
        consecutiveSyncFailures = 0
        syncBackoffUntil = 0
        lastSyncError.value = ''
        syncStatusMessage.value = outcome.message
        // The server is reachable again: queued transfers need not wait out a pause.
        transferQueue.resume()
        return outcome
      } catch (err) {
        consecutiveSyncFailures++
        syncBackoffUntil =
          Date.now() +
          Math.min(SYNC_BACKOFF_BASE_MS * 2 ** (consecutiveSyncFailures - 1), SYNC_BACKOFF_MAX_MS)
        throw err
      } finally {
        isSyncing.value = false
        inflightSync = null
      }
    })()
    return inflightSync
  }

  /**
   * The quick sync when a book is opened, to offer another device's newer position. Skipped when a
   * sync succeeded in the last `OPEN_SYNC_COOLDOWN_MS` (its result is used) or while automatic
   * syncs pause after failures; it never uploads book files. Opening and closing books repeatedly
   * therefore no longer opens a burst of connections. Never throws.
   */
  async function syncOnBookOpen(): Promise<'synced' | 'recent' | 'skipped' | 'failed'> {
    if (!isAutoSyncActive()) return 'skipped'
    if (inflightSync) {
      try {
        await inflightSync
        return 'synced'
      } catch {
        return 'failed'
      }
    }
    if (Date.now() - lastSyncSucceededAt < OPEN_SYNC_COOLDOWN_MS) return 'recent'
    if (isSyncBackingOff()) return 'skipped'
    try {
      await syncNow({ syncBookFiles: false })
      return 'synced'
    } catch (err) {
      lastSyncError.value = err instanceof Error ? err.message : String(err)
      return 'failed'
    }
  }

  /**
   * After a sync, the newest position another device reported for this book, if it is newer
   * than `sinceUpdatedAt` (the position the book was opened at) and somewhere else.
   */
  async function findNewerRemotePosition(
    bookId: string,
    sinceUpdatedAt: number,
    currentLocator: string
  ): Promise<{ location: ReadingLocation; deviceLabel: string } | null> {
    const book = books.value.find((b) => b.id === bookId)
    if (!book) return null
    const ownId = cachedDeviceId || (cachedDeviceId = await getOrCreateDeviceId())
    const merged = await getCachedRemoteState()
    const candidate = merged?.positions[bookSyncKey(book)]
    const label = candidate ? merged?.deviceLabels[candidate.deviceId] || '' : ''
    if (
      !candidate ||
      candidate.deviceId === ownId ||
      candidate.updatedAt <= sinceUpdatedAt ||
      candidate.locator === currentLocator
    ) {
      return null
    }
    return { location: { ...candidate, bookId }, deviceLabel: label || t('sync.remote.otherDevice') }
  }

  /**
   * JSON snapshot for copying reading data to another device by hand. It is the same document a
   * device uploads to WebDAV, so books are matched by file content (SHA-256) on the other device,
   * not by the local book id (which depends on the file name).
   */
  async function exportSyncSnapshot(): Promise<string> {
    await backfillContentHashes()
    const doc = buildDeviceDocument(
      {
        books: books.value,
        positions: positions.value,
        bookmarks: bookmarks.value,
        tombstones: bookmarkTombstones.value
      },
      await getOrCreateDeviceId(),
      await resolveDeviceLabel(),
      Date.now(),
      Number.POSITIVE_INFINITY
    )
    return JSON.stringify(doc, null, 2)
  }

  /** Turns pasted snapshot text (current format, or the old v1 `SyncPayload`) into a device document. */
  function parseSnapshot(jsonText: string): DeviceSyncDocument {
    let raw: unknown
    try {
      raw = JSON.parse(jsonText)
    } catch {
      throw new Error(t('snapshot.err.badJson'))
    }
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
    if (record?.schema === 'easyviewer.device-sync') {
      const doc = sanitizeDeviceDocument(raw)
      if (!doc) throw new Error(t('snapshot.err.badContent'))
      return doc
    }
    if (record && record.positions && typeof record.positions === 'object') {
      // v1 snapshot: keyed by the exporting device's book id. Only books with the same id here match.
      const legacy = raw as SyncPayload
      const keyFor = (bookId: string) => {
        const book = books.value.find((b) => b.id === bookId)
        return book ? bookSyncKey(book) : `id:${bookId}`
      }
      const docPositions: Record<string, ReadingLocation> = {}
      for (const [bookId, loc] of Object.entries(sanitizeReadingPositions(legacy.positions))) {
        docPositions[keyFor(bookId)] = { ...loc, bookId: keyFor(bookId) }
      }
      const docBookmarks: Record<string, BookmarkItem[]> = {}
      for (const [bookId, list] of Object.entries(sanitizeBookmarks(legacy.bookmarks ?? {}))) {
        docBookmarks[keyFor(bookId)] = list
      }
      const doc = sanitizeDeviceDocument({
        schema: 'easyviewer.device-sync',
        version: 2,
        deviceId: typeof legacy.deviceId === 'string' && legacy.deviceId ? legacy.deviceId : 'snapshot',
        deviceLabel: t('snapshot.deviceLabel'),
        updatedAt: typeof legacy.exportedAt === 'number' ? legacy.exportedAt : Date.now(),
        books: {},
        positions: docPositions,
        bookmarks: docBookmarks,
        bookmarkTombstones: {}
      })
      if (!doc) throw new Error(t('snapshot.err.badContent'))
      return doc
    }
    throw new Error(t('snapshot.err.notSnapshot'))
  }

  /**
   * Merges a pasted snapshot: newer reading positions win, bookmarks are combined (deletions
   * respected). Books not in this library are only counted.
   */
  async function importSyncSnapshot(
    jsonText: string
  ): Promise<{ updatedCount: number; bookmarkCount: number; missingBooks: number }> {
    const doc = parseSnapshot(jsonText)
    const merged = mergeDeviceDocuments([doc])
    const bookmarkTotal = (map: Record<string, BookmarkItem[]>) =>
      Object.values(map).reduce((n, list) => n + list.length, 0)
    const bookmarksBefore = bookmarkTotal(bookmarks.value)
    const applied = applyMergedState(
      {
        books: books.value,
        positions: positions.value,
        bookmarks: bookmarks.value,
        tombstones: bookmarkTombstones.value
      },
      merged
    )
    positions.value = applied.positions
    bookmarks.value = applied.bookmarks
    bookmarkTombstones.value = applied.tombstones
    for (const book of books.value) {
      if (positions.value[book.id]) book.lastLocation = positions.value[book.id]
    }
    await persistAll()
    scheduleAutoSync()

    const localKeys = new Set(books.value.map((b) => bookSyncKey(b)))
    const snapshotKeys = new Set([...Object.keys(doc.positions), ...Object.keys(doc.bookmarks)])
    return {
      updatedCount: applied.updatedCount,
      bookmarkCount: Math.max(0, bookmarkTotal(applied.bookmarks) - bookmarksBefore),
      missingBooks: [...snapshotKeys].filter((key) => !localKeys.has(key)).length
    }
  }

  return {
    books,
    sortedBooks,
    positions,
    bookmarks,
    isInitialized,
    isSyncing,
    lastSyncTime,
    syncStatusMessage,
    lastSyncError,
    bookmarkTombstones,
    remoteOnlyBooks,
    syncDevices,
    deleteFileOnRemove,
    setDeleteFileOnRemove,
    willDeleteFileOnRemove,
    initLibrary,
    seedSampleBooks,
    addBookFromBuffer,
    importFromUrl,
    removeBook,
    saveReadingLocation,
    getBookBookmarks,
    addBookmark,
    removeBookmark,
    syncNow,
    scheduleAutoSync,
    flushAutoSync,
    autoSyncOnStartup,
    isAutoSyncActive,
    syncOnBookOpen,
    transfers,
    queueDownloads,
    retryTransfersNow,
    whenTransfersIdle,
    saveSyncWebDavAccount,
    disconnectSyncWebDav,
    bookDeletions,
    bookDeletionNames,
    isSyncConfigured,
    removeBookEverywhere,
    deleteRemoteBooksEverywhere,
    downloadSyncedBook,
    findNewerRemotePosition,
    refreshRemoteOnlyFromCache,
    exportSyncSnapshot,
    importSyncSnapshot
  }
})

