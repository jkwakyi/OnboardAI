/**
 * Every page, checked by axe (ON-67).
 *
 * One file for all five pages rather than a block in each page's own
 * test file, and the reason is the deliverable: the ticket asks for "an
 * automated accessibility test for each page, with zero violations", so
 * somebody has to be able to see at a glance that all five are covered
 * and in which states. Spread across five files of 300 to 2000 lines
 * about behaviour, a page that quietly stopped being checked would be
 * invisible. `PAGES` below is that list, and `names a state for every
 * page` fails if a page loses its entry.
 *
 * **Each page is rendered with something in it.** An empty page has
 * almost no markup and passes trivially - the violations live in a
 * loaded list, a form with an error showing, and a dialog that is open.
 * So every page has at least a populated state and a failed one, and
 * Documents has its confirmation open.
 *
 * **axe under jsdom does not check colour contrast.** jest-axe disables
 * every colour rule before it runs anything - its own comment is "Color
 * contrast checking doesnt work in a jsdom environment" - so
 * `color-contrast` appears in none of the four buckets axe reports, not
 * even as inapplicable. `does not pretend to have checked contrast`
 * below asserts that, so a green run here can never be read as a
 * contrast result. The AA ratios are computed from `styles/tokens.css`
 * by hand and recorded on the ticket instead.
 *
 * **axe runs over `document.body`, not the render container.** Four of
 * axe's rules - `region`, `landmark-one-main`, `page-has-heading-one`,
 * `skip-link` - are page rules: given a container element as the root
 * they report "inapplicable" and check nothing. Measured on the
 * Documents page: the container root ran 29 rules and found nothing,
 * `document.body` ran 31 and found the `region` violation recorded
 * below. The narrower root is the one that would have let this ticket
 * report five clean pages.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe, toHaveNoViolations } from 'jest-axe'
import type { AxeResults, NodeResult, Result } from 'axe-core'

import type { ListedDocument } from '../api/documents'
import type { EscalationDetail } from '../api/escalations'
import { EMPLOYEE_TOKEN, HR_TOKEN, renderApp } from '../test/renderApp'
import { DELETE_LABEL } from './DocumentsPage'
import { SEND_TO_HR_LABEL, WITH_HR_LABEL } from './ChatPage'
import { RESOLVE_LABEL } from './InboxPage'

expect.extend(toHaveNoViolations)

// --- the one violation this ticket does not fix -----------------------

/**
 * Recorded, not suppressed (ON-67).
 *
 * axe `region`, impact moderate: "All page content should be contained
 * by landmarks". Two nodes, both in `shell/NavRail.tsx` - the app name
 * at the top of the rail and the signed-in person's name and role at the
 * bottom. Everything between them is inside the rail's own `<section>`
 * and `<nav>`; these two are not inside either.
 *
 * It is here rather than fixed because `NavRail.tsx` is not this change's
 * file - the rail belongs to the shell half of ON-67, which is rebuilding
 * it for the icon and slide-over widths - and two lanes editing it is how
 * the earlier waves of this work went wrong. The fix is small and is on
 * the ticket: wrap the name in the rail's existing landmark, or give the
 * rail a single `<nav>` or `<aside>` around the lot.
 *
 * Login is unaffected: it renders outside the shell, so it has no rail.
 *
 * Each entry is a rule and the selector axe reports for the node. Both
 * must match: `{ rule: 'region' }` alone would excuse a `region`
 * violation anywhere, including one introduced on a page below.
 */
const RECORDED_EXCEPTIONS: readonly { rule: string; target: string }[] = [
  { rule: 'region', target: '.rail__name' },
  { rule: 'region', target: '.rail__who' },
]

/** Whether this node is one of the recorded exceptions, and which. */
function isRecorded(rule: string, node: NodeResult): boolean {
  return RECORDED_EXCEPTIONS.some(
    (exception) =>
      exception.rule === rule &&
      node.target.some((selector) => String(selector) === exception.target),
  )
}

/** `rule: selector` for every violating node that is not recorded. */
export function unrecordedViolations(violations: readonly Result[]): string[] {
  return violations.flatMap((violation) =>
    violation.nodes
      .filter((node) => !isRecorded(violation.id, node))
      .map((node) => `${violation.id}: ${node.target.map(String).join(' ')}`),
  )
}

/** The same results with the recorded nodes taken out of them. */
function withoutRecorded(results: AxeResults): AxeResults {
  return {
    ...results,
    violations: results.violations
      .map((violation) => ({
        ...violation,
        nodes: violation.nodes.filter((node) => !isRecorded(violation.id, node)),
      }))
      .filter((violation) => violation.nodes.length > 0),
  }
}

/**
 * jest-axe's own matcher, through one cast.
 *
 * It is written against Jest's `expect` and `@types/jest-axe` augments
 * the `jest` and `@jest/expect` namespaces only, so under vitest it
 * works at runtime - `expect.extend` installs it above - and does not
 * typecheck. A cast here rather than a module augmentation that would
 * have to track whatever vitest calls its assertion interface next.
 *
 * It earns its place beside the array comparison: the array says which
 * rule and which selector, and this prints the node's markup and the fix
 * axe suggests for it.
 */
function expectNoViolations(results: AxeResults): void {
  const assertion = expect(results) as unknown as { toHaveNoViolations: () => void }
  assertion.toHaveNoViolations()
}

// --- what the server answers with -------------------------------------

const LISTED: ListedDocument = {
  id: 12,
  filename: '04-time-off-and-leave.pdf',
  content_type: 'pdf',
  size_bytes: 2048,
  uploaded_at: '2026-11-14T09:00:00Z',
  section_count: 9,
}

/** A document with no sections, which is the page's danger pill. */
const EMPTY_DOCUMENT: ListedDocument = {
  ...LISTED,
  id: 13,
  filename: '05-benefits-and-wellbeing.pdf',
  section_count: 0,
}

const WAITING: EscalationDetail = {
  id: 31,
  chat_log_id: 13,
  question: 'Am I paid for jury duty?',
  status: 'open',
  hr_reply: null,
  created_at: '2026-12-01T09:00:00Z',
  resolved_at: null,
  employee: { id: 7, full_name: 'Sam Okafor' },
}

const ANSWERED: EscalationDetail = {
  ...WAITING,
  id: 20,
  chat_log_id: 9,
  question: 'Is my probation over?',
  status: 'resolved',
  hr_reply: 'Your probation ended on 1 November.',
  resolved_at: '2026-12-02T09:00:00Z',
  employee: { id: 11, full_name: 'Dana Mbeki' },
}

