/**
 * The Documents API client (ON-42, extended in ON-16).
 *
 * ON-16 adds the list and the delete, and with the list the one thing
 * this layer is the only place that can do: deciding whether a reply
 * that arrived successfully is actually a list of documents.
 */
import { describe, expect, it, vi } from 'vitest'

import { createApiClient } from './client'
import {
  FILE_FIELD,
  UNREADABLE_LIST_MESSAGE,
  UnreadableListError,
  deleteDocument,
  listDocuments,
  uploadDocument,
} from './documents'

function clientThatRecords() {
  const upload = vi.fn().mockResolvedValue({ id: 1 })
  return { client: { request: vi.fn(), upload, token: null }, upload }
}

function clientThatAnswers(answer: unknown) {
  const request = vi.fn().mockResolvedValue(answer)
  return { client: { request, upload: vi.fn(), token: null }, request }
}

describe('uploading a document', () => {
  it('posts to the endpoint the contracts name', async () => {
    const { client, upload } = clientThatRecords()

    await uploadDocument(client, new File(['x'], 'handbook.pdf'))

    expect(upload).toHaveBeenCalledWith('/documents', expect.any(FormData), {})
  })

  it('sends the file under the field name the server reads', async () => {
    const { client, upload } = clientThatRecords()
    const file = new File(['policy text'], 'handbook.pdf', { type: 'application/pdf' })

    await uploadDocument(client, file)

    // The literal 'file', not FILE_FIELD. Asserting against the same
    // constant the code uses makes the test agree with whatever that
    // constant says - rename it to 'document' and both sides move
    // together, so nothing fails. The server reads a field called 'file',
    // and that string is the fact worth pinning. The fault-injection pass
    // is what caught this: renaming the constant broke the upload and no
    // test minded.
    const sent = upload.mock.calls[0][1] as FormData
    const got = sent.get('file') as File
    expect(got).not.toBeNull()
    expect(got.name).toBe('handbook.pdf')
    expect(got.type).toBe('application/pdf')
    expect(got.size).toBe(file.size)
  })

  it('exports the field name the server actually reads', () => {
    expect(FILE_FIELD).toBe('file')
  })

  it('keeps the filename, so it is not stored as "blob"', async () => {
    // A File carries its own name and FormData uses it, so this passes
    // without `append`'s third argument - which is why that argument is
    // not there. What is being guarded is that a File is sent rather than
    // a bare Blob, since a Blob has no name and arrives as "blob".
    const { client, upload } = clientThatRecords()

    await uploadDocument(client, new File(['x'], 'leave-policy.pdf'))

    const sent = upload.mock.calls[0][1] as FormData
    expect((sent.get('file') as File).name).toBe('leave-policy.pdf')
  })

  it('passes progress and abort straight through', async () => {
    const { client, upload } = clientThatRecords()
    const onProgress = vi.fn()
    const signal = new AbortController().signal

    await uploadDocument(client, new File(['x'], 'a.txt'), { onProgress, signal })

    expect(upload).toHaveBeenCalledWith('/documents', expect.any(FormData), {
      onProgress,
      signal,
    })
  })

  it('returns what the server said about the document', async () => {
    const saved = {
      id: 12,
      filename: 'handbook.pdf',
      content_type: 'application/pdf',
      size_bytes: 2048,
      uploaded_at: '2026-11-14T09:00:00Z',
    }
    const client = { request: vi.fn(), upload: vi.fn().mockResolvedValue(saved), token: null }

    await expect(uploadDocument(client, new File(['x'], 'handbook.pdf'))).resolves.toEqual(saved)
  })
})

describe('the client’s own upload method', () => {
  it('puts the base url in front of the path', async () => {
    const uploadImpl = vi.fn().mockResolvedValue({ id: 1 })
    const client = createApiClient({ baseUrl: 'http://backend.test/api', uploadImpl })

    await client.upload('/documents', new FormData())

    expect(uploadImpl).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://backend.test/api/documents' }),
    )
  })

  it('hands the transport the token and the sign-out callback', async () => {
    // The whole reason the upload goes through the client rather than
    // being called from the page: one place attaches the token, and one
    // place decides what a 401 means.
    const uploadImpl = vi.fn().mockResolvedValue({ id: 1 })
    const onUnauthorised = vi.fn()
    const client = createApiClient({ token: 'a-token', onUnauthorised, uploadImpl })

    await client.upload('/documents', new FormData())

    expect(uploadImpl).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'a-token', onUnauthorised }),
    )
  })
})

/** One row of what `GET /api/documents` answers, in the backend's shape. */
const LISTED = {
  id: 12,
  filename: 'handbook.pdf',
  content_type: 'pdf',
  size_bytes: 2048,
  uploaded_at: '2026-11-14T09:00:00Z',
  section_count: 9,
}

