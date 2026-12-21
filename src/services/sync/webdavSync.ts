import type {
  BookMeta,
  BookmarkItem,
  DeviceSyncDocument,
  ReadingLocation,
  RemoteBookState,
  SyncDeviceSummary,
  SyncedBookInfo
} from '@/types'
import { platformStorage } from '@/services/storage/platformAdapter'
import { t } from '@/i18n'
import {
  createWebDavCollection,
  deleteWebDavFile,
  ensureWebDavCollections,
  getWebDavBinary,
  getWebDavJson,
  joinWebDavUrl,
  listWebDavFiles,
  listWebDavJsonFiles,
  putWebDavBinary,
  putWebDavJson,
  splitWebDavFolder,
  type WebDavAuth
} from '@/services/network/webdavSyncTransport'
import { getOrCreateDeviceId, sanitizeBookmarks, sanitizeReadingPositions } from './syncService'

/** Local cache of the other devices' documents (skips re-downloading unchanged files). */
export const WEBDAV_SYNC_CACHE_KEY = 'webdav_sync_cache_v2'
export const DEFAULT_WEBDAV_SYNC_FOLDER = '/home/easyviewer'
/**
 * Book files are uploaded once to `<folder>/sync-v2/books/<sha256>.<txt|epub>` so a device that
 * does not have the book can fetch it. Larger books are not uploaded (network layer PUT limit).
 */
export const MAX_BOOK_UPLOAD_BYTES = 64 * 1024 * 1024
const BOOK_FILE_NAME = /^[0-9a-f]{64}\.(?:txt|epub)$/

/** Server file name of a book: `<sha256>.<format>`. */
export function bookFileName(sha256: string, format: BookMeta['format']): string {
  return `${sha256}.${format}`
}

/** URL of the books folder (`.../sync-v2/books/`). */
export function bookFilesDirUrl(serverUrl: string, folder: string): string {
  const base = folder.trim() || DEFAULT_WEBDAV_SYNC_FOLDER
  return joinWebDavUrl(serverUrl, [...splitWebDavFolder(base), 'sync-v2', 'books'], true)
}
/** Bookmark deletion records older than this are dropped. */
export const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000
/** Upload limit for this device's document (the network layer caps request bodies at 1 MiB). */
export const MAX_DEVICE_DOCUMENT_BYTES = 900 * 1024

const SYNC_KEY_PATTERN = /^(?:sha256:[0-9a-f]{64}|id:[A-Za-z0-9_.:-]{1,200})$/
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const MAX_TEXT = 1_000
const MAX_TOMBSTONES_PER_BOOK = 4_000

/** bookId → bookmark locator → deletion time (ms). */
export type BookmarkTombstones = Record<string, Record<string, number>>

export interface LocalSyncState {
  books: BookMeta[]
  /** Keyed by local bookId. */
  positions: Record<string, ReadingLocation>
  bookmarks: Record<string, BookmarkItem[]>
  tombstones: BookmarkTombstones
  /** syncKey → time this device (or one it heard from) deleted the book on every device. */
  deletedBooks?: Record<string, number>
  /** syncKey → file name of a book deleted on every device, for readable transfer logs. */
  deletedBookNames?: Record<string, string>
}

export interface MergedSyncState {
  books: Record<string, SyncedBookInfo>
  positions: Record<string, ReadingLocation>
  bookmarks: Record<string, BookmarkItem[]>
  tombstones: Record<string, Record<string, number>>
  /** deviceId → label, for "read on <device>" hints. */
  deviceLabels: Record<string, string>
  /** syncKey → newest "deleted on every device" time. */
  deletedBooks: Record<string, number>
  /** syncKey → file name of a deleted book, for readable transfer logs. */
  deletedBookNames: Record<string, string>
}

export interface AppliedSyncState {
  positions: Record<string, ReadingLocation>
  bookmarks: Record<string, BookmarkItem[]>
  tombstones: BookmarkTombstones
  /** Local books whose reading position was replaced by a newer one from another device. */
  updatedCount: number
  remoteOnly: RemoteBookState[]
  /** Local books deleted on every device (by another device): remove them from this library. */
  removedBookIds: string[]
  /** All known "deleted on every device" records, to keep and pass on. */
  deletedBooks: Record<string, number>
  /** Known file names of deleted books, to keep and pass on. */
  deletedBookNames: Record<string, string>
}

interface CachedDeviceDoc {
  version: string
  doc: DeviceSyncDocument
}

export interface WebDavSyncCache {
  /** `<server url>|<folder>`: the cache is dropped when the sync target changes. */
  target: string
  syncedAt: number
  docs: Record<string, CachedDeviceDoc>
  devices: SyncDeviceSummary[]
  /** Server file names (`<sha256>.<format>`) of the book files in `sync-v2/books/`. */
  bookFiles?: string[]
}

