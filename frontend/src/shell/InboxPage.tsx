/**
 * The HR Inbox Page (ON-21).
 *
 * An HR administrator reads the questions employees have sent to HR,
 * writes a reply, and the escalation is resolved (E3). HR only, which
 * `RequireRole` enforces here and Auth Check (ON-14) enforces again on
 * the request - the page's own guard is a courtesy to the person, not
 * the control.
 *
 * Three things about this page are deliberate.
 *
 * **The two sections are derived from the status, not from where a row
 * started.** A reply resolves the escalation, so the row leaves "Waiting
 * for a reply" and appears under "Answered" the moment the server
 * confirms it. Keeping it where it was would leave the page showing an
 * answered question in a list of questions waiting for an answer.
 *
 * **Nothing is shown as done before the server says so.** The reply is
 * sent, and only the escalation the server sends back replaces the row.
 * An optimistic update here would tell an HR administrator they had
 * answered somebody when the request had in fact been refused - and the
 * employee would be waiting on a reply that was never saved.
 *
 * **The order is the server's.** Open first, longest wait at the top.
 * Re-sorting here would be a second implementation of the queue, and the
 * two would eventually disagree about who has been waiting longest.
 */
import { useCallback, useEffect, useState } from 'react'

import { ApiError, NetworkError } from '../api'
import {
  OPEN,
  listEscalations,
  replyToEscalation,
  type EscalationDetail,
} from '../api/escalations'
import { Button, Card, EmptyState, ErrorState, FormField, Skeleton, StatusPill } from '../components'
import { CircleCheckBig, Inbox } from '../components/icons'
import { useSession } from '../session/SessionContext'
import './InboxPage.css'

export const WAITING_LABEL = 'Waiting for a reply'
export const ANSWERED_LABEL = 'Answered'
export const REPLY_LABEL = 'Your reply'
export const REPLY_HELPER =
  'The employee reads this in the chat page. Sending it resolves the question.'
export const SEND_LABEL = 'Send reply'

export const EMPTY_TITLE = 'No questions have been sent to HR'
export const EMPTY_DETAIL =
  'When the assistant cannot answer from the approved documents, an employee can send the question here and it appears in this list.'

export const LOAD_FAILED_TITLE = 'The inbox could not be loaded'

/** What the page is doing, as one value rather than a set of booleans. */
type InboxState =
  | { phase: 'loading' }
  | { phase: 'ready'; escalations: EscalationDetail[] }
  | { phase: 'failed'; message: string }

/**
 * One reply box: what has been typed, and whether it is in flight.
 *
 * Per escalation, because two administrators' worth of half-written
 * replies in one shared field is how a reply ends up on the wrong
 * question.
 */
interface Draft {
  text: string
  sending: boolean
  /** The server's own words, when it refused the reply. */
  error?: string
}

const BLANK: Draft = { text: '', sending: false }

/**
 * How long a question has been in.
 *
 * Elapsed days rather than calendar days, and worded as elapsed time, so
 * the label says exactly what was measured. A timestamp that cannot be
 * read says nothing rather than guessing: "recently" would be a claim
 * about a time this page does not have.
 */
export function sentLabel(iso: string, now: Date = new Date()): string {
  const sent = new Date(iso)
  if (Number.isNaN(sent.getTime())) return 'Sent'

  const days = Math.floor((now.getTime() - sent.getTime()) / 86_400_000)
  if (days < 1) return 'Sent less than a day ago'
  if (days === 1) return 'Sent 1 day ago'
  return `Sent ${String(days)} days ago`
}

/** "1 question" rather than "1 questions". */
export function questionCount(total: number): string {
  return total === 1 ? '1 question' : `${String(total)} questions`
}

