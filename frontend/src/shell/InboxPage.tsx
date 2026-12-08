/**
 * The HR Inbox Page (ON-21).
 *
 * An HR administrator reads the questions employees have sent to HR,
 * writes a reply, and the escalation is resolved (E3). HR only, which
 * `RequireRole` enforces here and Auth Check (ON-14) enforces again on
 * the request - the page's own guard is a courtesy to the person, not
 * the control.
 *
 * The build instruction on the ticket is the specification for what is
 * on the screen: each escalation is a Card, accented
 * `--accent-escalations`, carrying the employee's question, a
 * StatusPill, a reply field and a Resolve button, and the page covers
 * loading, empty, list, replying, resolving, error and retry.
 *
 * **One escalation is one Card, and the Card is exported.** The
 * dashboard home (ON-66) shows escalations too, and a card reimplemented
 * there would be a second answer to "what does an escalation look like" -
 * the one that stops matching this page the first time either changes.
 *
 * **So is the replying.** ON-66's ticket asks for the Resolve action on
 * those cards, not a read-only copy of them, so the drafts and the PATCH
 * live in `useReplies` and both pages call it. Duplicating that was the
 * larger risk of the two: the card is what somebody looks at, and the
 * hook is what decides whether the reply an employee is waiting for was
 * actually saved. `EscalationCard` still renders read-only when it is
 * given no `reply`.
 *
 * **Nothing is shown as done before the server says so.** The reply is
 * sent, and only the escalation the server sends back replaces the row.
 * An optimistic update here would tell an HR administrator they had
 * answered somebody when the request had in fact been refused - and the
 * employee would be waiting on a reply that was never saved.
 *
 * **The order is the server's.** Open first, longest wait at the top.
 * Re-sorting here would be a second implementation of the queue, and the
 * two would eventually disagree about who has been waiting longest. A
 * resolved escalation therefore stays where it is rather than moving:
 * what changes is its status pill, and the reply box becoming HR's
 * reply.
 */
import { useCallback, useEffect, useState } from 'react'

import { ApiError, NetworkError } from '../api'
import {
  OPEN,
  RESOLVED,
  listEscalations,
  replyToEscalation,
  type EscalationDetail,
} from '../api/escalations'
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  FormField,
  Skeleton,
  StatusPill,
  type StatusVariant,
} from '../components'
import { CircleCheckBig, Inbox } from '../components/icons'
import { useSession } from '../session/SessionContext'
import './InboxPage.css'

export const REPLY_LABEL = 'Your reply'
export const REPLY_HELPER =
  'The employee reads this in the chat page. Sending it resolves the question.'
/** The button the ticket names: it sends the reply and resolves the question. */
export const RESOLVE_LABEL = 'Resolve'
export const HR_REPLY_LABEL = 'HR reply'

export const LOADING_LABEL = 'Loading the inbox'

export const EMPTY_TITLE = 'No questions are waiting for a reply'
export const EMPTY_DETAIL =
  'When the assistant cannot answer from the approved documents, an employee can send the question here and it appears in this list.'

export const LOAD_FAILED_TITLE = 'The inbox could not be loaded'

/**
 * The status, as a pill.
 *
 * The two values are the contracts' own - an escalation is "saved as
 * open and later marked resolved with HR's reply" - and a status this
 * page does not know is shown as the server sent it rather than being
 * mapped to the nearest one it does. Guessing would put a green pill on
 * a state nobody here has seen.
 */
export function statusPill(status: string): { label: string; variant: StatusVariant } {
  if (status === OPEN) return { label: 'Open', variant: 'warning' }
  if (status === RESOLVED) return { label: 'Resolved', variant: 'success' }
  return { label: status, variant: 'neutral' }
}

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

/** What the page is doing, as one value rather than a set of booleans. */
type InboxState =
  | { phase: 'loading' }
  | { phase: 'ready'; escalations: EscalationDetail[] }
  | { phase: 'failed'; message: string }

/**
 * One reply box: what has been typed, and whether it is in flight.
 *
 * Per escalation, because two half-written replies in one shared field
 * is how a reply ends up on the wrong question.
 */
