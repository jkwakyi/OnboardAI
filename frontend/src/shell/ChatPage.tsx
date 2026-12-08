/**
 * The Chat Page (ON-48, ON-19, ON-22).
 *
 * An employee types a question, and gets back either an answer with the
 * sections it came from, or a message directing them to HR. Both roles
 * reach it — the contracts put the HR administrator on this page too,
 * and the rail gives them Chat as well.
 *
 * **Rating an answer must not disturb the turn (ON-19).** The thumbs are
 * a `POST /api/chat/feedback` and nothing else: no reload, no re-ask,
 * and the citations stay where they are. Only the thumb that the server
 * says it recorded is drawn as pressed, so a refused vote cannot read as
 * a saved one.
 *
 * **HR's reply is read when the page opens, and again when the employee
 * asks (ON-22, E4).** The contracts define nine endpoints and none of
 * them pushes anything, so there is nothing for this page to listen to.
 * It could poll; it does not, because a page that re-reads every
 * escalation on a timer is a load nobody asked for and a decision nobody
 * wrote down. So `GET /api/escalations` is read once on mount and again
 * on a press, and every place a reply is shown says in words that it
 * does not arrive on its own.
 *
 * **A reply has to survive the tab being closed, which is the whole of
 * ON-22.** The transcript lives in this page's state and nowhere else
 * (TD-33), so an employee who escalates a question, closes the tab and
 * comes back tomorrow has no turn for a reply to belong to — and
 * `navigation.ts` gives them no other page to look on, because the HR
 * Inbox is HR's. A reply drawn only against an on-screen turn is
 * therefore a reply they can never see, which is the situation before
 * ON-21 and ON-22, where a question sent to HR vanished.
 *
 * So the read feeds two places. A question still in the transcript keeps
 * its reply on its own turn, where the question it answers is already
 * above it. Every escalation with no turn on screen is listed in a panel
 * of its own instead, quoting the question it was opened on — which the
 * escalation itself carries, so a reply can stand without the
 * conversation that produced it. One question is never in both: the panel
 * leaves out any chat log the transcript is already showing.
 *
 * **The read failing must not stop anybody asking a question.** Answering
 * questions is what this page is for, so a list of escalations it could
 * not fetch is one line in one panel with a button to try again, and
 * nothing else on the page changes.
 *
 * **A fallback is not a failure, and must not look like one.** The
 * contracts are explicit that a timeout, a provider error, invalid
 * output from the model and no good match are all `200` with
 * `fallback: true`. Styling that like an error teaches people that the
 * assistant is broken when it is in fact doing the one thing it exists
 * to do: declining to invent a policy. So a fallback is drawn as a
 * normal turn in the conversation with a quiet "No answer found" pill,
 * and the page keeps a red alert for the things that really did fail —
 * the network, a refusal, a server that broke.
 *
 * **The transcript lives in this page and nowhere else.** The backend
 * saves every chat (ON-47), but the contracts define exactly nine
 * endpoints and none of them reads chat history back, so there is
 * nothing to restore from and nothing here pretends otherwise: a reload
 * starts with no conversation in it. Inventing a tenth endpoint to fix
 * that is not this ticket's to do — which is exactly why the escalation
 * panel quotes the question out of the escalation rather than trying to
 * rebuild the turn it came from.
 *
 * **No failure is rethrown from a handler here (ON-75).** The two classes
 * the API client promises are not the only things that can go wrong — a
 * bug on this page, a reply the client could not read, an aborted
 * request — and a throw out of an async event handler reaches nowhere
 * React can render. The turn then sits in "Searching the HR documents…"
 * for ever with nothing to press. So every failure becomes a failed turn
 * the employee can retry, and the unexpected ones are logged for whoever
 * has to find them.
 *
 * **The wait can be twenty seconds.** That is the LLM Gateway's timeout
 * and the worst case is a model that never answers, so the pending turn
 * is a visible part of the transcript saying the question is being
 * looked up, rather than a spinner on a button that leaves the page
 * looking frozen.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  ApiError,
  MAX_QUESTION_CHARACTERS,
  NetworkError,
  UNKNOWN_MESSAGE,
  askQuestion,
  sendToHr,
  type ChatAnswer,
  type Citation,
} from '../api'
// From the modules rather than the package, as InboxPage does for the
// same reason: `../api/index.ts` re-exports what earlier tickets needed
// and adding to that list means editing a file these tickets do not own.
// Same objects either way.
import { rateAnswer, type Rating } from '../api/chat'
import { listEscalations, type EscalationDetail } from '../api/escalations'
import { Button, Card, CitationChip, EmptyState, FormField, StatusPill } from '../components'
import { Inbox, MessageSquare, SearchX } from '../components/icons'
import { useSession } from '../session/SessionContext'
import './ChatPage.css'

/** One exchange, from the moment it is sent. */
export type Turn =
  | { state: 'waiting'; id: string; question: string }
  | { state: 'answered'; id: string; question: string; answer: ChatAnswer }
  | { state: 'failed'; id: string; question: string; message: string; canRetry: boolean }

