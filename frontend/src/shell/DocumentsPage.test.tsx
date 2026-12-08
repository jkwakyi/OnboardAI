/**
 * The Admin Upload Page (ON-42, extended in ON-16).
 *
 * One test per state the tickets name. For the upload: idle, file
 * chosen, uploading, success, validation error, server error with a
 * retry — plus the state the ticket does not name but the server
 * creates, the gap after the last byte is up and before the server has
 * finished reading the document. For the list of what is in the
 * knowledge base: loading, empty, list, deleting, and a load failure
 * with a retry.
 *
 * Two more states came out of ON-16's review, both of them reproduced on
 * the real page before they were written down here: a successful reply
 * that is not a list of documents at all, which used to take the whole
 * page down to a blank screen, and the keyboard's position while a
 * delete is in flight and after one has been refused.
 *
 * These drive the real path. `renderApp` builds a real `SessionProvider`,
 * which builds a real API client, which calls the real transport, which
 * drives a fake `XMLHttpRequest` for the upload and a stubbed `fetch`
 * for the list and the delete. Nothing between the button and the socket
 * is mocked out, so a change that stopped the client attaching the token
 * would fail here rather than passing against a stubbed call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { EMPTY_FILE_MESSAGE, WRONG_TYPE_MESSAGE } from '../components'
import type { ListedDocument } from '../api/documents'
import { stubXhr, type FakeXhr } from '../test/fakeXhr'
import { HR_TOKEN, renderApp } from '../test/renderApp'
import {
  CANCEL_LABEL,
  CONFIRM_DETAIL,
  CONFIRM_LABEL,
  DELETE_LABEL,
  EMPTY_DETAIL,
  EMPTY_TITLE,
  LIST_LABEL,
  LOADING_LABEL,
  LOAD_FAILED_DETAIL,
  LOAD_FAILED_TITLE,
  NO_SECTIONS_DETAIL,
  SUCCESS_DETAIL,
  SUCCESS_TITLE,
  canRetry,
  loadFailureMessage,
  sectionsPill,
  uploadedOn,
} from './DocumentsPage'
import { ApiError, NetworkError } from '../api'
import { UNREADABLE_LIST_MESSAGE, UnreadableListError } from '../api/documents'

/**
 * What the server actually answers 201 with.
 *
 * `content_type` is the bare string `pdf` or `txt`, not a MIME type: the
 * Document Upload service settles the kind from the file's own bytes and
 * stores its own two-value vocabulary. Checked against the running
 * backend rather than assumed — a fixture carrying `application/pdf`
 * would have let this page render something the real server never sends.
 */
const SAVED = {
  id: 12,
  filename: 'handbook.pdf',
  content_type: 'pdf',
  size_bytes: 2048,
  uploaded_at: '2026-11-14T09:00:00Z',
}

/** A row of what `GET /api/documents` answers, in the backend's shape. */
const LISTED: ListedDocument = {
  id: 12,
  filename: '05-benefits-and-wellbeing.pdf',
  content_type: 'pdf',
  size_bytes: 2048,
  uploaded_at: '2026-11-14T09:00:00Z',
  section_count: 9,
}

const ALSO_LISTED: ListedDocument = {
  ...LISTED,
  id: 13,
  filename: '04-time-off-and-leave.pdf',
  section_count: 7,
}

let requests: FakeXhr[]
let fetchMock: ReturnType<typeof vi.fn>
const realXhr = globalThis.XMLHttpRequest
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
 * A knowledge base `fetch` answers from, as the server would.
 *
 * Small enough to read and faithful about the two things these tests
 * turn on: a DELETE really removes the row, and a GET really reports
 * what is left. A stub that answered a fixed list either way would let
 * a page that never re-read the list pass - and one that answered 204
 * to any DELETE would hide the 404 an HR administrator gets when
 * somebody else deleted the document first.
 */
function serves(documents: ListedDocument[]): { remaining: ListedDocument[] } {
  const state = { remaining: [...documents] }

  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      const id = Number(String(url).split('/').pop())
      const before = state.remaining.length
      state.remaining = state.remaining.filter((row) => row.id !== id)
      if (state.remaining.length === before) {
        return jsonResponse(
          { detail: `There is no document ${String(id)}. It may already have been removed.` },
          404,
        )
      }
      return jsonResponse(undefined, 204)
    }
    return jsonResponse(state.remaining)
  })

  return state
}

/**
 * Hold the next request open, and hand back the resolver.
 *
 * The next one, not the first: called after the page has settled it
 * holds the DELETE, which is what the deleting state is made of.
 */
