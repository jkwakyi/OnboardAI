/**
 * The HR Inbox Page (ON-21).
 *
 * These drive the real path. `renderApp` builds a real `SessionProvider`,
 * which builds a real API client, which calls `fetch` — stubbed here, and
 * nothing between the Resolve button and that call is mocked out. A
 * change that stopped the client attaching the token, or stopped the page
 * sending the reply, fails here rather than passing against a stubbed
 * `replyToEscalation`.
 *
 * The ticket's build instruction names seven states, and each one has a
 * test below: loading, empty, list, replying, resolving, error and
 * retry. The resolving one is the one that was missing, and its absence
 * was not theoretical — a reviewer replaced `loading={draft.sending}`
 * with `loading={false}` and 257 tests stayed green.
 *
 * The other two worth the words: a row only reports itself answered once
 * the *server* says so, and a refused reply keeps what was typed. An
 * optimistic page would tell an HR administrator they had answered
 * somebody while the employee went on waiting for a reply nobody saved.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { API_BASE_URL } from '../api'
import type { EscalationDetail } from '../api/escalations'
import { HR_TOKEN, renderApp } from '../test/renderApp'
import {
  EMPTY_TITLE,
  EscalationCard,
  HR_REPLY_LABEL,
  LOADING_LABEL,
  LOAD_FAILED_TITLE,
  REPLY_LABEL,
  RESOLVE_LABEL,
  sentLabel,
  statusPill,
} from './InboxPage'

const SIX_DAYS_AGO = new Date(Date.now() - 6 * 86_400_000).toISOString()

/** What `GET /api/escalations` answers, from the backend's own shape. */
const WAITING: EscalationDetail = {
  id: 31,
  chat_log_id: 13,
  question: 'Am I paid for jury duty?',
  status: 'open',
  hr_reply: null,
  created_at: SIX_DAYS_AGO,
  resolved_at: null,
  employee: { id: 7, full_name: 'Sam Okafor' },
}

const ALSO_WAITING: EscalationDetail = {
  ...WAITING,
  id: 32,
  chat_log_id: 14,
  question: 'Is there a commuter benefit?',
  employee: { id: 9, full_name: 'Alex Rivera' },
}

const ANSWERED: EscalationDetail = {
  ...WAITING,
  id: 20,
  chat_log_id: 9,
  question: 'Is my probation over?',
  status: 'resolved',
  hr_reply: 'Your probation ended on 1 November.',
  resolved_at: new Date().toISOString(),
  employee: { id: 11, full_name: 'Dana Mbeki' },
}

let fetchMock: ReturnType<typeof vi.fn>
const realFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  } as unknown as Response
}

/**
 * Hold the next request open, and hand back the resolver.
 *
 * The next one, not the first: called before the click it holds the
 * PATCH, which is what the resolving state is made of.
 */
function pending(): { resolve: (body: unknown) => void } {
  let release!: (value: Response) => void
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolveWith) => {
        release = resolveWith
      }),
  )
  return { resolve: (body) => release(jsonResponse(body)) }
}

beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse([WAITING]))
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
})

function open() {
  return renderApp({ path: '/inbox', token: HR_TOKEN })
}

/** The request this page made, by method. */
function requests(method: string): [string, RequestInit][] {
  return (fetchMock.mock.calls as unknown as [string, RequestInit][]).filter(
    ([, init]) => init.method === method,
  )
}

/**
 * The escalation cards, in the order they are on the page.
 *
 * Scoped to the content area: the navigation rail has a region of its own
 * ("Quick actions"), and a bare `getAllByRole('region')` counts it.
 */
function cards(): HTMLElement[] {
  return within(screen.getByRole('main')).queryAllByRole('region')
}

function card(name = 'Sam Okafor'): HTMLElement {
  return within(screen.getByRole('main')).getByRole('region', { name })
}

function replyBox(name = 'Sam Okafor'): HTMLElement {
  return screen.getByLabelText(`${REPLY_LABEL} to ${name}`)
}

/** Scoped to one card: every open escalation has a Resolve button. */
function resolveButton(name = 'Sam Okafor'): HTMLElement {
  return within(card(name)).getByRole('button', { name: RESOLVE_LABEL })
}

// --- the list (E3) --------------------------------------------------------

it('lists the questions employees have sent to HR', async () => {
  open()

  expect(await screen.findByText('Am I paid for jury duty?')).toBeInTheDocument()
})