/**
 * Whether a fallback has been sent to HR, kept per chat log (ON-20).
 *
 * Keyed by the chat log's id rather than carried on the turn, because
 * that id is what the escalation points at: the backend returns the
 * existing escalation if the same one is sent twice, so the key here and
 * the key there are the same thing.
 */
export type Escalated =
  | { state: 'sending' }
  | { state: 'sent' }
  | { state: 'failed'; message: string }

/**
 * How an answer has been rated, kept per chat log (ON-19).
 *
 * Keyed by the chat log's id for the reason `Escalated` is: the id is
 * what the verdict is filed against on the server, so the key here and
 * the key there are the same thing, and two answers in the transcript
 * cannot share one state.
 *
 * `saved` carries the rating the *server* reported rather than the one
 * that was sent. They are the same thing today; keeping the server's is
 * what stops the pressed thumb being a guess.
 */
export type Rated =
  | { state: 'saving'; rating: Rating }
  | { state: 'saved'; rating: Rating }
  | { state: 'failed'; rating: Rating; message: string }

/**
 * What came back the last time this question was checked for a reply
 * (ON-22, E4).
 *
 * `none` means the check succeeded and there was no reply yet, which is
 * a different thing from never having looked — so a question that has
 * not been checked has no entry at all, and the page says nothing about
 * it rather than saying there is no reply.
 */
export type HrReply =
  | { state: 'checking' }
  | { state: 'none' }
  | { state: 'replied'; text: string }
  | { state: 'failed'; message: string }

/**
 * What this page knows about the employee's escalations (ON-22, E4).
 *
 * Three things that genuinely coexist rather than one of three states:
 * rows already read, a read in flight, and a read that failed. A union
 * would have to drop the rows to say "reading", and the list would then
 * empty itself every time the employee pressed the button to refresh it.
 *
 * `rows` is null until a read has succeeded — which is a different thing
 * from an employee with no escalations, whose `rows` is an empty list.
 * The panel says nothing at all about the second and says it is looking
 * for the first.
 */
export interface WithHr {
  /** A read is in flight. */
  reading: boolean
  /** The last successful read, or null before there has been one. */
  rows: EscalationDetail[] | null
  /** Why the last read failed, when it did. */
  message?: string
}

/** Before the mount read has answered. */
export const WITH_HR_FIRST_READ: WithHr = { reading: true, rows: null }

export const EMPTY_TITLE = 'Ask about anything in the HR documents'
export const EMPTY_DESCRIPTION =
  'Answers come only from documents HR has approved and uploaded, and every answer shows which ones it used.'

/** Shown on a turn the AI path declined to answer. */
export const FALLBACK_LABEL = 'No answer found'

/**
 * What the page says about where a question goes (ON-76).
 *
 * Every question is stored against the person who asked it so that HR
 * can read it (ON-47), and the page said nothing about it at all. People
 * ask an HR assistant things they would not ask a colleague, and finding
 * out afterwards that it was all kept is the kind of surprise that stops
 * them using it.
 *
 * One sentence, and only what is true today. The retention period is
 * Jared's decision of 7 December 2026: questions and their answers are
 * kept for 90 days so HR can review them.
 *
 * **Ninety days is policy, not something this code does.** No job
 * deletes a chat log, here or on the server, so nothing enforces the
 * period yet — which is why the sentence says the questions are kept for
 * 90 days and stops there. It must not say they are deleted afterwards:
 * that would describe behaviour nobody has built.
 */
export const PRIVACY_NOTICE =
  'Questions you ask are saved for HR to review, and kept for 90 days.'

/** How to work the box, under the box. */
export const COMPOSER_HELPER = `${PRIVACY_NOTICE} Press Enter to send, Shift+Enter for a new line.`

/** The button, and what replaces it once the question is with HR. */
export const SEND_TO_HR_LABEL = 'Send to HR'
export const SENT_TO_HR_LABEL = 'Sent to HR'

/**
 * What the confirmation may claim (ON-76, extended by ON-22).
 *
 * It once said "HR has your question and will reply to you here".
 * Nothing replied and nothing arrived: ON-21 and ON-22 were both
 * unbuilt, so an employee who believed it waited on this page for
 * something that could not come. ON-76 cut it back to what had happened
 * and promised nothing.
 *
 * Both halves exist now, so the sentence may say where a reply appears —
 * and it says the rest of the truth with it. Nothing pushes a reply to
 * this page and nothing polls for one, so a reply becomes visible when
 * the employee presses the button this sentence names. It must not be
 * softened into implying the reply turns up by itself: that is the
 * promise ON-76 removed, in a new costume.
 */
export const SENT_TO_HR_DETAIL =
  'It is saved for HR to review. A reply does not arrive on its own — press ' +
  'Check for a reply to see it on this question. It is also listed under ' +
  'Your questions with HR when you open this page again.'

/** The thumbs, and the question above them (ON-19). */
export const RATING_LABEL = 'Was this answer helpful?'
export const RATE_UP_LABEL = 'Helpful'
export const RATE_DOWN_LABEL = 'Not helpful'

