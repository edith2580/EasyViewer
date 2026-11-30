import { platformCredential } from '@/services/platform/credentialService'

/**
 * The WebDAV server used for sync is its own single account, separate from the WebDAV connections
 * saved for downloading books. Its URL, username and folder live in the settings; its password lives
 * in the credential store under this fixed id (the OS keychain in the app).
 */
export const SYNC_WEBDAV_CREDENTIAL_ID = 'sync-webdav'

export interface SyncWebDavAccountInput {
  url: string
  username: string
  /** Empty keeps the stored password. */
  password: string
  folder: string
  rememberPassword: boolean
  /** Web only: the user agreed to keep the password in browser storage. */
  webStorageConsent?: boolean
}

/**
 * Checks and normalises a WebDAV server address for sync: http(s) only, no `user:pass@` part
 * (credentials go in their own fields), no query or fragment, no trailing slash.
 */
export function normalizeSyncServerUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('WebDAV 서버 주소를 입력해 주세요.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('WebDAV 서버 주소 형식이 올바르지 않습니다. 예: https://nas.example.com/webdav')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WebDAV 서버 주소는 http:// 또는 https:// 로 시작해야 합니다.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('주소에 아이디·비밀번호를 넣지 말고 아래 입력칸에 따로 입력해 주세요.')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('WebDAV 서버 주소에는 ? 또는 # 뒤의 값을 넣을 수 없습니다.')
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
}

/** Normalises the sync folder: leading slash, no trailing slash, no `.`/`..` segments. */
export function normalizeSyncFolder(raw: string, fallback: string): string {
  const segments = raw.trim().split('/').filter(Boolean)
  if (segments.length === 0) return fallback
  // eslint-disable-next-line no-control-regex
  if (segments.some((seg) => seg === '.' || seg === '..' || /[\u0000-\u001f\u007f\\]/.test(seg))) {
    throw new Error('동기화 폴더에 . 또는 .. 이나 제어 문자를 쓸 수 없습니다.')
  }
  return `/${segments.join('/')}`
}

export async function getSyncWebDavPassword(): Promise<string> {
  return platformCredential.getPassword(SYNC_WEBDAV_CREDENTIAL_ID)
}

export async function setSyncWebDavPassword(
  password: string,
  options: { remember: boolean; webStorageConsent?: boolean }
): Promise<void> {
  await platformCredential.setPassword(SYNC_WEBDAV_CREDENTIAL_ID, password, options)
}

export async function removeSyncWebDavPassword(): Promise<void> {
  await platformCredential.removePassword(SYNC_WEBDAV_CREDENTIAL_ID)
}
