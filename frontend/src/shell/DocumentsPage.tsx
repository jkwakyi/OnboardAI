/**
 * The Admin Upload Page (ON-42, extended in ON-16).
 *
 * An HR administrator chooses a PDF or TXT file, uploads it, sees what
 * happened to it, and reads back everything that is in the knowledge
 * base — with a Delete on each one. HR only, which `RequireRole`
 * enforces here and Auth Check (ON-14) enforces again on the request:
 * the page's own guard is a courtesy to the person, not the control.
 *
 * Four things about this page are deliberate and would be easy to get
 * wrong by being more optimistic.
 *
 * **The upload has two halves, and only the first has a percentage.**
 * The progress number is bytes leaving the browser. When it reaches 100
 * the server has not finished: it then extracts the document's text,
 * splits it into sections and turns those into vectors before it answers
 * (U2 to U4, synchronously, by ON-39's and ON-41's design — and it
 * discards the whole upload if any of that fails). A bar parked at 100%
 * while the server works reads as a hung page, so this says "Reading the
 * document" instead and stops claiming a number it does not have.
 *
 * **The upload's pill is the upload's state, not the document's.** The
 * Interface Contracts define no status field for a document, so rather
 * than invent a status vocabulary the pill reports what this page
 * actually witnessed happening.
 *
 * **A listed document's pill is its section count, and nothing more.**
 * That is the one thing the list can honestly say: a document with
 * sections has text an answer can be built from, and a document with
 * none has nothing and cannot be cited. It is not a claim that this
 * document will be cited — retrieval returns the five sections closest
 * to a question — and it is not a processing state, because the backend
 * reports none.
 *
 * **Nothing is shown as gone before the server says so.** The list is
 * re-read from the server after an upload and after a delete rather than
 * being edited in place. Removing a row optimistically would tell an HR
 * administrator a policy had been withdrawn while employees went on
 * being answered from it.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'

import { ApiError, NetworkError, uploadDocument, type UploadedDocument } from '../api'
import {
  UnreadableListError,
  deleteDocument,
  listDocuments,
  type ListedDocument,
} from '../api/documents'
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  FileDropzone,
  ProgressRing,
  Skeleton,
  StatusPill,
  formatFileSize,
  type StatusVariant,
} from '../components'
import { FileText } from '../components/icons'
import { useSession } from '../session/SessionContext'
import './DocumentsPage.css'

/**
 * What the page is doing, as one value.
 *
 * A union rather than a handful of booleans, because the booleans permit
 * states that cannot happen — uploading and failed at once, a progress
 * number with no file — and the render then has to decide which of two
 * contradictory flags to believe.
 */
type Upload =
  | { phase: 'idle' }
  | { phase: 'chosen'; file: File }
  /** `percent` is null when the browser cannot measure the body. */
  | { phase: 'sending'; file: File; percent: number | null }
  /** Every byte is up; the server is reading and indexing the document. */
  | { phase: 'reading'; file: File }
  | { phase: 'done'; document: UploadedDocument }
  | { phase: 'failed'; file: File; message: string; canRetry: boolean }

/**
 * Whether trying the same file again could work.
 *
 * A refused *file* will be refused identically however many times it is
 * sent, and offering Retry for one is an invitation to find that out the
 * slow way. A refused *request* — the server was down, busy, or broke —
 * is worth another go with the file already chosen.
 */
export function canRetry(failure: unknown): boolean {
  if (failure instanceof NetworkError) return true
  if (failure instanceof ApiError) {
    // 413 too large, 415 wrong type, 422 nothing readable in it, 400
    // empty or unnamed: all properties of this file. 409 is this file
    // too — it is already uploaded (ON-74), and sending it again gets
    // the same answer for as long as the first copy is there.
    return ![400, 409, 413, 415, 422].includes(failure.status)
  }
  return false
}

export const SUCCESS_TITLE = 'Document saved'

