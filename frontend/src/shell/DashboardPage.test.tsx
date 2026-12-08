/**
 * The dashboard home (ON-66).
 *
 * These drive the real path. `renderApp` builds a real `SessionProvider`,
 * which builds a real API client, which calls `fetch` - stubbed here, and
 * nothing between a tile and that call is mocked out. So a change that
 * stopped the client attaching the token, or stopped the page counting
 * what came back, fails here rather than passing against a stubbed
 * `listEscalations`.
 *
 * The fixtures carry a **known mix**: two documents of five and seven
 * sections, and five escalations of which three are open and two have
 * been answered. Every number asserted below is one of those, worked out
 * by hand, so a tile that says 3 when the list has 4 rows fails rather
 * than agreeing with arithmetic done the same wrong way twice.
 *
 * The two independence tests are the substance. The ticket's rule is that
 * a tile whose source fails shows an error state *without breaking the
 * page*, so one of them refuses the documents and checks the escalation
 * counts are still there, and the other refuses the escalations and
 * checks the document count is. A single `Promise.all` passes neither.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import type { EscalationDetail, ListedDocument } from '../api'
import { EMPLOYEE_TOKEN, HR_TOKEN, renderApp } from '../test/renderApp'
import {
  ASK_LINK_LABEL,
  DOCUMENTS_LABEL,
  NOTHING_SENT_CAPTION,
  NO_DOCUMENTS_CAPTION,
  NO_ESCALATIONS_CAPTION,
  NO_OPEN_CAPTION,
  NO_REPLIES_CAPTION,
  OPEN_LABEL,
  QUEUE_EMPTY_DETAIL,
  QUEUE_FAILED_TITLE,
  QUEUE_LABEL,
  REPLIES_LABEL,
  RESOLVED_LABEL,
  SENT_LABEL,
  TILE_FAILED_TITLE,
  UNEXPECTED_FAILURE_MESSAGE,
  UNREADABLE_ESCALATIONS_MESSAGE,
  countEscalations,
  loadingLabel,
  percentOf,
  plural,
} from './DashboardPage'
import { HR_REPLY_LABEL, REPLY_LABEL, RESOLVE_LABEL } from './InboxPage'

// --- the fixtures -----------------------------------------------------

const DOCUMENTS: ListedDocument[] = [
  {
    id: 1,
    filename: 'chapter-1-welcome.pdf',
    content_type: 'pdf',
    size_bytes: 12_000,
    uploaded_at: '2026-11-10T09:00:00Z',
    section_count: 5,
  },
  {
    id: 2,
    filename: 'chapter-2-leave.txt',
    content_type: 'txt',
    size_bytes: 3_400,
    uploaded_at: '2026-11-11T09:00:00Z',
    section_count: 7,
  },
]

const FIVE_DAYS_AGO = new Date(Date.now() - 5 * 86_400_000).toISOString()

function waiting(id: number, question: string, fullName: string): EscalationDetail {
  return {
    id,
    chat_log_id: id * 2,
    question,
    status: 'open',
    hr_reply: null,
    created_at: FIVE_DAYS_AGO,
    resolved_at: null,
    employee: { id: id + 100, full_name: fullName },
  }
}

function answered(
  id: number,
  question: string,
  fullName: string,
  reply: string,
): EscalationDetail {
  return {
    ...waiting(id, question, fullName),
    status: 'resolved',
    hr_reply: reply,
    resolved_at: new Date().toISOString(),
  }
}

const JURY_DUTY = waiting(31, 'Am I paid for jury duty?', 'Sam Okafor')

/** Three open, two answered. Every escalation count below comes from this. */
const QUEUE: EscalationDetail[] = [
  JURY_DUTY,
  waiting(32, 'Is there a commuter benefit?', 'Alex Rivera'),
  waiting(33, 'Can I carry leave over?', 'Ada Employee'),
  answered(20, 'Is my probation over?', 'Dana Mbeki', 'Your probation ended on 1 November.'),
  answered(
    21,
    'Do I get a parking space?',
    'Lee Fontaine',
    'Parking is first come, first served.',
  ),
]

