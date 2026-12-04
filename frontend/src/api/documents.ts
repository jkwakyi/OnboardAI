/**
 * The Documents API, as the Admin Upload Page calls it (ON-42).
 *
 * The contracts give three endpoints to this page, and all three are here:
 * `POST /api/documents` to upload, `GET /api/documents` to list what has
 * been uploaded, and `DELETE /api/documents/{id}` to remove one.
 *
 * The response shape is the backend's `DocumentResponse` and nothing more.
 * Notably it carries **no status field**, and neither do the contracts,
 * which describe `GET /api/documents` only as "The uploaded documents".
 * So nothing here invents one, and the page shows the state of *the
 * upload* — which it genuinely knows — rather than a document status it
 * would have had to make up.
 */
import type { ApiClient } from './client'
import { ApiError } from './errors'
import type { UploadOptions } from './upload'

/** An uploaded document, exactly as the backend reports it. */
export interface UploadedDocument {
  id: number
  filename: string
  /** `pdf` or `txt`, as the server settled it from the file's own bytes. */
  content_type: string
  size_bytes: number
  /** ISO 8601, from the server's clock. */
  uploaded_at: string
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

/** Said when the server answers the list request with something that is not a list. */
export const UNREADABLE_LIST_MESSAGE = 'The server sent a reply that could not be read.'

/**
 * Every uploaded document, newest first, as the server orders them.
 *
 * Checks the reply really is a list. Anything else (a misconfigured proxy,
 * a different endpoint answering) becomes an `ApiError` the page can show,
 * rather than a crash when it tries to render the rows.
 */
export async function listDocuments(
  client: ApiClient,
  options: { signal?: AbortSignal } = {},
): Promise<UploadedDocument[]> {
  const reply = await client.request<unknown>('/documents', { signal: options.signal })
  if (!Array.isArray(reply)) {
    throw new ApiError(200, UNREADABLE_LIST_MESSAGE)
  }
  return reply as UploadedDocument[]
}

/**
 * Delete one document: its file, its sections and its search vectors.
 *
 * Resolves with nothing (the server answers 204). A 404 means the document
 * was already gone, which callers can treat as done.
 */
export function deleteDocument(client: ApiClient, id: number): Promise<void> {
  return client.request<void>(`/documents/${id}`, { method: 'DELETE' })
}
