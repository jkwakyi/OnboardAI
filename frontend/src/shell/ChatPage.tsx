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
 * **HR's reply arrives when the employee asks for it (ON-22, E4).** The
 * contracts define nine endpoints and none of them pushes anything, so
 * there is nothing for this page to listen to. It could poll; it does
 * not, because a page that re-reads every escalation on a timer is a
 * load nobody asked for and a decision nobody wrote down. Instead a
 * question that has been sent to HR carries a "Check for a reply"
 * button, the confirmation beside it says in words that a reply does not
 * arrive on its own, and the reply is shown against the question it
 * answers — which is what E4 means by "in the chat page".
 *
 * There is deliberately no read of the escalations on mount. The
 * transcript lives in this page's state and nowhere else, so a freshly
 * mounted page has no turns for a reply to belong to: every row fetched
 * then would match nothing on screen, which is a request whose result
 * cannot be shown.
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
 * starts an empty page. Inventing a tenth endpoint to fix that is not
 * this ticket's to do.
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
import { listEscalations } from '../api/escalations'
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
  'Check for a reply to see it on this question.'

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
  const { api } = useSession()
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const [escalated, setEscalated] = useState<Record<number, Escalated>>({})
  const [rated, setRated] = useState<Record<number, Rated>>({})
  const [replies, setReplies] = useState<Record<number, HrReply>>({})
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

  const checkForReply = useCallback(
    async (chatLogId: number): Promise<void> => {
      setReplies((current) => ({ ...current, [chatLogId]: { state: 'checking' } }))
      try {
        // Every escalation this token's holder may read, which for an
        // employee is their own and only their own — the server decides
        // that from the `users` table, so there is nothing to ask for
        // and nothing for this page to filter by person.
        const mine = await listEscalations(api)
        // The reply belongs against the question it answers: an
        // escalation carries the chat log it was opened on, which is the
        // fallback turn on screen. `at(-1)` rather than `find`, because
        // a question sent to HR twice has two rows: the one shown is the
        // last the server listed, in the order the server listed them.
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
        // can be pressed again.
        reportUnexpected(failure)
        setReplies((current) => ({
          ...current,
          [chatLogId]: { state: 'failed', message: messageFor(failure) },
        }))
      }
    },
    [api],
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
