import { MAX_ATTACHMENT_BYTES, type FetchAttachmentResponse } from './protocol.ts'
import {
  describeCandidate,
  downloadUrlCandidates,
  isChatViewerThumbUrl,
  isDriveDownloadUrl,
  viewerUploadUrl,
} from './attachment-url.ts'

/**
 * Downloads an attachment's bytes, trying each candidate URL until one works.
 *
 * Shared by the content script and the service worker because the right fetcher
 * depends on where the URL points — see `src/content/index.ts`. Every failed
 * attempt is recorded and reported, since the failure mode that matters here
 * (Chat rejecting a URL shape with HTTP 400) is invisible otherwise.
 */
export async function fetchAttachmentText(
  rawUrl: string,
  maxBytes: number = MAX_ATTACHMENT_BYTES,
): Promise<FetchAttachmentResponse> {
  if (!isHttps(rawUrl)) {
    return { ok: false, error: 'Only https attachment URLs can be previewed.' }
  }

  if (isChatViewerThumbUrl(rawUrl)) return fetchViaDriveViewer(rawUrl, maxBytes)

  const attempts: string[] = []

  for (const candidate of downloadUrlCandidates(rawUrl)) {
    const label = describeCandidate(candidate)

    try {
      const response = await fetch(candidate, { credentials: 'include', redirect: 'follow' })

      if (!response.ok) {
        // Where a redirect landed matters: these URLs bounce to Google's
        // file-serving hosts, and a host missing from host_permissions fails
        // here rather than at the endpoint.
        attempts.push(`${label}: HTTP ${response.status}${redirectNote(candidate, response)}`)
        continue
      }

      const contentType = response.headers.get('content-type') ?? 'text/html'
      if (/^image\//i.test(contentType)) {
        // A thumbnail came back rather than the file itself; wrong url_type.
        attempts.push(`${label}: got ${contentType}`)
        continue
      }

      // Drive serves real bytes as a download and everything else — a sign-in
      // wall, a refusal, a scan warning — as a page, sometimes with HTTP 200. An
      // `html` preview renders whatever it is given, so without this check that
      // page would be shown as if it were the contents of the file.
      const disposition = response.headers.get('content-disposition') ?? ''
      if (isDriveDownloadUrl(rawUrl) && !/^\s*attachment\b/i.test(disposition)) {
        attempts.push(`${label}: Drive answered with a page, not the file — usually a sign-in or permission problem`)
        continue
      }

      // Trust Content-Length when present so oversized files are rejected before
      // being buffered. A size failure is definitive — do not try other URLs.
      const declaredLength = Number(response.headers.get('content-length') ?? Number.NaN)
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        return { ok: false, error: sizeError(declaredLength, maxBytes) }
      }

      const buffer = await response.arrayBuffer()
      if (buffer.byteLength > maxBytes) {
        return { ok: false, error: sizeError(buffer.byteLength, maxBytes) }
      }

      return {
        ok: true,
        text: new TextDecoder(charsetOf(contentType)).decode(buffer),
        contentType,
        byteLength: buffer.byteLength,
      }
    } catch (error) {
      attempts.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    ok: false,
    error: `Could not download the attachment. Tried — ${attempts.join('; ')}.`,
  }
}

const VIEWER_BASE = 'https://drive.google.com/viewer/'

/**
 * A ceiling on text pages, so a malformed `pages` count cannot turn one preview
 * into thousands of requests. The size cap normally stops long before this.
 */
const MAX_VIEWER_PAGES = 200

/**
 * Reads a Chat attachment through Drive's viewer, the way Chat's own viewer does
 * when the chip is clicked: `upload?ds=…` names the `meta` and `text` URLs, `meta`
 * says how many pages there are, and each text page is
 * `{"mimetype": "…", "data": "…"}`.
 *
 * Confirmed byte for byte against `samples/` on 2026-12-13: `data` is the file's
 * source, not a rendering of it. That is what makes this safe to use for `html`,
 * which renders whatever it is given.
 *
 * Every step must parse as Drive's `)]}'`-prefixed JSON with the expected fields.
 * That is the guard here, in place of the `Content-Disposition` check on Drive
 * downloads: a sign-in page or an error page is HTML and fails to parse, so it
 * is reported rather than rendered as the file.
 */
