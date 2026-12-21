import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import type {
  BookSortKey,
  BookSortOrder,
  FontFamilyOption,
  ThemeMode,
  TxtTocPatternRule,
  ViewerSettings,
  ViewMode
} from '@/types'
import { platformStorage } from '@/services/storage/platformAdapter'
import { AUTO_LANGUAGE, setLanguagePreference } from '@/i18n'

const SETTINGS_STORAGE_KEY = 'viewer_settings_v2'
const VALID_SORT_KEYS: ReadonlySet<BookSortKey> = new Set(['recent', 'name', 'progress'])
const VALID_SORT_ORDERS: ReadonlySet<BookSortOrder> = new Set(['asc', 'desc'])

const DEFAULT_SETTINGS: ViewerSettings = {
  viewMode: 'scroll',
  theme: 'light',
  fontFamily: 'sans',
  fontSize: 18,
  lineHeight: 1.75,
  pageMargin: 32,
  autoSync: true,
  syncWebDavUrl: '',
  syncWebDavUsername: '',
  syncWebDavRememberPassword: true,
  syncWebDavFolder: '/home/easyviewer',
  txtTocRules: [],
  language: AUTO_LANGUAGE,
  librarySortBy: 'recent',
  librarySortOrder: 'desc'
}

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<ViewerSettings>({ ...DEFAULT_SETTINGS, txtTocRules: [] })
  const isLoaded = ref(false)

  async function initSettings() {
    if (isLoaded.value) return
    const saved = await platformStorage.getItem<Partial<ViewerSettings>>(SETTINGS_STORAGE_KEY, {})
    // Dropped from older saved settings: the removed HTTP sync-server mode, and the link to a
    // download WebDAV connection (sync now has its own WebDAV account).
    const {
      syncEndpoint: _endpoint,
      syncProvider: _provider,
      syncWebDavConnectionId: _connectionId,
      ...current
    } = saved as Partial<ViewerSettings> & {
      syncEndpoint?: unknown
      syncProvider?: unknown
      syncWebDavConnectionId?: unknown
    }
    settings.value = {
      ...DEFAULT_SETTINGS,
      ...current,
      txtTocRules: Array.isArray(saved.txtTocRules) ? saved.txtTocRules : [],
      librarySortBy: VALID_SORT_KEYS.has(current.librarySortBy as BookSortKey)
        ? (current.librarySortBy as BookSortKey)
        : DEFAULT_SETTINGS.librarySortBy,
      librarySortOrder: VALID_SORT_ORDERS.has(current.librarySortOrder as BookSortOrder)
        ? (current.librarySortOrder as BookSortOrder)
        : DEFAULT_SETTINGS.librarySortOrder
    }
    applyGlobalThemeClass(settings.value.theme)
    setLanguagePreference(settings.value.language)
    isLoaded.value = true
  }

  /** `auto` (system language) or a language code. */
  function setLanguage(code: string) {
    settings.value.language = code || AUTO_LANGUAGE
    setLanguagePreference(settings.value.language)
  }

  let lastAppliedKey: string | null = null
  let saveSettingsTimer: ReturnType<typeof setTimeout> | null = null
  const systemBarSurface = ref<'library' | 'surface' | 'reader'>('library')

  const THEME_BAR_PALETTE: Record<
    ThemeMode,
    { surface: string; bg: string; readerBg: string }
  > = {
    light: { surface: '#ffffff', bg: '#f8fafc', readerBg: '#ffffff' },
    sepia: { surface: '#f8f1e3', bg: '#efe4cc', readerBg: '#f4ecd8' },
    dark: { surface: '#111827', bg: '#0b0f19', readerBg: '#000000' }
  }

  function resolveSystemBarColors(
    theme: ThemeMode,
    mode: 'library' | 'surface' | 'reader'
  ): { topColor: string; bottomColor: string; isDark: boolean } {
    const palette = THEME_BAR_PALETTE[theme] || THEME_BAR_PALETTE.light
    const isDark = theme === 'dark'
    if (mode === 'reader') {
      return { topColor: palette.readerBg, bottomColor: palette.readerBg, isDark }
    }
    if (mode === 'surface') {
      return { topColor: palette.surface, bottomColor: palette.surface, isDark }
    }
    return { topColor: palette.surface, bottomColor: palette.bg, isDark }
  }

  function applyGlobalThemeClass(theme: ThemeMode) {
    if (typeof document === 'undefined') return
    const { topColor, bottomColor, isDark } = resolveSystemBarColors(theme, systemBarSurface.value)
    const key = `${theme}:${topColor}:${bottomColor}`
    if (lastAppliedKey === key && document.documentElement.classList.contains(`theme-${theme}`)) {
      return
    }
    lastAppliedKey = key
    const root = document.documentElement
    root.classList.remove('theme-light', 'theme-dark', 'theme-sepia', 'dark')
    root.classList.add(`theme-${theme}`)
    if (isDark) {
      root.classList.add('dark')
    }

    // HTML meta theme-color 및 color-scheme 동적 업데이트
    try {
      let themeMeta = document.querySelector('meta[name="theme-color"]')
      if (!themeMeta) {
        themeMeta = document.createElement('meta')
        themeMeta.setAttribute('name', 'theme-color')
        document.head.appendChild(themeMeta)
      }
      themeMeta.setAttribute('content', topColor)
      root.style.colorScheme = isDark ? 'dark' : 'light'
    } catch {
      // Ignore if DOM manipulation fails
    }

    // iOS WebKit 네이티브 브릿지 (상태바 스타일 및 상/하단 배경 컬러 동기화)
    try {
      const iosBridge = (window as any).webkit?.messageHandlers?.easyviewer_theme
      if (iosBridge && typeof iosBridge.postMessage === 'function') {
        iosBridge.postMessage({ theme, topColor, bottomColor, isDark })
      }
    } catch {
      // Ignore if not on iOS WKWebView
    }

    // Android 네이티브 브릿지 (상단 상태바 / 하단 네비게이션바 배경 및 아이콘 컬러 동기화)
    try {
      const androidBridge = (window as any).__EASYVIEWER_ANDROID__
      if (androidBridge && typeof androidBridge.setSystemBarColors === 'function') {
        androidBridge.setSystemBarColors(topColor, bottomColor, isDark)
      } else if (androidBridge && typeof androidBridge.setSystemBarTheme === 'function') {
        androidBridge.setSystemBarTheme(theme)
      }
    } catch {
      // Ignore if not on Android WebView
    }
  }

  function setSystemBarSurface(mode: 'library' | 'surface' | 'reader') {
    if (systemBarSurface.value === mode) return
    systemBarSurface.value = mode
    applyGlobalThemeClass(settings.value.theme)
  }

  function setViewMode(mode: ViewMode) {
    settings.value.viewMode = mode
  }

  function setTheme(theme: ThemeMode) {
    settings.value.theme = theme
    applyGlobalThemeClass(theme)
  }

  function setFontFamily(fontFamily: FontFamilyOption) {
    settings.value.fontFamily = fontFamily
  }

  function setFontSize(size: number) {
    settings.value.fontSize = Math.min(36, Math.max(12, size))
  }

  function setLineHeight(height: number) {
    settings.value.lineHeight = Math.min(2.6, Math.max(1.2, Math.round(height * 100) / 100))
  }

  function setPageMargin(margin: number) {
    settings.value.pageMargin = Math.min(80, Math.max(12, margin))
  }

  function addTxtTocRule(input: { prefix: string; suffix: string; closing?: string }) {
    const list = settings.value.txtTocRules ?? []
    const rule: TxtTocPatternRule = {
      id: `toc-rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      prefix: input.prefix,
      suffix: input.suffix,
      closing: input.closing || '',
      enabled: true
    }
    settings.value.txtTocRules = [...list, rule]
  }

  function toggleTxtTocRule(id: string) {
    const list = settings.value.txtTocRules ?? []
    settings.value.txtTocRules = list.map((r) =>
      r.id === id ? { ...r, enabled: !r.enabled } : r
    )
  }

  function removeTxtTocRule(id: string) {
    const list = settings.value.txtTocRules ?? []
    settings.value.txtTocRules = list.filter((r) => r.id !== id)
  }

  function setLibrarySort(sortBy: BookSortKey, sortOrder: BookSortOrder) {
    settings.value.librarySortBy = VALID_SORT_KEYS.has(sortBy) ? sortBy : 'recent'
    settings.value.librarySortOrder = VALID_SORT_ORDERS.has(sortOrder) ? sortOrder : 'desc'
  }

  function resetSettings() {
    const { librarySortBy, librarySortOrder } = settings.value
    settings.value = {
      ...DEFAULT_SETTINGS,
      txtTocRules: [],
      librarySortBy: librarySortBy ?? DEFAULT_SETTINGS.librarySortBy,
      librarySortOrder: librarySortOrder ?? DEFAULT_SETTINGS.librarySortOrder
    }
    applyGlobalThemeClass(settings.value.theme)
    setLanguagePreference(settings.value.language)
  }

  watch(
    settings,
    (newVal) => {
      applyGlobalThemeClass(newVal.theme)
      if (saveSettingsTimer) {
        clearTimeout(saveSettingsTimer)
      }
      const snapshot: ViewerSettings = {
        ...newVal,
        txtTocRules: (newVal.txtTocRules ?? []).map((r) => ({ ...r }))
      }
      saveSettingsTimer = setTimeout(() => {
        platformStorage.setItem(SETTINGS_STORAGE_KEY, snapshot)
      }, 250)
    },
    { deep: true }
  )

  return {
    settings,
    isLoaded,
    initSettings,
    setViewMode,
    setTheme,
    setFontFamily,
    setFontSize,
    setLineHeight,
    setPageMargin,
    setSystemBarSurface,
    addTxtTocRule,
    toggleTxtTocRule,
    removeTxtTocRule,
    setLanguage,
    setLibrarySort,
    resetSettings
  }
})

