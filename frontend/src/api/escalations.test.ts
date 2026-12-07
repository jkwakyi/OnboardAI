/**
 * The Escalations API client (ON-20).
 *
 * Thin, and worth its own tests for one thing: it must send which answer
 * is being escalated and nothing else. The question in HR's inbox is the
 * one the server reads out of the chat log, and a client that sent its
 * own text would be the thing that broke that.
 */
import { expect, it, vi } from 'vitest'

import { createApiClient } from './client'
import { ApiError, NetworkError } from './errors'
import { listEscalations, replyToEscalation, sendToHr } from './escalations'

const ESCALATION = {
  id: 4,
  chat_log_id: 13,
  question: 'Am I paid for jury duty?',
  status: 'open',
  created_at: '2026-11-17T12:00:00Z',
}

/** What `GET` and `PATCH` report: the same row, with more of it. */
const WAITING = {
  ...ESCALATION,
  hr_reply: null,
  resolved_at: null,
  employee: { id: 7, full_name: 'Sam Okafor' },
}

const ANSWERED = {
  ...WAITING,
  status: 'resolved',
  hr_reply: 'Yes - up to ten days, paid.',
  resolved_at: '2026-11-18T09:30:00Z',
}

function respond(body: unknown, status = 201) {
  return vi.fn(
    async () =>
      ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        json: async () => body,
      }) as unknown as Response,
  )
}

function clientWith(fetchImpl: typeof fetch, token: string | null = 'a-token') {
  return createApiClient({ token, baseUrl: 'http://backend.test/api', fetchImpl })
}

it('posts to the escalations endpoint', async () => {
  const fetchImpl = respond(ESCALATION)

  await sendToHr(clientWith(fetchImpl as unknown as typeof fetch), 13)

  const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe('http://backend.test/api/escalations')
  expect(init.method).toBe('POST')
})

it('sends which answer is being escalated, and nothing else', async () => {
  const fetchImpl = respond(ESCALATION)

  await sendToHr(clientWith(fetchImpl as unknown as typeof fetch), 13)

  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  expect(JSON.parse(init.body as string)).toEqual({ chat_log_id: 13 })
})

it('sends the login token, because Auth Check wants one', async () => {
  const fetchImpl = respond(ESCALATION)

  await sendToHr(clientWith(fetchImpl as unknown as typeof fetch), 13)

  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  expect((init.headers as Record<string, string>).Authorization).toBe('Bearer a-token')
})

it('returns the open escalation the backend saved', async () => {
  const saved = await sendToHr(clientWith(respond(ESCALATION) as unknown as typeof fetch), 13)

  expect(saved).toEqual(ESCALATION)
  expect(saved.status).toBe('open')
})

it('rejects when the answer is not the caller’s to escalate', async () => {
  await expect(
    sendToHr(
      clientWith(
        respond({ detail: 'That answer could not be found.' }, 404) as unknown as typeof fetch,
      ),
      13,
    ),
  ).rejects.toBeInstanceOf(ApiError)
})

it('rejects when the question was answered', async () => {
  const refusal = sendToHr(
    clientWith(
      respond(
        { detail: 'That question was answered, so there is nothing to send to HR.' },
        409,
      ) as unknown as typeof fetch,
    ),
    13,
  )

  await expect(refusal).rejects.toMatchObject({ status: 409 })
})

it('rejects when the server cannot be reached', async () => {
  const fetchImpl = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))

  await expect(
    sendToHr(clientWith(fetchImpl as unknown as typeof fetch), 13),
  ).rejects.toBeInstanceOf(NetworkError)
})

it('passes an abort signal through', async () => {
  const fetchImpl = respond(ESCALATION)
  const controller = new AbortController()

  await sendToHr(clientWith(fetchImpl as unknown as typeof fetch), 13, {
    signal: controller.signal,
  })

  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  expect(init.signal).toBe(controller.signal)
})

// --- reading the list (ON-21, E3 and E4) -----------------------------------

