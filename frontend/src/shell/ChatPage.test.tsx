/**
 * The Chat Page (ON-48).
 *
 * These drive the real path. `renderApp` builds a real `SessionProvider`,
 * which builds a real API client, which calls `fetch` — stubbed here, and
 * nothing between the Send button and that call is mocked out. A change
 * that stopped the client attaching the token, or stopped the page
 * sending the question, fails here rather than passing against a stubbed
 * `askQuestion`.
 *
 * The test this file exists for is the one about a fallback. The
 * contracts make it a `200`, and an employee who is shown it in red
 * learns that the assistant is broken — when it is in fact doing the one
 * thing it exists to do, which is refusing to invent a policy. So there
 * are tests that it appears, and tests that it does not appear as an
 * error.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { MAX_QUESTION_CHARACTERS } from '../api'
import { EMPLOYEE_TOKEN, HR_TOKEN, renderApp } from '../test/renderApp'
import {
  CHECK_FOR_REPLY_LABEL,
  EMPTY_TITLE,
  FALLBACK_LABEL,
  HR_REPLY_LABEL,
  NO_REPLY_YET,
  PRIVACY_NOTICE,
  RATE_DOWN_LABEL,
  RATE_UP_LABEL,
  RATING_HELPER,
  RATING_LABEL,
  SENT_TO_HR_DETAIL,
  SENT_TO_HR_LABEL,
  SEND_TO_HR_LABEL,
  WAITING_LABEL,
  canRetry,
  citationLabels,
  messageFor,
} from './ChatPage'
import { ApiError, NetworkError, UNKNOWN_MESSAGE } from '../api'

/** What the backend actually answers with, from ON-47's `AskResponse`. */
const ANSWERED = {
  id: 12,
  answer: 'You accrue eighteen days of paid time off in your fourth year.',
  citations: [
    { section_id: 475, heading: '4.1 PAID TIME OFF', document: '04-time-off-and-leave.txt' },
  ],
  fallback: false,
}

/**
 * What the Gateway answers with when it declines (ON-76).
 *
 * The second sentence used to be "Please send the question to HR and
 * someone will reply to you here." Nothing replies and nothing arrives
 * here — HR reading an escalation is ON-21 and an employee seeing a
 * reply is ON-22, and neither is built — so the Gateway's wording now
 * offers the button and promises nothing. This fixture is the page's
 * input, so it has to be the sentence the backend actually sends;
 * keeping the old one here pinned the promise in place while the test
 * named after removing it passed.
 */
const FELL_BACK = {
  id: 13,
  answer:
    'I could not find an answer to that in the approved HR documents. ' +
    'You can send this question to HR.',
  citations: [],
  fallback: true,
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
  fetchMock = vi.fn(async () => jsonResponse(ANSWERED))
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
})

function open(token = EMPLOYEE_TOKEN) {
  return renderApp({ path: '/chat', token })
}

async function ask(question = 'How much paid time off do I accrue?') {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Your question'), question)
  await user.click(screen.getByRole('button', { name: 'Send' }))
  return user
}

// --- the empty page -----------------------------------------------------

it('opens with nothing asked and says what the answers are drawn from', () => {
  open()

  expect(screen.getByText(EMPTY_TITLE)).toBeInTheDocument()
  expect(screen.getByText(/documents HR has approved/i)).toBeInTheDocument()
})

// --- what the page tells people about their questions (ON-76) -----------
//
// Every question is stored against the person who asked it, for HR to
// read (ON-47). People ask an HR assistant things they would not ask a
// colleague, and the page used to say nothing at all about it.
//
// The period is 90 days, Jared's decision of 7 December 2026. It is
// policy only: nothing in the system deletes a chat log when it expires,
// so the notice says the questions are kept that long and claims no
// deletion.

it('says that questions are saved, and who can read them, before anything is typed', () => {
  open()

  // A substring, because the notice shares its paragraph with how to
  // work the box. The paragraph is the field's helper text.
  expect(screen.getByText(PRIVACY_NOTICE, { exact: false, selector: 'p' })).toBeInTheDocument()
})

it('is still saying so once the transcript has something in it', async () => {
  // The notice sits with the box rather than in the empty state, which
  // is the only version of it that is there when somebody asks a second
  // question.
  open()
  await ask()
  await screen.findByText(ANSWERED.answer)

  expect(screen.getByText(PRIVACY_NOTICE, { exact: false, selector: 'p' })).toBeInTheDocument()
})

