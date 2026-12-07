/**
 * The Documents API, as the Admin Upload Page calls it (ON-42, ON-16).
 *
 * All three endpoints the contracts give this page: `POST /api/documents`
 * is the upload (ON-42), and `GET /api/documents` and
 * `DELETE /api/documents/{id}` are ON-16 — the list of what is in the
 * knowledge base, and taking something out of it.
 *
 * **There is still no document status, and the contracts define none.**
 * `GET /api/documents` is specified as "The uploaded documents" and
 * nothing more, so the list carries the same fields as an upload's
 * response plus `section_count`: how many sections the document was
 * split into. That is a count of rows that exist, not an invented
 * processing state, and it is the one distinction the page can honestly
 * draw — a document with sections can be retrieved, a document with none
 * cannot.
 */
import type { ApiClient } from './client'
import type { UploadOptions } from './upload'

/** An uploaded document, exactly as the backend reports it. */
export interface UploadedDocument {
  id: number
  filename: string
  /**
   * `pdf` or `txt` — the server's own two-value vocabulary, not a MIME
   * type. The Document Upload Service settles the kind from the file's
   * own bytes rather than from what the browser declared, and stores
   * that. A page that expected `application/pdf` here would render
   * something the server never sends.
   */
  content_type: string
  size_bytes: number
  /** ISO 8601, from the server's clock. */
  uploaded_at: string
}

/**
 * A document as `GET /api/documents` lists it.
 *
 * `section_count` should always be positive: the upload discards a
 * document whose text could not be split or embedded before it answers
 * at all. Zero means the Main Database and the Vector Database have
 * drifted apart, which is the state worth being able to see on the page
 * rather than in a log nobody is reading.
 */
export interface ListedDocument extends UploadedDocument {
  section_count: number
}

/** The field name `POST /api/documents` reads the file from. */
export const FILE_FIELD = 'file'

/**
 * Upload one PDF or TXT document.
 *
 * Resolves once the server has saved the file *and* split its text into
 * sections: ON-39 does both before answering, and discards the whole
 * upload if the second half fails. So a document that comes back here is
 * one that was stored and read, never one of the two.
 */
export function uploadDocument(
  client: ApiClient,
  file: File,
  options: UploadOptions = {},
): Promise<UploadedDocument> {
  const form = new FormData()
  // No third argument. `append` takes an explicit filename, and it is
  // tempting to pass `file.name` for safety, but a File already carries
  // its own name and FormData uses it - the parameter only matters for a
  // nameless Blob, which is what gets sent as "blob". Passing it here
  // changed nothing, which the fault-injection pass proved by breaking it
  // and watching every test stay green.
  form.append(FILE_FIELD, file)

  return client.upload<UploadedDocument>('/documents', form, options)
}

/**
 * Every document in the knowledge base, newest first (ON-16).
 *
 * **The order is the server's.** Re-sorting here would be a second
 * answer to "which is the newest", and the two would eventually
 * disagree: the server breaks a tie on the row id, which this does not
 * have an opinion about, and `uploaded_at` alone cannot separate two
 * documents uploaded in the same second.
 *
 * Not filtered by uploader either, and not filterable: the knowledge
 * base is one shared thing, and a list showing only your own would hide
 * half of what employees are being answered from.
 */
export function listDocuments(
  client: ApiClient,
  options: { signal?: AbortSignal } = {},
): Promise<ListedDocument[]> {
  return client.request<ListedDocument[]>('/documents', {
    method: 'GET',
    signal: options.signal,
  })
}

/**
 * Remove one document from the knowledge base (ON-16).
 *
 * Resolves with nothing: the endpoint answers 204, because there is no
 * document left to describe.
 *
 * **It is not idempotent, on purpose.** Deleting a document that is
 * already gone is a 404 rather than a quiet success, so a page holding a
 * stale list can say so and reload instead of reporting a removal that
 * this request did not perform.
 */
export function deleteDocument(
  client: ApiClient,
  documentId: number,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  return client.request<void>(`/documents/${String(documentId)}`, {
    method: 'DELETE',
    signal: options.signal,
  })
}
