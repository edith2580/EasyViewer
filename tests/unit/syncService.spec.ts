import { describe, expect, it } from 'vitest'
import {
  getOrCreateDeviceId,
  sanitizeBookmarks,
  sanitizeReadingPositions
} from '@/services/sync/syncService'

describe('syncService characterization', () => {
  it('generates and persists stable deviceId', async () => {
    const first = await getOrCreateDeviceId()
    const second = await getOrCreateDeviceId()
    expect(first).toMatch(/^dev-/)
    expect(second).toBe(first)
  })

  it('drops malformed or prototype-polluting entries received from a sync server', () => {
    const hostile = JSON.parse(
      '{"__proto__":{"locator":"x","updatedAt":1},"constructor":{"locator":"x","updatedAt":1},' +
        '"book-ok":{"locator":"epubcfi(/6/2)","percentage":250,"updatedAt":5,"deviceId":"d","chapterTitle":"1장"},' +
        '"book-bad-locator":{"locator":{"$gt":""},"updatedAt":5},' +
        '"book-bad-time":{"locator":"x","updatedAt":"soon"},' +
        `"book-long":{"locator":"${'a'.repeat(5000)}","updatedAt":1}}`
    )
    const positions = sanitizeReadingPositions(hostile)
    expect(Object.keys(positions)).toEqual(['book-ok'])
    expect(positions['book-ok'].percentage).toBe(100)
    expect(({} as Record<string, unknown>).locator).toBeUndefined()
    expect(sanitizeReadingPositions(null)).toEqual({})
    expect(sanitizeReadingPositions([1, 2])).toEqual({})

    const bookmarks = sanitizeBookmarks(
      JSON.parse(
        '{"__proto__":[{"locator":"x","createdAt":1}],"book-ok":[{"id":"b1","locator":"l1","percentage":10,"title":"t","excerpt":"e","createdAt":3},{"locator":5,"createdAt":1},"junk"],"book-not-list":{"locator":"x"}}'
      )
    )
    expect(Object.keys(bookmarks)).toEqual(['book-ok'])
    expect(bookmarks['book-ok']).toHaveLength(1)
    expect(bookmarks['book-ok'][0]).toMatchObject({ id: 'b1', bookId: 'book-ok', locator: 'l1' })
  })
})