function pending(): {
  resolve: (body?: unknown, status?: number) => void
  reject: (failure: unknown) => void
} {
  let release!: (value: Response) => void
  let refuse!: (failure: unknown) => void
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolveWith, rejectWith) => {
        release = resolveWith
        refuse = rejectWith
      }),
  )
  return {
    // No body and no status is the 204 a successful delete answers.
    resolve: (body?: unknown, status?: number) => {
      release(
        body === undefined
          ? jsonResponse(undefined, status ?? 204)
          : jsonResponse(body, status ?? 200),
      )
    },
    reject: (failure: unknown) => {
      refuse(failure)
    },
  }
}

/** The requests `fetch` was given with this method, as urls, in order. */
function sent(method: string): string[] {
  return fetchMock.mock.calls
    .filter((call) => ((call[1] as RequestInit | undefined)?.method ?? 'GET') === method)
    .map((call) => String(call[0]))
}

function pdf(name = 'handbook.pdf'): File {
  return new File(['%PDF-1.4 some policy text'], name, { type: 'application/pdf' })
}

/**
 * A file the dropzone will reject on its extension.
 *
 * The MIME type is `text/plain` deliberately. The file input carries an
 * `accept` list, and `userEvent.upload` honours it the way the real file
 * picker does — a file matching neither an accepted extension nor an
 * accepted type is discarded before any change event fires, so the
 * component never sees it and never reports an error. A `.docx` labelled
 * `text/plain` gets past the picker and is then caught by the extension
 * check, which is also exactly what a mislabelled file does in real life.
 */
function wrongType(name = 'notes.docx'): File {
  return new File(['some notes'], name, { type: 'text/plain' })
}

function open() {
  return renderApp({ path: '/documents', token: HR_TOKEN })
}

/** Choose a file and press Upload, leaving the request in flight. */
async function startUpload(file = pdf()): Promise<FakeXhr> {
  const user = userEvent.setup()
  await user.upload(screen.getByLabelText(/drop a document here/i), file)
  await user.click(screen.getByRole('button', { name: 'Upload' }))

  await waitFor(() => {
    expect(requests).toHaveLength(1)
  })
  return requests[0]
}

/** Render, and wait for the list's own request to have settled. */
async function openAndSettle() {
  const rendered = open()
  await screen.findByRole('button', { name: 'Upload' })
  await waitFor(() => {
    expect(screen.queryByText(LOADING_LABEL)).not.toBeInTheDocument()
  })
  return rendered
}

/** Open the confirmation on one document, by its filename. */
async function askToDelete(filename: string) {
  const user = userEvent.setup()
  const card = screen.getByRole('region', { name: filename })
  await user.click(within(card).getByRole('button', { name: DELETE_LABEL }))
  return { user, card, dialog: within(card).getByRole('alertdialog') }
}

beforeEach(() => {
  requests = stubXhr()
  // The page reads `GET /api/documents` as soon as it mounts. Without a
  // stub every test here would make a real request to a server that is
  // not running, and the list would render its own error state - with
  // its own "Try again" button beside the upload's.
  fetchMock = vi.fn(async () => jsonResponse([]))
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  globalThis.XMLHttpRequest = realXhr
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
})

describe('before anything is chosen', () => {
  it('invites a file and says which kinds', () => {
    open()

    expect(screen.getByText(/drop a document here/i)).toBeInTheDocument()
    expect(screen.getByText('PDF or TXT')).toBeInTheDocument()
  })

  it('cannot be uploaded', () => {
    open()

    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled()
  })

  it('sends nothing', () => {
    open()

    expect(requests).toHaveLength(0)
  })
})

describe('when a file has been chosen', () => {
  it('names it, with its size', async () => {
    const user = userEvent.setup()
    open()

    await user.upload(screen.getByLabelText(/drop a document here/i), pdf('leave-policy.pdf'))

    expect(screen.getByText('leave-policy.pdf')).toBeInTheDocument()
    expect(screen.getByText('25 B')).toBeInTheDocument()
  })

  it('can now be uploaded', async () => {
    const user = userEvent.setup()
    open()

    await user.upload(screen.getByLabelText(/drop a document here/i), pdf())

    expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled()
  })

  it('has still sent nothing until the button is pressed', async () => {
    const user = userEvent.setup()
    open()

    await user.upload(screen.getByLabelText(/drop a document here/i), pdf())

    expect(requests).toHaveLength(0)
  })
})

