<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useBookStore } from '@/stores/useBookStore'
import { useSettingsStore } from '@/stores/useSettingsStore'
import { errorText, t } from '@/i18n'
import { platformStorage } from '@/services/storage/platformAdapter'
import { EpubViewerEngine } from '@/engines/epub/epubEngine'
import {
  detectAndDecodeText,
  paginateTxtDocument,
  parseOffsetLocator,
  parseTxtDocument,
  recomputeTxtToc,
  searchTxtDocument,
  type TxtParagraph
} from '@/engines/txt/txtEngine'
import {
  distinctChars,
  preloadFontsForText,
  TxtPaginationSession,
  type TxtPaginationState,
  TXT_PAGE_HEADING_CLASS,
  TXT_PAGE_PARA_CLASS
} from '@/engines/txt/txtMeasuredPagination'
import type { BookmarkItem, SearchResultItem, TocItem } from '@/types'
import ViewerSettingsPanel from '@/components/viewer/ViewerSettingsPanel.vue'
import TxtTocPatternModal from '@/components/viewer/TxtTocPatternModal.vue'
import ViewerSideDrawer, { type DrawerTab } from '@/components/viewer/ViewerSideDrawer.vue'
import {
  ArrowLeft,
  ListTree,
  Bookmark,
  BookmarkCheck,
  Search,
  Settings,
  RefreshCw,
  Loader2
} from 'lucide-vue-next'

const route = useRoute()
const router = useRouter()
const bookStore = useBookStore()
const settingsStore = useSettingsStore()

const bookId = computed(() => String(route.params.id || ''))
const currentBook = computed(() => bookStore.books.find((b) => b.id === bookId.value))
const bookBookmarks = computed(() => bookStore.getBookBookmarks(bookId.value))

const isLoading = ref(true)
const loadError = ref('')
const toastMsg = ref('')
/** A newer reading position from another device, offered (not forced) after opening the book. */
const remoteOffer = ref<{
  locator: string
  percentage: number
  chapterTitle?: string
  deviceLabel: string
} | null>(null)
/** `updatedAt` of the position the book was opened at; only newer remote positions are offered. */
let openBaselineUpdatedAt = 0

// Drawer & Settings UI states
const drawerOpen = ref(false)
const drawerTab = ref<DrawerTab>('toc')
const settingsOpen = ref(false)
const tocPatternModalOpen = ref(false)

// Top/bottom navigation bars overlay the document; a tap in the center toggles them.
const menuVisible = ref(true)
const readerCanvasRef = ref<HTMLElement | null>(null)

// Document state
const tocItems = ref<TocItem[]>([])
const currentLocator = ref<string>('')
const currentPercentage = ref<number>(0)
const currentChapterTitle = ref<string>(t('reader.body'))

// Search state
const isSearching = ref(false)
const searchResults = ref<SearchResultItem[]>([])
const highlightedKeyword = ref('')
const highlightedParaIndex = ref<number | null>(null)

// EPUB Engine
const epubContainerRef = ref<HTMLElement | null>(null)
let epubEngine: EpubViewerEngine | null = null

// TXT Engine state (shallowRef avoids creating 50,000+ Vue reactive proxies)
const txtEncoding = ref('UTF-8')
const txtParagraphs = shallowRef<TxtParagraph[]>([])
const txtTotalLength = ref(1)
const txtScrollContainerRef = ref<HTMLElement | null>(null)
const txtPaginatedViewportRef = ref<HTMLElement | null>(null)
// The element that holds one page of text; pagination measures layout inside it.
const txtPageContentRef = ref<HTMLElement | null>(null)
// Paginated TXT: the reading session (page measuring + background page index) and its state.
let txtSession: TxtPaginationSession | null = null
const txtPageState = shallowRef<TxtPaginationState>({
  page: null,
  pageNumber: null,
  totalPages: null,
  progress: 0,
  hasPrev: false,
  hasNext: false
})
const txtCurrentPage = computed(() => txtPageState.value.page)
const viewportSize = ref({ width: 900, height: 680 })

// Virtual Scroll state for TXT vertical scroll mode
const VIRTUAL_OVERSCAN = 35
let txtParaOffsets = new Float64Array(1)
// Reactive version counter: txtParaOffsets is a plain typed array, so computeds that
// read it must depend on this counter to be recomputed after a layout change (e.g. resize).
const virtualMetricsVersion = ref(0)
const virtualTotalHeight = ref(0)
const virtualStartIdx = ref(0)
const virtualEndIdx = ref(80)

const virtualVisibleParagraphs = computed(() =>
  txtParagraphs.value.slice(virtualStartIdx.value, virtualEndIdx.value)
)

const virtualTopSpacerPx = computed(() => {
  void virtualMetricsVersion.value
  return txtParaOffsets[virtualStartIdx.value] || 0
})

const virtualBottomSpacerPx = computed(() => {
  void virtualMetricsVersion.value
  return Math.max(0, virtualTotalHeight.value - (txtParaOffsets[virtualEndIdx.value] || 0))
})

// Active TOC entry for TXT: the last heading at or before the current reading offset.
// (Matching by id instead of label avoids highlighting several entries with the same title.)
const currentTocId = computed<string | undefined>(() => {
  if (currentBook.value?.format !== 'txt') return undefined
  const offset = parseOffsetLocator(currentLocator.value)
  let activeId: string | undefined
  for (const item of tocItems.value) {
    if (parseOffsetLocator(item.href) <= offset) activeId = item.id
    else break
  }
  return activeId
})

const isCurrentPositionBookmarked = computed(() =>
  bookBookmarks.value.some((b) => b.locator === currentLocator.value)
)

const fontFamilyCss = computed(() => {
  const map: Record<string, string> = {
    sans: '"Pretendard Variable", Pretendard, "Noto Sans KR", -apple-system, BlinkMacSystemFont, sans-serif',
    serif: '"Nanum Myeongjo", "Noto Serif KR", Georgia, serif',
    mono: '"D2Coding", Consolas, monospace',
    system: 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif'
  }
  return map[settingsStore.settings.fontFamily] || map.sans
})

