import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { BookMeta, DeviceSyncDocument } from '@/types'
import * as remoteFetchModule from '@/services/network/remoteFetch'
import {
  bookFileName,
  downloadBookFile,
  MAX_BOOK_UPLOAD_BYTES,
  synchronizeWithWebDav,
  uploadBookFile,
  WEBDAV_SYNC_CACHE_KEY,
  type LocalSyncState
} from '@/services/sync/webdavSync'
import { transferQueueTiming } from '@/services/sync/transferQueue'
import { platformStorage } from '@/services/storage/platformAdapter'
import { removeSyncWebDavPassword, setSyncWebDavPassword } from '@/services/sync/syncAccount'
import { useBookStore } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'

const auth = { username: 'reader', password: 'pw' }
const SERVER = 'https://nas.example/dav'
const BOOKS_DIR = '/dav/home/easyviewer/sync-v2/books/'
const DEVICES_DIR = '/dav/home/easyviewer/sync-v2/devices/'
const TRANSFER_QUEUE_KEY = 'sync_transfer_queue_v1'

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * In-memory WebDAV server behind `remoteFetch` that keeps binary bodies. Each request takes a few
 * milliseconds, and the highest number of requests in flight at once is recorded.
 */
function installFakeWebDav() {
  const dirs = new Set<string>(['/dav/', '/dav/home/'])
  const files = new Map<string, { body: string | Uint8Array; etag: number }>()
  const calls: string[] = []
  const failPaths = new Set<string>()
  let etag = 0
  let inFlight = 0
  const stats = { maxInFlight: 0 }
  vi.spyOn(remoteFetchModule, 'remoteFetch').mockImplementation(async (url, options = {}) => {
    inFlight++
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight)
    try {
      await new Promise((r) => setTimeout(r, 2))
      const path = decodeURIComponent(new URL(url).pathname)
      const method = (options.method || 'GET').toUpperCase()
      calls.push(`${method} ${path}`)
      if (failPaths.has(`${method} ${path}`)) return new Response('', { status: 500 })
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
    } finally {
      inFlight--
    }
  })
  return { dirs, files, calls, failPaths, stats }
}

function prepareServer(dav: ReturnType<typeof installFakeWebDav>) {
  for (const d of ['/dav/home/easyviewer/', '/dav/home/easyviewer/sync-v2/', DEVICES_DIR, BOOKS_DIR]) dav.dirs.add(d)
}

function book(id: string, sha: string, size: number, format: BookMeta['format'] = 'txt'): BookMeta {
  return { id, title: `책 ${id}`, author: '', format, fileSize: size, contentSha256: sha, addedAt: 1, lastOpenedAt: 1 }
}

/** The store as it is once the app has loaded the library (the queue only runs from then on). */
function readyStore() {
  const store = useBookStore()
  store.isInitialized = true
  return store
}

async function useSyncServer() {
  const s = useSettingsStore().settings
  s.syncWebDavUrl = SERVER
  s.syncWebDavUsername = 'reader'
  await setSyncWebDavPassword('pw', { remember: false })
}

