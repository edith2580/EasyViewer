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
