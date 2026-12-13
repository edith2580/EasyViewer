import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  availableLanguages,
  currentLanguage,
  errorText,
  loadLanguageFiles,
  localizeErrorMessage,
  parseLanguagePack,
  resetLanguagePacks,
  resolveLanguage,
  setLanguagePreference,
  t
} from '@/i18n'
import * as languageService from '@/services/platform/languageService'
import LanguageModal from '@/components/library/LanguageModal.vue'
import { useSettingsStore } from '@/stores/useSettingsStore'

const ROOT = path.resolve(__dirname, '../..')
const readLanguageFile = (code: string) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/languages', `${code}.json`), 'utf8')) as Record<string, unknown>

function file(source: 'bundled' | 'user', fileName: string, data: unknown) {
  return { source, fileName, text: typeof data === 'string' ? data : JSON.stringify(data) }
}

afterEach(() => {
  resetLanguagePacks()
  setLanguagePreference('auto')
  vi.restoreAllMocks()
})

describe('language files shipped with the app', () => {
  it('en and ko have the same message ids and valid meta', () => {
    const en = readLanguageFile('en')
    const ko = readLanguageFile('ko')
    expect(en.meta).toMatchObject({ code: 'en', name: 'English' })
    expect(ko.meta).toMatchObject({ code: 'ko', name: 'Korean (한국어)' })
    const enIds = Object.keys(en).filter((k) => k !== 'meta').sort()
    const koIds = Object.keys(ko).filter((k) => k !== 'meta').sort()
    expect(koIds).toEqual(enIds)
    for (const id of enIds) {
      expect(typeof en[id], id).toBe('string')
      expect((en[id] as string).length, id).toBeGreaterThan(0)
      // Placeholders must match, or a translation would show "{name}" or drop a value.
      const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
      expect(names(ko[id] as string), id).toEqual(names(en[id] as string))
    }
  })

  it('every message id used in the source exists in en.json', () => {
    const en = readLanguageFile('en')
    const ids = new Set<string>()
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(ts|vue)$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8')
          for (const m of text.matchAll(/\bt\(\s*'([a-zA-Z0-9_.]+)'/g)) ids.add(m[1])
          for (const m of text.matchAll(/(?:purpose|fallbackId):\s*'([a-z]+\.[a-zA-Z0-9_.]+)'/g)) ids.add(m[1])
          for (const m of text.matchAll(/failForStatus\([^,]+,\s*'([a-zA-Z0-9_.]+)'\)/g)) ids.add(m[1])
        }
      }
    }
    walk(path.join(ROOT, 'src'))
    const missing = [...ids].filter((id) => !(id in en))
    expect(missing).toEqual([])
    expect(ids.size).toBeGreaterThan(300)
  })
})

describe('language pack parsing and choice', () => {
  it('accepts only files with a valid meta.code and keeps string messages', () => {
    expect(parseLanguagePack({ 'a.b': 'x' }, 'user')).toBeNull()
    expect(parseLanguagePack({ meta: { code: 'Korean!' } }, 'user')).toBeNull()
    const pack = parseLanguagePack(
      { meta: { code: 'ja', name: '日本語', author: '번역가', appVersion: '0.3.4' }, 'common.close': '閉じる', count: 3, __proto__x: 'ok' },
      'user',
      'ja.json'
    )!
    expect(pack.meta).toEqual({ code: 'ja', name: '日本語', author: '번역가', appVersion: '0.3.4' })
    expect(pack.messages['common.close']).toBe('閉じる')
    expect(pack.messages).not.toHaveProperty('count')
    expect(pack.fileName).toBe('ja.json')
  })

  it('auto picks the system language when a file exists, else English', () => {
    expect(resolveLanguage('auto', ['ko-KR'], ['en', 'ko'])).toBe('ko')
    expect(resolveLanguage('auto', ['pt-BR', 'en'], ['en', 'pt-BR'])).toBe('pt-BR')
    expect(resolveLanguage('auto', ['fr-FR', 'de'], ['en', 'ko'])).toBe('en')
    expect(resolveLanguage('auto', [], ['en', 'ko'])).toBe('en')
    // An explicit choice wins; a choice whose file is gone falls back to auto.
    expect(resolveLanguage('en', ['ko-KR'], ['en', 'ko'])).toBe('en')
    expect(resolveLanguage('ja', ['ko-KR'], ['en', 'ko'])).toBe('ko')
  })

  it('missing ids fall back to English, then to the id; placeholders are filled', async () => {
    await loadLanguageFiles(async () => [
      file('user', 'ja.json', { meta: { code: 'ja', name: 'Japanese' }, 'common.close': '閉じる' })
    ])
    setLanguagePreference('ja')
    expect(currentLanguage.value).toBe('ja')
    expect(t('common.close')).toBe('閉じる')
    expect(t('common.cancel')).toBe('Cancel')
    expect(t('no.such.id')).toBe('no.such.id')
    expect(t('library.toast.added', { count: 3 })).toBe('Added 3 documents to your offline library.')
  })
})