function showToast(msg: string) {
  toastMsg.value = msg
  setTimeout(() => {
    if (toastMsg.value === msg) toastMsg.value = ''
  }, 2600)
}

function recalculateTxtVirtualMetrics() {
  const paras = txtParagraphs.value
  const n = paras.length
  const offsets = new Float64Array(n + 1)
  if (n === 0) {
    txtParaOffsets = offsets
    virtualTotalHeight.value = 0
    virtualStartIdx.value = 0
    virtualEndIdx.value = 0
    virtualMetricsVersion.value++
    return
  }

  const maxArticleWidth = Math.min(viewportSize.value.width || 880, 896)
  const usableWidth = Math.max(200, maxArticleWidth - settingsStore.settings.pageMargin * 2)
  const fontSize = settingsStore.settings.fontSize
  const lineHeight = settingsStore.settings.lineHeight
  const linePx = fontSize * lineHeight
  const charsPerLine = Math.max(12, Math.floor(usableWidth / (fontSize * 0.92)))

  const heights = new Float64Array(n)
  let y = 0
  for (let i = 0; i < n; i++) {
    offsets[i] = y
    const p = paras[i]
    const len = p.text.length
    const lines = len === 0 ? 1 : Math.ceil(len / charsPerLine)
    const headingExtra = p.isHeading ? 36 : 0
    const h = lines * linePx + 12 + headingExtra
    heights[i] = h
    y += h
  }
  offsets[n] = y
  txtParaHeights = heights
  txtParaOffsets = offsets
  virtualTotalHeight.value = y
  virtualMetricsVersion.value++
}

// The initial paragraph heights are only estimates. Once paragraphs are actually rendered,
// replace the estimates with real measured heights; otherwise spacer sizes drift from the
// real layout and the viewport jumps (typically back toward the top) while wheel-scrolling.
let txtParaHeights = new Float64Array(0)
let isMeasuringTxt = false
// True while scrollToTxtOffset() is positioning the viewport; measurement must not
// re-anchor the scroll position against the stale (pre-jump) scrollTop in that case.
let txtNavigating = false

async function waitMeasureIdle() {
  while (isMeasuringTxt) {
    await nextTick()
  }
}

// Returns true when any paragraph height was corrected (i.e. offsets changed).
async function measureRenderedParagraphs(): Promise<boolean> {
  if (isMeasuringTxt) return false
  const container = txtScrollContainerRef.value
  const n = txtParagraphs.value.length
  if (!container || n === 0 || txtParaHeights.length !== n) return false
  const start = virtualStartIdx.value
  const end = virtualEndIdx.value
  if (end - start < 2) return false

  isMeasuringTxt = true
  try {
    let changed = false
    const newHeights = txtParaHeights.slice()
    let prevTop = -1
    let prevIdx = -1
    for (let i = start; i < end; i++) {
      const el = document.getElementById(`txt-para-${i}`) as HTMLElement | null
      if (!el) {
        prevIdx = -1
        continue
      }
      const top = el.offsetTop
      if (prevIdx >= 0 && prevIdx === i - 1) {
        const h = top - prevTop
        if (h > 0 && Math.abs(h - newHeights[prevIdx]) > 0.5) {
          newHeights[prevIdx] = h
          changed = true
        }
      }
      prevTop = top
      prevIdx = i
    }
    if (!changed) return false

    const oldOffsets = txtParaOffsets
    const scrollTop = container.scrollTop
    const anchor = findParaIndexAtY(scrollTop)
    const anchorDelta = scrollTop - (oldOffsets[anchor] || 0)

    const offsets = new Float64Array(n + 1)
    let y = 0
    for (let i = 0; i < n; i++) {
      offsets[i] = y
      y += newHeights[i]
    }
    offsets[n] = y
    txtParaHeights = newHeights
    txtParaOffsets = offsets
    virtualTotalHeight.value = y
    virtualMetricsVersion.value++

    await nextTick()
    if (scrollTop > 0 && !txtNavigating) {
      container.scrollTop = Math.round(offsets[anchor] + anchorDelta)
    }
    return true
  } finally {
    isMeasuringTxt = false
  }
}

watch([virtualStartIdx, virtualEndIdx, virtualMetricsVersion], () => measureRenderedParagraphs(), {
  flush: 'post'
})