describe('while it is uploading', () => {
  it('sends the file to the documents endpoint, with the token', async () => {
    open()
    const xhr = await startUpload()

    expect(xhr.sent.method).toBe('POST')
    expect(xhr.sent.url).toMatch(/\/documents$/)
    expect(xhr.sent.headers.Authorization).toBe(`Bearer ${HR_TOKEN}`)
  })

  it('shows how far the file has got', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.progress(40, 100)
    })

    expect(screen.getByRole('img', { name: 'Uploaded: 40%' })).toBeInTheDocument()
  })

  it('names the file being uploaded', async () => {
    open()
    const xhr = await startUpload(pdf('leave-policy.pdf'))

    act(() => {
      xhr.progress(40, 100)
    })

    expect(screen.getByText('Uploading leave-policy.pdf')).toBeInTheDocument()
  })

  it('cannot be uploaded again while it is in flight', async () => {
    open()
    await startUpload()

    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled()
  })

  it('will not take another file while it is in flight', async () => {
    open()
    await startUpload()

    expect(screen.getByLabelText(/drop a document here/i)).toBeDisabled()
  })
})

describe('once the bytes are up but the server is still reading', () => {
  it('stops reporting a percentage', async () => {
    // A ring parked at 100% while the server extracts the text reads as a
    // hung page. The server does that work before it answers, so there is
    // a real gap here and it is not a percentage of anything.
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.progress(100, 100)
    })

    expect(screen.queryByRole('img', { name: /uploaded/i })).not.toBeInTheDocument()
  })

  it('says it is being read, not that it is still uploading', async () => {
    open()
    const xhr = await startUpload(pdf('leave-policy.pdf'))

    act(() => {
      xhr.progress(100, 100)
    })

    expect(screen.getByText('Reading leave-policy.pdf')).toBeInTheDocument()
    expect(screen.queryByText(/^Uploading /)).not.toBeInTheDocument()
  })

  it('announces the change rather than leaving it to be noticed', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.progress(100, 100)
    })

    expect(screen.getByText(/^Reading /)).toHaveAttribute('aria-live', 'polite')
  })

  it('is not dragged back by a late progress event', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.progress(100, 100)
      xhr.progress(60, 100)
    })

    expect(screen.getByText(/^Reading /)).toBeInTheDocument()
  })

  it('survives a progress event arriving after the answer', async () => {
    // Not hypothetical, and not merely untidy: the branch that moves to
    // 'reading' reads the file out of the current state, and a finished
    // state has no file in it. An unguarded late event therefore replaces
    // the success card with "Reading undefined".
    open()
    const xhr = await startUpload()
    act(() => {
      xhr.respond(201, SAVED)
    })
    await screen.findByText(SUCCESS_TITLE)

    act(() => {
      xhr.progress(100, 100)
    })

    expect(screen.getByText(SUCCESS_TITLE)).toBeInTheDocument()
    expect(screen.queryByText(/^Reading /)).not.toBeInTheDocument()
  })
})

describe('when the upload succeeds', () => {
  it('says the document was saved', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.respond(201, SAVED)
    })

    expect(await screen.findByText(SUCCESS_TITLE)).toBeInTheDocument()
  })

  it('says the document can now be found', async () => {
    // Until ON-41 this asserted the opposite: U4 did not exist, so the
    // page had to say the document could not answer questions yet. The
    // upload now embeds its sections before it answers at all - a 201
    // means the vectors are stored - so the careful wording has become
    // the lie, and claiming less than is true sends an HR administrator
    // off to re-upload a document that was fine.
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.respond(201, SAVED)
    })

    expect(await screen.findByText(SUCCESS_DETAIL)).toBeInTheDocument()
    expect(screen.queryByText(/not connected/i)).not.toBeInTheDocument()
  })

  it('shows what the server recorded, not what was chosen', async () => {
    // The server settles the content type and the stored filename, and a
    // page that echoed its own copy would hide any disagreement.
    open()
    const xhr = await startUpload(pdf('chosen-name.pdf'))

    act(() => {
      xhr.respond(201, { ...SAVED, filename: 'handbook.pdf' })
    })

    expect(await screen.findByText('handbook.pdf')).toBeInTheDocument()
    expect(screen.getByText('pdf')).toBeInTheDocument()
    expect(screen.getByText('2.0 KB')).toBeInTheDocument()
  })

  it('stops showing progress', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.progress(50, 100)
      xhr.respond(201, SAVED)
    })

    await screen.findByText(SUCCESS_TITLE)
    expect(screen.queryByText(/^Uploading /)).not.toBeInTheDocument()
  })
})