// --- the stub --------------------------------------------------------

interface Reply {
  status: number
  body: unknown
}

const OK = { status: 200 } as const

let documentAnswers: Reply[]
let escalationAnswers: Reply[]
let patchAnswers: Reply[]
/** True while every request is held open, which is the loading state. */
let held: boolean

let fetchMock: ReturnType<typeof vi.fn>
const realFetch = globalThis.fetch

function jsonResponse({ status, body }: Reply): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  } as unknown as Response
}

/**
 * The next answer in a queue, and the last one from then on.
 *
 * A queue rather than one answer because a retry has to be able to
 * succeed where the first attempt failed, which is the whole of what a
 * retry is.
 */
function take(queue: Reply[]): Reply {
  return queue.length > 1 ? (queue.shift() as Reply) : queue[0]
}

function answerDocuments(...replies: Reply[]): void {
  documentAnswers = replies
}

function answerEscalations(...replies: Reply[]): void {
  escalationAnswers = replies
}

function answerPatch(...replies: Reply[]): void {
  patchAnswers = replies
}

beforeEach(() => {
  answerDocuments({ ...OK, body: DOCUMENTS })
  answerEscalations({ ...OK, body: QUEUE })
  answerPatch({ ...OK, body: [] })
  held = false

  fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = new URL(String(url), 'http://localhost').pathname

    if (held) {
      // Never resolves, and never rejects: the page stays in the state it
      // is in while a request is in flight.
      return new Promise<Response>(() => undefined)
    }

    if (method === 'GET' && path.endsWith('/documents')) return jsonResponse(take(documentAnswers))
    if (method === 'GET' && path.endsWith('/escalations')) {
      return jsonResponse(take(escalationAnswers))
    }
    if (method === 'PATCH' && /\/escalations\/\d+$/.test(path)) {
      return jsonResponse(take(patchAnswers))
    }

    // A 501 naming the request rather than a quiet empty answer: a call
    // this file did not expect is then visible as itself instead of being
    // the thing that makes some later assertion fail.
    return jsonResponse({ status: 501, body: { detail: `No stub for ${method} ${path}` } })
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
})

function openAs(token: string) {
  return renderApp({ path: '/home', token })
}

/** The requests this page made, by method. */
function requests(method: string): [string, RequestInit][] {
  return (fetchMock.mock.calls as unknown as [string, RequestInit][]).filter(
    ([, init]) => (init?.method ?? 'GET') === method,
  )
}

/**
 * The box the tile with this label is drawn in.
 *
 * Scoped to the tile rather than the page, because an empty deployment
 * shows "0" on three tiles at once and a bare `getByText('0')` would
 * pass for whichever one it found first. It throws rather than returning
 * null, so a renamed class fails loudly here instead of quietly turning
 * the assertions below into assertions about nothing.
 */
function tile(label: string): HTMLElement {
  const name = screen.getByText(label)
  const box = name.closest('.oa-stat, .oa-card')
  if (box === null) throw new Error(`"${label}" is not drawn inside a tile`)
  return box as HTMLElement
}

/** The number the tile with this label is showing. */
function value(label: string): string {
  const shown = tile(label).querySelector('.oa-stat__value')
  if (shown === null) throw new Error(`the "${label}" tile is showing no value`)
  return shown.textContent ?? ''
}

// --- the arithmetic on its own ---------------------------------------

