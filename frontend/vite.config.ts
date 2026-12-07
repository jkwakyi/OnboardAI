import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'

/**
 * The Content Security Policy tag `index.html` is required to carry (ON-79).
 *
 * Matched rather than generated, so the policy that ships is the one a
 * reviewer reads in `index.html` instead of one assembled out of sight here.
 */
const POLICY_TAG = /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/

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
 * What `vite dev` needs on top of the policy that ships, and nothing more.
 *
 * The dev server serves every stylesheet as an inline `<style>` element so
 * it can hot-replace them, and injects an inline React Refresh preamble
 * before anything else in the page. Under the shipped policy that is a dev
 * page with no styles on it at all - which is how this was found, by
 * loading it.
 *
 * So dev gets the same policy with those two holes in it, rather than no
 * policy: a stylesheet, script or API call added from somewhere the shipped
 * policy does not allow still fails on the developer's own machine instead
 * of after a build. The holes are exactly Vite's and are listed here so the
 * difference between the two policies is one short list.
 */
const DEV_SERVER_ALLOWANCES: Record<string, string[]> = {
  'script-src': ["'unsafe-inline'", "'unsafe-eval'"],
  'style-src': ["'unsafe-inline'"],
  // When the dev server restarts, the client polls for it to come back from
  // a SharedWorker it builds out of a blob. Blocked, the page stops
  // reloading itself after every config change. The app ships no worker of
  // its own, so this directive exists in the dev policy only.
  'worker-src': ["'self'", 'blob:'],
}

/** The origin of the API, or null when the page's own origin serves it. */
function apiOrigin(apiBaseUrl: string | undefined): string | null {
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
 * The policy `index.html` carries, or a thrown error.
 *
 * Throwing fails `vite build`, which is what stops the policy disappearing
 * unnoticed: CI builds the frontend on every push, so a deleted tag is a red
 * build rather than a page that quietly allows everything.
 */
function readPolicy(html: string): string {
  const tag = POLICY_TAG.exec(html)
  if (tag === null) {
    throw new Error(
      'index.html carries no Content Security Policy: the ' +
        '<meta http-equiv="Content-Security-Policy" content="..." /> tag is missing or ' +
        'was reformatted. Put it back (ON-79) rather than building without it.',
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

/** Rewrite one directive's source list, leaving the rest of the policy be. */
function withDirective(html: string, directive: string, sources: string): string {
  return html.replace(POLICY_TAG, (tag) =>
    tag.replace(new RegExp(`${directive} [^;"]+`), () => `${directive} ${sources}`),
  )
}

/** Point `connect-src` at the API this build was given. */
function withApiOrigin(html: string, apiBaseUrl: string | undefined): string {
  readPolicy(html)

  const origin = apiOrigin(apiBaseUrl)
  if (origin === null) {
    return html
  }

  return withDirective(html, 'connect-src', `'self' ${origin}`)
}

/** The same policy with the holes `vite dev` needs, and no others. */
function withDevServerAllowances(html: string): string {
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
    sourcesByDirective.set(name, [...(sourcesByDirective.get(name) ?? []), ...allowances])
  }

  const relaxed = [...sourcesByDirective]
    .map(([name, sources]) => `${name} ${sources.join(' ')}`)
    .join('; ')

  return html.replace(
    POLICY_TAG,
    () => `<meta http-equiv="Content-Security-Policy" content="${relaxed}" />`,
  )
}

/** Keeps the policy in the served page honest, built or hot-reloading. */
function contentSecurityPolicy(): Plugin {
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
      handler: (html) =>
        devServer ? withDevServerAllowances(html) : withApiOrigin(html, apiBaseUrl),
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
  },
})
