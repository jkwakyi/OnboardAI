/**
 * The Content Security Policy the page actually serves (ON-79).
 *
 * The policy is written in `index.html` but produced by `vite.config.ts`,
 * so what is asserted here is the output of the real plugin - the same
 * function `defineConfig` registers - and not the source of the page.
 *
 * That distinction is the reason this file exists. The first version of
 * ON-79 checked the policy by running a regular expression over the text of
 * `index.html`, which cannot tell a live `<meta>` element from one somebody
 * commented out; a build copies comments through, so the check passed on a
 * page that shipped no policy at all. Here the emitted page is parsed as
 * HTML and the policy read off the element, which is the thing a browser
 * enforces.
 *
 * `build()` runs with `write: false`, so none of this touches `dist/`.
 */
import { readFileSync } from 'node:fs'

import { build } from 'vite'
import type { ResolvedConfig } from 'vite'
import { describe, expect, it } from 'vitest'

import { fromSrc } from './test/paths'
import {
  apiOrigin,
  contentSecurityPolicy,
  readPolicy,
  withApiOrigin,
  withDevServerAllowances,
  withDirective,
} from '../vite.config'

// `import.meta.url` is not a file URL under the jsdom environment, so the
// frontend package is reached the way the other file-reading tests reach it.
const FRONTEND = fromSrc('..')
const INDEX_HTML = readFileSync(fromSrc('../index.html'), 'utf8')

/** The policy tag as `index.html` carries it today. */
const LIVE_TAG = /<meta http-equiv="Content-Security-Policy"[^>]*>/.exec(INDEX_HTML)?.[0] ?? ''

/** An API somewhere other than the origin `index.html` names. */
const API = 'http://127.0.0.1:9001'

/**
 * Every Content Security Policy the page carries as a live element.
 *
 * Parsed, not matched: a browser reads elements, and this is the one way to
 * tell the tag from the same text inside a comment. The test environment is
 * jsdom, so `DOMParser` is the parser a page would get.
 */
function policyElements(html: string): string[] {
  const page = new DOMParser().parseFromString(html, 'text/html')
  return [...page.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')].map(
    (meta) => meta.getAttribute('content') ?? '',
  )
}

/** The one policy the page carries, or a failure saying how many it has. */
function servedPolicy(html: string): string {
  const policies = policyElements(html)
  expect(policies).toHaveLength(1)
  return policies[0]
}

/**
 * The page the plugin serves for one command, driven through its own hooks.
 *
 * `configResolved` is how the plugin learns the API base URL and whether
 * this is a dev server, so calling it is what makes the two paths differ.
 */
function servedBy(
  command: 'build' | 'serve',
  apiBaseUrl: string | undefined,
  html: string = INDEX_HTML,
): string {
  const plugin = contentSecurityPolicy()
  const configResolved = plugin.configResolved as unknown as (config: ResolvedConfig) => void
  configResolved({ command, env: { VITE_API_BASE_URL: apiBaseUrl } } as unknown as ResolvedConfig)

  const transform = plugin.transformIndexHtml as unknown as {
    handler: (html: string) => string
  }
  return transform.handler(html)
}

/**
 * `index.html` as `vite build` emits it, without writing anything.
 *
 * `apiBaseUrl` is put into the environment the build reads, and removed
 * again afterwards. `envFile: false` alone does NOT isolate this: it stops
 * Vite reading the `.env` file, but Vite still folds `VITE_`-prefixed
 * entries of `process.env` into `config.env`, which is where the plugin
 * reads the origin from. Without setting it here the test was decided by
 * whatever `VITE_API_BASE_URL` the machine happened to have, and passed
 * only because this repository's `.env` names the same origin that
 * `index.html` hardcodes.
 */
