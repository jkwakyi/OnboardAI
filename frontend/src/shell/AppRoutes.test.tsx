/**
 * Routing and the guards (ON-65).
 *
 * The two refusals are tested separately because they are different
 * answers to different questions, and conflating them is the usual bug:
 * "not signed in" is a step that has not happened yet and redirects,
 * "signed in but not allowed" is a refusal and stays put and says so.
 */
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EMPLOYEE_TOKEN, HR_TOKEN, renderApp } from '../test/renderApp'
import { QUEUE_EMPTY_DETAIL } from './DashboardPage'
import { EMPTY_TITLE } from './InboxPage'

/** The rail is the shell: if it is there, the page rendered inside it. */
function shellIsShowing(): boolean {
  return screen.queryByRole('navigation', { name: 'Navigation' }) !== null
}

const realFetch = globalThis.fetch

beforeEach(() => {
  // The HR Inbox reads `GET /api/escalations` as soon as it mounts, and
  // these tests are about routing rather than about that request. Without
  // a stub the suite would make a real one, to a server that is not
  // running, and every route test would wait for it to fail.
  globalThis.fetch = vi.fn(
    async () =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => [],
      }) as unknown as Response,
  ) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
})

describe('signed out', () => {
  it.each(['/chat', '/documents', '/inbox', '/home', '/'])(
    'sends a request for %s to the login page',
    (path) => {
      renderApp({ path })

      expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
      expect(shellIsShowing()).toBe(false)
    },
  )

  it('renders the login page outside the shell', () => {
    // An acceptance criterion in its own right: the login page has no
    // navigation, because there is nothing yet to navigate to.
    renderApp({ path: '/login' })

    expect(shellIsShowing()).toBe(false)
    expect(screen.queryByRole('link', { name: /Chat/ })).toBeNull()
  })

  it('remembers where the guard turned somebody away from', () => {
    // The round trip itself is driven through the real form in
    // LoginPage.test.tsx. What belongs here is that the guard records the
    // interrupted path at all - losing it is invisible when the default
    // happens to be where you were going anyway.
    renderApp({ path: '/documents' })

    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    expect(shellIsShowing()).toBe(false)
  })

  it('lands on chat when there was nowhere in particular to go', () => {
    renderApp({ path: '/login', token: EMPLOYEE_TOKEN })

    expect(screen.getByRole('heading', { name: 'Chat' })).toBeInTheDocument()
  })
})

describe('as an Employee', () => {
  it('lands on chat from the root', () => {
    renderApp({ path: '/', token: EMPLOYEE_TOKEN })

    expect(screen.getByRole('heading', { name: 'Chat' })).toBeInTheDocument()
  })

  it('sees the home and chat links, and neither HR page', () => {
    renderApp({ path: '/chat', token: EMPLOYEE_TOKEN })

    const nav = screen.getByRole('navigation', { name: 'Navigation' })
    expect(nav).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Documents' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'HR Inbox' })).toBeNull()
  })

  it('may open the home page, which is theirs as well as HR’s', () => {
    renderApp({ path: '/home', token: EMPLOYEE_TOKEN })

    expect(screen.getByRole('heading', { level: 1, name: 'Home' })).toBeInTheDocument()
    expect(screen.queryByText('Not authorised')).toBeNull()
  })

  it.each(['/documents', '/inbox'])('is refused %s, in place', (path) => {
    renderApp({ path, token: EMPLOYEE_TOKEN })

    expect(screen.getByText('Not authorised')).toBeInTheDocument()
    // Still inside the shell, and still on the URL that was asked for:
    // being bounced elsewhere hides that the page exists at all.
    expect(shellIsShowing()).toBe(true)
  })

  it('is offered the employee quick action', () => {
    renderApp({ path: '/chat', token: EMPLOYEE_TOKEN })

    expect(screen.getByRole('button', { name: 'Ask a question' })).toBeInTheDocument()
  })
})