function findParaIndexAtY(y: number): number {
  const n = txtParagraphs.value.length
  if (n <= 1 || y <= 0) return 0
  let low = 0
  let high = n - 1
  while (low < high) {
    const mid = (low + high + 1) >>> 1
    if (txtParaOffsets[mid] <= y) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return low
}

function findParaIndexByOffset(charOffset: number): number {
  const paras = txtParagraphs.value
  const n = paras.length
  if (n <= 1 || charOffset <= 0) return 0
  let low = 0
  let high = n - 1
  while (low < high) {
    const mid = (low + high + 1) >>> 1
    if (paras[mid].startOffset <= charOffset) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return low
}

function updateVirtualWindow(scrollTop: number, force = false) {
  const n = txtParagraphs.value.length
  if (n === 0) {
    virtualStartIdx.value = 0
    virtualEndIdx.value = 0
    return
  }
  const viewH = viewportSize.value.height || 700
  const firstVisible = findParaIndexAtY(scrollTop)
  const lastVisible = findParaIndexAtY(scrollTop + viewH)
  const nextStart = Math.max(0, firstVisible - VIRTUAL_OVERSCAN)
  const nextEnd = Math.min(n, lastVisible + VIRTUAL_OVERSCAN + 1)

  if (
    force ||
    Math.abs(nextStart - virtualStartIdx.value) >= 8 ||
    Math.abs(nextEnd - virtualEndIdx.value) >= 8 ||
    firstVisible < virtualStartIdx.value + 5 ||
    lastVisible > virtualEndIdx.value - 5
  ) {
    virtualStartIdx.value = nextStart
    virtualEndIdx.value = nextEnd
  }
}

async function loadDocument() {
  isLoading.value = true
  loadError.value = ''

  await settingsStore.initSettings()
  await bookStore.initLibrary()

  const book = currentBook.value
  if (!book) {
    loadError.value = t('reader.error.notFound')
    isLoading.value = false
    return
  }

  const buffer = await platformStorage.loadBookBinary(book.id, book.storedPath)
  if (!buffer) {
    loadError.value = t('reader.error.noData')
    isLoading.value = false
    return
  }

  const savedLoc = bookStore.positions[book.id]
  openBaselineUpdatedAt = savedLoc?.updatedAt ?? 0
  const initialLocator = savedLoc?.locator || ''
  const initialPercentage = savedLoc?.percentage ?? 0
  currentLocator.value = initialLocator
  currentPercentage.value = initialPercentage
  currentChapterTitle.value = savedLoc?.chapterTitle || t('reader.body')

  if (book.format === 'epub') {
    isLoading.value = false
    await nextTick()
    if (!epubContainerRef.value) return
    epubEngine = new EpubViewerEngine()
    epubEngine.setTapHandler(handleReaderTap)
    epubEngine.setKeyHandler(handleKeydown)
    try {
      const info = await epubEngine.loadBook(
        buffer,
        epubContainerRef.value,
        settingsStore.settings,
        initialLocator,
        (loc) => {
          currentLocator.value = loc.cfi
          currentPercentage.value = loc.percentage
          currentChapterTitle.value = loc.chapterTitle
          bookStore.saveReadingLocation(book.id, loc.cfi, loc.percentage, loc.chapterTitle)
        },
        initialPercentage
      )
      tocItems.value = info.toc
    } catch (err: any) {
      loadError.value = err?.message ? errorText(err) : t('reader.error.epubRender')
    }
  } else {
    // TXT Document
    const decoded = detectAndDecodeText(buffer)
    txtEncoding.value = decoded.encoding
    const parsed = parseTxtDocument(decoded.text, settingsStore.settings.txtTocRules)
    txtParagraphs.value = parsed.paragraphs
    tocItems.value = parsed.toc
    txtTotalLength.value = parsed.totalLength
    isLoading.value = false

    await nextTick()
    updateViewportMeasurements()
    const targetOffset = parseOffsetLocator(initialLocator)

    if (settingsStore.settings.viewMode === 'scroll') {
      recalculateTxtVirtualMetrics()
      await scrollToTxtOffset(targetOffset)
    } else {
      recalculateTxtPages(targetOffset)
    }
  }
}

function updateViewportMeasurements() {
  const el = txtPaginatedViewportRef.value || txtScrollContainerRef.value
  if (el) {
    viewportSize.value = {
      width: el.clientWidth || 880,
      height: el.clientHeight || 660
    }
  }
}

// Incremented on every (re)pagination so a stale font preload can't touch a newer session.
let txtPaginationGen = 0
let txtCharsCache: { paragraphs: TxtParagraph[]; chars: string } | null = null

function txtBookChars(): string {
  if (txtCharsCache?.paragraphs !== txtParagraphs.value) {
    txtCharsCache = { paragraphs: txtParagraphs.value, chars: distinctChars(txtParagraphs.value) }
  }
  return txtCharsCache.chars
}

function createTxtSession(targetCharOffset: number, deferBackground: boolean) {
  const pageEl = txtPageContentRef.value
  if (!pageEl) return null
  return new TxtPaginationSession(
    txtParagraphs.value,
    txtTotalLength.value,
    pageEl,
    targetCharOffset,
    (state) => {
      txtPageState.value = state
    },
    // Used only if the page element can't be measured (no size yet).
    () =>
      paginateTxtDocument(txtParagraphs.value, txtTotalLength.value, {
        containerWidth: viewportSize.value.width,
        containerHeight: viewportSize.value.height,
        fontSize: settingsStore.settings.fontSize,
        lineHeight: settingsStore.settings.lineHeight,
        pageMargin: settingsStore.settings.pageMargin
      }),
    { deferBackground }
  )
}

/**
 * (Re)starts paginated TXT reading at `targetCharOffset`: the page there is measured and shown
 * immediately, the full page index is built in the background (see TxtPaginationSession).
 *
 * Web fonts (Noto Sans KR is split into many unicode-range files) are loaded for every
 * character of the book first, and the background index waits for them: measuring while font
 * files keep arriving would change line breaks under it. If new fonts did arrive, the page on
 * screen is re-measured once.
 */
function recalculateTxtPages(targetCharOffset = 0) {
  if (currentBook.value?.format !== 'txt') return
  txtSession?.destroy()
  txtSession = null
  const gen = ++txtPaginationGen
  const fontsReady = preloadFontsForText(
    fontFamilyCss.value,
    settingsStore.settings.fontSize,
    txtBookChars()
  )
  txtSession = createTxtSession(targetCharOffset, true)
  syncTxtPaginatedLocation()

  void fontsReady.then((fontsChanged) => {
    if (gen !== txtPaginationGen || !txtSession) return
    if (!fontsChanged) {
      txtSession.startBackground()
      return
    }
    const start = txtSession.currentStartOffset ?? targetCharOffset
    txtSession.destroy()
    txtSession = createTxtSession(start, false)
    syncTxtPaginatedLocation()
  })
}

/** Shows the page containing `offset` (TOC, bookmarks, search, slider, sync). */
function goToTxtPageOffset(offset: number) {
  if (!txtSession) {
    recalculateTxtPages(offset)
    return
  }
  txtSession.goToOffset(offset)
  syncTxtPaginatedLocation()
}

function destroyTxtSession() {
  txtSession?.destroy()
  txtSession = null
}

function syncTxtPaginatedLocation() {
  if (currentBook.value?.format !== 'txt' || settingsStore.settings.viewMode !== 'paginated') return
  const page = txtCurrentPage.value
  if (!page) return

  const locator = `offset:${page.startOffset}`
  const heading = findTxtChapterForOffset(page.startOffset)
  currentLocator.value = locator
  currentPercentage.value = page.percentage
  currentChapterTitle.value = heading
  bookStore.saveReadingLocation(bookId.value, locator, page.percentage, heading)
}

function findTxtChapterForOffset(offset: number): string {
  let active = t('reader.body')
  for (const item of tocItems.value) {
    const itemOffset = parseOffsetLocator(item.href)
    if (itemOffset <= offset) {
      active = item.label
    } else {
      break
    }
  }
  return active
}

async function scrollToTxtOffset(offset: number) {
  const n = txtParagraphs.value.length
  if (n === 0) return
  if (txtParaOffsets.length !== n + 1) {
    recalculateTxtVirtualMetrics()
  }
  const targetIdx = findParaIndexByOffset(offset)

  // Paragraph offsets above the target are estimates until the paragraphs around it have
  // been rendered and measured. Render the target window, measure, then position using the
  // corrected offsets (repeat until stable) so the jump lands on the intended paragraph.
  txtNavigating = true
  try {
    for (let pass = 0; pass < 4; pass++) {
      virtualStartIdx.value = Math.max(0, targetIdx - VIRTUAL_OVERSCAN)
      virtualEndIdx.value = Math.min(n, targetIdx + VIRTUAL_OVERSCAN + 25)

      await nextTick()
      await waitMeasureIdle()
      const container = txtScrollContainerRef.value
      if (!container) return
      const changed = await measureRenderedParagraphs()
      container.scrollTop = Math.round(txtParaOffsets[targetIdx] || 0)
      if (!changed) break
    }
    const container = txtScrollContainerRef.value
    if (container) {
      updateVirtualWindow(container.scrollTop, true)
    }
  } finally {
    txtNavigating = false
  }
}

function handleTxtScroll() {
  if (currentBook.value?.format !== 'txt' || settingsStore.settings.viewMode !== 'scroll') return
  const container = txtScrollContainerRef.value
  if (!container) return

  const scrollTop = container.scrollTop
  updateVirtualWindow(scrollTop)

  const paraIdx = findParaIndexAtY(scrollTop)
  const para = txtParagraphs.value[paraIdx]
  const approxOffset = para ? para.startOffset : 0
  const maxScroll = Math.max(1, container.scrollHeight - container.clientHeight)
  const ratio = Math.max(0, Math.min(1, scrollTop / maxScroll))
  const pct = Math.round(ratio * 1000) / 10
  const locator = `offset:${approxOffset}`
  const heading = findTxtChapterForOffset(approxOffset)

  currentLocator.value = locator
  currentPercentage.value = pct
  currentChapterTitle.value = heading
  bookStore.saveReadingLocation(bookId.value, locator, pct, heading)
}

async function prevPage() {
  if (currentBook.value?.format === 'epub') {
    if (settingsStore.settings.viewMode === 'paginated') await epubEngine?.prev()
    else epubEngine?.scrollByScreen(-1)
    return
  }

  if (settingsStore.settings.viewMode === 'paginated') {
    if (txtSession?.prev()) syncTxtPaginatedLocation()
  } else if (txtScrollContainerRef.value) {
    txtScrollContainerRef.value.scrollBy({
      top: -txtScrollContainerRef.value.clientHeight * 0.85,
      behavior: 'smooth'
    })
  }
}

async function nextPage() {
  if (currentBook.value?.format === 'epub') {
    if (settingsStore.settings.viewMode === 'paginated') await epubEngine?.next()
    else epubEngine?.scrollByScreen(1)
    return
  }

  if (settingsStore.settings.viewMode === 'paginated') {
    if (txtSession?.next()) syncTxtPaginatedLocation()
  } else if (txtScrollContainerRef.value) {
    txtScrollContainerRef.value.scrollBy({
      top: txtScrollContainerRef.value.clientHeight * 0.85,
      behavior: 'smooth'
    })
  }
}

/**
 * Tap zones (relative to the full reader screen):
 *   paginated mode            scroll mode
 *   ┌──────────────────┐      ┌──────────────────┐
 *   │   top 1/3: menu  │      │                  │
 *   ├─────┬──────┬─────┤      │                  │
 *   │prev │ menu │next │      │   anywhere: menu │
 *   ├─────┴──────┴─────┤      │                  │
 *   │ bottom 1/3: next │      │                  │
 *   └──────────────────┘      └──────────────────┘
 */
function handleReaderTap(clientX: number, clientY: number) {
  if (isLoading.value || loadError.value || drawerOpen.value || settingsOpen.value) return
  const el = readerCanvasRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return

  if (settingsStore.settings.viewMode !== 'paginated') {
    menuVisible.value = !menuVisible.value
    return
  }

  const rx = (clientX - rect.left) / rect.width
  const ry = (clientY - rect.top) / rect.height
  if (ry >= 2 / 3) {
    nextPage()
  } else if (ry >= 1 / 3 && rx < 1 / 3) {
    prevPage()
  } else if (ry >= 1 / 3 && rx > 2 / 3) {
    nextPage()
  } else {
    menuVisible.value = !menuVisible.value
  }
}

function handleCanvasClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null
  if (target?.closest('a[href], button, input, textarea, select, label')) return
  // A click that ends a drag-selection must not flip the page.
  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && selection.toString().trim()) return
  handleReaderTap(e.clientX, e.clientY)
}

