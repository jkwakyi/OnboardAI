/**
 * The login page (ON-38).
 *
 * `fetch` is replaced per test, so what is being checked is the page's
 * behaviour against each thing the Login API can answer: a token, a
 * refusal, an attempt limit, and a backend that is not running.
 *
 * The one that matters most is the last test in the file. A password must
 * not end up anywhere it can be read back.
 *
 * Every test that starts a sign-in awaits the end of it (ON-79). A sign-in
 * that resolves after its own test has finished still stores a token, and
 * whether that write lands before or after the `afterEach` which clears
 * storage is down to scheduling; a token that lands after it leaves the
 * next test rendering as somebody already signed in, which is a login page
 * that never appears.
 *
 * That ordering is read off the code, not measured: this file ran green 19
 * times in a row before the awaits were added and 5 times after, so the
 * leak was never reproduced here. The awaits end each sign-in inside its
 * own test either way, which is why they are here, and nobody should read
 * them as a fault that was caught in the act.
 *
 * **The failure a reviewer did see in this file was a different thing
 * entirely, and it is fixed.** A sign-in lands on a page, and a page
 * makes its own requests: the Documents page reads `GET /api/documents`
 * the moment it mounts. The stub below used to answer *every* request
 * with the login body, so that GET came back as a 200 carrying
 * `{ token: ... }` - which the Documents page then rendered as a list
 * and threw a TypeError on, taking the whole tree down and the heading
 * `finishes the journey the guard interrupted` was looking for with it.
 * No backend was involved, so it would have flaked in CI too. Reproduced
 * here, twice out of two runs, before anything was changed.
 *
 * **What fixes it is `listDocuments` refusing a reply that is not a list
 * (ON-16), not the stub below.** Measured: with the page's check in
 * place and the old one-answer-for-everything stub put back, this file
 * ran green 5 times out of 5. `backendReplying` answers by path anyway,
 * because a stub that hands a page a reply of the wrong shape is a stub
 * that tests the wrong thing, and because an unknown path now comes back
 * as a 501 naming itself - so the next page that reads something on
 * mount shows up here as that request rather than as a heading that
 * mysteriously is not there.
 */
import userEvent from '@testing-library/user-event'
import { screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { renderApp } from '../test/renderApp'
import { makeToken } from '../test/tokens'
import { UNUSABLE_TOKEN_MESSAGE } from './LoginPage'

const EMAIL = 'employee@onboardai.example'
const PASSWORD = 'a development password'

/** What the pages a sign-in lands on read as soon as they mount. */
const ON_MOUNT: Record<string, unknown> = {
  // The Admin Upload Page's list of the knowledge base (ON-16).
  '/api/documents': [],
  // The HR Inbox's list of escalations (ON-21).
  '/api/escalations': [],
}

/**
 * A backend that answers the login request with `body`, and the pages'
 * own requests with what they are for.
 *
 * By path, not with one answer for everything. A stub that answers every
 * request with the login body hands the page a reply of the wrong shape,
 * and a page that renders what it is given then fails somewhere that has
 * nothing to do with signing in. Anything neither the Login API nor a
 * landing page asks for is a 501 naming the path, so a new mount-time
 * request shows up here as itself rather than as a page that reached the
 * network.
 */
function backendReplying(
  body: unknown,
  { status = 200, headers = {} as Record<string, string> } = {},
) {
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    const path = new URL(String(url), 'http://localhost').pathname
    if ((init?.method ?? 'GET') === 'POST' && path.endsWith('/auth/login')) {
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
      })
    }
    const onMount = Object.entries(ON_MOUNT).find(([known]) => path.endsWith(known))
    if (onMount !== undefined) {
      return new Response(JSON.stringify(onMount[1]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ detail: `No stub for ${init?.method ?? 'GET'} ${path}` }), {
      status: 501,
      headers: { 'Content-Type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', fetchImpl)
  return fetchImpl
}

async function signIn(email = EMAIL, password = PASSWORD) {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Email address'), email)
  await user.type(screen.getByLabelText('Password'), password)
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
  return user
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
})

// --- the form ----------------------------------------------------------

