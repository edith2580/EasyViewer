import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SyncModal from '@/components/library/SyncModal.vue'
import { useBookStore } from '@/stores/useBookStore'

const CONTENT = new TextEncoder().encode('같은 내용의 책 본문입니다.').buffer

/** A fresh store, as on another device (storage is shared in tests, store state is not). */
function anotherDevice() {
  setActivePinia(createPinia())
  return useBookStore()
}

async function settle() {
  for (let i = 0; i < 20; i++) await flushPromises()
}

describe('JSON snapshot export / import', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('moves the reading position and bookmarks to a device where the file has another name', async () => {
    const deviceA = useBookStore()
    const a = await deviceA.addBookFromBuffer(CONTENT.slice(0), 'A기기-이름.txt', 'txt')
    await deviceA.saveReadingLocation(a.id, 'offset:500', 42, '제3장')
    await deviceA.addBookmark(a.id, 'offset:120', 12, '표시', '발췌')
    const json = await deviceA.exportSyncSnapshot()
    expect(JSON.parse(json).schema).toBe('easyviewer.device-sync')

    const deviceB = anotherDevice()
    const b = await deviceB.addBookFromBuffer(CONTENT.slice(0), 'B기기-다른이름.txt', 'txt')
    expect(b.id).not.toBe(a.id)

    const res = await deviceB.importSyncSnapshot(json)
    expect(res).toEqual({ updatedCount: 1, bookmarkCount: 1, missingBooks: 0 })
    expect(deviceB.positions[b.id]).toMatchObject({ bookId: b.id, locator: 'offset:500', chapterTitle: '제3장' })
    expect(deviceB.books.find((x) => x.id === b.id)?.lastLocation?.locator).toBe('offset:500')
    expect(deviceB.bookmarks[b.id].map((m) => [m.bookId, m.locator])).toEqual([[b.id, 'offset:120']])

    // Importing the same snapshot again changes nothing.
    expect(await deviceB.importSyncSnapshot(json)).toEqual({ updatedCount: 0, bookmarkCount: 0, missingBooks: 0 })
  })

  it('keeps a newer local position and counts books missing here', async () => {
    const deviceA = useBookStore()
    const a = await deviceA.addBookFromBuffer(CONTENT.slice(0), 'a.txt', 'txt')
    await deviceA.saveReadingLocation(a.id, 'offset:10', 1)
    const other = await deviceA.addBookFromBuffer(new TextEncoder().encode('다른 책').buffer, 'other.txt', 'txt')
    await deviceA.saveReadingLocation(other.id, 'offset:1', 1)
    const json = await deviceA.exportSyncSnapshot()

    const deviceB = anotherDevice()
    const b = await deviceB.addBookFromBuffer(CONTENT.slice(0), 'b.txt', 'txt')
    await new Promise((r) => setTimeout(r, 5))
    await deviceB.saveReadingLocation(b.id, 'offset:900', 90)

    const res = await deviceB.importSyncSnapshot(json)
    expect(res.updatedCount).toBe(0)
    expect(res.missingBooks).toBe(1)
    expect(deviceB.positions[b.id].locator).toBe('offset:900')
  })

  it('still reads old v1 snapshots for books with the same id', async () => {
    const store = useBookStore()
    const added = await store.addBookFromBuffer(CONTENT.slice(0), 'v1.txt', 'txt')
    const v1 = {
      version: 1,
      exportedAt: Date.now(),
      deviceId: 'dev-old',
      positions: {
        [added.id]: { bookId: added.id, locator: 'offset:77', percentage: 7, updatedAt: Date.now() + 1000, deviceId: 'dev-old' }
      },
      bookmarks: {}
    }
    const res = await store.importSyncSnapshot(JSON.stringify(v1))
    expect(res.updatedCount).toBe(1)
    expect(store.positions[added.id].locator).toBe('offset:77')
  })

  it('rejects text that is not a snapshot', async () => {
    const store = useBookStore()
    await expect(store.importSyncSnapshot('{not json')).rejects.toThrow('JSON 형식')
    await expect(store.importSyncSnapshot('{"hello":1}')).rejects.toThrow('스냅샷이 아닙니다')
  })
})

describe('SyncModal snapshot section', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('says what is wrong when the box is empty, and shows the merge result next to the button', async () => {
    const store = useBookStore()
    const added = await store.addBookFromBuffer(CONTENT.slice(0), 'modal.txt', 'txt')
    const wrapper = mount(SyncModal, { props: { open: true } })
    await settle()

    await wrapper.find('[data-testid="snapshot-import-btn"]').trigger('click')
    await settle()
    expect(wrapper.find('[data-testid="snapshot-error"]').text()).toContain('붙여넣어')

    const snapshot = {
      schema: 'easyviewer.device-sync',
      version: 2,
      deviceId: 'dev-phone',
      deviceLabel: 'Android',
      updatedAt: Date.now(),
      books: {},
      positions: {
        [`sha256:${added.contentSha256}`]: {
          bookId: `sha256:${added.contentSha256}`,
          locator: 'offset:300',
          percentage: 30,
          updatedAt: Date.now() + 1000,
          deviceId: 'dev-phone'
        }
      },
      bookmarks: {},
      bookmarkTombstones: {}
    }
    await wrapper.find('[data-testid="snapshot-json"]').setValue(JSON.stringify(snapshot))
    await wrapper.find('[data-testid="snapshot-import-btn"]').trigger('click')
    await settle()

    expect(wrapper.find('[data-testid="snapshot-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="snapshot-feedback"]').text()).toContain('읽은 위치 1권 갱신')
    expect(store.positions[added.id].locator).toBe('offset:300')
  })
})