const ASK_ANSWER = {
  id: 90,
  answer: 'You accrue eighteen days of paid time off in your fourth year.',
  citations: [
    { section_id: 475, heading: '4.1 PAID TIME OFF', document: '04-time-off-and-leave.txt' },
  ],
  fallback: false,
}

const ASK_FALLBACK = {
  id: 91,
  answer:
    'I could not find an answer to that in the approved HR documents. ' +
    'You can send this question to HR.',
  citations: [],
  fallback: true,
}

// --- the stub ---------------------------------------------------------

const realFetch = globalThis.fetch
let fetchMock: ReturnType<typeof vi.fn>

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  } as unknown as Response
}

/**
 * The route a request is on, by path *and* method.
 *
 * Reading the list of escalations and replying to one are the same path,
 * so a stub keyed on the path alone cannot refuse the reply without also
 * refusing the load that puts the reply box on screen - and the state
 * being checked never appears. The same is true of the document list and
 * a delete.
 */
type Route = 'documents' | 'delete' | 'escalations' | 'reply' | 'ask' | 'login' | 'other'

export const REFUSAL_DETAIL = 'The server refused that request.'

function routeOf(url: string, init?: RequestInit): Route {
  const method = init?.method ?? 'GET'
  if (url.includes('/documents')) return method === 'DELETE' ? 'delete' : 'documents'
  if (url.includes('/escalations')) return method === 'PATCH' ? 'reply' : 'escalations'
  if (url.includes('/chat/ask')) return 'ask'
  if (url.includes('/auth/login')) return 'login'
  return 'other'
}

/** What every route answers while a page is being brought to its state. */
type Server = {
  [K in Exclude<Route, 'other'>]?: unknown
} & {
  /** Routes that are refused, with the status to refuse them with. */
  refuse?: Partial<Record<Exclude<Route, 'other'>, number>>
}

function serves(server: Server): void {
  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    const route = routeOf(String(url), init)
    if (route === 'other') return jsonResponse({}, 404)

    const refused = server.refuse?.[route]
    if (refused !== undefined) {
      return jsonResponse({ detail: REFUSAL_DETAIL }, refused)
    }
    return jsonResponse(server[route] ?? null)
  })
}

// --- the pages, and the states each is checked in ---------------------

interface State {
  /** What the state is, for the test name and for a reader of this file. */
  name: string
  /** Who is looking, and what the server says. */
  token: string
  path: string
  server: Server
  /**
   * Drive the page to the state. It must await the thing it is waiting
   * for: react-router applies a route change inside a transition, so an
   * assertion on the line after a click can run against the render from
   * before it.
   */
  arrive: (user: ReturnType<typeof userEvent.setup>) => Promise<void>
  /**
   * Every tab stop the page's own content has, in order, as
   * `stopName` spells them - and nothing else, so a control that stops
   * being reachable fails here as loudly as one that moves.
   *
   * Written out rather than derived from the DOM: a list computed by
   * walking the tree would agree with the tree whatever order it was in.
   * A disabled control is absent on purpose and the comment beside it
   * says why, because "it should be here and isn't" and "it is correctly
   * not here" look the same in a list of strings.
   */
  tabOrder: string[]
}

interface Page {
  page: string
  states: State[]
}

/** Every signed-in page is reached through the shell, as a user reaches it. */
/** The dropzone, whose label is its prompt and its hint run together. */
const DROPZONE = 'field: Drop a document here, or choose a filePDF or TXT in [Upload a document]'

/** The chat composer. */
const COMPOSER = 'field: Your question in [Ask a question]'

const SIGN_IN_FORM = [
  'field: Email address in [Sign in]',
  'field: Password in [Sign in]',
  'button: Sign in in [Sign in]',
]

