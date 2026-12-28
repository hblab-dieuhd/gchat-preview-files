import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LINK_GUARD,
  SRCDOC_BASE,
  disarmUnresolvableLinks,
  prepareSrcdoc,
  resolvesAgainstBase,
} from './srcdoc-base.ts'

test('the base goes after the doctype, never ahead of it, so standards mode survives', () => {
  assert.equal(
    prepareSrcdoc('<!DOCTYPE html><html lang="vi"><body>x</body></html>', false),
    `<!DOCTYPE html>${SRCDOC_BASE}<html lang="vi"><body>x</body></html>`,
  )
})

test('a BOM, whitespace and comments before the doctype are allowed for', () => {
  const html = '\uFEFF\n<!-- generated -->\n<!doctype html>\n<p>x'
  assert.equal(prepareSrcdoc(html, false), `\uFEFF\n<!-- generated -->\n<!doctype html>${SRCDOC_BASE}\n<p>x`)
})

test('a file without a doctype gets the base first, and keeps every byte', () => {
  assert.equal(prepareSrcdoc('<p>hi</p>', false), `${SRCDOC_BASE}<p>hi</p>`)
  assert.equal(prepareSrcdoc('', false), SRCDOC_BASE)
  const html = '<p>see <!doctype html> above</p>'
  assert.equal(prepareSrcdoc(html, false), SRCDOC_BASE + html)
})

test('the guard script goes in only when scripts are on, right after the base', () => {
  assert.ok(!prepareSrcdoc('<p>x', false).includes('<script'))
  assert.equal(prepareSrcdoc('<!doctype html><p>x', true), `<!doctype html>${SRCDOC_BASE}${LINK_GUARD}<p>x`)
})

test('the file’s own base comes second, so it cannot point links back out', () => {
  const out = prepareSrcdoc('<!doctype html><head><base href="https://evil.example/">', false)
  assert.ok(out.indexOf(SRCDOC_BASE) < out.indexOf('evil.example'))
})

test('what resolves against about:srcdoc: fragments and absolute URLs, not paths', () => {
  for (const href of ['#b', '#', 'https://example.com/a', 'mailto:a@b.c', 'data:text/html,x', ' #b ', '&#35;b']) {
    assert.ok(resolvesAgainstBase(href), href)
  }
  for (const href of ['', 'other.html', '../screens/index.html', '/abs/path', '?q=1', '//host/x', 'http://[x', 'a&amp;b']) {
    assert.ok(!resolvesAgainstBase(href), href)
  }
})

test('a link that would crash Chrome loses its href and keeps everything else', () => {
  assert.equal(
    disarmUnresolvableLinks('<a class=x href="../screens/index.html">go</a>'),
    '<a class=x data-unresolved-href="../screens/index.html">go</a>',
  )
  assert.equal(disarmUnresolvableLinks("<AREA HREF='map.html'>"), "<AREA data-unresolved-href='map.html'>")
  assert.equal(disarmUnresolvableLinks('<a href=other.html>x</a>'), '<a data-unresolved-href=other.html>x</a>')
  assert.equal(
    disarmUnresolvableLinks('<svg><a xlink:href="x.svg"><text>t</text></a></svg>'),
    '<svg><a data-unresolved-href="x.svg"><text>t</text></a></svg>',
  )
})

test('links that work are left byte for byte', () => {
  const html = '<a href="#b">b</a><a href="https://example.com/">e</a><a>no href</a><a name=top></a>'
  assert.equal(disarmUnresolvableLinks(html), html)
})

test('only the attribute itself is read, not href= inside another value', () => {
  const html = '<a title="see href=other.html" href="#ok">x</a>'
  assert.equal(disarmUnresolvableLinks(html), html)
  assert.equal(
    disarmUnresolvableLinks('<a data-href="#ok" href="x.html">x</a>'),
    '<a data-href="#ok" data-unresolved-href="x.html">x</a>',
  )
})

test('text that only looks like a link is not rewritten', () => {
  const html = [
    '<!-- <a href="x.html"> -->',
    '<script>const s = \'<a href="x.html">\'</script>',
    '<style>/* <a href="x.html"> */</style>',
    '<textarea><a href="x.html"></textarea>',
    '<title><a href="x.html"></title>',
    '<abbr href="x.html">abbr is not a link</abbr>',
  ].join('')
  assert.equal(disarmUnresolvableLinks(html), html)
})

test('a quoted > inside the tag does not end it early', () => {
  assert.equal(
    disarmUnresolvableLinks('<a title="a>b" href="x.html">x</a>'),
    '<a title="a>b" data-unresolved-href="x.html">x</a>',
  )
})
