import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useBookStore } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'
import { platformStorage } from '@/services/storage/platformAdapter'
import {
  getSyncWebDavPassword,
  normalizeSyncFolder,
  normalizeSyncServerUrl,
  removeSyncWebDavPassword
} from '@/services/sync/syncAccount'
import { WEBDAV_SYNC_CACHE_KEY } from '@/services/sync/webdavSync'

describe('sync WebDAV account', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await removeSyncWebDavPassword()
  })

  it('normalises and checks the server address', () => {
    expect(normalizeSyncServerUrl(' https://nas.example.com/dav/ ')).toBe('https://nas.example.com/dav')
    expect(normalizeSyncServerUrl('http://192.168.0.5:5005')).toBe('http://192.168.0.5:5005')
    expect(() => normalizeSyncServerUrl('')).toThrow('주소를 입력')
    expect(() => normalizeSyncServerUrl('nas.example.com')).toThrow('형식')
    expect(() => normalizeSyncServerUrl('ftp://nas.example.com')).toThrow('http')
    expect(() => normalizeSyncServerUrl('https://me:pw@nas.example.com')).toThrow('아이디')
    expect(() => normalizeSyncServerUrl('https://nas.example.com/dav?x=1')).toThrow('?')
  })

  it('normalises the folder', () => {
    expect(normalizeSyncFolder('', '/home/easyviewer')).toBe('/home/easyviewer')
    expect(normalizeSyncFolder('books//sync/', '/x')).toBe('/books/sync')
    expect(() => normalizeSyncFolder('/a/../b', '/x')).toThrow('..')
  })

  it('stores the account in settings and the password in the credential store only', async () => {
    const bookStore = useBookStore()
    await bookStore.saveSyncWebDavAccount({
      url: 'https://nas.example.com/dav',
      username: 'reader',
      password: 'pw-1',
      folder: '',
      rememberPassword: false
    })

    const s = useSettingsStore().settings
    expect(s.syncWebDavUrl).toBe('https://nas.example.com/dav')
    expect(s.syncWebDavFolder).toBe('/home/easyviewer')
    expect(JSON.stringify(s)).not.toContain('pw-1')
    expect(await getSyncWebDavPassword()).toBe('pw-1')
    expect(bookStore.isAutoSyncActive()).toBe(true)
  })

  it('drops the last sync view when the server or folder changes', async () => {
    const bookStore = useBookStore()
    const account = {
      url: 'https://nas.example.com/dav',
      username: '',
      password: '',
      folder: '/home/easyviewer',
      rememberPassword: false
    }
    await bookStore.saveSyncWebDavAccount(account)
    await platformStorage.setItem(WEBDAV_SYNC_CACHE_KEY, { target: 'x', syncedAt: 1, docs: {}, devices: [] })
    bookStore.syncDevices = [{ deviceId: 'd', deviceLabel: 'Mac', updatedAt: 1, isThisDevice: false }]

    // Same target: kept.
    await bookStore.saveSyncWebDavAccount(account)
    expect(bookStore.syncDevices).toHaveLength(1)

    await bookStore.saveSyncWebDavAccount({ ...account, folder: '/other' })
    expect(bookStore.syncDevices).toHaveLength(0)
    expect(await platformStorage.getItem(WEBDAV_SYNC_CACHE_KEY, null)).toBeNull()
  })

  it('disconnect removes the account and its password', async () => {
    const bookStore = useBookStore()
    await bookStore.saveSyncWebDavAccount({
      url: 'https://nas.example.com/dav',
      username: 'reader',
      password: 'pw-1',
      folder: '/home/easyviewer',
      rememberPassword: false
    })
    await bookStore.disconnectSyncWebDav()

    expect(useSettingsStore().settings.syncWebDavUrl).toBe('')
    expect(await getSyncWebDavPassword()).toBe('')
    expect(bookStore.isAutoSyncActive()).toBe(false)
    await expect(bookStore.syncNow()).rejects.toThrow('동기화용 WebDAV 서버를 먼저 등록')
  })
})