beforeEach(async () => {
  Object.assign(transferQueueTiming, { gapMs: 0, waitMs: 5, backoffBaseMs: 30_000, backoffMaxMs: 600_000 })
  await platformStorage.setItem(WEBDAV_SYNC_CACHE_KEY, null)
  await platformStorage.setItem(TRANSFER_QUEUE_KEY, [])
  await platformStorage.setItem('book_deletions_v1', {})
  await platformStorage.setItem('book_deletion_names_v1', {})
  await removeSyncWebDavPassword()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('sync only lists book-file chores; single-file transfers do them', () => {
  it('reports books missing on the server (never the oversized ones) without uploading', async () => {
    const dav = installFakeWebDav()
    const bytes = new TextEncoder().encode('책 본문')
    const sha = await sha256(bytes)
    const state: LocalSyncState = {
      books: [book('small', sha, bytes.length), book('big', 'b'.repeat(64), MAX_BOOK_UPLOAD_BYTES + 1)],
      positions: {},
      bookmarks: {},
      tombstones: {}
    }
    const config = { serverUrl: SERVER, folder: '', auth, deviceLabel: 'Windows' }

    const first = await synchronizeWithWebDav(config, state)
    expect(first.uploadBookIds).toEqual(['small'])
    expect(dav.calls.some((c) => c.startsWith('PUT') && c.includes('/books/'))).toBe(false)

    expect(await uploadBookFile(config, state.books[0], bytes.slice().buffer)).toBe(bookFileName(sha, 'txt'))
    const second = await synchronizeWithWebDav(config, state)
    expect(second.uploadBookIds).toEqual([])
    expect(second.bookFiles).toEqual([bookFileName(sha, 'txt')])

    const downloaded = await downloadBookFile(config, sha, 'txt')
    expect(Array.from(new Uint8Array(downloaded!))).toEqual(Array.from(bytes))
    expect(await downloadBookFile(config, 'c'.repeat(64), 'txt')).toBeNull()
  })

  it('a books-folder problem does not fail the sync of reading data', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    dav.failPaths.add(`PROPFIND ${BOOKS_DIR}`)
    const state: LocalSyncState = { books: [book('x', 'd'.repeat(64), 10)], positions: {}, bookmarks: {}, tombstones: {} }
    const result = await synchronizeWithWebDav({ serverUrl: SERVER, folder: '', auth, deviceLabel: 'Windows' }, state)
    expect(result.bookFilesError).toContain('책 폴더 확인 실패')
    expect([...dav.files.keys()].some((p) => p.startsWith(DEVICES_DIR))).toBe(true)
  })

  it('a quick sync (book open) does not touch books/ at all', async () => {
    const dav = installFakeWebDav()
    const state: LocalSyncState = { books: [book('q', 'e'.repeat(64), 5)], positions: {}, bookmarks: {}, tombstones: {} }
    const result = await synchronizeWithWebDav(
      { serverUrl: SERVER, folder: '', auth, deviceLabel: 'Windows', syncBookFiles: false },
      state
    )
    expect(result.uploadBookIds).toEqual([])
    expect(dav.calls.some((c) => c.includes('/sync-v2/books/'))).toBe(false)
    expect([...dav.files.keys()].some((p) => p.startsWith(DEVICES_DIR))).toBe(true)
  })
})

describe('background transfer queue (store)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('adding books queues their uploads; the queue sends them one at a time, in order', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    await useSyncServer()
    const store = readyStore()
    const a = await store.addBookFromBuffer(new TextEncoder().encode('첫째 책').buffer, '첫째.txt', 'txt')
    const b = await store.addBookFromBuffer(new TextEncoder().encode('둘째 책').buffer, '둘째.txt', 'txt')
    await store.whenTransfersIdle()

    const puts = dav.calls.filter((c) => c.startsWith('PUT') && c.includes('/books/'))
    expect(puts).toEqual([`PUT ${BOOKS_DIR}${a.contentSha256}.txt`, `PUT ${BOOKS_DIR}${b.contentSha256}.txt`])
    expect(dav.stats.maxInFlight).toBe(1)
    expect(store.transfers.history.map((e) => e.ok)).toEqual([true, true])

    // Nothing left for a sync to queue.
    expect((await store.syncNow()).message).not.toContain('올리기 대기')
  })

  it('a sync queues uploads of books whose file is missing on the server', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    await useSyncServer()
    const store = readyStore()
    const a = await store.addBookFromBuffer(new TextEncoder().encode('사라진 책').buffer, '사라진.txt', 'txt')
    await store.whenTransfersIdle()
    await store.syncNow() // the cache now knows the file is on the server
    dav.files.delete(`${BOOKS_DIR}${a.contentSha256}.txt`) // e.g. removed on the NAS by hand

    const outcome = await store.syncNow()
    expect(outcome.message).toContain('책 파일 1개 올리기 대기')
    await store.whenTransfersIdle()
    expect(dav.files.has(`${BOOKS_DIR}${a.contentSha256}.txt`)).toBe(true)
  })

  it('downloads queued from the list arrive one at a time and resume at the other device position', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const books: DeviceSyncDocument['books'] = {}
    const positions: DeviceSyncDocument['positions'] = {}
    const keys: string[] = []
    for (const [i, text] of ['폰 책 하나', '폰 책 둘', '폰 책 셋'].entries()) {
      const bytes = new TextEncoder().encode(text)
      const sha = await sha256(bytes)
      const key = `sha256:${sha}`
      keys.push(key)
      books[key] = { syncKey: key, title: text, author: '', format: 'txt', fileSize: bytes.length, fileName: `${text}.txt`, contentSha256: sha, lastOpenedAt: Date.now() }
      positions[key] = { bookId: key, locator: `offset:${i + 1}`, percentage: 10 * (i + 1), updatedAt: Date.now(), deviceId: 'dev-phone' }
      dav.files.set(`${BOOKS_DIR}${sha}.txt`, { body: bytes, etag: i + 10 })
    }
    const phone: DeviceSyncDocument = {
      schema: 'easyviewer.device-sync', version: 2, deviceId: 'dev-phone', deviceLabel: 'Android', updatedAt: Date.now(),
      books, positions, bookmarks: {}, bookmarkTombstones: {}
    }
    dav.files.set(`${DEVICES_DIR}dev-phone.json`, { body: JSON.stringify(phone), etag: 1 })
    await useSyncServer()

    const store = readyStore()
    await store.syncNow()
    expect(store.remoteOnlyBooks.filter((r) => r.fileOnServer)).toHaveLength(3)

    expect(await store.queueDownloads(keys)).toBe(3)
    // Queuing the same books again adds nothing.
    expect(await store.queueDownloads(keys)).toBe(0)
    await store.whenTransfersIdle()

    const gets = dav.calls.filter((c) => c.startsWith('GET') && c.includes('/books/'))
    expect(gets.map((c) => c.slice(-68, -4))).toEqual(keys.map((k) => k.slice(7)))
    expect(dav.stats.maxInFlight).toBe(1)
    expect(store.remoteOnlyBooks).toHaveLength(0)
    const added = store.books.find((b) => b.title.includes('폰 책 둘'))!
    expect(store.positions[added.id].locator).toBe('offset:2')
  })

  it('a failed transfer pauses the queue and keeps the job; "지금 다시 시도" continues it', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    await useSyncServer()
    const store = readyStore()
    const bytes = new TextEncoder().encode('실패할 책')
    const sha = await sha256(bytes)
    dav.failPaths.add(`PUT ${BOOKS_DIR}${sha}.txt`)
    await store.addBookFromBuffer(bytes.slice().buffer, '실패.txt', 'txt')

    await vi.waitFor(() => expect(store.transfers.pausedUntil).toBeGreaterThan(Date.now()))
    expect(store.transfers.jobs).toHaveLength(1)
    expect(store.transfers.lastError).toContain('500')

    dav.failPaths.clear()
    store.retryTransfersNow()
    await store.whenTransfersIdle()
    expect(dav.files.has(`${BOOKS_DIR}${sha}.txt`)).toBe(true)
    expect(store.transfers.jobs).toHaveLength(0)
  })

  it('a download that can never succeed is dropped and reported, the next one still runs', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const good = new TextEncoder().encode('좋은 책')
    const goodSha = await sha256(good)
    const missingSha = 'f'.repeat(64)
    const info = (sha: string, title: string) => ({ syncKey: `sha256:${sha}`, title, author: '', format: 'txt' as const, fileSize: 5, contentSha256: sha, lastOpenedAt: Date.now() })
    const phone: DeviceSyncDocument = {
      schema: 'easyviewer.device-sync', version: 2, deviceId: 'dev-phone', deviceLabel: 'Android', updatedAt: Date.now(),
      books: { [`sha256:${missingSha}`]: info(missingSha, '없는 책'), [`sha256:${goodSha}`]: info(goodSha, '좋은 책') },
      positions: {
        [`sha256:${missingSha}`]: { bookId: 'x', locator: 'offset:1', percentage: 1, updatedAt: Date.now(), deviceId: 'dev-phone' },
        [`sha256:${goodSha}`]: { bookId: 'y', locator: 'offset:1', percentage: 1, updatedAt: Date.now(), deviceId: 'dev-phone' }
      },
      bookmarks: {}, bookmarkTombstones: {}
    }
    dav.files.set(`${DEVICES_DIR}dev-phone.json`, { body: JSON.stringify(phone), etag: 1 })
    dav.files.set(`${BOOKS_DIR}${goodSha}.txt`, { body: good, etag: 2 })
    await useSyncServer()
    const store = readyStore()
    await store.syncNow()

    await store.queueDownloads([`sha256:${missingSha}`, `sha256:${goodSha}`])
    await store.whenTransfersIdle()

    expect(store.transfers.history.map((e) => [e.title, e.ok])).toEqual([
      ['좋은 책', true],
      ['없는 책', false]
    ])
    expect(store.transfers.pausedUntil).toBe(0)
    expect(store.books.some((b) => b.contentSha256 === goodSha)).toBe(true)
  })

  it('unfinished transfers survive a restart', async () => {
    await platformStorage.setItem(TRANSFER_QUEUE_KEY, [
      { id: 'delete:aa.txt', kind: 'delete', key: `${'a'.repeat(64)}.txt`, title: '남은 삭제', queuedAt: 1, attempts: 2 }
    ])
    const dav = installFakeWebDav()
    prepareServer(dav)
    dav.files.set(`${BOOKS_DIR}${'a'.repeat(64)}.txt`, { body: new TextEncoder().encode('x'), etag: 1 })
    await useSyncServer()
    const store = useBookStore()
    await store.initLibrary()
    await store.whenTransfersIdle()
    expect(dav.files.has(`${BOOKS_DIR}${'a'.repeat(64)}.txt`)).toBe(false)
  })
})

