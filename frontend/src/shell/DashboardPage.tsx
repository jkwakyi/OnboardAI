/**
 * The dashboard home (ON-66).
 *
 * What the signed-in person's activity adds up to, counted from the two
 * lists the rest of the application already reads: `GET /api/documents`
 * (ON-16) and `GET /api/escalations` (ON-20, ON-21, ON-22). **No endpoint
 * exists for this page and none was added** - the Interface Contracts fix
 * nine, and a tenth for a summary that can be counted in the browser
 * would be a tenth nobody needs.
 *
 * Four things here are deliberate.
 *
 * **The reads are independent, and that is the whole point.** The ticket
 * asks that a tile whose data source fails show an error state without
 * taking the page down, so each source has its own request, its own
 * state and its own retry. One `Promise.all` would reject as a unit and
 * an HR administrator whose document list was refused would lose the
 * escalation queue as well, which is the part they came for.
 *
 * **`GET /api/escalations` means two different things.** It serves an
 * employee their own escalations and an HR administrator the whole
 * queue, and that is the server's decision rather than a parameter. So
 * "Questions sent to HR" on an employee's page counts their own
 * questions, and the same field on HR's page would count everybody's -
 * which is why the two roles have separate tiles with separate labels
 * and the counting function says which it is counting.
 *
 * **A 200 is not a promise about the shape of what came with it.** The
 * rows are checked before they are counted or rendered, because an
 * object where the list should be once reached `.map` on the Documents
 * page and, with no error boundary above it, blanked the page -
 * `listDocuments` grew its own check in answer to that. The one here
 * belongs beside it in `api/escalations.ts`, and is in this file because
 * that one is not this ticket's.
 *
 * **The escalation cards are the HR Inbox's cards.** `EscalationCard`
 * and `useReplies` are both imported from `InboxPage`, so a reply sent
 * from here goes through exactly the code a reply sent from the inbox
 * does - including waiting for the server before showing anything as
 * resolved.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router'

import {
  ApiError,
  NetworkError,
  listDocuments,
  listEscalations,
  type ApiClient,
  type EscalationDetail,
  type ListedDocument,
} from '../api'
import { UnreadableListError } from '../api/documents'
import { OPEN, RESOLVED } from '../api/escalations'
import { Card, ErrorState, Skeleton, StatTile, type Accent } from '../components'
import { MessageSquare } from '../components/icons'
import { useSession } from '../session/SessionContext'
import { EscalationCard, useReplies } from './InboxPage'
import { CHAT_PATH } from './navigation'
import './DashboardPage.css'

// --- what each tile says ----------------------------------------------

export const DOCUMENTS_LABEL = 'Documents indexed'
export const OPEN_LABEL = 'Open escalations'
export const RESOLVED_LABEL = 'Resolved escalations'

export const SENT_LABEL = 'Questions sent to HR'
export const REPLIES_LABEL = 'Replies received'

/** What a tile says while its source is still on its way. */
export function loadingLabel(label: string): string {
  return `Loading ${label.toLowerCase()}`
}

/**
 * What a tile says when its source failed.
 *
 * It names the tile, not the page: the rest of the page is still working,
 * and "something went wrong" over one count out of three reads as though
 * none of them arrived.
 */
export const TILE_FAILED_TITLE = 'This count could not be read'

export const QUEUE_LABEL = 'Questions employees have sent to HR'
export const QUEUE_LOADING_LABEL = 'Loading the questions'
export const QUEUE_FAILED_TITLE = 'The questions could not be loaded'
export const QUEUE_EMPTY_DETAIL =
  'Nothing has been sent to HR. When the assistant cannot answer from the approved documents, an employee can send the question here from the chat page.'

/** The caption on each tile whose count is nothing yet. */
export const NO_DOCUMENTS_CAPTION =
  'Nothing has been uploaded yet, so every question gets the HR fallback'
export const NO_OPEN_CAPTION = 'Nothing is waiting for a reply'
export const NO_ESCALATIONS_CAPTION = 'No questions have been sent to HR yet'
export const NOTHING_SENT_CAPTION = 'You have not sent a question to HR yet'
export const NO_REPLIES_CAPTION = 'No reply has arrived yet'

export const ASK_LABEL = 'Ask a question'
export const ASK_DETAIL =
  'The assistant answers from the HR documents an administrator has approved, and cites the sections it used. If it cannot find an answer, you can send the question to HR from the chat page.'
export const ASK_LINK_LABEL = 'Open the chat'

/** Said when the answer arrived but was not a list of escalations. */
export const UNREADABLE_ESCALATIONS_MESSAGE =
  'The questions could not be read: the server answered with something other than a list of questions.'

