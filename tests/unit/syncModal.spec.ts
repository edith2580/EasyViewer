import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SyncModal from '@/components/library/SyncModal.vue'
import { useBookStore } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'
import { RemoteFetchConsentError } from '@/services/network/remoteFetch'
import type { RemoteBookState } from '@/types'
import * as remoteFetchModule from '@/services/network/remoteFetch'
import * as webdavServiceModule from '@/services/network/webdavService'
import {
  getSyncWebDavPassword,
  removeSyncWebDavPassword,
  setSyncWebDavPassword
} from '@/services/sync/syncAccount'

/** Credential and storage calls go through (fake) IndexedDB, which needs several macrotask turns. */
async function settle() {
  for (let i = 0; i < 20; i++) await flushPromises()
}

async function useSyncAccount(url: string) {
  const s = useSettingsStore().settings
  s.syncWebDavUrl = url
  s.syncWebDavUsername = 'reader'
  s.syncWebDavRememberPassword = false
  await setSyncWebDavPassword('secret', { remember: false })
}

describe('SyncModal WebDAV consent & error handling (T062)', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    await removeSyncWebDavPassword()
  })

  it('shows error banner on handleRunSync failure and grants TrustedRemoteHostConsent + retries sync', async () => {
    await useSyncAccount('http://192.168.1.50:5005/webdav')

    const bookStore = useBookStore()
    const syncSpy = vi
      .spyOn(bookStore, 'syncNow')
      .mockRejectedValueOnce(
        new RemoteFetchConsentError(
          'PRIVATE_NETWORK_CONFIRM_REQUIRED',
          'http://192.168.1.50:5005',
          '사설 네트워크 접근에는 사용자 승인이 필요합니다.'
        )
      )
      .mockResolvedValueOnce({
        updatedCount: 2,
        message: 'WebDAV 동기화 완료 (다른 기기 1대 · 2권 위치 갱신)'
      })
    const grantSpy = vi
      .spyOn(remoteFetchModule, 'grantHostConsent')
      .mockResolvedValue({
        hostKey: 'http://192.168.1.50:5005',
        allowPrivateNetwork: true,
        allowSelfSignedTls: false,
        consentedAt: Date.now()
      })

    const wrapper = mount(SyncModal, {
      props: { open: true }
    })

    await settle()
    const runBtn = wrapper.find('[data-testid="run-sync-btn"]')
    expect(runBtn.exists()).toBe(true)
    // The HTTP sync-server mode is gone, and sync no longer picks a download connection.
    expect(wrapper.find('[data-testid="sync-provider-endpoint"]').exists()).toBe(false)
    expect(wrapper.find('#sync-token-input').exists()).toBe(false)
    expect(wrapper.find('[data-testid="sync-webdav-connection"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="sync-webdav-summary-url"]').text()).toBe(
      'http://192.168.1.50:5005/webdav'
    )
    // Opening the screen already synced (no button press) and hit the approval request.
    expect(syncSpy).toHaveBeenCalledTimes(1)

    expect(wrapper.find('[data-testid="sync-consent-banner"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('http://192.168.1.50:5005')

    await wrapper.find('[data-testid="approve-sync-consent-btn"]').trigger('click')
    await settle()

    expect(grantSpy).toHaveBeenCalledWith('http://192.168.1.50:5005/webdav', {
      allowPrivateNetwork: true,
      allowSelfSignedTls: undefined
    })
    expect(syncSpy).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="sync-consent-banner"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('WebDAV 동기화 완료 (다른 기기 1대 · 2권 위치 갱신)')
  })

  it('renders error message without unhandled rejection when BLOCKED_HIGH_RISK occurs', async () => {
    await useSyncAccount('http://127.0.0.1:5005/webdav')

    const bookStore = useBookStore()
    vi.spyOn(bookStore, 'syncNow').mockRejectedValue(
      new RemoteFetchConsentError(
        'BLOCKED_HIGH_RISK',
        'http://127.0.0.1:5005',
        '보안 정책에 의해 차단된 내부 네트워크 주소입니다.'
      )
    )

    const wrapper = mount(SyncModal, {
      props: { open: true }
    })
    await settle()
    // Shown right after opening (the open-time sync), and again after pressing the button.
    expect(wrapper.find('[data-testid="sync-error-banner"]').text()).toContain('차단')
    // A failed background auto-sync is not shown a second time above the banner.
    bookStore.lastSyncError = '보안 정책에 의해 차단된 내부 네트워크 주소입니다.'
    await settle()
    expect(wrapper.find('[data-testid="sync-auto-error"]').exists()).toBe(false)
    expect(wrapper.text().match(/차단된 내부 네트워크 주소/g)).toHaveLength(1)

    await wrapper.find('[data-testid="run-sync-btn"]').trigger('click')
    await settle()

    expect(wrapper.find('[data-testid="sync-consent-banner"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="sync-error-banner"]').text()).toContain('차단')
  })
})