describe('counting escalations', () => {
  it('counts the known mix the way the tiles report it', () => {
    expect(countEscalations(QUEUE)).toEqual({ sent: 5, open: 3, resolved: 2, replied: 2 })
  })

  it('counts a status it has never seen as a question sent, and nothing more', () => {
    // The contracts fix two statuses. A third would be a state this build
    // has no opinion about, and guessing which tile it belongs in would
    // put it in one of them.
    const odd: EscalationDetail = { ...JURY_DUTY, id: 99, status: 'withdrawn' }

    expect(countEscalations([...QUEUE, odd])).toEqual({
      sent: 6,
      open: 3,
      resolved: 2,
      replied: 2,
    })
  })

  it('counts a reply by the reply, not by the status', () => {
    // The contracts fill `hr_reply` and `resolved_at` together, so none
    // of these rows should exist. They are here to pin which field each
    // count reads: "Replies received" is about HR's answer having
    // arrived, and counting the status instead would be invisible on
    // every row the server actually sends.
    //
    // Two of one kind and one of the other on purpose. With one each, a
    // count that read the status instead returned the same number and
    // this test went green over the swap - which it did, until the fault
    // injection pass caught it.
    const silent: EscalationDetail = {
      ...JURY_DUTY,
      id: 51,
      status: 'resolved',
      hr_reply: null,
    }
    const early: EscalationDetail = {
      ...JURY_DUTY,
      id: 52,
      status: 'open',
      hr_reply: 'Already answered.',
    }

    expect(countEscalations([silent, early, { ...early, id: 53 }])).toEqual({
      sent: 3,
      open: 2,
      resolved: 1,
      replied: 2,
    })
  })

  it('says one section rather than one sections', () => {
    expect(plural(1, 'section')).toBe('1 section')
    expect(plural(0, 'section')).toBe('0 sections')
    expect(plural(12, 'section')).toBe('12 sections')
  })

  it('has no percentage to report when nothing has been sent', () => {
    // A ring at 0% beside an empty list is a claim about a proportion
    // that does not exist. `ProgressRing` would draw one from the NaN.
    expect(percentOf(0, 0)).toBeUndefined()
    expect(percentOf(2, 5)).toBe(40)
  })
})

// --- an HR administrator ---------------------------------------------