export interface WebDavSyncConfig {
  serverUrl: string
  folder: string
  auth: WebDavAuth
  deviceLabel: string
  /**
   * `false` for a quick sync (reading data only): the books folder is not listed and no book file
   * is uploaded or deleted. Default `true`.
   */
  syncBookFiles?: boolean
}

export interface WebDavSyncResult extends AppliedSyncState {
  devices: SyncDeviceSummary[]
  uploadedBytes: number
  /** Library books whose file is not on the server yet (for the transfer queue). */
  uploadBookIds: string[]
  /** Server book files of books deleted on every device (for the transfer queue). */
  deleteFileNames: string[]
  /** Why the books folder could not be checked, if it could not (the reading data was synced). */
  bookFilesError?: string
  bookFiles: string[]
}

/** SHA-256 of a book read elsewhere (from its info, or from its `sha256:` sync key). */
export function remoteBookSha256(item: RemoteBookState): string | undefined {
  if (isSha256Hex(item.info.contentSha256)) return item.info.contentSha256
  const fromKey = item.info.syncKey.startsWith('sha256:') ? item.info.syncKey.slice(7) : ''
  return isSha256Hex(fromKey) ? fromKey : undefined
}

/** Marks which books read elsewhere have their file on the server. */
export function markServerFiles(remoteOnly: RemoteBookState[], bookFiles: Iterable<string>): RemoteBookState[] {
  const names = new Set(bookFiles)
  return remoteOnly.map((item) => {
    const sha = remoteBookSha256(item)
    const fileOnServer = Boolean(sha && names.has(bookFileName(sha, item.info.format)))
    return { ...item, fileOnServer }
  })
}

/**
 * Lists the books folder (creating it if missing) and works out the book-file chores without doing
 * them: library books whose file is not on the server yet, and server files of books deleted on
 * every device. The transfer queue carries them out one at a time.
 */
async function inspectBookFiles(
  config: WebDavSyncConfig,
  books: BookMeta[],
  /** syncKeys deleted on every device (no device has opened or re-added them since). */
  deletedKeys: Set<string>
): Promise<{ bookFiles: string[]; uploadBookIds: string[]; deleteFileNames: string[] }> {
  const dirUrl = bookFilesDirUrl(config.serverUrl, config.folder)
  let listing = await listWebDavFiles(dirUrl, config.auth, BOOK_FILE_NAME)
  if (listing === null) {
    await createWebDavCollection(dirUrl, config.auth)
    listing = []
  }
  const onServer = new Set(listing.map((entry) => entry.name))
  const deleteFileNames = [...onServer].filter((name) => deletedKeys.has(`sha256:${name.slice(0, 64)}`))
  const uploadBookIds: string[] = []
  for (const book of books) {
    if (!isSha256Hex(book.contentSha256)) continue
    if (deletedKeys.has(bookSyncKey(book))) continue
    if (book.fileSize > MAX_BOOK_UPLOAD_BYTES) continue
    if (!onServer.has(bookFileName(book.contentSha256, book.format))) uploadBookIds.push(book.id)
  }
  return { bookFiles: [...onServer], uploadBookIds, deleteFileNames }
}

/** Uploads one library book's file to `sync-v2/books/<sha256>.<format>` (overwriting it). */
export async function uploadBookFile(
  config: Pick<WebDavSyncConfig, 'serverUrl' | 'folder' | 'auth'>,
  book: Pick<BookMeta, 'contentSha256' | 'format'>,
  buffer: ArrayBuffer
): Promise<string> {
  if (!isSha256Hex(book.contentSha256)) throw new Error(t('sync.book.noHash'))
  if (buffer.byteLength === 0) throw new Error(t('sync.book.empty'))
  if (buffer.byteLength > MAX_BOOK_UPLOAD_BYTES) throw new Error(t('sync.book.tooLarge'))
  const name = bookFileName(book.contentSha256, book.format)
  await putWebDavBinary(
    joinWebDavUrl(bookFilesDirUrl(config.serverUrl, config.folder), [name]),
    new Uint8Array(buffer),
    book.format === 'epub' ? 'application/epub+zip' : 'text/plain',
    config.auth
  )
  return name
}

/** Deletes one book file (`<sha256>.<format>`) from `sync-v2/books/`; already gone is fine. */
export async function deleteBookFile(
  config: Pick<WebDavSyncConfig, 'serverUrl' | 'folder' | 'auth'>,
  name: string
): Promise<void> {
  if (!BOOK_FILE_NAME.test(name)) throw new Error(t('sync.book.badDeleteName'))
  await deleteWebDavFile(joinWebDavUrl(bookFilesDirUrl(config.serverUrl, config.folder), [name]), config.auth)
}