describe('when the file itself is refused', () => {
  it('shows the wrong-type message without sending anything', async () => {
    const user = userEvent.setup()
    open()

    await user.upload(screen.getByLabelText(/drop a document here/i), wrongType())

    expect(screen.getByText(WRONG_TYPE_MESSAGE)).toBeInTheDocument()
    expect(requests).toHaveLength(0)
  })

  it('shows the empty-file message without sending anything', async () => {
    const user = userEvent.setup()
    open()

    await user.upload(
      screen.getByLabelText(/drop a document here/i),
      new File([], 'empty.txt', { type: 'text/plain' }),
    )

    expect(screen.getByText(EMPTY_FILE_MESSAGE)).toBeInTheDocument()
    expect(requests).toHaveLength(0)
  })

  it('cannot be uploaded', async () => {
    const user = userEvent.setup()
    open()

    await user.upload(screen.getByLabelText(/drop a document here/i), wrongType())

    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled()
  })

  it('clears an earlier result, so it is not read as this file’s', async () => {
    const user = userEvent.setup()
    open()
    const xhr = await startUpload()
    act(() => {
      xhr.respond(201, SAVED)
    })
    await screen.findByText(SUCCESS_TITLE)

    await user.upload(screen.getByLabelText(/drop a document here/i), wrongType())

    expect(screen.queryByText(SUCCESS_TITLE)).not.toBeInTheDocument()
  })
})

describe('when the server refuses it', () => {
  it('shows the backend’s own wording', async () => {
    // It knows why it refused the file. This page does not, and should
    // not be guessing from a status code when a sentence was supplied.
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.respond(422, { detail: 'That document contains no readable text.' })
    })

    expect(await screen.findByText('That document contains no readable text.')).toBeInTheDocument()
  })

  it('announces the failure', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.respond(413, { detail: 'That file is too large.' })
    })

    expect(await screen.findByRole('alert')).toHaveTextContent('That file is too large.')
  })

  it('offers no retry for a file that will be refused identically', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.respond(415, { detail: 'Only PDF and TXT documents are accepted.' })
    })

    await screen.findByText('Upload failed')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('says a document is already uploaded, and does not offer to send it again', async () => {
    // ON-74: the second copy is refused with a 409 rather than stored,
    // because its sections would compete with the original's for the top
    // 5 and crowd other documents out of the answer. Trying again with
    // the same file gets the same answer, so there is nothing to retry.
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.respond(409, {
        detail:
          '"handbook.pdf" has already been uploaded, so it was not stored again. ' +
          'The copy that is already there has not been changed.',
      })
    })

    expect(await screen.findByText(/already been uploaded/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('offers a retry when the server merely broke', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.respond(500, { detail: 'The document could not be read. Please try again.' })
    })

    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('actually sends the file again on retry', async () => {
    const user = userEvent.setup()
    open()
    const xhr = await startUpload()
    act(() => {
      xhr.respond(500, {})
    })

    await user.click(await screen.findByRole('button', { name: 'Try again' }))

    await waitFor(() => {
      expect(requests).toHaveLength(2)
    })
    expect(requests[1].sent.body).toBeInstanceOf(FormData)
  })

  it('succeeds on a retry that works', async () => {
    const user = userEvent.setup()
    open()
    const first = await startUpload()
    act(() => {
      first.respond(500, {})
    })
    await user.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => {
      expect(requests).toHaveLength(2)
    })

    act(() => {
      requests[1].respond(201, SAVED)
    })

    expect(await screen.findByText(SUCCESS_TITLE)).toBeInTheDocument()
    expect(screen.queryByText('Upload failed')).not.toBeInTheDocument()
  })
})