it('ties the notice to the question box, so it is heard and not only seen', () => {
  /**
   * `aria-describedby` is why this is the field's helper text rather
   * than a line somewhere above it: a screen reader reads it when the
   * box takes focus, which is the moment before typing.
   */
  open()
  const box = screen.getByLabelText('Your question')

  const described = (box.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')

  expect(described).toContain(PRIVACY_NOTICE)
})

it('states it in words that cannot quietly change', () => {
  /**
   * The literal, so the sentence cannot be softened into saying nothing.
   * It carries the retention period as well as the fact of storage: 90
   * days, Jared's decision of 7 December 2026. The period is the part
   * most likely to drift once somebody edits the copy, so it is pinned
   * here.
   *
   * It stops at "kept for 90 days" on purpose. Nothing deletes a chat
   * log after 90 days — no retention job exists — so a sentence that
   * promised deletion would be describing behaviour nobody has built.
   */
  expect(PRIVACY_NOTICE).toBe('Questions you ask are saved for HR to review, and kept for 90 days.')
})

it('names the retention period in the words the page shows, not only in the constant', () => {
  // The period reaches the screen, and reaches it as "90 days" rather
  // than as some other spelling of three months.
  open()

  expect(screen.getByText(/kept for 90 days/i, { selector: 'p' })).toBeInTheDocument()
})

it('does not tell anybody their questions are deleted, because nothing deletes them', () => {
  /**
   * The honest half of the notice. Ninety days is a policy; no job
   * enforces it. If somebody later writes "and deleted after that" into
   * the copy without building the job, this fails.
   */
  open()

  expect(PRIVACY_NOTICE).not.toMatch(/delet|erase|removed|wiped/i)
  expect(screen.queryByText(/delet|erase|wiped/i)).not.toBeInTheDocument()
})

it('cannot send an empty question', () => {
  open()

  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
})

it('cannot send a question of only spaces', async () => {
  open()
  await userEvent.setup().type(screen.getByLabelText('Your question'), '    ')

  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
})

// --- asking ---------------------------------------------------------------

it('sends the question to the ask endpoint with the login token', async () => {
  open()
  await ask('How much paid time off do I accrue?')

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
  expect(url).toMatch(/\/chat\/ask$/)
  expect(init.method).toBe('POST')
  expect(JSON.parse(init.body as string)).toEqual({
    question: 'How much paid time off do I accrue?',
  })
  expect((init.headers as Record<string, string>).Authorization).toMatch(/^Bearer /)
})

it('shows the question in the transcript while it waits', async () => {
  const request = pending()
  open()
  await ask('How much paid time off do I accrue?')

  expect(screen.getByText('How much paid time off do I accrue?')).toBeInTheDocument()
  expect(screen.getByText(WAITING_LABEL)).toBeInTheDocument()

  request.resolve(ANSWERED)
  await screen.findByText(ANSWERED.answer)
})

it('clears the box once the question is sent, so it is not asked twice', async () => {
  pending()
  open()
  await ask('How much paid time off do I accrue?')

  expect(screen.getByLabelText('Your question')).toHaveValue('')
})

it('cannot send a second question while one is in flight', async () => {
  pending()
  open()
  await ask()

  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
})

it('Enter does not send a second question while one is in flight', async () => {
  /**
   * The button is disabled by `loading` whether or not anything else
   * stops it, so the test above passes with the real guard deleted -
   * the same redundancy that hid a missing guard in ON-42. Enter does
   * not go through the button at all, so this is the one that proves
   * the guard exists. Found by fault injection.
   */
  pending()
  open()
  const user = await ask('First question')

  await user.type(screen.getByLabelText('Your question'), 'Second question{Enter}')

  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('shows the answer', async () => {
  open()
  await ask()

  expect(await screen.findByText(ANSWERED.answer)).toBeInTheDocument()
})

it('keeps earlier turns when another question is asked', async () => {
  open()
  const user = await ask('First question')
  await screen.findByText(ANSWERED.answer)

  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...ANSWERED, id: 14, answer: 'A different answer.' }),
  )
  await user.type(screen.getByLabelText('Your question'), 'Second question')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  expect(await screen.findByText('A different answer.')).toBeInTheDocument()
  expect(screen.getByText('First question')).toBeInTheDocument()
  expect(screen.getByText('Second question')).toBeInTheDocument()
})

it('sends on Enter and does not send on Shift+Enter', async () => {
  open()
  const user = userEvent.setup()
  const box = screen.getByLabelText('Your question')

  await user.type(box, 'First line{Shift>}{Enter}{/Shift}second line')
  expect(fetchMock).not.toHaveBeenCalled()
  expect(box).toHaveValue('First line\nsecond line')

  await user.type(box, '{Enter}')
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
})

it('brings the newest turn into view', async () => {
  /**
   * A long answer pushes the question that prompted it off the top, and
   * the page then looks as though nothing happened. jsdom has no
   * `scrollIntoView` at all, so `src/test/setup.ts` supplies one that
   * records the call - without it the component throws on render rather
   * than failing an assertion, which is how this behaviour would have
   * gone untested.
   */
  open()
  await ask()
  await screen.findByText(ANSWERED.answer)

  const scrolled = document.querySelectorAll('[data-testid], div')
  expect(
    Array.from(scrolled).some(
      (element) => (element as Element & { scrolledIntoView?: boolean }).scrolledIntoView === true,
    ),
  ).toBe(true)
})

// --- the citations ---------------------------------------------------------

it('shows which documents the answer was drawn from', async () => {
  open()
  await ask()

  const sources = await screen.findByRole('list', { name: /drawn from/i })
  expect(
    within(sources).getByRole('button', {
      name: 'Source: 04-time-off-and-leave.txt, 4.1 PAID TIME OFF',
    }),
  ).toBeInTheDocument()
})

it('labels a section with no heading by its id rather than leaving it blank', () => {
  expect(citationLabels({ section_id: 7, heading: null, document: 'handbook.pdf' })).toEqual({
    title: 'handbook.pdf',
    location: 'Section 7',
  })
})

it('names the document even when the backend sent none', () => {
  expect(citationLabels({ section_id: 7, heading: '4.1 PTO', document: null })).toEqual({
    title: 'Approved HR document',
    location: '4.1 PTO',
  })
})

it('shows every citation the answer carried', async () => {
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({
      ...ANSWERED,
      citations: [
        { section_id: 1, heading: 'One', document: 'a.txt' },
        { section_id: 2, heading: 'Two', document: 'b.txt' },
        { section_id: 3, heading: 'Three', document: 'c.txt' },
      ],
    }),
  )
  open()
  await ask()

  const sources = await screen.findByRole('list', { name: /drawn from/i })
  expect(within(sources).getAllByRole('button')).toHaveLength(3)
})

// --- the fallback, which is not a failure -----------------------------------

it('shows the HR fallback message when fallback is true', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  await ask('What is the airspeed velocity of an unladen swallow?')

  expect(await screen.findByText(FELL_BACK.answer)).toBeInTheDocument()
  expect(screen.getByText(FALLBACK_LABEL)).toBeInTheDocument()
})

it('does not tint a fallback as a problem', async () => {
  /**
   * The colour is the signal somebody takes in before any of the words,
   * and nothing checked it: the other fallback tests look for an alert
   * role and a retry button, both of which stay absent while the pill
   * turns red. Found by fault injection.
   */
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  await ask()

  const pill = await screen.findByText(FALLBACK_LABEL)
  expect(pill).toHaveClass('oa-pill--neutral')
  expect(pill).not.toHaveClass('oa-pill--danger')
})