export default function InboxPage() {
  const { api } = useSession()
  const [state, setState] = useState<InboxState>({ phase: 'loading' })
  const [drafts, setDrafts] = useState<Record<number, Draft>>({})
  /** The last thing that happened, for a screen reader. */
  const [announcement, setAnnouncement] = useState('')

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setState({ phase: 'loading' })
      try {
        const escalations = await listEscalations(api, { signal })
        setState({ phase: 'ready', escalations })
      } catch (failure) {
        // Our own abort on unmount, not a failure to report to anybody.
        if (failure instanceof DOMException && failure.name === 'AbortError') return
        if (failure instanceof ApiError || failure instanceof NetworkError) {
          setState({ phase: 'failed', message: failure.message })
          return
        }
        throw failure
      }
    },
    [api],
  )

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
    }
  }, [load])

  const edit = useCallback((id: number, text: string): void => {
    setDrafts((current) => ({ ...current, [id]: { text, sending: false } }))
  }, [])

  const send = useCallback(
    async (escalation: EscalationDetail, reply: string): Promise<void> => {
      const text = reply.trim()
      if (text === '') return

      setDrafts((current) => ({ ...current, [escalation.id]: { text: reply, sending: true } }))

      try {
        const answered = await replyToEscalation(api, escalation.id, text)
        // The server's row replaces ours, rather than our own guess at
        // what it now says: the status, the reply and the resolved time
        // all come from the response.
        setState((current) =>
          current.phase === 'ready'
            ? {
                phase: 'ready',
                escalations: current.escalations.map((row) =>
                  row.id === answered.id ? answered : row,
                ),
              }
            : current,
        )
        setDrafts((current) => {
          const next = { ...current }
          delete next[escalation.id]
          return next
        })
        setAnnouncement(`Reply sent to ${answered.employee.full_name}.`)
      } catch (failure) {
        if (failure instanceof ApiError || failure instanceof NetworkError) {
          // The typed reply is kept. A 409 means somebody else answered
          // first and a reload is the way out, but losing what was
          // written is not the way to say so.
          setDrafts((current) => ({
            ...current,
            [escalation.id]: { text: reply, sending: false, error: failure.message },
          }))
          return
        }
        throw failure
      }
    },
    [api],
  )

  if (state.phase === 'loading') {
    return (
      <div className="inbox">
        <Card accent="escalations" label={WAITING_LABEL}>
          <Skeleton label="Loading the inbox" lines={4} />
        </Card>
      </div>
    )
  }

  if (state.phase === 'failed') {
    return (
      <div className="inbox">
        <ErrorState
          description={state.message}
          onRetry={() => {
            void load()
          }}
          title={LOAD_FAILED_TITLE}
        />
      </div>
    )
  }

  const waiting = state.escalations.filter((row) => row.status === OPEN)
  const answered = state.escalations.filter((row) => row.status !== OPEN)

  return (
    <div className="inbox">
      {/* Polite: a reply being sent is progress, not a problem. Always
          rendered, because a live region added to the page at the same
          moment as its text is a region most screen readers do not
          announce. */}
      <p aria-live="polite" className="visually-hidden">
        {announcement}
      </p>

      {state.escalations.length === 0 && (
        <EmptyState description={EMPTY_DETAIL} icon={<Inbox />} title={EMPTY_TITLE} />
      )}

      {waiting.length > 0 && (
        <Card
          accent="escalations"
          action={<StatusPill variant="warning">{questionCount(waiting.length)}</StatusPill>}
          label={WAITING_LABEL}
        >
          <ul className="inbox__list">
            {waiting.map((row) => (
              <Waiting
                draft={drafts[row.id] ?? BLANK}
                escalation={row}
                key={row.id}
                onSend={send}
                onType={edit}
              />
            ))}
          </ul>
        </Card>
      )}

      {answered.length > 0 && (
        <Card
          action={<StatusPill variant="success">{questionCount(answered.length)}</StatusPill>}
          label={ANSWERED_LABEL}
        >
          <ul className="inbox__list">
            {answered.map((row) => (
              <Answered escalation={row} key={row.id} />
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}

function Asked({ escalation }: { escalation: EscalationDetail }) {
  return (
    <>
      <p className="inbox__question">{escalation.question}</p>
      <p className="inbox__meta">
        {/* The name, because half the questions in an inbox cannot be
            answered without knowing whose they are. */}
        <span className="inbox__asker">{escalation.employee.full_name}</span>
        <time dateTime={escalation.created_at}>{sentLabel(escalation.created_at)}</time>
      </p>
    </>
  )
}

function Waiting({
  escalation,
  draft,
  onType,
  onSend,
}: {
  escalation: EscalationDetail
  draft: Draft
  onType: (id: number, text: string) => void
  onSend: (escalation: EscalationDetail, reply: string) => Promise<void>
}) {
  const empty = draft.text.trim() === ''

  return (
    <li className="inbox__item">
      <Asked escalation={escalation} />

      <FormField
        as="textarea"
        error={draft.error}
        helper={REPLY_HELPER}
        label={`${REPLY_LABEL} to ${escalation.employee.full_name}`}
        onChange={(event) => {
          onType(escalation.id, event.target.value)
        }}
        rows={3}
        value={draft.text}
      />

      <Button
        // A blank reply is refused by the server, because an escalation
        // resolved with nothing in it looks to the employee exactly like
        // one still waiting. Saying so by what the button will do is
        // kinder than letting them write nothing and be told off.
        disabled={empty}
        icon={<CircleCheckBig />}
        loading={draft.sending}
        onClick={() => {
          void onSend(escalation, draft.text)
        }}
      >
        {SEND_LABEL}
      </Button>
    </li>
  )
}

function Answered({ escalation }: { escalation: EscalationDetail }) {
  return (
    <li className="inbox__item">
      <Asked escalation={escalation} />
      <div className="inbox__reply">
        <p className="inbox__reply-label">{ANSWERED_LABEL}</p>
        <p className="inbox__reply-text">{escalation.hr_reply}</p>
      </div>
    </li>
  )
}