async function fetchViaDriveViewer(thumbUrl: string, maxBytes: number): Promise<FetchAttachmentResponse> {
  try {
    const upload = await viewerJson(viewerUploadUrl(thumbUrl), 'upload')
    const metaUrl = viewerUrl(upload.meta, 'upload')
    const pageUrl = viewerUrl(upload.page, 'upload')

    const meta = await viewerJson(metaUrl, 'meta')
    const pages = meta.pages
    if (typeof pages !== 'number' || !Number.isInteger(pages) || pages < 1 || pages > MAX_VIEWER_PAGES) {
      throw new Error('meta: unexpected page count')
    }

    const encoder = new TextEncoder()
    let text = ''
    let byteLength = 0
    let contentType = 'text/plain'

    for (let page = 0; page < pages; page += 1) {
      const body = await viewerJson(`${pageUrl}${pageUrl.includes('?') ? '&' : '?'}page=${page}`, 'text')
      if (typeof body.data !== 'string') throw new Error('text: no file content in the answer')
      if (typeof body.mimetype === 'string') contentType = body.mimetype

      byteLength += encoder.encode(body.data).byteLength
      if (byteLength > maxBytes) return { ok: false, error: sizeError(byteLength, maxBytes) }
      text += body.data
    }

    return { ok: true, text, contentType, byteLength }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `Could not read the attachment through Drive's viewer — ${reason}.` }
  }
}

/** One viewer step as JSON. Errors name the step, never the URL: `ds` is a credential. */
async function viewerJson(url: string, step: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { credentials: 'include', redirect: 'follow' })
  if (!response.ok) {
    // 415 is how the viewer refuses a type it does not show, e.g. `.mmd`.
    throw new Error(`${step}: HTTP ${response.status}`)
  }

  const body = await response.text()
  try {
    const parsed: unknown = JSON.parse(body.replace(/^\)\]\}'\s*/, ''))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Fall through to the error below.
  }
  throw new Error(`${step}: Drive answered with a page, not the file — usually a sign-in or permission problem`)
}

/**
 * Resolves a relative URL from the `upload` answer, and refuses anything that
 * leaves Drive's viewer. Credentials go with these requests, so where they go is
 * not left to the answer.
 */
function viewerUrl(relative: unknown, step: string): string {
  if (typeof relative !== 'string') throw new Error(`${step}: unexpected answer`)
  const resolved = new URL(relative, VIEWER_BASE)
  if (resolved.origin !== 'https://drive.google.com' || !resolved.pathname.startsWith('/viewer/')) {
    throw new Error(`${step}: unexpected answer`)
  }
  return resolved.toString()
}

/** " (redirected to host)" when the response came from somewhere else. */
function redirectNote(requestUrl: string, response: Response): string {
  try {
    const from = new URL(requestUrl).host
    const to = new URL(response.url).host
    return response.redirected && to !== from ? ` (redirected to ${to})` : ''
  } catch {
    return ''
  }
}

function isHttps(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).protocol === 'https:'
  } catch {
    return false
  }
}

/** Falls back to utf-8 for charsets TextDecoder does not recognise. */
function charsetOf(contentType: string): string {
  const match = /charset=([^;]+)/i.exec(contentType)
  const charset = match?.[1]?.trim().replace(/^["']|["']$/g, '')
  if (!charset) return 'utf-8'
  try {
    new TextDecoder(charset)
    return charset
  } catch {
    return 'utf-8'
  }
}

function sizeError(byteLength: number, maxBytes: number): string {
  const mb = (byteLength / (1024 * 1024)).toFixed(1)
  const limit = Math.round(maxBytes / (1024 * 1024))
  return `File is too large to preview (${mb} MB, limit ${limit} MB).`
}