/**
 * What a successful upload actually achieved, said plainly.
 *
 * It says the sections can now be found, because now they can: the
 * server turns them into vectors and stores them before it answers at
 * all (U4, ON-41, with the Embedding API key settled in ON-10), so a 201
 * means the vectors are in the Vector Database and an employee's question
 * can reach them. An earlier version of this said the opposite — U4 did
 * not exist yet — and once it did, the careful wording became the lie it
 * had been written to avoid: an HR administrator reading it would go and
 * re-upload a document that was already answerable.
 *
 * What it still does not claim is that this document will be *cited*.
 * Retrieval returns the top 5 sections closest to a question, so whether
 * these are among them depends on the question. "Can be found" is as far
 * as an upload goes.
 */
export const SUCCESS_DETAIL =
  'The file is stored, its text has been read and split into sections, and those sections can now be found when an employee asks a question.'

/** The file this state is about, where it has one. */
function fileOf(upload: Upload): File | null {
  return upload.phase === 'idle' || upload.phase === 'done' ? null : upload.file
}

// --- the list of what is in the knowledge base (ON-16) ----------------

export const LIST_LABEL = 'In the knowledge base'
export const LOADING_LABEL = 'Loading the documents'

export const EMPTY_TITLE = 'Nothing is in the knowledge base yet'
export const EMPTY_DETAIL =
  'Upload a PDF or TXT document above and employees can ask questions about it. Until then every question gets the HR fallback.'

export const LOAD_FAILED_TITLE = 'The documents could not be loaded'

/** Said when the load failed in a way nothing here anticipated. */
export const LOAD_FAILED_DETAIL = 'The documents could not be loaded. Please try again.'

/**
 * What the list's error state says, for any failure at all.
 *
 * **Every failure reaches this, including one nobody planned for.** The
 * first version re-threw anything that was not an `ApiError` or a
 * `NetworkError`, and a failure thrown out of the mount-time effect has
 * nowhere to go: there is no error boundary above this page, so React
 * unmounts the tree and an HR administrator is left looking at a blank
 * screen with no retry on it. The reachable version of that was a 200
 * carrying an object instead of a list — the page then threw a
 * `TypeError` out of `.map` — but the blank screen was the problem, not
 * that one route to it, so the catch no longer has a way to re-raise.
 *
 * The three classes whose message is shown are the three this code
 * writes: the backend's own wording for a refusal, the standing sentence
 * for a request that got no answer, and the one for a reply that was not
 * a list. Anything else gets the sentence above, because an internal
 * message is developer text and reads as gibberish on a page.
 */
export function loadFailureMessage(failure: unknown): string {
  if (
    failure instanceof ApiError ||
    failure instanceof NetworkError ||
    failure instanceof UnreadableListError
  ) {
    return failure.message
  }
  return LOAD_FAILED_DETAIL
}

export const DELETE_LABEL = 'Delete'
export const CONFIRM_LABEL = 'Delete document'
export const CANCEL_LABEL = 'Keep it'

/**
 * What the confirmation says, with the document named in it.
 *
 * Named, and not "this document": the list is a run of handbook
 * chapters with names a few characters apart, and a dialog that does not
 * say which one it is about is how the wrong chapter gets deleted.
 */
export function confirmQuestion(filename: string): string {
  return `Delete “${filename}” from the knowledge base?`
}

export const CONFIRM_DETAIL =
  'Its sections are removed from the search index as well, so no future answer can cite it. This cannot be undone — the document would have to be uploaded again.'

/**
 * What the page says about a listed document, as a pill.
 *
 * The section count *is* the status. The backend reports no other, and
 * the count is a count of rows that exist rather than a state somebody
 * invented: text that was split into sections can be retrieved, and a
 * document with none cannot be. Zero should never happen — the upload
 * discards a document whose text it could not split or embed — so it is
 * shown as a fault rather than as a neutral "pending", because that is
 * what it is.
 */
export function sectionsPill(sectionCount: number): {
  label: string
  variant: StatusVariant
} {
  if (sectionCount === 1) return { label: '1 section', variant: 'success' }
  if (sectionCount > 1) return { label: `${String(sectionCount)} sections`, variant: 'success' }
  return { label: 'No sections', variant: 'danger' }
}