it('does not dress a fallback up as an error', async () => {
  /**
   * The one that matters. A `200` with `fallback: true` is the assistant
   * working correctly — it found nothing good enough and said so rather
   * than inventing a policy. Shown as an alert, it teaches an employee
   * that the thing is broken, and the next step they take is to complain
   * rather than to ask HR.
   */
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  await ask()

  await screen.findByText(FELL_BACK.answer)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
})

it('offers no sources on a fallback, because there were none', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  await ask()

  await screen.findByText(FELL_BACK.answer)
  expect(screen.queryByRole('list', { name: /drawn from/i })).not.toBeInTheDocument()
})

it('reads the fallback flag rather than guessing from empty citations', async () => {
  /**
   * An answer can legitimately arrive with no citations the page can show
   * while still being an answer. Guessing from `citations.length` would
   * label it "No answer found" and hide text the model did produce.
   */
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ id: 15, answer: 'A real answer.', citations: [], fallback: false }),
  )
  open()
  await ask()

  expect(await screen.findByText('A real answer.')).toBeInTheDocument()
  expect(screen.queryByText(FALLBACK_LABEL)).not.toBeInTheDocument()
})

// --- Send to HR (ON-20, E1) ---------------------------------------------------

/** What POST /api/escalations answers with. */
const ESCALATION = {
  id: 4,
  chat_log_id: FELL_BACK.id,
  question: 'What is the airspeed velocity of an unladen swallow?',
  status: 'open',
  created_at: '2026-11-17T12:00:00Z',
}

async function askAndFallBack() {
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  const user = await ask()
  await screen.findByText(FELL_BACK.answer)
  return user
}

it('offers Send to HR on a fallback', async () => {
  await askAndFallBack()

  expect(screen.getByRole('button', { name: SEND_TO_HR_LABEL })).toBeInTheDocument()
})

it('does not offer Send to HR on an answer', async () => {
  /**
   * The button is for a question that was not answered. On an answered
   * one it invites somebody to send HR a question they already have the
   * answer to - and the backend refuses it with a 409, so the only thing
   * offering it achieves is a dead end.
   */
  open()
  await ask()
  await screen.findByText(ANSWERED.answer)

  expect(screen.queryByRole('button', { name: SEND_TO_HR_LABEL })).not.toBeInTheDocument()
})

it('sends the chat log id, and not the question', async () => {
  /**
   * The server reads what was asked out of the chat log. Sending a
   * question from here would be sending text a caller chose, which is
   * how HR's inbox fills with questions nobody asked.
   */
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
  expect(url).toMatch(/\/escalations$/)
  expect(init.method).toBe('POST')
  expect(JSON.parse(init.body as string)).toEqual({ chat_log_id: FELL_BACK.id })
})

/**
 * The confirmation that replaces the button.
 *
 * Found by shape rather than by its wording, because the wording is what
 * several of these tests are about. The sentence wraps a `<strong>` in a
 * `<span>`, so both the span and its `<p>` carry the text; the span is
 * the one that holds the live region.
 */
function findConfirmation(): Promise<HTMLElement> {
  return screen.findByText(
    (_content, element) =>
      element?.tagName === 'SPAN' &&
      (element.textContent ?? '').startsWith(`${SENT_TO_HR_LABEL}.`),
  )
}

it('says the question is with HR once it is sent', async () => {
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))

  expect(await findConfirmation()).toHaveTextContent(SENT_TO_HR_DETAIL)
})

it('says where a reply appears without pretending it arrives on its own', async () => {
  /**
   * This replaces a test that required the card to say nothing about a
   * reply at all. That was right while nothing replied — HR reading an
   * escalation was ON-21 and an employee seeing a reply was ON-22, and
   * neither was built, so the old wording ("HR has your question and
   * will reply to you here") left an employee waiting on this page for
   * something that could not come (ON-76).
   *
   * Both halves are built now, so the card may name the place. What it
   * still may not do is imply the reply turns up by itself: nothing
   * pushes to this page and nothing polls, so the only thing that makes
   * a reply visible is the button — and the card has to be the thing
   * that says so, not this test.
   *
   * **Read over the whole card, not the confirmation alone.** The old
   * promise was in two places: the confirmation, and the fallback answer
   * printed straight above the button, which comes from the Gateway. An
   * earlier version of this test scoped its assertions to the
   * confirmation's `<span>` and passed with "someone will reply to you
   * here" on screen in larger and earlier text.
   */
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))
  await findConfirmation()

  const card = screen.getByRole('region', { name: /you asked/i })
  // That the answer is inside what is being read, so the negative below
  // is made over the card's real text rather than over nothing.
  expect(card).toHaveTextContent(FELL_BACK.answer)
  expect(card.textContent).not.toMatch(/will reply|we will|notif|automatic/i)
  // And the thing it tells the employee to press is on the card.
  expect(
    within(card).getByRole('button', { name: CHECK_FOR_REPLY_LABEL }),
  ).toBeInTheDocument()
})

it('confirms the sending in words that cannot quietly change', () => {
  // The literal, like the fallback wording tests: a promise that a reply
  // turns up by itself creeping back in has to fail something.
  expect(SENT_TO_HR_DETAIL).toBe(
    'It is saved for HR to review. A reply does not arrive on its own — press ' +
      'Check for a reply to see it on this question.',
  )
})

it('names a control that exists, rather than telling the employee to press nothing', () => {
  /**
   * The copy and the control cannot drift apart. A sentence naming a
   * button nobody drew is worse than saying nothing: the employee goes
   * looking, finds no such thing, and is back to waiting for a reply
   * that will not arrive on its own.
   */
  expect(SENT_TO_HR_DETAIL).toContain(CHECK_FOR_REPLY_LABEL)
})

it('announces that the question reached HR', async () => {
  /**
   * The button the person just pressed disappears, which on a screen
   * reader can mean focus lands nowhere and nothing is said - so the
   * only thing confirming the press is a live region. Found by fault
   * injection: every other test here reads the text, and the text is
   * there whether or not anybody is told about it.
   */
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))

  expect(await findConfirmation()).toHaveAttribute('aria-live', 'polite')
})

