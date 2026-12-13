import ePub, { EpubCFI, type Book, type NavItem, type Rendition } from 'epubjs'
import { t } from '@/i18n'
import JSZip from 'jszip'
import type { SearchResultItem, TocItem, ViewerSettings } from '@/types'
import { getStableScrollManager } from './stableScrollManager'

export interface EpubLocationChange {
  cfi: string
  percentage: number
  chapterTitle: string
  href: string
}

interface SpineSectionMetric {
  index: number
  href: string
  cfiBase: string
  weight: number
  startRatio: number
  endRatio: number
  locations: string[]
}

const FONT_STACK_MAP: Record<string, string> = {
  sans: '"Pretendard Variable", Pretendard, "Noto Sans KR", -apple-system, BlinkMacSystemFont, sans-serif',
  serif: '"Nanum Myeongjo", "Noto Serif KR", Georgia, serif',
  mono: '"D2Coding", Consolas, monospace',
  system: 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif'
}

const THEME_PALETTE_MAP: Record<string, { bg: string; fg: string; link: string }> = {
  light: { bg: '#ffffff', fg: '#1e293b', link: '#4f46e5' },
  dark: { bg: '#000000', fg: '#e5e7eb', link: '#818cf8' }, // pure black, same as --ev-reader-bg
  sepia: { bg: '#f4ecd8', fg: '#433422', link: '#8c5828' }
}

function normalizeToc(items: NavItem[], level = 0): TocItem[] {
  return (items || []).map((item, idx) => ({
    id: item.id || `toc-${level}-${idx}`,
    label: item.label.trim(),
    href: item.href,
    level,
    subitems: item.subitems && item.subitems.length > 0 ? normalizeToc(item.subitems, level + 1) : []
  }))
}

function collapseCfiString(cfiStr: string, toStart = true): string {
  if (!cfiStr || !cfiStr.startsWith('epubcfi(')) return cfiStr
  try {
    const parsed = new EpubCFI(cfiStr)
    if (parsed.range) {
      parsed.collapse(toStart)
      return parsed.toString()
    }
  } catch {
    // Fallback if CFI parsing fails
  }
  return cfiStr
}

/**
 * Why the content iframe allows scripts, and how book scripts are still kept out:
 *
 * epub.js renders each section in an iframe sandboxed with `allow-same-origin` only. WebKit (iOS and
 * macOS WKWebView, Safari) does not run *any* event listener in a document whose sandbox forbids
 * scripts — including the listeners this app attaches from the parent page. So on iOS no tap,
 * click or touch inside the book ever reached the reader (center-tap menu, tap-to-turn pages, and
 * epub.js's own in-book link handling were all dead), while Chromium happened to work.
 *
 * The rendition is therefore created with `allowScriptedContent: true`, and every section is
 * sanitized twice:
 *  1. `sanitizeSectionDocument` on the parsed XHTML document (spine content hook);
 *  2. `sanitizeSerializedSection` on the final markup string (spine serialize hook). epub.js
 *     serializes the XML document and the iframe parses that string with the *HTML* parser
 *     (`srcdoc`), which reads some XML constructs differently — e.g. a processing instruction
 *     `<?x > <img onerror=…> ?>` is a harmless PI in XML but becomes a live `<img>` in HTML. So the
 *     markup is parsed as HTML exactly like the iframe will, sanitized again, re-serialized, and
 *     verified once more; anything that still fails verification is rendered as plain text.
 * Both passes insert a Content-Security-Policy `<meta>` (script-src 'none', …) first in <head>,
 * which blocks inline scripts, event-handler attributes and `javascript:` URLs, and remove
 * script/iframe/object/embed-like elements, `on*` attributes, `javascript:` URLs and meta
 * refreshes. Listeners added by this app are parent-page functions, which CSP does not block.
 */
export const CONTENT_CSP =
  "default-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; connect-src 'none'; style-src 'self' 'unsafe-inline' blob: data:; img-src 'self' blob: data:; font-src 'self' blob: data:"

const MAX_EPUB_ZIP_ENTRIES = 10_000
const MAX_EPUB_UNCOMPRESSED_BYTES = 256 * 1024 * 1024
const MAX_EPUB_SINGLE_ENTRY_BYTES = 128 * 1024 * 1024

const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const ACTIVE_ELEMENTS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'portal',
  'base',
  // Parsed as raw text when scripting is enabled (as in the iframe) but as markup by DOMParser,
  // a classic mutation-XSS vector; it has no use in a book rendered with scripts on anyway.
  'noscript',
  'foreignobject',
  'use',
  'animate',
  'set'
])
const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'data', 'xlink:href', 'srcdoc'])

function isDangerousUrl(value: string): boolean {
  const normalized = value.replace(/[\s\u0000-\u001f]/g, '').toLowerCase()
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:text/html') ||
    normalized.startsWith('data:image/svg+xml')
  )
}