it('reads the list from the escalations endpoint, with nothing added', async () => {
  const fetchImpl = respond([WAITING], 200)

  await listEscalations(clientWith(fetchImpl as unknown as typeof fetch))

  const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  // No query string and no body. Which rows come back is the server's
  // decision, from the `users` table - a filter asked for from here would
  // be a second answer to the same question, and the one that runs after
  // the rows have already reached the browser.
  expect(url).toBe('http://backend.test/api/escalations')
  expect(init.method).toBe('GET')
  expect(init.body).toBeUndefined()
})

it('sends the login token with the list, because it decides the rows', async () => {
  const fetchImpl = respond([WAITING], 200)

  await listEscalations(clientWith(fetchImpl as unknown as typeof fetch))

  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  expect((init.headers as Record<string, string>).Authorization).toBe('Bearer a-token')
})

it('returns the escalations as the server ordered them', async () => {
  const rows = await listEscalations(
    clientWith(respond([WAITING, ANSWERED], 200) as unknown as typeof fetch),
  )

  expect(rows).toEqual([WAITING, ANSWERED])
  expect(rows[0].employee.full_name).toBe('Sam Okafor')
})

it('returns an empty list when nothing has been sent to HR', async () => {
  expect(await listEscalations(clientWith(respond([], 200) as unknown as typeof fetch))).toEqual([])
})

it('rejects when the session has ended', async () => {
  const refused = listEscalations(
    clientWith(respond({ detail: 'Your session has ended.' }, 401) as unknown as typeof fetch),
  )

  await expect(refused).rejects.toMatchObject({ status: 401 })
})

it('rejects the list when the server cannot be reached', async () => {
  const fetchImpl = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))

  await expect(
    listEscalations(clientWith(fetchImpl as unknown as typeof fetch)),
  ).rejects.toBeInstanceOf(NetworkError)
})

it('passes an abort signal through to the list', async () => {
  const fetchImpl = respond([], 200)
  const controller = new AbortController()

  await listEscalations(clientWith(fetchImpl as unknown as typeof fetch), {
    signal: controller.signal,
  })

  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  expect(init.signal).toBe(controller.signal)
})

// --- replying (ON-21, E3) --------------------------------------------------

it('patches the escalation being answered', async () => {
  const fetchImpl = respond(ANSWERED, 200)

  await replyToEscalation(clientWith(fetchImpl as unknown as typeof fetch), 4, 'Yes.')

  const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe('http://backend.test/api/escalations/4')
  expect(init.method).toBe('PATCH')
})

it('sends the reply, and nothing else', async () => {
  const fetchImpl = respond(ANSWERED, 200)

  await replyToEscalation(clientWith(fetchImpl as unknown as typeof fetch), 4, 'Yes.')

  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
  // No `status`: replying is what resolves it, and a client that sent its
  // own status could reply and leave the question in the queue.
  expect(JSON.parse(init.body as string)).toEqual({ hr_reply: 'Yes.' })
})

it('returns the escalation as it now stands', async () => {
  const answered = await replyToEscalation(
    clientWith(respond(ANSWERED, 200) as unknown as typeof fetch),
    4,
    'Yes - up to ten days, paid.',
  )

  expect(answered.status).toBe('resolved')
  expect(answered.hr_reply).toBe('Yes - up to ten days, paid.')
  expect(answered.resolved_at).not.toBeNull()
})

it('rejects a reply from somebody who is not an HR administrator', async () => {
  const refused = replyToEscalation(
    clientWith(
      respond({ detail: 'Your role does not have access to this.' }, 403) as unknown as typeof fetch,
    ),
    4,
    'Yes.',
  )

  await expect(refused).rejects.toMatchObject({ status: 403 })
})

it('rejects a reply to a question somebody has already answered', async () => {
  const refused = replyToEscalation(
    clientWith(
      respond(
        { detail: 'That question has already been answered, and a reply cannot be changed.' },
        409,
      ) as unknown as typeof fetch,
    ),
    4,
    'Yes.',
  )

  await expect(refused).rejects.toBeInstanceOf(ApiError)
  await expect(refused).rejects.toMatchObject({ status: 409 })
})

it('rejects a reply to an escalation that is not there', async () => {
  const refused = replyToEscalation(
    clientWith(
      respond({ detail: 'That escalation could not be found.' }, 404) as unknown as typeof fetch,
    ),
    9999,
    'Yes.',
  )

  await expect(refused).rejects.toMatchObject({ status: 404 })
})