export const NO_SECTIONS_DETAIL =
  'This document has no sections, so no answer can cite it. Deleting it and uploading it again is the way to fix that.'

/**
 * The day a document was uploaded.
 *
 * The server's own date rather than the reader's, so two people looking
 * at the same list see the same day against the same document. A
 * timestamp that cannot be read says so rather than guessing at one.
 */
export function uploadedOn(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return 'Unknown'
  return at.toISOString().slice(0, 10)
}

/** What the list is doing, as one value rather than a set of booleans. */
type Documents =
  | { phase: 'loading' }
  | { phase: 'ready'; documents: ListedDocument[] }
  | { phase: 'failed'; message: string }

/**
 * The confirmation that is open, if one is.
 *
 * `opener` is the Delete button that was pressed, kept so focus can go
 * back to where it came from when the confirmation is dismissed. The DOM
 * node itself rather than a React ref, because there is one of these
 * buttons per row and a ref per row is a ref to keep in step with a list
 * that changes under it.
 */
interface Confirming {
  document: ListedDocument
  opener: HTMLElement | null
  deleting: boolean
  /** The server's own words, when it refused the delete. */
  error?: string
}

export default function DocumentsPage() {
  const { api } = useSession()
  const [upload, setUpload] = useState<Upload>({ phase: 'idle' })
  const [documents, setDocuments] = useState<Documents>({ phase: 'loading' })
  const [confirming, setConfirming] = useState<Confirming | null>(null)
  /** The last thing that happened, for a screen reader. */
  const [announcement, setAnnouncement] = useState('')

  /**
   * Where the keyboard goes when the row it was on has been deleted.
   *
   * Dismissing the confirmation puts focus back on the Delete button it
   * came from. Confirming it takes that button away with the row, so
   * there is nothing to go back to - and what the browser does then is
   * put focus on `<body>`, which means the next Tab starts again at the
   * skip link with nothing saying why. Measured, not assumed: before
   * this, `document.activeElement.tagName` after a successful delete was
   * `BODY`.
   *
   * The list's own heading is where it goes instead. It is above the
   * rows, it survives the list being re-read, and the next Tab from
   * there reaches the first remaining Delete. The live region still
   * carries the sentence saying which document went; this is about where
   * the keyboard is, not about what is announced.
   */
  const listHeading = useRef<HTMLHeadingElement>(null)
  /**
   * Bumped by the two paths that remove the row focus came from.
   *
   * A counter through an effect rather than a `focus()` call on the line
   * after `setConfirming(null)`. The shorter version was tried and it
   * passes: 5 runs out of 5 in jsdom, because React has not flushed the
   * unmount by the time that line runs, so the move happens first and
   * the dialog is no longer holding focus when it goes. That is the
   * whole of why the effect is here instead - it runs after React has
   * committed the removal, so it does not depend on which of the two
   * happens first. This file has already been bitten once by assuming an
   * order around focus and a disabled button; see `ConfirmDelete`.
   */
  const [rowRemoved, setRowRemoved] = useState(0)

  useEffect(() => {
    if (rowRemoved === 0) return
    listHeading.current?.focus()
  }, [rowRemoved])

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setDocuments({ phase: 'loading' })
      try {
        setDocuments({ phase: 'ready', documents: await listDocuments(api, { signal }) })
      } catch (failure) {
        // Our own abort on unmount, not a failure to report to anybody.
        if (failure instanceof DOMException && failure.name === 'AbortError') return
        // Everything else becomes the retryable error state. See
        // `loadFailureMessage` for why nothing is re-thrown from here.
        setDocuments({ phase: 'failed', message: loadFailureMessage(failure) })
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

  const send = useCallback(
    async (file: File): Promise<void> => {
      setUpload({ phase: 'sending', file, percent: 0 })

      try {
        const document = await uploadDocument(api, file, {
          onProgress: (percent) => {
            setUpload((current) => {
              // Only while still sending, and not merely for tidiness. A
              // progress event can land after the response has already
              // resolved, and the branch below reads `current.file` - which
              // a 'done' state does not have. Without this line a late
              // 100% event replaces the success card with "Reading
              // undefined".
              if (current.phase !== 'sending') return current
              // Every byte is up, so there is nothing left to measure:
              // what remains is the server reading the document, which
              // has no percentage attached to it.
              if (percent >= 100) return { phase: 'reading', file: current.file }
              return { ...current, percent }
            })
          },
        })
        setUpload({ phase: 'done', document })
        // The list is read again rather than having this document pushed
        // on to the end of it. The row the server sends is the row the
        // list shows - section count and all - and it arrives in the
        // server's own order instead of wherever this page put it.
        await load()
      } catch (failure) {
        if (failure instanceof ApiError || failure instanceof NetworkError) {
          setUpload({ phase: 'failed', file, message: failure.message, canRetry: canRetry(failure) })
          return
        }
        throw failure
      }
    },
    [api, load],
  )

  const choose = useCallback((file: File): void => {
    setUpload({ phase: 'chosen', file })
  }, [])

  /** The dropzone rejected the file and is showing why. */
  const reject = useCallback((): void => {
    // Back to idle, so a previous success or failure is not left on screen
    // above a validation message about a different file entirely.
    setUpload({ phase: 'idle' })
  }, [])

  const ask = useCallback((row: ListedDocument, opener: HTMLElement | null): void => {
    setConfirming({ document: row, opener, deleting: false })
  }, [])

  /** Dismissed without deleting anything. */
  const dismiss = useCallback((): void => {
    const opener = confirming?.opener ?? null
    setConfirming(null)
    // Back to the button that opened it. Guarded on `isConnected`
    // because a list that has been re-read in the meantime has replaced
    // that button, and focusing a detached node silently does nothing
    // while leaving focus on the body - which is worse than not trying.
    if (opener !== null && opener.isConnected) opener.focus()
  }, [confirming])

  const remove = useCallback(
    async (row: ListedDocument): Promise<void> => {
      setConfirming((current) =>
        current === null ? null : { ...current, deleting: true, error: undefined },
      )

      try {
        await deleteDocument(api, row.id)
        setConfirming(null)
        // Announced, and the keyboard moved. The confirmation and the
        // row it was in both go at this point, so there is nothing left
        // here that focus came from: the live region below says which
        // document went, and `rowRemoved` sends the keyboard to the
        // list's heading rather than letting the browser drop it on
        // `<body>`.
        setAnnouncement(`“${row.filename}” was removed from the knowledge base.`)
        setRowRemoved((previous) => previous + 1)
        // Re-read rather than filtered out here: the server is what
        // decides what is in the knowledge base, and a row removed
        // locally would hide a delete that only half happened.
        await load()
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 404) {
          // Somebody else removed it first. There is nothing left to
          // confirm, and the thing to fix is the stale list.
          setConfirming(null)
          setAnnouncement(
            `“${row.filename}” had already been removed. The list has been reloaded.`,
          )
          // Same as a delete that worked: the row and its Delete button
          // are about to go, so the keyboard needs somewhere to land.
          setRowRemoved((previous) => previous + 1)
          await load()
          return
        }
        if (failure instanceof ApiError || failure instanceof NetworkError) {
          // The confirmation stays open with the server's own words in
          // it, so Delete can be pressed again without hunting for the
          // row a second time.
          setConfirming((current) =>
            current === null ? null : { ...current, deleting: false, error: failure.message },
          )
          return
        }
        throw failure
      }
    },
    [api, load],
  )

  const busy = upload.phase === 'sending' || upload.phase === 'reading'
  const ready = fileOf(upload)

  return (
    <div className="documents">
      <Card label="Upload a document">
        <p className="documents__lead">
          PDF or TXT. The document is read when it is uploaded, so anything it cannot read is
          refused rather than stored.
        </p>

        <FileDropzone disabled={busy} onError={reject} onFileSelected={choose} />

        <Button
          // `loading` is what stops a second press: Button disables itself
          // while loading, and also sets aria-busy and swaps in the
          // spinner. `disabled={... || busy}` alongside it was redundant,
          // and worse than redundant - it masked the loss of `loading`
          // from the fault-injection pass, so the one guard that actually
          // matters was untested.
          disabled={ready === null}
          loading={busy}
          onClick={() => {
            if (ready !== null) void send(ready)
          }}
        >
          Upload
        </Button>
      </Card>

      {busy && <Progress upload={upload} />}
      {upload.phase === 'done' && <Succeeded document={upload.document} />}
      {upload.phase === 'failed' && (
        <Failed
          message={upload.message}
          onRetry={upload.canRetry ? () => void send(upload.file) : undefined}
        />
      )}

      {/* Polite: a document being removed is an action's result, not a
          problem. Always rendered, because a live region added to the
          page at the same moment as its text is a region most screen
          readers do not announce. */}
      <p aria-live="polite" className="visually-hidden">
        {announcement}
      </p>

      {/* tabIndex -1 so a delete can send the keyboard here; not in the
          tab order, so nobody tabbing through the page stops on a
          heading. */}
      <h2 className="section-label" ref={listHeading} tabIndex={-1}>
        {LIST_LABEL}
      </h2>

      {documents.phase === 'loading' && (
        /* The shape of a document card, in the card it is loading into. */
        <Card accent="documents">
          <Skeleton label={LOADING_LABEL} lines={3} />
        </Card>
      )}

      {documents.phase === 'failed' && (
        <ErrorState
          description={documents.message}
          onRetry={() => {
            void load()
          }}
          title={LOAD_FAILED_TITLE}
        />
      )}

      {documents.phase === 'ready' && documents.documents.length === 0 && (
        <EmptyState description={EMPTY_DETAIL} icon={<FileText />} title={EMPTY_TITLE} />
      )}

      {documents.phase === 'ready' &&
        documents.documents.map((row) => (
          <DocumentRow
            confirming={confirming !== null && confirming.document.id === row.id ? confirming : undefined}
            document={row}
            key={row.id}
            onCancel={dismiss}
            onConfirm={() => {
              void remove(row)
            }}
            onDelete={ask}
          />
        ))}
    </div>
  )
}

