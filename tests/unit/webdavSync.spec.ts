import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { BookMeta, BookmarkItem, DeviceSyncDocument, ReadingLocation } from '@/types'
import * as remoteFetchModule from '@/services/network/remoteFetch'
import {
  joinWebDavUrl,
  parseWebDavJsonListing
} from '@/services/network/webdavSyncTransport'
import {
  applyMergedState,
  bookSyncKey,
  buildDeviceDocument,
  DEFAULT_WEBDAV_SYNC_FOLDER,
  mergeDeviceDocuments,
  reconcileWithCurrent,
  sanitizeDeviceDocument,
  synchronizeWithWebDav,
  TOMBSTONE_TTL_MS,
  WEBDAV_SYNC_CACHE_KEY,
  type LocalSyncState
} from '@/services/sync/webdavSync'
import { getOrCreateDeviceId } from '@/services/sync/syncService'
import { platformStorage } from '@/services/storage/platformAdapter'
import { useBookStore } from '@/stores/useBookStore'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)

function book(id: string, sha?: string, extra: Partial<BookMeta> = {}): BookMeta {
  return {
    id,
    title: `책 ${id}`,
    author: '저자',
    format: 'txt',
    fileSize: 100,
    fileName: `${id}.txt`,
    ...(sha ? { contentSha256: sha } : {}),
    addedAt: 1,
    lastOpenedAt: 10,
    ...extra
  }
}

function loc(bookId: string, locator: string, updatedAt: number, deviceId = 'dev-local'): ReadingLocation {
  return { bookId, locator, percentage: 10, chapterTitle: '제1장', updatedAt, deviceId }
}

function mark(bookId: string, locator: string, createdAt: number): BookmarkItem {
  return { id: `bm-${locator}`, bookId, locator, percentage: 5, title: '책갈피', excerpt: '', createdAt }
}

function remoteDoc(deviceId: string, patch: Partial<DeviceSyncDocument>): DeviceSyncDocument {
  return {
    schema: 'easyviewer.device-sync',
    version: 2,
    deviceId,
    deviceLabel: 'Android',
    updatedAt: 5_000,
    books: {},
    positions: {},
    bookmarks: {},
    bookmarkTombstones: {},
    ...patch
  }
}