describe('the form', () => {
  it('asks for an email address and a password', () => {
    renderApp({ path: '/login' })

    expect(screen.getByLabelText('Email address')).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
  })

  it('hides what is typed in the password field', () => {
    renderApp({ path: '/login' })

    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password')
  })

  it('tells the password manager which field is which', () => {
    // Without autocomplete hints a password manager either does not offer
    // to fill the form or fills the wrong field.
    renderApp({ path: '/login' })

    expect(screen.getByLabelText('Email address')).toHaveAttribute('autocomplete', 'username')
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'current-password')
  })

  it('can be sent from the keyboard, without reaching for the button', async () => {
    // ON-67. It is a real `<form>` with an `onSubmit`, so Enter in a
    // field submits it - the browser's own behaviour and the one
    // everybody expects of a sign-in. A `<div>` with a click handler on
    // a button would look identical in every other test in this file
    // and would do nothing here.
    const fetchImpl = backendReplying({ token: makeToken({ role: 'employee' }) })
    renderApp({ path: '/login' })

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Email address'), EMAIL)
    await user.type(screen.getByLabelText('Password'), `${PASSWORD}{Enter}`)

    await waitFor(() => {
      expect(
        fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/auth/login')),
      ).toHaveLength(1)
    })
    // And it really signed in, rather than merely posting: the sign-in
    // has somewhere to land and a token to store, and leaving that in
    // flight is what the file header warns about.
    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument()
  })

  it('shows a refusal in its own colour, not as another line of body text', async () => {
    // The page has set `login__problem` since ON-38 and the stylesheet
    // had no rule for it, so a refused password was drawn exactly like
    // the tagline above it. `role="alert"` meant it was announced, which
    // is why nothing here noticed.
    backendReplying({ detail: 'Email or password is incorrect.' }, { status: 401 })
    renderApp({ path: '/login' })

    await signIn()

    const problem = await screen.findByRole('alert')
    expect(problem).toHaveClass('login__problem')
    // Asserted against the stylesheet, because jsdom will not resolve a
    // class to a colour: `getComputedStyle` here reports the inline
    // style and the user-agent default, and nothing from a stylesheet
    // the test never loaded.
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { SRC_DIR } = await import('../test/paths')
    const css = readFileSync(join(SRC_DIR, 'shell', 'LoginPage.css'), 'utf8')
    expect(css).toMatch(/\.login__problem\s*\{[^}]*color:\s*var\(--danger\)/)
  })

  it('no longer offers a way in without a password', () => {
    // ON-65 shipped two development buttons behind import.meta.env.DEV.
    // There is a real Auth Service now, so the stub is gone rather than
    // kept alongside - that is what closes TD-18.
    renderApp({ path: '/login' })

    expect(screen.queryByRole('button', { name: /Continue as/ })).toBeNull()
  })
})

// --- signing in --------------------------------------------------------

describe('signing in', () => {
  it('posts the credentials to the Login API', async () => {
    const fetchImpl = backendReplying({ token: makeToken() })
    renderApp({ path: '/login' })

    await signIn()

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    const [url, options] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/api\/auth\/login$/)
    expect(options.method).toBe('POST')
    expect(JSON.parse(options.body as string)).toEqual({ email: EMAIL, password: PASSWORD })
    // The request having been made is not the end of the sign-in: this
    // reply is a usable token, so the page still has a token to store and
    // a page to go to. Awaiting it keeps that work inside this test - see
    // the file header for what is and is not known about it.
    await screen.findByRole('heading', { name: 'Chat' })
  })

  it('lands on the chat page', async () => {
    backendReplying({ token: makeToken({ role: 'employee' }) })
    renderApp({ path: '/login' })

    await signIn()

    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument()
  })

  it('shows the name and role out of the token', async () => {
    backendReplying({
      token: makeToken({ role: 'hr_administrator', fullName: 'Jordan Blake' }),
    })
    renderApp({ path: '/login' })

    await signIn('hr@onboardai.example')

    expect(await screen.findByText('Jordan Blake')).toBeInTheDocument()
    // Twice: the rail says who you are and the top bar chips your role.
    // getByText would fail on the second one, which is how this test found
    // out.
    expect(screen.getAllByText('HR administrator')).toHaveLength(2)
  })

  it('finishes the journey the guard interrupted', async () => {
    // Asked for /documents, was sent to the login page, and should end up
    // at /documents rather than on the default page.
    backendReplying({ token: makeToken({ role: 'hr_administrator' }) })
    renderApp({ path: '/documents' })

    await signIn('hr@onboardai.example')

    expect(await screen.findByRole('heading', { name: 'Documents' })).toBeInTheDocument()
  })

  it('keeps the token so a refresh does not sign you out', async () => {
    // TD-18's complaint, which this closes.
    const token = makeToken()
    backendReplying({ token })
    renderApp({ path: '/login' })

    await signIn()
    await screen.findByRole('heading', { name: 'Chat' })

    expect(window.sessionStorage.getItem('onboardai.token')).toBe(token)
  })
})