describe('SyncModal sync WebDAV account (separate from download connections)', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    await removeSyncWebDavPassword()
  })

  it('registers its own server from the form, then syncs', async () => {
    const historySpy = vi.spyOn(webdavServiceModule, 'saveWebDavConnection')
    const bookStore = useBookStore()
    const syncSpy = vi.spyOn(bookStore, 'syncNow').mockResolvedValue({
      updatedCount: 0,
      message: 'WebDAV 동기화 완료 (다른 기기 0대 · 0권 위치 갱신)'
    })

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    // Nothing registered: the form is shown and there is nothing to run yet.
    expect(wrapper.find('[data-testid="sync-webdav-form"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="run-sync-btn"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="sync-webdav-cancel"]').exists()).toBe(false)

    await wrapper.find('[data-testid="sync-webdav-url"]').setValue(' https://nas.example.com/dav/ ')
    await wrapper.find('[data-testid="sync-webdav-username"]').setValue('reader')
    await wrapper.find('[data-testid="sync-webdav-password"]').setValue('pw-1')

    // Web build: remembering the password needs the browser-storage consent.
    await wrapper.find('[data-testid="sync-webdav-form"]').trigger('submit')
    await settle()
    expect(wrapper.find('[data-testid="sync-webdav-form-error"]').text()).toContain('동의')
    expect(syncSpy).not.toHaveBeenCalled()

    await wrapper.find('[data-testid="sync-webdav-consent"]').setValue(true)
    await wrapper.find('[data-testid="sync-webdav-form"]').trigger('submit')
    await settle()

    const s = useSettingsStore().settings
    expect(s.syncWebDavUrl).toBe('https://nas.example.com/dav')
    expect(s.syncWebDavUsername).toBe('reader')
    expect(s.syncWebDavFolder).toBe('/home/easyviewer')
    expect(await getSyncWebDavPassword()).toBe('pw-1')
    expect(historySpy).not.toHaveBeenCalled()
    expect(syncSpy).toHaveBeenCalledTimes(1)

    expect(wrapper.find('[data-testid="sync-webdav-form"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="sync-webdav-summary-url"]').text()).toBe('https://nas.example.com/dav')
    expect(wrapper.find('[data-testid="sync-webdav-summary"]').text()).toContain('저장됨')
    expect(wrapper.find('[data-testid="run-sync-btn"]').exists()).toBe(true)
  })

  it('edits keep the stored password when the field is left empty', async () => {
    await useSyncAccount('https://nas.example.com/dav')
    const bookStore = useBookStore()
    vi.spyOn(bookStore, 'syncNow').mockResolvedValue({ updatedCount: 0, message: 'ok' })

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    await wrapper.find('[data-testid="sync-webdav-edit"]').trigger('click')
    expect((wrapper.find('[data-testid="sync-webdav-url"]').element as HTMLInputElement).value).toBe(
      'https://nas.example.com/dav'
    )
    expect((wrapper.find('[data-testid="sync-webdav-password"]').element as HTMLInputElement).value).toBe('')
    await wrapper.find('[data-testid="sync-webdav-folder"]').setValue('/books/sync/')
    await wrapper.find('[data-testid="sync-webdav-form"]').trigger('submit')
    await settle()

    expect(useSettingsStore().settings.syncWebDavFolder).toBe('/books/sync')
    expect(await getSyncWebDavPassword()).toBe('secret')
  })

  it('flags a missing password', async () => {
    const s = useSettingsStore().settings
    s.syncWebDavUrl = 'https://nas.example.com/dav'
    s.syncWebDavUsername = 'reader'

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    expect(wrapper.find('[data-testid="sync-webdav-password-hint"]').exists()).toBe(true)
  })

  it('disconnects after a second press and forgets the password', async () => {
    await useSyncAccount('https://nas.example.com/dav')
    vi.spyOn(useBookStore(), 'syncNow').mockResolvedValue({ updatedCount: 0, message: 'ok' })

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    const disconnect = wrapper.find('[data-testid="sync-webdav-disconnect"]')
    await disconnect.trigger('click')
    expect(useSettingsStore().settings.syncWebDavUrl).toBe('https://nas.example.com/dav')

    await wrapper.find('[data-testid="sync-webdav-disconnect"]').trigger('click')
    await settle()

    expect(useSettingsStore().settings.syncWebDavUrl).toBe('')
    expect(await getSyncWebDavPassword()).toBe('')
    expect(wrapper.find('[data-testid="sync-webdav-form"]').exists()).toBe(true)
    expect((wrapper.find('[data-testid="sync-webdav-url"]').element as HTMLInputElement).value).toBe('')
  })
})

