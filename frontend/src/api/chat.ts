/**
 * The Chat API, as the Chat Page calls it (ON-48, ON-19).
 *
 * The contracts give this page two endpoints: `POST /api/chat/ask` and
 * `POST /api/chat/feedback`. Both are here now — ON-19 built the second
 * one, and until it did there was deliberately no client function for
 * it, because a function for an endpoint that answers 404 is worse than
 * no function: it looks callable.
 *
 * The shapes below are the backend's `AskResponse` and
 * `FeedbackResponse`, and nothing more.
 */
import type { ApiClient } from './client'

/** A section an answer drew on, as the backend reports it. */
export interface Citation {
  section_id: number
  heading: string | null
  document: string | null
}

/**
 * An answer, or the HR fallback.
 *
 * `fallback` is the contracts' own field, and the page must read it
 * rather than guessing from an empty `citations`: a fallback and a
 * failure look identical that way, and only one of them is normal.
 *
 * `id` is the saved chat log. "Send to HR" and the thumbs rating both
 * reference it, so it is carried even though nothing in ON-48 uses it
 * yet — dropping it here would mean the escalation ticket has to change
 * this file before it can start.
 */
export interface ChatAnswer {
  id: number
  answer: string
  citations: Citation[]
  fallback: boolean
}

/**
 * How long a question may be.
 *
 * **This number is the backend's**, from `MAX_QUESTION_CHARACTERS` in the
 * LLM Gateway, and the two have no shared source to read it from. It is
 * duplicated here so a person is stopped while typing rather than after
 * waiting for a 422, and the server stays the authority: a question that
 * gets past this is still refused there, and the page shows that refusal.
 *
 * If the Gateway's limit moves, this moves with it.
 */
export const MAX_QUESTION_CHARACTERS = 2000

/**
 * Ask a question (steps 1 to 9).
 *
 * Resolves for an answer *and* for the HR fallback, because the fallback
 * is a 200: a timeout, a provider error, invalid output from the model or
 * no good match are all normal outcomes with `fallback: true`, not
 * failures. This rejects only for the things that really are failures —
 * a question the server will not accept, a token it will not take, or
 * the network.
 */
export function askQuestion(
  client: ApiClient,
  question: string,
  options: { signal?: AbortSignal } = {},
): Promise<ChatAnswer> {
  return client.request<ChatAnswer>('/chat/ask', {
    method: 'POST',
    body: { question },
    signal: options.signal,
  })
}

/**
 * The two verdicts there are (ON-19).
 *
 * The backend's `RATINGS`, and a check constraint on the column refuses
 * a third, so a union type here means a typo is a compile error rather
 * than a 422 somebody meets at runtime.
 */
export type Rating = 'up' | 'down'

/** What was recorded, and against which answer. */
export interface SavedRating {
  chat_log_id: number
  rating: Rating
}

/**
 * Rate an answer thumbs up or thumbs down.
 *
 * `chatLogId` is the `id` from `POST /api/chat/ask`. Sending a rating
 * again changes it: the server keeps one verdict per person per answer,
 * so pressing the other thumb is a correction rather than a second vote,
 * and pressing the same one twice is not an error.
 *
 * **The rating is logged for manual review and never used for automatic
 * retraining.** The contracts say so, and nothing on the server reads
 * the table back. Nothing here should start sending a rating anywhere
 * else either — a vote that reached retrieval or the prompt would make
 * the answers depend on who had voted on them.
 *
 * Rejects if the server refuses it: an answer that is not this person's
 * is a 404, and a rating that is not one of the two is a 422. The page
 * must not show a vote as recorded when one of those came back.
 */
export function rateAnswer(
  client: ApiClient,
  chatLogId: number,
  rating: Rating,
  options: { signal?: AbortSignal } = {},
): Promise<SavedRating> {
  return client.request<SavedRating>('/chat/feedback', {
    method: 'POST',
    body: { chat_log_id: chatLogId, rating },
    signal: options.signal,
  })
}