const PAGES: Page[] = [
  {
    page: 'Login',
    states: [
      {
        name: 'the empty form',
        token: '',
        path: '/login',
        server: {},
        arrive: async () => {
          await screen.findByLabelText('Email address')
        },
        tabOrder: SIGN_IN_FORM,
      },
      {
        name: 'the form with the credentials refused',
        token: '',
        path: '/login',
        server: { refuse: { login: 401 } },
        arrive: async (user) => {
          await user.type(await screen.findByLabelText('Email address'), 'ada@example.com')
          await user.type(screen.getByLabelText('Password'), 'wrong')
          await user.click(screen.getByRole('button', { name: 'Sign in' }))
          // The alert is what this state is: assert it arrived rather
          // than running axe over the form as it was before the submit.
          await screen.findByRole('alert')
        },
        // Unchanged by the refusal, which is the point: the message is a
        // `role="alert"` paragraph between the password and the button,
        // so it is announced when it appears and adds no stop to tab
        // past on the way back to the field that needs correcting.
        tabOrder: SIGN_IN_FORM,
      },
    ],
  },
  {
    page: 'Home',
    states: [
      {
        name: "an HR administrator's tiles and queue",
        token: HR_TOKEN,
        path: '/home',
        server: { documents: [LISTED], escalations: [WAITING, ANSWERED] },
        arrive: async () => {
          await screen.findByText(WAITING.question)
        },
        // The three tiles carry no controls while their counts are
        // readable, so the queue's one open question is the whole of it.
        // Resolve is absent on purpose: the draft is empty and the
        // button is disabled, which is what stops a blank reply being
        // sent to an employee.
        tabOrder: ['field: Your reply to Sam Okafor in [Sam Okafor]'],
      },
      {
        name: 'every tile in its error state',
        token: HR_TOKEN,
        path: '/home',
        server: { refuse: { documents: 500, escalations: 500 } },
        arrive: async () => {
          // Four error cards: three tiles and the queue. TD-52 is about
          // exactly this, and it is the state worth running axe over.
          await waitFor(() => {
            expect(screen.getAllByRole('button', { name: /try again/i }).length).toBe(4)
          })
        },
        // Four identically named buttons, which is TD-52's subject. Each
        // one is inside the card it re-reads, so a screen reader is told
        // which count a Try again belongs to - and this list would catch
        // a layout change that put them in a different order from the
        // tiles above them.
        tabOrder: [
          'button: Try again in [Documents indexed]',
          'button: Try again in [Open escalations]',
          'button: Try again in [Resolved escalations]',
          'button: Try again in [Questions employees have sent to HR]',
        ],
      },
      {
        name: "an employee's tiles and the link out to the chat",
        token: EMPLOYEE_TOKEN,
        path: '/home',
        server: { escalations: [ANSWERED] },
        arrive: async () => {
          await screen.findByRole('link', { name: /open the chat/i })
        },
        // A link, not a button: the one control on an employee's home.
        tabOrder: ['link: Open the chat in [Ask a question]'],
      },
    ],
  },
  {
    page: 'Documents',
    states: [
      {
        name: 'the list, including a document with no sections',
        token: HR_TOKEN,
        path: '/documents',
        server: { documents: [LISTED, EMPTY_DOCUMENT] },
        arrive: async () => {
          await screen.findByText(EMPTY_DOCUMENT.filename)
        },
        // Upload is absent on purpose: no file has been chosen, so it is
        // disabled. One Delete per row, in the server's order, which is
        // the order the rows are drawn in.
        tabOrder: [
          DROPZONE,
          `button: Delete in [${LISTED.filename}]`,
          `button: Delete in [${EMPTY_DOCUMENT.filename}]`,
        ],
      },
      {
        name: 'the confirmation open over a row',
        token: HR_TOKEN,
        path: '/documents',
        server: { documents: [LISTED] },
        arrive: async (user) => {
          await user.click(await screen.findByRole('button', { name: DELETE_LABEL }))
          // The dialog is the state. Wait for it rather than assuming
          // the click has already rendered it.
          await screen.findByRole('alertdialog')
        },
        /*
         * The confirmation's two buttons come after the Delete that
         * opened them, inside the same card, which is where they are
         * drawn - the dialog opens under the row rather than over the
         * page, so that nothing is in doubt about which document it is
         * about.
         *
         * The page behind stays in the tab order on purpose: the dialog
         * is not `aria-modal` and has no focus trap, and claiming
         * otherwise would tell a screen reader the page is inert when
         * it is not. Focus opens on Keep it; this list is the order
         * from the top of the page, not where focus starts.
         */
        tabOrder: [
          DROPZONE,
          `button: Delete in [${LISTED.filename}]`,
          `button: Delete document in [${LISTED.filename}]`,
          `button: Keep it in [${LISTED.filename}]`,
        ],
      },
      {
        name: 'the list refused',
        token: HR_TOKEN,
        path: '/documents',
        server: { refuse: { documents: 500 } },
        arrive: async () => {
          await screen.findByRole('button', { name: /try again/i })
        },
        // No card around this one: the list's error state stands on the
        // page rather than inside a Card, so there is nothing for
        // `stopName` to name it by.
        tabOrder: [DROPZONE, 'button: Try again'],
      },
    ],
  },
  {
    page: 'HR Inbox',
    states: [
      {
        name: 'a question waiting and one already answered',
        token: HR_TOKEN,
        path: '/inbox',
        server: { escalations: [WAITING, ANSWERED] },
        arrive: async () => {
          await screen.findByRole('button', { name: new RegExp(RESOLVE_LABEL, 'i') })
        },
        /*
         * One reply box, on the question that is still open.
         *
         * The answered one is read-only - no box, no Resolve - because a
         * second reply is a 409 from the server, so a control for it
         * would be a tab stop that cannot work. And Resolve on the open
         * one is disabled while the draft is empty, which is why only
         * the field is here. `arrive` found the Resolve button by role,
         * so it is rendered; disabled is what keeps it out of the tab
         * order.
         */
        tabOrder: ['field: Your reply to Sam Okafor in [Sam Okafor]'],
      },
      {
        name: 'a reply the server refused',
        token: HR_TOKEN,
        path: '/inbox',
        // The PATCH is refused and the GET is not: they share a path and
        // are told apart by method, so the reply box is on screen to be
        // typed into and the refusal lands on the reply itself.
        server: { escalations: [WAITING], refuse: { reply: 409 } },
        arrive: async (user) => {
          const box = await screen.findByLabelText(/your reply to Sam Okafor/i)
          await user.type(box, 'Yes, jury duty is paid leave.')
          await user.click(screen.getByRole('button', { name: new RegExp(RESOLVE_LABEL, 'i') }))
          await screen.findByText(REFUSAL_DETAIL)
        },
        // The typed reply is kept, so Resolve is no longer disabled and
        // the refusal can be answered by pressing it again without
        // retyping - which is the half of the recovery that matters from
        // a keyboard.
        tabOrder: [
          'field: Your reply to Sam Okafor in [Sam Okafor]',
          'button: Resolve in [Sam Okafor]',
        ],
      },
      {
        name: 'the inbox refused',
        token: HR_TOKEN,
        path: '/inbox',
        server: { refuse: { escalations: 500 } },
        arrive: async () => {
          await screen.findByRole('button', { name: /try again/i })
        },
        tabOrder: ['button: Try again'],
      },
    ],
  },
  {
    page: 'Chat',
    states: [
      {
        name: 'an answer with its citations',
        token: EMPLOYEE_TOKEN,
        path: '/chat',
        server: { escalations: [], ask: ASK_ANSWER },
        arrive: async (user) => {
          await user.type(await screen.findByLabelText('Your question'), 'How much leave?')
          await user.click(screen.getByRole('button', { name: 'Send' }))
          await screen.findByText(ASK_ANSWER.answer)
        },
        /*
         * The two thumbs, then the composer - the order they are drawn
         * in, top to bottom. The composer is last at every width,
         * including the one where it is pinned to the bottom of the
         * screen on a phone: sticky changes where it is painted, not
         * where it sits in the document, so Tab still reaches it after
         * the transcript it belongs under.
         *
         * The answer's citation chip is absent on purpose. It is a real
         * `<button>` (ON-64) and the page renders it `disabled` until
         * there is an endpoint that opens a section (TD-17), so it is
         * not a stop that takes a keyboard user's time and does nothing.
         */
        tabOrder: [
          'button: Helpful in [You asked]',
          'button: Not helpful in [You asked]',
          COMPOSER,
        ],
      },
      {
        name: 'a fallback, with Send to HR on it',
        token: EMPLOYEE_TOKEN,
        path: '/chat',
        server: { escalations: [ANSWERED], ask: ASK_FALLBACK },
        arrive: async (user) => {
          await screen.findByRole('region', { name: WITH_HR_LABEL })
          await user.type(await screen.findByLabelText('Your question'), 'Anything at all?')
          await user.click(screen.getByRole('button', { name: 'Send' }))
          await screen.findByRole('button', { name: new RegExp(SEND_TO_HR_LABEL, 'i') })
        },
        // The with-HR panel is above the transcript, and its Check for
        // replies is therefore the first stop on the page: on the page
        // this panel exists for - a fresh one, the morning after a
        // question was escalated - it is the only thing with anything in
        // it. Then the fallback's own Send to HR, then the thumbs on
        // that answer, then the composer.
        tabOrder: [
          `button: Check for replies in [${WITH_HR_LABEL}]`,
          'button: Send to HR in [You asked]',
          'button: Helpful in [You asked]',
          'button: Not helpful in [You asked]',
          COMPOSER,
        ],
      },
      {
        name: 'the question refused',
        token: EMPLOYEE_TOKEN,
        path: '/chat',
        server: { escalations: [], refuse: { ask: 500 } },
        arrive: async (user) => {
          await user.type(await screen.findByLabelText('Your question'), 'How much leave?')
          await user.click(screen.getByRole('button', { name: 'Send' }))
          await screen.findByRole('alert')
        },
        // The retry belongs to the turn that failed and sits inside its
        // card, so it is reached before the composer rather than after.
        // No thumbs: there is no answer to rate.
        tabOrder: ['button: Try again in [You asked]', COMPOSER],
      },
    ],
  },
]