describe('when the server cannot be reached', () => {
  it('says so, and offers a retry', async () => {
    open()
    const xhr = await startUpload()

    act(() => {
      xhr.networkFailure()
    })

    expect(await screen.findByText(/could not be reached/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })
})

describe('deciding whether a retry is worth offering', () => {
  it.each([400, 409, 413, 415, 422])(
    'is pointless for %d, which is about the file',
    (status) => {
      expect(canRetry(new ApiError(status, 'no'))).toBe(false)
    },
  )

  it.each([429, 500, 502, 503])('is worth it for %d, which is about the server', (status) => {
    expect(canRetry(new ApiError(status, 'no'))).toBe(true)
  })

  it('is worth it when the request never arrived', () => {
    expect(canRetry(new NetworkError('no'))).toBe(true)
  })

  it('is not offered for something this page does not understand', () => {
    expect(canRetry(new TypeError('something else entirely'))).toBe(false)
  })
})

describe('who may open it', () => {
  it('is not available to an employee', async () => {
    const { EMPLOYEE_TOKEN } = await import('../test/tokens')
    renderApp({ path: '/documents', token: EMPLOYEE_TOKEN })

    expect(screen.queryByText(/drop a document here/i)).not.toBeInTheDocument()
  })
})

// --- the list of what is in the knowledge base (ON-16) ---------------
//
// One test per state the ticket's build instruction names: loading,
// empty, list, deleting, and a load failure with a retry.

describe('while the list is being loaded', () => {
  it('shows the shape of what is coming, and says what it is', async () => {
    pending()
    open()

    expect(await screen.findByText(LOADING_LABEL)).toBeInTheDocument()
  })

  it('does not claim the knowledge base is empty before it knows', async () => {
    pending()
    open()
    await screen.findByText(LOADING_LABEL)

    expect(screen.queryByText(EMPTY_TITLE)).not.toBeInTheDocument()
  })

  it('reads the endpoint the contracts name, with the token', async () => {
    serves([LISTED])
    await openAndSettle()

    expect(sent('GET').some((url) => url.endsWith('/documents'))).toBe(true)
    const headers = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers
    expect(headers.Authorization).toBe(`Bearer ${HR_TOKEN}`)
  })
})

describe('when the knowledge base is empty', () => {
  it('says so, and says what would fill it', async () => {
    serves([])
    await openAndSettle()

    expect(screen.getByText(EMPTY_TITLE)).toBeInTheDocument()
    expect(screen.getByText(EMPTY_DETAIL)).toBeInTheDocument()
  })

  it('offers nothing to delete', async () => {
    serves([])
    await openAndSettle()

    expect(screen.queryByRole('button', { name: DELETE_LABEL })).not.toBeInTheDocument()
  })
})

describe('when there are documents', () => {
  it('names each one', async () => {
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()

    for (const row of [LISTED, ALSO_LISTED]) {
      expect(screen.getByRole('region', { name: row.filename })).toBeInTheDocument()
    }
  })

  it('leaves them in the order the server sent them', async () => {
    // Newest first is the server's decision, and it breaks a tie on the
    // row id - which this page does not have an opinion about. Sorting
    // again here would be a second answer to the same question.
    serves([ALSO_LISTED, LISTED])
    await openAndSettle()

    const named = screen
      .getAllByRole('region')
      .map((region) => region.getAttribute('aria-labelledby'))
      .map((id) => (id === null ? '' : (document.getElementById(id)?.textContent ?? '')))

    expect(named.filter((name) => name.endsWith('.pdf'))).toEqual([
      ALSO_LISTED.filename,
      LISTED.filename,
    ])
  })

  it('says how many sections each one has', async () => {
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()

    const card = screen.getByRole('region', { name: LISTED.filename })
    expect(within(card).getByText('9 sections')).toBeInTheDocument()
    const other = screen.getByRole('region', { name: ALSO_LISTED.filename })
    expect(within(other).getByText('7 sections')).toBeInTheDocument()
  })

  it('shows the size, the type and the day it was uploaded', async () => {
    serves([LISTED])
    await openAndSettle()

    const card = screen.getByRole('region', { name: LISTED.filename })
    expect(within(card).getByText('2.0 KB')).toBeInTheDocument()
    expect(within(card).getByText('pdf')).toBeInTheDocument()
    expect(within(card).getByText('2026-11-14')).toBeInTheDocument()
  })

  it('warns about a document with no sections, which nothing can cite', async () => {
    // It should never happen - the upload discards a document whose text
    // it could not split or embed - so it is shown as the fault it is
    // rather than as a neutral "pending" that invites waiting.
    serves([{ ...LISTED, section_count: 0 }])
    await openAndSettle()

    const card = screen.getByRole('region', { name: LISTED.filename })
    expect(within(card).getByText('No sections')).toBeInTheDocument()
    expect(within(card).getByText(NO_SECTIONS_DETAIL)).toBeInTheDocument()
  })
})

describe('when the list cannot be loaded', () => {
  it('says so and offers a retry', async () => {
    const held = pending()
    open()
    await screen.findByText(LOADING_LABEL)

    held.reject(new TypeError('the server is not there'))

    expect(await screen.findByText(LOAD_FAILED_TITLE)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('loads it on the retry', async () => {
    const user = userEvent.setup()
    const held = pending()
    open()
    await screen.findByText(LOADING_LABEL)
    held.reject(new TypeError('the server is not there'))
    await screen.findByText(LOAD_FAILED_TITLE)
    serves([LISTED])

    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByRole('region', { name: LISTED.filename })).toBeInTheDocument()
    expect(screen.queryByText(LOAD_FAILED_TITLE)).not.toBeInTheDocument()
  })
})

describe('when the server answers the list with something that is not a list', () => {
  // A success status says the request was not refused. It says nothing
  // about the shape of the body, and `listDocuments` declares a list - so
  // before this was checked the page carried whatever arrived into
  // `documents.map` and threw a TypeError there. With no error boundary
  // above the page React unmounts the tree, and an HR administrator gets
  // a blank screen with no retry on it instead of the error state the
  // ticket asks for.

  it('reports a failed load with a retry, for a 200 carrying an object', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ documents: [LISTED] }))
    await openAndSettle()

    expect(screen.getByText(LOAD_FAILED_TITLE)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('leaves the rest of the page standing, rather than blanking it', async () => {
    // The assertions above are about a page that still exists. This is
    // the one that fails if the tree came down: nothing else on it
    // survives a throw out of the list's own render.
    fetchMock.mockImplementation(async () => jsonResponse({ documents: [LISTED] }))
    await openAndSettle()

    expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument()
    expect(screen.getByText(/drop a document here/i)).toBeInTheDocument()
  })

  it('reports a failed load with a retry, for a 200 carrying null', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(null))
    await openAndSettle()

    expect(screen.getByText(LOAD_FAILED_TITLE)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument()
  })

  it('says what happened rather than showing an empty knowledge base', async () => {
    // The wrong answer here is the empty state: it tells an HR
    // administrator nothing has been uploaded, which is a different fact
    // and sends them to upload a second copy of everything.
    fetchMock.mockImplementation(async () => jsonResponse({ documents: [] }))
    await openAndSettle()

    expect(screen.getByText(UNREADABLE_LIST_MESSAGE)).toBeInTheDocument()
    expect(screen.queryByText(EMPTY_TITLE)).not.toBeInTheDocument()
  })

  it('loads the list on the retry, once the server answers properly', async () => {
    const user = userEvent.setup()
    fetchMock.mockImplementation(async () => jsonResponse({ documents: [] }))
    await openAndSettle()
    await screen.findByText(LOAD_FAILED_TITLE)
    serves([LISTED])

    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByRole('region', { name: LISTED.filename })).toBeInTheDocument()
  })
})

describe('what the list says about a failure', () => {
  it('shows the backend’s own wording for a refusal', () => {
    expect(loadFailureMessage(new ApiError(500, 'The database is down.'))).toBe(
      'The database is down.',
    )
  })

  it('shows the standing sentence when nothing answered', () => {
    expect(loadFailureMessage(new NetworkError('could not be reached'))).toBe(
      'could not be reached',
    )
  })

  it('shows what was wrong with a reply that was not a list', () => {
    expect(loadFailureMessage(new UnreadableListError(UNREADABLE_LIST_MESSAGE))).toBe(
      UNREADABLE_LIST_MESSAGE,
    )
  })

  it('does not put a developer’s message on the page', () => {
    // Anything this code did not write is internal text. It still has to
    // produce the error state - a failure with nowhere to go unmounts the
    // page - but not by quoting itself at an HR administrator.
    expect(loadFailureMessage(new TypeError('x.map is not a function'))).toBe(LOAD_FAILED_DETAIL)
    expect(loadFailureMessage('a string nobody threw on purpose')).toBe(LOAD_FAILED_DETAIL)
  })
})

describe('asking to delete a document', () => {
  it('opens a confirmation that names that document', async () => {
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()

    const { dialog } = await askToDelete(ALSO_LISTED.filename)

    // The filename as a literal, not `confirmQuestion(filename)`: an
    // assertion built from the same function the code calls moves with
    // it, so a confirmation reduced to "this document" would pass. The
    // list is a run of handbook chapters with names a few characters
    // apart, and a dialog that does not say which one is how the wrong
    // chapter gets deleted.
    expect(dialog).toHaveTextContent('04-time-off-and-leave.pdf')
    expect(dialog).not.toHaveTextContent('05-benefits-and-wellbeing.pdf')
  })

  it('says what deleting costs, and that it cannot be undone', async () => {
    serves([LISTED])
    await openAndSettle()

    const { dialog } = await askToDelete(LISTED.filename)

    expect(dialog).toHaveTextContent(CONFIRM_DETAIL)
  })

  it('sends nothing until it is confirmed', async () => {
    serves([LISTED])
    await openAndSettle()

    await askToDelete(LISTED.filename)

    expect(sent('DELETE')).toEqual([])
  })

  it('puts focus on the option that changes nothing', async () => {
    serves([LISTED])
    await openAndSettle()

    const { dialog } = await askToDelete(LISTED.filename)

    expect(within(dialog).getByRole('button', { name: CANCEL_LABEL })).toHaveFocus()
  })

  it('opens only on the document whose Delete was pressed', async () => {
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()

    await askToDelete(LISTED.filename)

    const other = screen.getByRole('region', { name: ALSO_LISTED.filename })
    expect(within(other).queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})

describe('changing your mind', () => {
  it('sends nothing and leaves the document listed', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)

    await user.click(within(card).getByRole('button', { name: CANCEL_LABEL }))

    expect(within(card).queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(sent('DELETE')).toEqual([])
    expect(screen.getByRole('region', { name: LISTED.filename })).toBeInTheDocument()
  })

  it('gives focus back to the Delete button it came from', async () => {
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(ALSO_LISTED.filename)

    await user.click(within(card).getByRole('button', { name: CANCEL_LABEL }))

    expect(within(card).getByRole('button', { name: DELETE_LABEL })).toHaveFocus()
  })

  it('closes on Escape, which is what a dialog does', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)

    await user.keyboard('{Escape}')

    expect(within(card).queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: DELETE_LABEL })).toHaveFocus()
    expect(sent('DELETE')).toEqual([])
  })
})