describe('webdavSync: keys and documents', () => {
  it('keys books by whole-file SHA-256, falling back to the local id', () => {
    expect(bookSyncKey(book('book-1', SHA_A))).toBe(`sha256:${SHA_A}`)
    expect(bookSyncKey(book('book-2'))).toBe('id:book-2')
    expect(bookSyncKey(book('book-3', 'not-a-hash'))).toBe('id:book-3')
  })

  it('builds a document with only read books, keyed by syncKey, without local paths', () => {
    const state: LocalSyncState = {
      books: [
        book('read', SHA_A, { storedPath: 'C:/secret/path.txt', sourceUrl: 'https://nas.example/b.txt' }),
        book('unread', SHA_B)
      ],
      positions: { read: loc('read', 'offset:50', 2_000) },
      bookmarks: { read: [mark('read', 'offset:10', 1_500)] },
      tombstones: {}
    }
    const doc = buildDeviceDocument(state, 'dev-local', 'Windows', 3_000)
    const key = `sha256:${SHA_A}`
    expect(Object.keys(doc.books)).toEqual([key])
    expect(doc.positions[key]).toMatchObject({ bookId: key, locator: 'offset:50', chapterTitle: '제1장' })
    expect(doc.bookmarks[key][0].bookId).toBe(key)
    expect(doc.books[key].sourceUrl).toBe('https://nas.example/b.txt')
    expect(JSON.stringify(doc)).not.toContain('secret')
  })

  it('merges two local copies of the same file into one entry', () => {
    const state: LocalSyncState = {
      books: [book('copy-1', SHA_A), book('copy-2', SHA_A)],
      positions: { 'copy-1': loc('copy-1', 'offset:1', 100), 'copy-2': loc('copy-2', 'offset:2', 200) },
      bookmarks: {},
      tombstones: {}
    }
    const doc = buildDeviceDocument(state, 'dev-local', 'Windows', 300)
    expect(Object.keys(doc.positions)).toHaveLength(1)
    expect(doc.positions[`sha256:${SHA_A}`].locator).toBe('offset:2')
  })

  it('drops the least recently read books to stay under the size limit', () => {
    const books: BookMeta[] = []
    const positions: Record<string, ReadingLocation> = {}
    for (let i = 0; i < 50; i++) {
      const sha = i.toString(16).padStart(64, '0')
      books.push(book(`b${i}`, sha, { title: 'x'.repeat(500) }))
      positions[`b${i}`] = loc(`b${i}`, `offset:${i}`, 1_000 + i)
    }
    const doc = buildDeviceDocument({ books, positions, bookmarks: {}, tombstones: {} }, 'dev-1', 'Web', 5_000, 8_000)
    expect(new TextEncoder().encode(JSON.stringify(doc)).length).toBeLessThanOrEqual(8_000)
    const kept = Object.values(doc.positions).map((p) => Number(p.locator.split(':')[1]))
    expect(kept.length).toBeGreaterThan(0)
    expect(Math.max(...kept)).toBe(49) // newest stays
    expect(kept).not.toContain(0) // oldest goes first
  })

  it('rejects malformed or hostile documents and keeps valid parts', () => {
    expect(sanitizeDeviceDocument(null)).toBeNull()
    expect(sanitizeDeviceDocument({ schema: 'other', version: 2, deviceId: 'd' })).toBeNull()
    expect(
      sanitizeDeviceDocument({ schema: 'easyviewer.device-sync', version: 2, deviceId: '../evil' })
    ).toBeNull()

    const raw = JSON.parse(
      JSON.stringify({
        schema: 'easyviewer.device-sync',
        version: 2,
        deviceId: 'dev-remote',
        deviceLabel: 'iOS',
        updatedAt: 9,
        books: {
          [`sha256:${SHA_A}`]: { title: '정상', format: 'epub', fileSize: 1, lastOpenedAt: 2, sourceUrl: 'https://u:p@host/x' },
          'not-a-key': { title: '키 오류', format: 'txt' },
          [`sha256:${SHA_B}`]: { title: '형식 오류', format: 'exe' }
        },
        positions: { [`sha256:${SHA_A}`]: loc('x', 'epubcfi(/6/2)', 7), bad: loc('x', 'y', 1) },
        bookmarkTombstones: { [`sha256:${SHA_A}`]: { 'offset:1': 5, 'offset:2': 'nope' } }
      })
    )
    const doc = sanitizeDeviceDocument(raw)!
    expect(Object.keys(doc.books)).toEqual([`sha256:${SHA_A}`])
    expect(doc.books[`sha256:${SHA_A}`].sourceUrl).toBeUndefined() // credentials in URL are dropped
    expect(Object.keys(doc.positions)).toEqual([`sha256:${SHA_A}`])
    expect(doc.bookmarkTombstones[`sha256:${SHA_A}`]).toEqual({ 'offset:1': 5 })
  })
})

