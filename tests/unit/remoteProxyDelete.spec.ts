import { describe, expect, it } from 'vitest'
import { createRemoteProxyHandler, isAllowedDeleteTarget } from '../../scripts/remoteProxyGuard.mjs'

const BOOK = `https://nas.example/dav/home/easyviewer/sync-v2/books/${'a'.repeat(64)}.txt`

describe('/__remote_proxy DELETE is limited to sync book files', () => {
  it('accepts only <...>/sync-v2/books/<sha256>.<txt|epub>', () => {
    expect(isAllowedDeleteTarget(BOOK)).toBe(true)
    expect(isAllowedDeleteTarget(BOOK.replace('.txt', '.epub'))).toBe(true)
    for (const bad of [
      'https://nas.example/dav/home/easyviewer/sync-v2/devices/dev-1.json',
      `https://nas.example/dav/sync-v2/books/${'a'.repeat(64)}.exe`,
      `https://nas.example/dav/sync-v2/books/${'A'.repeat(64)}.txt`,
      `${BOOK}?x=1`,
      'https://nas.example/dav/sync-v2/books/',
      'not a url'
    ]) {
      expect(isAllowedDeleteTarget(bad), bad).toBe(false)
    }
  })

  it('refuses DELETE of any other path before contacting the server', async () => {
    const handler = createRemoteProxyHandler({ sessionToken: 't' })
    const headers: Record<string, string> = {
      host: 'localhost:1420',
      origin: 'http://localhost:1420',
      'sec-fetch-site': 'same-origin',
      'x-target-method': 'DELETE',
      'x-target-url': 'https://nas.example/dav/home/easyviewer/sync-v2/devices/dev-1.json'
    }
    const res = {
      statusCode: 0,
      headersSent: false,
      body: '',
      headers: {} as Record<string, string>,
      setHeader(k: string, v: string) {
        this.headers[k] = v
      },
      end(b?: string) {
        this.body = b ?? ''
      },
      on() {},
      destroy() {}
    }
    await handler({ url: '/__remote_proxy', method: 'GET', headers } as never, res as never, () => {})
    expect(res.statusCode).toBe(405)
    expect(JSON.parse(res.body).code).toBe('METHOD_NOT_ALLOWED')
  })
})
