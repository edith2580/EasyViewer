export type BookFormat = 'txt' | 'epub'

export type ViewMode = 'scroll' | 'paginated'

export type ThemeMode = 'light' | 'dark' | 'sepia'

export type FontFamilyOption = 'sans' | 'serif' | 'mono' | 'system'

export type BookSortKey = 'recent' | 'name' | 'progress'

export type BookSortOrder = 'asc' | 'desc'

export interface TxtTocPatternRule {
  id: string
  prefix: string
  suffix: string
  closing?: string
  enabled: boolean
}

export interface ViewerSettings {
  viewMode: ViewMode
  theme: ThemeMode
  fontFamily: FontFamilyOption
  fontSize: number // px (12 ~ 32)
  lineHeight: number // 1.2 ~ 2.4
  pageMargin: number // px (16 ~ 64)
  /** Sync automatically with WebDAV (app start, 30 s after reading, going to the background). */
  autoSync: boolean
  /**
   * WebDAV sync server, separate from the WebDAV connections used for downloading books.
   * Its password stays in the credential store (`SYNC_WEBDAV_CREDENTIAL_ID`), never here.
   */
  syncWebDavUrl?: string
  syncWebDavUsername?: string
  /** Whether the sync password is kept across restarts (OS keychain, or browser storage with consent). */
  syncWebDavRememberPassword?: boolean
  /** WebDAV sync: folder on that server holding the sync files, e.g. `/home/easyviewer`. */
  syncWebDavFolder?: string
  txtTocRules?: TxtTocPatternRule[]
  /** UI language: `auto` (system language, English if no file for it) or a language code. */
  language?: string
  /** Last selected sort column & direction on the main library screen. */
  librarySortBy?: BookSortKey
  librarySortOrder?: BookSortOrder
}

export interface ReadingLocation {
  bookId: string
  /** EPUB: CFI string, TXT: character offset or chunk:line string */
  locator: string
  /** 0 ~ 100 percentage */
  percentage: number
  /** Current chapter title or line preview */
  chapterTitle?: string
  /** Timestamp (ms) for sync conflict resolution */
  updatedAt: number
  /** Device identifier */
  deviceId: string
}

export interface BookmarkItem {
  id: string
  bookId: string
  locator: string
  percentage: number
  title: string
  excerpt: string
  createdAt: number
}

export interface TocItem {
  id: string
  label: string
  href: string
  subitems?: TocItem[]
  level?: number
}

export interface SearchResultItem {
  id: string
  locator: string
  excerpt: string
  chapterTitle?: string
  percentage?: number
  matchIndex?: number
}

export interface BookMeta {
  id: string
  title: string
  author: string
  format: BookFormat
  fileSize: number
  coverUrl?: string
  sourceUrl?: string
  /** Original file name, e.g. "윤동주 시선 - 별 헤는 밤.txt". */
  fileName?: string
  /** Desktop/mobile app: absolute path of the stored file (in the storage folder at import time). */
  storedPath?: string
  /** SHA-256 (hex) of the whole file; tells a re-import from a different book with a colliding id. */
  contentSha256?: string
  addedAt: number
  lastOpenedAt: number
  lastLocation?: ReadingLocation
}

export interface SyncPayload {
  version: number
  exportedAt: number
  deviceId: string
  positions: Record<string, ReadingLocation>
  bookmarks: Record<string, BookmarkItem[]>
  settings?: Partial<ViewerSettings>
}

/**
 * Book information shared between devices (WebDAV sync). Keyed by `syncKey`
 * (`sha256:<hex>` of the whole file, or `id:<bookId>` when the hash is unknown), which is the
 * same on every device for the same file regardless of its name or location.
 */
export interface SyncedBookInfo {
  syncKey: string
  title: string
  author: string
  format: BookFormat
  fileSize: number
  fileName?: string
  contentSha256?: string
  /** http(s) URL the book was downloaded from, if any (never contains credentials). */
  sourceUrl?: string
  lastOpenedAt: number
}

/** One device's reading state, stored as `<folder>/sync-v2/devices/<deviceId>.json` on WebDAV. */
export interface DeviceSyncDocument {
  schema: 'easyviewer.device-sync'
  version: 2
  deviceId: string
  deviceLabel: string
  updatedAt: number
  books: Record<string, SyncedBookInfo>
  /** Keyed by syncKey; `ReadingLocation.bookId` also holds the syncKey here. */
  positions: Record<string, ReadingLocation>
  bookmarks: Record<string, BookmarkItem[]>
  /** syncKey → bookmark locator → deletion time (ms). Stops deleted bookmarks from coming back. */
  bookmarkTombstones: Record<string, Record<string, number>>
  /**
   * syncKey → time (ms) the book was deleted "on every device". Devices whose copy was not opened
   * or added after that time remove it from their library. Optional: older documents lack it.
   */
  deletedBooks?: Record<string, number>
  /**
   * syncKey → original file name of a deleted book (e.g. `소설 1-190.txt`), so every device can
   * show the deleted file name instead of its `<sha256>.<format>` server hash. Optional.
   */
  deletedBookNames?: Record<string, string>
}

/** A book another device is reading that is not in this device's library. */
export interface RemoteBookState {
  info: SyncedBookInfo
  location?: ReadingLocation
  /** Label of the device that last moved the reading position. */
  deviceLabel?: string
  bookmarkCount: number
  /** The book file is in the sync folder on the server and can be downloaded to this device. */
  fileOnServer?: boolean
}

export interface SyncDeviceSummary {
  deviceId: string
  deviceLabel: string
  updatedAt: number
  isThisDevice: boolean
}

export type CredentialScope = 'session' | 'native-secure' | 'web-acknowledged'

export interface WebDavConnection {
  id: string
  alias: string
  url: string
  username: string
  password?: string
  rememberPassword?: boolean
  credentialScope?: CredentialScope
  initialPath: string
  lastConnectedAt: number
}

export interface TrustedRemoteHostConsent {
  hostKey: string
  allowPrivateNetwork: boolean
  allowSelfSignedTls: boolean
  /** SHA-256 (hex) of the self-signed certificate the user approved; only it is accepted. */
  pinnedCertSha256?: string
  consentedAt: number
}

export interface PlatformCapabilities {
  canPickStorageDir: boolean
  canOpenStorageDir: boolean
  canDeleteLocalFile: boolean
  supportsNativeDragDrop: boolean
  hasSecureCredentialStore: boolean
}

export type PerformanceMetricName =
  | 'library_init_ms'
  | 'large_txt_open_ms'
  | 'view_mode_toggle_ms'
  | 'theme_switch_ms'

export interface PerformanceMetricSample {
  metric: PerformanceMetricName
  samplesMs: number[]
  medianMs: number
}

export interface PerformanceBaselineReport {
  capturedAt: string
  environment: string
  seededBookCount: number
  warmupRuns: number
  measuredRuns: number
  metrics: PerformanceMetricSample[]
}

export interface WebDavItem {
  name: string
  path: string
  href: string
  isDirectory: boolean
  size: number
  lastModified?: string
  format?: BookFormat
}