describe('SyncModal books read on other devices', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    await removeSyncWebDavPassword()
  })

  function remoteBook(key: string, title: string, fileOnServer: boolean): RemoteBookState {
    return {
      info: { syncKey: key, title, author: '', format: 'txt', fileSize: 10, lastOpenedAt: 1 },
      location: { bookId: key, locator: 'offset:1', percentage: 40, updatedAt: 1, deviceId: 'dev-phone' },
      bookmarkCount: 0,
      fileOnServer
    }
  }

  it('does not sync on open when no server is registered', async () => {
    const syncSpy = vi.spyOn(useBookStore(), 'syncNow')
    mount(SyncModal, { props: { open: true } })
    await settle()
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it('queues every selected book with one button; the list shows each one waiting or downloading', async () => {
    await useSyncAccount('https://nas.example.com/dav')
    const bookStore = useBookStore()
    const keyA = `sha256:${'a'.repeat(64)}`
    const keyB = `sha256:${'b'.repeat(64)}`
    const keyC = `sha256:${'c'.repeat(64)}`
    // The open-time sync fills the list, as a real sync would.
    vi.spyOn(bookStore, 'syncNow').mockImplementation(async () => {
      bookStore.remoteOnlyBooks = [
        remoteBook(keyA, '첫 책', true),
        remoteBook(keyB, '둘째 책', true),
        remoteBook(keyC, '파일 없는 책', false)
      ]
      return { updatedCount: 0, message: 'ok' }
    })
    vi.spyOn(bookStore, 'refreshRemoteOnlyFromCache').mockResolvedValue()
    const queueSpy = vi.spyOn(bookStore, 'queueDownloads').mockImplementation(async (keys) => {
      // What the queue reports while it works: the first is downloading, the second waits.
      bookStore.transfers = {
        jobs: keys.map((key, i) => ({ id: `download:${key}`, kind: 'download' as const, key, title: i ? '둘째 책' : '첫 책', queuedAt: 1, attempts: 0 })),
        current: { id: `download:${keys[0]}`, kind: 'download', key: keys[0], title: '첫 책', queuedAt: 1, attempts: 0 },
        pausedUntil: 0,
        lastError: '',
        history: []
      }
      return keys.length
    })

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    // Every book can be ticked (for deleting); only those with a file on the server are downloaded.
    expect(wrapper.findAll('[data-testid="remote-book-select"]')).toHaveLength(3)
    const downloadBtn = wrapper.find('[data-testid="remote-book-download-selected"]')
    expect((downloadBtn.element as HTMLButtonElement).disabled).toBe(true)

    await wrapper.find('[data-testid="remote-book-select-all"]').setValue(true)
    expect(downloadBtn.text()).toContain('선택한 2권 받기')
    await downloadBtn.trigger('click')
    await settle()

    // Queued in list order; nothing is downloaded by the screen itself.
    expect(queueSpy).toHaveBeenCalledWith([keyA, keyB])
    expect(wrapper.find('[data-testid="remote-book-feedback"]').text()).toContain('2권을 받기 대기열에 넣었습니다')
    const badges = wrapper.findAll('[data-testid="remote-book-queued"]').map((b) => b.text())
    expect(badges).toEqual(['받는 중', '받기 대기'])
    // Queued books can no longer be ticked, so they are not queued twice.
    expect(wrapper.find('[data-testid="remote-book-download-selected"]').text()).toContain('선택한 0권 받기')
    // The transfer panel shows what runs now and what waits.
    expect(wrapper.find('[data-testid="transfer-current"]').text()).toContain('받는 중: 첫 책')
    expect(wrapper.find('[data-testid="transfer-waiting"]').text()).toContain('대기 1개')
  })

  it('shows a paused queue with its error and a button to retry now', async () => {
    await useSyncAccount('https://nas.example.com/dav')
    const bookStore = useBookStore()
    vi.spyOn(bookStore, 'syncNow').mockResolvedValue({ updatedCount: 0, message: 'ok' })
    const retrySpy = vi.spyOn(bookStore, 'retryTransfersNow').mockImplementation(() => {})
    bookStore.transfers = {
      jobs: [{ id: 'upload:k', kind: 'upload', key: 'k', title: '올릴 책', queuedAt: 1, attempts: 1, lastError: 'HTTP 500' }],
      current: null,
      pausedUntil: Date.now() + 60_000,
      lastError: 'WebDAV 책 파일 올리기 실패 (HTTP 500)',
      history: [{ kind: 'download', title: '받은 책', ok: true, message: '서재에 추가', at: Date.now() }]
    }

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    expect(wrapper.find('[data-testid="transfer-paused"]').text()).toContain('HTTP 500')
    expect(wrapper.find('[data-testid="transfer-history"]').text()).toContain('받은 책 — 서재에 추가')
    await wrapper.find('[data-testid="transfer-retry"]').trigger('click')
    expect(retrySpy).toHaveBeenCalled()
  })

  it('shows the deleted file name instead of the server hash for delete transfers', async () => {
    await useSyncAccount('https://nas.example.com/dav')
    const bookStore = useBookStore()
    vi.spyOn(bookStore, 'syncNow').mockResolvedValue({ updatedCount: 0, message: 'ok' })
    const hashA = `${'a'.repeat(64)}.txt`
    const hashB = `${'b'.repeat(64)}.epub`
    bookStore.bookDeletionNames = {
      [`sha256:${'a'.repeat(64)}`]: '삭제된 소설.txt',
      [`sha256:${'b'.repeat(64)}`]: '예전 전자책.epub'
    }
    bookStore.transfers = {
      jobs: [
        { id: `delete:${hashA}`, kind: 'delete', key: hashA, title: '삭제된 소설.txt', queuedAt: 1, attempts: 0 },
        { id: `delete:${hashB}`, kind: 'delete', key: hashB, title: hashB, queuedAt: 2, attempts: 0 }
      ],
      current: { id: `delete:${hashA}`, kind: 'delete', key: hashA, title: '삭제된 소설.txt', queuedAt: 1, attempts: 0 },
      pausedUntil: 0,
      lastError: '',
      history: [{ kind: 'delete', title: hashB, ok: true, message: '서버에서 삭제', at: Date.now() }]
    }

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    expect(wrapper.find('[data-testid="transfer-current"]').text()).toContain('삭제된 소설.txt')
    expect(wrapper.find('[data-testid="transfer-current"]').text()).not.toContain(hashA)
    expect(wrapper.find('[data-testid="transfer-waiting"]').text()).toContain('예전 전자책.epub')
    expect(wrapper.find('[data-testid="transfer-waiting"]').text()).not.toContain(hashB)
    expect(wrapper.find('[data-testid="transfer-history"]').text()).toContain('예전 전자책.epub')
    expect(wrapper.find('[data-testid="transfer-history"]').text()).not.toContain(hashB)
  })
})

