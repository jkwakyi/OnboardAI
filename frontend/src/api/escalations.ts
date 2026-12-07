/**
 * The Escalations API (ON-20, extended in ON-21).
 *
 * All three endpoints the contracts define:
 * `POST /api/escalations` is the "Send to HR" button on a fallback answer
 * (E1, E2); `GET /api/escalations` is read by the HR Inbox and by the
 * Chat Page (E3, E4); `PATCH /api/escalations/{id}` is HR replying and
 * resolving (E3), and is refused for anyone but an HR administrator.
 *
 * **The question is not sent.** Only which answer is being escalated.
 * The server reads what was asked out of that chat log, which is the
 * only way the question in HR's inbox is the question the employee
 * actually asked.
 *
 * **The list is not filtered here.** `GET` returns every escalation to an
 * HR administrator and only their own to an employee, and that is decided
 * on the server from the `users` table. A filter in this file would be a
 * second answer to the same question, and the one that is easy to get
 * wrong - it runs after the rows have already reached the browser.
 */
import type { ApiClient } from './client'

/** An escalation, exactly as the backend reports a newly opened one. */
export interface Escalation {
  id: number
  chat_log_id: number | null
  question: string
  /** Always `open` from this endpoint; E2 says so. */
  status: string
  /** ISO 8601, from the server's clock. */
  created_at: string
}

/** The two statuses the contracts define for an escalation. */
export const OPEN = 'open'
export const RESOLVED = 'resolved'

/** The employee who sent a question in, as a reader of the list sees them. */
export interface EscalationAsker {
  id: number
  full_name: string
}

/**
 * An escalation as `GET` and `PATCH` report it.
 *
 * A superset of the newly-opened shape, declared as one so the extra
 * fields are visibly the extra fields: HR's reply, when it was resolved,
 * and who asked.
 *
 * `hr_reply` and `resolved_at` are null while the escalation is open and
 * are filled together when it is resolved, so a reply with no time
 * against it is not a state this has to handle.
 */
export interface EscalationDetail extends Escalation {
  hr_reply: string | null
  /** ISO 8601, or null while nobody has replied. */
  resolved_at: string | null
  employee: EscalationAsker
}

/**
 * Send a fallback answer's question to HR (E1, E2).
 *
 * `chatLogId` is the `id` from `POST /api/chat/ask`. Sending the same
 * one twice is safe: the backend returns the escalation that already
 * exists rather than putting the question in HR's inbox again.
 */
export function sendToHr(
  client: ApiClient,
  chatLogId: number,
  options: { signal?: AbortSignal } = {},
): Promise<Escalation> {
  return client.request<Escalation>('/escalations', {
    method: 'POST',
    body: { chat_log_id: chatLogId },
    signal: options.signal,
  })
}

/**
 * The escalations this token's holder may read (E3, E4).
 *
 * Every one of them for an HR administrator, and only their own for an
 * employee. Same call either way: which rows come back is the server's
 * decision and not a parameter, so there is no way to ask for somebody
 * else's and no way for a page to forget not to.
 *
 * Open ones come first, longest wait at the top.
 */
export function listEscalations(
  client: ApiClient,
  options: { signal?: AbortSignal } = {},
): Promise<EscalationDetail[]> {
  return client.request<EscalationDetail[]>('/escalations', {
    method: 'GET',
    signal: options.signal,
  })
}

/**
 * Reply to an escalation, which also resolves it (E3). HR only.
 *
 * One call for both halves because the contracts describe one act: a
 * resolved escalation with nothing in it is, to the employee waiting for
 * an answer, indistinguishable from one still waiting. The server refuses
 * a blank reply for the same reason.
 *
 * Resolves with the escalation as it now stands, so a caller can put it
 * straight back into a list without re-reading the whole thing.
 */
export function replyToEscalation(
  client: ApiClient,
  escalationId: number,
  hrReply: string,
  options: { signal?: AbortSignal } = {},
): Promise<EscalationDetail> {
  return client.request<EscalationDetail>(`/escalations/${String(escalationId)}`, {
    method: 'PATCH',
    body: { hr_reply: hrReply },
    signal: options.signal,
  })
}