/**
 * One document: what it is, whether it can be retrieved, and a Delete.
 *
 * The confirmation opens inside this card rather than over the page, so
 * what is being deleted is never in doubt - it is attached to the row
 * that was pressed, under the heading that names the file. The Delete
 * button stays rendered beside it, because it is where focus goes back
 * to when the confirmation is dismissed.
 */
function DocumentRow({
  confirming,
  document: row,
  onCancel,
  onConfirm,
  onDelete,
}: {
  /** Set when the confirmation for *this* document is open. */
  confirming?: Confirming
  document: ListedDocument
  onCancel: () => void
  onConfirm: () => void
  onDelete: (row: ListedDocument, opener: HTMLElement | null) => void
}) {
  const pill = sectionsPill(row.section_count)

  return (
    <Card
      accent="documents"
      action={<StatusPill variant={pill.variant}>{pill.label}</StatusPill>}
      // The filename names the card, which is what gives each document a
      // region a screen reader can be moved to - and is how the heading
      // above the confirmation says which document it is about.
      label={row.filename}
    >
      <dl className="documents__facts">
        <Fact label="Size">{formatFileSize(row.size_bytes)}</Fact>
        <Fact label="Type">{row.content_type}</Fact>
        <Fact label="Uploaded">
          <time dateTime={row.uploaded_at}>{uploadedOn(row.uploaded_at)}</time>
        </Fact>
      </dl>

      {row.section_count === 0 && <p className="documents__detail">{NO_SECTIONS_DETAIL}</p>}

      <Button
        onClick={(event) => {
          onDelete(row, event.currentTarget)
        }}
        size="sm"
        variant="danger"
      >
        {DELETE_LABEL}
      </Button>

      {confirming !== undefined && (
        <ConfirmDelete confirming={confirming} onCancel={onCancel} onConfirm={onConfirm} />
      )}
    </Card>
  )
}

