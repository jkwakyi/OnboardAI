/**
 * The shell itself (ON-65): the frame, and getting around it by keyboard.
 *
 * The keyboard assertions are the substance. A skip link that is present
 * but points at nothing, or an active link that is coloured but carries no
 * `aria-current`, both look completely correct in a screenshot.
 *
 * **`fetch` is stubbed here even though no test in this file asserts
 * anything about a request.** The shell's job is to put pages on screen,
 * and two of those pages read a list the moment they mount: the HR Inbox
 * reads `GET /api/escalations` (ON-21) and the Admin Upload Page reads
 * `GET /api/documents` (ON-16). Unstubbed, those go to whatever is
 * listening on 127.0.0.1:8000 - and a backend that is running refuses a
 * test token with a 401, which the API client turns into a sign-out,
 * because a 401 means the session is over wherever it arrives from. So
 * the session went away underneath the test. The redirect to the login
 * page is applied in an effect, so the render in between has no shell in
 * it at all, and `follows a link in the rail` then failed against an
 * empty document.
 *
 * Measured rather than reasoned about: 5 failures in 8 runs without the
 * stub, 0 in 10 with it, and the probe that settled the cause read back
 * `sessionStorage` mid-test and found the token already cleared. The
 * stub is what makes this file about the shell again instead of about
 * what happens to be running on this machine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { screen } from '@testing-library/react'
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
    for (let press = 0; press < 6; press += 1) {
      await userEvent.tab()
      const focused = document.activeElement
      if (focused !== null && focused.textContent !== null) {
        reached.push(focused.textContent.trim())
      }
    }

    expect(reached).toContain('Upload a document')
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
    for (const title of ['HR Inbox', 'Chat']) {
      expect(screen.getByRole('link', { name: title })).not.toHaveAttribute('aria-current')
    }

    await userEvent.click(screen.getByRole('link', { name: 'Chat' }))

    expect(screen.getByRole('link', { name: 'Chat' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(screen.getByRole('link', { name: 'Documents' })).not.toHaveAttribute(
      'aria-current',
    )
  })
})

describe('navigating', () => {
  it('follows a link in the rail', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('link', { name: 'HR Inbox' }))

    expect(screen.getByRole('heading', { level: 1, name: 'HR Inbox' })).toBeInTheDocument()
  })

  it('follows the quick action', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('button', { name: 'Upload a document' }))

    expect(screen.getByRole('heading', { level: 1, name: 'Documents' })).toBeInTheDocument()
  })

  it('signs out to the login page', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(screen.queryByRole('navigation', { name: 'Navigation' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
  })
})
