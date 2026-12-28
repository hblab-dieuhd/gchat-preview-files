import type { HtmlFinding } from '../shared/protocol.ts'

/**
 * Turns what the sandbox found in an HTML file into the modal's warning bar, or
 * into no bar at all.
 *
 * No wording here may call a file safe or checked-clean. A clean scan means only
 * that nothing was found, and the scanner cannot see a form drawn as a picture.
 * The line says what is in the file, and an empty result says nothing.
 *
 * The findings are codes rather than strings, so nothing from the file can reach
 * this bar. An unrecognised code is dropped.
 */

export type BannerLevel = 'notice' | 'caution' | 'danger'

export interface Banner {
  level: BannerLevel
  text: string
}

const LEVELS: Record<HtmlFinding, BannerLevel> = {
  obfuscated: 'danger',
  redirect: 'danger',
  password: 'caution',
  login: 'caution',
  embedded: 'caution',
  unchecked: 'caution',
  scripts: 'notice',
  'script-built': 'notice',
  inputs: 'notice',
  remote: 'notice',
}

/** In the order they are read, most serious first. */
const ORDER: HtmlFinding[] = [
  'obfuscated',
  'redirect',
  'unchecked',
  'password',
  'login',
  'embedded',
  'scripts',
  'script-built',
  'inputs',
  'remote',
]

function sentence(finding: HtmlFinding, scriptsOn: boolean): string {
  switch (finding) {
    case 'obfuscated':
      return scriptsOn
        ? 'This file’s scripts look deliberately disguised, and they are running. Turn them off unless you trust where it came from.'
        : 'This file’s scripts look deliberately disguised. Leave them off unless you trust where it came from.'
    case 'redirect':
      return 'This file tries to send you to another page as soon as it opens.'
    case 'unchecked':
      return 'This file could not be checked. Treat it as untrusted and never type a password into it.'
    case 'password':
      return 'This file has a password field. Don’t type a password into it.'
    case 'login':
      return 'This file looks like a sign-in page. Don’t type a password into it.'
    case 'embedded':
      return 'This file embeds another document, which was not checked.'
    case 'scripts':
      return scriptsOn
        ? 'Its scripts are running, cut off from the internet and your Google account.'
        : 'This file contains scripts. They are off.'
    case 'script-built':
      return 'This file builds its page with scripts, which are off, so it will look mostly empty until you click Enable scripts.'
    case 'inputs':
      return 'It has input fields. Nothing typed here can leave this preview.'
    case 'remote':
      return 'Images, styles or scripts it links to on the internet were not loaded.'
  }
}

export function bannerFor(findings: readonly HtmlFinding[], scriptsOn: boolean): Banner | null {
  const present = ORDER.filter((finding) => findings.includes(finding))
  const worst = present[0]
  if (worst === undefined) return null

  const lines = present.filter((f) => {
    // `obfuscated` says everything the plain script line would, and a disguised
    // script must never get the line that ends in "click Enable scripts".
    if (present.includes('obfuscated')) return f !== 'scripts' && f !== 'script-built'
    // `script-built` replaces the plain line while scripts are off. Once they are
    // on, the page has been built and the plain "running" line is the true one.
    if (f === 'script-built') return !scriptsOn
    if (f === 'scripts' && present.includes('script-built')) return scriptsOn
    return true
  })

  return {
    level: LEVELS[worst],
    text: lines.map((finding) => sentence(finding, scriptsOn)).join(' '),
  }
}