async function builtPage(apiBaseUrl?: string): Promise<string> {
  const before = process.env.VITE_API_BASE_URL
  if (apiBaseUrl === undefined) {
    delete process.env.VITE_API_BASE_URL
  } else {
    process.env.VITE_API_BASE_URL = apiBaseUrl
  }
  try {
    return await emitIndexHtml()
  } finally {
    if (before === undefined) {
      delete process.env.VITE_API_BASE_URL
    } else {
      process.env.VITE_API_BASE_URL = before
    }
  }
}

async function emitIndexHtml(): Promise<string> {
  const output = await build({
    root: FRONTEND,
    envFile: false,
    logLevel: 'silent',
    build: { write: false },
  })

  const bundles = (Array.isArray(output) ? output : [output]) as {
    output?: { fileName: string; source?: unknown }[]
  }[]
  const page = bundles
    .flatMap((bundle) => bundle.output ?? [])
    .find((file) => file.fileName === 'index.html')

  if (page === undefined || typeof page.source !== 'string') {
    throw new Error('vite build emitted no index.html')
  }
  return page.source
}

// --- what the build ships ----------------------------------------------

describe('the page vite build emits', () => {
  it('carries the policy as an element rather than as prose', async () => {
    const policy = servedPolicy(await builtPage())

    expect(policy).toContain("default-src 'none'")
    expect(policy).toContain("script-src 'self'")
    expect(policy).toContain("object-src 'none'")
    // The holes the dev server is given are the ones that would matter
    // most here, so the built page is checked for their absence.
    expect(policy).not.toContain('unsafe-inline')
    expect(policy).not.toContain('unsafe-eval')
    expect(policy).not.toContain('worker-src')
    // A bare * as a source expression. 'none' and 'self' are quoted, so a
    // lone asterisk between separators is a wildcard and nothing else.
    expect(policy).not.toMatch(/[ ;]\*([ ;]|$)/)
  }, 120_000)

  it('keeps the API origin index.html names when no build env overrides it', async () => {
    expect(servedPolicy(await builtPage())).toContain("connect-src 'self' http://localhost:8000")
  }, 120_000)

  it('rewrites connect-src to the configured API origin', async () => {
    // The one assertion here that only the plugin can satisfy, and the
    // reason it is worth a 120-second build: every other check in this
    // file passes on index.html's own static text, so taking
    // `contentSecurityPolicy()` out of the plugins array left the whole
    // suite green. The origin below is deliberately not the one
    // index.html hardcodes, so the rewrite has to have happened.
    const policy = servedPolicy(await builtPage('http://api.example:9443/api'))

    expect(policy).toContain("connect-src 'self' http://api.example:9443")
    expect(policy).not.toContain('http://localhost:8000')
  }, 120_000)
})

// --- the API origin ----------------------------------------------------

describe('the configured API origin', () => {
  it('reaches connect-src in a build', () => {
    expect(servedPolicy(servedBy('build', `${API}/api`))).toContain(`connect-src 'self' ${API}`)
  })

  it('reaches connect-src under the dev server too', () => {
    // The dev path ignored VITE_API_BASE_URL entirely until this test:
    // a backend on any other port was blocked by the dev page's own policy,
    // in the one mode where somebody is most likely to be debugging it.
    expect(servedPolicy(servedBy('serve', `${API}/api`))).toContain(`connect-src 'self' ${API}`)
  })

  it('is left out when the API answers on the page own origin', () => {
    // A relative base URL - '/api' behind a reverse proxy - is already
    // covered by 'self', so there is nothing to add and nothing to change.
    expect(apiOrigin('/api')).toBeNull()
    expect(apiOrigin(undefined)).toBeNull()
    expect(apiOrigin('')).toBeNull()
    expect(servedBy('build', '/api')).toBe(INDEX_HTML)
  })

  it('is the origin of the base URL, not the whole of it', () => {
    expect(apiOrigin(`${API}/api/v1?x=1`)).toBe(API)
  })

  it('replaces connect-src rather than adding a second one', () => {
    // A repeated directive is ignored by the browser, so an appended
    // connect-src would read as a change and have no effect.
    const policy = servedPolicy(withApiOrigin(INDEX_HTML, `${API}/api`))

    expect(policy.match(/connect-src/g)).toHaveLength(1)
    expect(policy).not.toContain('http://localhost:8000')
    // Nothing but connect-src moved.
    expect(policy).toBe(servedPolicy(INDEX_HTML).replace('http://localhost:8000', API))
  })

  it('rewrites the live tag and leaves a commented-out one alone', () => {
    const both = INDEX_HTML.replace(LIVE_TAG, `<!-- ${LIVE_TAG} -->\n    ${LIVE_TAG}`)

    const rewritten = withDirective(both, 'connect-src', `'self' ${API}`)

    expect(servedPolicy(rewritten)).toBe(
      servedPolicy(INDEX_HTML).replace('http://localhost:8000', API),
    )
    expect(rewritten).toContain(`<!-- ${LIVE_TAG} -->`)
  })
})

