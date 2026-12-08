import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'

/**
 * The Content Security Policy tag `index.html` is required to carry (ON-79).
 *
 * Matched rather than generated, so the policy that ships is the one a
 * reviewer reads in `index.html` instead of one assembled out of sight here.
 *
 * Everything below it works on the page as text, and the functions are
 * exported for `src/contentSecurityPolicy.test.ts`. Vite reads only the
 * default export at the bottom of this file.
 */
const POLICY_TAG = /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/

/** An HTML comment. `vite build` keeps these in the page it emits. */
const HTML_COMMENT = /<!--[\s\S]*?-->/g

/**
 * Directives the policy may not lose. Not the whole policy - that is
 * `index.html`'s - but the names whose absence would quietly widen it:
 * without `default-src` everything unlisted is allowed again, and without
 * the rest a page can be reframed, rebased or made to post somewhere else.
 */
const REQUIRED_DIRECTIVES = [
  'default-src',
  'script-src',
  'style-src',
  'connect-src',
  'img-src',
  'font-src',
  'base-uri',
  'form-action',
  'object-src',
]

/**
 * What `vite dev` is allowed on top of the policy that ships.
 *
 * Dev gets the same policy with these holes in it, rather than no policy: a
 * stylesheet, script or API call added from somewhere the shipped policy
 * does not allow still fails on the developer's own machine instead of
 * after a build. The difference between the two policies is this one list,
 * and every entry in it is dev-only.
 */
const DEV_SERVER_ALLOWANCES: Record<string, string[]> = {
  // The dev server injects an inline module preamble for React Refresh
  // ahead of everything else in the page, and serves each stylesheet as an
  // inline <style> element so it can hot-replace it. Both are inline, so
  // without these the dev page runs its scripts late and renders unstyled.
  //
  // 'unsafe-eval' is inherited from the first version of this policy and is
  // the one entry here that is not pinned to something observed: neither
  // Vite's dev client bundle nor @vitejs/plugin-react's dist contains an
  // eval() or a new Function(), so it may well be unnecessary. It is left
  // in rather than tightened blind, because the cost of being wrong is a
  // teammate's dev page breaking on a machine this was never loaded on.
  'script-src': ["'unsafe-inline'", "'unsafe-eval'"],
  'style-src': ["'unsafe-inline'"],
  // When the dev server restarts, the client polls for it to come back from
  // a SharedWorker it builds out of a blob. Blocked, the page stops
  // reloading itself after every config change. The app ships no worker of
  // its own, so this directive exists in the dev policy only.
  'worker-src': ["'self'", 'blob:'],
}

/**
 * Apply `rewrite` to the page's live markup, leaving its comments alone.
 *
 * A regular expression cannot tell a tag from a tag somebody commented out,
 * and `vite build` copies comments into the page it emits - so a
 * commented-out policy would be matched here, pass every check below, and
 * ship as prose that constrains nothing. Cutting the comments out of the
 * text first is what makes that difference visible.
 */
function outsideComments(html: string, rewrite: (markup: string) => string): string {
  let rewritten = ''
  let read = 0
  for (const comment of html.matchAll(HTML_COMMENT)) {
    rewritten += rewrite(html.slice(read, comment.index)) + comment[0]
    read = comment.index + comment[0].length
  }
  return rewritten + rewrite(html.slice(read))
}

/** The origin of the API, or null when the page's own origin serves it. */
export function apiOrigin(apiBaseUrl: string | undefined): string | null {
  if (apiBaseUrl === undefined || apiBaseUrl === '') {
    return null
  }
  try {
    return new URL(apiBaseUrl).origin
  } catch {
    // A relative base URL - '/api' behind a reverse proxy - means the API
    // answers on the page's own origin, which 'self' already allows.
    return null
  }
}

/**
 * The policy `index.html` carries as live markup, or a thrown error.
 *
 * Throwing fails `vite build` and `vite dev`, which is what stops the policy
 * disappearing unnoticed: a tag that is deleted, commented out, reformatted
 * or missing a directive is a red build rather than a page that quietly
 * allows everything.
 */