/** Said when a load failed in a way nothing here anticipated. */
export const UNEXPECTED_FAILURE_MESSAGE = 'That could not be loaded. Please try again.'

// --- reading one list -------------------------------------------------

/** A list this page has asked for, in one of the three states it can be in. */
export type Loaded<T> =
  | { phase: 'loading' }
  | { phase: 'ready'; value: T }
  | { phase: 'failed'; message: string }

/**
 * What the person is told when a read failed.
 *
 * **Every failure reaches this, including one nobody planned for.** A
 * failure thrown out of a mount-time effect has nowhere to go - there is
 * no error boundary above this page - so re-raising would unmount the
 * tree and leave a blank screen with no retry on it. The three classes
 * whose own message is shown are the three this code writes; anything
 * else is developer text and reads as gibberish on a page.
 */
export function readFailureMessage(failure: unknown): string {
  if (
    failure instanceof ApiError ||
    failure instanceof NetworkError ||
    failure instanceof UnreadableListError
  ) {
    return failure.message
  }
  return UNEXPECTED_FAILURE_MESSAGE
}

interface Read<T> {
  state: Loaded<T>
  /** Ask for it again, after a failure. */
  reload: () => void
  /** Change what was read, when the server has said a row is now different. */
  update: (change: (value: T) => T) => void
}

/**
 * One list, read on mount and re-readable on demand.
 *
 * One of these per source, never one for all of them: a failure is held
 * in the state of the source that failed, which is what lets the tiles
 * fed by a different source carry on showing their counts.
 *
 * `read` is a dependency of the effect, so callers wrap it in
 * `useCallback` - an inline one would re-request on every render.
 */
function useRead<T>(read: (signal: AbortSignal) => Promise<T>): Read<T> {
  const [state, setState] = useState<Loaded<T>>({ phase: 'loading' })
  /** Bumped by `reload`; nothing reads it but the effect below. */
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let live = true
    setState({ phase: 'loading' })

    void (async () => {
      try {
        const value = await read(controller.signal)
        if (live) setState({ phase: 'ready', value })
      } catch (failure) {
        // Our own abort on unmount, not a failure to report to anybody.
        if (failure instanceof DOMException && failure.name === 'AbortError') return
        if (live) setState({ phase: 'failed', message: readFailureMessage(failure) })
      }
    })()

    return () => {
      live = false
      controller.abort()
    }
  }, [read, attempt])

  const reload = useCallback((): void => {
    setAttempt((previous) => previous + 1)
  }, [])

  const update = useCallback((change: (value: T) => T): void => {
    setState((current) =>
      current.phase === 'ready' ? { phase: 'ready', value: change(current.value) } : current,
    )
  }, [])

  return { state, reload, update }
}

/**
 * Whether a row carries the fields this page and the escalation card
 * actually read.
 *
 * Every one of them, not a sample: the card renders the asker's name as
 * its own accessible name and parses `created_at`, so a row missing
 * either renders a card with a hole in it - or, for `employee`, throws
 * on a property of undefined and takes the page with it.
 */
function isEscalation(row: unknown): row is EscalationDetail {
  if (row === null || typeof row !== 'object') return false
  const fields = row as Record<string, unknown>
  const asker = fields.employee

  if (asker === null || typeof asker !== 'object') return false

  return (
    typeof fields.id === 'number' &&
    typeof fields.question === 'string' &&
    typeof fields.status === 'string' &&
    typeof fields.created_at === 'string' &&
    (fields.hr_reply === null || typeof fields.hr_reply === 'string') &&
    typeof (asker as Record<string, unknown>).full_name === 'string'
  )
}

/**
 * The escalations this token's holder may read, checked.
 *
 * `UnreadableListError` rather than a class of its own: it already means
 * "the request succeeded and the body was not the list it should have
 * been", which is exactly this, and the sentence shown is the caller's.
 */
async function readEscalations(
  api: ApiClient,
  signal: AbortSignal,
): Promise<EscalationDetail[]> {
  const rows: unknown = await listEscalations(api, { signal })

  if (!Array.isArray(rows) || !rows.every(isEscalation)) {
    throw new UnreadableListError(UNREADABLE_ESCALATIONS_MESSAGE)
  }

  return rows
}

// --- the counting -----------------------------------------------------

/**
 * How many escalations are in which state.
 *
 * **Whose escalations these are is decided by the server**, from the
 * token: all of them for an HR administrator, only their own for an
 * employee. The same four numbers therefore mean different things to the
 * two roles, which is why the labels differ and this function does not
 * name a role.
 *
 * `open` and `resolved` are counted against the contracts' own two
 * statuses rather than as each other's complement, so a status this
 * build has never seen is counted in neither - and `sent` still counts
 * it, because it is still a question somebody asked.
 */