async function handleProgressSliderChange(e: Event) {
  const pct = Number((e.target as HTMLInputElement).value)
  currentPercentage.value = pct

  if (currentBook.value?.format === 'epub') {
    await epubEngine?.goToPercentage(pct)
  } else {
    const targetOffset = Math.round((pct / 100) * txtTotalLength.value)
    if (settingsStore.settings.viewMode === 'paginated') {
      goToTxtPageOffset(targetOffset)
    } else {
      await scrollToTxtOffset(targetOffset)
    }
  }
}

function openDrawerTab(tab: DrawerTab) {
  drawerTab.value = tab
  drawerOpen.value = true
}

async function handleSelectToc(item: TocItem) {
  drawerOpen.value = false
  if (currentBook.value?.format === 'epub') {
    await epubEngine?.goTo(item.href)
  } else {
    const offset = parseOffsetLocator(item.href)
    if (settingsStore.settings.viewMode === 'paginated') {
      goToTxtPageOffset(offset)
    } else {
      await scrollToTxtOffset(offset)
    }
  }
}

async function handleToggleBookmark() {
  if (!currentBook.value) return
  const existing = bookBookmarks.value.find((b) => b.locator === currentLocator.value)
  if (existing) {
    await bookStore.removeBookmark(currentBook.value.id, existing.id)
    showToast(t('reader.toast.bookmarkRemoved'))
    return
  }
  await handleAddBookmark()
}