it('replaces the button rather than disabling it', async () => {
  /**
   * A disabled button says "you cannot do this". What is true is "this
   * is done", and the two look identical while meaning opposite things.
   */
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))
  await screen.findByText(new RegExp(SENT_TO_HR_LABEL))

  expect(screen.queryByRole('button', { name: SEND_TO_HR_LABEL })).not.toBeInTheDocument()
})

it('cannot be pressed twice while it is being sent', async () => {
  const user = await askAndFallBack()
  const held = pending()

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))

  expect(screen.getByRole('button', { name: SEND_TO_HR_LABEL })).toBeDisabled()
  held.resolve(ESCALATION)
})

it('reports a failure to send and leaves the button there to try again', async () => {
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')))

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))

  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be reached/i)
  expect(screen.getByRole('button', { name: SEND_TO_HR_LABEL })).toBeEnabled()
})

it('shows the backend wording when it refuses to escalate', async () => {
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ detail: 'That answer could not be found.' }, 404),
  )

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))

  expect(await screen.findByRole('alert')).toHaveTextContent('That answer could not be found.')
})

it('sends only the fallback that was pressed', async () => {
  /**
   * Two fallbacks in the transcript, one sent. The other must still
   * offer its button - sharing one piece of state between them would
   * mark both as sent and lose the second question entirely.
   */
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  const user = await ask('First unanswerable question')
  await screen.findByText(FELL_BACK.answer)

  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...FELL_BACK, id: 99, answer: 'A second fallback answer.' }),
  )
  await user.type(screen.getByLabelText('Your question'), 'Second unanswerable question')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('A second fallback answer.')

  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))
  const buttons = screen.getAllByRole('button', { name: SEND_TO_HR_LABEL })
  expect(buttons).toHaveLength(2)
  await user.click(buttons[0])
  await screen.findByText(new RegExp(SENT_TO_HR_LABEL))

  expect(screen.getAllByRole('button', { name: SEND_TO_HR_LABEL })).toHaveLength(1)
})

it('sends the id of the fallback it belongs to, not the newest one', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  const user = await ask('First unanswerable question')
  await screen.findByText(FELL_BACK.answer)

  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...FELL_BACK, id: 99, answer: 'A second fallback answer.' }),
  )
  await user.type(screen.getByLabelText('Your question'), 'Second unanswerable question')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('A second fallback answer.')

  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))
  await user.click(screen.getAllByRole('button', { name: SEND_TO_HR_LABEL })[0])

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  const [, init] = fetchMock.mock.calls[2] as [string, RequestInit]
  expect(JSON.parse(init.body as string)).toEqual({ chat_log_id: FELL_BACK.id })
})

// --- failures, which are failures ---------------------------------------------

it('shows the backend wording when the server refuses the question', async () => {
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ detail: 'The answer could not be recorded. Please try again.' }, 500),
  )
  open()
  await ask()

  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('The answer could not be recorded.')
})

it('offers a retry for a server that broke', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Server fell over.' }, 500))
  open()
  const user = await ask()

  const again = await screen.findByRole('button', { name: 'Try again' })
  await user.click(again)

  expect(await screen.findByText(ANSWERED.answer)).toBeInTheDocument()
})

it('asks the same question again on retry, not an empty one', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Server fell over.' }, 500))
  open()
  const user = await ask('How many company holidays are there?')

  await user.click(await screen.findByRole('button', { name: 'Try again' }))

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  const [, init] = fetchMock.mock.calls[1] as [string, RequestInit]
  expect(JSON.parse(init.body as string)).toEqual({
    question: 'How many company holidays are there?',
  })
})

it('a retry replaces only the turn being retried', async () => {
  /**
   * Every other retry test has a single turn in the transcript, where
   * "replace the one that failed" and "replace all of them" do the same
   * thing. With two, they do not. Found by fault injection.
   */
  open()
  const user = await ask('First question')
  await screen.findByText(ANSWERED.answer)

  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Server fell over.' }, 500))
  await user.type(screen.getByLabelText('Your question'), 'Second question')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByRole('alert')

  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...ANSWERED, id: 16, answer: 'The second answer.' }),
  )
  await user.click(screen.getByRole('button', { name: 'Try again' }))

  expect(await screen.findByText('The second answer.')).toBeInTheDocument()
  // The first turn's answer is still there, not thrown back into waiting.
  expect(screen.getByText(ANSWERED.answer)).toBeInTheDocument()
  expect(screen.queryByText(WAITING_LABEL)).not.toBeInTheDocument()
})

it('offers no retry for a question the server will never accept', async () => {
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ detail: 'The question cannot be blank.' }, 422),
  )
  open()
  await ask()

  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
})

it('reports an unreachable server rather than failing silently', async () => {
  fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')))
  open()
  await ask()

  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be reached/i)
})

// --- a failure nobody planned for --------------------------------------------
//
// `ApiError` and `NetworkError` are the two the API client promises. Both
// of these are something else: a request the browser aborted, which the
// client rethrows untouched by design, and a `TypeError` from a reply
// whose headers could not be read. Rethrown out of an async event handler
// they reach nowhere React can render, and the turn sits in "Searching
// the HR documents…" for ever with nothing to press.

/** A reply that breaks while the client is reading it. */
function unreadableResponse(status = 500): Response {
  return {
    ok: false,
    status,
    headers: {
      get: () => {
        throw new TypeError('headers are not available')
      },
    },
    json: async () => ({ detail: 'Server fell over.' }),
  } as unknown as Response
}

it('turns a failure of a kind it has never seen into a turn that can be retried', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  fetchMock.mockImplementationOnce(async () => unreadableResponse())
  open()
  const user = await ask('How many company holidays are there?')

  // Not stuck: the turn failed, said so, and offers a way forward.
  expect(await screen.findByRole('alert')).toHaveTextContent(UNKNOWN_MESSAGE)
  expect(screen.queryByText(WAITING_LABEL)).not.toBeInTheDocument()

  const again = await screen.findByRole('button', { name: 'Try again' })
  await user.click(again)
  expect(await screen.findByText(ANSWERED.answer)).toBeInTheDocument()

  // And it is not swallowed: a bug nobody can see is a bug nobody fixes.
  expect(logged).toHaveBeenCalled()
})