/**
 * The confirmation, which names the document it is about.
 *
 * Not `aria-modal`. The rest of the page stays reachable behind this -
 * there is no overlay and no focus trap - and claiming otherwise would
 * tell a screen reader the page is inert when it is not.
 *
 * What it does have is what makes a confirmation usable from a keyboard,
 * stated as it behaves rather than as it reads best:
 *
 * - focus moves into it when it opens, onto Keep it;
 * - **nothing it does itself takes focus out of it**, the request going
 *   out and coming back refused included - see the effect below, which
 *   is what makes that true rather than nearly true. Tabbing away is
 *   another matter: the page behind is reachable on purpose and focus is
 *   not dragged back from there;
 * - **Escape dismisses it, except while the delete is in flight**, when
 *   there is a request on its way whose answer this is the only place to
 *   report;
 * - dismissing it puts focus back on the Delete button that opened it,
 *   as long as that button is still on the page. It is not if the list
 *   was re-read while the confirmation was open - an upload finishing
 *   does that - and `dismiss` then leaves focus where it is rather than
 *   focusing a node that has been detached, which silently does nothing;
 * - **a delete that goes through is the one case where there is no
 *   button to go back to**, because the row goes with it. The keyboard
 *   is sent to the list's heading instead, by `rowRemoved` in
 *   `DocumentsPage` (ON-67). Before that it was left on `<body>`.
 *
 * The version of this before ON-16's review stated the first four
 * flatly, and
 * on the path through a *refused* delete the second, third and fourth
 * were all false. Both buttons are disabled while the request is in
 * flight, a disabled button cannot hold focus, and nothing then put
 * focus anywhere - so a refused delete left a keyboard user on `<body>`,
 * at the top of the page, with a dialog still open in front of them and
 * Escape doing nothing, because the key handler is bound to this element
 * and fires only for keys pressed inside it. Opening the confirmation
 * and dismissing it without deleting behaved exactly as described, which
 * is why the tests were green and the docstring read as true.
 */
