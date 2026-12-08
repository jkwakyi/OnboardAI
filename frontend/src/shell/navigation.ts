/**
 * The route table, and the navigation derived from it (ON-65).
 *
 * One list. The rail is `ROUTES` filtered by role rather than a second
 * list written beside it, because two lists drift: a page gets added to
 * the router and not to the navigation, or worse, removed from the
 * navigation and left reachable by typing the URL.
 *
 * Order here is the order in the rail, so HR sees Home, Documents, HR
 * Inbox, Chat, and an Employee sees Home and Chat.
 */
import type { Accent } from '../components'
import { FileText, Inbox, Info, MessageSquare, type LucideIcon } from '../components/icons'
import type { Role } from '../session/roles'

export interface RouteDefinition {
  path: string
  /** Shown in the rail and in the top bar. */
  title: string
  /** Who may open it. Anyone else gets the not-authorized view. */
  roles: readonly Role[]
  accent: Accent
  icon: LucideIcon
  /** The ticket that builds the page. Shown until it does. */
  ticket: string
}

/**
 * The chat page's path, written down once.
 *
 * The route table, the employee's quick action and the dashboard's "Ask
 * a question" card all point at the chat, and three copies of the string
 * is three places for one of them to stop matching.
 */
export const CHAT_PATH = '/chat'

export const ROUTES: readonly RouteDefinition[] = [
  {
    /**
     * The dashboard home (ON-66): what this person's activity adds up to,
     * counted from the lists the other pages already read.
     *
     * `info` rather than one of the three section accents: the page
     * summarises all of them, and wearing `documents` orange would read
     * as belonging to one.
     *
     * The icon is `Info` because `icons.ts` has no home or dashboard
     * glyph and that file belongs to the component library rather than
     * to this ticket.
     */
    path: '/home',
    title: 'Home',
    roles: ['employee', 'hr_administrator'],
    accent: 'info',
    icon: Info,
    ticket: 'ON-66',
  },
  {
    path: '/documents',
    title: 'Documents',
    roles: ['hr_administrator'],
    accent: 'documents',
    icon: FileText,
    ticket: 'ON-42',
  },
  {
    path: '/inbox',
    title: 'HR Inbox',
    roles: ['hr_administrator'],
    accent: 'escalations',
    icon: Inbox,
    ticket: 'ON-21',
  },
  {
    path: CHAT_PATH,
    title: 'Chat',
    roles: ['employee', 'hr_administrator'],
    accent: 'chat',
    icon: MessageSquare,
    ticket: 'ON-48',
  },
]

/** Where the login page lives. Outside the shell: it has no navigation. */
export const LOGIN_PATH = '/login'

/**
 * Where a signed-in person lands.
 *
 * Chat for both roles: the epic calls it the primary surface and names it
 * as the employee's default, and an HR administrator can ask questions
 * too - the rail gives them Chat as well.
 *
 * **ON-66 added a Home page and did not make it the landing page.** It is
 * the obvious candidate and the decision was deliberate: moving it is one
 * line here, but the landing path is also what the login page sends
 * somebody to after signing in, so `LoginPage.test.tsx` asserts the Chat
 * page six times over and `NotFound`'s way out is labelled "Go to chat".
 * Changing this constant without those is a change that leaves the tests
 * and the labels describing the old behaviour. Home is first in the rail,
 * one click from anywhere.
 */
export const DEFAULT_PATH = '/chat'

export interface QuickAction {
  label: string
  path: string
  accent: Accent
}

export const QUICK_ACTIONS: Record<Role, QuickAction> = {
  employee: { label: 'Ask a question', path: CHAT_PATH, accent: 'chat' },
  hr_administrator: {
    label: 'Upload a document',
    path: '/documents',
    accent: 'documents',
  },
}

/** The routes this role may open, in rail order. */
export function navigationFor(role: Role): RouteDefinition[] {
  return ROUTES.filter((route) => route.roles.includes(role))
}

export function routeFor(path: string): RouteDefinition | undefined {
  return ROUTES.find((route) => route.path === path)
}

export function mayOpen(route: RouteDefinition, role: Role): boolean {
  return route.roles.includes(role)
}