describe('listing the documents', () => {
  it('gets the endpoint the contracts name', async () => {
    const { client, request } = clientThatAnswers([LISTED])

    await listDocuments(client)

    expect(request).toHaveBeenCalledWith('/documents', { method: 'GET', signal: undefined })
  })

  it('returns the rows in the order the server sent them', async () => {
    // Not re-sorted here. The server breaks a tie on the row id, which
    // this has no opinion about, so sorting again would be a second
    // answer to the same question and the two would drift apart.
    const { client } = clientThatAnswers([
      { ...LISTED, id: 3 },
      { ...LISTED, id: 9 },
      { ...LISTED, id: 7 },
    ])

    const listed = await listDocuments(client)

    expect(listed.map((row) => row.id)).toEqual([3, 9, 7])
  })

  it('keeps the section count, which is what the status is drawn from', async () => {
    const { client } = clientThatAnswers([{ ...LISTED, section_count: 0 }])

    const listed = await listDocuments(client)

    expect(listed[0].section_count).toBe(0)
  })

  it('passes an abort signal through', async () => {
    const { client, request } = clientThatAnswers([])
    const signal = new AbortController().signal

    await listDocuments(client, { signal })

    expect(request).toHaveBeenCalledWith('/documents', { method: 'GET', signal })
  })
})

describe('when a successful reply is not a list of documents', () => {
  // A 200 says the request was not refused. It says nothing about the
  // shape of what came with it, and the declared return type makes every
  // caller believe it is a list. Before this check the page carried an
  // object straight into `.map` and threw a TypeError there, which with
  // no error boundary above it blanked the whole page.

  it.each([
    ['an object', { documents: [LISTED] }],
    ['null', null],
    ['a bare number', 7],
    ['a string', '[]'],
    // What `client.request` returns for a 204, which is not a list either.
    ['nothing at all', undefined],
  ])('refuses %s rather than passing it on', async (_name, body) => {
    const { client } = clientThatAnswers(body)

    await expect(listDocuments(client)).rejects.toThrow(UnreadableListError)
  })

  it('refuses a list whose rows are not documents', async () => {
    // An array passes `.map` and renders a run of cards with no name, no
    // size and no pill - which reads as a knowledge base full of broken
    // documents rather than as a reply that could not be read.
    const { client } = clientThatAnswers(['handbook.pdf', 'leave-policy.pdf'])

    await expect(listDocuments(client)).rejects.toThrow(UnreadableListError)
  })

  it.each([
    'id',
    'filename',
    'content_type',
    'size_bytes',
    'uploaded_at',
    'section_count',
  ])('refuses a row with no %s, which the page renders', async (field) => {
    const row: Record<string, unknown> = { ...LISTED }
    delete row[field]
    const { client } = clientThatAnswers([row])

    await expect(listDocuments(client)).rejects.toThrow(UnreadableListError)
  })

  it('refuses a row whose section count arrived as a string', async () => {
    // The pill is drawn by comparing it against 0 and 1, and '0' > 1 is
    // false while '0' === 0 is also false, so a string count renders as
    // "No sections" on a document that has nine.
    const { client } = clientThatAnswers([{ ...LISTED, section_count: '9' }])

    await expect(listDocuments(client)).rejects.toThrow(UnreadableListError)
  })

  it('says what went wrong in words a page can show', async () => {
    const { client } = clientThatAnswers({ documents: [] })

    await expect(listDocuments(client)).rejects.toThrow(UNREADABLE_LIST_MESSAGE)
  })

  it('still accepts a row carrying fields this does not know about', async () => {
    // Forward compatibility: a field added to the endpoint must not make
    // the whole list unreadable, because the page reads the ones it needs
    // by name and ignores the rest.
    const { client } = clientThatAnswers([{ ...LISTED, uploaded_by: 8 }])

    await expect(listDocuments(client)).resolves.toHaveLength(1)
  })
})

describe('deleting a document', () => {
  it('sends a DELETE to the document’s own path', async () => {
    const { client, request } = clientThatAnswers(undefined)

    await deleteDocument(client, 12)

    expect(request).toHaveBeenCalledWith('/documents/12', {
      method: 'DELETE',
      signal: undefined,
    })
  })

  it('does not put the id in a query string or a body', async () => {
    // The contracts put it in the path: DELETE /api/documents/{id}. A
    // body on a DELETE is ignored by some servers and an id in a query
    // string would delete whatever the default is - which is nothing
    // here, and would read as a success.
    const { client, request } = clientThatAnswers(undefined)

    await deleteDocument(client, 12)

    const [path, options] = request.mock.calls[0] as [string, { body?: unknown }]
    expect(path).toBe('/documents/12')
    expect(options.body).toBeUndefined()
  })

  it('passes an abort signal through', async () => {
    const { client, request } = clientThatAnswers(undefined)
    const signal = new AbortController().signal

    await deleteDocument(client, 4, { signal })

    expect(request).toHaveBeenCalledWith('/documents/4', { method: 'DELETE', signal })
  })

  it('lets the refusal through rather than swallowing it', async () => {
    // A 404 means the list is stale, and the page can only say so if the
    // failure reaches it.
    const request = vi.fn().mockRejectedValue(new Error('There is no document 12.'))
    const client = { request, upload: vi.fn(), token: null }

    await expect(deleteDocument(client, 12)).rejects.toThrow('There is no document 12.')
  })
})