describe('SyncModal: delete books on every device', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    await removeSyncWebDavPassword()
  })

  it('needs a second press, then records the deletion for the ticked books', async () => {
    await useSyncAccount('https://nas.example.com/dav')
    const bookStore = useBookStore()
    const oldKey = `sha256:${'d'.repeat(64)}`
    const keepKey = `sha256:${'e'.repeat(64)}`
    vi.spyOn(bookStore, 'syncNow').mockImplementation(async () => {
      bookStore.remoteOnlyBooks = [
        {
          info: { syncKey: oldKey, title: '소설 1-190', author: '', format: 'txt', fileSize: 10, lastOpenedAt: 1 },
          bookmarkCount: 0,
          fileOnServer: true
        },
        {
          info: { syncKey: keepKey, title: '다른 책', author: '', format: 'txt', fileSize: 10, lastOpenedAt: 1 },
          bookmarkCount: 0,
          fileOnServer: false
        }
      ]
      return { updatedCount: 0, message: 'ok' }
    })
    const deleteSpy = vi.spyOn(bookStore, 'deleteRemoteBooksEverywhere').mockResolvedValue()

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    const boxes = wrapper.findAll('[data-testid="remote-book-select"]')
    await boxes[0].setValue(true)
    const deleteBtn = wrapper.find('[data-testid="remote-book-delete-everywhere"]')
    expect(deleteBtn.text()).toContain('모든 기기에서 삭제 (1)')

    await deleteBtn.trigger('click')
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(deleteBtn.text()).toContain('한 번 더 누르면 1권 삭제')

    await deleteBtn.trigger('click')
    await settle()
    expect(deleteSpy).toHaveBeenCalledWith([oldKey])
    expect(wrapper.find('[data-testid="remote-book-feedback"]').text()).toContain('모든 기기에서 삭제하도록 기록')
  })
})