beforeEach(() => {
  fetchMock = vi.fn()
  globalThis.fetch = fetchMock as unknown as typeof fetch
  serves({})
})

afterEach(() => {
  globalThis.fetch = realFetch
  vi.restoreAllMocks()
})

describe('every page', () => {
  it('names a state for every page the application has', () => {
    // Without this, deleting a page's entry below removes its coverage
    // and the file still passes - which is how an accessibility test
    // for "each page" becomes one for four of them.
    expect(PAGES.map((entry) => entry.page)).toEqual([
      'Login',
      'Home',
      'Documents',
      'HR Inbox',
      'Chat',
    ])
    for (const entry of PAGES) {
      expect(entry.states.length, `${entry.page} has no state to check`).toBeGreaterThan(1)
      for (const state of entry.states) {
        // A state with an empty expected tab order would pass the
        // keyboard test below by reaching nothing, which is how a page
        // whose controls all disappeared would look identical to a page
        // with none.
        expect(
          state.tabOrder.length,
          `${entry.page} / ${state.name} expects no tab stop at all`,
        ).toBeGreaterThan(0)
      }
    }
  })

  it('excuses the two recorded nodes and nothing else', () => {
    // The inverse check, in the shape `noHardcodedSizes` uses for its own
    // exemption. Without it, loosening `isRecorded` to match on the rule
    // alone - or to anything in the rail - would go unnoticed and let a
    // violation this change introduced pass as the recorded one.
    const node = (target: string) => ({ target: [target] }) as unknown as NodeResult
    const violation = (id: string, targets: string[]) =>
      ({ id, nodes: targets.map(node) }) as unknown as Result

    expect(unrecordedViolations([violation('region', ['.rail__name'])])).toEqual([])
    expect(unrecordedViolations([violation('region', ['.rail__who'])])).toEqual([])

    // The same rule somewhere else is not excused.
    expect(unrecordedViolations([violation('region', ['.chat__turns'])])).toEqual([
      'region: .chat__turns',
    ])
    // Nor is a different rule on the very same node.
    expect(unrecordedViolations([violation('label', ['.rail__name'])])).toEqual([
      'label: .rail__name',
    ])
    // Nor is a sibling in the rail that is not one of the two.
    expect(unrecordedViolations([violation('region', ['.rail__links'])])).toEqual([
      'region: .rail__links',
    ])
  })

  for (const { page, states } of PAGES) {
    for (const state of states) {
      it(`has no accessibility violations: ${page}, ${state.name}`, async () => {
        const user = userEvent.setup()
        serves(state.server)

        renderApp({
          path: state.path,
          token: state.token === '' ? null : state.token,
        })
        await state.arrive(user)

        const results = await axe(document.body)
        expect(unrecordedViolations(results.violations)).toEqual([])

        // Both, and not redundantly: the line above says which rule and
        // which element, and this one prints the markup and the fix.
        expectNoViolations(withoutRecorded(results))
      }, 20_000)
    }
  }

  /**
   * One loaded page, and every rule axe said something about.
   *
   * Its own render rather than something the loop above left behind: a
   * test that reads state another test wrote passes or fails on the
   * order they happen to run in.
   */
  async function rulesReportedOnALoadedPage(): Promise<{
    ran: string[]
    reported: string[]
  }> {
    serves({ documents: [LISTED], escalations: [WAITING, ANSWERED] })
    renderApp({ path: '/documents', token: HR_TOKEN })
    await screen.findByText(LISTED.filename)

    const results = await axe(document.body)
    return {
      ran: [...results.violations, ...results.passes, ...results.incomplete].map(
        (rule) => rule.id,
      ),
      reported: [
        ...results.violations,
        ...results.passes,
        ...results.incomplete,
        ...results.inapplicable,
      ].map((rule) => rule.id),
    }
  }

  it('ran the page-level rules, which a container root would not have', async () => {
    const { ran } = await rulesReportedOnALoadedPage()

    // `region` is the rule that found the recorded exception, and it is
    // inapplicable when axe is given a container element rather than the
    // body. If it stops being here, the runs above are checking a
    // narrower page than they claim to.
    expect(ran).toContain('region')
    expect(ran).toContain('landmark-main-is-top-level')
    // And a sample of the element-level rules, so "it ran" is not only
    // about the page ones.
    expect(ran).toContain('label')
    expect(ran).toContain('button-name')
    expect(ran).toContain('aria-valid-attr-value')
    expect(ran).toContain('heading-order')
  }, 20_000)

  it('does not pretend to have checked contrast', async () => {
    const { reported } = await rulesReportedOnALoadedPage()

    // jest-axe turns every colour rule off before axe runs, because
    // jsdom has no layout to measure a rendered colour against. So the
    // rule is absent from all four buckets - not passing, not even
    // inapplicable - and a green run above says nothing whatever about
    // AA contrast. The ratios are computed from tokens.css by hand and
    // recorded on ON-67. If this assertion fails, somebody has
    // re-enabled the rule and the hand-computed table can go.
    expect(reported.length).toBeGreaterThan(0)
    expect(reported.filter((rule) => rule.startsWith('color-contrast'))).toEqual([])
  }, 20_000)
})

// --- contrast, which axe did not check --------------------------------