describe('an HR administrator', () => {
  it('counts the documents, and the sections in them', async () => {
    openAs(HR_TOKEN)

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('2')
    })
    expect(within(tile(DOCUMENTS_LABEL)).getByText('12 sections in total')).toBeInTheDocument()
  })

  it('counts the queue, open and resolved apart', async () => {
    openAs(HR_TOKEN)

    await waitFor(() => {
      expect(value(OPEN_LABEL)).toBe('3')
    })
    expect(value(RESOLVED_LABEL)).toBe('2')
    // Two of the five, as a ring: the ticket's "resolved against total".
    expect(
      screen.getByRole('img', { name: `${RESOLVED_LABEL}: 40%` }),
    ).toBeInTheDocument()
  })

  it('shows every tile loading while the requests are in flight', () => {
    held = true
    openAs(HR_TOKEN)

    for (const label of [DOCUMENTS_LABEL, OPEN_LABEL, RESOLVED_LABEL]) {
      expect(screen.getByText(loadingLabel(label))).toBeInTheDocument()
    }
    // And no number, from anywhere: a tile that defaulted to zero while
    // it waited would be a count of nothing presented as a count.
    expect(screen.queryByText('0')).toBeNull()
  })

  it('lists the queue in the cards the HR Inbox uses', async () => {
    openAs(HR_TOKEN)

    expect(await screen.findByText(JURY_DUTY.question)).toBeInTheDocument()
    // The card is `EscalationCard`: named after whoever asked, with the
    // status pill and - for an open one - the reply field and Resolve.
    const card = screen.getByRole('region', { name: 'Sam Okafor' })
    expect(within(card).getByText('Open')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: RESOLVE_LABEL })).toBeInTheDocument()
    // An answered one carries HR's reply and no reply box.
    const settled = screen.getByRole('region', { name: 'Dana Mbeki' })
    expect(within(settled).getByText(HR_REPLY_LABEL)).toBeInTheDocument()
    expect(within(settled).queryByRole('button', { name: RESOLVE_LABEL })).toBeNull()
  })

  it('reads well on a new deployment', async () => {
    // Nothing uploaded and nothing asked, which is what the first person
    // to sign in to a fresh install sees.
    answerDocuments({ ...OK, body: [] })
    answerEscalations({ ...OK, body: [] })
    openAs(HR_TOKEN)

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('0')
    })
    expect(value(OPEN_LABEL)).toBe('0')
    expect(value(RESOLVED_LABEL)).toBe('0')
    expect(within(tile(DOCUMENTS_LABEL)).getByText(NO_DOCUMENTS_CAPTION)).toBeInTheDocument()
    expect(within(tile(OPEN_LABEL)).getByText(NO_OPEN_CAPTION)).toBeInTheDocument()
    expect(
      within(tile(RESOLVED_LABEL)).getByText(NO_ESCALATIONS_CAPTION),
    ).toBeInTheDocument()
    // No ring: there is no proportion of nothing.
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByText(QUEUE_EMPTY_DETAIL)).toBeInTheDocument()
  })

  it('keeps the escalation counts when the document list is refused', async () => {
    answerDocuments({ status: 500, body: { detail: 'The knowledge base is unavailable.' } })
    openAs(HR_TOKEN)

    const failed = await waitFor(() => tile(DOCUMENTS_LABEL))
    expect(within(failed).getByText(TILE_FAILED_TITLE)).toBeInTheDocument()
    expect(within(failed).getByText('The knowledge base is unavailable.')).toBeInTheDocument()

    // The rest of the page is still the page. This is the assertion a
    // single `Promise.all` over both reads would fail.
    expect(value(OPEN_LABEL)).toBe('3')
    expect(value(RESOLVED_LABEL)).toBe('2')
    expect(screen.getByText(JURY_DUTY.question)).toBeInTheDocument()
  })

  it('keeps the document count when the queue is refused', async () => {
    answerEscalations({ status: 500, body: { detail: 'The queue is unavailable.' } })
    openAs(HR_TOKEN)

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('2')
    })
    for (const label of [OPEN_LABEL, RESOLVED_LABEL]) {
      expect(within(tile(label)).getByText(TILE_FAILED_TITLE)).toBeInTheDocument()
    }
    expect(screen.getByText(QUEUE_FAILED_TITLE)).toBeInTheDocument()
  })

  it('reads a failed source again when its tile is retried', async () => {
    answerDocuments(
      { status: 500, body: { detail: 'The knowledge base is unavailable.' } },
      { ...OK, body: DOCUMENTS },
    )
    openAs(HR_TOKEN)

    const failed = await waitFor(() => tile(DOCUMENTS_LABEL))
    await userEvent.click(within(failed).getByRole('button', { name: 'Try again' }))

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('2')
    })
    expect(
      requests('GET').filter(([url]) => url.endsWith('/documents')),
    ).toHaveLength(2)
  })

  it('retries from the keyboard, on the tile the keyboard is on', async () => {
    /**
     * ON-67: every action reachable and operable without a mouse.
     *
     * Two tiles are failing here and each has its own Try again, which
     * is TD-52's subject. The test is that Tab stops on them in the
     * order the tiles are drawn in and that Enter presses the one it is
     * on - not merely that a Try again exists somewhere. The documents
     * tile is first, so one Tab from the top of the content reaches it.
     */
    answerDocuments(
      { status: 500, body: { detail: 'The knowledge base is unavailable.' } },
      { ...OK, body: DOCUMENTS },
    )
    answerEscalations({ status: 500, body: { detail: 'The queue is unavailable.' } })
    openAs(HR_TOKEN)

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(4)
    })

    const user = userEvent.setup()
    const retryOn = (label: string) =>
      within(tile(label)).getByRole('button', { name: 'Try again' })

    // The order first, while every tile is still failing: Tab from the
    // documents tile's retry reaches the next failing tile's, not
    // something further down the page.
    retryOn(DOCUMENTS_LABEL).focus()
    await user.tab()
    expect(retryOn(OPEN_LABEL)).toHaveFocus()

    // Then operate the one the keyboard started on.
    retryOn(DOCUMENTS_LABEL).focus()
    expect(retryOn(DOCUMENTS_LABEL)).toHaveFocus()
    await user.keyboard('{Enter}')

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('2')
    })
    expect(requests('GET').filter(([url]) => url.endsWith('/documents'))).toHaveLength(2)
  })

  it('drops the keyboard when a retried tile recovers, which is unfixed', async () => {
    /**
     * Recorded as it behaves, rather than asserted as it should (ON-67).
     *
     * A tile that recovers replaces its error card - and the Try again
     * button the keyboard was on - with the count. Nothing then moves
     * focus, so the browser leaves it on `<body>` and the next Tab
     * starts the page again at the skip link. It is the same shape as
     * the delete that was fixed on the Documents page, where the fix
     * was to send focus to a heading that survives; here there is no
     * obvious survivor, because what replaces the card is the number
     * the person asked for and a tile carries no control.
     *
     * Not fixed here: it needs a focus target chosen for every tile,
     * which is a change to what the dashboard is made of rather than to
     * how it reflows, and TD-52 already has the multi-error layout down
     * as the thing to look at. This test is what stops the behaviour
     * being rediscovered - and it fails the day somebody fixes it,
     * which is the right moment to delete it.
     */
    answerDocuments(
      { status: 500, body: { detail: 'The knowledge base is unavailable.' } },
      { ...OK, body: DOCUMENTS },
    )
    openAs(HR_TOKEN)

    const user = userEvent.setup()
    await waitFor(() => {
      expect(within(tile(DOCUMENTS_LABEL)).getByRole('button', { name: 'Try again' }))
        .toBeInTheDocument()
    })
    within(tile(DOCUMENTS_LABEL)).getByRole('button', { name: 'Try again' }).focus()
    await user.keyboard('{Enter}')

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('2')
    })
    expect(document.activeElement).toBe(document.body)
  })

  it('stays on screen when the answer is not a list at all', async () => {
    // A 200 carrying an object reached `.map` on the Documents page and,
    // with no error boundary above it, blanked the whole page. The tiles
    // and the queue must both say so instead.
    answerEscalations({ ...OK, body: { detail: 'not a list' } })
    openAs(HR_TOKEN)

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('2')
    })
    expect(screen.getAllByText(UNREADABLE_ESCALATIONS_MESSAGE)).toHaveLength(3)
    expect(screen.getByText(QUEUE_FAILED_TITLE)).toBeInTheDocument()
  })

  it('stays on screen when a row does not say who asked', async () => {
    // `escalation.employee.full_name` names the card. A row without it
    // throws on a property of undefined during render, which is the same
    // blank screen by a different route.
    const { employee: _dropped, ...headless } = JURY_DUTY
    answerEscalations({ ...OK, body: [headless] })
    openAs(HR_TOKEN)

    expect(await screen.findByText(QUEUE_FAILED_TITLE)).toBeInTheDocument()
    // Twice on the tiles and once over the queue: all three read the one
    // source that could not be read.
    expect(screen.getAllByText(UNREADABLE_ESCALATIONS_MESSAGE)).toHaveLength(3)
    expect(value(DOCUMENTS_LABEL)).toBe('2')
  })

  it('says something a person can read when the failure is not one it knows', async () => {
    answerEscalations({ status: 418, body: { detail: '' } })
    openAs(HR_TOKEN)

    await waitFor(() => {
      expect(value(DOCUMENTS_LABEL)).toBe('2')
    })
    // 418 carries no detail and is not in the status table, so the
    // client's own fallback sentence is shown rather than a status code.
    expect(screen.getAllByText(/Something went wrong/).length).toBeGreaterThan(0)
    expect(screen.queryByText(UNEXPECTED_FAILURE_MESSAGE)).toBeNull()
  })

  it('resolves a question from here, and the tiles follow', async () => {
    answerPatch({
      ...OK,
      body: {
        ...JURY_DUTY,
        status: 'resolved',
        hr_reply: 'Yes - send us the summons.',
        resolved_at: new Date().toISOString(),
      },
    })
    openAs(HR_TOKEN)

    expect(await screen.findByText(JURY_DUTY.question)).toBeInTheDocument()
    const card = screen.getByRole('region', { name: 'Sam Okafor' })

    await userEvent.type(
      within(card).getByLabelText(`${REPLY_LABEL} to Sam Okafor`),
      'Yes - send us the summons.',
    )
    await userEvent.click(within(card).getByRole('button', { name: RESOLVE_LABEL }))

    // The card is the inbox's card and the reply went through the inbox's
    // own hook, so what proves it worked is the server's row arriving.
    expect(await within(card).findByText('Yes - send us the summons.')).toBeInTheDocument()
    expect(within(card).getByText('Resolved')).toBeInTheDocument()

    const [[url, init]] = requests('PATCH')
    expect(url).toContain('/escalations/31')
    expect(JSON.parse(String(init.body))).toEqual({ hr_reply: 'Yes - send us the summons.' })

    // One read feeds both the tiles and the list, so answering a question
    // moves it from one tile to the other without a second request.
    expect(value(OPEN_LABEL)).toBe('2')
    expect(value(RESOLVED_LABEL)).toBe('3')
    expect(screen.getByRole('img', { name: `${RESOLVED_LABEL}: 60%` })).toBeInTheDocument()
    expect(requests('GET').filter(([url_]) => url_.endsWith('/escalations'))).toHaveLength(1)
  })
})