// --- the dev server's holes --------------------------------------------

describe('the dev server allowances', () => {
  it('open inline script, inline style and a blob worker in dev', () => {
    const policy = servedPolicy(servedBy('serve', undefined))

    expect(policy).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
    expect(policy).toContain("style-src 'self' 'unsafe-inline'")
    expect(policy).toContain("worker-src 'self' blob:")
  })

  it('appear in dev and nowhere else', () => {
    const policy = servedPolicy(servedBy('build', undefined))

    expect(policy).not.toContain('unsafe')
    expect(policy).not.toContain('worker-src')
    expect(policy).not.toContain('blob:')
  })

  it('leave the rest of the shipped policy as it is', () => {
    const policy = servedPolicy(servedBy('serve', undefined))

    for (const directive of [
      "default-src 'none'",
      "img-src 'self'",
      "font-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ]) {
      expect(policy).toContain(directive)
    }
  })

  it('do not repeat a source the policy already allows', () => {
    const already = withDirective(INDEX_HTML, 'style-src', "'self' 'unsafe-inline'")

    expect(servedPolicy(withDevServerAllowances(already))).toContain(
      "style-src 'self' 'unsafe-inline';",
    )
  })
})

// --- a policy that is not really there ---------------------------------

describe('a policy that is only text', () => {
  it('is what a commented-out tag is, and it fails the build', () => {
    const commentedOut = INDEX_HTML.replace(LIVE_TAG, `<!-- ${LIVE_TAG} -->`)

    // The text is all still in the page: this is exactly what defeated the
    // first version of this check.
    expect(commentedOut).toContain("default-src 'none'")
    expect(policyElements(commentedOut)).toEqual([])
    expect(() => readPolicy(commentedOut)).toThrow(/commented out/)
    expect(() => servedBy('build', undefined, commentedOut)).toThrow(
      /no Content Security Policy/,
    )
    expect(() => servedBy('serve', undefined, commentedOut)).toThrow(
      /no Content Security Policy/,
    )
  })

  it('is what a deleted tag is, and it fails the build', () => {
    const deleted = INDEX_HTML.replace(LIVE_TAG, '')

    expect(policyElements(deleted)).toEqual([])
    expect(() => servedBy('build', undefined, deleted)).toThrow(/no Content Security Policy/)
    expect(() => servedBy('serve', undefined, deleted)).toThrow(/no Content Security Policy/)
  })

  it('is what a policy missing default-src is, and it fails the build', () => {
    // Without default-src everything the policy does not name is allowed
    // again, which is the quiet way this stops defending anything.
    const widened = INDEX_HTML.replace("default-src 'none'; ", '')

    expect(() => readPolicy(widened)).toThrow(/lost default-src/)
    expect(() => servedBy('build', undefined, widened)).toThrow(/lost default-src/)
    expect(() => servedBy('serve', undefined, widened)).toThrow(/lost default-src/)
  })
})