/**
 * AA contrast for the pairs that sit on a tinted background (ON-67).
 *
 * **Why this is here rather than in `styles/tokens.test.ts`.** That file
 * already asserts every text colour reaches 4.5:1 on `--bg`,
 * `--surface-1` and `--surface-2`, and `--border-strong` and the focus
 * ring reach 3:1 on all three. Contrast is symmetric, so the filled
 * buttons - `--bg` on `--accent-info`, on `--danger`, on `--accent-chat`
 * - are the same numbers read the other way round and are covered by it
 * too.
 *
 * What it does not reach is a `-soft` tint used as a background. A pill,
 * the dashboard's link to the chat and the dropzone's drag state all put
 * text on 15% of an accent over a surface, which is neither of the three
 * surfaces that file measures against. Those are the pairs below, and
 * nothing had measured them.
 *
 * It is computed, not rendered. jsdom has no layout, so axe's
 * `color-contrast` rule cannot run at all - jest-axe disables it, see
 * the head of this file - and `getComputedStyle` will not resolve a
 * class to a colour from a stylesheet the test never loaded. Reading the
 * token file is the only way to get the real values.
 */
describe('contrast', () => {
  const COMMENTS = /\/\*[\s\S]*?\*\//g

  /** Every custom property in `tokens.css`; the first declaration wins. */
  function tokens(css: string): Map<string, string> {
    const declared = new Map<string, string>()
    for (const [, name, value] of css.replace(COMMENTS, '').matchAll(
      /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi,
    )) {
      // The reduced-motion block redeclares --transition-duration, so
      // later declarations are skipped rather than overwriting.
      if (!declared.has(name)) declared.set(name, value.trim())
    }
    return declared
  }

  type Rgb = [number, number, number]

  function channelsOf(declared: Map<string, string>, token: string): Rgb {
    const value = declared.get(token)
    if (value === undefined) throw new Error(`${token} is not declared in tokens.css`)

    const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value)
    if (hex !== null) {
      return [
        Number.parseInt(hex[1], 16),
        Number.parseInt(hex[2], 16),
        Number.parseInt(hex[3], 16),
      ]
    }

    // `rgb(var(--accent-chat-rgb))`, which is how every accent is
    // written so its 15% tint can reuse the same triple.
    const indirect = /^rgb\(var\((--[a-z0-9-]+)\)\)$/i.exec(value)
    if (indirect !== null) {
      const triple = declared.get(indirect[1])
      if (triple === undefined) throw new Error(`${indirect[1]} is not declared`)
      const parts = triple.trim().split(/\s+/).map(Number)
      if (parts.length !== 3 || parts.some(Number.isNaN)) {
        throw new Error(`${indirect[1]} is not three channel values: ${triple}`)
      }
      return [parts[0], parts[1], parts[2]]
    }

    throw new Error(`${token} is not a colour this test can read: ${value}`)
  }

  /** `top` at `alpha` composited over opaque `bottom`. */
  function composite(top: Rgb, bottom: Rgb, alpha: number): Rgb {
    return [0, 1, 2].map((i) => alpha * top[i] + (1 - alpha) * bottom[i]) as Rgb
  }

  /** WCAG 2.1 relative luminance. */
  function luminance([r, g, b]: Rgb): number {
    const [lr, lg, lb] = [r, g, b].map((channel) => {
      const c = channel / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb
  }

  /** WCAG 2.1 contrast ratio, 1 to 21. */
  function ratio(a: Rgb, b: Rgb): number {
    const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x)
    return (lighter + 0.05) / (darker + 0.05)
  }

  async function palette() {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { SRC_DIR } = await import('../test/paths')
    const css = readFileSync(join(SRC_DIR, 'styles', 'tokens.css'), 'utf8')
    const declared = tokens(css)

    const alpha = Number.parseFloat((declared.get('--soft-alpha') ?? '').replace('%', '')) / 100
    // Read, not assumed: a tint at a different alpha is a different
    // colour and every number below would be measured against the
    // wrong one.
    expect(alpha, '--soft-alpha is not a readable percentage').toBeGreaterThan(0)
    expect(alpha).toBeLessThan(1)

    const plain = (token: string) => channelsOf(declared, token)
    const soft = (accent: string, surface: string) =>
      composite(plain(accent), plain(surface), alpha)

    return { plain, soft, alpha }
  }

  it('reaches AA for every text colour on a soft tint', async () => {
    const { plain, soft } = await palette()

    /** foreground, the accent whose tint is behind it, the surface. */
    const pairs: [string, string, string, string][] = [
      // The three status pills, which are 12px semibold - under the
      // 18.66px that would make bold text "large" - so 4.5:1, not 3:1.
      ['--success', '--success', '--surface-1', 'Resolved, and a section count'],
      ['--warning', '--warning', '--surface-1', 'Open'],
      ['--danger', '--danger', '--surface-1', 'No sections, Upload failed'],
      // The dashboard's link to the chat, drawn like a button.
      ['--text', '--accent-chat', '--surface-1', 'Open the chat'],
      // The dropzone while a file is held over it.
      ['--text', '--accent-documents', '--surface-2', 'Drop a document here'],
    ]

    const measured = pairs.map(([fg, accent, surface, what]) => {
      const value = ratio(plain(fg), soft(accent, surface))
      return `${value.toFixed(2)}:1 ${fg} on ${accent}-soft over ${surface} (${what})`
    })

    const failures = pairs.filter(
      ([fg, accent, surface]) => ratio(plain(fg), soft(accent, surface)) < 4.5,
    )

    expect(failures, `below 4.5:1. Measured: ${measured.join('; ')}`).toEqual([])
  })

  it('reaches non-text contrast for the icons and edges on a soft tint', async () => {
    const { plain, soft } = await palette()

    // WCAG 1.4.11: 3:1 for anything needed to identify a control or
    // understand a graphic.
    const pairs: [string, string, string, string][] = [
      ['--accent-documents', '--accent-documents', '--surface-2', 'the dropzone icon while dragging'],
      ['--accent-chat', '--accent-chat', '--surface-1', 'the chat link’s own border'],
      ['--danger', '--danger', '--surface-1', 'the empty state’s warning icon'],
    ]

    const measured = pairs.map(([fg, accent, surface, what]) => {
      const value = ratio(plain(fg), soft(accent, surface))
      return `${value.toFixed(2)}:1 ${fg} on ${accent}-soft over ${surface} (${what})`
    })

    const failures = pairs.filter(
      ([fg, accent, surface]) => ratio(plain(fg), soft(accent, surface)) < 3,
    )

    expect(failures, `below 3:1. Measured: ${measured.join('; ')}`).toEqual([])
  })

  it('is arithmetic that would notice a failure', async () => {
    const { plain, alpha } = await palette()

    // Without this, a `ratio` that returned 21 for everything would pass
    // both assertions above by measuring nothing. The three anchors are
    // the extremes WCAG fixes and one number this palette is already
    // documented as producing.
    expect(ratio([255, 255, 255], [0, 0, 0])).toBeCloseTo(21, 2)
    expect(ratio([18, 18, 22], [18, 18, 22])).toBeCloseTo(1, 5)
    // tokens.css says --border-strong is "3.17:1 against --surface-2".
    // Computed here from the file's own values, which is what makes that
    // comment a measurement rather than a claim.
    expect(ratio(plain('--border-strong'), plain('--surface-2'))).toBeCloseTo(3.17, 2)
    // And the hairline is far below it on purpose, which the token
    // comment also says: it separates surfaces, it does not carry text.
    expect(ratio(plain('--border'), plain('--surface-1'))).toBeLessThan(1.5)

    // The compositing really composites: a tint is between its accent
    // and the surface, and much nearer the surface at 15%.
    const tinted = composite(plain('--success'), plain('--surface-1'), alpha)
    expect(ratio(tinted, plain('--surface-1'))).toBeLessThan(
      ratio(plain('--success'), plain('--surface-1')),
    )
    expect(ratio(tinted, plain('--surface-1'))).toBeGreaterThan(1)
  })
})