describe('webdavSync: merging', () => {
  const key = `sha256:${SHA_A}`

  it('keeps the newest position across devices and labels its device', () => {
    const local = remoteDoc('dev-local', { deviceLabel: 'Windows', positions: { [key]: loc(key, 'offset:10', 100, 'dev-local') } })
    const phone = remoteDoc('dev-phone', { deviceLabel: 'Android', positions: { [key]: loc(key, 'offset:90', 200, 'dev-phone') } })
    const merged = mergeDeviceDocuments([local, phone], 1_000)
    expect(merged.positions[key].locator).toBe('offset:90')
    expect(merged.deviceLabels[merged.positions[key].deviceId]).toBe('Android')
  })

  it('does not resurrect deleted bookmarks, but keeps ones re-added after the deletion', () => {
    const now = 10_000
    const a = remoteDoc('dev-a', {
      bookmarks: { [key]: [mark(key, 'offset:1', 100), mark(key, 'offset:2', 9_000)] }
    })
    const b = remoteDoc('dev-b', {
      bookmarkTombstones: { [key]: { 'offset:1': 500, 'offset:2': 800 } }
    })
    const merged = mergeDeviceDocuments([a, b], now)
    expect(merged.bookmarks[key].map((m) => m.locator)).toEqual(['offset:2'])
  })

  it('forgets bookmark deletions older than the retention period', () => {
    const now = TOMBSTONE_TTL_MS + 50_000
    const doc = remoteDoc('dev-a', { bookmarkTombstones: { [key]: { 'offset:1': 10, 'offset:2': now - 1 } } })
    expect(mergeDeviceDocuments([doc], now).tombstones[key]).toEqual({ 'offset:2': now - 1 })
  })

  it('applies newer remote positions to local books and lists books only other devices have', () => {
    const state: LocalSyncState = {
      books: [book('local-a', SHA_A)],
      positions: { 'local-a': loc('local-a', 'offset:1', 100) },
      bookmarks: { 'local-a': [mark('local-a', 'offset:3', 50)] },
      tombstones: {}
    }
    const keyC = `sha256:${SHA_C}`
    const merged = mergeDeviceDocuments(
      [
        buildDeviceDocument(state, 'dev-local', 'Windows', 1_000),
        remoteDoc('dev-phone', {
          deviceLabel: 'iOS',
          books: {
            [keyC]: { syncKey: keyC, title: '폰에만 있는 책', author: '', format: 'epub', fileSize: 1, lastOpenedAt: 400 }
          },
          positions: {
            [key]: loc(key, 'offset:77', 300, 'dev-phone'),
            [keyC]: loc(keyC, 'epubcfi(/6/4)', 400, 'dev-phone')
          },
          bookmarks: { [key]: [mark(key, 'offset:9', 250)] }
        })
      ],
      1_000
    )
    const applied = applyMergedState(state, merged)
    expect(applied.updatedCount).toBe(1)
    expect(applied.positions['local-a']).toMatchObject({ bookId: 'local-a', locator: 'offset:77' })
    expect(applied.bookmarks['local-a'].map((m) => m.locator)).toEqual(['offset:9', 'offset:3'])
    expect(applied.bookmarks['local-a'].every((m) => m.bookId === 'local-a')).toBe(true)
    expect(applied.remoteOnly).toHaveLength(1)
    expect(applied.remoteOnly[0]).toMatchObject({ deviceLabel: 'iOS', info: { title: '폰에만 있는 책' } })
  })

  it('keeps changes made while the sync was running', () => {
    const synced = {
      positions: { b: loc('b', 'offset:5', 100) },
      bookmarks: { b: [mark('b', 'offset:1', 10), mark('b', 'offset:2', 20)] },
      tombstones: {}
    }
    const current = {
      positions: { b: loc('b', 'offset:8', 200) },
      bookmarks: { b: [mark('b', 'offset:2', 20), mark('b', 'offset:3', 30)] },
      tombstones: { b: { 'offset:1': 25 } }
    }
    const next = reconcileWithCurrent(current, synced)
    expect(next.positions.b.locator).toBe('offset:8')
    expect(next.bookmarks.b.map((m) => m.locator)).toEqual(['offset:3', 'offset:2'])
  })
})

