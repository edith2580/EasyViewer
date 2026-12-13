import { encodeBasicAuth } from '@/services/network/webdavService'
import { remoteFetch } from '@/services/network/remoteFetch'
import { t } from '@/i18n'

/** Largest device sync document accepted from the server. */
export const MAX_SYNC_DOCUMENT_BYTES = 16 * 1024 * 1024

/** Only plain `<name>.json` entries are treated as device documents (no paths, no dots). */
const SYNC_FILE_NAME = /^[A-Za-z0-9_-]{1,128}\.json$/

export interface WebDavAuth {
  username: string
  password: string
}

export interface WebDavJsonEntry {
  name: string
  /** ETag or Last-Modified, used to skip re-downloading unchanged files. */
  version: string
}

/** A WebDAV request the server refused (auth, permissions, missing parent folder…). */
export class WebDavSyncHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'WebDavSyncHttpError'
    this.status = status
  }
}

function authHeaders(auth: WebDavAuth): Record<string, string> {
  const value = encodeBasicAuth(auth.username, auth.password)
  return value ? { Authorization: value } : {}
}

/** `action` is the message id of what failed (e.g. `sync.action.list`). */
function failForStatus(status: number, action: string): never {
  if (status === 401 || status === 403) {
    throw new WebDavSyncHttpError(
      status,
      t('sync.http.authFailed', { status })
    )
  }
  if (status === 507) {
    throw new WebDavSyncHttpError(status, t('sync.http.noSpace'))
  }
  throw new WebDavSyncHttpError(status, t('sync.http.failed', { action: t(action), status }))
}

/**
 * `https://host/dav` + ['EasyViewer', 'sync-v2'] → `https://host/dav/EasyViewer/sync-v2[/]`.
 * Each segment is percent-encoded; `.`/`..`, empty segments and control characters are rejected.
 */
export function joinWebDavUrl(serverUrl: string, segments: string[], isDirectory = false): string {
  const base = serverUrl.trim().replace(/\/+$/, '')
  const parts: string[] = []
  for (const raw of segments) {
    for (const seg of raw.split('/')) {
      if (!seg) continue
      // eslint-disable-next-line no-control-regex
      if (seg === '.' || seg === '..' || /[\u0000-\u001f\u007f\\]/.test(seg)) {
        throw new Error(t('sync.http.badFolderPath'))
      }
      parts.push(encodeURIComponent(seg))
    }
  }
  const url = parts.length ? `${base}/${parts.join('/')}` : base
  return isDirectory ? `${url}/` : url
}

/** Splits a folder setting like `/EasyViewer/sync` into clean segments. */
export function splitWebDavFolder(folder: string): string[] {
  return folder
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
}

async function collectionExists(url: string, auth: WebDavAuth): Promise<boolean> {
  const res = await remoteFetch(url, {
    method: 'PROPFIND',
    headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8', ...authHeaders(auth) },
    body: '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
    forbidPlaintextPublic: true,
    maxResponseBytes: 1024 * 1024
  })
  if (res.status === 207 || res.ok) return true
  // 404 is the usual "not there". Synology (Apache) answers 405 for a path outside its shared
  // folders, and some servers 409 when a parent is missing: all mean "no such folder" here.
  if (res.status === 404 || res.status === 405 || res.status === 409) return false
  failForStatus(res.status, 'sync.action.checkFolder')
}

/** The folder cannot be created where the user pointed it (e.g. the root of a Synology NAS). */
function folderCreateError(status: number, segments: string[], depth: number): never {
  if (status === 401 || status === 403 || status === 507) failForStatus(status, 'sync.action.createFolder')
  const path = `/${segments.slice(0, depth).join('/')}`
  if (depth === 1) {
    throw new WebDavSyncHttpError(
      status,
      t('sync.http.rootFolder', { path, status })
    )
  }
  throw new WebDavSyncHttpError(status, t('sync.http.folderFailed', { path, status }))
}

