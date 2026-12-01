import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import * as webdavSyncModule from '@/services/sync/webdavSync'
import { useBookStore, OPEN_SYNC_COOLDOWN_MS, SYNC_BACKOFF_BASE_MS } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'

const okResult = (): Awaited<ReturnType<typeof webdavSyncModule.synchronizeWithWebDav>> => ({
  positions: {},
  bookmarks: {},
  tombstones: {},
  updatedCount: 0,
  remoteOnly: [],
  removedBookIds: [],
  deletedBooks: {},
  devices: [{ deviceId: 'dev-me', deviceLabel: 'Windows', updatedAt: Date.now(), isThisDevice: true }],
  uploadedBytes: 0,
  uploadBookIds: [],
  deleteFileNames: [],
  bookFiles: []
})

describe('fewer syncs when opening books', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const s = useSettingsStore().settings
    s.syncWebDavUrl = 'https://nas.example/dav'
    s.syncWebDavUsername = '' // no password needed
    s.autoSync = true
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('opening a book runs a quick sync without book files, then reuses it for a while', async () => {
    const spy = vi.spyOn(webdavSyncModule, 'synchronizeWithWebDav').mockResolvedValue(okResult())
    const store = useBookStore()

    expect(await store.syncOnBookOpen()).toBe('synced')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0].syncBookFiles).toBe(false)

    // Opening and closing books again right away: no new connections.
    expect(await store.syncOnBookOpen()).toBe('recent')
    expect(await store.syncOnBookOpen()).toBe('recent')
    expect(spy).toHaveBeenCalledTimes(1)

    // A manual / full sync still uploads book files.
    await store.syncNow()
    expect(spy.mock.calls[1][0].syncBookFiles).toBe(true)
  })

  it('syncs again once the cooldown has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const spy = vi.spyOn(webdavSyncModule, 'synchronizeWithWebDav').mockResolvedValue(okResult())
    const store = useBookStore()
    await store.syncOnBookOpen()
    vi.setSystemTime(Date.now() + OPEN_SYNC_COOLDOWN_MS + 1)
    expect(await store.syncOnBookOpen()).toBe('synced')
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('after a failure, automatic syncs pause (growing wait) but a manual sync still runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const spy = vi
      .spyOn(webdavSyncModule, 'synchronizeWithWebDav')
      .mockRejectedValueOnce(new Error('연결 실패'))
      .mockRejectedValueOnce(new Error('연결 실패'))
      .mockResolvedValue(okResult())
    const store = useBookStore()

    expect(await store.syncOnBookOpen()).toBe('failed')
    expect(store.lastSyncError).toContain('연결 실패')
    // Within the pause: no attempt at all.
    expect(await store.syncOnBookOpen()).toBe('skipped')
    expect(spy).toHaveBeenCalledTimes(1)

    // After the first pause it tries again; a second failure doubles the pause.
    vi.setSystemTime(Date.now() + SYNC_BACKOFF_BASE_MS + 1)
    expect(await store.syncOnBookOpen()).toBe('failed')
    vi.setSystemTime(Date.now() + SYNC_BACKOFF_BASE_MS + 1)
    expect(await store.syncOnBookOpen()).toBe('skipped')
    expect(spy).toHaveBeenCalledTimes(2)

    // The user pressing "지금 동기화" is never held back, and success ends the pause.
    await store.syncNow()
    expect(spy).toHaveBeenCalledTimes(3)
    expect(await store.syncOnBookOpen()).toBe('recent')
  })
})
