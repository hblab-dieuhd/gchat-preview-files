import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchAttachmentText } from './fetch-attachment.ts'
import { driveDownloadUrl } from './attachment-url.ts'

/**
 * Guards what may be treated as a file's bytes. An `html` preview renders whatever
 * comes back as a document, so a Google error page accepted here would be shown to
 * the reader as the contents of the file.
 */

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function respondWith(body: string, headers: Record<string, string>, status = 200): void {
  globalThis.fetch = (async () => new Response(body, { status, headers })) as typeof fetch
}

const DRIVE_URL = driveDownloadUrl('abc', null)

test('accepts Drive bytes served as a download, as captured from live Drive', async () => {
  respondWith('<!DOCTYPE html><p>real', {
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment; filename="a.html"',
  })
  const result = await fetchAttachmentText(DRIVE_URL)
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.text, '<!DOCTYPE html><p>real')
})

test('refuses a Drive page served in place of the file', async () => {
  respondWith('<html>Sign in</html>', { 'content-type': 'text/html; charset=utf-8' })
  const result = await fetchAttachmentText(DRIVE_URL)
  assert.equal(result.ok, false)
  assert.match(!result.ok ? result.error : '', /sign-in|permission/i)
  assert.doesNotMatch(!result.ok ? result.error : '', /id=abc/, 'the query string is never reported')
})

test('reports a Drive refusal with its status', async () => {
  respondWith('<html>Not found</html>', { 'content-type': 'text/html' }, 404)
  const result = await fetchAttachmentText(DRIVE_URL)
  assert.match(!result.ok ? result.error : '', /HTTP 404/)
})

test('does not apply the Drive rule to Chat, which sends no such header', async () => {
  respondWith('<p>chat', { 'content-type': 'text/html' })
  const result = await fetchAttachmentText(
    'https://chat.google.com/api/get_attachment_url?url_type=THUMBNAIL_URL&attachment_token=X',
  )
  assert.equal(result.ok, true)
})

/**
 * The Drive-viewer route for Chat's viewer chips. Answers are shaped like the live
 * ones: `)]}'`-prefixed JSON, relative `meta`/`page` URLs.
 */
const VIEWER_THUMB =
  'https://drive.google.com/viewer/thumb?ds=SECRETDS&ck=dynamite&dsmi=unknown&authuser=0&w=512&p=proj'

function viewer(routes: { upload?: string; meta?: string; pages?: string[]; status?: number }): string[] {
  const seen: string[] = []
  const json = (value: unknown) => new Response(`)]}'\n${JSON.stringify(value)}`, { status: 200 })
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    seen.push(url)
    if (routes.status) return new Response('<html>no</html>', { status: routes.status })
    if (url.includes('/viewer/upload?')) {
      return routes.upload !== undefined
        ? new Response(routes.upload)
        : json({ pdf: 'https://x.test/p', meta: 'meta?id=ID1&authuser=0', status: 'status?id=ID1', page: 'text?id=ID1&authuser=0' })
    }
    if (url.includes('/viewer/meta?')) return routes.meta !== undefined ? new Response(routes.meta) : json({ pages: (routes.pages ?? ['x']).length })
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1])
    return json({ mimetype: 'text/html', data: (routes.pages ?? ['<p>x'])[page] })
  }) as typeof fetch
  return seen
}

test('reads a viewer chip through upload, meta and every text page, in order', async () => {
  const seen = viewer({ pages: ['<!doctype html><p>caf', 'é</p>'] })
  const result = await fetchAttachmentText(VIEWER_THUMB)
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.text, '<!doctype html><p>café</p>')
  assert.equal(result.ok && result.contentType, 'text/html')
  assert.equal(result.ok && result.byteLength, 27, 'bytes, not UTF-16 characters')
  assert.ok(seen[0]!.startsWith('https://drive.google.com/viewer/upload?ds=SECRETDS&'))
  assert.equal(seen[2], 'https://drive.google.com/viewer/text?id=ID1&authuser=0&page=0')
  assert.equal(seen[3], 'https://drive.google.com/viewer/text?id=ID1&authuser=0&page=1')
})

test('refuses a page served in place of a viewer answer, without naming ds', async () => {
  viewer({ upload: '<html>Sign in</html>' })
  const result = await fetchAttachmentText(VIEWER_THUMB)
  assert.equal(result.ok, false)
  assert.match(!result.ok ? result.error : '', /upload: .*sign-in/)
  assert.doesNotMatch(!result.ok ? result.error : '', /SECRETDS/)
})

test('reports the viewer refusing a type with its status', async () => {
  viewer({ status: 415 })
  const result = await fetchAttachmentText(VIEWER_THUMB)
  assert.match(!result.ok ? result.error : '', /upload: HTTP 415/)
})

test('will not follow a viewer answer off Drive, since credentials go with it', async () => {
  const seen = viewer({ upload: `)]}'\n${JSON.stringify({ meta: 'https://evil.test/meta', page: 'text?id=1' })}` })
  const result = await fetchAttachmentText(VIEWER_THUMB)
  assert.equal(result.ok, false)
  assert.equal(seen.length, 1, 'nothing fetched after the upload answer')
})

test('applies the size cap across viewer pages', async () => {
  viewer({ pages: ['a'.repeat(600), 'b'.repeat(600)] })
  const result = await fetchAttachmentText(VIEWER_THUMB, 1000)
  assert.equal(result.ok, false)
  assert.match(!result.ok ? result.error : '', /too large/)
})

test('rejects a nonsense page count rather than looping on it', async () => {
  for (const meta of [{ pages: 0 }, { pages: 1e6 }, { pages: '3' }, {}]) {
    viewer({ meta: `)]}'\n${JSON.stringify(meta)}` })
    const result = await fetchAttachmentText(VIEWER_THUMB)
    assert.equal(result.ok, false, JSON.stringify(meta))
  }
})
