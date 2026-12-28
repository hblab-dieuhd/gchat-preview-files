/**
 * Makes in-page links work in a preview, without handing Chrome a link that
 * crashes it.
 *
 * ## The base
 *
 * A `srcdoc` document has no URL of its own to resolve against: the browser
 * falls back to the *parent's*, which here is `chrome-extension://…/sandbox.html`.
 * So `<a href="#pricing">` resolved to `sandbox.html#pricing`, a different
 * document. Clicking it navigated the preview frame away and loaded the empty
 * sandbox shell, which the reader saw as a white page. Every table of contents
 * and every screen switcher written as `#id` links broke this way.
 *
 * With `<base href="about:srcdoc">` the same link resolves to `about:srcdoc#…`,
 * the document's own URL, so it is a same-document jump: it scrolls and fires
 * `hashchange`, and nothing reloads. The sandbox CSP had `base-uri 'none'`, which
 * silently drops the tag; it is now `base-uri about:`, the narrowest value that
 * admits it. A file still cannot point its links at a host with its own `<base>`.
 *
 * ## The crash
 *
 * Against `about:srcdoc` a relative path (`other.html`, `../screens/index.html`)
 * no longer resolves to anything, and **clicking a link whose URL cannot be
 * parsed crashes the whole browser** when the frame sits in an extension's
 * sandbox page. Measured in Chrome 159 on 2026-12-28: a real mouse click on such
 * a link, scripts on or off, takes down the browser process (`EXC_BREAKPOINT`,
 * a failed `CHECK`) about twenty seconds later. The same click in an ordinary
 * tab does nothing. An already-invalid absolute URL such as `http://[x` did this
 * before the base too; the base would have added every relative link to the list.
 *
 * So every link the frame could follow is checked against the base first:
 *
 * - **In the markup**, an `<a>` or `<area>` whose `href` does not parse loses it:
 *   the attribute is renamed to `data-unresolved-href`, so the link reads as text
 *   and the address is still in the source for anyone who looks. Nothing else in
 *   the file changes. Same string surgery as `inline-assets.ts`, with comments,
 *   scripts, styles, `<textarea>` and `<title>` consumed whole so text that only
 *   looks like a link is left alone.
 * - **Links built by scripts** exist only when scripts are on, and then a guard
 *   script goes in first. It cancels a click on a link that does not parse. It
 *   runs before anything in the file because it is the first script in the
 *   document and listens in the capture phase on `window`.
 *
 * This is about not crashing on ordinary documents. A hostile file that wants to
 * crash its own preview has other ways, the known residual risk of resource
 * exhaustion, and nothing here reaches the user's account.
 *
 * A link to another file still goes nowhere, because that file was never sent.
 *
 * Inserted after a leading doctype and never before it: a tag ahead of
 * `<!doctype html>` would put the document into quirks mode. The browser moves a
 * `<base>` and a `<script>` met before `<html>` into the head it creates, and the
 * file's own `<html>` attributes still apply. A base the file declares itself
 * comes second and is ignored, as the first `<base href>` wins.
 */

export const SRCDOC_BASE_URL = 'about:srcdoc'
export const SRCDOC_BASE = `<base href="${SRCDOC_BASE_URL}">`

/**
 * Cancels a click on a link the browser could not parse. ES5 and no globals,
 * since it shares a document with whatever the file defines.
 */
export const LINK_GUARD =
  '<script>addEventListener("click",function(e){' +
  'var t=e.target,a=t&&t.closest&&t.closest("a,area");if(!a)return;' +
  'var h=a.getAttribute("href");' +
  'if(h===null)h=a.getAttributeNS("http://www.w3.org/1999/xlink","href");' +
  'if(h===null)return;' +
  'try{new URL(h,document.baseURI)}catch(_){e.preventDefault()}' +
  '},true)</script>'

/** A BOM, whitespace and comments may precede the doctype without changing it. */
const LEADING_DOCTYPE = /^\uFEFF?\s*(?:<!--[\s\S]*?-->\s*)*<!doctype\b[^>]*>/i

/** Quote-aware attribute region, as in `inline-assets.ts`. */
const TAG_ATTRS = `(?:"[^"]*"|'[^']*'|[^>"'])*`

const ELEMENT = new RegExp(
  [
    '<!--[\\s\\S]*?-->',
    `<script\\b${TAG_ATTRS}>[\\s\\S]*?</script\\s*>`,
    `<style\\b${TAG_ATTRS}>[\\s\\S]*?</style\\s*>`,
    `<textarea\\b${TAG_ATTRS}>[\\s\\S]*?</textarea\\s*>`,
    `<title\\b${TAG_ATTRS}>[\\s\\S]*?</title\\s*>`,
    `<(?:a|area)(?=[\\s/>])(${TAG_ATTRS})>`,
  ].join('|'),
  'gi',
)

/** One attribute at a time, so `href=` inside another attribute's value is not read. */
const ATTRIBUTE = /([^\s/>="']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]*)))?/g

interface Href {
  value: string
  /** Offset of the attribute name within the attribute region, and its length. */
  at: number
  length: number
}

/** The `href` the browser follows: the first `href`, else the first `xlink:href`. */
function findHref(attrs: string): Href | null {
  let xlink: Href | null = null
  ATTRIBUTE.lastIndex = 0
  for (let match = ATTRIBUTE.exec(attrs); match; match = ATTRIBUTE.exec(attrs)) {
    const name = match[1]!.toLowerCase()
    if (name !== 'href' && name !== 'xlink:href') continue
    const found = { value: match[2] ?? match[3] ?? match[4] ?? '', at: match.index, length: match[1]!.length }
    if (name === 'href') return found
    xlink ??= found
  }
  return xlink
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", tab: '\t', newline: '\n' }

/** Enough of the HTML entity table to read a URL the way the parser will. */
function decodeEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (entity, hex, dec, name) => {
    if (hex !== undefined || dec !== undefined) {
      const code = Number.parseInt(hex ?? dec, hex !== undefined ? 16 : 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
    }
    return NAMED[(name as string).toLowerCase()] ?? entity
  })
}

export function resolvesAgainstBase(href: string): boolean {
  try {
    new URL(decodeEntities(href), SRCDOC_BASE_URL)
    return true
  } catch {
    return false
  }
}

/** Renames the `href` of every `<a>`/`<area>` that would not parse against the base. */
export function disarmUnresolvableLinks(html: string): string {
  if (!/<a(?:rea)?[\s/>]/i.test(html)) return html

  return html.replace(ELEMENT, (element: string, attrs: string | undefined) => {
    if (attrs === undefined) return element

    const href = findHref(attrs)
    if (!href || resolvesAgainstBase(href.value)) return element

    // The attribute region ends just before the closing `>`.
    const nameAt = element.length - 1 - attrs.length + href.at
    return `${element.slice(0, nameAt)}data-unresolved-href${element.slice(nameAt + href.length)}`
  })
}

export function prepareSrcdoc(html: string, allowScripts: boolean): string {
  const head = SRCDOC_BASE + (allowScripts ? LINK_GUARD : '')
  const body = disarmUnresolvableLinks(html)

  const doctype = LEADING_DOCTYPE.exec(body)
  if (!doctype) return head + body

  const end = doctype[0].length
  return body.slice(0, end) + head + body.slice(end)
}