it('recovers from an aborted request, which the client rethrows untouched', async () => {
  /**
   * The client's one documented escape hatch: an abort is the caller's
   * own doing, so it comes back as a `DOMException` rather than either of
   * the two classes this page used to check for. Anything that cancels a
   * request in the browser produces one.
   */
  vi.spyOn(console, 'error').mockImplementation(() => {})
  fetchMock.mockImplementationOnce(() =>
    Promise.reject(new DOMException('aborted', 'AbortError')),
  )
  open()
  await ask()

  expect(await screen.findByRole('alert')).toHaveTextContent(UNKNOWN_MESSAGE)
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
})

it('does not show an employee a message written for a developer', async () => {
  /**
   * A thrown `TypeError` carries wording like "undefined is not a
   * function", which tells an employee nothing and reads as though they
   * broke something. The two classes the client raises are worded for a
   * person, so theirs is shown as it is.
   */
  expect(messageFor(new TypeError('x.y is not a function'))).toBe(UNKNOWN_MESSAGE)
  expect(messageFor('a string nobody should have thrown')).toBe(UNKNOWN_MESSAGE)
  expect(messageFor(new ApiError(500, 'The answer could not be recorded.'))).toBe(
    'The answer could not be recorded.',
  )
  expect(messageFor(new NetworkError('The server could not be reached.'))).toBe(
    'The server could not be reached.',
  )
})

it('treats a failure it does not recognise as worth trying again', () => {
  /**
   * The opposite of a refusal: nothing is known about it, and "we do not
   * know it is permanent" has to mean the employee is left a way
   * forward rather than a dead end.
   */
  expect(canRetry(new TypeError('boom'))).toBe(true)
  expect(canRetry('a string nobody should have thrown')).toBe(true)
  expect(canRetry(undefined)).toBe(true)
})

it('keeps an unexpected failure to the turn it happened on', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  open()
  const user = await ask('First question')
  await screen.findByText(ANSWERED.answer)

  fetchMock.mockImplementationOnce(async () => unreadableResponse())
  await user.type(screen.getByLabelText('Your question'), 'Second question')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  await screen.findByRole('alert')
  // The answered turn is untouched, and the page still takes questions.
  expect(screen.getByText(ANSWERED.answer)).toBeInTheDocument()
  expect(logged).toHaveBeenCalled()
})

it('reports an unexpected failure to send to HR instead of freezing the button', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(() =>
    Promise.reject(new DOMException('aborted', 'AbortError')),
  )

  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))

  expect(await screen.findByRole('alert')).toHaveTextContent(UNKNOWN_MESSAGE)
  expect(screen.getByRole('button', { name: SEND_TO_HR_LABEL })).toBeEnabled()
  expect(logged).toHaveBeenCalled()
})

it('can ask again after a failure', async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Server fell over.' }, 500))
  open()
  const user = await ask('First question')
  await screen.findByRole('alert')

  await user.type(screen.getByLabelText('Your question'), 'Second question')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  expect(await screen.findByText(ANSWERED.answer)).toBeInTheDocument()
})

// --- which failures are worth trying again ------------------------------------

it('knows a network failure is worth another go', () => {
  expect(canRetry(new NetworkError('offline'))).toBe(true)
})

it('knows a refused question is not', () => {
  expect(canRetry(new ApiError(422, 'too long'))).toBe(false)
})

it('knows an ended session is not, because the page is about to change', () => {
  expect(canRetry(new ApiError(401, 'signed out'))).toBe(false)
})

it('knows a server that broke is', () => {
  expect(canRetry(new ApiError(500, 'oh dear'))).toBe(true)
})

// --- the length limit -----------------------------------------------------------

it('refuses to send a question longer than the backend will read', async () => {
  open()
  const box = screen.getByLabelText('Your question')
  await userEvent.setup().click(box)
  // Typed character by character would be two thousand keystrokes.
  await userEvent.setup().paste('x'.repeat(MAX_QUESTION_CHARACTERS + 1))

  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  expect(screen.getByText(/limited to 2000 characters/i)).toBeInTheDocument()
})

it('sends a question exactly at the limit', async () => {
  open()
  await userEvent.setup().click(screen.getByLabelText('Your question'))
  await userEvent.setup().paste('x'.repeat(MAX_QUESTION_CHARACTERS))

  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
})

it('uses the backend LLM Gateway limit', () => {
  /**
   * The literal, not the constant. The backend's
   * `MAX_QUESTION_CHARACTERS` is 2000 and there is no shared source for
   * the two to read it from, so this pins the number rather than
   * comparing the constant with itself — which would let both drift
   * together and pass.
   */
  expect(MAX_QUESTION_CHARACTERS).toBe(2000)
})

// --- who may open it --------------------------------------------------------------

it('is the page an HR administrator reaches too', async () => {
  open(HR_TOKEN)
  await ask()

  expect(await screen.findByText(ANSWERED.answer)).toBeInTheDocument()
})

// --- rating an answer (ON-19) -----------------------------------------------------
//
// "Thumbs up or thumbs down on an answer, logged for manual review." The
// acceptance criteria are that the thumbs are on each answer and that the
// rating is saved with the chat it belongs to, so these press the real
// buttons and read the real request.

/** What POST /api/chat/feedback answers with. */
function ratingSaved(chatLogId: number, rating: string) {
  return { chat_log_id: chatLogId, rating }
}

function thumbs() {
  return {
    up: screen.getByRole('button', { name: RATE_UP_LABEL }),
    down: screen.getByRole('button', { name: RATE_DOWN_LABEL }),
  }
}

it('offers both thumbs on an answer', async () => {
  open()
  await ask()
  await screen.findByText(ANSWERED.answer)

  expect(screen.getByText(RATING_LABEL)).toBeInTheDocument()
  expect(thumbs().up).toBeInTheDocument()
  expect(thumbs().down).toBeInTheDocument()
})

it('offers both thumbs on a fallback too', async () => {
  /**
   * A fallback is a saved answer, and whether declining to answer was
   * the right call is exactly what manual review wants to know.
   */
  await askAndFallBack()

  expect(thumbs().up).toBeInTheDocument()
  expect(thumbs().down).toBeInTheDocument()
})

