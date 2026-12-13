import type { BookmarkItem, ReadingLocation } from '@/types'
import { t } from '@/i18n'
import { platformStorage } from '@/services/storage/platformAdapter'

/**
 * Shared reading-data helpers: the per-device id and validation of reading positions / bookmarks
 * received from another device (WebDAV sync documents, pasted JSON snapshots).
 */

const DEVICE_ID_KEY = 'device_id'

const MAX_SYNC_BOOKS = 10_000
const MAX_BOOKMARKS_PER_BOOK = 2_000
const MAX_LOCATOR_LENGTH = 4_096
const MAX_TEXT_LENGTH = 1_000
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeKey(key: string): boolean {
  return key.length > 0 && key.length <= 256 && !UNSAFE_KEYS.has(key)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

function clampPercentage(value: unknown): number {
  return Math.min(100, Math.max(0, finiteNumber(value) ?? 0))
}

/**
 * Keeps only well-formed reading positions from data received from a sync server or a pasted
 * snapshot: string locators of bounded length, finite timestamps, no prototype keys
 * (`__proto__`, …), and a bounded number of books. Anything else is dropped.
 */
export function sanitizeReadingPositions(raw: unknown): Record<string, ReadingLocation> {
  const out: Record<string, ReadingLocation> = {}
  const record = asRecord(raw)
  if (!record) return out
  let count = 0
  for (const [bookId, value] of Object.entries(record)) {
    if (count >= MAX_SYNC_BOOKS) break
    const loc = asRecord(value)
    if (!isSafeKey(bookId) || !loc) continue
    const updatedAt = finiteNumber(loc.updatedAt)
    if (typeof loc.locator !== 'string' || loc.locator.length > MAX_LOCATOR_LENGTH || updatedAt === undefined) {
      continue
    }
    const chapterTitle = boundedString(loc.chapterTitle, MAX_TEXT_LENGTH)
    out[bookId] = {
      bookId,
      locator: loc.locator,
      percentage: clampPercentage(loc.percentage),
      ...(chapterTitle !== undefined ? { chapterTitle } : {}),
      updatedAt,
      deviceId: boundedString(loc.deviceId, 128) ?? 'unknown'
    }
    count++
  }
  return out
}

/** Same as {@link sanitizeReadingPositions} for bookmark lists. */
export function sanitizeBookmarks(raw: unknown): Record<string, BookmarkItem[]> {
  const out: Record<string, BookmarkItem[]> = {}
  const record = asRecord(raw)
  if (!record) return out
  let count = 0
  for (const [bookId, value] of Object.entries(record)) {
    if (count >= MAX_SYNC_BOOKS) break
    if (!isSafeKey(bookId) || !Array.isArray(value)) continue
    const items: BookmarkItem[] = []
    for (const entry of value.slice(0, MAX_BOOKMARKS_PER_BOOK)) {
      const item = asRecord(entry)
      if (!item) continue
      const createdAt = finiteNumber(item.createdAt)
      if (typeof item.locator !== 'string' || item.locator.length > MAX_LOCATOR_LENGTH || createdAt === undefined) {
        continue
      }
      items.push({
        id: boundedString(item.id, 128) || `bm-${createdAt}`,
        bookId,
        locator: item.locator,
        percentage: clampPercentage(item.percentage),
        title: boundedString(item.title, MAX_TEXT_LENGTH) || t('bookmark.defaultTitle'),
        excerpt: boundedString(item.excerpt, MAX_TEXT_LENGTH) ?? '',
        createdAt
      })
    }
    out[bookId] = items
    count++
  }
  return out
}

export async function getOrCreateDeviceId(): Promise<string> {
  let id = await platformStorage.getItem<string>(DEVICE_ID_KEY, '')
  if (!id) {
    id = `dev-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36)}`
    await platformStorage.setItem(DEVICE_ID_KEY, id)
  }
  return id
}