describe('webdavSyncTransport helpers', () => {
  it('joins and encodes folder segments, rejecting traversal', () => {
    expect(joinWebDavUrl('https://h/dav/', ['/Easy Viewer/', 'sync-v2'], true)).toBe(
      'https://h/dav/Easy%20Viewer/sync-v2/'
    )
    expect(() => joinWebDavUrl('https://h/dav', ['../etc'])).toThrow()
  })

  it('lists only plain *.json files from a PROPFIND response', () => {
    const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/sync-v2/devices/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>/dav/sync-v2/devices/dev-abc.json</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag></d:prop></d:propstat></d:response>
      <d:response><d:href>/dav/sync-v2/devices/notes.txt</d:href></d:response>
      <d:response><d:href>/dav/sync-v2/devices/..%2Fevil.json</d:href></d:response>
    </d:multistatus>`
    expect(parseWebDavJsonListing(xml)).toEqual([{ name: 'dev-abc.json', version: '"e1"' }])
  })
})

/** Minimal in-memory WebDAV server behind `remoteFetch`. */
function installFakeWebDav() {
  const dirs = new Set<string>(['/dav/'])
  const files = new Map<string, { body: string | Uint8Array; etag: number }>()
  let etag = 0
  const calls: string[] = []

  const spy = vi.spyOn(remoteFetchModule, 'remoteFetch').mockImplementation(async (url, options = {}) => {
    const path = decodeURIComponent(new URL(url).pathname)
    const method = (options.method || 'GET').toUpperCase()
    calls.push(`${method} ${path}`)
    if (options.headers?.Authorization !== `Basic ${btoa('reader:pw')}`) {
      return new Response('', { status: 401 })
    }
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
      dirs.add(path)
      return new Response('', { status: 201 })
    }
    if (method === 'PUT') {
      files.set(path, { body: options.body instanceof Uint8Array ? options.body.slice() : String(options.body), etag: ++etag })
      return new Response('', { status: 201 })
    }
    if (method === 'GET') {
      const f = files.get(path)
      return f ? new Response(f.body, { status: 200 }) : new Response('', { status: 404 })
    }
    return new Response('', { status: 405 })
  })
  return { dirs, files, calls, spy }
}

describe('synchronizeWithWebDav (fake server)', () => {
  const auth = { username: 'reader', password: 'pw' }
  const devicesDir = '/dav/home/easyviewer/sync-v2/devices/'

  beforeEach(async () => {
    await platformStorage.setItem(WEBDAV_SYNC_CACHE_KEY, null)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('creates the folder, merges the other device, uploads its own file, and skips unchanged downloads', async () => {
    const dav = installFakeWebDav()
    const key = `sha256:${SHA_A}`
    const phone = remoteDoc('dev-phone', {
      deviceLabel: 'Android',
      books: { [key]: { syncKey: key, title: '책', author: '', format: 'txt', fileSize: 1, lastOpenedAt: 900 } },
      positions: { [key]: loc(key, 'offset:999', Date.now() + 60_000, 'dev-phone') }
    })
    dav.dirs.add('/dav/home/').add('/dav/home/easyviewer/').add('/dav/home/easyviewer/sync-v2/').add(devicesDir)
    dav.files.set(`${devicesDir}dev-phone.json`, { body: JSON.stringify(phone), etag: 100 })

    const state: LocalSyncState = {
      books: [book('local', SHA_A)],
      positions: { local: loc('local', 'offset:1', 100) },
      bookmarks: {},
      tombstones: {}
    }
    const config = { serverUrl: 'https://nas.example/dav', folder: DEFAULT_WEBDAV_SYNC_FOLDER, auth, deviceLabel: 'Windows' }
    const result = await synchronizeWithWebDav(config, state)

    expect(result.positions.local.locator).toBe('offset:999')
    expect(result.devices.map((d) => d.deviceLabel)).toEqual(['Windows', 'Android'])
    const ownId = await getOrCreateDeviceId()
    const uploaded = JSON.parse(dav.files.get(`${devicesDir}${ownId}.json`)!.body) as DeviceSyncDocument
    expect(uploaded.deviceId).toBe(ownId)
    expect(uploaded.positions[key].locator).toBe('offset:999')

    dav.calls.length = 0
    await synchronizeWithWebDav(config, state)
    expect(dav.calls).not.toContain(`GET ${devicesDir}dev-phone.json`)
  })

  it('stores sync files under /home/easyviewer by default (and when the folder is left empty)', async () => {
    expect(DEFAULT_WEBDAV_SYNC_FOLDER).toBe('/home/easyviewer')
    const dav = installFakeWebDav()
    const state: LocalSyncState = { books: [], positions: {}, bookmarks: {}, tombstones: {} }
    await synchronizeWithWebDav(
      { serverUrl: 'https://nas.example/dav', folder: '  ', auth, deviceLabel: 'macOS' },
      state
    )
    expect(dav.calls.filter((c) => c.startsWith('MKCOL'))).toEqual([
      'MKCOL /dav/home/',
      'MKCOL /dav/home/easyviewer/',
      'MKCOL /dav/home/easyviewer/sync-v2/',
      'MKCOL /dav/home/easyviewer/sync-v2/devices/',
      'MKCOL /dav/home/easyviewer/sync-v2/books/'
    ])
    const ownId = await getOrCreateDeviceId()
    expect(dav.files.has(`/dav/home/easyviewer/sync-v2/devices/${ownId}.json`)).toBe(true)
  })

  it('creates missing folders with MKCOL and reports authentication failures', async () => {
    const dav = installFakeWebDav()
    const state: LocalSyncState = { books: [], positions: {}, bookmarks: {}, tombstones: {} }
    await synchronizeWithWebDav(
      { serverUrl: 'https://nas.example/dav', folder: 'Books/Sync', auth, deviceLabel: 'iOS' },
      state
    )
    expect(dav.calls.filter((c) => c.startsWith('MKCOL'))).toEqual([
      'MKCOL /dav/Books/',
      'MKCOL /dav/Books/Sync/',
      'MKCOL /dav/Books/Sync/sync-v2/',
      'MKCOL /dav/Books/Sync/sync-v2/devices/',
      'MKCOL /dav/Books/Sync/sync-v2/books/'
    ])

    await expect(
      synchronizeWithWebDav(
        { serverUrl: 'https://nas.example/dav', folder: 'Books/Sync', auth: { username: 'reader', password: 'wrong' }, deviceLabel: 'iOS' },
        state
      )
    ).rejects.toThrow(/인증 실패/)
  })

  it('treats a 405 folder check as missing and explains a folder that cannot be created (Synology root)', async () => {
    const dav = installFakeWebDav()
    // Synology/Apache: PROPFIND or MKCOL outside a shared folder → 405. Only /dav/home/ is a share.
    dav.dirs.add('/dav/home/')
    const inner = dav.spy.getMockImplementation()!
    dav.spy.mockImplementation(async (url, options = {}) => {
      const path = decodeURIComponent(new URL(url).pathname)
      const method = (options.method || 'GET').toUpperCase()
      if (!path.startsWith('/dav/home/') && (method === 'PROPFIND' || method === 'MKCOL')) {
        dav.calls.push(`${method} ${path}`)
        return new Response('', { status: 405 })
      }
      return inner(url, options)
    })
    const state: LocalSyncState = { books: [], positions: {}, bookmarks: {}, tombstones: {} }

    await expect(
      synchronizeWithWebDav({ serverUrl: 'https://nas.example/dav', folder: '/EasyViewer', auth, deviceLabel: 'Windows' }, state)
    ).rejects.toThrow(/최상위에 '\/EasyViewer' 폴더를 만들 수 없습니다 \(HTTP 405\).*\/home\/easyviewer/)

    // Inside the share it works, and the existing share is not re-created.
    dav.calls.length = 0
    await synchronizeWithWebDav({ serverUrl: 'https://nas.example/dav', folder: '/home/EasyViewer', auth, deviceLabel: 'Windows' }, state)
    expect(dav.calls.filter((c) => c.startsWith('MKCOL'))).toEqual([
      'MKCOL /dav/home/EasyViewer/',
      'MKCOL /dav/home/EasyViewer/sync-v2/',
      'MKCOL /dav/home/EasyViewer/sync-v2/devices/',
      'MKCOL /dav/home/EasyViewer/sync-v2/books/'
    ])
  })
})

describe('useBookStore sync bookkeeping', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('does not refresh the timestamp when the same position is reported again', async () => {
    const store = useBookStore()
    const added = await store.addBookFromBuffer(new TextEncoder().encode('본문').buffer, 'same-spot.txt', 'txt')
    await store.saveReadingLocation(added.id, 'offset:5', 10)
    const first = store.positions[added.id].updatedAt
    await new Promise((r) => setTimeout(r, 5))
    await store.saveReadingLocation(added.id, 'offset:5', 10)
    expect(store.positions[added.id].updatedAt).toBe(first)
    await store.saveReadingLocation(added.id, 'offset:6', 11)
    expect(store.positions[added.id].updatedAt).toBeGreaterThan(first)
  })

  it('records a tombstone when a bookmark is removed', async () => {
    const store = useBookStore()
    const added = await store.addBookFromBuffer(new TextEncoder().encode('책갈피').buffer, 'tomb.txt', 'txt')
    const bm = await store.addBookmark(added.id, 'offset:3', 1, '표시', '')
    await store.removeBookmark(added.id, bm.id)
    expect(store.bookmarkTombstones[added.id]['offset:3']).toBeGreaterThanOrEqual(bm.createdAt)
  })
})
