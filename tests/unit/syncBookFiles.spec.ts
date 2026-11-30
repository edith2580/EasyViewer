import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { BookMeta, DeviceSyncDocument } from '@/types'
import * as remoteFetchModule from '@/services/network/remoteFetch'
import {
  bookFileName,
  downloadBookFile,
  MAX_BOOK_UPLOAD_BYTES,
  synchronizeWithWebDav,
  WEBDAV_SYNC_CACHE_KEY,
  type LocalSyncState
} from '@/services/sync/webdavSync'
import { platformStorage } from '@/services/storage/platformAdapter'
import { removeSyncWebDavPassword, setSyncWebDavPassword } from '@/services/sync/syncAccount'
import { useBookStore } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'

const auth = { username: 'reader', password: 'pw' }
const SERVER = 'https://nas.example/dav'
const BOOKS_DIR = '/dav/home/easyviewer/sync-v2/books/'
const DEVICES_DIR = '/dav/home/easyviewer/sync-v2/devices/'

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** In-memory WebDAV server behind `remoteFetch` that keeps binary bodies. */
function installFakeWebDav() {
  const dirs = new Set<string>(['/dav/', '/dav/home/'])
  const files = new Map<string, { body: string | Uint8Array; etag: number }>()
  const calls: string[] = []
  let etag = 0
  vi.spyOn(remoteFetchModule, 'remoteFetch').mockImplementation(async (url, options = {}) => {
    const path = decodeURIComponent(new URL(url).pathname)
    const method = (options.method || 'GET').toUpperCase()
    calls.push(`${method} ${path}`)
    if (options.headers?.Authorization !== `Basic ${btoa('reader:pw')}`) return new Response('', { status: 401 })
    if (method === 'PROPFIND') {
      if (!dirs.has(path)) return new Response('', { status: 404 })
      const entries =
        options.headers?.Depth === '1'
          ? [...files.entries()].filter(([p]) => p.startsWith(path) && !p.slice(path.length).includes('/'))
          : []
      const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>${entries
        .map(([p, f]) => `<d:response><d:href>${p}</d:href><d:propstat><d:prop><d:getetag>"${f.etag}"</d:getetag></d:prop></d:propstat></d:response>`)
        .join('')}</d:multistatus>`
      return new Response(xml, { status: 207 })
    }
    if (method === 'MKCOL') {
      if (dirs.has(path)) return new Response('', { status: 405 })
      dirs.add(path)
      return new Response('', { status: 201 })
    }
    if (method === 'PUT') {
      const body = options.body instanceof Uint8Array ? options.body.slice() : String(options.body)
      files.set(path, { body, etag: ++etag })
      return new Response('', { status: 201 })
    }
    if (method === 'GET') {
      const f = files.get(path)
      return f ? new Response(f.body, { status: 200 }) : new Response('', { status: 404 })
    }
    if (method === 'DELETE') {
      return files.delete(path) ? new Response(null, { status: 204 }) : new Response('', { status: 404 })
    }
    return new Response('', { status: 405 })
  })
  return { dirs, files, calls }
}

function book(id: string, sha: string, size: number, format: BookMeta['format'] = 'txt'): BookMeta {
  return { id, title: `책 ${id}`, author: '', format, fileSize: size, contentSha256: sha, addedAt: 1, lastOpenedAt: 1 }
}

describe('book files in the WebDAV sync folder', () => {
  beforeEach(async () => {
    await platformStorage.setItem(WEBDAV_SYNC_CACHE_KEY, null)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uploads each library book once and can download it again', async () => {
    const dav = installFakeWebDav()
    const bytes = new TextEncoder().encode('책 본문')
    const sha = await sha256(bytes)
    const tooBig = book('big', 'b'.repeat(64), MAX_BOOK_UPLOAD_BYTES + 1)
    const state: LocalSyncState = {
      books: [book('small', sha, bytes.length), tooBig],
      positions: {},
      bookmarks: {},
      tombstones: {}
    }
    const loadBookBinary = vi.fn(async (b: BookMeta) => (b.id === 'small' ? bytes.slice().buffer : null))
    const config = { serverUrl: SERVER, folder: '', auth, deviceLabel: 'Windows', loadBookBinary }

    const first = await synchronizeWithWebDav(config, state)
    expect(first.bookFilesUploaded).toBe(1)
    expect(first.bookFiles).toEqual([bookFileName(sha, 'txt')])
    // The large book is never read, let alone uploaded.
    expect(loadBookBinary).toHaveBeenCalledTimes(1)
    expect(dav.files.has(`${BOOKS_DIR}${sha}.txt`)).toBe(true)

    const second = await synchronizeWithWebDav(config, state)
    expect(second.bookFilesUploaded).toBe(0)
    expect(loadBookBinary).toHaveBeenCalledTimes(1)

    const downloaded = await downloadBookFile({ serverUrl: SERVER, folder: '', auth }, sha, 'txt')
    expect(Array.from(new Uint8Array(downloaded!))).toEqual(Array.from(bytes))
    expect(await downloadBookFile({ serverUrl: SERVER, folder: '', auth }, 'c'.repeat(64), 'txt')).toBeNull()
  })

  it('a failed book upload does not fail the sync of reading data', async () => {
    const dav = installFakeWebDav()
    const state: LocalSyncState = { books: [book('x', 'd'.repeat(64), 10)], positions: {}, bookmarks: {}, tombstones: {} }
    const result = await synchronizeWithWebDav(
      {
        serverUrl: SERVER,
        folder: '',
        auth,
        deviceLabel: 'Windows',
        loadBookBinary: async () => {
          throw new Error('파일을 읽을 수 없음')
        }
      },
      state
    )
    expect(result.bookFilesUploaded).toBe(0)
    expect(result.bookUploadError).toContain('파일을 읽을 수 없음')
    expect([...dav.files.keys()].some((p) => p.startsWith(DEVICES_DIR))).toBe(true)
  })
})

describe('useBookStore: receiving a book read on another device', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await platformStorage.setItem(WEBDAV_SYNC_CACHE_KEY, null)
    await removeSyncWebDavPassword()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('downloads the file into the library and resumes at the other device position', async () => {
    const dav = installFakeWebDav()
    const bytes = new TextEncoder().encode('다른 기기에서 읽던 책의 본문')
    const sha = await sha256(bytes)
    const key = `sha256:${sha}`
    const phone: DeviceSyncDocument = {
      schema: 'easyviewer.device-sync',
      version: 2,
      deviceId: 'dev-phone',
      deviceLabel: 'Android',
      updatedAt: Date.now(),
      books: {
        [key]: { syncKey: key, title: '폰에서 읽는 책', author: '', format: 'txt', fileSize: bytes.length, fileName: '폰책.txt', contentSha256: sha, lastOpenedAt: Date.now() }
      },
      positions: {
        [key]: { bookId: key, locator: 'offset:9', percentage: 45, chapterTitle: '제2장', updatedAt: Date.now(), deviceId: 'dev-phone' }
      },
      bookmarks: {},
      bookmarkTombstones: {}
    }
    for (const d of ['/dav/home/easyviewer/', '/dav/home/easyviewer/sync-v2/', DEVICES_DIR, BOOKS_DIR]) dav.dirs.add(d)
    dav.files.set(`${DEVICES_DIR}dev-phone.json`, { body: JSON.stringify(phone), etag: 1 })
    dav.files.set(`${BOOKS_DIR}${sha}.txt`, { body: bytes, etag: 2 })

    const s = useSettingsStore().settings
    s.syncWebDavUrl = SERVER
    s.syncWebDavUsername = 'reader'
    await setSyncWebDavPassword('pw', { remember: false })

    const store = useBookStore()
    await store.syncNow()
    expect(store.remoteOnlyBooks).toHaveLength(1)
    expect(store.remoteOnlyBooks[0].fileOnServer).toBe(true)

    const added = await store.downloadSyncedBook(key)
    expect(added.fileName).toBe('폰책.txt')
    expect(added.contentSha256).toBe(sha)
    expect(store.positions[added.id]).toMatchObject({ locator: 'offset:9', chapterTitle: '제2장' })
    expect(store.remoteOnlyBooks).toHaveLength(0)
  })

  it('refuses a downloaded file whose content does not match', async () => {
    const dav = installFakeWebDav()
    const sha = 'e'.repeat(64)
    const key = `sha256:${sha}`
    const phone: DeviceSyncDocument = {
      schema: 'easyviewer.device-sync',
      version: 2,
      deviceId: 'dev-phone',
      deviceLabel: 'Android',
      updatedAt: Date.now(),
      books: { [key]: { syncKey: key, title: '바뀐 책', author: '', format: 'txt', fileSize: 3, contentSha256: sha, lastOpenedAt: 1 } },
      positions: {},
      bookmarks: {},
      bookmarkTombstones: {}
    }
    for (const d of ['/dav/home/easyviewer/', '/dav/home/easyviewer/sync-v2/', DEVICES_DIR, BOOKS_DIR]) dav.dirs.add(d)
    dav.files.set(`${DEVICES_DIR}dev-phone.json`, { body: JSON.stringify(phone), etag: 1 })
    dav.files.set(`${BOOKS_DIR}${sha}.txt`, { body: new TextEncoder().encode('xyz'), etag: 2 })

    const s = useSettingsStore().settings
    s.syncWebDavUrl = SERVER
    s.syncWebDavUsername = 'reader'
    await setSyncWebDavPassword('pw', { remember: false })

    const store = useBookStore()
    await store.syncNow()
    await expect(store.downloadSyncedBook(key)).rejects.toThrow('SHA-256 불일치')
    expect(store.books.some((b) => b.contentSha256 === sha)).toBe(false)
  })
})

describe('deleting a book on every device', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await platformStorage.setItem(WEBDAV_SYNC_CACHE_KEY, null)
    await platformStorage.setItem('book_deletions_v1', {})
    await removeSyncWebDavPassword()
    const s = useSettingsStore().settings
    s.syncWebDavUrl = SERVER
    s.syncWebDavUsername = 'reader'
    await setSyncWebDavPassword('pw', { remember: false })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function otherDevice(deletedBooks: Record<string, number>, books: DeviceSyncDocument['books'] = {}): DeviceSyncDocument {
    return {
      schema: 'easyviewer.device-sync',
      version: 2,
      deviceId: 'dev-a',
      deviceLabel: 'Windows',
      updatedAt: Date.now(),
      books,
      positions: {},
      bookmarks: {},
      bookmarkTombstones: {},
      deletedBooks
    }
  }

  function prepareServer(dav: ReturnType<typeof installFakeWebDav>) {
    for (const d of ['/dav/home/easyviewer/', '/dav/home/easyviewer/sync-v2/', DEVICES_DIR, BOOKS_DIR]) dav.dirs.add(d)
  }

  it('another device deleted it: this device removes it from its library and the server file goes', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const store = useBookStore()
    const bytes = new TextEncoder().encode('소설 1-190 본문')
    const old = await store.addBookFromBuffer(bytes.slice().buffer, '소설 1-190.txt', 'txt')
    await store.saveReadingLocation(old.id, 'offset:3', 30)
    const key = `sha256:${old.contentSha256}`
    dav.files.set(`${BOOKS_DIR}${old.contentSha256}.txt`, { body: bytes, etag: 1 })
    dav.files.set(`${DEVICES_DIR}dev-a.json`, { body: JSON.stringify(otherDevice({ [key]: Date.now() + 1000 })), etag: 2 })

    const outcome = await store.syncNow()

    expect(store.books.some((b) => b.id === old.id)).toBe(false)
    expect(store.positions[old.id]).toBeUndefined()
    expect(outcome.message).toContain('다른 기기에서 삭제한 책 1권 정리')
    expect(dav.calls).toContain(`DELETE ${BOOKS_DIR}${old.contentSha256}.txt`)
    expect(dav.files.has(`${BOOKS_DIR}${old.contentSha256}.txt`)).toBe(false)
    // The deletion is passed on in this device's own document.
    const ownId = (await import('@/services/sync/syncService')).getOrCreateDeviceId
    const own = JSON.parse(String(dav.files.get(`${DEVICES_DIR}${await ownId()}.json`)!.body)) as DeviceSyncDocument
    expect(own.deletedBooks?.[key]).toBeGreaterThan(0)
  })

  it('a copy added again after the deletion stays, and its server file is not deleted', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const store = useBookStore()
    const bytes = new TextEncoder().encode('다시 추가한 책')
    const book = await store.addBookFromBuffer(bytes.slice().buffer, '다시.txt', 'txt')
    const key = `sha256:${book.contentSha256}`
    dav.files.set(`${BOOKS_DIR}${book.contentSha256}.txt`, { body: bytes, etag: 1 })
    // Deleted an hour before this copy was added.
    dav.files.set(`${DEVICES_DIR}dev-a.json`, { body: JSON.stringify(otherDevice({ [key]: Date.now() - 3_600_000 })), etag: 2 })

    await store.syncNow()

    expect(store.books.some((b) => b.id === book.id)).toBe(true)
    expect(dav.calls.some((c) => c.startsWith('DELETE'))).toBe(false)
  })

  it('removeBookEverywhere removes it here, syncs, and deletes the server file', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const store = useBookStore()
    const bytes = new TextEncoder().encode('지울 책')
    const book = await store.addBookFromBuffer(bytes.slice().buffer, '지울.txt', 'txt')
    dav.files.set(`${BOOKS_DIR}${book.contentSha256}.txt`, { body: bytes, etag: 1 })

    await store.removeBookEverywhere(book.id)
    await vi.waitFor(() => expect(dav.calls).toContain(`DELETE ${BOOKS_DIR}${book.contentSha256}.txt`))

    expect(store.books.some((b) => b.id === book.id)).toBe(false)
    expect(store.bookDeletions[`sha256:${book.contentSha256}`]).toBeGreaterThan(0)
    await vi.waitFor(() => expect(store.isSyncing).toBe(false))
  })

  it('a book only another device has disappears from the list once deleted everywhere', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const sha = 'f'.repeat(64)
    const key = `sha256:${sha}`
    const info = { syncKey: key, title: '소설 1-190', author: '', format: 'txt' as const, fileSize: 5, contentSha256: sha, lastOpenedAt: Date.now() - 60_000 }
    dav.files.set(`${DEVICES_DIR}dev-a.json`, { body: JSON.stringify({ ...otherDevice({}), books: { [key]: info }, positions: { [key]: { bookId: key, locator: 'offset:1', percentage: 1, updatedAt: Date.now() - 60_000, deviceId: 'dev-a' } } }), etag: 1 })
    dav.files.set(`${BOOKS_DIR}${sha}.txt`, { body: new TextEncoder().encode('xxxxx'), etag: 2 })

    const store = useBookStore()
    await store.syncNow()
    expect(store.remoteOnlyBooks.map((r) => r.info.syncKey)).toEqual([key])

    await store.deleteRemoteBooksEverywhere([key])
    expect(store.remoteOnlyBooks).toHaveLength(0)
    await vi.waitFor(() => expect(dav.files.has(`${BOOKS_DIR}${sha}.txt`)).toBe(false))
    await vi.waitFor(() => expect(store.isSyncing).toBe(false))
  })
})