export interface EscalationCounts {
  /** Every row the server returned. */
  sent: number
  open: number
  resolved: number
  /** Rows carrying HR's reply, which is what the employee is waiting for. */
  replied: number
}

export function countEscalations(rows: readonly EscalationDetail[]): EscalationCounts {
  return {
    sent: rows.length,
    open: rows.filter((row) => row.status === OPEN).length,
    resolved: rows.filter((row) => row.status === RESOLVED).length,
    replied: rows.filter((row) => row.hr_reply !== null).length,
  }
}

/** Sections across every document in the list, as the list reports them. */
export function countSections(documents: readonly ListedDocument[]): number {
  return documents.reduce((total, document) => total + document.section_count, 0)
}

/**
 * `part` as a percentage of `whole`, or nothing at all.
 *
 * Nothing when there is no whole: a ring at 0% beside an empty list is a
 * claim about a proportion that does not exist yet, and `ProgressRing`
 * would happily draw one from the NaN.
 */
export function percentOf(part: number, whole: number): number | undefined {
  return whole === 0 ? undefined : (part / whole) * 100
}

/** `3 sections`, `1 section`. */
export function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`
}

// --- one tile ---------------------------------------------------------

/** A count, ready to be shown. */
interface Count {
  value: number
  caption: string
  /** Draws the ring. Absent when there is no proportion to draw. */
  percent?: number
}

/** The same state, with the count worked out from whatever was read. */
function counted<T>(state: Loaded<T>, count: (value: T) => Count): Loaded<Count> {
  return state.phase === 'ready' ? { phase: 'ready', value: count(state.value) } : state
}

interface TileProps {
  label: string
  accent: Accent
  state: Loaded<Count>
  /** Re-reads the tile's own source. */
  onRetry: () => void
}

/**
 * One stat tile, in whichever of its states its source is in.
 *
 * Loading and failed are drawn as a labelled card so the tile keeps its
 * name while it has no number - a skeleton with nothing above it says
 * which shape is coming but not what it is - and so the failure is a
 * named region a screen reader can be sent to.
 */
function Tile({ label, accent, state, onRetry }: TileProps) {
  if (state.phase === 'loading') {
    return (
      <Card accent={accent} className="dashboard__tile" label={label}>
        <Skeleton label={loadingLabel(label)} lines={2} />
      </Card>
    )
  }

  if (state.phase === 'failed') {
    return (
      <Card accent={accent} className="dashboard__tile" label={label}>
        <ErrorState
          description={state.message}
          onRetry={onRetry}
          title={TILE_FAILED_TITLE}
        />
      </Card>
    )
  }

  return (
    <StatTile
      accent={accent}
      caption={state.value.caption}
      className="dashboard__tile"
      label={label}
      percent={state.value.percent}
      value={state.value.value}
    />
  )
}

function Tiles({ children }: { children: ReactNode }) {
  return <div className="dashboard__tiles">{children}</div>
}

// --- the two pages ----------------------------------------------------

/**
 * An HR administrator's home: what is in the knowledge base, what the
 * queue looks like, and the queue itself.
 */
function HrHome() {
  const { api } = useSession()

  const readDocuments = useCallback(
    (signal: AbortSignal) => listDocuments(api, { signal }),
    [api],
  )
  const readQueue = useCallback(
    (signal: AbortSignal) => readEscalations(api, signal),
    [api],
  )

  // Two reads, two states, two retries. See the note at the top of the
  // file: this is what keeps one refused request off the rest of the page.
  const documents = useRead(readDocuments)
  const { state: queueState, reload: reloadQueue, update: updateQueue } = useRead(readQueue)

  const replaceRow = useCallback(
    (answered: EscalationDetail): void => {
      updateQueue((rows) => rows.map((row) => (row.id === answered.id ? answered : row)))
    },
    [updateQueue],
  )

  const { boxFor, announcement } = useReplies(replaceRow)

  return (
    <div className="dashboard">
      {/* Polite: a reply being sent is progress, not a problem. Always
          rendered, because a live region added to the page at the same
          moment as its text is one most screen readers do not announce. */}
      <p aria-live="polite" className="visually-hidden">
        {announcement}
      </p>

      <Tiles>
        <Tile
          accent="documents"
          label={DOCUMENTS_LABEL}
          onRetry={documents.reload}
          state={counted(documents.state, (rows) => ({
            value: rows.length,
            caption:
              rows.length === 0
                ? NO_DOCUMENTS_CAPTION
                : `${plural(countSections(rows), 'section')} in total`,
          }))}
        />
        <Tile
          accent="escalations"
          label={OPEN_LABEL}
          onRetry={reloadQueue}
          state={counted(queueState, (rows) => {
            const counts = countEscalations(rows)
            return {
              value: counts.open,
              caption: counts.open === 0 ? NO_OPEN_CAPTION : 'Waiting for a reply from HR',
            }
          })}
        />
        <Tile
          accent="escalations"
          label={RESOLVED_LABEL}
          onRetry={reloadQueue}
          state={counted(queueState, (rows) => {
            const counts = countEscalations(rows)
            return {
              value: counts.resolved,
              caption:
                counts.sent === 0
                  ? NO_ESCALATIONS_CAPTION
                  : `of ${plural(counts.sent, 'question')} sent to HR`,
              // Resolved against every question sent, which is the ring
              // the ticket asks for. Absent until there is one to draw.
              percent: percentOf(counts.resolved, counts.sent),
            }
          })}
        />
      </Tiles>

      {queueState.phase === 'loading' && (
        <Card accent="escalations" label={QUEUE_LABEL}>
          <Skeleton label={QUEUE_LOADING_LABEL} lines={4} />
        </Card>
      )}

      {queueState.phase === 'failed' && (
        <Card accent="escalations" label={QUEUE_LABEL}>
          <ErrorState
            description={queueState.message}
            onRetry={reloadQueue}
            title={QUEUE_FAILED_TITLE}
          />
        </Card>
      )}

      {queueState.phase === 'ready' && (
        <div className="dashboard__queue">
          {queueState.value.length === 0 ? (
            <Card accent="escalations" label={QUEUE_LABEL}>
              <p className="dashboard__text">{QUEUE_EMPTY_DETAIL}</p>
            </Card>
          ) : (
            /* The server's order - open first, longest wait at the top -
               and every row it sent. Re-sorting or trimming here would be
               a second opinion about which question matters most, and the
               HR Inbox already has the first one. */
            queueState.value.map((row) => (
              <EscalationCard escalation={row} key={row.id} reply={boxFor(row)} />
            ))
          )}
        </div>
      )}
    </div>
  )
}

/**
 * An employee's home: what they have asked HR, what has come back, and
 * the way to ask something new.
 *
 * Both tiles come from one request - the escalations the server gives
 * *this* employee - so they fail and recover together, which is honest:
 * there is one source behind them.
 */
function EmployeeHome() {
  const { api } = useSession()

  const readMine = useCallback((signal: AbortSignal) => readEscalations(api, signal), [api])
  const { state, reload } = useRead(readMine)

  return (
    <div className="dashboard">
      <Tiles>
        <Tile
          accent="escalations"
          label={SENT_LABEL}
          onRetry={reload}
          state={counted(state, (rows) => {
            const counts = countEscalations(rows)
            return {
              value: counts.sent,
              caption:
                counts.sent === 0
                  ? NOTHING_SENT_CAPTION
                  : 'Sent from the chat page, when an answer was not in the documents',
            }
          })}
        />
        <Tile
          accent="escalations"
          label={REPLIES_LABEL}
          onRetry={reload}
          state={counted(state, (rows) => {
            const counts = countEscalations(rows)
            return {
              value: counts.replied,
              caption:
                counts.replied === 0
                  ? NO_REPLIES_CAPTION
                  : `of ${plural(counts.sent, 'question')} you sent`,
              // Replies against questions sent: the same proportion as
              // HR's resolved ring, from this employee's own rows.
              percent: percentOf(counts.replied, counts.sent),
            }
          })}
        />
      </Tiles>

      <Card accent="chat" label={ASK_LABEL}>
        <div className="dashboard__ask">
          <p className="dashboard__text">{ASK_DETAIL}</p>
          {/* A link, not a button that navigates: it is a move to another
              page, so it belongs in the tab order as a link and opens in a
              new tab if somebody asks it to. The rail's own quick action
              is the button. */}
          <Link className="dashboard__link oa-accent-chat" to={CHAT_PATH}>
            <MessageSquare aria-hidden="true" className="dashboard__link-icon" />
            {ASK_LINK_LABEL}
          </Link>
        </div>
      </Card>
    </div>
  )
}

/**
 * The home page, by role.
 *
 * Two components rather than one with conditions in it, so an employee's
 * page cannot ask for `GET /api/documents` - which is HR-only and would
 * be refused - and neither page holds state for tiles it does not show.
 */
export default function DashboardPage() {
  const { session } = useSession()

  if (session === null) {
    // The page only renders inside the shell, which only renders for a
    // signed-in user. Belt and braces: there is nothing to count.
    return null
  }

  return session.role === 'hr_administrator' ? <HrHome /> : <EmployeeHome />
}