it('offers no thumbs on a question that has not been answered yet', async () => {
  /** There is no chat log to file a verdict against until it lands. */
  pending()
  open()
  await ask()

  expect(screen.getByText(WAITING_LABEL)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: RATE_UP_LABEL })).not.toBeInTheDocument()
})

it('sends the rating with the id of the answer it is about', async () => {
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'up')))

  await user.click(thumbs().up)

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
  expect(url).toMatch(/\/chat\/feedback$/)
  expect(init.method).toBe('POST')
  expect(JSON.parse(init.body as string)).toEqual({ chat_log_id: ANSWERED.id, rating: 'up' })
})

it('sends a thumbs down as a thumbs down', async () => {
  /**
   * Both directions. A page that sent `up` whichever thumb was pressed
   * would pass the test above, and a complaint recorded as approval is
   * the one wrong value this table cannot afford.
   */
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'down')))

  await user.click(thumbs().down)

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  const [, init] = fetchMock.mock.calls[1] as [string, RequestInit]
  expect(JSON.parse(init.body as string)).toEqual({ chat_log_id: ANSWERED.id, rating: 'down' })
})

it('shows neither thumb as chosen before anybody votes', async () => {
  open()
  await ask()
  await screen.findByText(ANSWERED.answer)

  expect(thumbs().up).toHaveAttribute('aria-pressed', 'false')
  expect(thumbs().down).toHaveAttribute('aria-pressed', 'false')
})

it('shows which way the employee voted, once the server has saved it', async () => {
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'down')))

  await user.click(thumbs().down)

  await waitFor(() => expect(thumbs().down).toHaveAttribute('aria-pressed', 'true'))
  expect(thumbs().up).toHaveAttribute('aria-pressed', 'false')
})

it('makes the chosen thumb visibly chosen, not only chosen to a screen reader', async () => {
  /**
   * An employee has to be able to *see* which way they voted. The
   * `aria-pressed` test above passes with both thumbs drawn identically,
   * which is the same shape of gap as a fallback pill that turns red
   * while every assertion about its role still holds.
   */
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'up')))

  await user.click(thumbs().up)

  await waitFor(() => expect(thumbs().up).toHaveClass('oa-button--primary'))
  expect(thumbs().down).not.toHaveClass('oa-button--primary')
})

it('can be worked from the keyboard', async () => {
  /**
   * Real buttons, so Enter and Space activate them without this page
   * arranging anything — and a `div` with a click handler would fail
   * here while looking identical in every other test.
   */
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'up')))

  thumbs().up.focus()
  expect(thumbs().up).toHaveFocus()
  await user.keyboard('{Enter}')

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  expect(await screen.findByRole('button', { name: RATE_UP_LABEL })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
})

it('lets the employee change their mind, and moves the chosen thumb with it', async () => {
  /**
   * The server keeps one verdict per person per answer and a second
   * rating replaces the first, so neither thumb is ever disabled for
   * having been pressed.
   */
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'up')))
  await user.click(thumbs().up)
  await waitFor(() => expect(thumbs().up).toHaveAttribute('aria-pressed', 'true'))

  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'down')))
  await user.click(thumbs().down)

  await waitFor(() => expect(thumbs().down).toHaveAttribute('aria-pressed', 'true'))
  expect(thumbs().up).toHaveAttribute('aria-pressed', 'false')
  const [, init] = fetchMock.mock.calls[2] as [string, RequestInit]
  expect(JSON.parse(init.body as string)).toEqual({ chat_log_id: ANSWERED.id, rating: 'down' })
})

it('does not claim a vote was recorded when the server refused it', async () => {
  /**
   * The one that matters. A thumb drawn as pressed says "HR has your
   * verdict"; if the request was refused, the employee has told nobody
   * anything and believes otherwise.
   */
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ detail: 'That answer could not be found.' }, 404),
  )

  await user.click(thumbs().up)

  expect(await screen.findByRole('alert')).toHaveTextContent('That answer could not be found.')
  expect(thumbs().up).toHaveAttribute('aria-pressed', 'false')
  expect(thumbs().up).not.toHaveClass('oa-button--primary')
})

it('leaves both thumbs pressable after a refusal', async () => {
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')))

  await user.click(thumbs().up)
  await screen.findByRole('alert')

  expect(thumbs().up).toBeEnabled()
  expect(thumbs().down).toBeEnabled()
})

it('holds both thumbs while a vote is in flight', async () => {
  /**
   * Two requests racing would let the loser decide what the page shows,
   * which is how a thumbs-down ends up drawn as approval.
   */
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  const held = pending()

  await user.click(thumbs().up)

  expect(thumbs().up).toBeDisabled()
  expect(thumbs().down).toBeDisabled()
  held.resolve(ratingSaved(ANSWERED.id, 'up'))
  await waitFor(() => expect(thumbs().up).toHaveAttribute('aria-pressed', 'true'))
})

it('does not disturb the turn: no re-ask, and the citations stay', async () => {
  /**
   * Rating an answer is one POST. A page that re-read the turn, or threw
   * it back into "Searching the HR documents…", would cost the employee
   * the answer they were rating.
   */
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'up')))

  await user.click(thumbs().up)
  await waitFor(() => expect(thumbs().up).toHaveAttribute('aria-pressed', 'true'))

  expect(screen.getByText(ANSWERED.answer)).toBeInTheDocument()
  expect(screen.getByRole('list', { name: /drawn from/i })).toBeInTheDocument()
  expect(screen.queryByText(WAITING_LABEL)).not.toBeInTheDocument()
  // Two requests in all: the question, and the rating. Nothing re-asked.
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect((fetchMock.mock.calls[1] as [string, RequestInit])[0]).toMatch(/\/chat\/feedback$/)
})