describe('deleting a book on every device', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await useSyncServer()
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

  it('another device deleted it: this device removes it from its library and the server file goes', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const store = readyStore()
    const bytes = new TextEncoder().encode('소설 1-190 본문')
    const old = await store.addBookFromBuffer(bytes.slice().buffer, '소설 1-190.txt', 'txt')
    await store.saveReadingLocation(old.id, 'offset:3', 30)
    await store.whenTransfersIdle()
    const key = `sha256:${old.contentSha256}`
    dav.files.set(`${BOOKS_DIR}${old.contentSha256}.txt`, { body: bytes, etag: 1 })
    dav.files.set(`${DEVICES_DIR}dev-a.json`, { body: JSON.stringify(otherDevice({ [key]: Date.now() + 1000 })), etag: 2 })

    const outcome = await store.syncNow()
    expect(store.books.some((b) => b.id === old.id)).toBe(false)
    expect(store.positions[old.id]).toBeUndefined()
    expect(outcome.message).toContain('다른 기기에서 삭제한 책 1권 정리')
    expect(outcome.message).toContain('서버의 책 파일 1개 삭제 대기')

    await store.whenTransfersIdle()
    expect(dav.calls).toContain(`DELETE ${BOOKS_DIR}${old.contentSha256}.txt`)
    expect(dav.files.has(`${BOOKS_DIR}${old.contentSha256}.txt`)).toBe(false)
    expect(store.transfers.history[0].title).toBe('소설 1-190.txt')
    const ownId = (await import('@/services/sync/syncService')).getOrCreateDeviceId
    const own = JSON.parse(String(dav.files.get(`${DEVICES_DIR}${await ownId()}.json`)!.body)) as DeviceSyncDocument
    expect(own.deletedBooks?.[key]).toBeGreaterThan(0)
    expect(own.deletedBookNames?.[key]).toBe('소설 1-190.txt')
  })

  it('a copy added again after the deletion stays, and its server file is not deleted', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const store = readyStore()
    const bytes = new TextEncoder().encode('다시 추가한 책')
    const kept = await store.addBookFromBuffer(bytes.slice().buffer, '다시.txt', 'txt')
    const key = `sha256:${kept.contentSha256}`
    dav.files.set(`${BOOKS_DIR}${kept.contentSha256}.txt`, { body: bytes, etag: 1 })
    dav.files.set(`${DEVICES_DIR}dev-a.json`, { body: JSON.stringify(otherDevice({ [key]: Date.now() - 3_600_000 })), etag: 2 })

    await store.syncNow()
    await store.whenTransfersIdle()
    expect(store.books.some((b) => b.id === kept.id)).toBe(true)
    expect(dav.calls.some((c) => c.startsWith('DELETE'))).toBe(false)
  })

  it('removeBookEverywhere removes it here, syncs, and the queue deletes the server file', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const store = readyStore()
    const bytes = new TextEncoder().encode('지울 책')
    const gone = await store.addBookFromBuffer(bytes.slice().buffer, '지울.txt', 'txt')
    await store.whenTransfersIdle()
    dav.files.set(`${BOOKS_DIR}${gone.contentSha256}.txt`, { body: bytes, etag: 1 })

    await store.removeBookEverywhere(gone.id)
    await vi.waitFor(() => expect(dav.calls).toContain(`DELETE ${BOOKS_DIR}${gone.contentSha256}.txt`))
    expect(store.books.some((b) => b.id === gone.id)).toBe(false)
    expect(store.bookDeletions[`sha256:${gone.contentSha256}`]).toBeGreaterThan(0)
    expect(store.bookDeletionNames[`sha256:${gone.contentSha256}`]).toBe('지울.txt')
    await vi.waitFor(() => expect(store.transfers.history[0]?.kind).toBe('delete'))
    expect(store.transfers.history[0].title).toBe('지울.txt')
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

    const store = readyStore()
    await store.syncNow()
    expect(store.remoteOnlyBooks.map((r) => r.info.syncKey)).toEqual([key])

    await store.deleteRemoteBooksEverywhere([key])
    expect(store.remoteOnlyBooks).toHaveLength(0)
    await vi.waitFor(() => expect(dav.files.has(`${BOOKS_DIR}${sha}.txt`)).toBe(false), { timeout: 3000 })
    await vi.waitFor(() => expect(store.transfers.history[0]?.kind).toBe('delete'))
    expect(store.transfers.history[0].title).toBe('소설 1-190.txt')
    await vi.waitFor(() => expect(store.isSyncing).toBe(false))
  })

  it('uses deletedBookNames from another device when this device never had the book locally', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const sha = '1'.repeat(64)
    const key = `sha256:${sha}`
    dav.files.set(`${BOOKS_DIR}${sha}.epub`, { body: new TextEncoder().encode('epub'), etag: 1 })
    dav.files.set(
      `${DEVICES_DIR}dev-a.json`,
      {
        body: JSON.stringify({
          ...otherDevice({ [key]: Date.now() }),
          deletedBookNames: { [key]: '다른기기에서 삭제한 책.epub' }
        }),
        etag: 2
      }
    )

    const store = readyStore()
    await store.syncNow()
    await store.whenTransfersIdle()
    expect(dav.files.has(`${BOOKS_DIR}${sha}.epub`)).toBe(false)
    expect(store.transfers.history[0]).toMatchObject({
      kind: 'delete',
      title: '다른기기에서 삭제한 책.epub',
      ok: true
    })
  })
})

describe('useBookStore: receiving a book read on another device', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await useSyncServer()
  })

  it('refuses a downloaded file whose content does not match', async () => {
    const dav = installFakeWebDav()
    prepareServer(dav)
    const sha = 'e'.repeat(64)
    const key = `sha256:${sha}`
    const phone: DeviceSyncDocument = {
      schema: 'easyviewer.device-sync', version: 2, deviceId: 'dev-phone', deviceLabel: 'Android', updatedAt: Date.now(),
      books: { [key]: { syncKey: key, title: '바뀐 책', author: '', format: 'txt', fileSize: 3, contentSha256: sha, lastOpenedAt: 1 } },
      positions: {}, bookmarks: {}, bookmarkTombstones: {}
    }
    dav.files.set(`${DEVICES_DIR}dev-phone.json`, { body: JSON.stringify(phone), etag: 1 })
    dav.files.set(`${BOOKS_DIR}${sha}.txt`, { body: new TextEncoder().encode('xyz'), etag: 2 })

    const store = readyStore()
    await store.syncNow()
    await expect(store.downloadSyncedBook(key)).rejects.toThrow('SHA-256 불일치')
    expect(store.books.some((b) => b.contentSha256 === sha)).toBe(false)
  })
})