/**
 * Makes sure every folder of `segments` exists under `serverUrl`, creating missing ones with
 * MKCOL from the top down.
 */
export async function ensureWebDavCollections(
  serverUrl: string,
  segments: string[],
  auth: WebDavAuth
): Promise<void> {
  for (let depth = 1; depth <= segments.length; depth++) {
    const url = joinWebDavUrl(serverUrl, segments.slice(0, depth), true)
    if (await collectionExists(url, auth)) continue
    const res = await remoteFetch(url, {
      method: 'MKCOL',
      headers: authHeaders(auth),
      forbidPlaintextPublic: true,
      maxResponseBytes: 1024 * 1024
    })
    if (res.status === 201 || res.ok) continue
    // 405 also means "already exists" (another device just created it), so check once more
    // before giving up; on Synology it means the path is outside every shared folder.
    if (res.status === 405 && (await collectionExists(url, auth))) continue
    folderCreateError(res.status, segments, depth)
  }
}

/** Parses a Depth: 1 PROPFIND response into the directory's files whose name matches `namePattern`. */
export function parseWebDavFileListing(xmlText: string, namePattern: RegExp): WebDavJsonEntry[] {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml')
  const out: WebDavJsonEntry[] = []
  const seen = new Set<string>()
  for (const resp of Array.from(doc.getElementsByTagNameNS('*', 'response'))) {
    const href = resp.getElementsByTagNameNS('*', 'href')[0]?.textContent?.trim()
    if (!href) continue
    let path = href
    try {
      path = decodeURIComponent(
        href.startsWith('http://') || href.startsWith('https://') ? new URL(href).pathname : href
      )
    } catch {
      continue
    }
    if (path.endsWith('/')) continue
    const segments = path.split('/')
    // eslint-disable-next-line no-control-regex
    if (segments.some((s) => s === '..' || s === '.') || /[\u0000-\u001f\u007f\\]/.test(path)) continue
    const name = segments.pop() || ''
    if (!namePattern.test(name) || seen.has(name)) continue
    const isCollection =
      (resp.getElementsByTagNameNS('*', 'collection').length ?? 0) > 0
    if (isCollection) continue
    const etag = resp.getElementsByTagNameNS('*', 'getetag')[0]?.textContent?.trim() || ''
    const modified = resp.getElementsByTagNameNS('*', 'getlastmodified')[0]?.textContent?.trim() || ''
    const size = resp.getElementsByTagNameNS('*', 'getcontentlength')[0]?.textContent?.trim() || ''
    seen.add(name)
    out.push({ name, version: etag || `${modified}|${size}` })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** Parses a Depth: 1 PROPFIND response into the directory's `*.json` files. */
export function parseWebDavJsonListing(xmlText: string): WebDavJsonEntry[] {
  return parseWebDavFileListing(xmlText, SYNC_FILE_NAME)
}

const LISTING_BODY =
  '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getlastmodified/><D:getcontentlength/></D:prop></D:propfind>'

/**
 * Lists the files of a WebDAV folder (`dirUrl` must end with `/`) whose name matches `namePattern`.
 * `null` when the folder does not exist (404, or 405 from Synology for a missing path).
 */
export async function listWebDavFiles(
  dirUrl: string,
  auth: WebDavAuth,
  namePattern: RegExp
): Promise<WebDavJsonEntry[] | null> {
  const res = await remoteFetch(dirUrl, {
    method: 'PROPFIND',
    headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8', ...authHeaders(auth) },
    body: LISTING_BODY,
    forbidPlaintextPublic: true,
    maxResponseBytes: 8 * 1024 * 1024
  })
  if (res.status === 404 || res.status === 405) return null
  if (res.status !== 207 && !res.ok) failForStatus(res.status, 'sync.action.list')
  return parseWebDavFileListing(await res.text(), namePattern)
}

/** Lists `*.json` files of a WebDAV folder (`dirUrl` must end with `/`). */
export async function listWebDavJsonFiles(dirUrl: string, auth: WebDavAuth): Promise<WebDavJsonEntry[]> {
  return (await listWebDavFiles(dirUrl, auth, SYNC_FILE_NAME)) ?? []
}

/** Creates one folder (its parent must exist); an existing folder is fine. */
export async function createWebDavCollection(dirUrl: string, auth: WebDavAuth): Promise<void> {
  const res = await remoteFetch(dirUrl, {
    method: 'MKCOL',
    headers: authHeaders(auth),
    forbidPlaintextPublic: true,
    maxResponseBytes: 1024 * 1024
  })
  if (res.status === 201 || res.ok || res.status === 405) return
  failForStatus(res.status, 'sync.action.createFolder')
}

/** Book files can be large and the NAS may be far away: allow the longest request time. */
const BOOK_TRANSFER_TIMEOUT_MS = 120_000

/** PUTs a binary file (a book), overwriting it. */
export async function putWebDavBinary(
  fileUrl: string,
  bytes: Uint8Array,
  contentType: string,
  auth: WebDavAuth
): Promise<void> {
  const res = await remoteFetch(fileUrl, {
    method: 'PUT',
    headers: { 'Content-Type': contentType, ...authHeaders(auth) },
    body: bytes,
    forbidPlaintextPublic: true,
    timeoutMs: BOOK_TRANSFER_TIMEOUT_MS,
    maxResponseBytes: 1024 * 1024
  })
  if (res.status === 201 || res.status === 204 || res.ok) return
  if (res.status === 413) {
    throw new WebDavSyncHttpError(413, t('sync.http.tooLarge'))
  }
  failForStatus(res.status, 'sync.action.uploadBook')
}

/**
 * DELETEs a book file in the sync folder (the network layer allows DELETE nowhere else).
 * A file that is already gone is fine.
 */
export async function deleteWebDavFile(fileUrl: string, auth: WebDavAuth): Promise<void> {
  const res = await remoteFetch(fileUrl, {
    method: 'DELETE',
    headers: authHeaders(auth),
    forbidPlaintextPublic: true,
    maxResponseBytes: 1024 * 1024
  })
  if (res.status === 200 || res.status === 204 || res.status === 404 || res.ok) return
  failForStatus(res.status, 'sync.action.deleteBook')
}

/** GETs a binary file (a book); `null` when it does not exist. */
export async function getWebDavBinary(
  fileUrl: string,
  auth: WebDavAuth,
  maxBytes: number
): Promise<ArrayBuffer | null> {
  const res = await remoteFetch(fileUrl, {
    method: 'GET',
    headers: authHeaders(auth),
    forbidPlaintextPublic: true,
    timeoutMs: BOOK_TRANSFER_TIMEOUT_MS,
    maxResponseBytes: maxBytes
  })
  if (res.status === 404) return null
  if (!res.ok) failForStatus(res.status, 'sync.action.downloadBook')
  return res.arrayBuffer()
}

/** GETs and parses a JSON file; `null` when it does not exist or is not valid JSON. */
export async function getWebDavJson(fileUrl: string, auth: WebDavAuth): Promise<unknown | null> {
  const res = await remoteFetch(fileUrl, {
    method: 'GET',
    headers: { Accept: 'application/json', ...authHeaders(auth) },
    forbidPlaintextPublic: true,
    maxResponseBytes: MAX_SYNC_DOCUMENT_BYTES
  })
  if (res.status === 404) return null
  if (!res.ok) failForStatus(res.status, 'sync.action.readFile')
  try {
    return JSON.parse(await res.text())
  } catch {
    return null
  }
}

/** PUTs a JSON text file (overwriting it). */
export async function putWebDavJson(fileUrl: string, jsonText: string, auth: WebDavAuth): Promise<void> {
  const res = await remoteFetch(fileUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...authHeaders(auth) },
    body: jsonText,
    forbidPlaintextPublic: true,
    maxResponseBytes: 1024 * 1024
  })
  if (res.status === 201 || res.status === 204 || res.ok) return
  failForStatus(res.status, 'sync.action.saveFile')
}