async function handleAddBookmark() {
  if (!currentBook.value) return
  let excerpt = `${currentChapterTitle.value} (${currentPercentage.value.toFixed(1)}%)`
  if (currentBook.value.format === 'txt') {
    const offset = parseOffsetLocator(currentLocator.value)
    const para = txtParagraphs.value.find(
      (p) => p.startOffset >= offset && p.text.trim().length > 0
    )
    if (para) {
      excerpt = para.text.trim().slice(0, 100)
    }
  }

  await bookStore.addBookmark(
    currentBook.value.id,
    currentLocator.value || 'offset:0',
    currentPercentage.value,
    currentChapterTitle.value || currentBook.value.title,
    excerpt
  )
  showToast(t('reader.toast.bookmarkAdded'))
}

async function handleSelectBookmark(bm: BookmarkItem) {
  drawerOpen.value = false
  if (currentBook.value?.format === 'epub') {
    await epubEngine?.goTo(bm.locator)
  } else {
    const offset = parseOffsetLocator(bm.locator)
    if (settingsStore.settings.viewMode === 'paginated') {
      goToTxtPageOffset(offset)
    } else {
      await scrollToTxtOffset(offset)
    }
  }
}

async function handleUnifiedSearch(query: string) {
  const q = query.trim()
  if (!q || !currentBook.value) return
  isSearching.value = true
  highlightedKeyword.value = q

  try {
    if (currentBook.value.format === 'epub') {
      searchResults.value = (await epubEngine?.search(q)) || []
    } else {
      searchResults.value = searchTxtDocument(txtParagraphs.value, txtTotalLength.value, q)
    }
  } finally {
    isSearching.value = false
  }
}

async function handleSelectSearchResult(hit: SearchResultItem, query: string) {
  drawerOpen.value = false
  highlightedKeyword.value = query

  if (currentBook.value?.format === 'epub') {
    await epubEngine?.goTo(hit.locator)
    epubEngine?.highlightSearchCfi(hit.locator)
  } else {
    const offset = parseOffsetLocator(hit.locator)
    highlightedParaIndex.value = hit.matchIndex ?? null
    if (settingsStore.settings.viewMode === 'paginated') {
      goToTxtPageOffset(offset)
    } else {
      await scrollToTxtOffset(offset)
      await nextTick()
      const paraEl = document.getElementById(`txt-para-${hit.matchIndex}`)
      if (paraEl) {
        paraEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    }
  }
}

async function goToLocator(locator: string) {
  if (currentBook.value?.format === 'epub') {
    await epubEngine?.goTo(locator)
  } else {
    const offset = parseOffsetLocator(locator)
    if (settingsStore.settings.viewMode === 'paginated') {
      goToTxtPageOffset(offset)
    } else {
      await scrollToTxtOffset(offset)
    }
  }
}

async function handleQuickSync() {
  remoteOffer.value = null
  try {
    const res = await bookStore.syncNow()
    const syncedLoc = bookStore.positions[bookId.value]
    if (syncedLoc && syncedLoc.locator !== currentLocator.value) {
      await goToLocator(syncedLoc.locator)
    }
    showToast(res.message)
  } catch (err) {
    showToast(errorText(err, 'reader.toast.syncFailed'))
  }
}

/**
 * After the book is open: sync in the background and, if another device has read further since,
 * offer to jump there (the reader never moves on its own).
 */
async function offerNewerRemotePosition() {
  const book = currentBook.value
  if (!book || loadError.value || !bookStore.isAutoSyncActive()) return
  // Quick sync (or the result of one from the last couple of minutes); problems are shown in the
  // sync screen, not over the page.
  const state = await bookStore.syncOnBookOpen()
  if (state !== 'synced' && state !== 'recent') return
  if (currentBook.value?.id !== book.id) return
  const offer = await bookStore.findNewerRemotePosition(
    book.id,
    openBaselineUpdatedAt,
    currentLocator.value
  )
  if (offer) {
    remoteOffer.value = {
      locator: offer.location.locator,
      percentage: offer.location.percentage,
      chapterTitle: offer.location.chapterTitle,
      deviceLabel: offer.deviceLabel
    }
  }
}

async function acceptRemoteOffer() {
  const offer = remoteOffer.value
  remoteOffer.value = null
  if (!offer) return
  await goToLocator(offer.locator)
  showToast(t('reader.toast.movedToRemote', { device: offer.deviceLabel }))
}

function handleKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault()
    openDrawerTab('search')
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
    e.preventDefault()
    handleToggleBookmark()
    return
  }
  if (e.key === 'Escape') {
    drawerOpen.value = false
    settingsOpen.value = false
    tocPatternModalOpen.value = false
    return
  }
  if (drawerOpen.value || settingsOpen.value || tocPatternModalOpen.value) return
  if (e.altKey || e.ctrlKey || e.metaKey) return

  // Arrow keys follow the reading direction: up/down in vertical scroll mode, left/right in
  // paginated mode. The other axis is ignored so it can't jump the view sideways/unexpectedly.
  const isScrollMode = settingsStore.settings.viewMode !== 'paginated'
  const backKey = isScrollMode ? 'ArrowUp' : 'ArrowLeft'
  const forwardKey = isScrollMode ? 'ArrowDown' : 'ArrowRight'
  if (e.key === backKey || e.key === 'PageUp') {
    e.preventDefault()
    prevPage()
  } else if (e.key === forwardKey || e.key === 'PageDown' || e.key === ' ') {
    e.preventDefault()
    nextPage()
  }
}