describe('while the delete is in flight', () => {
  it('says the confirm button is busy and refuses a second press', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    const confirm = within(card).getByRole('button', { name: CONFIRM_LABEL })
    expect(confirm).toHaveAttribute('aria-busy', 'true')
    expect(confirm).toBeDisabled()

    await user.click(confirm)
    expect(sent('DELETE')).toHaveLength(1)

    held.resolve()
  })

  it('does not offer a way out that would not cancel the request', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    expect(within(card).getByRole('button', { name: CANCEL_LABEL })).toBeDisabled()

    held.resolve()
  })

  it('keeps the keyboard on something inside the confirmation', async () => {
    // Both buttons are disabled for the duration and a disabled button
    // cannot hold focus, so unless something moves it the browser leaves
    // it on <body> - which takes the keyboard out of the dialog and out
    // of reach of the Escape handler bound to it.
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    // Two assertions, and the second is what makes this test worth
    // having. jsdom does not always take focus off a control the moment
    // it is disabled, where a browser does - so without it this passed
    // whenever focus happened to be left sitting on the disabled Confirm
    // button, which is a state no browser ever produces. Measured: with
    // the focus move removed from the page it went red 5 times in 10,
    // and with this line it goes red every time.
    const active = document.activeElement as HTMLElement
    expect(within(card).getByRole('alertdialog')).toContainElement(active)
    expect(active).not.toBeDisabled()

    held.resolve()
  })

  it('still refuses Escape, which would leave the answer nowhere to go', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()
    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    await user.keyboard('{Escape}')

    expect(within(card).getByRole('alertdialog')).toBeInTheDocument()

    held.resolve()
  })
})