function ConfirmDelete({
  confirming,
  onCancel,
  onConfirm,
}: {
  confirming: Confirming
  onCancel: () => void
  onConfirm: () => void
}) {
  const questionId = useId()
  const detailId = useId()
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // One move, when the request goes out, and it is what keeps the
    // keyboard in this dialog for the rest of the dialog's life.
    //
    // Pressing Delete document disables both buttons, and a disabled
    // button cannot hold focus - so unless something moves it, the
    // browser leaves focus on `<body>`: outside the dialog, and out of
    // reach of the key handler below, which is bound to this element and
    // therefore fires only for keys pressed inside it. Focus goes on the
    // panel rather than on a button because there is no enabled button
    // to put it on. The panel is the `alertdialog`, so focusing it also
    // announces the question and the warning again, and `tabIndex={-1}`
    // is what makes it focusable at all.
    //
    // **Unconditional, and that is the point.** Checking first whether
    // focus is already inside the dialog is not enough: when this runs,
    // focus is still on the button that has just been disabled, so the
    // check passes, nothing moves, and the browser takes focus off that
    // button afterwards. Measured in jsdom with a `focusout` listener -
    // this effect sees the Confirm button focused, the next event is a
    // focusout from it, and the click resolves with focus on the body.
    //
    // Nothing is needed when the request comes back refused. Focus is
    // already on the panel and nothing takes it off: the panel is not a
    // control, so it never gets disabled, and React re-renders the
    // buttons inside it rather than replacing it. A second move for that
    // case was written and taken out again - it could only ever fire for
    // somebody who had deliberately tabbed out to the page behind, which
    // is reachable on purpose here, and hauling them back from there is
    // not an improvement.
    if (!confirming.deleting) return
    panel.current?.focus()
  }, [confirming.deleting])

  return (
    <div
      aria-describedby={detailId}
      aria-labelledby={questionId}
      className="documents__confirm"
      ref={panel}
      // Not in the tab order - -1 - but focusable from script, which is
      // what the effect above needs and what keeps Escape working.
      tabIndex={-1}
      onKeyDown={(event) => {
        // Not while the delete is in flight: Escape would close a
        // confirmation whose request is still on its way to the server,
        // and the page would then have nowhere to report the answer.
        if (event.key === 'Escape' && !confirming.deleting) onCancel()
      }}
      role="alertdialog"
    >
      <p className="documents__detail" id={questionId}>
        {confirmQuestion(confirming.document.filename)}
      </p>
      <p className="documents__detail" id={detailId}>
        {CONFIRM_DETAIL}
      </p>

      {confirming.error !== undefined && (
        /* role="alert" so a refused delete is announced when it appears.
           The text is the backend's own wording - it knows why it
           refused, and this page does not. */
        <p className="documents__detail" role="alert">
          {confirming.error}
        </p>
      )}

      <div className="documents__confirm-actions">
        <Button
          // `loading` is what stops a second press, and a second DELETE
          // would be answered 404 because the first one succeeded.
          loading={confirming.deleting}
          onClick={onConfirm}
          size="sm"
          variant="danger"
        >
          {CONFIRM_LABEL}
        </Button>
        <Button
          // Focus lands here: the option that changes nothing is where a
          // confirmation should open, and a stray Enter then keeps the
          // document rather than deleting it.
          autoFocus
          // Not while the delete is in flight. Keeping it pressable would
          // offer a way out that does not cancel the request.
          disabled={confirming.deleting}
          onClick={onCancel}
          size="sm"
          variant="secondary"
        >
          {CANCEL_LABEL}
        </Button>
      </div>
    </div>
  )
}