let layoutRafId: number | null = null

function scheduleTxtLayoutUpdate(targetOffset: number) {
  if (layoutRafId !== null) {
    cancelAnimationFrame(layoutRafId)
  }
  layoutRafId = requestAnimationFrame(async () => {
    layoutRafId = null
    updateViewportMeasurements()
    if (settingsStore.settings.viewMode === 'paginated') {
      recalculateTxtPages(targetOffset)
    } else {
      destroyTxtSession()
      recalculateTxtVirtualMetrics()
      await scrollToTxtOffset(targetOffset)
    }
  })
}

function handleResize() {
  if (currentBook.value?.format === 'txt') {
    scheduleTxtLayoutUpdate(parseOffsetLocator(currentLocator.value))
  } else {
    updateViewportMeasurements()
  }
}

// React to EPUB settings changes (including theme)
watch(
  () => settingsStore.settings,
  (newSettings) => {
    if (currentBook.value?.format === 'epub') {
      epubEngine?.applySettings(newSettings)
    }
  },
  { deep: true }
)

// React to TXT layout settings changes (ignores pure theme changes so theme switching is 0ms)
watch(
  () => [
    settingsStore.settings.viewMode,
    settingsStore.settings.fontSize,
    settingsStore.settings.lineHeight,
    settingsStore.settings.pageMargin,
    settingsStore.settings.fontFamily
  ],
  () => {
    if (currentBook.value?.format === 'txt') {
      const offset = parseOffsetLocator(currentLocator.value)
      scheduleTxtLayoutUpdate(offset)
    }
  }
)

// React to TXT custom TOC rule changes without re-decoding the book
watch(
  () => settingsStore.settings.txtTocRules,
  (rules) => {
    if (currentBook.value?.format !== 'txt' || txtParagraphs.value.length === 0) return
    const { paragraphs, toc } = recomputeTxtToc(txtParagraphs.value, rules)
    txtParagraphs.value = paragraphs
    tocItems.value = toc
    const offset = parseOffsetLocator(currentLocator.value)
    currentChapterTitle.value = findTxtChapterForOffset(offset)
    scheduleTxtLayoutUpdate(offset)
  },
  { deep: true }
)

// Sync Android/iOS top & bottom system bar colors with ReaderView menu/reading surface or full-screen panels
watch(
  [menuVisible, settingsOpen, tocPatternModalOpen, drawerOpen],
  ([visible, isSettings, isTocPattern, isDrawer]) => {
    if (isSettings || isTocPattern) {
      settingsStore.setSystemBarSurface('library')
    } else if (isDrawer) {
      settingsStore.setSystemBarSurface('surface')
    } else {
      settingsStore.setSystemBarSurface(visible ? 'surface' : 'reader')
    }
  },
  { immediate: true }
)

onMounted(() => {
  void loadDocument().then(offerNewerRemotePosition)
  window.addEventListener('keydown', handleKeydown)
  window.addEventListener('resize', handleResize)
})

onBeforeUnmount(() => {
  settingsStore.setSystemBarSurface('library')
  if (layoutRafId !== null) {
    cancelAnimationFrame(layoutRafId)
  }
  window.removeEventListener('keydown', handleKeydown)
  window.removeEventListener('resize', handleResize)
  destroyTxtSession()
  epubEngine?.destroy()
})
</script>