/** Records a change to the server's book files in the sync cache (after a queued transfer). */
export async function updateCachedBookFiles(change: { add?: string; remove?: string }): Promise<string[]> {
  const cache = await loadWebDavSyncCache()
  if (!cache) return []
  const names = new Set(cache.bookFiles ?? [])
  if (change.add) names.add(change.add)
  if (change.remove) names.delete(change.remove)
  const bookFiles = [...names]
  await platformStorage.setItem<WebDavSyncCache>(WEBDAV_SYNC_CACHE_KEY, { ...cache, bookFiles })
  return bookFiles
}

/** Downloads a book file from `sync-v2/books/`; `null` when it is not on the server. */
export async function downloadBookFile(
  config: Pick<WebDavSyncConfig, 'serverUrl' | 'folder' | 'auth'>,
  sha256: string,
  format: BookMeta['format']
): Promise<ArrayBuffer | null> {
  if (!isSha256Hex(sha256)) throw new Error(t('sync.book.badHash'))
  const url = joinWebDavUrl(bookFilesDirUrl(config.serverUrl, config.folder), [bookFileName(sha256, format)])
  return getWebDavBinary(url, config.auth, 256 * 1024 * 1024)
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function text(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Device-independent book key: SHA-256 of the whole file when known (same file → same key on
 * every device, whatever its name), otherwise the local id.
 */
export function bookSyncKey(book: Pick<BookMeta, 'id' | 'contentSha256'>): string {
  return isSha256Hex(book.contentSha256) ? `sha256:${book.contentSha256}` : `id:${book.id}`
}

/** At most this many book deletion records are kept and shared (newest first). */
const MAX_DELETED_BOOKS = 5_000

/** Latest activity on a local book: a deletion older than this does not remove it. */
export function localBookActivity(book: Pick<BookMeta, 'addedAt' | 'lastOpenedAt'>): number {
  return Math.max(book.addedAt || 0, book.lastOpenedAt || 0)
}

/** Merges deletion records into `target` (newest time wins), dropping expired ones. */
function mergeDeletedBooks(
  target: Record<string, number>,
  source: Record<string, number> | undefined,
  cutoff: number
): void {
  for (const [key, at] of Object.entries(source || {})) {
    if (!SYNC_KEY_PATTERN.test(key) || !Number.isFinite(at) || at < cutoff) continue
    if ((target[key] ?? -Infinity) < at) target[key] = at
  }
}

/** Keeps the newest `MAX_DELETED_BOOKS` records. */
function capDeletedBooks(map: Record<string, number>): Record<string, number> {
  const entries = Object.entries(map)
  if (entries.length <= MAX_DELETED_BOOKS) return map
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, MAX_DELETED_BOOKS))
}

/** Readable file name of a book (e.g. `소설 1-190.txt`), used when displaying server deletions. */
export function bookDisplayFileName(
  book: Pick<BookMeta | SyncedBookInfo, 'title' | 'format' | 'fileName'>
): string {
  const raw = book.fileName?.trim()
  if (raw) return raw.slice(0, MAX_TEXT)
  return `${book.title.trim() || t('sync.book.untitled')}.${book.format}`.slice(0, MAX_TEXT)
}

/** Merges deleted-book file names into `target` (keeps valid sync keys and non-empty names). */
function mergeDeletedBookNames(
  target: Record<string, string>,
  source: Record<string, string> | undefined
): void {
  for (const [key, rawName] of Object.entries(source || {})) {
    if (!SYNC_KEY_PATTERN.test(key) || typeof rawName !== 'string') continue
    const clean = rawName.trim().slice(0, MAX_TEXT)
    if (clean && !target[key]) target[key] = clean
  }
}

/** Keeps deleted-book file names only for keys still present in `deletedBooks`. */
function pruneDeletedBookNames(
  names: Record<string, string>,
  deletedBooks: Record<string, number>
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of Object.keys(deletedBooks)) {
    const clean = names[key]?.trim().slice(0, MAX_TEXT)
    if (clean) out[key] = clean
  }
  return out
}

/** Only http(s) URLs without embedded credentials are shared with other devices. */
function shareableSourceUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
      return undefined
    }
    return url.toString().slice(0, 2048)
  } catch {
    return undefined
  }
}