it('rates the answer the thumb belongs to, not the newest one', async () => {
  /**
   * Two answers in the transcript, the older one rated. Sharing one
   * piece of state between them would file the verdict against the wrong
   * question — and the one person whose opinion is worth reading would
   * have it recorded about something else.
   */
  open()
  const user = await ask('First question')
  await screen.findByText(ANSWERED.answer)

  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...ANSWERED, id: 77, answer: 'A second answer.' }),
  )
  await user.type(screen.getByLabelText('Your question'), 'Second question')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('A second answer.')

  fetchMock.mockImplementationOnce(async () => jsonResponse(ratingSaved(ANSWERED.id, 'down')))
  await user.click(screen.getAllByRole('button', { name: RATE_DOWN_LABEL })[0])

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  const [, init] = fetchMock.mock.calls[2] as [string, RequestInit]
  expect(JSON.parse(init.body as string)).toEqual({ chat_log_id: ANSWERED.id, rating: 'down' })
  // And only that answer's thumb is pressed.
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: RATE_DOWN_LABEL })[0]).toHaveAttribute(
      'aria-pressed',
      'true',
    ),
  )
  expect(screen.getAllByRole('button', { name: RATE_DOWN_LABEL })[1]).toHaveAttribute(
    'aria-pressed',
    'false',
  )
})

it('says what a rating is for, which is a person reading it', async () => {
  /**
   * "Logged for manual review, not used for automatic retraining" is the
   * contracts' rule and also the honest answer to "what happens if I
   * press this?". The literal, so it cannot quietly become a promise
   * that the assistant learns from the vote — which nothing does.
   */
  expect(RATING_HELPER).toBe('Ratings are read by HR. They do not change the assistant.')

  open()
  await ask()
  await screen.findByText(ANSWERED.answer)

  expect(screen.getByText(RATING_HELPER)).toBeInTheDocument()
})

it('reports an unexpected failure rating an answer instead of freezing the thumbs', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  open()
  const user = await ask()
  await screen.findByText(ANSWERED.answer)
  fetchMock.mockImplementationOnce(() => Promise.reject(new DOMException('aborted', 'AbortError')))

  await user.click(thumbs().up)

  expect(await screen.findByRole('alert')).toHaveTextContent(UNKNOWN_MESSAGE)
  expect(thumbs().up).toBeEnabled()
  expect(logged).toHaveBeenCalled()
})

// --- the employee sees HR's reply (ON-22, E4) -------------------------------------
//
// `GET /api/escalations` serves an employee their own escalations and
// nobody else's, and each row carries the chat log it was opened on — so a
// reply can be shown against the question it answers rather than in a list
// of its own. Nothing pushes and nothing polls, so the employee presses a
// button; these cover that, the two outcomes, and the request failing.

const OPEN_ESCALATION = {
  id: 4,
  chat_log_id: FELL_BACK.id,
  question: 'How much paid time off do I accrue?',
  status: 'open',
  hr_reply: null,
  created_at: '2026-11-17T12:00:00Z',
  resolved_at: null,
  employee: { id: 1, full_name: 'Alex Rivera' },
}

const HR_ANSWER = 'You accrue eighteen days in your fourth year. Payroll can confirm it.'

const RESOLVED_ESCALATION = {
  ...OPEN_ESCALATION,
  status: 'resolved',
  hr_reply: HR_ANSWER,
  resolved_at: '2026-11-18T09:30:00Z',
}

/** Ask, fall back, and send the question to HR. */
async function askFallBackAndSend() {
  const user = await askAndFallBack()
  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))
  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))
  await findConfirmation()
  return user
}

it('does not read the escalations when the page opens', () => {
  /**
   * The transcript lives in this page's state and nowhere else, so a
   * freshly opened page has no turns for a reply to belong to: every row
   * fetched then would match nothing on screen. A request whose result
   * cannot be shown is one nobody can tell happened, which is how a
   * mount fetch becomes a polling loop later.
   */
  open()

  expect(fetchMock).not.toHaveBeenCalled()
})

it('offers no way to check for a reply before the question is with HR', async () => {
  /** There is no escalation yet, so there is nothing a reply is against. */
  await askAndFallBack()

  expect(screen.queryByRole('button', { name: CHECK_FOR_REPLY_LABEL })).not.toBeInTheDocument()
})

it('offers no way to check for a reply on an answered question', async () => {
  open()
  await ask()
  await screen.findByText(ANSWERED.answer)

  expect(screen.queryByRole('button', { name: CHECK_FOR_REPLY_LABEL })).not.toBeInTheDocument()
})

it('reads the escalations through GET /api/escalations when asked to', async () => {
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(async () => jsonResponse([OPEN_ESCALATION]))

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  const [url, init] = fetchMock.mock.calls[2] as [string, RequestInit]
  expect(url).toMatch(/\/escalations$/)
  expect(init.method).toBe('GET')
  expect((init.headers as Record<string, string>).Authorization).toMatch(/^Bearer /)
})

it("shows HR's reply once the escalation is resolved", async () => {
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(async () => jsonResponse([RESOLVED_ESCALATION]))

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  expect(await screen.findByText(HR_ANSWER)).toBeInTheDocument()
  expect(screen.getByText(HR_REPLY_LABEL)).toBeInTheDocument()
})

it("puts HR's reply on the question it answers", async () => {
  /**
   * Two questions sent to HR, one of them answered. The reply carries
   * the chat log it belongs to, so it has to appear inside that
   * question's card and not the other one — which is the whole of what
   * E4 means by "in the chat page".
   */
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  const user = await ask('First unanswerable question')
  await screen.findByText(FELL_BACK.answer)

  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...FELL_BACK, id: 99, answer: 'A second fallback answer.' }),
  )
  await user.type(screen.getByLabelText('Your question'), 'Second unanswerable question')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('A second fallback answer.')

  // Send both.
  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))
  await user.click(screen.getAllByRole('button', { name: SEND_TO_HR_LABEL })[0])
  fetchMock.mockImplementationOnce(async () => jsonResponse({ ...ESCALATION, id: 5, chat_log_id: 99 }, 201))
  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: CHECK_FOR_REPLY_LABEL })).toHaveLength(2),
  )

  // HR has answered the second question only.
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse([
      OPEN_ESCALATION,
      { ...RESOLVED_ESCALATION, id: 5, chat_log_id: 99, hr_reply: HR_ANSWER },
    ]),
  )
  await user.click(screen.getAllByRole('button', { name: CHECK_FOR_REPLY_LABEL })[1])
  await screen.findByText(HR_ANSWER)

  const cards = screen.getAllByRole('region', { name: /you asked/i })
  expect(cards[1]).toHaveTextContent(HR_ANSWER)
  expect(cards[0]).not.toHaveTextContent(HR_ANSWER)
})