function sanitizeStyleText(css: string): string {
  const neutralizeUrl = (rawUrl: string, original: string): string => {
    const cleaned = rawUrl.trim()
    if (isDangerousUrl(cleaned) || /^https?:/i.test(cleaned)) {
      return 'none'
    }
    return original
  }

  return css
    .replace(/@import\b[^;]*(;|$)/gim, '')
    .replace(/expression\s*\([^)]*(?:\([^)]*\)[^)]*)*\)/gi, 'none')
    .replace(/expression\s*\(/gi, 'invalid(')
    .replace(/url\(\s*"([^"]*)"\s*\)/gi, (match, inner: string) => neutralizeUrl(inner, match))
    .replace(/url\(\s*'([^']*)'\s*\)/gi, (match, inner: string) => neutralizeUrl(inner, match))
    .replace(/url\(\s*([^)'"]*(?:\([^)]*\)[^)'"]*)*)\s*\)/gi, (match, inner: string) =>
      neutralizeUrl(inner, match)
    )
    .replace(/(?:javascript|vbscript):/gi, 'blocked:')
}

/**
 * Inspects EPUB ZIP central directory bounds before passing the buffer to epub.js to block Zip Bombs.
 */
export async function validateEpubArchiveBounds(buffer: ArrayBuffer): Promise<void> {
  const zip = await JSZip.loadAsync(buffer)
  const entries = Object.values(zip.files)
  if (entries.length > MAX_EPUB_ZIP_ENTRIES) {
    throw new Error(
      t('epub.tooManyEntries', { count: entries.length, max: MAX_EPUB_ZIP_ENTRIES })
    )
  }

  let totalUncompressed = 0
  for (const entry of entries) {
    if (entry.dir) continue
    const dataMeta = (entry as unknown as {
      _data?: { uncompressedSize?: number; compressedSize?: number }
    })._data
    const uncompressed = Number(dataMeta?.uncompressedSize ?? 0)
    const compressed = Number(dataMeta?.compressedSize ?? 0)
    if (uncompressed > MAX_EPUB_SINGLE_ENTRY_BYTES) {
      throw new Error(
        t('epub.entryTooLarge', { name: entry.name })
      )
    }
    if (compressed > 0 && uncompressed > 32 * 1024 * 1024 && uncompressed / compressed > 300) {
      throw new Error(t('epub.suspiciousRatio', { name: entry.name }))
    }
    totalUncompressed += uncompressed
    if (totalUncompressed > MAX_EPUB_UNCOMPRESSED_BYTES) {
      throw new Error(t('epub.tooLarge'))
    }
  }
}

const NODE_CDATA_SECTION = 4
const NODE_PROCESSING_INSTRUCTION = 7
const NODE_COMMENT = 8
const NODE_DOCUMENT_TYPE = 10

/**
 * Removes markup that the HTML parser reads differently from the XML parser: processing
 * instructions and comments are dropped, CDATA sections become plain text, and a doctype whose
 * identifiers contain markup characters (`SYSTEM "x><img …>"`) is replaced by `<!DOCTYPE html>`.
 */
function scrubNonElementNodes(doc: Document, parent: Node): number {
  let removed = 0
  for (const node of Array.from(parent.childNodes)) {
    switch (node.nodeType) {
      case NODE_PROCESSING_INSTRUCTION:
      case NODE_COMMENT:
        node.parentNode?.removeChild(node)
        removed++
        break
      case NODE_CDATA_SECTION:
        node.parentNode?.replaceChild(doc.createTextNode(node.nodeValue || ''), node)
        break
      case NODE_DOCUMENT_TYPE: {
        const doctype = node as DocumentType
        if (/[<>"'`]/.test(`${doctype.name}${doctype.publicId}${doctype.systemId}`)) {
          node.parentNode?.replaceChild(doc.implementation.createDocumentType('html', '', ''), node)
          removed++
        }
        break
      }
      default:
        if (node.hasChildNodes()) removed += scrubNonElementNodes(doc, node)
    }
  }
  return removed
}

/** Removes active elements/attributes and neutralizes CSS; returns the number of removals. */
function scrubDocument(doc: Document): number {
  let removed = scrubNonElementNodes(doc, doc)

  const allElements = Array.from(doc.getElementsByTagNameNS('*', '*'))
  for (const el of allElements) {
    if (!el.isConnected) continue
    const localName = (el.localName || el.tagName || '').toLowerCase()
    if (ACTIVE_ELEMENTS.has(localName)) {
      el.remove()
      removed++
      continue
    }
    if (localName === 'meta' && /refresh/i.test(el.getAttribute('http-equiv') || '')) {
      el.remove()
      removed++
      continue
    }
    if (localName === 'style' && el.textContent) {
      el.textContent = sanitizeStyleText(el.textContent)
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      const localAttr = (attr.localName || attr.name).toLowerCase()
      if (
        name.startsWith('on') ||
        localAttr.startsWith('on') ||
        ((URL_ATTRIBUTES.has(name) || URL_ATTRIBUTES.has(localAttr)) && isDangerousUrl(attr.value))
      ) {
        el.removeAttributeNode(attr)
        removed++
        continue
      }
      if (name === 'style') {
        el.setAttribute('style', sanitizeStyleText(attr.value))
      }
    }
  }
  return removed
}

function isContentCspMeta(el: Element | null | undefined): boolean {
  return (
    !!el &&
    (el.localName || '').toLowerCase() === 'meta' &&
    el.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy' &&
    el.getAttribute('content') === CONTENT_CSP
  )
}

function ensureContentCsp(doc: Document): void {
  const root = doc.documentElement
  if (!root) return
  const ns = root.namespaceURI || XHTML_NS
  let head = doc.getElementsByTagNameNS('*', 'head')[0]
  if (!head) {
    head = doc.createElementNS(ns, 'head')
    root.insertBefore(head, root.firstChild)
  }
  const existingCsp = Array.from(head.getElementsByTagNameNS('*', 'meta')).find(
    (meta) => meta.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy'
  )
  if (existingCsp) existingCsp.remove()

  const csp = doc.createElementNS(ns, 'meta')
  csp.setAttribute('http-equiv', 'Content-Security-Policy')
  csp.setAttribute('content', CONTENT_CSP)
  head.insertBefore(csp, head.firstChild)
}

/** First pass: sanitizes the parsed (XHTML) section document in place. */
export function sanitizeSectionDocument(doc: Document): void {
  if (!doc?.documentElement) return
  scrubDocument(doc)
  ensureContentCsp(doc)
}

function serializeHtmlDocument(doc: Document): string {
  const doctype = doc.doctype ? '<!DOCTYPE html>' : ''
  return doctype + doc.documentElement.outerHTML
}

/** Plain-text rendering used when a section still contains active content after sanitizing. */
function plainTextSection(doc: Document): string {
  const safe = new DOMParser().parseFromString(
    '<!DOCTYPE html><html><head></head><body></body></html>',
    'text/html'
  )
  ensureContentCsp(safe)
  const text = doc.body?.textContent || doc.documentElement?.textContent || ''
  for (const line of text.split(/\n\s*\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const p = safe.createElement('p')
    p.textContent = trimmed
    safe.body.appendChild(p)
  }
  return serializeHtmlDocument(safe)
}

/**
 * Second pass on the exact markup that goes into the iframe's `srcdoc`, which the iframe parses
 * with the HTML parser: parse it the same way, sanitize again, re-serialize as HTML, then parse the
 * result once more and verify that nothing active is left and the CSP `<meta>` is the first
 * element in <head>. A section that fails verification is rendered as plain text.
 */
export function sanitizeSerializedSection(markup: string): string {
  const parsed = new DOMParser().parseFromString(markup, 'text/html')
  sanitizeSectionDocument(parsed)
  const output = serializeHtmlDocument(parsed)

  const check = new DOMParser().parseFromString(output, 'text/html')
  if (scrubDocument(check) === 0 && isContentCspMeta(check.head?.firstElementChild)) {
    return output
  }
  return plainTextSection(parsed)
}

const TAP_MAX_DURATION_MS = 500
const TAP_MAX_MOVE_PX = 10
/** A touch starting sooner than this after a scroll is stopping a fling, not tapping. */
const TAP_SCROLL_QUIET_MS = 150
const TAP_CLICK_SUPPRESS_MS = 800

export class EpubViewerEngine {
  private book: Book | null = null
  private rendition: Rendition | null = null
  private tocList: TocItem[] = []
  private locationsReady = false
  private sectionMetrics: SpineSectionMetric[] = []
  private activeHighlights: string[] = []
  private cfiHelper = new EpubCFI()
  private tapHandler: ((clientX: number, clientY: number) => void) | null = null
  private keyHandler: ((event: KeyboardEvent) => void) | null = null
  private container: HTMLElement | null = null
  private onRelocated: ((loc: EpubLocationChange) => void) | null = null
  // View mode the current rendition was created with (the view manager differs per mode).
  private renderedViewMode: ViewerSettings['viewMode'] | null = null
  private rebuildPromise: Promise<void> | null = null
  // Tap detection state (see handleContentTouchStart).
  private touchTap: { x: number; y: number; time: number; scrollTop: number; scrollLeft: number } | null = null
  private suppressClickUntil = 0
  private lastScrollAt = 0

  /**
   * Registers a callback for plain taps/clicks inside the rendered EPUB iframe.
   * Coordinates are converted to the parent window's viewport. Taps on links/form controls
   * and clicks that end a text selection are not forwarded.
   */
  setTapHandler(handler: ((clientX: number, clientY: number) => void) | null): void {
    this.tapHandler = handler
  }

  /**
   * Registers a callback for key presses while focus is inside the EPUB iframe (e.g. after
   * clicking the text on desktop), where they never reach the parent window's keydown listener.
   * The listener is not passive, so the handler may preventDefault().
   */
  setKeyHandler(handler: ((event: KeyboardEvent) => void) | null): void {
    this.keyHandler = handler
  }

  /**
   * Taps are detected from touch events rather than relying on `click` alone: iOS WebKit does not
   * synthesize a click for a tap on non-interactive content when the only click listener is on
   * the document (which is where epub.js listens inside the iframe). The click that may still
   * follow a detected tap is suppressed so a tap is never handled twice; mouse clicks (desktop)
   * still go through handleContentClick.
   *
   * Movement is measured in the parent viewport (iframe position + touch position): in scroll mode
   * the iframe moves together with the finger while dragging, so the touch's own clientX/Y (and on
   * iOS also screenX/Y, which equal clientX/Y there) barely change during a drag. As a second
   * guard, a touch during which the view scrolled at all is never a tap.
   */
  private handleContentTouchStart(event: TouchEvent, contents: any): void {
    const touch = event.touches.length === 1 ? event.touches[0] : null
    const now = performance.now()
    // A second finger (pinch) or a touch that stops a running scroll fling is not a tap.
    if (!touch || now - this.lastScrollAt <= TAP_SCROLL_QUIET_MS) {
      this.touchTap = null
      return
    }
    const pos = this.toParentViewport(touch.clientX, touch.clientY, contents)
    const scroller = this.scrollPosition()
    this.touchTap = { x: pos.x, y: pos.y, time: now, scrollTop: scroller.top, scrollLeft: scroller.left }
  }

  private handleContentTouchEnd(event: TouchEvent, contents: any): void {
    const start = this.touchTap
    this.touchTap = null
    const touch = event.changedTouches[0]
    if (!start || !touch || event.touches.length > 0) return
    const now = performance.now()
    const pos = this.toParentViewport(touch.clientX, touch.clientY, contents)
    const scroller = this.scrollPosition()
    const moved = Math.hypot(pos.x - start.x, pos.y - start.y)
    const scrolled =
      this.lastScrollAt > start.time ||
      Math.abs(scroller.top - start.scrollTop) > 1 ||
      Math.abs(scroller.left - start.scrollLeft) > 1
    if (now - start.time > TAP_MAX_DURATION_MS || moved > TAP_MAX_MOVE_PX || scrolled) return
    this.suppressClickUntil = now + TAP_CLICK_SUPPRESS_MS
    this.emitContentTap(event.target as Element | null, touch.clientX, touch.clientY, contents)
  }

  private toParentViewport(x: number, y: number, contents: any): { x: number; y: number } {
    const frame = contents?.document?.defaultView?.frameElement as HTMLElement | null | undefined
    const rect = frame?.getBoundingClientRect()
    return { x: x + (rect?.left ?? 0), y: y + (rect?.top ?? 0) }
  }

  private scrollPosition(): { top: number; left: number } {
    const el: HTMLElement | undefined = (this.rendition as any)?.manager?.container
    return { top: el?.scrollTop ?? 0, left: el?.scrollLeft ?? 0 }
  }

  private handleContentClick(event: MouseEvent, contents: any): void {
    if (performance.now() < this.suppressClickUntil) return
    this.emitContentTap(event.target as Element | null, event.clientX, event.clientY, contents)
  }

  private emitContentTap(target: Element | null, x: number, y: number, contents: any): void {
    if (!this.tapHandler) return
    const win: Window | null | undefined = contents?.document?.defaultView
    const selection = win?.getSelection()
    if (selection && !selection.isCollapsed && selection.toString().trim()) return
    if (target?.closest?.('a[href], button, input, textarea, select, label')) return

    const frameRect = (win?.frameElement as HTMLElement | null)?.getBoundingClientRect()
    this.tapHandler(x + (frameRect?.left ?? 0), y + (frameRect?.top ?? 0))
  }

  private handleContainerScroll = (): void => {
    this.lastScrollAt = performance.now()
  }

  async loadBook(
    buffer: ArrayBuffer,
    container: HTMLElement,
    settings: ViewerSettings,
    initialLocator?: string,
    onRelocated?: (loc: EpubLocationChange) => void,
    initialPercentage?: number
  ): Promise<{
    title: string
    author: string
    toc: TocItem[]
  }> {
    this.destroy()
    await validateEpubArchiveBounds(buffer)

    const book = ePub(buffer.slice(0))
    this.book = book
    // Must be registered before any section is rendered (see CONTENT_CSP).
    ;(book.spine as any).hooks.content.register(sanitizeSectionDocument)
    await book.ready
    // Registered after `book.ready` so it runs after epub.js's own serialize hook (resource URL
    // substitution). That hook writes its result to `section.output` without changing the hook
    // argument, so the current markup must be read from `section.output`.
    ;(book.spine as any).hooks.serialize.register((output: string, section: { output?: string }) => {
      section.output = sanitizeSerializedSection(section.output ?? output)
    })

    const metadata = await book.loaded.metadata
    const navigation = await book.loaded.navigation
    this.tocList = normalizeToc(navigation?.toc || [])

    // Pre-generate character locations synchronously (pause = 0) BEFORE rendering any view.
    // This prevents locations.process() -> section.unload() from unloading active Rendition sections
    // and guarantees that sectionMetrics & locationsReady are ready before the first 'relocated' event.
    try {
      ;(book.locations as any).pause = 0
      await book.locations.generate(150)
      this.locationsReady = true
    } catch {
      this.locationsReady = false
    }
    this.buildSectionMetrics()

    this.container = container
    // Scroll events don't bubble, so listen in the capture phase for the view manager's container.
    container.addEventListener('scroll', this.handleContainerScroll, { capture: true, passive: true })
    this.onRelocated = onRelocated || null
    const rendition = this.createRendition(settings, initialLocator, initialPercentage)

    if (initialLocator && initialLocator.startsWith('epubcfi(')) {
      const targetCfi = collapseCfiString(initialLocator, true)
      try {
        await rendition.display(targetCfi)
      } catch {
        await rendition.display()
      }
    } else if (initialLocator) {
      try {
        await rendition.display(this.resolveTargetHref(initialLocator))
      } catch {
        await rendition.display()
      }
    } else {
      await rendition.display()
    }

    return {
      title: metadata?.title || t('book.untitledEpub'),
      author: metadata?.creator || t('book.unknownAuthor'),
      toc: this.tocList
    }
  }

  /**
   * Scroll mode uses a 'continuous' view manager so that scrolling flows seamlessly from one
   * spine section into the next. ('scrolled-doc' shows a single section only, so scrolling
   * stopped at the end of each chapter — and image-only sections could not be scrolled past.)
   * See stableScrollManager.ts for how it keeps the position steady while sections load above.
   */
  private createRendition(
    settings: ViewerSettings,
    initialLocator?: string,
    initialPercentage?: number
  ): Rendition {
    if (!this.book || !this.container) throw new Error('EPUB book is not loaded')
    const isScroll = settings.viewMode === 'scroll'
    const rendition = this.book.renderTo(this.container, {
      width: '100%',
      height: '100%',
      manager: isScroll ? getStableScrollManager() : 'default',
      flow: isScroll ? 'scrolled' : 'paginated',
      spread: 'none',
      // Required for any event listener to run in WebKit; book scripts are blocked by
      // sanitizeSectionDocument (see CONTENT_CSP).
      allowScriptedContent: true
    })
    this.rendition = rendition
    this.renderedViewMode = settings.viewMode

    this.applyTheme(settings)

    rendition.on('touchstart', (event: TouchEvent, contents: any) =>
      this.handleContentTouchStart(event, contents)
    )
    rendition.on('touchend', (event: TouchEvent, contents: any) =>
      this.handleContentTouchEnd(event, contents)
    )
    rendition.on('click', (event: MouseEvent, contents: any) =>
      this.handleContentClick(event, contents)
    )
    // epub.js forwards keydown only through passive listeners (preventDefault is ignored), so
    // attach our own listener to each section document.
    ;(rendition as any).hooks.content.register((contents: any) => {
      contents?.document?.addEventListener('keydown', (event: KeyboardEvent) =>
        this.keyHandler?.(event)
      )
    })

    let isFirstRelocation = Boolean(initialLocator)

    rendition.on('relocated', (location: any) => {
      if (!location?.start) return
      const cfi: string = location.start.cfi || ''
      const href: string = location.start.href || ''
      let percentage = this.computeLocationPercentage(location)

      // Preserve saved non-zero percentage on initial reload if the restored locator is non-start
      if (
        isFirstRelocation &&
        initialLocator &&
        typeof initialPercentage === 'number' &&
        initialPercentage > 0 &&
        percentage === 0 &&
        !location.atStart
      ) {
        percentage = Math.min(100, Math.max(0, Math.round(initialPercentage * 10) / 10))
      }
      isFirstRelocation = false

      const chapterTitle = this.findChapterLabelByHref(href, location.start.index)
      this.onRelocated?.({
        cfi,
        percentage,
        chapterTitle,
        href
      })
    })

    return rendition
  }

  /** Re-creates the rendition (e.g. paginated ↔ scroll needs a different view manager), keeping the reading position. */
  private async rebuildRendition(settings: ViewerSettings): Promise<void> {
    if (!this.book || !this.container || !this.rendition) return
    const currentCfi: string | undefined = (this.rendition as any).location?.start?.cfi
    try {
      this.rendition.destroy()
    } catch {
      // Ignore
    }
    this.activeHighlights = []
    const rendition = this.createRendition(settings)
    try {
      await rendition.display(currentCfi ? collapseCfiString(currentCfi, true) : undefined)
    } catch {
      await rendition.display()
    }
  }

  private buildSectionMetrics(): void {
    this.sectionMetrics = []
    if (!this.book) return

    const spineItems = this.book.spine.spineItems || []
    if (spineItems.length === 0) return

    const rawLocations: string[] = Array.isArray((this.book.locations as any)?._locations)
      ? ((this.book.locations as any)._locations as string[])
      : []

    const groupedBySpine = new Map<number, string[]>()
    for (const loc of rawLocations) {
      try {
        const parsed = new EpubCFI(loc)
        const spineIdx = parsed.spinePos
        if (typeof spineIdx === 'number' && spineIdx >= 0) {
          const collapsed = collapseCfiString(loc, true)
          const list = groupedBySpine.get(spineIdx) || []
          list.push(collapsed)
          groupedBySpine.set(spineIdx, list)
        }
      } catch {
        // Ignore malformed CFI
      }
    }

    const totalSections = spineItems.length
    const weights = spineItems.map((item) => {
      const locs = groupedBySpine.get(item.index) || []
      return Math.max(1, locs.length)
    })
    const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1

    let cumulative = 0
    for (let i = 0; i < totalSections; i++) {
      const item = spineItems[i]
      const weight = weights[i]
      const locs = groupedBySpine.get(item.index) || []
      const startRatio = cumulative / totalWeight
      cumulative += weight
      const endRatio = i === totalSections - 1 ? 1 : cumulative / totalWeight

      this.sectionMetrics.push({
        index: item.index,
        href: item.href,
        cfiBase: item.cfiBase,
        weight,
        startRatio,
        endRatio,
        locations: locs
      })
    }
  }

  private resolveSectionIndex(cfi?: string, href?: string, explicitIndex?: number): number {
    if (
      typeof explicitIndex === 'number' &&
      explicitIndex >= 0 &&
      explicitIndex < this.sectionMetrics.length
    ) {
      return explicitIndex
    }

    if (cfi && cfi.startsWith('epubcfi(')) {
      try {
        const parsed = new EpubCFI(cfi)
        if (
          typeof parsed.spinePos === 'number' &&
          parsed.spinePos >= 0 &&
          parsed.spinePos < this.sectionMetrics.length
        ) {
          return parsed.spinePos
        }
      } catch {
        // Fallback to href matching
      }
    }

    if (href) {
      const cleanHref = href.split('#')[0]
      const found = this.sectionMetrics.find(
        (m) => m.href === cleanHref || m.href.endsWith(cleanHref) || cleanHref.endsWith(m.href)
      )
      if (found) return found.index
    }

    return 0
  }

  private computeLocationPercentage(location: any): number {
    if (!location?.start) return 0

    const totalSections = this.sectionMetrics.length
    if (totalSections === 0) return 0

    const startCfi: string = location.start.cfi || ''
    const startHref: string = location.start.href || ''
    const sectionIdx = this.resolveSectionIndex(startCfi, startHref, location.start.index)
    const metric = this.sectionMetrics[sectionIdx] || this.sectionMetrics[0]

    const startPage = Math.max(1, Number(location.start?.displayed?.page) || 1)
    const totalPages = Math.max(1, Number(location.start?.displayed?.total) || 1)
    const endPage = Math.max(startPage, Number(location.end?.displayed?.page) || startPage)
    const endTotalPages = Math.max(totalPages, Number(location.end?.displayed?.total) || totalPages)

    // Compute intra-section ratio (0 .. 1) from both displayed page and CFI location inside the section
    let cfiIntraRatio = 0
    if (metric.locations.length > 1 && startCfi) {
      const pointCfi = collapseCfiString(startCfi, true)
      let matchedIdx = 0
      for (let i = 0; i < metric.locations.length; i++) {
        try {
          if (this.cfiHelper.compare(metric.locations[i], pointCfi) <= 0) {
            matchedIdx = i
          } else {
            break
          }
        } catch {
          // Ignore comparison error
        }
      }
      cfiIntraRatio = matchedIdx / Math.max(1, metric.locations.length - 1)
    }

    // Very start of the first section
    if (sectionIdx === 0 && startPage === 1 && cfiIntraRatio === 0) {
      return 0
    }

    // Very end of the last section
    if (location.atEnd || (sectionIdx === totalSections - 1 && endPage >= endTotalPages && (totalSections > 1 || endTotalPages > 1))) {
      return 100
    }

    let intraRatio = 0
    if (totalPages > 1) {
      if (sectionIdx === totalSections - 1) {
        intraRatio = (startPage - 1) / Math.max(1, totalPages - 1)
      } else {
        intraRatio = (startPage - 1) / totalPages
      }
    } else {
      intraRatio = sectionIdx === totalSections - 1 ? cfiIntraRatio : cfiIntraRatio * 0.95
    }

    const globalRatio = metric.startRatio + (metric.endRatio - metric.startRatio) * Math.max(0, Math.min(1, intraRatio))
    return Math.min(100, Math.max(0, Math.round(globalRatio * 1000) / 10))
  }

  private computeCfiPercentage(cfi: string, fallbackSectionIdx = 0): number {
    if (!cfi || this.sectionMetrics.length === 0) return 0
    const sectionIdx = this.resolveSectionIndex(cfi, undefined, fallbackSectionIdx)
    const metric = this.sectionMetrics[sectionIdx] || this.sectionMetrics[0]

    let cfiIntraRatio = 0
    if (metric.locations.length > 1) {
      const pointCfi = collapseCfiString(cfi, true)
      let matchedIdx = 0
      for (let i = 0; i < metric.locations.length; i++) {
        try {
          if (this.cfiHelper.compare(metric.locations[i], pointCfi) <= 0) {
            matchedIdx = i
          } else {
            break
          }
        } catch {
          // Ignore
        }
      }
      cfiIntraRatio = matchedIdx / Math.max(1, metric.locations.length)
    }

    const globalRatio = metric.startRatio + (metric.endRatio - metric.startRatio) * cfiIntraRatio
    return Math.min(100, Math.max(0, Math.round(globalRatio * 1000) / 10))
  }

  private resolveTargetHref(target: string): string {
    if (!target || target.startsWith('epubcfi(') || !this.book) return target
    if (this.book.spine.get(target)) return target

    const [rawPath, hash] = target.split('#')
    const matched = this.findSpineItem(rawPath)
    if (matched) {
      return hash ? `${matched.href}#${hash}` : matched.href
    }
    return this.resolveMissingTocTarget(target) ?? target
  }

  private findSpineItem(path: string): any | undefined {
    if (!this.book || !path) return undefined
    const cleanPath = path.split('#')[0].replace(/^(\.\.\/|\.\/)+/, '')
    if (!cleanPath) return undefined
    return (this.book.spine.spineItems || []).find(
      (item) =>
        item.href === cleanPath ||
        item.href.endsWith(cleanPath) ||
        cleanPath.endsWith(item.href) ||
        (item.canonical && item.canonical.endsWith(cleanPath))
    )
  }

  /**
   * Some EPUBs (e.g. Calibre conversions that swap the cover page for `titlepage.xhtml`) have TOC
   * entries pointing at files that are not in the spine, so `display()` fails with
   * "No Section Found". Such an entry is mapped by its position in the TOC: to the spine section
   * right after the one the previous resolvable TOC entry points to (the first section if none).
   */
  private resolveMissingTocTarget(target: string): string | null {
    if (!this.book) return null
    const flat: TocItem[] = []
    const walk = (items: TocItem[]) =>
      items.forEach((item) => {
        flat.push(item)
        walk(item.subitems || [])
      })
    walk(this.tocList)

    const idx = flat.findIndex((item) => item.href === target)
    if (idx < 0) return null

    let prevSpineIndex = -1
    for (let i = idx - 1; i >= 0; i--) {
      const item = this.findSpineItem(flat[i].href)
      if (item) {
        prevSpineIndex = item.index
        break
      }
    }
    const spineItems = this.book.spine.spineItems || []
    if (!spineItems.length) return null
    const fallback = spineItems[Math.min(prevSpineIndex + 1, spineItems.length - 1)]
    return fallback?.href ?? null
  }

  applySettings(settings: ViewerSettings): void {
    if (!this.rendition) return
    if (settings.viewMode !== this.renderedViewMode) {
      // Serialize rebuilds so rapid toggles don't interleave destroy/display.
      const prev = this.rebuildPromise || Promise.resolve()
      this.rebuildPromise = prev
        .then(() => (settings.viewMode !== this.renderedViewMode ? this.rebuildRendition(settings) : undefined))
        .catch(() => undefined)
      return
    }
    this.applyTheme(settings)
    this.rendition.flow(settings.viewMode === 'scroll' ? 'scrolled' : 'paginated')
  }

  private applyTheme(settings: ViewerSettings): void {
    if (!this.rendition) return
    const palette = THEME_PALETTE_MAP[settings.theme] || THEME_PALETTE_MAP.light
    const fontStack = FONT_STACK_MAP[settings.fontFamily] || FONT_STACK_MAP.sans

    // Reset previously inserted default theme rules on mounted sections so repeated slider changes
    // never accumulate stale !important rules.
    try {
      const contentsList = this.rendition.getContents?.()
      if (Array.isArray(contentsList)) {
        for (const contents of contentsList) {
          const styleEl = contents?.document?.getElementById('epubjs-inserted-css-default')
          if (styleEl) styleEl.textContent = ''
        }
      }
    } catch {
      // Ignore if rendition contents are not mounted yet
    }

    this.rendition.themes.default({
      html: {
        'font-size': `${settings.fontSize}px !important`,
        '-webkit-text-size-adjust': '100% !important',
        'text-size-adjust': '100% !important'
      },
      body: {
        'background-color': `${palette.bg} !important`,
        color: `${palette.fg} !important`,
        'font-family': `${fontStack} !important`,
        'font-size': `${settings.fontSize}px !important`,
        'line-height': `${settings.lineHeight} !important`,
        padding: `12px ${settings.pageMargin}px !important`,
        '-webkit-text-size-adjust': '100% !important',
        'text-size-adjust': '100% !important'
      },
      'p, li, blockquote, dd, dt': {
        'font-family': `${fontStack} !important`,
        'font-size': `${settings.fontSize}px !important`,
        'line-height': `${settings.lineHeight} !important`,
        color: `${palette.fg} !important`
      },
      div: {
        'font-family': `${fontStack} !important`,
        'font-size': 'inherit !important',
        'line-height': `${settings.lineHeight} !important`,
        color: `${palette.fg} !important`
      },
      'p span, li span, blockquote span': {
        'font-family': 'inherit !important',
        'font-size': 'inherit !important'
      },
      a: {
        color: `${palette.link} !important`
      }
    })
  }

  async next(): Promise<void> {
    await this.rendition?.next()
  }

  /**
   * Scroll mode: smoothly scrolls by most of a screen (direction 1 = down, -1 = up), keeping a
   * little overlap for context. Used instead of next()/prev(), which jump a full screen at once.
   */
  scrollByScreen(direction: 1 | -1): void {
    const el: HTMLElement | undefined = (this.rendition as any)?.manager?.container
    if (!el) return
    el.scrollBy({ top: direction * el.clientHeight * 0.85, behavior: 'smooth' })
  }

  async prev(): Promise<void> {
    await this.rendition?.prev()
  }

  async goTo(target: string): Promise<void> {
    if (!this.rendition || !target) return
    const normalized = target.startsWith('epubcfi(')
      ? collapseCfiString(target, true)
      : this.resolveTargetHref(target)
    try {
      await this.rendition.display(normalized)
    } catch (err) {
      // A stale fragment (#id) must not block navigation to its section.
      const sectionOnly = normalized.startsWith('epubcfi(') ? '' : normalized.split('#')[0]
      if (!sectionOnly || sectionOnly === normalized) throw err
      await this.rendition.display(sectionOnly)
    }
  }

  async goToPercentage(percentage: number): Promise<void> {
    if (!this.book || !this.rendition) return
    const clamped = Math.max(0, Math.min(100, percentage))

    if (this.sectionMetrics.length === 0) {
      this.buildSectionMetrics()
    }
    if (this.sectionMetrics.length === 0) return

    if (clamped <= 0) {
      await this.rendition.display(this.sectionMetrics[0].href)
      return
    }

    if (clamped >= 100) {
      const lastMetric = this.sectionMetrics[this.sectionMetrics.length - 1]
      if (lastMetric.locations.length > 0) {
        const lastCfi = lastMetric.locations[lastMetric.locations.length - 1]
        await this.rendition.display(collapseCfiString(lastCfi, false))
      } else {
        await this.rendition.display(lastMetric.href)
      }
      return
    }

    const targetRatio = clamped / 100
    const metric =
      this.sectionMetrics.find((m) => targetRatio >= m.startRatio && targetRatio < m.endRatio) ||
      this.sectionMetrics[this.sectionMetrics.length - 1]

    const span = Math.max(0.0001, metric.endRatio - metric.startRatio)
    const localRatio = Math.max(0, Math.min(0.999, (targetRatio - metric.startRatio) / span))

    if (metric.locations.length > 1 && localRatio > 0.02) {
      const locIdx = Math.min(
        metric.locations.length - 1,
        Math.max(0, Math.floor(localRatio * metric.locations.length))
      )
      const targetCfi = collapseCfiString(metric.locations[locIdx], true)
      await this.rendition.display(targetCfi)
    } else {
      await this.rendition.display(metric.href)
    }
  }

  highlightSearchCfi(cfi: string): void {
    if (!this.rendition) return
    for (const oldCfi of this.activeHighlights) {
      try {
        this.rendition.annotations.remove(oldCfi, 'highlight')
      } catch {
        // Ignore removal errors
      }
    }
    this.activeHighlights = []

    if (cfi && cfi.startsWith('epubcfi(')) {
      try {
        this.rendition.annotations.highlight(
          cfi,
          {},
          undefined,
          'easyviewer-epub-highlight',
          {
            fill: '#facc15',
            'fill-opacity': '0.45',
            'mix-blend-mode': 'multiply'
          }
        )
        this.activeHighlights.push(cfi)
      } catch {
        // Ignore highlight error
      }
    }
  }

  /**
   * Asynchronous full-text search across all spine sections of the EPUB
   */
  async search(query: string, maxResults = 100): Promise<SearchResultItem[]> {
    const keyword = query.trim()
    if (!this.book || !keyword) return []

    const results: SearchResultItem[] = []
    const spineItems = this.book.spine.spineItems || []

    for (const item of spineItems) {
      try {
        await item.load(this.book.load.bind(this.book))
        const matches = item.find(keyword) || []
        const chapterTitle = this.findChapterLabelByHref(item.href, item.index)

        for (let i = 0; i < matches.length; i++) {
          const match = matches[i]
          const percentage = this.computeCfiPercentage(match.cfi, item.index)
          results.push({
            id: `epub-hit-${item.index}-${i}`,
            locator: match.cfi,
            excerpt: match.excerpt?.trim() || keyword,
            chapterTitle,
            percentage
          })
          if (results.length >= maxResults) {
            item.unload()
            return results
          }
        }
        item.unload()
      } catch {
        // Continue on individual section error
      }
    }

    return results
  }

  private findChapterLabelByHref(href: string, spineIndex?: number): string {
    if (href) {
      const cleanHref = href.split('#')[0]
      const searchTree = (items: TocItem[]): string | null => {
        for (const item of items) {
          const itemHref = item.href.split('#')[0]
          if (cleanHref.endsWith(itemHref) || itemHref.endsWith(cleanHref)) {
            return item.label
          }
          if (item.subitems?.length) {
            const subFound = searchTree(item.subitems)
            if (subFound) return subFound
          }
        }
        return null
      }
      const matched = searchTree(this.tocList)
      if (matched) return matched
    }

    if (typeof spineIndex === 'number' && this.tocList[spineIndex]) {
      return this.tocList[spineIndex].label
    }
    return t('reader.body')
  }

  destroy(): void {
    try {
      this.rendition?.destroy()
    } catch {
      // Ignore
    }
    try {
      this.book?.destroy()
    } catch {
      // Ignore
    }
    this.rendition = null
    this.book = null
    this.container?.removeEventListener('scroll', this.handleContainerScroll, { capture: true })
    this.container = null
    this.touchTap = null
    this.renderedViewMode = null
    this.rebuildPromise = null
    this.locationsReady = false
    this.sectionMetrics = []
    this.activeHighlights = []
  }
}

/**
 * Extracts metadata (title, author, cover data URL) from an EPUB ArrayBuffer before opening in viewer
 */
export async function extractEpubMetadata(buffer: ArrayBuffer): Promise<{
  title: string
  author: string
  coverUrl?: string
}> {
  await validateEpubArchiveBounds(buffer)
  const book = ePub(buffer.slice(0))
  try {
    await book.ready
    const meta = await book.loaded.metadata
    let coverUrl: string | undefined
    try {
      const blobUrl = await book.coverUrl()
      if (blobUrl) {
        const res = await fetch(blobUrl)
        const blob = await res.blob()
        coverUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader()
          reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '')
          reader.readAsDataURL(blob)
        })
      }
    } catch {
      // Optional cover
    }
    const result = {
      title: meta?.title?.trim() || t('book.untitledEpub'),
      author: meta?.creator?.trim() || t('book.unknownAuthor'),
      coverUrl: coverUrl || undefined
    }
    book.destroy()
    return result
  } catch {
    try {
      book.destroy()
    } catch {
      // Ignore
    }
    return {
      title: t('book.epubDocument'),
      author: t('book.unknownAuthor')
    }
  }
}

