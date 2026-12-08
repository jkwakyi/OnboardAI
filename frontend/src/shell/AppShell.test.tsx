/**
 * The shell itself (ON-65): the frame, and getting around it by keyboard.
 *
 * The keyboard assertions are the substance. A skip link that is present
 * but points at nothing, or an active link that is coloured but carries no
 * `aria-current`, both look completely correct in a screenshot.
 *
 * **`fetch` is stubbed here even though no test in this file asserts
 * anything about a request.** The shell's job is to put pages on screen,
 * and three of those pages read a list the moment they mount: the HR
 * Inbox reads `GET /api/escalations` (ON-21), the Admin Upload Page reads
 * `GET /api/documents` (ON-16), and the dashboard home reads both
 * (ON-66). Unstubbed, those go to whatever is listening on
 * 127.0.0.1:8000, so the file would be partly about what happens to be
 * running on this machine. That is reason enough for the stub, and it is
 * the only claim made for it here.
 *
 * **It is not why this file used to flake, and the difference cost a
 * review round.** An earlier version of this comment said the cause was
 * a live backend answering a test token with a 401, which the API client
 * turns into a sign-out, and quoted 5 failures in 8 runs without the stub
 * against 0 in 10 with it. The stub went in and the file still failed
 * about half its runs; a reviewer instrumented it and found no request
 * had been made at all, the session intact, and the heading still the
 * previous page's. On `main`, with no stub and no backend involvement,
 * 4 of 8 runs fail the same way.
 *
 * The real cause is a navigation race. `await userEvent.click(...)`
 * resolves when React has flushed the click, but react-router applies the
 * route change inside a transition, so an assertion on the next line can
 * run against the render from before the navigation. Every assertion that
 * follows a navigation in this file now waits for it. Three did not, and
 * those three were the ones that failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { CONTENT_ID } from './AppShell'
import { EMPLOYEE_TOKEN, HR_TOKEN, renderApp } from '../test/renderApp'

/** What a page reads on mount, and what an empty one looks like. */
const ON_MOUNT: Record<string, unknown> = {
  '/api/documents': [],
  '/api/escalations': [],
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      const path = new URL(String(url), 'http://localhost').pathname
      const onMount = Object.entries(ON_MOUNT).find(([known]) => path.endsWith(known))
      // A 501 naming the path rather than a quiet empty answer: a request
      // this file did not expect is then visible as itself, instead of
      // being the thing that makes some later assertion fail.
      return new Response(
        JSON.stringify(onMount?.[1] ?? { detail: `No stub for ${init?.method ?? 'GET'} ${path}` }),
        {
          status: onMount === undefined ? 501 : 200,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the shell', () => {
  it('names the page in the top bar', () => {
    renderApp({ path: '/inbox', token: HR_TOKEN })

    expect(screen.getByRole('heading', { level: 1, name: 'HR Inbox' })).toBeInTheDocument()
  })

  it('says which role is signed in', () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    const chip = screen.getByText('Signed in as', { exact: false }).closest('p')

    expect(chip).toHaveTextContent('Signed in as HR administrator')
  })

  it('shows who is signed in, by name', () => {
    renderApp({ path: '/chat', token: EMPLOYEE_TOKEN })

    expect(screen.getByText('Ada Employee')).toBeInTheDocument()
  })

  it('shows the application name as plain text, with no image', () => {
    // Epic ON-62: no product branding, the app name is plain text.
    const { container } = renderApp({ path: '/chat', token: EMPLOYEE_TOKEN })

    expect(screen.getByText('OnboardAI')).toBeInTheDocument()
    expect(container.querySelectorAll('img')).toHaveLength(0)
  })
})

describe('the keyboard', () => {
  it('reaches the skip link first', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.tab()

    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveFocus()
  })

  it('points the skip link at something that can take focus', async () => {
    // The usual failure: an anchor to a non-focusable target scrolls the
    // page and leaves the keyboard in the navigation, so the link appears
    // to do nothing at all.
    renderApp({ path: '/chat', token: HR_TOKEN })

    const skip = screen.getByRole('link', { name: 'Skip to content' })
    expect(skip).toHaveAttribute('href', `#${CONTENT_ID}`)

    const target = document.getElementById(CONTENT_ID)
    expect(target, 'the skip link points at nothing').not.toBeNull()
    expect(target).toHaveAttribute('tabindex', '-1')
    expect(target?.tagName).toBe('MAIN')
  })

  it('reaches the quick action and every navigation link', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    const reached: string[] = []
    // Seven, not six: the skip link, the quick action, the four rail
    // links an HR administrator has since ON-66 added Home, and Sign out.
    for (let press = 0; press < 7; press += 1) {
      await userEvent.tab()
      const focused = document.activeElement
      if (focused !== null && focused.textContent !== null) {
        reached.push(focused.textContent.trim())
      }
    }

    expect(reached).toContain('Upload a document')
    expect(reached).toContain('Home')
    expect(reached).toContain('Documents')
    expect(reached).toContain('HR Inbox')
    expect(reached).toContain('Chat')
  })

  it('marks the active link, and only the active link', async () => {
    renderApp({ path: '/documents', token: HR_TOKEN })

    expect(screen.getByRole('link', { name: 'Documents' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    for (const title of ['Home', 'HR Inbox', 'Chat']) {
      expect(screen.getByRole('link', { name: title })).not.toHaveAttribute('aria-current')
    }

    await userEvent.click(screen.getByRole('link', { name: 'Chat' }))

    // Waited for, not asserted straight away. `userEvent.click` resolves
    // once React has flushed the click, but react-router applies the route
    // change inside a transition - so the very next line can run against
    // the render from before the navigation. That is what made this file
    // fail roughly half its runs.
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Chat' })).toHaveAttribute(
        'aria-current',
        'page',
      )
    })
    expect(screen.getByRole('link', { name: 'Documents' })).not.toHaveAttribute(
      'aria-current',
    )
  })
})

describe('navigating', () => {
  it('follows a link in the rail', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('link', { name: 'HR Inbox' }))

    // `findBy`, not `getBy`: the route change lands in a transition after
    // the click resolves. See the note in "marks the active link".
    expect(
      await screen.findByRole('heading', { level: 1, name: 'HR Inbox' }),
    ).toBeInTheDocument()
  })

  it('follows the Home link to the dashboard', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('link', { name: 'Home' }))

    // `findBy`, like every other assertion after a click in this file.
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Home' }),
    ).toBeInTheDocument()
  })

  it('follows the quick action', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('button', { name: 'Upload a document' }))

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Documents' }),
    ).toBeInTheDocument()
  })

  it('signs out to the login page', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    // Waited for, like every other assertion after a click in this file.
    // Signing out clears the session and the redirect to the login page is
    // applied in an effect, so the render straight after the click can
    // still be the shell. Asserting the login page has arrived first is
    // also what makes the `queryByRole` below meaningful: a "navigation is
    // gone" check that runs too early passes for the wrong reason.
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Navigation' })).toBeNull()
  })
})