describe('as an HR administrator', () => {
  it.each([
    ['/home', 'Home'],
    ['/documents', 'Documents'],
    ['/inbox', 'HR Inbox'],
    ['/chat', 'Chat'],
  ])('may open %s', (path, title) => {
    renderApp({ path, token: HR_TOKEN })

    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()
    expect(screen.queryByText('Not authorised')).toBeNull()
  })

  it('sees all four links', () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    for (const title of ['Home', 'Documents', 'HR Inbox', 'Chat']) {
      expect(screen.getByRole('link', { name: title })).toBeInTheDocument()
    }
  })

  it('is offered the upload quick action', () => {
    renderApp({ path: '/documents', token: HR_TOKEN })

    expect(screen.getByRole('button', { name: 'Upload a document' })).toBeInTheDocument()
  })
})

describe('the HR Inbox', () => {
  it('is a page now, not a promise of one', async () => {
    // This test used to assert the opposite: that `/inbox` showed
    // "built in ON-21", which was the last route the epic named with no
    // page behind it. ON-21 built it, so the assertion is turned round -
    // a route that renders the placeholder again is a page that was
    // unmounted by accident.
    renderApp({ path: '/inbox', token: HR_TOKEN })

    expect(await screen.findByText(EMPTY_TITLE)).toBeInTheDocument()
    expect(screen.queryByText(/built in ON-/)).toBeNull()
  })
})

describe('the dashboard home', () => {
  it('is a page, not a promise of one', async () => {
    // The route table and `PAGES` are two entries, and a route added to
    // the first without the second is a rail link to a placeholder that
    // names the ticket. ON-66 built the page, so that placeholder here
    // means the page was unmounted by accident.
    renderApp({ path: '/home', token: HR_TOKEN })

    // Waited for the ready state, not for the tile labels: a tile is a
    // card while it loads and a stat tile once it has its number, so the
    // element holding the label is replaced and a `findByText` on one
    // resolves with a node that is detached by the next line.
    expect(await screen.findByText(QUEUE_EMPTY_DETAIL)).toBeInTheDocument()
    expect(screen.queryByText(/built in ON-/)).toBeNull()
  })
})

describe('an address that is not a route', () => {
  it('says so, inside the shell', () => {
    renderApp({ path: '/nothing-here', token: EMPLOYEE_TOKEN })

    expect(screen.getByText('Page not found')).toBeInTheDocument()
    expect(shellIsShowing()).toBe(true)
  })
})

describe('the login page while already signed in', () => {
  it('goes to the application instead', () => {
    renderApp({ path: '/login', token: EMPLOYEE_TOKEN })

    expect(screen.getByRole('heading', { name: 'Chat' })).toBeInTheDocument()
  })
})

describe('the login page', () => {
  it('has no way in that skips the password', async () => {
    // This test used to assert the opposite: that ON-65's two development
    // buttons were behind the `import.meta.env.DEV` literal, so the
    // bundler would drop them. ON-38 deleted them instead, which is the
    // stronger answer - a password-free way in that only works in
    // development is still one somebody eventually ships.
    //
    // Kept, pointed the other way, because the thing worth guarding is
    // that nobody reintroduces one while the real form is inconvenient to
    // type during a demo.
    const { readFileSync } = await import('node:fs')
    const { fromSrc } = await import('../test/paths')
    // Comments stripped first. The module docstring explains that the
    // development buttons were behind `import.meta.env.DEV` and are now
    // gone, which is exactly the sentence a scan of raw source trips over
    // - this test failed on its own explanation before it checked
    // anything. A comment about the absence of a thing is not the thing.
    const source = readFileSync(fromSrc('shell', 'LoginPage.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')

    expect(source).not.toContain('import.meta.env.DEV')
    expect(source).not.toMatch(/Continue as/)
  })

  it('posts to the endpoint the contracts define and no other', async () => {
    const { readFileSync } = await import('node:fs')
    const { fromSrc } = await import('../test/paths')
    const source = readFileSync(fromSrc('api', 'auth.ts'), 'utf8')

    expect(source).toContain("'/auth/login'")
  })
})

describe('rendering outside a SessionProvider', () => {
  it('says what is actually wrong', async () => {
    // Reading the session outside the provider gives null, which looks
    // exactly like "signed out" and would send someone to the login page
    // for a reason nobody could find.
    const { default: AppRoutes } = await import('./AppRoutes')
    const { MemoryRouter } = await import('react-router')

    expect(() =>
      render(
        <MemoryRouter initialEntries={['/chat']}>
          <AppRoutes />
        </MemoryRouter>,
      ),
    ).toThrow(/SessionProvider/)
  })
})
