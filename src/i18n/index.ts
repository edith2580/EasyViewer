import { computed, ref, type Ref } from 'vue'
import enBuiltin from '../../src-tauri/languages/en.json'
import koBuiltin from '../../src-tauri/languages/ko.json'

/**
 * UI translations from JSON language files.
 *
 * A language file is `{ "meta": { code, name, author, appVersion }, "<message id>": "<text>", … }`.
 * Texts may hold `{name}` placeholders. Files come from (later ones replace earlier ones of the same
 * language code):
 *   1. built in: en and ko, compiled into the app (always available, also on web and mobile)
 *   2. bundled: the `languages` folder next to the app (shipped en/ko, replaceable)
 *   3. user: the `languages` folder in the app data folder (third-party files and updates)
 * The language is the user's choice, or "auto": the system language when a file for it exists,
 * otherwise English. A message id missing from the chosen language falls back to English.
 */

export type LanguageSource = 'builtin' | 'bundled' | 'user'

export interface LanguageMeta {
  code: string
  name: string
  author: string
  appVersion: string
}

export interface LanguagePack {
  meta: LanguageMeta
  messages: Record<string, string>
  source: LanguageSource
  fileName?: string
}

export const FALLBACK_LANGUAGE = 'en'
export const AUTO_LANGUAGE = 'auto'

const CODE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const MAX_MESSAGES = 5_000
const MAX_MESSAGE_LENGTH = 4_000
const SOURCE_RANK: Record<LanguageSource, number> = { builtin: 0, bundled: 1, user: 2 }

function shortText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/** Validates a parsed language file; `null` when it has no usable `meta.code`. */
export function parseLanguagePack(raw: unknown, source: LanguageSource, fileName?: string): LanguagePack | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const meta = record.meta && typeof record.meta === 'object' ? (record.meta as Record<string, unknown>) : null
  const code = shortText(meta?.code, 35)
  if (!meta || !CODE_PATTERN.test(code)) return null
  const messages: Record<string, string> = Object.create(null)
  let count = 0
  for (const [id, value] of Object.entries(record)) {
    if (id === 'meta' || typeof value !== 'string') continue
    if (id.length > 200 || id === '__proto__' || id === 'constructor' || id === 'prototype') continue
    if (count >= MAX_MESSAGES) break
    messages[id] = value.slice(0, MAX_MESSAGE_LENGTH)
    count++
  }
  return {
    meta: {
      code,
      name: shortText(meta.name, 100) || code,
      author: shortText(meta.author, 100),
      appVersion: shortText(meta.appVersion, 20)
    },
    messages,
    source,
    ...(fileName ? { fileName } : {})
  }
}

/** Parses a language file's text (BOM allowed); `null` when it is not a usable language file. */
export function parseLanguageFileText(text: string, source: LanguageSource, fileName?: string): LanguagePack | null {
  try {
    return parseLanguagePack(JSON.parse(text.replace(/^\uFEFF/, '')), source, fileName)
  } catch {
    return null
  }
}

/**
 * The language to show: the explicit choice if available; for "auto", the first system language
 * that has a file (exact code, then its base language: `ko-KR` → `ko`); otherwise English.
 */
export function resolveLanguage(preference: string, systemLanguages: readonly string[], available: readonly string[]): string {
  const has = (code: string) => available.includes(code)
  if (preference && preference !== AUTO_LANGUAGE && has(preference)) return preference
  for (const raw of systemLanguages) {
    const tag = raw.trim()
    if (!tag) continue
    const exact = available.find((code) => code.toLowerCase() === tag.toLowerCase())
    if (exact) return exact
    const base = tag.split('-')[0].toLowerCase()
    if (has(base)) return base
  }
  return FALLBACK_LANGUAGE
}

/** Fills `{name}` placeholders. */
export function interpolate(text: string, params?: Record<string, string | number>): string {
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match
  )
}

function systemLanguages(): string[] {
  if (typeof navigator === 'undefined') return []
  const list = Array.isArray(navigator.languages) && navigator.languages.length ? navigator.languages : [navigator.language]
  return list.filter((l): l is string => typeof l === 'string')
}

// ---- State ---------------------------------------------------------------------------------------

// One shared state even if this module is loaded more than once (test runners can do that).
interface I18nState {
  packs: Ref<Record<string, LanguagePack>>
  preference: Ref<string>
}
const globalHolder = globalThis as typeof globalThis & { __easyViewerI18n?: I18nState }
const state: I18nState = (globalHolder.__easyViewerI18n ??= {
  packs: ref<Record<string, LanguagePack>>({}),
  preference: ref<string>(AUTO_LANGUAGE)
})
const packs = state.packs
const preference = state.preference