// --- the keyboard -----------------------------------------------------

/**
 * How a control reads in the tab order: its role, its name, and the card
 * it is in.
 *
 * The accessible name rather than the markup, because that is what a
 * screen reader announces at each stop - a test that recorded
 * `BUTTON.oa-button--sm` would pass over a button that had lost its
 * label entirely.
 *
 * The card too, and not for readability. Four of the stops on HR's home
 * are called "Try again" and two on Documents are called "Delete", so a
 * list of names alone would be identical however the rows and tiles were
 * ordered - a sequence that cannot tell `[Delete, Delete]` reversed from
 * itself is not an assertion about order.
 */
function stopName(element: Element): string {
  const role =
    element.getAttribute('role') ??
    (element.tagName === 'A'
      ? 'link'
      : element.tagName === 'TEXTAREA' || element.tagName === 'INPUT'
        ? 'field'
        : element.tagName.toLowerCase())
  const name =
    element.getAttribute('aria-label') ??
    (element as HTMLInputElement).labels?.[0]?.textContent ??
    element.textContent ??
    ''

  const card = element.closest('section[aria-labelledby]')
  const cardLabel =
    card === null
      ? null
      : document.getElementById(card.getAttribute('aria-labelledby') ?? '')?.textContent

  const where = cardLabel == null || cardLabel === '' ? '' : ` in [${cardLabel}]`
  return `${role}: ${name.trim()}${where}`
}

/**
 * The page's own tab stops, in the order Tab reaches them.
 *
 * Only the ones inside `<main>`. The shell contributes six before the
 * page's - the skip link, the rail's quick action, its navigation links
 * and Sign out - and those belong to the other half of ON-67, which is
 * rebuilding the rail for the icon and slide-over widths. A list that
 * included them would be a list that goes red when the rail changes, and
 * say nothing about the page.
 *
 * Tab is pressed from `<body>`, which is where focus starts, so what is
 * recorded is the document's real order and not an order this helper
 * chose by walking the DOM itself.
 */
async function pageTabStops(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
  const main = document.querySelector('main')
  expect(main, 'no <main> on this page to scope the tab order to').not.toBeNull()

  // From the top, whatever had focus when the state was reached. In the
  // states that end on a click - a refused sign-in, an open
  // confirmation - focus is already on a control near the end of the
  // page, and one Tab from there wraps straight out of the document.
  ;(document.activeElement as HTMLElement | null)?.blur()

  const stops: string[] = []
  const seen = new Set<Element>()

  // One pass round the document: stop when Tab comes back to something
  // already visited, which is how the cycle ends without a fixed count.
  for (let press = 0; press < 40; press += 1) {
    await user.tab()
    const landed = document.activeElement
    if (landed === null || landed === document.body) break
    if (seen.has(landed)) break
    seen.add(landed)
    if (main?.contains(landed) === true) stops.push(stopName(landed))
  }

  return stops
}

// --- reflow ------------------------------------------------------------

/** The five page stylesheets this change reflows. */
const PAGE_STYLESHEETS = [
  'LoginPage.css',
  'DashboardPage.css',
  'DocumentsPage.css',
  'InboxPage.css',
  'ChatPage.css',
]

async function readPageStylesheet(name: string): Promise<string> {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { SRC_DIR } = await import('../test/paths')
  return readFileSync(join(SRC_DIR, 'shell', name), 'utf8')
}