export function readPolicy(html: string): string {
  const tag = POLICY_TAG.exec(html.replace(HTML_COMMENT, ''))
  if (tag === null) {
    throw new Error(
      'index.html carries no Content Security Policy: the ' +
        '<meta http-equiv="Content-Security-Policy" content="..." /> tag is missing, ' +
        'commented out or was reformatted. Put it back (ON-79) rather than ' +
        'building without it.',
    )
  }

  const policy = tag[1]
  const missing = REQUIRED_DIRECTIVES.filter(
    (directive) => !new RegExp(`(^|;\\s*)${directive} `).test(policy),
  )
  if (missing.length > 0) {
    throw new Error(
      `The Content Security Policy in index.html has lost ${missing.join(', ')}. ` +
        'Each one widens the policy by being absent, so the build stops here (ON-79).',
    )
  }

  return policy
}

/**
 * Replace one directive's source list, leaving the rest of the policy be.
 *
 * A replacement, not an addition: a second `connect-src` in the same policy
 * is ignored by the browser, so appending one would read as a change and
 * have no effect.
 */
export function withDirective(html: string, directive: string, sources: string): string {
  return outsideComments(html, (markup) =>
    markup.replace(POLICY_TAG, (tag) =>
      tag.replace(new RegExp(`${directive} [^;"]+`), () => `${directive} ${sources}`),
    ),
  )
}

/** Point `connect-src` at the API this build or dev server was given. */
export function withApiOrigin(html: string, apiBaseUrl: string | undefined): string {
  readPolicy(html)

  const origin = apiOrigin(apiBaseUrl)
  if (origin === null) {
    return html
  }

  return withDirective(html, 'connect-src', `'self' ${origin}`)
}

/** The same policy with the holes `vite dev` needs, and no others. */
export function withDevServerAllowances(html: string): string {
  const sourcesByDirective = new Map<string, string[]>(
    readPolicy(html)
      .split(';')
      .map((directive) => directive.trim())
      .filter((directive) => directive !== '')
      .map((directive) => {
        const [name, ...sources] = directive.split(/\s+/)
        return [name, sources]
      }),
  )

  for (const [name, allowances] of Object.entries(DEV_SERVER_ALLOWANCES)) {
    sourcesByDirective.set(name, [
      ...new Set([...(sourcesByDirective.get(name) ?? []), ...allowances]),
    ])
  }

  const relaxed = [...sourcesByDirective]
    .map(([name, sources]) => `${name} ${sources.join(' ')}`)
    .join('; ')

  return outsideComments(html, (markup) =>
    markup.replace(
      POLICY_TAG,
      () => `<meta http-equiv="Content-Security-Policy" content="${relaxed}" />`,
    ),
  )
}

/** Keeps the policy in the served page honest, built or hot-reloading. */
export function contentSecurityPolicy(): Plugin {
  let apiBaseUrl: string | undefined
  let devServer = false

  return {
    name: 'onboardai:content-security-policy',
    configResolved(config) {
      // Vite has already read the one .env at the repository root by this
      // point, so this is the same value the bundle is built against.
      apiBaseUrl = config.env.VITE_API_BASE_URL
      devServer = config.command === 'serve'
    },
    transformIndexHtml: {
      // After Vite has injected the script and stylesheet tags, so what is
      // checked is the HTML that will actually be served.
      order: 'post',
      handler: (html) => {
        // The API origin is written into both policies. Dev used to keep
        // the origin hardcoded in index.html, so anyone running the backend
        // on another port had their own API blocked by the policy in the
        // one mode where they are most likely to be debugging it.
        const served = withApiOrigin(html, apiBaseUrl)
        return devServer ? withDevServerAllowances(served) : served
      },
    },
  }
}

export default defineConfig({
  plugins: [react(), contentSecurityPolicy()],
  // One .env at the repository root configures both backend and frontend.
  // Vite only exposes VITE_-prefixed variables to client code.
  envDir: '..',
  server: {
    port: 5173,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // Used only when tests run with --coverage, which CI does on every run.
    // The provider is installed by CI (see .github/workflows/ci.yml); to run
    // it locally, install @vitest/coverage-v8 at the same version as vitest.
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'html'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/test/**', 'src/**/*.d.ts', 'src/main.tsx'],
    },
  },
})