/**
 * What the thumbs are for, said where somebody can read it.
 *
 * "Logged for manual review, not used for automatic retraining" is the
 * contracts' rule, and it is also the honest answer to "what happens if
 * I press this?". An employee pressing thumbs-down on a wrong answer is
 * entitled to know that nothing retrains and that a person reads it.
 */
export const RATING_HELPER = 'Ratings are read by HR. They do not change the assistant.'

/** The button that looks for HR's reply, and what it finds (ON-22, E4). */
export const CHECK_FOR_REPLY_LABEL = 'Check for a reply'
export const HR_REPLY_LABEL = 'HR reply'
export const NO_REPLY_YET = 'HR has not replied yet.'

/**
 * The panel of questions already with HR, and its own button (ON-22, E4).
 *
 * This is where a reply is found by an employee who closed the tab: the
 * transcript is gone, so the question is quoted from the escalation and
 * the reply stands under it. "Check for replies", plural, because this
 * one re-reads the whole list rather than one question — a different act
 * from `CHECK_FOR_REPLY_LABEL` on a turn, and a different label so the
 * two cannot be mistaken for each other on screen or in a test.
 */
export const WITH_HR_LABEL = 'Your questions with HR'
export const CHECK_FOR_REPLIES_LABEL = 'Check for replies'
export const WITH_HR_READING = 'Looking for replies from HR…'

/**
 * What the panel may claim about how a reply gets there.
 *
 * Both halves are true of the code as written: the list is read on mount
 * and on a press, and nothing else makes a reply appear. It must not be
 * softened into implying the page keeps itself up to date — nothing
 * pushes to this page and nothing polls, and a sentence that suggests
 * otherwise is the promise ON-76 removed from the escalation
 * confirmation, moved to a new place.
 */
export const WITH_HR_DETAIL =
  'A reply does not arrive on its own. This list is read when the page opens, ' +
  'and again when you press Check for replies.'

/**
 * What a question is labelled as while it is in flight.
 *
 * It says the sources are being searched rather than "thinking", because
 * that is what is actually happening for most of the wait and because an
 * assistant that says it is thinking is an assistant pretending to be a
 * person.
 */
export const WAITING_LABEL = 'Searching the HR documents…'

/**
 * Whether asking the same question again could work.
 *
 * A question the server refused will be refused identically however many
 * times it is sent, and offering a retry for one wastes the person's
 * time twice. A request that failed — the network, a server that broke —
 * is worth another go.
 */
export function canRetry(failure: unknown): boolean {
  if (failure instanceof NetworkError) return true
  if (failure instanceof ApiError) {
    // 422 is a question this server will not take: blank, or too long.
    // 401 has already signed the person out from the API client.
    return ![401, 422].includes(failure.status)
  }
  // Anything else is a failure nobody planned for, and nothing is known
  // about it — least of all that it is permanent. A dead end is the one
  // outcome that cannot be right, so the retry is offered (ON-75).
  return true
}

/**
 * What to show the person for a failure (ON-75).
 *
 * `ApiError` and `NetworkError` carry wording written for them — the
 * backend's own `detail` where it sent one. Anything else carries wording
 * written for a developer: "undefined is not a function" tells an
 * employee nothing and reads as though they broke something, so it is
 * replaced rather than shown.
 */
export function messageFor(failure: unknown): string {
  if (failure instanceof ApiError || failure instanceof NetworkError) return failure.message
  return UNKNOWN_MESSAGE
}

/**
 * Put an unexpected failure where a developer can find it.
 *
 * Nothing is rethrown from the handlers below, which is the point: a
 * throw out of an async event handler reaches nowhere React can render
 * and leaves the turn frozen. But a failure that is neither reported to
 * the person nor recorded anywhere is one nobody will ever fix, so the
 * two expected classes pass quietly and everything else is logged.
 */
function reportUnexpected(failure: unknown): void {
  if (failure instanceof ApiError || failure instanceof NetworkError) return
  console.error('OnboardAI chat: unexpected failure handling a turn', failure)
}

/**
 * The replies in a list of escalations, keyed by the answer each is about.
 *
 * Only rows that carry a reply. An open escalation contributes nothing,
 * because "HR has not replied yet" under a turn whose button nobody
 * pressed is a claim made out of a read the employee did not ask for —
 * and the page's rule is that an unchecked question says nothing about a
 * reply at all.
 *
 * Last row wins, for the reason the per-question check takes `at(-1)`: a
 * question sent to HR twice has two rows, and the one shown is the last
 * the server listed, in the order the server listed them.
 */
export function repliesIn(rows: EscalationDetail[]): Record<number, HrReply> {
  const found: Record<number, HrReply> = {}
  for (const row of rows) {
    if (row.chat_log_id !== null && row.hr_reply !== null) {
      found[row.chat_log_id] = { state: 'replied', text: row.hr_reply }
    }
  }
  return found
}

/**
 * The chat logs the transcript is showing right now.
 *
 * Answered turns only: a turn still waiting, or one that failed, has no
 * chat log at all — the id comes back with the answer — so there is
 * nothing an escalation could be matched against.
 */