describe('reflow', () => {
  /**
   * Two widths, shared with the shell half of ON-67 (640px and 1024px).
   *
   * The point of the test is the agreement. Two lanes reflowing the same
   * application at widths that differ by a pixel is a layout that
   * disagrees with itself about what a phone is, and the failure is
   * invisible on the machine of whoever wrote either half.
   *
   * It also enforces `min-width` only. A `max-width: 639px` next to a
   * `min-width: 640px` leaves 639.5px matching neither rule - a real
   * width on a fractional device pixel ratio - and the page then renders
   * with the phone layout's overrides missing.
   */
  it('uses the two agreed breakpoints and no others', async () => {
    const COMMENTS = /\/\*[\s\S]*?\*\//g
    const CONDITION = /@media\s*\(([a-z-]+)\s*:\s*([^)]+)\)/gi

    const found: string[] = []
    for (const sheet of PAGE_STYLESHEETS) {
      const css = (await readPageStylesheet(sheet)).replace(COMMENTS, '')
      for (const [, feature, value] of css.matchAll(CONDITION)) {
        found.push(`${sheet}: ${feature}: ${value.trim()}`)
      }
    }

    // Something was actually found, or the two assertions below pass by
    // scanning nothing - which is how this stops meaning anything the
    // first time somebody reformats a query onto two lines.
    expect(found.length, 'no media query was found in any page stylesheet').toBeGreaterThan(0)

    const widths = [...new Set(found.map((entry) => entry.split(': ').slice(1).join(': ')))]
    expect(widths.sort()).toEqual(['min-width: 1024px', 'min-width: 640px'])
  })

  /**
   * The widths are not the requirement. What the queries *do* is.
   *
   * The test above scans which breakpoints exist and says nothing about
   * what happens at them, and on its own that was enough to let the
   * defect this ticket exists to fix sit there unnoticed: a reviewer
   * restored `grid-template-columns: repeat(auto-fit, minmax(25%, 1fr))`
   * on the tile grid - a percentage floor, which keeps four narrow
   * columns on a phone instead of reflowing to one - and all 790 tests
   * stayed green. `25%` carries no length unit, so even the no-hardcoded
   * sizes scan saw nothing.
   *
   * These stylesheets are mobile-first and `min-width` only, so the base
   * rule *is* the phone rule. Asserting it is asserting the reflow.
   *
   * jsdom has no layout: it applies no media query and reports every
   * element as zero by zero, so nothing here can prove the page renders
   * in one column. What it can prove is that the stylesheet says so,
   * which is the difference between a rule that is written and a rule
   * nobody checked. Seeing it is the browser pass, recorded separately.
   */
  it('declares one column on the phone, not a fraction of the viewport', async () => {
    const COMMENTS = /\/\*[\s\S]*?\*\//g
    const MEDIA_BLOCKS = /@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g

    /** A selector's declarations outside every media query. */
    const baseRule = (css: string, selector: string): string => {
      const outsideQueries = css.replace(COMMENTS, '').replace(MEDIA_BLOCKS, '')
      const match = new RegExp(`\\${selector}\\s*\\{([^}]*)\\}`).exec(outsideQueries)
      expect(match, `${selector} has no rule outside a media query`).not.toBeNull()
      return match?.[1] ?? ''
    }

    const dashboard = await readPageStylesheet('DashboardPage.css')
    const tiles = baseRule(dashboard, '.dashboard__tiles')

    // One column, written as one column. A `repeat()` of any kind is a
    // multi-column grid, and a percentage or viewport floor inside one is
    // the specific shape that does not collapse on a narrow screen.
    expect(tiles).toMatch(/grid-template-columns:\s*1fr\s*;/)
    expect(tiles, 'a repeat() on the phone is more than one column').not.toMatch(/repeat\s*\(/)
    expect(tiles, 'a percentage floor keeps narrow columns on a phone').not.toMatch(/minmax\s*\(\s*\d/)

    // The wider layouts are where more than one column belongs, so the
    // assertions above are about the base rule only - and this confirms
    // the widening really happens, or "one column" would just be the
    // whole story at every width.
    expect(dashboard.replace(COMMENTS, '')).toMatch(/@media[^{]*640px[\s\S]*?repeat\s*\(\s*2/)
  })

  /**
   * Every page floors its controls at the phone's touch target.
   *
   * **This asserts the rule, not the rendered size.** jsdom applies no
   * media queries and reports every element as zero by zero, so no test
   * in this file can measure a control. A green run here means the five
   * stylesheets ask for the floor through the token rather than through
   * a literal - which is what `noHardcodedSizes` requires and what keeps
   * one number in one place.
   *
   * The size itself was measured in a browser on 7 December 2026, at
   * 390px: Upload, Delete, Delete document and Keep it are each 44px
   * tall on the Documents page, and the chat's Send is 44px. That is the
   * measurement; this is the rule that produces it.
   */
  it('asks for the phone touch target through the token, on every page', async () => {
    const asked: string[] = []
    for (const sheet of PAGE_STYLESHEETS) {
      const css = (await readPageStylesheet(sheet)).replace(/\/\*[\s\S]*?\*\//g, '')
      if (/min-height:\s*var\(--touch-target-min\)/.test(css)) asked.push(sheet)
      // Not a literal, which would be the measurement `noHardcodedSizes`
      // refuses and a second place for the number to live.
      expect(css, `${sheet} writes a touch target as a length`).not.toMatch(
        /min-height:\s*[\d.]+(px|rem|em)/,
      )
    }

    expect(asked).toEqual(PAGE_STYLESHEETS)
  })

  /**
   * The Documents page's buttons stop stretching once there is room.
   *
   * Upload, and the Delete on each row, are direct children of their
   * card's body, which is a flex column - so `align-items`' initial
   * `stretch` draws them at the full width of the card. On a phone that
   * is what this page wants. At 1280px it drew Delete as a 932px bar of
   * danger colour across the page, measured in a browser on 7 December
   * 2026.
   *
   * **No test in this project could have found it.** jsdom applies no
   * media queries and reports every element as zero by zero, so a width
   * is not a thing any of these files can read. What a test can hold is
   * the rule that fixes it, which is what this one does.
   */
  it('stops the Documents buttons stretching once there is room', async () => {
    const COMMENTS = /\/\*[\s\S]*?\*\//g
    const css = (await readPageStylesheet('DocumentsPage.css')).replace(COMMENTS, '')

    // Inside a min-width query, because the phone keeps the full-width
    // button: a rule written outside one would take it away there too.
    const WIDENED = /@media[^{]*min-width:\s*640px[^{]*\{([\s\S]*?)^\}/gm
    const widened = [...css.matchAll(WIDENED)].map(([, body]) => body)
    const rule = widened.find((body) => /align-self:\s*flex-start/.test(body))
    expect(rule, 'no align-self: flex-start inside a 640px query').toBeDefined()

    // Scoped to this page, and to a card body's direct children. The
    // card is shared by all five pages, and the delete confirmation's
    // two buttons sit in a row of their own that sets its own alignment
    // - a rule that reached either of those would be a different change.
    expect(rule).toMatch(/\.documents\s+\.oa-card__body\s*>/)

    // And the phone's half of it: nothing outside a query undoes the
    // stretch, or the 640px rule would be describing both widths.
    const MEDIA_BLOCKS = /@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g
    expect(
      css.replace(MEDIA_BLOCKS, ''),
      'the phone no longer gets the full-width button',
    ).not.toMatch(/align-self:\s*flex-start/)
  })

  /**
   * The login page sizes its own column, not just the card inside it.
   *
   * `.login` is a grid with `place-items: center`, which centres the
   * panel inside its grid area and says nothing about how wide that area
   * is. The implicit column is an `auto` track, sized to the panel's
   * max-content contribution - and the panel asks for `--login-width`,
   * 26rem. On a 390px phone that is a 416px area inside a 342px content
   * box, so the panel's own `max-width: 100%` resolves against 416px and
   * clamps nothing: the card runs off the right edge.
   *
   * **A `scrollWidth > innerWidth` check does not find this**, which is
   * part of why it survived to here: the mobile layout viewport stretches
   * to cover the overflow, so the two numbers agree at 441px while the
   * screen is 390. It was found by opening the page, on 7 December 2026.
   */
  it('sizes the login column, not only the panel inside it', async () => {
    const COMMENTS = /\/\*[\s\S]*?\*\//g
    const css = (await readPageStylesheet('LoginPage.css')).replace(COMMENTS, '')
    const match = /\.login\s*\{([^}]*)\}/.exec(css)
    expect(match, '.login has no rule of its own').not.toBeNull()
    const rule = match?.[1] ?? ''

    // A percentage inside `grid-template-columns` resolves against the
    // grid container's content box, which is definite - the one form
    // here that the viewport actually clamps.
    expect(rule, 'the column is left to the panel to size').toMatch(
      /grid-template-columns:\s*min\(\s*var\(--login-width\)\s*,\s*100%\s*\)/,
    )

    // And it has to be centred once it is narrower than the container:
    // `place-items` centres the panel in its area, not the area in the
    // container. Without this the card sits at the left edge on a
    // desktop - measured at 1280px, x=24 instead of x=432.
    expect(rule, 'a narrower track with no justify-content sits at the left').toMatch(
      /justify-content:\s*center/,
    )
  })

  it('is a scan that would notice a third breakpoint', async () => {
    // The inverse check. The pattern above is the whole of the test, so
    // one that silently stopped matching would report agreement between
    // two lanes that had none.
    const CONDITION = /@media\s*\(([a-z-]+)\s*:\s*([^)]+)\)/gi
    const widthsIn = (css: string) =>
      [...css.matchAll(CONDITION)].map(([, feature, value]) => `${feature}: ${value.trim()}`)

    expect(widthsIn('@media (min-width: 640px) { .a { gap: 0 } }')).toEqual(['min-width: 640px'])
    expect(widthsIn('@media (min-width: 768px) { .a { gap: 0 } }')).toEqual(['min-width: 768px'])
    expect(widthsIn('@media (max-width: 639px) { .a { gap: 0 } }')).toEqual(['max-width: 639px'])
    // Spacing is not significant, so neither form slips past.
    expect(widthsIn('@media(min-width:1024px){}')).toEqual(['min-width: 1024px'])
    // And a query carrying a feature that is not a width is still
    // reported, so one could not be hidden by writing it oddly.
    expect(widthsIn('@media (prefers-reduced-motion: reduce) {}')).toEqual([
      'prefers-reduced-motion: reduce',
    ])
  })
})

describe('the keyboard', () => {
  /**
   * Nothing in a page stylesheet moves content away from its DOM order.
   *
   * This is the closest a test under jsdom can get to "focus order
   * matches visual order". The tab order is the DOM order - the tests
   * below assert it - and the DOM order is the visual order unless a
   * stylesheet says otherwise. Flexbox and grid both offer ways to say
   * otherwise, and every one of them separates what a sighted reader
   * sees from what Tab does.
   *
   * It is a scan of the five page stylesheets, so it cannot be defeated
   * by a page nobody thought to render here.
   */
  it('is not reordered by any of the five page stylesheets', async () => {
    /**
     * Declarations that put content somewhere its DOM order does not.
     *
     * `order: 0` is the initial value and resets rather than reorders,
     * so it is exempt - and the lookahead for it sits immediately after
     * the colon rather than after a `\s*`. Written as
     * `order\s*:\s*(?!0\b)` it matched `order: 0` anyway: the engine
     * backtracks `\s*` to nothing, the lookahead then looks at a space
     * instead of the zero, and succeeds. The inverse check below is what
     * found that.
     */
    const REORDERING =
      /(?:^|[;{\s])(?:order\s*:(?!\s*0\b)|flex-flow\s*:[^;}]*reverse|flex-direction\s*:[^;}]*reverse|direction\s*:\s*rtl|grid-auto-flow\s*:[^;}]*dense)/gi
    const COMMENTS = /\/\*[\s\S]*?\*\//g

    const offences: string[] = []
    for (const sheet of PAGE_STYLESHEETS) {
      const css = (await readPageStylesheet(sheet)).replace(COMMENTS, '')
      offences.push(...(css.match(REORDERING) ?? []).map((found) => `${sheet}: ${found.trim()}`))
    }

    expect(offences, 'this separates what Tab does from what a reader sees').toEqual([])

    // The inverse check: the scan would notice one. Without this, a
    // pattern that matches nothing passes the assertion above by
    // scanning nothing, which is the usual way a rule like this stops
    // working.
    const wouldCatch = (css: string) => (css.match(REORDERING) ?? []).map((f) => f.trim())
    expect(wouldCatch('.a { order: 2; }')).toEqual(['order:'])
    expect(wouldCatch('.a { flex-direction: column-reverse; }')).toEqual([
      'flex-direction: column-reverse',
    ])
    expect(wouldCatch('.a { flex-flow: row-reverse wrap; }')).toEqual(['flex-flow: row-reverse'])
    expect(wouldCatch('.a { grid-auto-flow: row dense; }')).toEqual(['grid-auto-flow: row dense'])
    // And it leaves alone the declarations the five sheets really use,
    // and an `order: 0` that resets rather than reorders.
    expect(wouldCatch('.a { flex-direction: column; grid-auto-flow: column; order: 0; }')).toEqual(
      [],
    )
    expect(wouldCatch('.a { order:0 }')).toEqual([])
    // A non-zero order still is one, however it is spaced.
    expect(wouldCatch('.a { order:1 }')).toEqual(['order:'])
    expect(wouldCatch('.a { order: -1 }')).toEqual(['order:'])
    // And `border:` is not `order:`, which is the only property in these
    // five sheets that contains the word.
    expect(wouldCatch('.a { border: 1px solid red; }')).toEqual([])
  })

  for (const { page, states } of PAGES) {
    for (const state of states) {
      it(`reaches every action in the order they are drawn: ${page}, ${state.name}`, async () => {
        const user = userEvent.setup()
        serves(state.server)

        renderApp({
          path: state.path,
          token: state.token === '' ? null : state.token,
        })
        await state.arrive(user)

        expect(await pageTabStops(user)).toEqual(state.tabOrder)
      }, 20_000)
    }
  }
})