/** Adds language packs; a pack from a later source (user > bundled > built in) replaces an earlier one. */
export function registerLanguagePacks(list: Array<LanguagePack | null | undefined>): void {
  const next = { ...packs.value }
  for (const pack of list) {
    if (!pack) continue
    const current = next[pack.meta.code]
    if (!current || SOURCE_RANK[pack.source] >= SOURCE_RANK[current.source]) next[pack.meta.code] = pack
  }
  packs.value = next
}

/** Forgets every pack except the built-in ones (tests, reloading the folders). */
export function resetLanguagePacks(): void {
  packs.value = {}
  registerLanguagePacks([
    parseLanguagePack(enBuiltin, 'builtin', 'en.json'),
    parseLanguagePack(koBuiltin, 'builtin', 'ko.json')
  ])
}
resetLanguagePacks()

/** The code of the language being shown. */
export const currentLanguage = computed(() =>
  resolveLanguage(preference.value, systemLanguages(), Object.keys(packs.value))
)

/** Every available language, for the picker (sorted by name). */
export const availableLanguages = computed(() =>
  Object.values(packs.value).sort((a, b) => a.meta.name.localeCompare(b.meta.name))
)

/** `auto` or a language code. */
export const languagePreference = computed(() => preference.value)

export function setLanguagePreference(value: string | undefined): void {
  preference.value = value && value.trim() ? value.trim() : AUTO_LANGUAGE
  if (typeof document !== 'undefined') document.documentElement.lang = currentLanguage.value
}

/** Translated text for `id` (English when the current language lacks it, the id itself as a last resort). */
export function t(id: string, params?: Record<string, string | number>): string {
  const own = packs.value[currentLanguage.value]?.messages[id]
  const text = own ?? packs.value[FALLBACK_LANGUAGE]?.messages[id] ?? id
  return interpolate(text, params)
}

/** Whether `id` exists in the current language or English. */
export function hasMessage(id: string): boolean {
  return Boolean(packs.value[currentLanguage.value]?.messages[id] ?? packs.value[FALLBACK_LANGUAGE]?.messages[id])
}

/**
 * Loads the language files of the bundled and user `languages` folders (desktop/mobile app) on top
 * of the built-in ones. Broken files are skipped. Returns the files that could not be used.
 */
export async function loadLanguageFiles(
  list: () => Promise<Array<{ source: 'bundled' | 'user'; fileName: string; text: string }>>
): Promise<string[]> {
  resetLanguagePacks()
  let entries: Array<{ source: 'bundled' | 'user'; fileName: string; text: string }> = []
  try {
    entries = await list()
  } catch {
    return []
  }
  const rejected: string[] = []
  const parsed = entries.map((entry) => {
    const pack = parseLanguageFileText(entry.text, entry.source, entry.fileName)
    if (!pack) rejected.push(`${entry.source}/${entry.fileName}`)
    return pack
  })
  // Bundled first, then user, so the user folder wins for the same language code.
  registerLanguagePacks(parsed.filter((p) => p?.source === 'bundled'))
  registerLanguagePacks(parsed.filter((p) => p?.source === 'user'))
  if (typeof document !== 'undefined') document.documentElement.lang = currentLanguage.value
  return rejected
}

// ---- Native error messages -----------------------------------------------------------------------

const NATIVE_CODE = /^([A-Z][A-Z0-9_]{2,40}):\s*/
const HANGUL = /[\u3131-\u318E\uAC00-\uD7A3]/

/**
 * Messages from the app's native side are written as `CODE: <Korean text>[: <technical detail>]`.
 * In Korean they are shown as written (without the code); in other languages as the translation of
 * `errors.<CODE>`, followed by any technical (non-Korean) detail. Other messages pass through.
 */
export function localizeErrorMessage(message: string): string {
  const match = NATIVE_CODE.exec(message)
  if (!match) return message
  const code = match[1]
  const rest = message.slice(match[0].length)
  if (currentLanguage.value === 'ko') return rest || message
  const detail = rest
    .split(/:\s+/)
    .slice(1)
    .filter((part) => part && !HANGUL.test(part))
    .join(': ')
  const id = `errors.${code}`
  const text = hasMessage(id) ? t(id) : t('errors.generic', { code })
  return detail ? `${text} (${detail})` : text
}

/** Text of any thrown value, localized (see `localizeErrorMessage`). */
export function errorText(err: unknown, fallbackId = 'errors.unknown'): string {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return message ? localizeErrorMessage(message) : t(fallbackId)
}