<template>
  <div
    class="relative h-full w-full overflow-hidden"
    :style="{
      backgroundColor: 'var(--ev-reader-bg)',
      color: 'var(--ev-text)'
    }"
  >
    <!-- Top Reader Navigation Bar (overlays the document; toggled by a center tap) -->
    <Transition
      enter-active-class="transition-transform duration-200 ease-out"
      leave-active-class="transition-transform duration-150 ease-in"
      enter-from-class="-translate-y-full"
      leave-to-class="-translate-y-full"
    >
    <header
      v-show="menuVisible"
      class="absolute top-0 inset-x-0 px-3 sm:px-6 border-b shadow-sm flex items-center justify-between gap-2 z-20"
      :style="{
        paddingTop: 'env(safe-area-inset-top, 0px)',
        minHeight: 'calc(env(safe-area-inset-top, 0px) + 3.5rem)',
        backgroundColor: 'var(--ev-surface)',
        borderColor: 'var(--ev-border)'
      }"
    >
      <div class="flex items-center gap-2 min-w-0">
        <button
          type="button"
          class="p-2 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          :title="t('common.back')"
          @click="router.push({ name: 'library' })"
        >
          <ArrowLeft class="w-5 h-5" />
        </button>

        <div class="min-w-0">
          <h1 class="text-sm font-bold truncate">{{ currentBook?.title || t('reader.defaultTitle') }}</h1>
          <p class="text-[11px] opacity-60 truncate">
            {{ currentChapterTitle }} · {{ currentPercentage.toFixed(1) }}%
          </p>
        </div>
      </div>

      <!-- Reader Toolbar Actions -->
      <div class="flex items-center gap-1 sm:gap-1.5 shrink-0">
        <button
          type="button"
          class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          :title="t('reader.tocTooltip')"
          @click="openDrawerTab('toc')"
        >
          <ListTree class="w-4 h-4 text-indigo-500" />
          <span class="hidden md:inline">{{ t('reader.toc') }}</span>
        </button>

        <button
          type="button"
          class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          :title="t('reader.searchTooltip')"
          @click="openDrawerTab('search')"
        >
          <Search class="w-4 h-4 text-indigo-500" />
          <span class="hidden md:inline">{{ t('reader.search') }}</span>
        </button>

        <button
          type="button"
          class="p-2 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          :title="isCurrentPositionBookmarked ? t('reader.bookmarkRemoveTooltip') : t('reader.bookmarkAddTooltip')"
          @click="handleToggleBookmark"
        >
          <BookmarkCheck
            v-if="isCurrentPositionBookmarked"
            class="w-4 h-4 text-amber-500 fill-amber-500"
          />
          <Bookmark v-else class="w-4 h-4" />
        </button>

        <button
          type="button"
          class="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          :title="t('reader.bookmarksTooltip')"
          @click="openDrawerTab('bookmarks')"
        >
          <span class="text-xs font-mono px-1.5 py-0.5 rounded-md bg-indigo-500/10 text-indigo-500">
            {{ bookBookmarks.length }}
          </span>
        </button>

        <button
          type="button"
          class="p-2 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          :title="t('reader.syncTooltip')"
          @click="handleQuickSync"
        >
          <RefreshCw class="w-4 h-4" :class="{ 'animate-spin': bookStore.isSyncing }" />
        </button>

        <button
          type="button"
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-xs transition-colors"
          :title="t('reader.settingsTooltip')"
          @click="settingsOpen = true"
        >
          <Settings class="w-3.5 h-3.5" />
        </button>
      </div>
    </header>
    </Transition>

    <!-- Main Document Canvas (full screen; tap zones are resolved from click coordinates) -->
    <div
      ref="readerCanvasRef"
      class="absolute inset-0 z-0 overflow-hidden flex flex-col"
      :style="{
        paddingTop: 'env(safe-area-inset-top, 0px)',
        paddingBottom: 'env(safe-area-inset-bottom, 0px)'
      }"
      @click="handleCanvasClick"
    >
      <!-- Loading Overlay -->
      <div
        v-if="isLoading"
        class="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3"
        :style="{ backgroundColor: 'var(--ev-reader-bg)' }"
      >
        <Loader2 class="w-8 h-8 animate-spin text-indigo-500" />
        <p class="text-sm font-medium opacity-75">{{ t('reader.loading') }}</p>
      </div>

      <!-- Error State -->
      <div
        v-else-if="loadError"
        class="flex-1 flex flex-col items-center justify-center p-6 text-center"
      >
        <p class="text-sm font-bold text-red-500 mb-3">{{ loadError }}</p>
        <button
          type="button"
          class="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold"
          @click="router.push({ name: 'library' })"
        >
          {{ t('common.back') }}
        </button>
      </div>

      <!-- 1. EPUB Viewer Canvas -->
      <template v-else-if="currentBook?.format === 'epub'">
        <div class="relative flex-1 w-full h-full overflow-hidden">
          <div ref="epubContainerRef" class="w-full h-full" />
        </div>
      </template>

      <!-- 2. TXT Viewer Canvas -->
      <template v-else-if="currentBook?.format === 'txt'">
        <!-- 2-A. TXT Vertical Scroll Mode (Virtualized for instant option changes) -->
        <div
          v-if="settingsStore.settings.viewMode === 'scroll'"
          ref="txtScrollContainerRef"
          class="flex-1 overflow-y-auto"
          style="overflow-anchor: none"
          @scroll.passive="handleTxtScroll"
        >
          <article
            class="max-w-4xl mx-auto py-8"
            :style="{
              fontFamily: fontFamilyCss,
              fontSize: `${settingsStore.settings.fontSize}px`,
              lineHeight: settingsStore.settings.lineHeight,
              paddingLeft: `${settingsStore.settings.pageMargin}px`,
              paddingRight: `${settingsStore.settings.pageMargin}px`
            }"
          >
            <div v-if="virtualTopSpacerPx > 0" :style="{ height: `${virtualTopSpacerPx}px` }" />
            <p
              v-for="para in virtualVisibleParagraphs"
              :id="`txt-para-${para.index}`"
              :key="para.index"
              class="mb-3 break-words rounded-lg"
              :class="[
                para.isHeading ? 'font-bold text-[1.2em] mt-6 mb-3 text-indigo-600 dark:text-indigo-400' : '',
                highlightedParaIndex === para.index ? 'bg-amber-400/25 px-2 py-1 ring-1 ring-amber-400' : ''
              ]"
            >
              {{ para.text || '\u00A0' }}
            </p>
            <div v-if="virtualBottomSpacerPx > 0" :style="{ height: `${virtualBottomSpacerPx}px` }" />
          </article>
        </div>

        <!-- 2-B. TXT Horizontal Paginated Mode -->
        <div
          v-else
          ref="txtPaginatedViewportRef"
          class="relative flex-1 flex flex-col justify-between overflow-hidden select-text"
        >
          <div
            ref="txtPageContentRef"
            class="flex-1 max-w-4xl w-full mx-auto py-6 overflow-hidden"
            :style="{
              fontFamily: fontFamilyCss,
              fontSize: `${settingsStore.settings.fontSize}px`,
              lineHeight: settingsStore.settings.lineHeight,
              paddingLeft: `${settingsStore.settings.pageMargin}px`,
              paddingRight: `${settingsStore.settings.pageMargin}px`
            }"
          >
            <template v-if="txtCurrentPage">
              <!-- Layout classes must match the pagination measurer (TXT_PAGE_*_CLASS);
                   highlight uses a ring, not padding, so it can't change line breaks. -->
              <p
                v-for="para in txtCurrentPage.paragraphs"
                :key="para.index"
                class="rounded-md"
                :class="[
                  TXT_PAGE_PARA_CLASS,
                  para.isHeading ? `${TXT_PAGE_HEADING_CLASS} text-indigo-600 dark:text-indigo-400` : '',
                  highlightedParaIndex === para.index ? 'bg-amber-400/25 ring-1 ring-amber-400/60' : ''
                ]"
                :style="para.continued ? { marginTop: '0' } : undefined"
              >
                {{ para.text || '\u00A0' }}
              </p>
            </template>
          </div>
        </div>
      </template>
    </div>

    <!-- Bottom Progress Bar (overlays the document; toggled by a center tap) -->
    <Transition
      enter-active-class="transition-transform duration-200 ease-out"
      leave-active-class="transition-transform duration-150 ease-in"
      enter-from-class="translate-y-full"
      leave-to-class="translate-y-full"
    >
    <footer
      v-show="menuVisible"
      class="absolute bottom-0 inset-x-0 px-4 sm:px-6 border-t shadow-sm flex items-center justify-between gap-4 text-xs z-20"
      :style="{
        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        height: 'calc(env(safe-area-inset-bottom, 0px) + 3rem)',
        backgroundColor: 'var(--ev-surface)',
        borderColor: 'var(--ev-border)'
      }"
    >
      <div class="flex items-center gap-2 shrink-0">
        <span class="font-semibold uppercase px-2 py-0.5 rounded-md bg-black/5 dark:bg-white/10">
          {{ settingsStore.settings.viewMode === 'paginated' ? t('reader.mode.paginated') : t('reader.mode.scroll') }}
        </span>
        <span
          v-if="currentBook?.format === 'txt'"
          class="hidden sm:inline font-mono text-[11px] opacity-65"
        >
          {{ txtEncoding }}
        </span>
      </div>

      <!-- Progress Slider -->
      <div class="flex-1 max-w-xl flex items-center gap-3">
        <input
          type="range"
          min="0"
          max="100"
          step="0.5"
          :value="currentPercentage"
          class="w-full accent-indigo-600 cursor-pointer"
          @change="handleProgressSliderChange"
        />
      </div>

      <div class="flex items-center gap-2 font-mono shrink-0">
        <span
          v-if="currentBook?.format === 'txt' && settingsStore.settings.viewMode === 'paginated'"
          class="opacity-70"
        >
          <template v-if="txtPageState.totalPages !== null">
            {{ txtPageState.pageNumber }} / {{ txtPageState.totalPages }}p ·
          </template>
          <template v-else>
            {{ t('reader.pageCounting', { percent: Math.round(txtPageState.progress * 100) }) }}
          </template>
        </span>
        <span class="font-bold text-indigo-600 dark:text-indigo-400">
          {{ currentPercentage.toFixed(1) }}%
        </span>
      </div>
    </footer>
    </Transition>

    <!-- Side Drawer (TOC / Bookmarks / Unified Search) -->
    <ViewerSideDrawer
      :open="drawerOpen"
      :active-tab="drawerTab"
      :toc="tocItems"
      :bookmarks="bookBookmarks"
      :search-results="searchResults"
      :is-searching="isSearching"
      :current-chapter="currentChapterTitle"
      :current-toc-id="currentTocId"
      @close="drawerOpen = false"
      @update:active-tab="drawerTab = $event"
      @select-toc="handleSelectToc"
      @select-bookmark="handleSelectBookmark"
      @add-bookmark="handleAddBookmark"
      @remove-bookmark="(bmId) => currentBook && bookStore.removeBookmark(currentBook.id, bmId)"
      @search="handleUnifiedSearch"
      @select-search="handleSelectSearchResult"
    />

    <!-- Viewer Settings Modal -->
    <ViewerSettingsPanel
      :open="settingsOpen"
      :book-format="currentBook?.format"
      :toc-count="tocItems.length"
      @close="settingsOpen = false"
      @open-toc-patterns="
        () => {
          settingsOpen = false
          tocPatternModalOpen = true
        }
      "
    />

    <!-- Dedicated TXT TOC Pattern Management Modal -->
    <TxtTocPatternModal
      :open="tocPatternModalOpen"
      :toc-count="tocItems.length"
      @close="tocPatternModalOpen = false"
      @back="
        () => {
          tocPatternModalOpen = false
          settingsOpen = true
        }
      "
    />

    <!-- Toast Notification -->
    <div
      v-if="toastMsg"
      class="fixed bottom-16 right-5 z-50 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-medium shadow-xl"
    >
      {{ toastMsg }}
    </div>

    <!-- Newer position from another device -->
    <div
      v-if="remoteOffer"
      data-testid="remote-position-offer"
      role="status"
      class="fixed left-1/2 -translate-x-1/2 z-50 w-[calc(100%-2rem)] max-w-md flex items-center gap-3 px-4 py-3 rounded-2xl bg-slate-900 text-white text-xs shadow-xl"
      :style="{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 4.5rem)' }"
    >
      <span class="flex-1 min-w-0 leading-relaxed">
        <b>{{ t('reader.remoteOffer', { device: remoteOffer.deviceLabel, percent: remoteOffer.percentage }) }}</b><template v-if="remoteOffer.chapterTitle"> · {{ remoteOffer.chapterTitle }}</template>
      </span>
      <button
        type="button"
        data-testid="remote-position-accept"
        class="px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 font-semibold shrink-0"
        @click="acceptRemoteOffer"
      >
        {{ t('reader.remoteOfferGo') }}
      </button>
      <button
        type="button"
        class="px-2 py-1.5 rounded-lg opacity-70 hover:opacity-100 shrink-0"
        :aria-label="t('common.close')"
        @click="remoteOffer = null"
      >
        ✕
      </button>
    </div>
  </div>
</template>