it('reads the list from the endpoint the contracts define, with the token', async () => {
  open()

  await screen.findByText('Am I paid for jury duty?')
  const [url, init] = requests('GET')[0]
  expect(url).toBe(`${API_BASE_URL}/escalations`)
  expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${HR_TOKEN}`)
})

it('gives each escalation its own card, in the escalations accent', async () => {
  // The ticket's build instruction: "Each escalation is a Card ... using
  // --accent-escalations". The class is what binds that token, so a card
  // that lost the accent is a card drawn in some other area's colour.
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ALSO_WAITING]))
  open()

  await screen.findByText('Am I paid for jury duty?')
  const onThePage = cards()
  expect(onThePage).toHaveLength(2)
  for (const one of onThePage) {
    expect(one).toHaveClass('oa-accent-escalations')
  }
})

it('names the card after whoever asked, and shows their question and status', async () => {
  open()

  await screen.findByText('Am I paid for jury duty?')
  const sams = card()
  expect(within(sams).getByText('Am I paid for jury duty?')).toBeInTheDocument()
  expect(within(sams).getByText('Open')).toBeInTheDocument()
  expect(within(sams).getByText('Sent 6 days ago')).toBeInTheDocument()
})

it('keeps the order the server sent, which is longest wait first', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ALSO_WAITING]))
  open()

  await screen.findByText('Am I paid for jury duty?')
  const asked = cards().map((one) => one.textContent ?? '')
  expect(asked[0]).toContain('Am I paid for jury duty?')
  expect(asked[1]).toContain('Is there a commuter benefit?')
})

it('shows what HR already answered as the exchange it was', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ANSWERED]))
  open()

  await screen.findByText('Is my probation over?')
  const danas = card('Dana Mbeki')
  expect(within(danas).getByText('Resolved')).toBeInTheDocument()
  expect(within(danas).getByText(HR_REPLY_LABEL)).toBeInTheDocument()
  expect(within(danas).getByText('Your probation ended on 1 November.')).toBeInTheDocument()
  // Nothing to reply to: it has been answered.
  expect(within(danas).queryByRole('button', { name: RESOLVE_LABEL })).toBeNull()
  expect(within(danas).queryByRole('textbox')).toBeNull()
})

// --- empty ----------------------------------------------------------------

it('says so when nothing has been sent to HR', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([]))
  open()

  expect(await screen.findByText(EMPTY_TITLE)).toBeInTheDocument()
  expect(cards()).toHaveLength(0)
})

it('says nothing is waiting even while answered questions are still listed', async () => {
  // "Empty (no open escalations)" is the state the page is opened to find
  // out about. A page that only said it when the whole list was empty
  // would show an HR administrator a screen of resolved questions and
  // leave them to work out that none of them needs anything.
  fetchMock.mockImplementation(async () => jsonResponse([ANSWERED]))
  open()

  expect(await screen.findByText(EMPTY_TITLE)).toBeInTheDocument()
  expect(card('Dana Mbeki')).toBeInTheDocument()
})

// --- loading --------------------------------------------------------------

it('shows the shape of a card while the list is on its way', async () => {
  const held = pending()
  open()

  expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true')
  expect(screen.getByText(LOADING_LABEL)).toBeInTheDocument()

  held.resolve([WAITING])
  await screen.findByText('Am I paid for jury duty?')
  expect(screen.queryByText(LOADING_LABEL)).toBeNull()
})

// --- error, and the way back ----------------------------------------------

it("says the list could not be read, in the server's own words", async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Nope.' }, 500))
  open()

  expect(await screen.findByText(LOAD_FAILED_TITLE)).toBeInTheDocument()
  expect(screen.getByText('Nope.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
})

it('reads the list again when the retry is pressed', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Nope.' }, 500))
  open()
  await screen.findByText(LOAD_FAILED_TITLE)

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

  expect(await screen.findByText('Am I paid for jury duty?')).toBeInTheDocument()
  expect(requests('GET')).toHaveLength(2)
})

// --- replying -------------------------------------------------------------

it('keeps what is being typed, and will not send nothing', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')

  // Whitespace is not a reply, and the server refuses one: an escalation
  // resolved with nothing in it looks to the employee exactly like one
  // still waiting.
  expect(resolveButton()).toBeDisabled()
  await userEvent.type(replyBox(), '   ')
  expect(resolveButton()).toBeDisabled()

  await userEvent.type(replyBox(), 'Yes, up to ten days.')

  expect(replyBox()).toHaveValue('   Yes, up to ten days.')
  expect(resolveButton()).toBeEnabled()
})

it('keeps every reply box to its own question', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ALSO_WAITING]))
  open()
  await screen.findByText('Am I paid for jury duty?')

  await userEvent.type(replyBox(), 'For Sam')

  expect(replyBox()).toHaveValue('For Sam')
  expect(replyBox('Alex Rivera')).toHaveValue('')
})

// --- resolving ------------------------------------------------------------

it('shows the Resolve button working, and refuses a second press, while the reply is in flight', async () => {
  // The state nothing covered. Both halves of it are load-bearing: the
  // button says `aria-busy` so a screen reader knows the press landed,
  // and it is disabled so a second press cannot start a second PATCH -
  // which the server would answer with a 409.
  open()
  await screen.findByText('Am I paid for jury duty?')

  await userEvent.type(replyBox(), 'Yes, up to ten days.')
  expect(resolveButton()).toBeEnabled()
  expect(resolveButton()).not.toHaveAttribute('aria-busy')

  const held = pending()
  await userEvent.click(resolveButton())

  await waitFor(() => {
    expect(resolveButton()).toHaveAttribute('aria-busy', 'true')
  })
  expect(resolveButton()).toBeDisabled()
  // The reply is still only in the box: nothing is shown as answered.
  expect(screen.queryByText(HR_REPLY_LABEL)).toBeNull()
  expect(requests('PATCH')).toHaveLength(1)

  held.resolve({ ...WAITING, status: 'resolved', hr_reply: 'Yes, up to ten days.' })

  expect(await screen.findByText(HR_REPLY_LABEL)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: RESOLVE_LABEL })).toBeNull()
})

it('stays busy when the reply is typed into while it is in flight', async () => {
  // The hole in the test above. It proved the button goes disabled on the
  // press, but never touched the keyboard afterwards - and an edit used to
  // write the whole draft back as `{ text, sending: false }`, so a single
  // keystroke re-enabled the button and a second press sent a second
  // PATCH. The comment on the button claimed that race was impossible.
  open()
  await screen.findByText('Am I paid for jury duty?')

  await userEvent.type(replyBox(), 'Yes, up to ten days.')
  const held = pending()
  await userEvent.click(resolveButton())

  await waitFor(() => {
    expect(resolveButton()).toBeDisabled()
  })
  // The box is closed for editing while its text is on its way, so what
  // the employee reads is what the request carried.
  expect(replyBox()).toBeDisabled()

  // Type anyway, the way a browser would let someone with a keyboard.
  fireEvent.change(replyBox(), { target: { value: 'Yes, up to ten days!!' } })

  expect(resolveButton()).toBeDisabled()
  expect(resolveButton()).toHaveAttribute('aria-busy', 'true')
  await userEvent.click(resolveButton())
  expect(requests('PATCH')).toHaveLength(1)

  held.resolve({ ...WAITING, status: 'resolved', hr_reply: 'Yes, up to ten days.' })
  expect(await screen.findByText(HR_REPLY_LABEL)).toBeInTheDocument()
})

it('sends the reply to the escalation being answered', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'Yes, ten days.' }),
  )

  await userEvent.type(replyBox(), 'Yes, ten days.')
  await userEvent.click(resolveButton())

  await waitFor(() => {
    expect(requests('PATCH')).toHaveLength(1)
  })
  const [url, init] = requests('PATCH')[0]
  expect(url).toBe(`${API_BASE_URL}/escalations/31`)
  expect(JSON.parse(init.body as string)).toEqual({ hr_reply: 'Yes, ten days.' })
})

it('can be answered from the keyboard alone', async () => {
  // ON-67: every action on the page reachable and operable without a
  // mouse. Tab reaches the reply box, typing enables Resolve, Tab
  // reaches it, and Enter presses it - which is a real `<button>`
  // doing a real submit, not a `div` with an onClick that would look
  // identical in the two tests above.
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'Yes, ten days.' }),
  )

  const user = userEvent.setup()
  replyBox().focus()
  await user.keyboard('Yes, ten days.')

  await user.tab()
  expect(resolveButton()).toHaveFocus()
  await user.keyboard('{Enter}')

  await waitFor(() => {
    expect(requests('PATCH')).toHaveLength(1)
  })
  expect(JSON.parse(requests('PATCH')[0][1].body as string)).toEqual({
    hr_reply: 'Yes, ten days.',
  })
  // And the keyboard was not the only thing that worked: the reply is
  // saved, so the card shows it.
  expect(await screen.findByText('Yes, ten days.')).toBeInTheDocument()
})

it('does not offer Resolve as a tab stop until there is something to send', async () => {
  // The button is rendered throughout and disabled while the draft is
  // empty, which is what keeps a blank reply - indistinguishable to the
  // employee from no reply at all - out of the server. Disabled also
  // takes it out of the tab order, so Tab from the empty box leaves the
  // card rather than stopping on a control that cannot be pressed.
  open()
  await screen.findByText('Am I paid for jury duty?')

  const user = userEvent.setup()
  expect(resolveButton()).toBeDisabled()
  replyBox().focus()
  await user.tab()
  expect(resolveButton()).not.toHaveFocus()

  replyBox().focus()
  await user.keyboard('Yes.')
  await user.tab()
  expect(resolveButton()).toHaveFocus()
})

it('sends the reply without the space around it', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'Yes.' }),
  )

  await userEvent.type(replyBox(), '   Yes.   ')
  await userEvent.click(resolveButton())

  await waitFor(() => {
    expect(requests('PATCH')).toHaveLength(1)
  })
  expect(JSON.parse(requests('PATCH')[0][1].body as string)).toEqual({ hr_reply: 'Yes.' })
})

it('marks the question resolved once the server has saved it, where it was', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ALSO_WAITING]))
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({
      ...WAITING,
      status: 'resolved',
      hr_reply: 'Yes - up to ten days, paid.',
      resolved_at: new Date().toISOString(),
    }),
  )

  await userEvent.type(replyBox(), 'Yes')
  await userEvent.click(resolveButton())

  expect(await screen.findByText('Yes - up to ten days, paid.')).toBeInTheDocument()
  const sams = card()
  expect(within(sams).getByText('Resolved')).toBeInTheDocument()
  expect(within(sams).queryByRole('textbox')).toBeNull()
  // The order is the server's, so the answered one stays where it was
  // rather than being moved by a page that re-sorts the queue itself.
  expect(cards()[0]).toBe(sams)
})

it('shows the reply the server saved, not the one that was typed', async () => {
  // They are the same thing when everything works, which is why this is
  // worth a test: a page that rendered its own copy would show a reply
  // the employee will never read if the server stored something else.
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'What the server saved.' }),
  )

  await userEvent.type(replyBox(), 'What was typed.')
  await userEvent.click(resolveButton())

  expect(await screen.findByText('What the server saved.')).toBeInTheDocument()
  expect(screen.queryByText('What was typed.')).toBeNull()
})

it('says the reply went, for somebody who cannot see it move', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'Yes.' }),
  )

  await userEvent.type(replyBox(), 'Yes')
  await userEvent.click(resolveButton())

  expect(await screen.findByText('Reply sent to Sam Okafor.')).toBeInTheDocument()
})

it('keeps the question open, and the words typed, when the reply is refused', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ detail: 'That question has already been answered.' }, 409),
  )

  await userEvent.type(replyBox(), 'Yes, up to ten days.')
  await userEvent.click(resolveButton())

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'That question has already been answered.',
  )
  // Still open, because nothing was saved - and the reply is still in the
  // box, because retyping it is the page's fault.
  expect(screen.getByText('Open')).toBeInTheDocument()
  expect(replyBox()).toHaveValue('Yes, up to ten days.')
  // And it can be pressed again: a button left busy after a refusal is a
  // page that has to be reloaded to get out of it.
  expect(resolveButton()).toBeEnabled()
  expect(resolveButton()).not.toHaveAttribute('aria-busy')
})

// --- the card on its own (ON-66 reuses it) --------------------------------

it('renders an escalation read-only when it is given no way to reply', () => {
  // The ticket: "The dashboard home story (ON-66) reuses this card." It
  // shows escalations and does not answer them, so a card with no reply
  // box is the shape it needs - and this is the test that keeps the card
  // renderable outside this page at all.
  render(<EscalationCard escalation={WAITING} />)

  expect(screen.getByRole('region', { name: 'Sam Okafor' })).toBeInTheDocument()
  expect(screen.getByText('Am I paid for jury duty?')).toBeInTheDocument()
  expect(screen.getByText('Open')).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: RESOLVE_LABEL })).toBeNull()
})

it('shows an answered escalation read-only, reply and all', () => {
  render(<EscalationCard escalation={ANSWERED} />)

  expect(screen.getByText('Resolved')).toBeInTheDocument()
  expect(screen.getByText('Your probation ended on 1 November.')).toBeInTheDocument()
})

// --- the labels, on their own ---------------------------------------------

it('takes the two statuses from the contracts and nothing else', () => {
  expect(statusPill('open')).toEqual({ label: 'Open', variant: 'warning' })
  expect(statusPill('resolved')).toEqual({ label: 'Resolved', variant: 'success' })
  // A status this page has not been told about is shown as it arrived,
  // rather than being coloured as whichever of the two it resembles.
  expect(statusPill('escalated_again')).toEqual({
    label: 'escalated_again',
    variant: 'neutral',
  })
})

it('words the wait as the elapsed time it measured', () => {
  const now = new Date('2026-12-07T12:00:00Z')

  expect(sentLabel('2026-12-07T09:00:00Z', now)).toBe('Sent less than a day ago')
  expect(sentLabel('2026-12-06T09:00:00Z', now)).toBe('Sent 1 day ago')
  expect(sentLabel('2026-12-01T09:00:00Z', now)).toBe('Sent 6 days ago')
})

it('claims nothing about a time it cannot read', () => {
  expect(sentLabel('not a date')).toBe('Sent')
})