describe('SyncModal: book read on another device, one line per fact', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    await removeSyncWebDavPassword()
  })

  it('shows the title once, then [FORMAT] percent · chapter, without the file name', async () => {
    await useSyncAccount('https://nas.example.com/dav')
    const bookStore = useBookStore()
    const key = `sha256:${'9'.repeat(64)}`
    vi.spyOn(bookStore, 'syncNow').mockImplementation(async () => {
      bookStore.remoteOnlyBooks = [
        {
          info: { syncKey: key, title: '소설 1-200', author: '', format: 'txt', fileSize: 10, fileName: '소설 1-200.txt', lastOpenedAt: 1 },
          location: { bookId: key, locator: 'offset:1', percentage: 0.5, chapterTitle: '1화 시작', updatedAt: 1, deviceId: 'dev-a' },
          deviceLabel: 'Android',
          bookmarkCount: 2,
          fileOnServer: true
        }
      ]
      return { updatedCount: 0, message: 'ok' }
    })

    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    const list = wrapper.find('[data-testid="sync-remote-only-list"]')
    expect(list.text()).not.toContain('소설 1-200.txt')
    expect(wrapper.find('[data-testid="remote-book-progress"]').text().replace(/\s+/g, ' ')).toBe('[TXT] 0.5% · 1화 시작')
    expect(list.text()).toContain('Android')
    expect(list.text()).toContain('책갈피 2개')
  })
})