// --- an employee ------------------------------------------------------

describe('an employee', () => {
  it('counts their own questions and the replies to them', async () => {
    // The same endpoint, and a different meaning: the server gives an
    // employee only their own rows. The fixture stands in for them.
    openAs(EMPLOYEE_TOKEN)

    await waitFor(() => {
      expect(value(SENT_LABEL)).toBe('5')
    })
    expect(value(REPLIES_LABEL)).toBe('2')
    expect(screen.getByRole('img', { name: `${REPLIES_LABEL}: 40%` })).toBeInTheDocument()
  })

  it('never asks for the document list, which is not theirs to read', async () => {
    openAs(EMPLOYEE_TOKEN)

    await waitFor(() => {
      expect(value(SENT_LABEL)).toBe('5')
    })
    expect(requests('GET').filter(([url]) => url.endsWith('/documents'))).toHaveLength(0)
  })

  it('is shown none of the HR tiles, and nothing to resolve', async () => {
    openAs(EMPLOYEE_TOKEN)

    await waitFor(() => {
      expect(value(SENT_LABEL)).toBe('5')
    })
    for (const label of [DOCUMENTS_LABEL, OPEN_LABEL, RESOLVED_LABEL, QUEUE_LABEL]) {
      expect(screen.queryByText(label)).toBeNull()
    }
    expect(screen.queryByRole('button', { name: RESOLVE_LABEL })).toBeNull()
    // And not the questions either: the queue an HR administrator reads is
    // everybody's, and this list is this employee's own.
    expect(screen.queryByText(JURY_DUTY.question)).toBeNull()
  })

  it('reads well before they have asked anything', async () => {
    answerEscalations({ ...OK, body: [] })
    openAs(EMPLOYEE_TOKEN)

    await waitFor(() => {
      expect(value(SENT_LABEL)).toBe('0')
    })
    expect(value(REPLIES_LABEL)).toBe('0')
    expect(within(tile(SENT_LABEL)).getByText(NOTHING_SENT_CAPTION)).toBeInTheDocument()
    expect(within(tile(REPLIES_LABEL)).getByText(NO_REPLIES_CAPTION)).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('shows both tiles failing when the one source behind them does', async () => {
    answerEscalations({ status: 500, body: { detail: 'The questions are unavailable.' } })
    openAs(EMPLOYEE_TOKEN)

    await waitFor(() => {
      expect(within(tile(SENT_LABEL)).getByText(TILE_FAILED_TITLE)).toBeInTheDocument()
    })
    expect(within(tile(REPLIES_LABEL)).getByText(TILE_FAILED_TITLE)).toBeInTheDocument()
    // The card below is still the page's, so the page did not come down.
    expect(screen.getByRole('link', { name: ASK_LINK_LABEL })).toBeInTheDocument()
  })

  it('offers a way into the chat, as a link', async () => {
    openAs(EMPLOYEE_TOKEN)

    const link = await screen.findByRole('link', { name: ASK_LINK_LABEL })
    expect(link).toHaveAttribute('href', '/chat')

    await userEvent.click(link)

    // `findBy`, not `getBy`: react-router applies the route change inside
    // a transition, so the line after the click can still be the render
    // from before the navigation.
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Chat' }),
    ).toBeInTheDocument()
  })
})