describe('when the delete succeeds', () => {
  it('sends it to the document’s own path', async () => {
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    await waitFor(() => {
      expect(sent('DELETE')).toHaveLength(1)
    })
    expect(sent('DELETE')[0]).toMatch(/\/documents\/12$/)
  })

  it('re-reads the list from the server rather than editing it here', async () => {
    // A row removed locally would report a withdrawal that only half
    // happened, and employees would go on being answered from it.
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()
    const before = sent('GET').length
    const { user, card } = await askToDelete(LISTED.filename)

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    await waitFor(() => {
      expect(sent('GET').length).toBeGreaterThan(before)
    })
  })

  it('shows the list without that document, and with the others', async () => {
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: LISTED.filename })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('region', { name: ALSO_LISTED.filename })).toBeInTheDocument()
  })

  it('announces it, rather than leaving a row to be noticed as missing', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    const announced = await screen.findByText(new RegExp(`${LISTED.filename}.*was removed`))
    expect(announced).toHaveAttribute('aria-live', 'polite')
  })

  it('sends the keyboard to the list’s heading, not to the top of the page', async () => {
    // The path the earlier focus work did not cover (ON-67). Dismissing
    // the confirmation puts focus back on the Delete button; confirming
    // it takes that button away with the row, so there is nothing to go
    // back to. Before this, the browser's answer to that was `<body>` -
    // measured, `document.activeElement.tagName` was `BODY` - which
    // sends the next Tab back to the skip link with nothing saying why.
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: LISTED.filename })).not.toBeInTheDocument()
    })

    const heading = screen.getByRole('heading', { name: LIST_LABEL })
    await waitFor(() => {
      expect(heading).toHaveFocus()
    })
    // Not in the tab order, so nobody tabbing the page stops on it.
    expect(heading).toHaveAttribute('tabindex', '-1')

    // And the next Tab from there reaches the remaining document's
    // Delete rather than starting the page again.
    await user.tab()
    expect(
      within(screen.getByRole('region', { name: ALSO_LISTED.filename })).getByRole('button', {
        name: DELETE_LABEL,
      }),
    ).toHaveFocus()
  })

  it('does the same when somebody else had already removed it', async () => {
    // The 404 path ends the same way: the confirmation closes and the
    // row goes with the reload, so the keyboard needs the same landing
    // place. It had the same `BODY` before this.
    serves([LISTED, ALSO_LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)

    // Deleted by somebody else between the list being read and Delete
    // being pressed, which is what the stub's 404 stands for.
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ detail: 'There is no document 12.' }, 404),
    )
    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    await screen.findByText(new RegExp(`${LISTED.filename}.*had already been removed`))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: LIST_LABEL })).toHaveFocus()
    })
  })
})