// --- when it does not work --------------------------------------------

describe('when signing in does not work', () => {
  it('shows what the backend said about the credentials', async () => {
    backendReplying({ detail: 'The email address or password is incorrect.' }, { status: 401 })
    renderApp({ path: '/login' })

    await signIn(EMAIL, 'the wrong password')

    expect(
      await screen.findByText('The email address or password is incorrect.'),
    ).toBeInTheDocument()
  })

  it('stays on the login page', async () => {
    backendReplying({ detail: 'The email address or password is incorrect.' }, { status: 401 })
    renderApp({ path: '/login' })

    await signIn(EMAIL, 'wrong')

    await screen.findByRole('alert')
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
  })

  it('announces the problem rather than leaving it to be noticed', async () => {
    backendReplying({ detail: 'The email address or password is incorrect.' }, { status: 401 })
    renderApp({ path: '/login' })

    await signIn(EMAIL, 'wrong')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The email address or password is incorrect.',
    )
  })

  it('says to wait when the attempt limit has been reached', async () => {
    backendReplying(
      { detail: 'Too many failed sign-in attempts. Please wait and try again.' },
      { status: 429, headers: { 'Retry-After': '889' } },
    )
    renderApp({ path: '/login' })

    await signIn(EMAIL, 'wrong')

    expect(await screen.findByText(/Too many failed sign-in attempts/)).toBeInTheDocument()
  })

  it('says the server could not be reached when it could not', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    renderApp({ path: '/login' })

    await signIn()

    expect(await screen.findByText(/could not be reached/)).toBeInTheDocument()
  })

  it('does not claim the password was wrong when the token is unreadable', async () => {
    // A 200 with a token this page cannot read. The person did nothing
    // wrong and retrying will not help, so "wrong password" would send
    // them looking in the wrong place.
    backendReplying({ token: 'not-a-token' })
    renderApp({ path: '/login' })

    await signIn()

    expect(await screen.findByText(UNUSABLE_TOKEN_MESSAGE)).toBeInTheDocument()
  })

  it('clears the old problem when trying again', async () => {
    backendReplying({ detail: 'The email address or password is incorrect.' }, { status: 401 })
    renderApp({ path: '/login' })
    const user = await signIn(EMAIL, 'wrong')
    await screen.findByRole('alert')

    backendReplying({ token: makeToken() })
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument()
    // And the old message is gone. Without this the test passed whether
    // or not the problem was cleared, because a successful sign-in
    // navigates away either way - which is how it let a fault through.
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('clears the old problem before the next attempt finishes', async () => {
    // The moment that matters is between submitting and the reply: an
    // error from the previous attempt still on screen reads as a fresh
    // failure of this one.
    backendReplying({ detail: 'The email address or password is incorrect.' }, { status: 401 })
    renderApp({ path: '/login' })
    const user = await signIn(EMAIL, 'wrong')
    await screen.findByRole('alert')

    let release: (value: Response) => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Promise<Response>((resolve) => {
        release = resolve
      })),
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    release(
      new Response(JSON.stringify({ token: makeToken() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    // And the sign-in that releases finishes here, inside the test that
    // started it: resolving the fetch hands the page a usable token, which
    // it stores and then navigates on - see the file header.
    await screen.findByRole('heading', { name: 'Chat' })
  })
})

// --- the password ------------------------------------------------------

describe('the password', () => {
  it('is nowhere it can be read back', async () => {
    // The one test in this file worth failing a release over. A password
    // in storage, or in the URL, is a password somebody else can read.
    backendReplying({ token: makeToken() })
    renderApp({ path: '/login' })

    await signIn()
    await screen.findByRole('heading', { name: 'Chat' })

    const everythingStored = [
      ...Object.values({ ...window.sessionStorage }),
      ...Object.values({ ...window.localStorage }),
      window.location.href,
      document.body.innerHTML,
    ].join(' ')

    expect(everythingStored).not.toContain(PASSWORD)
  })
})