describe('loading the language folders', () => {
  it('lists every language, user files replace bundled ones, broken files are reported', async () => {
    const rejected = await loadLanguageFiles(async () => [
      file('bundled', 'en.json', { meta: { code: 'en', name: 'English', author: 'EasyViewer', appVersion: '0.3.4' }, 'common.close': 'Close (bundled)' }),
      file('user', 'en.json', { meta: { code: 'en', name: 'English', author: '누군가', appVersion: '0.3.5' }, 'common.close': 'Close (user)' }),
      file('user', 'ja.json', { meta: { code: 'ja', name: 'Japanese (日本語)', author: 'Tanaka', appVersion: '0.3.4' } }),
      file('user', 'broken.json', '{ not json'),
      file('user', 'nometa.json', { 'common.close': 'x' })
    ])
    expect(rejected).toEqual(['user/broken.json', 'user/nometa.json'])
    expect(availableLanguages.value.map((p) => [p.meta.code, p.source])).toEqual([
      ['en', 'user'],
      ['ja', 'user'],
      ['ko', 'builtin']
    ])
    setLanguagePreference('en')
    expect(t('common.close')).toBe('Close (user)')
    expect(availableLanguages.value.find((p) => p.meta.code === 'en')?.meta.appVersion).toBe('0.3.5')
  })

  it('keeps the built-in languages when the folders cannot be read', async () => {
    expect(await loadLanguageFiles(async () => Promise.reject(new Error('no access')))).toEqual([])
    expect(availableLanguages.value.map((p) => p.meta.code).sort()).toEqual(['en', 'ko'])
  })
})

describe('native error messages', () => {
  it('keeps the Korean text in Korean and uses the code translation elsewhere', () => {
    const native = 'TLS_INTERCEPTED: 서버와의 HTTPS 연결이 중간에서 깨졌습니다. (client error (Connect): received corrupt message)'
    setLanguagePreference('ko')
    expect(localizeErrorMessage(native)).toBe(native.replace('TLS_INTERCEPTED: ', ''))
    setLanguagePreference('en')
    expect(localizeErrorMessage(native)).toContain('The HTTPS connection to the server was broken')
    expect(localizeErrorMessage('REMOTE_FETCH_FAILED: 원격 요청 실패: dns error: no such host')).toBe(
      'Could not connect to the remote server. (dns error: no such host)'
    )
    expect(localizeErrorMessage('SOME_NEW_CODE: 알 수 없는 문제')).toBe('An error occurred (SOME_NEW_CODE).')
    expect(localizeErrorMessage('plain message')).toBe('plain message')
    expect(errorText(undefined)).toBe('An unknown error occurred.')
  })
})

describe('language screen', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('lists auto + languages, switches the UI language and opens the user folder', async () => {
    vi.spyOn(languageService, 'canOpenUserLanguagesDir').mockResolvedValue(true)
    const openSpy = vi.spyOn(languageService, 'openUserLanguagesDir').mockResolvedValue('C:\\Users\\me\\AppData\\Roaming\\com.edith.easyviewer\\languages')
    const listSpy = vi.spyOn(languageService, 'listLanguageFiles').mockResolvedValue([
      file('user', 'ja.json', { meta: { code: 'ja', name: 'Japanese (日本語)', author: 'Tanaka', appVersion: '0.3.4' } })
    ])
    const settings = useSettingsStore()

    const wrapper = mount(LanguageModal, { props: { open: true } })
    await flushPromises()

    // System language is Korean in the tests, so "auto" shows Korean.
    expect(wrapper.find('h2').text()).toBe('언어')
    expect(wrapper.find('[data-testid="language-option-auto"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="language-option-ko"]').text()).toContain('Korean (한국어)')

    await wrapper.find('[data-testid="language-option-en"]').trigger('click')
    expect(settings.settings.language).toBe('en')
    expect(wrapper.find('h2').text()).toBe('Language')

    await wrapper.find('[data-testid="language-reload"]').trigger('click')
    await flushPromises()
    expect(listSpy).toHaveBeenCalled()
    const ja = wrapper.find('[data-testid="language-option-ja"]')
    expect(ja.text()).toContain('Japanese (日本語)')
    expect(ja.text()).toContain('Author: Tanaka')
    expect(ja.text()).toContain('For app version 0.3.4')
    expect(ja.text()).toContain('User folder')

    await wrapper.find('[data-testid="language-open-folder"]').trigger('click')
    await flushPromises()
    expect(openSpy).toHaveBeenCalled()
    expect(wrapper.find('[data-testid="language-feedback"]').text()).toContain('languages')
  })

  it('hides the open-folder button where the folder cannot be opened (mobile, web)', async () => {
    vi.spyOn(languageService, 'canOpenUserLanguagesDir').mockResolvedValue(false)
    const wrapper = mount(LanguageModal, { props: { open: true } })
    await flushPromises()
    expect(wrapper.find('[data-testid="language-open-folder"]').exists()).toBe(false)
  })
})