it('ignores a reply to a different question', async () => {
  /**
   * The list is every escalation this employee has, not this turn's. A
   * page that took the first row with a reply in it would show somebody
   * their answer about parking under their question about holiday.
   */
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(async () =>
    jsonResponse([{ ...RESOLVED_ESCALATION, id: 9, chat_log_id: 4242 }]),
  )

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  expect(await screen.findByText(NO_REPLY_YET)).toBeInTheDocument()
  expect(screen.queryByText(HR_ANSWER)).not.toBeInTheDocument()
})

it('says so plainly when HR has not replied yet', async () => {
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(async () => jsonResponse([OPEN_ESCALATION]))

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  expect(await screen.findByText(NO_REPLY_YET)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL })).toBeEnabled()
})

it('says nothing about a reply before anybody has looked', async () => {
  /**
   * "HR has not replied yet" is something this page knows only after a
   * check. Showing it from the start would be a claim made out of an
   * absence of information.
   */
  await askFallBackAndSend()

  expect(screen.queryByText(NO_REPLY_YET)).not.toBeInTheDocument()
})

it('replaces the button with the reply rather than leaving both', async () => {
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(async () => jsonResponse([RESOLVED_ESCALATION]))

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))
  await screen.findByText(HR_ANSWER)

  expect(screen.queryByRole('button', { name: CHECK_FOR_REPLY_LABEL })).not.toBeInTheDocument()
})

it("announces HR's reply, because it appears where the button was", async () => {
  /**
   * The control that had focus is gone when the reply replaces it, so
   * the change has to announce itself. Every other test here reads the
   * text, and the text is there whether or not anybody is told about it.
   *
   * **Asserted on the reply's own block, not on any ancestor with the
   * attribute.** `closest('[aria-live]')` was the first version of this
   * and it passed with the attribute deleted: the transcript `<ol>` is
   * itself a polite live region, so `closest` walked up and found that
   * instead. Found by fault injection, which is the only reason this
   * line is the one it is.
   */
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(async () => jsonResponse([RESOLVED_ESCALATION]))

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  const live = (await screen.findByText(HR_ANSWER)).parentElement
  expect(live).toHaveAttribute('aria-live', 'polite')
  // And it is the reply's block rather than something that contains it.
  expect(live).toHaveTextContent(HR_REPLY_LABEL)
})

it('cannot be pressed twice while it is checking', async () => {
  const user = await askFallBackAndSend()
  const held = pending()

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  expect(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL })).toBeDisabled()
  held.resolve([RESOLVED_ESCALATION])
  await screen.findByText(HR_ANSWER)
})

it('reports a failed check and leaves the button there to try again', async () => {
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')))

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  expect(await screen.findByRole('alert')).toHaveTextContent(/could not be reached/i)
  expect(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL })).toBeEnabled()
})

it('a failed check does not stop the employee asking another question', async () => {
  /**
   * The chat is the thing that must keep working. A reply this page
   * could not fetch is one turn's button that failed, not a page that is
   * over.
   */
  const user = await askFallBackAndSend()
  fetchMock.mockImplementationOnce(async () => jsonResponse({ detail: 'Server fell over.' }, 500))
  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))
  await screen.findByRole('alert')

  fetchMock.mockImplementationOnce(async () => jsonResponse(ANSWERED))
  await user.type(screen.getByLabelText('Your question'), 'Another question')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  expect(await screen.findByText(ANSWERED.answer)).toBeInTheDocument()
})

it('survives a reply list that is not a list', async () => {
  /**
   * Not hypothetical here: the default `fetch` stub in this file answers
   * every unscripted request with one answer object. A page that called
   * `.filter` on whatever came back and let the `TypeError` out of an
   * async handler would freeze the button on a spinner with nothing to
   * press (ON-75).
   */
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  const user = await askFallBackAndSend()

  await user.click(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL }))

  expect(await screen.findByRole('alert')).toHaveTextContent(UNKNOWN_MESSAGE)
  expect(screen.getByRole('button', { name: CHECK_FOR_REPLY_LABEL })).toBeEnabled()
  expect(logged).toHaveBeenCalled()
})

it('checks the question whose button was pressed, not all of them', async () => {
  /**
   * Two questions with HR, one checked. A shared piece of state would
   * put "HR has not replied yet" under both — or worse, one question's
   * reply under the other.
   */
  fetchMock.mockImplementationOnce(async () => jsonResponse(FELL_BACK))
  open()
  const user = await ask('First unanswerable question')
  await screen.findByText(FELL_BACK.answer)

  fetchMock.mockImplementationOnce(async () =>
    jsonResponse({ ...FELL_BACK, id: 99, answer: 'A second fallback answer.' }),
  )
  await user.type(screen.getByLabelText('Your question'), 'Second unanswerable question')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByText('A second fallback answer.')

  fetchMock.mockImplementationOnce(async () => jsonResponse(ESCALATION, 201))
  await user.click(screen.getAllByRole('button', { name: SEND_TO_HR_LABEL })[0])
  fetchMock.mockImplementationOnce(async () => jsonResponse({ ...ESCALATION, id: 5, chat_log_id: 99 }, 201))
  await user.click(screen.getByRole('button', { name: SEND_TO_HR_LABEL }))
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: CHECK_FOR_REPLY_LABEL })).toHaveLength(2),
  )

  fetchMock.mockImplementationOnce(async () => jsonResponse([OPEN_ESCALATION]))
  await user.click(screen.getAllByRole('button', { name: CHECK_FOR_REPLY_LABEL })[0])

  expect(await screen.findByText(NO_REPLY_YET)).toBeInTheDocument()
  expect(screen.getAllByText(NO_REPLY_YET)).toHaveLength(1)
})