function Progress({ upload }: { upload: Extract<Upload, { phase: 'sending' | 'reading' }> }) {
  // The ring is only drawn while there is a measurable number to draw.
  // Once the bytes are up, or when the browser could never measure them,
  // a ring would either sit full or sit at nothing - both of which read
  // as a stuck page rather than as work in progress.
  const sending = upload.phase === 'sending' && upload.percent !== null

  return (
    <Card label="Uploading">
      <div className="documents__progress">
        {sending && (
          <ProgressRing accent="documents" label="Uploaded" value={upload.percent ?? 0} />
        )}
        {/* aria-live, so the move from sending to reading is announced
            rather than being a silent change somebody has to go and
            check. Polite: it is progress, not a problem. */}
        <p aria-live="polite" className="documents__phase">
          {upload.phase === 'sending'
            ? `Uploading ${upload.file.name}`
            : `Reading ${upload.file.name}`}
        </p>
      </div>
    </Card>
  )
}

function Succeeded({ document }: { document: UploadedDocument }) {
  return (
    <Card label="Result">
      <Outcome title={SUCCESS_TITLE} variant="success" />
      <p className="documents__detail">{SUCCESS_DETAIL}</p>
      <dl className="documents__facts">
        <Fact label="File">{document.filename}</Fact>
        <Fact label="Size">{formatFileSize(document.size_bytes)}</Fact>
        <Fact label="Type">{document.content_type}</Fact>
      </dl>
    </Card>
  )
}

function Failed({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Card label="Result">
      <Outcome title="Upload failed" variant="danger" />
      {/* role="alert" so it is announced when it appears. The text is the
          backend's own wording where it sent any - it knows why it
          refused the file, and this page does not. */}
      <p className="documents__detail" role="alert">
        {message}
      </p>
      {onRetry !== undefined && (
        <Button onClick={onRetry} variant="secondary">
          Try again
        </Button>
      )}
    </Card>
  )
}

function Outcome({ title, variant }: { title: string; variant: StatusVariant }) {
  return (
    <p className="documents__outcome">
      <StatusPill variant={variant}>{title}</StatusPill>
    </p>
  )
}

function Fact({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="documents__fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}
