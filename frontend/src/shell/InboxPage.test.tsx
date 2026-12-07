/**
 * The HR Inbox Page (ON-21).
 *
 * These drive the real path. `renderApp` builds a real `SessionProvider`,
 * which builds a real API client, which calls `fetch` — stubbed here, and
 * nothing between the Send reply button and that call is mocked out. A
 * change that stopped the client attaching the token, or stopped the page
 * sending the reply, fails here rather than passing against a stubbed
 * `replyToEscalation`.
 *
 * The tests this file exists for are the two that are easy to fake and
 * expensive to get wrong: that a row only reports itself answered once
 * the *server* says so, and that a refused reply keeps what was typed.
 * An optimistic page would tell an HR administrator they had answered
 * somebody while the employee went on waiting for a reply nobody saved.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { API_BASE_URL } from '../api'
import type { EscalationDetail } from '../api/escalations'
import { HR_TOKEN, renderApp } from '../test/renderApp'
import {
  ANSWERED_LABEL,
  EMPTY_TITLE,
  LOAD_FAILED_TITLE,
  REPLY_LABEL,
  SEND_LABEL,
  WAITING_LABEL,
  questionCount,
  sentLabel,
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

/** Hold the next request open, and hand back the resolver. */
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

// --- reading the inbox (E3) ------------------------------------------------

it('lists the questions employees have sent to HR', async () => {
  open()

  expect(await screen.findByText('Am I paid for jury duty?')).toBeInTheDocument()
  expect(screen.getByText(WAITING_LABEL)).toBeInTheDocument()
})

it('reads the list from the endpoint the contracts define, with the token', async () => {
  open()

  await screen.findByText('Am I paid for jury duty?')
  const [url, init] = requests('GET')[0]
  expect(url).toBe(`${API_BASE_URL}/escalations`)
  expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${HR_TOKEN}`)
})

it('says who asked, because half the questions need it', async () => {
  open()

  expect(await screen.findByText('Sam Okafor')).toBeInTheDocument()
})

it('says how long the question has been waiting', async () => {
  open()

  expect(await screen.findByText('Sent 6 days ago')).toBeInTheDocument()
})

it('counts what is waiting', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ALSO_WAITING]))
  open()

  expect(await screen.findByText('2 questions')).toBeInTheDocument()
})

it('keeps the order the server sent, which is longest wait first', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ALSO_WAITING]))
  open()

  await screen.findByText('Am I paid for jury duty?')
  // Scoped to the section: the navigation rail is a list as well.
  const waiting = screen.getByRole('region', { name: WAITING_LABEL })
  const asked = within(waiting)
    .getAllByRole('listitem')
    .map((item) => item.textContent ?? '')
  expect(asked[0]).toContain('Am I paid for jury duty?')
  expect(asked[1]).toContain('Is there a commuter benefit?')
})

it('lists what HR has already answered separately, with the reply', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ANSWERED]))
  open()

  const answered = await screen.findByRole('region', { name: ANSWERED_LABEL })
  expect(within(answered).getByText('Is my probation over?')).toBeInTheDocument()
  expect(within(answered).getByText('Your probation ended on 1 November.')).toBeInTheDocument()
  // Nothing to reply to: it has been answered.
  expect(within(answered).queryByRole('button', { name: SEND_LABEL })).toBeNull()
})

it('says so when nothing has been sent to HR', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([]))
  open()

  expect(await screen.findByText(EMPTY_TITLE)).toBeInTheDocument()
  expect(screen.queryByText(WAITING_LABEL)).toBeNull()
})

it('shows the shape of the list while it is on its way', async () => {
  const held = pending()
  open()

  expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true')
  expect(screen.getByText('Loading the inbox')).toBeInTheDocument()

  held.resolve([WAITING])
  await screen.findByText('Am I paid for jury duty?')
})

it('offers a way back when the list cannot be read', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Nope.' }, 500))
  open()

  expect(await screen.findByText(LOAD_FAILED_TITLE)).toBeInTheDocument()

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

  expect(await screen.findByText('Am I paid for jury duty?')).toBeInTheDocument()
})

// --- replying (E3) --------------------------------------------------------

it('sends the reply to the escalation being answered', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'Yes, ten days.' }),
  )

  await userEvent.type(
    screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`),
    'Yes, ten days.',
  )
  await userEvent.click(screen.getByRole('button', { name: SEND_LABEL }))

  await waitFor(() => {
    expect(requests('PATCH')).toHaveLength(1)
  })
  const [url, init] = requests('PATCH')[0]
  expect(url).toBe(`${API_BASE_URL}/escalations/31`)
  expect(JSON.parse(init.body as string)).toEqual({ hr_reply: 'Yes, ten days.' })
})