function toBookInfo(book: BookMeta, syncKey: string): SyncedBookInfo {
  const sourceUrl = shareableSourceUrl(book.sourceUrl)
  return {
    syncKey,
    title: book.title.slice(0, MAX_TEXT),
    author: book.author.slice(0, MAX_TEXT),
    format: book.format,
    fileSize: book.fileSize,
    ...(book.fileName ? { fileName: book.fileName.slice(0, MAX_TEXT) } : {}),
    ...(isSha256Hex(book.contentSha256) ? { contentSha256: book.contentSha256 } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    lastOpenedAt: book.lastOpenedAt || book.addedAt || 0
  }
}

/** Union by locator; the newest copy of a locator wins; deleted (tombstoned) entries drop out. */
function mergeBookmarkLists(
  lists: BookmarkItem[][],
  tombstones: Record<string, number> | undefined,
  bookId: string
): BookmarkItem[] {
  const byLocator = new Map<string, BookmarkItem>()
  for (const list of lists) {
    for (const item of list) {
      const prev = byLocator.get(item.locator)
      if (!prev || item.createdAt > prev.createdAt) byLocator.set(item.locator, item)
    }
  }
  return Array.from(byLocator.values())
    .filter((item) => !(tombstones && (tombstones[item.locator] ?? -Infinity) >= item.createdAt))
    .map((item) => ({ ...item, bookId }))
    .sort((a, b) => b.createdAt - a.createdAt)
}

function mergeTombstoneMaps(
  target: Record<string, number>,
  source: Record<string, number> | undefined,
  cutoff: number
): void {
  for (const [locator, deletedAt] of Object.entries(source || {})) {
    if (deletedAt < cutoff) continue
    if ((target[locator] ?? -Infinity) < deletedAt) target[locator] = deletedAt
  }
}

function newerLocation(a: ReadingLocation | undefined, b: ReadingLocation | undefined) {
  if (!a) return b
  if (!b) return a
  return b.updatedAt > a.updatedAt ? b : a
}

function documentBytes(doc: DeviceSyncDocument): number {
  return new TextEncoder().encode(JSON.stringify(doc)).length
}

/** Drops the least recently read books until the document fits the upload limit. */
function trimDocument(doc: DeviceSyncDocument, maxBytes: number): DeviceSyncDocument {
  if (documentBytes(doc) <= maxBytes) return doc
  const keys = Object.keys(doc.books).sort((a, b) => {
    const ra = Math.max(doc.positions[a]?.updatedAt ?? 0, doc.books[a]?.lastOpenedAt ?? 0)
    const rb = Math.max(doc.positions[b]?.updatedAt ?? 0, doc.books[b]?.lastOpenedAt ?? 0)
    return ra - rb
  })
  const trimmed: DeviceSyncDocument = {
    ...doc,
    books: { ...doc.books },
    positions: { ...doc.positions },
    bookmarks: { ...doc.bookmarks },
    bookmarkTombstones: { ...doc.bookmarkTombstones }
  }
  // Remove in batches so huge libraries don't re-serialize once per book.
  let index = 0
  while (index < keys.length && documentBytes(trimmed) > maxBytes) {
    const batch = Math.max(1, Math.ceil((keys.length - index) / 10))
    for (const key of keys.slice(index, index + batch)) {
      delete trimmed.books[key]
      delete trimmed.positions[key]
      delete trimmed.bookmarks[key]
      delete trimmed.bookmarkTombstones[key]
    }
    index += batch
  }
  return trimmed
}

/**
 * Converts this device's library state (keyed by local bookId) into its sync document (keyed by
 * syncKey). Only books with a reading position, bookmarks or bookmark deletions are included.
 */
export function buildDeviceDocument(
  state: LocalSyncState,
  deviceId: string,
  deviceLabel: string,
  now = Date.now(),
  maxBytes = MAX_DEVICE_DOCUMENT_BYTES
): DeviceSyncDocument {
  const cutoff = now - TOMBSTONE_TTL_MS
  const doc: DeviceSyncDocument = {
    schema: 'easyviewer.device-sync',
    version: 2,
    deviceId,
    deviceLabel: deviceLabel.slice(0, 64),
    updatedAt: now,
    books: {},
    positions: {},
    bookmarks: {},
    bookmarkTombstones: {}
  }
  const bookmarkLists: Record<string, BookmarkItem[][]> = {}

  const deleted = state.deletedBooks || {}
  for (const book of state.books) {
    const key = bookSyncKey(book)
    const position = state.positions[book.id]
    const marks = state.bookmarks[book.id] || []
    const graves = state.tombstones[book.id]
    // A book added again after it was deleted everywhere is listed even unread, so other devices
    // see it is back and do not delete its file on the server.
    const revived = deleted[key] !== undefined && localBookActivity(book) > deleted[key]
    if (!position && marks.length === 0 && !(graves && Object.keys(graves).length) && !revived) continue

    const info = toBookInfo(book, key)
    const prevInfo = doc.books[key]
    if (!prevInfo || info.lastOpenedAt > prevInfo.lastOpenedAt) doc.books[key] = info

    const best = newerLocation(doc.positions[key], position && { ...position, bookId: key })
    if (best) doc.positions[key] = best

    if (marks.length) (bookmarkLists[key] ||= []).push(marks)
    if (graves) mergeTombstoneMaps((doc.bookmarkTombstones[key] ||= {}), graves, cutoff)
  }

  for (const key of Object.keys(doc.books)) {
    const graves = doc.bookmarkTombstones[key]
    if (graves && Object.keys(graves).length === 0) delete doc.bookmarkTombstones[key]
    const merged = mergeBookmarkLists(bookmarkLists[key] || [], graves, key)
    if (merged.length) doc.bookmarks[key] = merged
  }

  const deletions: Record<string, number> = {}
  mergeDeletedBooks(deletions, deleted, cutoff)
  if (Object.keys(deletions).length) {
    const cappedDeletions = capDeletedBooks(deletions)
    doc.deletedBooks = cappedDeletions
    const deletionNames: Record<string, string> = {}
    mergeDeletedBookNames(deletionNames, state.deletedBookNames)
    const prunedNames = pruneDeletedBookNames(deletionNames, cappedDeletions)
    if (Object.keys(prunedNames).length) doc.deletedBookNames = prunedNames
  }

  return trimDocument(doc, maxBytes)
}

/** Validates a device document downloaded from the server; `null` when it is unusable. */
export function sanitizeDeviceDocument(raw: unknown): DeviceSyncDocument | null {
  const rec = asRecord(raw)
  if (!rec || rec.schema !== 'easyviewer.device-sync' || rec.version !== 2) return null
  if (typeof rec.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(rec.deviceId)) return null

  const books: Record<string, SyncedBookInfo> = {}
  for (const [key, value] of Object.entries(asRecord(rec.books) || {})) {
    const info = asRecord(value)
    if (!SYNC_KEY_PATTERN.test(key) || !info) continue
    const format = info.format === 'epub' || info.format === 'txt' ? info.format : null
    if (!format) continue
    const sourceUrl = shareableSourceUrl(text(info.sourceUrl, 2048))
    const fileName = text(info.fileName)
    books[key] = {
      syncKey: key,
      title: text(info.title) || t('sync.book.untitled'),
      author: text(info.author) ?? '',
      format,
      fileSize: Math.max(0, finite(info.fileSize) ?? 0),
      ...(fileName ? { fileName } : {}),
      ...(isSha256Hex(info.contentSha256) ? { contentSha256: info.contentSha256 } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      lastOpenedAt: finite(info.lastOpenedAt) ?? 0
    }
  }

  const deletedBooks: Record<string, number> = {}
  for (const [key, value] of Object.entries(asRecord(rec.deletedBooks) || {})) {
    const at = finite(value)
    if (SYNC_KEY_PATTERN.test(key) && at !== undefined) deletedBooks[key] = at
  }
  const cappedDeletedBooks = Object.keys(deletedBooks).length ? capDeletedBooks(deletedBooks) : null
  const deletedBookNames: Record<string, string> = {}
  if (cappedDeletedBooks) {
    for (const [key, value] of Object.entries(asRecord(rec.deletedBookNames) || {})) {
      const name = text(value)?.trim()
      if (SYNC_KEY_PATTERN.test(key) && name && cappedDeletedBooks[key] !== undefined) {
        deletedBookNames[key] = name
      }
    }
  }

  const positions: Record<string, ReadingLocation> = {}
  for (const [key, loc] of Object.entries(sanitizeReadingPositions(rec.positions))) {
    if (SYNC_KEY_PATTERN.test(key)) positions[key] = loc
  }
  const bookmarks: Record<string, BookmarkItem[]> = {}
  for (const [key, list] of Object.entries(sanitizeBookmarks(rec.bookmarks))) {
    if (SYNC_KEY_PATTERN.test(key) && list.length) bookmarks[key] = list
  }
  const bookmarkTombstones: Record<string, Record<string, number>> = {}
  for (const [key, value] of Object.entries(asRecord(rec.bookmarkTombstones) || {})) {
    const map = asRecord(value)
    if (!SYNC_KEY_PATTERN.test(key) || !map) continue
    const clean: Record<string, number> = {}
    let count = 0
    for (const [locator, deletedAt] of Object.entries(map)) {
      if (count >= MAX_TOMBSTONES_PER_BOOK) break
      const at = finite(deletedAt)
      if (at === undefined || !locator || locator.length > 4096 || locator === '__proto__') continue
      clean[locator] = at
      count++
    }
    if (count) bookmarkTombstones[key] = clean
  }

  return {
    schema: 'easyviewer.device-sync',
    version: 2,
    deviceId: rec.deviceId,
    deviceLabel: text(rec.deviceLabel, 64) || t('device.unknown'),
    updatedAt: finite(rec.updatedAt) ?? 0,
    books,
    positions,
    bookmarks,
    bookmarkTombstones,
    ...(cappedDeletedBooks ? { deletedBooks: cappedDeletedBooks } : {}),
    ...(Object.keys(deletedBookNames).length ? { deletedBookNames } : {})
  }
}

/**
 * Merges several device documents: newest reading position per book, bookmark union minus
 * deletions, newest deletion time per locator, most recently opened book info.
 */
export function mergeDeviceDocuments(docs: DeviceSyncDocument[], now = Date.now()): MergedSyncState {
  const cutoff = now - TOMBSTONE_TTL_MS
  const merged: MergedSyncState = {
    books: {},
    positions: {},
    bookmarks: {},
    tombstones: {},
    deviceLabels: {},
    deletedBooks: {},
    deletedBookNames: {}
  }
  const bookmarkLists: Record<string, BookmarkItem[][]> = {}

  for (const doc of docs) {
    merged.deviceLabels[doc.deviceId] = doc.deviceLabel
    mergeDeletedBooks(merged.deletedBooks, doc.deletedBooks, cutoff)
    mergeDeletedBookNames(merged.deletedBookNames, doc.deletedBookNames)
    for (const [key, info] of Object.entries(doc.books)) {
      const prev = merged.books[key]
      if (!prev || info.lastOpenedAt > prev.lastOpenedAt) merged.books[key] = info
    }
    for (const [key, loc] of Object.entries(doc.positions)) {
      const best = newerLocation(merged.positions[key], loc)
      if (best) merged.positions[key] = best
    }
    for (const [key, list] of Object.entries(doc.bookmarks)) {
      ;(bookmarkLists[key] ||= []).push(list)
    }
    for (const [key, graves] of Object.entries(doc.bookmarkTombstones)) {
      mergeTombstoneMaps((merged.tombstones[key] ||= {}), graves, cutoff)
    }
  }

  for (const [key, info] of Object.entries(merged.books)) {
    if (merged.deletedBooks[key] !== undefined && !merged.deletedBookNames[key]) {
      merged.deletedBookNames[key] = bookDisplayFileName(info)
    }
  }
  merged.deletedBookNames = pruneDeletedBookNames(merged.deletedBookNames, merged.deletedBooks)

  for (const [key, lists] of Object.entries(bookmarkLists)) {
    merged.bookmarks[key] = mergeBookmarkLists(lists, merged.tombstones[key], key)
  }
  return merged
}

/**
 * Maps the merged (syncKey-based) state back onto this device's library (bookId-based). Books
 * that only other devices have are returned in `remoteOnly`.
 */
export function applyMergedState(state: LocalSyncState, merged: MergedSyncState): AppliedSyncState {
  const positions: Record<string, ReadingLocation> = { ...state.positions }
  const bookmarks: Record<string, BookmarkItem[]> = { ...state.bookmarks }
  const tombstones: BookmarkTombstones = { ...state.tombstones }
  const localKeys = new Set<string>()
  let updatedCount = 0
  const cutoff = Date.now() - TOMBSTONE_TTL_MS
  const deletedBooks: Record<string, number> = {}
  mergeDeletedBooks(deletedBooks, merged.deletedBooks, cutoff)
  mergeDeletedBooks(deletedBooks, state.deletedBooks, cutoff)
  const deletedBookNames: Record<string, string> = {}
  mergeDeletedBookNames(deletedBookNames, state.deletedBookNames)
  mergeDeletedBookNames(deletedBookNames, merged.deletedBookNames)
  const removedBookIds: string[] = []

  for (const book of state.books) {
    const key = bookSyncKey(book)
    // Deleted on every device after this copy was last added or opened: it goes too.
    if (deletedBooks[key] !== undefined && deletedBooks[key] >= localBookActivity(book)) {
      removedBookIds.push(book.id)
      if (!deletedBookNames[key]) deletedBookNames[key] = bookDisplayFileName(book)
      continue
    }
    localKeys.add(key)

    const remoteLoc = merged.positions[key]
    const localLoc = positions[book.id]
    if (remoteLoc && (!localLoc || remoteLoc.updatedAt > localLoc.updatedAt)) {
      positions[book.id] = { ...remoteLoc, bookId: book.id }
      updatedCount++
    }

    const graves = merged.tombstones[key]
    if (graves && Object.keys(graves).length) tombstones[book.id] = { ...graves }

    const list = mergeBookmarkLists(
      [bookmarks[book.id] || [], merged.bookmarks[key] || []],
      graves,
      book.id
    )
    if (list.length || bookmarks[book.id]) bookmarks[book.id] = list
  }

  const remoteOnly: RemoteBookState[] = []
  for (const [key, info] of Object.entries(merged.books)) {
    if (localKeys.has(key)) continue
    if (deletedBooks[key] !== undefined && deletedBooks[key] >= info.lastOpenedAt) {
      if (!deletedBookNames[key]) deletedBookNames[key] = bookDisplayFileName(info)
      continue
    }
    const location = merged.positions[key]
    remoteOnly.push({
      info,
      ...(location ? { location, deviceLabel: merged.deviceLabels[location.deviceId] } : {}),
      bookmarkCount: merged.bookmarks[key]?.length ?? 0
    })
  }
  remoteOnly.sort(
    (a, b) =>
      Math.max(b.location?.updatedAt ?? 0, b.info.lastOpenedAt) -
      Math.max(a.location?.updatedAt ?? 0, a.info.lastOpenedAt)
  )

  const cappedDeletedBooks = capDeletedBooks(deletedBooks)
  return {
    positions,
    bookmarks,
    tombstones,
    updatedCount,
    remoteOnly,
    removedBookIds,
    deletedBooks: cappedDeletedBooks,
    deletedBookNames: pruneDeletedBookNames(deletedBookNames, cappedDeletedBooks)
  }
}

/**
 * Folds a finished sync result into the library state *as it is now*: the user may have kept
 * reading or edited bookmarks while the network round trip was running, and those newer local
 * changes must not be overwritten by the (older) snapshot the sync started from.
 */
export function reconcileWithCurrent(
  current: Omit<LocalSyncState, 'books'>,
  applied: Pick<AppliedSyncState, 'positions' | 'bookmarks' | 'tombstones'>
): Omit<LocalSyncState, 'books'> {
  const positions: Record<string, ReadingLocation> = { ...applied.positions }
  for (const [bookId, loc] of Object.entries(current.positions)) {
    const best = newerLocation(positions[bookId], loc)
    if (best) positions[bookId] = best
  }

  const tombstones: BookmarkTombstones = {}
  for (const source of [applied.tombstones, current.tombstones]) {
    for (const [bookId, graves] of Object.entries(source)) {
      mergeTombstoneMaps((tombstones[bookId] ||= {}), graves, -Infinity)
    }
  }

  const bookmarks: Record<string, BookmarkItem[]> = {}
  const ids = new Set([...Object.keys(applied.bookmarks), ...Object.keys(current.bookmarks)])
  for (const bookId of ids) {
    bookmarks[bookId] = mergeBookmarkLists(
      [applied.bookmarks[bookId] || [], current.bookmarks[bookId] || []],
      tombstones[bookId],
      bookId
    )
  }
  return { positions, bookmarks, tombstones }
}

function cacheTarget(serverUrl: string, folder: string): string {
  return `${serverUrl.trim().replace(/\/+$/, '')}|${splitWebDavFolder(folder).join('/')}`
}

export async function loadWebDavSyncCache(): Promise<WebDavSyncCache | null> {
  const cache = await platformStorage.getItem<WebDavSyncCache | null>(WEBDAV_SYNC_CACHE_KEY, null)
  return cache && typeof cache === 'object' && cache.docs ? cache : null
}

export async function clearWebDavSyncCache(): Promise<void> {
  await platformStorage.setItem(WEBDAV_SYNC_CACHE_KEY, null)
}

/**
 * Other devices' merged state from the last successful sync (no network). Used to resume a book
 * at another device's position as soon as the same file is imported here.
 */
export async function getCachedRemoteState(): Promise<MergedSyncState | null> {
  const cache = await loadWebDavSyncCache()
  if (!cache) return null
  const docs = Object.values(cache.docs)
    .map((entry) => sanitizeDeviceDocument(entry.doc))
    .filter((doc): doc is DeviceSyncDocument => doc !== null)
  return docs.length ? mergeDeviceDocuments(docs) : null
}

/**
 * One WebDAV sync round: make sure the folder exists, download the other devices' documents that
 * changed, merge them with this device's state, upload this device's merged document.
 *
 * Remote layout: `<folder>/sync-v2/devices/<deviceId>.json`. Each device only ever writes its
 * own file, so concurrent syncs from several devices can never overwrite each other.
 */
export async function synchronizeWithWebDav(
  config: WebDavSyncConfig,
  state: LocalSyncState
): Promise<WebDavSyncResult> {
  const deviceId = await getOrCreateDeviceId()
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new Error(t('sync.badDeviceId'))
  }
  const folder = config.folder.trim() || DEFAULT_WEBDAV_SYNC_FOLDER
  const segments = [...splitWebDavFolder(folder), 'sync-v2', 'devices']
  const dirUrl = joinWebDavUrl(config.serverUrl, segments, true)

  await ensureWebDavCollections(config.serverUrl, segments, config.auth)
  const entries = await listWebDavJsonFiles(dirUrl, config.auth)

  const target = cacheTarget(config.serverUrl, folder)
  const previous = await loadWebDavSyncCache()
  const prevDocs = previous?.target === target ? previous.docs : {}
  const docs: Record<string, CachedDeviceDoc> = {}
  const ownName = `${deviceId}.json`

  for (const entry of entries) {
    if (entry.name === ownName) continue
    const cached = prevDocs[entry.name]
    if (cached && cached.version === entry.version) {
      const doc = sanitizeDeviceDocument(cached.doc)
      if (doc) {
        docs[entry.name] = { version: entry.version, doc }
        continue
      }
    }
    const raw = await getWebDavJson(joinWebDavUrl(dirUrl, [entry.name]), config.auth)
    const doc = sanitizeDeviceDocument(raw)
    if (doc && doc.deviceId !== deviceId) docs[entry.name] = { version: entry.version, doc }
  }

  const now = Date.now()
  const localDoc = buildDeviceDocument(state, deviceId, config.deviceLabel, now)
  const remoteDocs = Object.values(docs).map((d) => d.doc)
  const merged = mergeDeviceDocuments([localDoc, ...remoteDocs], now)
  const applied = applyMergedState(state, merged)
  // Backfill deleted file names from the previous cached device documents if an older client
  // deleted a book without sending `deletedBookNames`.
  const deletedBookNames = { ...applied.deletedBookNames }
  for (const cached of Object.values(prevDocs)) {
    const prevDoc = sanitizeDeviceDocument(cached.doc)
    if (!prevDoc) continue
    mergeDeletedBookNames(deletedBookNames, prevDoc.deletedBookNames)
    for (const [key, info] of Object.entries(prevDoc.books)) {
      if (applied.deletedBooks[key] !== undefined && !deletedBookNames[key]) {
        deletedBookNames[key] = bookDisplayFileName(info)
      }
    }
  }
  const finalDeletedBookNames = pruneDeletedBookNames(deletedBookNames, applied.deletedBooks)
  const removedIds = new Set(applied.removedBookIds)
  const keptBooks = state.books.filter((book) => !removedIds.has(book.id))

  const outgoing = buildDeviceDocument(
    {
      books: keptBooks,
      positions: applied.positions,
      bookmarks: applied.bookmarks,
      tombstones: applied.tombstones,
      deletedBooks: applied.deletedBooks,
      deletedBookNames: finalDeletedBookNames
    },
    deviceId,
    config.deviceLabel,
    now
  )
  const body = JSON.stringify(outgoing)
  await putWebDavJson(joinWebDavUrl(dirUrl, [ownName]), body, config.auth)

  const devices: SyncDeviceSummary[] = [
    { deviceId, deviceLabel: config.deviceLabel, updatedAt: now, isThisDevice: true },
    ...remoteDocs
      .map((doc) => ({
        deviceId: doc.deviceId,
        deviceLabel: doc.deviceLabel,
        updatedAt: doc.updatedAt,
        isThisDevice: false
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  ]

  // Book files go last, and only as a to-do list: the transfer queue uploads and deletes them one at
  // a time in the background, so a sync stays short and a failed upload does not fail the sync.
  // A deleted book's file stays only while some device still has it (opened or re-added after the
  // deletion): that device lists it in its document, so it shows up in `merged.books` here.
  const deletedKeys = new Set(
    Object.entries(applied.deletedBooks)
      .filter(([key, at]) => !merged.books[key] || merged.books[key].lastOpenedAt <= at)
      .filter(([key]) => !keptBooks.some((book) => bookSyncKey(book) === key))
      .map(([key]) => key)
  )
  const cachedBookFiles = previous?.target === target ? previous.bookFiles ?? [] : []
  let books: { bookFiles: string[]; uploadBookIds: string[]; deleteFileNames: string[]; error?: string }
  try {
    books =
      config.syncBookFiles === false
        ? { bookFiles: cachedBookFiles, uploadBookIds: [], deleteFileNames: [] }
        : await inspectBookFiles({ ...config, folder }, keptBooks, deletedKeys)
  } catch (err) {
    books = {
      bookFiles: cachedBookFiles,
      uploadBookIds: [],
      deleteFileNames: [],
      error: err instanceof Error ? err.message : String(err)
    }
  }

  await platformStorage.setItem<WebDavSyncCache>(WEBDAV_SYNC_CACHE_KEY, {
    target,
    syncedAt: now,
    docs,
    devices,
    bookFiles: books.bookFiles
  })

  return {
    ...applied,
    deletedBookNames: finalDeletedBookNames,
    remoteOnly: markServerFiles(applied.remoteOnly, books.bookFiles),
    devices,
    uploadedBytes: new TextEncoder().encode(body).length,
    uploadBookIds: books.uploadBookIds,
    deleteFileNames: books.deleteFileNames,
    ...(books.error ? { bookFilesError: t('sync.booksFolderFailed', { error: books.error }) } : {}),
    bookFiles: books.bookFiles
  }
}