export interface Draft {
  text: string
  sending: boolean
  /** The server's own words, when it refused the reply. */
  error?: string
}

export const BLANK_DRAFT: Draft = { text: '', sending: false }

/**
 * Everything a card needs to be replied to.
 *
 * One optional prop rather than three, so "this card can be answered"
 * is a single thing a caller either passes or does not. A caller that
 * passes nothing gets the same card, read-only.
 */
export interface ReplyBox {
  draft: Draft
  onType: (id: number, text: string) => void
  onResolve: (escalation: EscalationDetail, reply: string) => void
}

export interface EscalationCardProps {
  escalation: EscalationDetail
  /** Omit to render the card read-only. */
  reply?: ReplyBox
}

/**
 * One escalation: the question, who asked, its status, and - when the
 * page can answer it - a reply field and the Resolve button.
 *
 * HR's reply is shown whenever there is one, so a resolved escalation
 * reads as the exchange it was rather than as a question with a green
 * pill beside it.
 */
export function EscalationCard({ escalation, reply }: EscalationCardProps) {
  const pill = statusPill(escalation.status)

  return (
    <Card
      accent="escalations"
      action={<StatusPill variant={pill.variant}>{pill.label}</StatusPill>}
      // The asker's name names the card, because half the questions in
      // an inbox cannot be answered without knowing whose they are - and
      // it gives each card a region a screen reader can be moved to.
      label={escalation.employee.full_name}
    >
      <div className="escalation">
        <p className="escalation__question">{escalation.question}</p>
        <p className="escalation__meta">
          <time dateTime={escalation.created_at}>{sentLabel(escalation.created_at)}</time>
        </p>

        {escalation.hr_reply !== null && (
          <div className="escalation__reply">
            <p className="escalation__reply-label">{HR_REPLY_LABEL}</p>
            <p className="escalation__reply-text">{escalation.hr_reply}</p>
          </div>
        )}

        {escalation.status === OPEN && reply !== undefined && (
          <ReplyForm escalation={escalation} {...reply} />
        )}
      </div>
    </Card>
  )
}

function ReplyForm({
  escalation,
  draft,
  onType,
  onResolve,
}: { escalation: EscalationDetail } & ReplyBox) {
  const empty = draft.text.trim() === ''

  return (
    <>
      <FormField
        as="textarea"
        // Not editable while it is being sent. The reply that reaches the
        // employee is the text the request carried, so letting it be
        // changed mid-flight would show one thing and send another.
        disabled={draft.sending}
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
        className="escalation__resolve"
        // A blank reply is refused by the server, because an escalation
        // resolved with nothing in it looks to the employee exactly like
        // one still waiting. Saying so by what the button will do is
        // kinder than letting them write nothing and be told off.
        disabled={empty}
        icon={<CircleCheckBig />}
        // While the reply is in flight the button is busy and cannot be
        // pressed again - a second press would be a second PATCH, and
        // the server answers the loser of that race with a 409. That
        // holds only because `edit` carries `sending` over instead of
        // resetting it: when it did reset it, one keystroke here put the
        // button back and the second press went through.
        loading={draft.sending}
        onClick={() => {
          onResolve(escalation, draft.text)
        }}
      >
        {RESOLVE_LABEL}
      </Button>
    </>
  )
}

/**
 * What a page needs to let HR answer the escalations it is showing.
 *
 * `boxFor` is the whole of it: hand it a row and it gives back that
 * row's reply box, or nothing when the row cannot be answered. A caller
 * does not have to know that the drafts are held per escalation, or that
 * `onResolve` is synchronous, or which of the two is the PATCH.
 */
export interface Replies {
  /** This row's reply box, or undefined when it is not open. */
  boxFor: (escalation: EscalationDetail) => ReplyBox | undefined
  /** The last thing that happened, for a screen reader. */
  announcement: string
}