describe('when the delete is refused', () => {
  it('keeps the confirmation open with the server’s own words', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()
    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    held.resolve({ detail: 'The document could not be removed. Please try again.' }, 500)

    expect(
      await within(card).findByText('The document could not be removed. Please try again.'),
    ).toBeInTheDocument()
    expect(within(card).getByRole('alertdialog')).toBeInTheDocument()
  })

  it('leaves the document listed and lets it be tried again', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()
    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))
    held.resolve({ detail: 'The document could not be removed. Please try again.' }, 500)
    await within(card).findByText(/could not be removed/)

    expect(screen.getByRole('region', { name: LISTED.filename })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: CONFIRM_LABEL })).toBeEnabled()
  })

  it('does not leave the keyboard at the top of the page', async () => {
    // What the review probe found: focus on <body>, whose first text is
    // the skip link, with the confirmation still open in front of it and
    // Escape doing nothing. Asserted on the real activeElement rather
    // than on the dialog's text, which is there either way.
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()
    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))
    held.resolve({ detail: 'The document could not be removed. Please try again.' }, 500)
    await within(card).findByText(/could not be removed/)

    expect(document.activeElement).not.toBe(document.body)
    expect(within(card).getByRole('alertdialog')).toContainElement(
      document.activeElement as HTMLElement,
    )
  })

  it('closes on Escape afterwards, and gives focus back to the Delete button', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()
    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))
    held.resolve({ detail: 'The document could not be removed. Please try again.' }, 500)
    await within(card).findByText(/could not be removed/)

    await user.keyboard('{Escape}')

    expect(within(card).queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: DELETE_LABEL })).toHaveFocus()
    // Dismissed, not deleted: the only DELETE sent is the one that was
    // refused.
    expect(sent('DELETE')).toHaveLength(1)
    expect(screen.getByRole('region', { name: LISTED.filename })).toBeInTheDocument()
  })

  it('can still be given up on with Keep it', async () => {
    serves([LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    const held = pending()
    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))
    held.resolve({ detail: 'The document could not be removed. Please try again.' }, 500)
    await within(card).findByText(/could not be removed/)

    await user.click(within(card).getByRole('button', { name: CANCEL_LABEL }))

    expect(within(card).queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: DELETE_LABEL })).toHaveFocus()
  })

  it('says a document somebody else removed is already gone, and reloads', async () => {
    // The 404 the server answers for a stale list. There is nothing left
    // to confirm, so the confirmation closes and the list is re-read.
    const base = serves([LISTED, ALSO_LISTED])
    await openAndSettle()
    const { user, card } = await askToDelete(LISTED.filename)
    // Somebody else got there first, between the list and the click.
    base.remaining = [ALSO_LISTED]

    await user.click(within(card).getByRole('button', { name: CONFIRM_LABEL }))

    expect(
      await screen.findByText(new RegExp(`${LISTED.filename}.*had already been removed`)),
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: LISTED.filename })).not.toBeInTheDocument()
    })
  })
})

describe('after an upload', () => {
  it('shows the new document in the list', async () => {
    // Without this the page tells an HR administrator the upload worked
    // and then shows a list that does not contain it.
    const base = serves([])
    await openAndSettle()
    const xhr = await startUpload()
    base.remaining = [LISTED]

    act(() => {
      xhr.respond(201, SAVED)
    })

    expect(await screen.findByRole('region', { name: LISTED.filename })).toBeInTheDocument()
  })
})

describe('what the page says about a document', () => {
  it('counts the sections, and says so in the plural only when it should', () => {
    expect(sectionsPill(9)).toEqual({ label: '9 sections', variant: 'success' })
    expect(sectionsPill(1)).toEqual({ label: '1 section', variant: 'success' })
  })

  it('treats a document with no sections as a fault, not a state to wait out', () => {
    expect(sectionsPill(0)).toEqual({ label: 'No sections', variant: 'danger' })
  })

  it('shows the server’s own day, so two readers see the same one', () => {
    expect(uploadedOn('2026-11-14T09:00:00Z')).toBe('2026-11-14')
  })

  it('says nothing it cannot read', () => {
    expect(uploadedOn('not a timestamp')).toBe('Unknown')
  })
})