export function answeredIds(turns: Turn[]): Set<number> {
  return new Set(turns.flatMap((turn) => (turn.state === 'answered' ? [turn.answer.id] : [])))
}

/**
 * The escalations to list in the panel, in the order they are listed.
 *
 * Left out: any escalation whose chat log is still in the transcript.
 * That question keeps its reply on its own turn, directly under the
 * answer it was escalated from, and listing it here as well would put
 * the same reply on screen twice. An escalation whose `chat_log_id` is
 * null can match no turn, so it is always the panel's.
 *
 * Replied first. The reason an employee opens this page the next day is
 * to find out whether HR answered, and a reply below nine open questions
 * is a reply they scroll past. Inside each group the order is the
 * server's — open ones longest-wait first — because `sort` is stable, so
 * the queue order `GET /api/escalations` returns is kept rather than
 * reinvented here.
 */
export function withHrRows(
  rows: EscalationDetail[],
  onScreen: ReadonlySet<number>,
): EscalationDetail[] {
  return rows
    .filter((row) => row.chat_log_id === null || !onScreen.has(row.chat_log_id))
    .sort((first, second) => Number(second.hr_reply !== null) - Number(first.hr_reply !== null))
}

/** A citation's two lines: which document, and where in it. */
export function citationLabels(citation: Citation): { title: string; location: string } {
  return {
    title: citation.document ?? 'Approved HR document',
    // The backend sends null when the section had no heading of its own.
    // Its id is the only other thing that identifies it, and a number on
    // its own is not a location, so it is labelled as one.
    location: citation.heading ?? `Section ${citation.section_id}`,
  }
}