/**
 * Replying to escalations: the drafts, the PATCH, and what to say about
 * it (E3).
 *
 * Here rather than inside `InboxPage` because the dashboard home
 * (ON-66) resolves escalations from its own list of cards, and this is
 * the half that decides whether an employee's reply was saved. Two
 * copies of it would eventually differ in which one is optimistic.
 *
 * `onReplied` is called with the escalation **as the server now reports
 * it**, so the caller replaces its own row rather than guessing what
 * changed. Pass a stable callback: it is a dependency of the send, and
 * an inline one rebuilds the reply boxes on every render.
 */
export function useReplies(
  onReplied: (answered: EscalationDetail) => void,
): Replies {
  const { api } = useSession()
  const [drafts, setDrafts] = useState<Record<number, Draft>>({})
  /** The last thing that happened, for a screen reader. */
  const [announcement, setAnnouncement] = useState('')

  const edit = useCallback((id: number, text: string): void => {
    // `sending` is carried over rather than reset. Writing the whole
    // draft back as `{ text, sending: false }` meant one keystroke while
    // a reply was in flight un-busied the Resolve button, and a second
    // press sent a second PATCH - the race the button's own comment
    // claims is impossible. An edit changes the text and nothing else.
    setDrafts((current) => ({
      ...current,
      [id]: { ...(current[id] ?? BLANK_DRAFT), text },
    }))
  }, [])

  const send = useCallback(
    async (escalation: EscalationDetail, reply: string): Promise<void> => {
      const text = reply.trim()
      if (text === '') return

      setDrafts((current) => ({ ...current, [escalation.id]: { text: reply, sending: true } }))

      try {
        const answered = await replyToEscalation(api, escalation.id, text)
        // The server's row replaces the caller's, rather than our own
        // guess at what it now says: the status, the reply and the
        // resolved time all come from the response.
        onReplied(answered)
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
    [api, onReplied],
  )

  /**
   * `send` with its promise dropped on purpose.
   *
   * A card's `onResolve` is a click handler, and nothing waits on it: the
   * whole of what the page shows while the reply is in flight comes from
   * `draft.sending`. Keeping the handler synchronous is what stops a
   * caller - the dashboard home included - having to know that.
   */
  const resolve = useCallback(
    (escalation: EscalationDetail, reply: string): void => {
      void send(escalation, reply)
    },
    [send],
  )

  const boxFor = useCallback(
    (escalation: EscalationDetail): ReplyBox | undefined =>
      // Only an open escalation gets one. A resolved one has HR's reply
      // in it already, and a second reply is a 409 from the server.
      escalation.status === OPEN
        ? { draft: drafts[escalation.id] ?? BLANK_DRAFT, onType: edit, onResolve: resolve }
        : undefined,
    [drafts, edit, resolve],
  )

  return { boxFor, announcement }
}

export default function InboxPage() {
  const { api } = useSession()
  const [state, setState] = useState<InboxState>({ phase: 'loading' })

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

  /** The answered row, as the server reports it, back into the list. */
  const replaceRow = useCallback((answered: EscalationDetail): void => {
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
  }, [])

  const { boxFor, announcement } = useReplies(replaceRow)

  if (state.phase === 'loading') {
    return (
      <div className="inbox">
        {/* The shape of a card, in the card it is loading into. */}
        <Card accent="escalations">
          <Skeleton label={LOADING_LABEL} lines={4} />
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

  return (
    <div className="inbox">
      {/* Polite: a reply being sent is progress, not a problem. Always
          rendered, because a live region added to the page at the same
          moment as its text is a region most screen readers do not
          announce. */}
      <p aria-live="polite" className="visually-hidden">
        {announcement}
      </p>

      {/* Empty means nothing to answer, which is the state an HR
          administrator opens this page to find out about. Anything
          already answered is still listed below it. */}
      {waiting.length === 0 && (
        <EmptyState description={EMPTY_DETAIL} icon={<Inbox />} title={EMPTY_TITLE} />
      )}

      {state.escalations.map((row) => (
        <EscalationCard escalation={row} key={row.id} reply={boxFor(row)} />
      ))}
    </div>
  )
}