it('sends the reply without the space around it', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'Yes.' }),
  )

  await userEvent.type(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`), '   Yes.   ')
  await userEvent.click(screen.getByRole('button', { name: SEND_LABEL }))

  await waitFor(() => {
    expect(requests('PATCH')).toHaveLength(1)
  })
  expect(JSON.parse(requests('PATCH')[0][1].body as string)).toEqual({ hr_reply: 'Yes.' })
})

it('will not send an empty reply', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')

  expect(screen.getByRole('button', { name: SEND_LABEL })).toBeDisabled()

  await userEvent.type(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`), '   ')

  // Whitespace is not a reply, and the server refuses one: an escalation
  // resolved with nothing in it looks to the employee exactly like one
  // still waiting.
  expect(screen.getByRole('button', { name: SEND_LABEL })).toBeDisabled()
})

it('moves the question to the answered list once the server has saved it', async () => {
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

  await userEvent.type(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`), 'Yes')
  await userEvent.click(screen.getByRole('button', { name: SEND_LABEL }))

  const answered = await screen.findByRole('region', { name: ANSWERED_LABEL })
  expect(within(answered).getByText('Am I paid for jury duty?')).toBeInTheDocument()
  expect(within(answered).getByText('Yes - up to ten days, paid.')).toBeInTheDocument()
  // It is no longer waiting for anybody, so the section it was in is gone.
  expect(screen.queryByText(WAITING_LABEL)).toBeNull()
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

  await userEvent.type(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`), 'What was typed.')
  await userEvent.click(screen.getByRole('button', { name: SEND_LABEL }))

  expect(await screen.findByText('What the server saved.')).toBeInTheDocument()
  expect(screen.queryByText('What was typed.')).toBeNull()
})

it('says the reply went, for somebody who cannot see it move', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...WAITING, status: 'resolved', hr_reply: 'Yes.' }),
  )

  await userEvent.type(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`), 'Yes')
  await userEvent.click(screen.getByRole('button', { name: SEND_LABEL }))

  expect(await screen.findByText('Reply sent to Sam Okafor.')).toBeInTheDocument()
})

it('keeps the question waiting, and the words typed, when the reply is refused', async () => {
  open()
  await screen.findByText('Am I paid for jury duty?')
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ detail: 'That question has already been answered.' }, 409),
  )

  await userEvent.type(
    screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`),
    'Yes, up to ten days.',
  )
  await userEvent.click(screen.getByRole('button', { name: SEND_LABEL }))

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'That question has already been answered.',
  )
  // Still in the waiting list, because nothing was saved - and the reply
  // is still in the box, because retyping it is the page's fault.
  expect(screen.getByText(WAITING_LABEL)).toBeInTheDocument()
  expect(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`)).toHaveValue(
    'Yes, up to ten days.',
  )
})

it('keeps every reply box to its own question', async () => {
  fetchMock.mockImplementation(async () => jsonResponse([WAITING, ALSO_WAITING]))
  open()
  await screen.findByText('Am I paid for jury duty?')

  await userEvent.type(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`), 'For Sam')

  expect(screen.getByLabelText(`${REPLY_LABEL} to Sam Okafor`)).toHaveValue('For Sam')
  expect(screen.getByLabelText(`${REPLY_LABEL} to Alex Rivera`)).toHaveValue('')
})

// --- the two labels, on their own ------------------------------------------

it('words the wait as the elapsed time it measured', () => {
  const now = new Date('2026-12-07T12:00:00Z')

  expect(sentLabel('2026-12-07T09:00:00Z', now)).toBe('Sent less than a day ago')
  expect(sentLabel('2026-12-06T09:00:00Z', now)).toBe('Sent 1 day ago')
  expect(sentLabel('2026-12-01T09:00:00Z', now)).toBe('Sent 6 days ago')
})

it('claims nothing about a time it cannot read', () => {
  expect(sentLabel('not a date')).toBe('Sent')
})

it('counts one question as one question', () => {
  expect(questionCount(1)).toBe('1 question')
  expect(questionCount(4)).toBe('4 questions')
})
