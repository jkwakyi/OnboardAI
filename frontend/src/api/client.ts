/**
 * The API Client (ON-38).
 *
 * The contracts give it one job beyond making requests: "The API Client
 * sends requests with the login token". So the token is held here, in one
 * place, and attached to every request — rather than being passed into each
 * call by whoever happens to be making it, which is how one call ends up
 * without it.
 *
 * `onUnauthorised` is the other half of the same idea. Auth Check returns
 * 401 for a token that has expired, and a token issued for one working day
 * will expire while somebody has the page open. Signing them out from here
 * means every page gets that behaviour without asking for it, instead of
 * each page discovering it separately.
 */
import { ApiError, NETWORK_MESSAGE, NetworkError, detailFrom, messageForStatus } from './errors'
import { uploadWithProgress, type UploadOptions } from './upload'

/**
 * Where the backend is.
 *
 * Vite replaces `import.meta.env.VITE_API_BASE_URL` at build time, so this
 * is baked into the bundle rather than read at runtime — which is why the
 * default has to be the one that works for a teammate who has not set it.
 */
export const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8000/api'
).replace(/\/+$/, '')

/**
 * How long to wait for the backend before giving up (ON-75).
 *
 * **Thirty seconds, which is longer than the LLM Gateway's twenty, on
 * purpose.** The Gateway gives up on the model at twenty seconds and
 * answers with the HR fallback, so a request still in flight at
 * twenty-five is a valid answer on its way back; cutting it off at twenty
 * would turn a slow success into a failure the employee has to retry.
 * **Do not tidy this down to match the Gateway.**
 *
 * Without any limit there was none at all: a backend that accepts the
 * connection and then says nothing is indistinguishable from a slow one,
 * and the employee sits in front of "Searching the HR documents…"
 * forever with nothing to press.
 *
 * **It bounds the whole exchange, not the headers.** `fetch` settles as
 * soon as the response headers arrive; reading the body is a second wait
 * after that. A limit on the first alone leaves a server that sends
 * headers and then stalls part-way through the body exactly as unbounded
 * as before — the same defect, one step later.
 */
export const REQUEST_TIMEOUT_MS = 30_000

/**
 * What a person is told when the wait ran out.
 *
 * It is a `NetworkError`, like any other request that got no answer, so
 * the pages that already offer a retry for one offer it for this too.
 */
export const TIMEOUT_MESSAGE = 'The server took too long to answer. Please try again.'

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** Sent as JSON. For an upload, pass `formData` instead. */
  body?: unknown
  /** Sent as multipart/form-data, with no Content-Type of our own. */
  formData?: FormData
  signal?: AbortSignal
}

export interface ApiClient {
  request: <T>(path: string, options?: RequestOptions) => Promise<T>
  /**
   * POST a file and watch it go out.
   *
   * Separate from `request` because it is the one call that cannot be made
   * with `fetch`: there is no upload-progress event there, so a page built
   * on it could only show a spinner. `upload.ts` explains the rest.
   */
  upload: <T>(path: string, formData: FormData, options?: UploadOptions) => Promise<T>
  /** The token this client is sending, or null. */
  token: string | null
}

export function createApiClient({
  token = null,
  onUnauthorised,
  baseUrl = API_BASE_URL,
  fetchImpl = globalThis.fetch,
  uploadImpl = uploadWithProgress,
}: {
  token?: string | null
  /** Called when the backend says the token is no longer good. */
  onUnauthorised?: () => void
  baseUrl?: string
  fetchImpl?: typeof fetch
  /** For tests, which have no real XMLHttpRequest to drive. */
  uploadImpl?: typeof uploadWithProgress
} = {}): ApiClient {
  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const { method = 'GET', body, formData, signal } = options

    const headers: Record<string, string> = {}
    if (token !== null) {
      headers.Authorization = `Bearer ${token}`
    }
    // Only for a JSON body. Setting it for FormData would override the
    // boundary the browser generates and the upload would arrive unreadable.
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }

    // One clock for the whole exchange. Raced against our own rather
    // than aborted through a signal of our own: `signal` belongs to the
    // caller and is passed through untouched, and `fetchImpl` is
    // injected, so the clock is the only thing this can rely on to
    // release whoever is waiting.
    //
    // It is armed once here and raced against **every** wait below —
    // the headers and then the body — because `fetch` settles when the
    // headers arrive and a server that then stalls mid-body would
    // otherwise be as unbounded as one that never answered at all.
    let expiry: ReturnType<typeof setTimeout> | undefined
    const ranOut = new Promise<never>((_resolve, reject) => {
      expiry = setTimeout(() => {
        reject(new NetworkError(TIMEOUT_MESSAGE))
      }, REQUEST_TIMEOUT_MS)
    })
    /** Whichever happens first: this step, or the clock running out. */
    const withinBound = <V>(step: Promise<V>): Promise<V> => Promise.race([step, ranOut])

    try {
      let response: Response
      try {
        response = await withinBound(
          fetchImpl(`${baseUrl}${path}`, {
            method,
            headers,
            body: formData ?? (body === undefined ? undefined : JSON.stringify(body)),
            signal,
          }),
        )
      } catch (failure) {
        // Our own timeout, already worded for the person waiting.
        // `fetch` never throws this class, so it can only have come from
        // the clock.
        if (failure instanceof NetworkError) throw failure
        // An aborted request is the caller's own doing, not a network
        // problem, and must not be reported as one.
        if (failure instanceof DOMException && failure.name === 'AbortError') throw failure
        throw new NetworkError(NETWORK_MESSAGE)
      }

      if (response.status === 401) {
        // Before reading the body: whatever it says, the session is over,
        // and leaving a signed-out person looking at a signed-in page is
        // worse than a redirect they did not ask for.
        onUnauthorised?.()
      }

      if (!response.ok) {
        throw new ApiError(
          response.status,
          detailFrom(await withinBound(readBody(response))) ?? messageForStatus(response.status),
          retryAfterFrom(response),
        )
      }

      if (response.status === 204) {
        return undefined as T
      }

      const parsed = await withinBound(readBody(response))
      if (parsed === undefined) {
        throw new ApiError(response.status, 'The server sent a reply that could not be read.')
      }
      return parsed as T
    } finally {
      // Whatever happened — answered, refused, timed out, or a failure
      // nobody planned for — the clock is no longer wanted: a page asks
      // a question per turn and a timer left armed for each one fires
      // into a request that finished long ago. In `finally` rather than
      // on the way out of the success path, because the failure paths
      // leave a timer behind just as readily.
      clearTimeout(expiry)
    }
  }

  function upload<T>(path: string, formData: FormData, options: UploadOptions = {}): Promise<T> {
    return uploadImpl<T>({
      url: `${baseUrl}${path}`,
      formData,
      token,
      onUnauthorised,
      ...options,
    })
  }

  return { request, upload, token }
}

/** The body as JSON, or undefined if it is not JSON at all. */
async function readBody(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown
  } catch {
    // A proxy's HTML error page, or an empty body. Either way there is no
    // detail to show and the status has to speak for itself.
    return undefined
  }
}

function retryAfterFrom(response: Response): number | null {
  const header = response.headers.get('Retry-After')
  if (header === null) return null
  const seconds = Number.parseInt(header, 10)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null
}