export default function ChatPage() {
  const { api, session } = useSession()
  // `GET /api/escalations` serves two different lists: an employee their
  // own escalations, and an HR administrator the whole queue — one
  // endpoint with two readers, which is what the contracts specify. This
  // panel is the employee half of it (ON-22), so it is gated on the role
  // rather than on the endpoint. Without the gate an HR administrator,
  // whose landing page is also /chat, saw every employee's question under
  // the heading "Your questions with HR". HR reads escalations in the
  // Inbox (ON-21), where they are labelled as other people's and carry
  // the reply box.
  const isEmployee = session?.role === 'employee'
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const [escalated, setEscalated] = useState<Record<number, Escalated>>({})
  const [rated, setRated] = useState<Record<number, Rated>>({})
  const [replies, setReplies] = useState<Record<number, HrReply>>({})
  const [withHr, setWithHr] = useState<WithHr>(WITH_HR_FIRST_READ)
  const nextId = useRef(0)
  const latest = useRef<HTMLDivElement | null>(null)

  const waiting = turns.some((turn) => turn.state === 'waiting')
  const question = draft.trim()
  const tooLong = draft.length > MAX_QUESTION_CHARACTERS
  const ready = question !== '' && !tooLong && !waiting

  // The newest turn, once it lands. Without this a long answer pushes the
  // question off the top and the page looks as though nothing happened.
  useEffect(() => {
    latest.current?.scrollIntoView({ block: 'nearest' })
  }, [turns])

  const send = useCallback(
    async (asked: string, id: string): Promise<void> => {
      try {
        const answer = await askQuestion(api, asked)
        setTurns((current) =>
          current.map((turn) =>
            turn.id === id ? { state: 'answered', id, question: asked, answer } : turn,
          ),
        )
      } catch (failure) {
        // Every failure, not only the two the API client promises. A
        // rethrow from here goes into an async event handler, which is
        // nowhere React can render it, and the turn then sits in
        // "Searching the HR documents…" for ever with nothing to press
        // (ON-75). Whatever it was, it is one failed turn.
        reportUnexpected(failure)
        setTurns((current) =>
          current.map((turn) =>
            turn.id === id
              ? {
                  state: 'failed',
                  id,
                  question: asked,
                  message: messageFor(failure),
                  canRetry: canRetry(failure),
                }
              : turn,
          ),
        )
      }
    },
    [api],
  )

  const ask = useCallback(() => {
    if (!ready) return
    const id = `turn-${nextId.current++}`
    setTurns((current) => [...current, { state: 'waiting', id, question }])
    setDraft('')
    void send(question, id)
  }, [question, ready, send])

  const escalate = useCallback(
    async (chatLogId: number): Promise<void> => {
      setEscalated((current) => ({ ...current, [chatLogId]: { state: 'sending' } }))
      try {
        await sendToHr(api, chatLogId)
        setEscalated((current) => ({ ...current, [chatLogId]: { state: 'sent' } }))
      } catch (failure) {
        // As above: any failure leaves the button there to press again,
        // because a rethrow leaves it spinning for ever instead.
        reportUnexpected(failure)
        setEscalated((current) => ({
          ...current,
          [chatLogId]: { state: 'failed', message: messageFor(failure) },
        }))
      }
    },
    [api],
  )

  const rate = useCallback(
    async (chatLogId: number, rating: Rating): Promise<void> => {
      setRated((current) => ({ ...current, [chatLogId]: { state: 'saving', rating } }))
      try {
        const saved = await rateAnswer(api, chatLogId, rating)
        // The server's own answer. A thumb drawn as pressed is a claim
        // that the verdict was recorded, so the claim is made from what
        // came back rather than from what was sent.
        setRated((current) => ({
          ...current,
          [chatLogId]: { state: 'saved', rating: saved.rating },
        }))
      } catch (failure) {
        // As with the other handlers here: any failure, not only the two
        // the API client promises, and nothing is rethrown (ON-75). The
        // thumb stays unpressed, because it was not recorded.
        reportUnexpected(failure)
        setRated((current) => ({
          ...current,
          [chatLogId]: { state: 'failed', rating, message: messageFor(failure) },
        }))
      }
    },
    [api],
  )

  /**
   * Read the escalations, and put what came back where it is shown.
   *
   * Every escalation this token's holder may read, which for an employee
   * is their own and only their own — the server decides that from the
   * `users` table, so there is nothing to ask for and nothing for this
   * page to filter by person.
   *
   * One read serves both places a reply can appear, so pressing either
   * button refreshes the panel and every turn on screen rather than
   * leaving one of them showing something older than the other.
   *
   * **The shape is checked here, once, at the boundary.** The rows are
   * filtered and sorted in two places below and the panel renders from
   * them, so a reply that is not a list would throw inside a render —
   * which takes the whole page down rather than failing one request. A
   * `TypeError` raised here is reported like any other unexpected
   * failure (ON-75): the employee is told, and the page keeps working.
   */
  const readWithHr = useCallback(
    async (signal?: AbortSignal): Promise<EscalationDetail[]> => {
      const mine = await listEscalations(api, { signal })
      if (!Array.isArray(mine)) {
        throw new TypeError('GET /api/escalations did not answer with a list of escalations.')
      }
      setWithHr({ reading: false, rows: mine })
      setReplies((current) => ({ ...current, ...repliesIn(mine) }))
      return mine
    },
    [api],
  )

  /**
   * The panel's own read: on mount, and whenever its button is pressed.
   *
   * The rows already read are kept while a new read is in flight, so a
   * refresh does not empty the list the employee is reading. A failure
   * is the panel's line to carry and nothing else on the page changes —
   * asking questions is what this page is for.
   */
  const refreshWithHr = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setWithHr((current) => ({ ...current, reading: true, message: undefined }))
      try {
        await readWithHr(signal)
      } catch (failure) {
        // Our own abort on unmount, not a failure to report to anybody.
        if (failure instanceof DOMException && failure.name === 'AbortError') return
        reportUnexpected(failure)
        setWithHr((current) => ({ ...current, reading: false, message: messageFor(failure) }))
      }
    },
    [readWithHr],
  )

  // Once, when the page opens. Not on a timer: nothing here polls, and
  // the two buttons are what reads it again (ON-22). Aborted on unmount,
  // so a page the employee has left does not come back to set state.
  useEffect(() => {
    if (!isEmployee) return
    const controller = new AbortController()
    void refreshWithHr(controller.signal)
    return () => {
      controller.abort()
    }
  }, [isEmployee, refreshWithHr])

  const checkForReply = useCallback(
    async (chatLogId: number): Promise<void> => {
      setReplies((current) => ({ ...current, [chatLogId]: { state: 'checking' } }))
      try {
        const mine = await readWithHr()
        // The reply belongs against the question it answers: an
        // escalation carries the chat log it was opened on, which is the
        // fallback turn on screen. `at(-1)` rather than `find`, because
        // a question sent to HR twice has two rows: the one shown is the
        // last the server listed, in the order the server listed them.
        //
        // Set here as well as by `readWithHr`, because this is the one
        // press that is allowed to say "not replied yet": the employee
        // asked about this question, so an absence is an answer to them.
        const text =
          mine.filter((row) => row.chat_log_id === chatLogId && row.hr_reply !== null).at(-1)
            ?.hr_reply ?? null
        setReplies((current) => ({
          ...current,
          [chatLogId]: text === null ? { state: 'none' } : { state: 'replied', text },
        }))
      } catch (failure) {
        // A failure here must not break the chat: asking questions has
        // to keep working, so this is one turn's check that failed and
        // can be pressed again. The panel is left as it was rather than
        // also reporting it — one failed read is one message.
        reportUnexpected(failure)
        setReplies((current) => ({
          ...current,
          [chatLogId]: { state: 'failed', message: messageFor(failure) },
        }))
      }
    },
    [readWithHr],
  )

  const retry = useCallback(
    (turn: Turn) => {
      setTurns((current) =>
        current.map((existing) =>
          existing.id === turn.id
            ? { state: 'waiting', id: turn.id, question: turn.question }
            : existing,
        ),
      )
      void send(turn.question, turn.id)
    },
    [send],
  )

  return (
    <div className="chat">
      {/* Everything above the composer, in one element, because on a phone
          that element is the scrollport. ON-67 asks that the composer stay
          pinned and the message list scroll on its own, and the list is not
          the only thing that scrolls past it: the questions already with HR
          sit above the transcript and belong to the same scrolling region.
          Scrolling `.chat__transcript` alone would leave that panel fixed
          above it, taking a third of a phone screen. */}
      <div className="chat__scroll">
        {/* Above the transcript, because on the page this exists for — a
            fresh one, the morning after a question was escalated — the
            transcript is empty and this is the only thing on screen with
            anything in it. */}
        {isEmployee && (
          <WithHrView
            onRefresh={() => {
              void refreshWithHr()
            }}
            onScreen={answeredIds(turns)}
            withHr={withHr}
          />
        )}

        <div className="chat__transcript">
          {turns.length === 0 ? (
            <EmptyState
              description={EMPTY_DESCRIPTION}
              icon={<MessageSquare />}
              title={EMPTY_TITLE}
            />
          ) : (
            /* A feed rather than a log: entries are added at the end and
               the person is reading as they arrive, which is what
               `aria-live="polite"` on a feed is for. */
            <ol aria-live="polite" className="chat__turns">
              {turns.map((turn, index) => (
                <li className="chat__turn" key={turn.id}>
                  <div ref={index === turns.length - 1 ? latest : null}>
                    <TurnView
                      escalated={escalated}
                      onCheckForReply={checkForReply}
                      onEscalate={escalate}
                      onRate={rate}
                      onRetry={() => retry(turn)}
                      rated={rated}
                      replies={replies}
                      turn={turn}
                    />
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>

      <Card className="chat__composer" label="Ask a question">
        <FormField
          as="textarea"
          error={tooLong ? `Questions are limited to ${MAX_QUESTION_CHARACTERS} characters.` : undefined}
          /* The field's helper rather than a line of its own, so
             `aria-describedby` reads the notice out when the box takes
             focus: that is the moment before typing, which is the only
             moment it is any use (ON-76). */
          helper={COMPOSER_HELPER}
          label="Your question"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends; Shift+Enter is a newline. Not while the
            // browser's own composition is open, or typing a question in
            // an input method sends it halfway through a word.
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              ask()
            }
          }}
          placeholder="How much paid time off do I get?"
          rows={3}
          value={draft}
        />
        <div className="chat__actions">
          <Button disabled={!ready} loading={waiting} onClick={ask}>
            Send
          </Button>
        </div>
      </Card>
    </div>
  )
}

function TurnView({
  escalated,
  onCheckForReply,
  onEscalate,
  onRate,
  onRetry,
  rated,
  replies,
  turn,
}: {
  escalated: Record<number, Escalated>
  onCheckForReply: (chatLogId: number) => void
  onEscalate: (chatLogId: number) => void
  onRate: (chatLogId: number, rating: Rating) => void
  onRetry: () => void
  rated: Record<number, Rated>
  replies: Record<number, HrReply>
  turn: Turn
}) {
  return (
    <Card accent="chat" className="chat__card" label="You asked">
      <p className="chat__question">{turn.question}</p>

      {turn.state === 'waiting' && (
        <p className="chat__waiting">
          {/* aria-live, because the answer arrives without the person
              doing anything and a silent change is one they have to go
              and look for. */}
          <span aria-live="polite">{WAITING_LABEL}</span>
        </p>
      )}

      {turn.state === 'answered' && (
        <AnswerView
          answer={turn.answer}
          escalated={escalated[turn.answer.id]}
          onCheckForReply={() => onCheckForReply(turn.answer.id)}
          onEscalate={() => onEscalate(turn.answer.id)}
          onRate={(rating) => onRate(turn.answer.id, rating)}
          rated={rated[turn.answer.id]}
          reply={replies[turn.answer.id]}
        />
      )}

      {turn.state === 'failed' && (
        <div className="chat__failed">
          {/* role="alert" so it is announced when it appears. The wording
              is the backend's where it sent any: it knows why it refused,
              and this page does not. */}
          <p className="chat__detail" role="alert">
            {turn.message}
          </p>
          {turn.canRetry && (
            <Button onClick={onRetry} size="sm" variant="secondary">
              Try again
            </Button>
          )}
        </div>
      )}
    </Card>
  )
}

function AnswerView({
  answer,
  escalated,
  onCheckForReply,
  onEscalate,
  onRate,
  rated,
  reply,
}: {
  answer: ChatAnswer
  escalated?: Escalated
  onCheckForReply: () => void
  onEscalate: () => void
  onRate: (rating: Rating) => void
  rated?: Rated
  reply?: HrReply
}) {
  if (answer.fallback) {
    return (
      <div className="chat__answer">
        <p className="chat__outcome">
          {/* Neutral, not danger. This is the assistant working correctly:
              it found nothing good enough and said so instead of making
              something up. */}
          <StatusPill variant="neutral">
            <SearchX aria-hidden="true" className="chat__pill-icon" />
            {FALLBACK_LABEL}
          </StatusPill>
        </p>
        <p className="chat__text">{answer.answer}</p>
        <SendToHr
          escalated={escalated}
          onCheckForReply={onCheckForReply}
          onEscalate={onEscalate}
          reply={reply}
        />
        {/* On a fallback too. Whether declining to answer was the right
            call is exactly what manual review wants to know, and the
            backend saves a fallback as a chat log like any other. */}
        <Rate answerId={answer.id} onRate={onRate} rated={rated} />
      </div>
    )
  }

  return (
    <div className="chat__answer">
      <p className="chat__text">{answer.answer}</p>
      {answer.citations.length > 0 && (
        <div className="chat__citations">
          <p className="chat__citations-label" id={`sources-${answer.id}`}>
            Drawn from
          </p>
          <ul aria-labelledby={`sources-${answer.id}`} className="chat__citation-list">
            {answer.citations.map((citation) => {
              const { location, title } = citationLabels(citation)
              return (
                <li key={citation.section_id}>
                  {/* Not pressable yet: opening the section needs an
                      endpoint that reads one, which the contracts do not
                      define. CitationChip is a button by design (ON-64),
                      so it is disabled rather than left as a control that
                      takes a keyboard user's time and does nothing. */}
                  <CitationChip disabled location={location} title={title} />
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <Rate answerId={answer.id} onRate={onRate} rated={rated} />
    </div>
  )
}

/**
 * Thumbs up and thumbs down on one answer (ON-19).
 *
 * Two real buttons, so they are reachable and operable from the keyboard
 * without this page arranging anything — and `aria-pressed`, which is
 * what makes them a pair of toggles rather than two actions that look
 * alike. The pressed one also changes variant, because an employee has
 * to be able to *see* which way they voted and a screen-reader-only
 * state is not seeing it.
 *
 * **Pressed means recorded.** Nothing is drawn as pressed until the
 * server has said it saved the verdict; a refused rating leaves both
 * thumbs as they were and says why. The alternative — pressing it
 * immediately and correcting later — tells an employee their complaint
 * about a wrong answer reached HR when it did not.
 *
 * Changing your mind is allowed and is one request: the server keeps one
 * verdict per person per answer and a second rating replaces the first,
 * so neither thumb is ever disabled for having been pressed.
 */
function Rate({
  answerId,
  onRate,
  rated,
}: {
  answerId: number
  onRate: (rating: Rating) => void
  rated?: Rated
}) {
  const chosen = rated?.state === 'saved' ? rated.rating : undefined
  // The one in flight, if any. Both are held while a vote is being saved
  // so a second press cannot start a race whose loser decides what the
  // page shows.
  const inFlight = rated?.state === 'saving' ? rated.rating : undefined
  const labelId = `rating-${String(answerId)}`

  return (
    <div className="chat__citations">
      <p className="chat__citations-label" id={labelId}>
        {RATING_LABEL}
      </p>
      {/* A group rather than a list: the two are one control with two
          positions, and the label above is the question they answer. */}
      <div aria-labelledby={labelId} className="chat__citation-list" role="group">
        {([
          ['up', RATE_UP_LABEL],
          ['down', RATE_DOWN_LABEL],
        ] as const).map(([rating, label]) => (
          <Button
            aria-pressed={chosen === rating}
            disabled={inFlight !== undefined && inFlight !== rating}
            key={rating}
            loading={inFlight === rating}
            onClick={() => onRate(rating)}
            size="sm"
            variant={chosen === rating ? 'primary' : 'secondary'}
          >
            {label}
          </Button>
        ))}
      </div>
      <p className="chat__detail">{RATING_HELPER}</p>
      {rated?.state === 'failed' && (
        /* role="alert" so it is announced: the thumb stayed unpressed,
           which on its own is a change somebody has to go and look for. */
        <p className="chat__detail" role="alert">
          {rated.message}
        </p>
      )}
    </div>
  )
}

/**
 * The questions already with HR, and anything HR said (ON-22, E4).
 *
 * This is the half of E4 that still works after the tab has been closed.
 * The transcript does not survive a reload (TD-33) and an employee has no
 * other page, so without this panel a reply could only ever be seen in
 * the same uninterrupted page session that asked the question — and an
 * employee who came back the next day to find out whether HR had answered
 * had no control anywhere that could fetch or show it.
 *
 * Each row quotes the question the escalation was opened on, from the
 * escalation's own `question` field, so a reply reads as an exchange
 * rather than as an answer to nothing.
 *
 * **Nothing is shown when there is nothing to show.** An employee who has
 * never sent a question to HR gets no panel at all, rather than an empty
 * one explaining what it would contain. What is *not* silent is a read
 * still in flight or a read that failed: the first says it is looking and
 * the second says why it could not, because an employee who escalated a
 * question yesterday must not be shown a page that merely omits it.
 */
function WithHrView({
  onRefresh,
  onScreen,
  withHr,
}: {
  onRefresh: () => void
  onScreen: ReadonlySet<number>
  withHr: WithHr
}) {
  const listed = withHr.rows === null ? [] : withHrRows(withHr.rows, onScreen)
  const read = withHr.rows !== null

  // Read, nothing of this employee's to list, and nothing went wrong.
  if (read && listed.length === 0 && withHr.message === undefined) return null

  return (
    <Card accent="escalations" label={WITH_HR_LABEL}>
      {/* The transcript's own column layout, reused rather than given a
          class of its own: this page's stylesheet is being changed
          centrally this round, so the panel is built from the classes
          that already exist (recorded as debt). */}
      <div className="chat__transcript">
        {!read && withHr.reading && (
          <p aria-live="polite" className="chat__waiting">
            {WITH_HR_READING}
          </p>
        )}

        {listed.length > 0 && (
          <ul className="chat__turns">
            {listed.map((row) => (
              <li className="chat__answer" key={row.id}>
                <p className="chat__question">{row.question}</p>
                {row.hr_reply === null ? (
                  <p className="chat__detail">{NO_REPLY_YET}</p>
                ) : (
                  <div className="chat__citations">
                    <p className="chat__citations-label">{HR_REPLY_LABEL}</p>
                    <p className="chat__text">{row.hr_reply}</p>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        <div className="chat__escalate">
          <Button loading={withHr.reading} onClick={onRefresh} size="sm" variant="secondary">
            {CHECK_FOR_REPLIES_LABEL}
          </Button>
          {withHr.message !== undefined && (
            /* Polite rather than an alert: nothing the employee did
               failed on the mount read, and the chat beside it is
               working. The alerts on this page are for a question that
               could not be asked. */
            <p aria-live="polite" className="chat__detail">
              {withHr.message}
            </p>
          )}
        </div>

        <p className="chat__detail">{WITH_HR_DETAIL}</p>
      </div>
    </Card>
  )
}

/**
 * HR's reply to this question, once the employee looks for it (ON-22, E4).
 *
 * Read from `GET /api/escalations`, which serves an employee their own
 * escalations and nobody else's. Only drawn for a question that has been
 * sent to HR, because that is the only kind that can have a reply.
 *
 * The button is replaced by the reply rather than being left beside it,
 * for the reason "Send to HR" is replaced by its confirmation: once
 * there is an answer, offering to look for one again is offering
 * something that is already done.
 */
function HrReplyView({ onCheckForReply, reply }: { onCheckForReply: () => void; reply?: HrReply }) {
  if (reply?.state === 'replied') {
    return (
      /* aria-live, because the reply appears where the button was: the
         control that had focus is gone, and a silent replacement is one
         nobody is told about. The transcript above is a polite live
         region too, so this is not the only thing that would say
         something - it is the closest region to the reply, which is the
         one a screen reader uses, and it keeps the announcement to the
         reply instead of to whatever else the feed changed. */
      <div aria-live="polite" className="chat__citations">
        <p className="chat__citations-label">{HR_REPLY_LABEL}</p>
        <p className="chat__text">{reply.text}</p>
      </div>
    )
  }

  return (
    <div className="chat__escalate">
      <Button
        loading={reply?.state === 'checking'}
        onClick={onCheckForReply}
        size="sm"
        variant="secondary"
      >
        {CHECK_FOR_REPLY_LABEL}
      </Button>
      {reply?.state === 'none' && (
        <p aria-live="polite" className="chat__detail">
          {NO_REPLY_YET}
        </p>
      )}
      {reply?.state === 'failed' && (
        <p className="chat__detail" role="alert">
          {reply.message}
        </p>
      )}
    </div>
  )
}

/**
 * The "Send to HR" button, and what it becomes (ON-20, E1).
 *
 * Only ever drawn on a fallback: the contracts say the button appears
 * when an employee gets one, and sending an answered question would put
 * a solved question in front of HR. The backend enforces that too — a
 * button that is absent is not a rule — but this is where it is visible.
 *
 * Once sent, the button is replaced rather than disabled. A disabled
 * button says "you cannot do this"; what is true is "this is done", and
 * the two look identical while meaning opposite things.
 */
function SendToHr({
  escalated,
  onCheckForReply,
  onEscalate,
  reply,
}: {
  escalated?: Escalated
  onCheckForReply: () => void
  onEscalate: () => void
  reply?: HrReply
}) {
  if (escalated?.state === 'sent') {
    return (
      <>
        <p className="chat__sent">
          {/* aria-live, because the change happens without the person
              doing anything further and a silent one is a person pressing
              the button again. */}
          <span aria-live="polite" className="chat__sent-inner">
            <Inbox aria-hidden="true" className="chat__pill-icon" />
            <strong>{SENT_TO_HR_LABEL}.</strong> {SENT_TO_HR_DETAIL}
          </span>
        </p>
        {/* Only once the question is with HR. Before that there is no
            escalation, so there is nothing a reply could be against. */}
        <HrReplyView onCheckForReply={onCheckForReply} reply={reply} />
      </>
    )
  }

  return (
    <div className="chat__escalate">
      <Button
        loading={escalated?.state === 'sending'}
        onClick={onEscalate}
        size="sm"
        variant="secondary"
      >
        {SEND_TO_HR_LABEL}
      </Button>
      {escalated?.state === 'failed' && (
        <p className="chat__detail" role="alert">
          {escalated.message}
        </p>
      )}
    </div>
  )
}
