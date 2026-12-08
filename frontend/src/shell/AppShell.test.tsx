/**
 * The shell itself (ON-65): the frame, and getting around it by keyboard.
 *
 * The keyboard assertions are the substance. A skip link that is present
 * but points at nothing, or an active link that is coloured but carries no
 * `aria-current`, both look completely correct in a screenshot.
 *
 * **`fetch` is stubbed here even though no test in this file asserts
 * anything about a request.** The shell's job is to put pages on screen,
 * and three of those pages read a list the moment they mount: the HR
 * Inbox reads `GET /api/escalations` (ON-21), the Admin Upload Page reads
 * `GET /api/documents` (ON-16), and the dashboard home reads both
 * (ON-66). Unstubbed, those go to whatever is listening on
 * 127.0.0.1:8000, so the file would be partly about what happens to be
 * running on this machine. That is reason enough for the stub, and it is
 * the only claim made for it here.
 *
 * **It is not why this file used to flake, and the difference cost a
 * review round.** An earlier version of this comment said the cause was
 * a live backend answering a test token with a 401, which the API client
 * turns into a sign-out, and quoted 5 failures in 8 runs without the stub
 * against 0 in 10 with it. The stub went in and the file still failed
 * about half its runs; a reviewer instrumented it and found no request
 * had been made at all, the session intact, and the heading still the
 * previous page's. On `main`, with no stub and no backend involvement,
 * 4 of 8 runs fail the same way.
 *
 * The real cause is a navigation race. `await userEvent.click(...)`
 * resolves when React has flushed the click, but react-router applies the
 * route change inside a transition, so an assertion on the next line can
 * run against the render from before the navigation. Every assertion that
 * follows a navigation in this file now waits for it. Three did not, and
 * those three were the ones that failed.
 */
import { readFileSync } from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe, toHaveNoViolations } from 'jest-axe'

import { CONTENT_ID, MENU_ID } from './AppShell'
import { CLOSE_MENU_LABEL, MENU_LABEL } from './NavRail'
import { MENU_BUTTON_LABEL } from './TopBar'
import { fromSrc } from '../test/paths'
import { EMPLOYEE_TOKEN, HR_TOKEN, renderApp } from '../test/renderApp'

// jest-axe ships a Jest matcher; vitest's `expect` takes it through
// `expect.extend` unchanged.
expect.extend(toHaveNoViolations)

/*
 * And this is what tells TypeScript about it. `Matchers` is the interface
 * vitest 5 reserves for `expect.extend`, and the parameter list has to be
 * repeated exactly or the declarations do not merge.
 *
 * It sits in this file because a shared declaration file is not in this
 * ticket's lane. The five page tests will want the same matcher, and the
 * right home for this is one `.d.ts` under `src/test/` rather than a copy
 * in each file - noted in the handover rather than done here.
 */
declare module 'vitest' {
  interface Matchers<
    R extends void | Promise<void> = void | Promise<void>,
    T = unknown,
  > {
    toHaveNoViolations(): R
  }
}

/**
 * An element's accessible name, near enough for a tab-order assertion.
 *
 * `textContent` alone is empty for the three icon-only buttons in the
 * shell, so a sequence built from it would read as a row of blanks and
 * an assertion over it would pass with the buttons in any order.
 */
function nameOf(element: Element | null): string {
  if (element === null) {
    return '<nothing>'
  }
  return element.getAttribute('aria-label') ?? (element.textContent ?? '').trim()
}

/** Where the next `presses` Tabs land, in order. */
async function tabOrder(presses: number): Promise<string[]> {
  const reached: string[] = []
  for (let press = 0; press < presses; press += 1) {
    await userEvent.tab()
    reached.push(nameOf(document.activeElement))
  }
  return reached
}

/** Open the slide-over the way a person does, and wait for it. */
async function openMenu(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: MENU_BUTTON_LABEL }))
  return screen.findByRole('dialog', { name: MENU_LABEL })
}

function stylesheet(name: string): string {
  return readFileSync(fromSrc('shell', name), 'utf8')
}

/**
 * The body of one `@media` block, found by its condition.
 *
 * Brace-counted rather than matched with a regular expression, because
 * the blocks below contain nested rules and `[^}]*` would stop at the
 * first one.
 */
function mediaBlock(css: string, condition: string): string {
  const start = css.indexOf(`@media ${condition}`)
  expect(start, `no @media ${condition} in this stylesheet`).toBeGreaterThan(-1)

  let depth = 0
  for (let at = css.indexOf('{', start); at < css.length; at += 1) {
    if (css[at] === '{') {
      depth += 1
    } else if (css[at] === '}') {
      depth -= 1
      if (depth === 0) {
        return css.slice(start, at + 1)
      }
    }
  }
  throw new Error(`@media ${condition} is never closed`)
}

/** What a page reads on mount, and what an empty one looks like. */
const ON_MOUNT: Record<string, unknown> = {
  '/api/documents': [],
  '/api/escalations': [],
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      const path = new URL(String(url), 'http://localhost').pathname
      const onMount = Object.entries(ON_MOUNT).find(([known]) => path.endsWith(known))
      // A 501 naming the path rather than a quiet empty answer: a request
      // this file did not expect is then visible as itself, instead of
      // being the thing that makes some later assertion fail.
      return new Response(
        JSON.stringify(onMount?.[1] ?? { detail: `No stub for ${init?.method ?? 'GET'} ${path}` }),
        {
          status: onMount === undefined ? 501 : 200,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the shell', () => {
  it('names the page in the top bar', () => {
    renderApp({ path: '/inbox', token: HR_TOKEN })

    expect(screen.getByRole('heading', { level: 1, name: 'HR Inbox' })).toBeInTheDocument()
  })

  it('says which role is signed in', () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    const chip = screen.getByText('Signed in as', { exact: false }).closest('p')

    expect(chip).toHaveTextContent('Signed in as HR administrator')
  })

  it('shows who is signed in, by name', () => {
    renderApp({ path: '/chat', token: EMPLOYEE_TOKEN })

    expect(screen.getByText('Ada Employee')).toBeInTheDocument()
  })

  it('shows the application name as plain text, with no image', () => {
    // Epic ON-62: no product branding, the app name is plain text.
    const { container } = renderApp({ path: '/chat', token: EMPLOYEE_TOKEN })

    expect(screen.getByText('OnboardAI')).toBeInTheDocument()
    expect(container.querySelectorAll('img')).toHaveLength(0)
  })
})

describe('the keyboard', () => {
  it('reaches the skip link first', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.tab()

    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveFocus()
  })

  it('points the skip link at something that can take focus', async () => {
    // The usual failure: an anchor to a non-focusable target scrolls the
    // page and leaves the keyboard in the navigation, so the link appears
    // to do nothing at all.
    renderApp({ path: '/chat', token: HR_TOKEN })

    const skip = screen.getByRole('link', { name: 'Skip to content' })
    expect(skip).toHaveAttribute('href', `#${CONTENT_ID}`)

    const target = document.getElementById(CONTENT_ID)
    expect(target, 'the skip link points at nothing').not.toBeNull()
    expect(target).toHaveAttribute('tabindex', '-1')
    expect(target?.tagName).toBe('MAIN')
  })

  it('reaches the quick action and every navigation link, in the order they are drawn', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    // The whole sequence, not a set: `toContain` over a handful of
    // labels passes just as happily when the rail is visually first and
    // last in the DOM, which is the failure ON-67 is about. Nine stops:
    // the skip link, the slide-over's close control, the quick action,
    // the four rail links an HR administrator has since ON-66 added
    // Home, Sign out, and then the top bar's menu button.
    expect(await tabOrder(9)).toEqual([
      'Skip to content',
      CLOSE_MENU_LABEL,
      'Upload a document',
      'Home',
      'Documents',
      'HR Inbox',
      'Chat',
      'Sign out',
      MENU_BUTTON_LABEL,
    ])
  })

  it('puts the rail ahead of the page it frames', async () => {
    // Where the two orders could disagree. The rail is drawn to the left
    // of the content at 1024px and above, and above it on a phone, so in
    // both cases it comes first - and a rail appended after the content
    // in the DOM would tab in an order nobody expects while looking
    // identical in a screenshot.
    const { container } = renderApp({ path: '/chat', token: HR_TOKEN })

    const rail = container.querySelector(`#${MENU_ID}`)
    const body = container.querySelector('.shell__body')

    expect(rail).not.toBeNull()
    expect(body).not.toBeNull()
    expect(rail?.compareDocumentPosition(body as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it('leaves focus where it was on first render', async () => {
    // The shell's own focus effects run on mount. One that fired would
    // drag the keyboard out of whatever the person was doing.
    renderApp({ path: '/chat', token: HR_TOKEN })

    expect(document.activeElement).toBe(document.body)
  })

  it('gives every rail link a name the icon width can keep', async () => {
    // The icon width clips `.rail__label` instead of removing it, which
    // is only worth anything if that is where each link's name actually
    // lives. A stylesheet that clips a class nothing renders passes the
    // breakpoint assertions below and still ships a row of unnamed
    // buttons.
    renderApp({ path: '/chat', token: HR_TOKEN })

    for (const title of ['Home', 'Documents', 'HR Inbox', 'Chat']) {
      const link = screen.getByRole('link', { name: title })
      const label = link.querySelector('.rail__label')

      expect(label, `${title} has no .rail__label to clip`).not.toBeNull()
      expect(label).toHaveTextContent(title)
      // The icon beside it must stay out of the name, or clipping the
      // label would leave the link named after an SVG.
      expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    }
  })

  it('marks the active link, and only the active link', async () => {
    renderApp({ path: '/documents', token: HR_TOKEN })

    expect(screen.getByRole('link', { name: 'Documents' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    for (const title of ['Home', 'HR Inbox', 'Chat']) {
      expect(screen.getByRole('link', { name: title })).not.toHaveAttribute('aria-current')
    }

    await userEvent.click(screen.getByRole('link', { name: 'Chat' }))

    // Waited for, not asserted straight away. `userEvent.click` resolves
    // once React has flushed the click, but react-router applies the route
    // change inside a transition - so the very next line can run against
    // the render from before the navigation. That is what made this file
    // fail roughly half its runs.
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Chat' })).toHaveAttribute(
        'aria-current',
        'page',
      )
    })
    expect(screen.getByRole('link', { name: 'Documents' })).not.toHaveAttribute(
      'aria-current',
    )
  })
})

describe('navigating', () => {
  it('follows a link in the rail', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('link', { name: 'HR Inbox' }))

    // `findBy`, not `getBy`: the route change lands in a transition after
    // the click resolves. See the note in "marks the active link".
    expect(
      await screen.findByRole('heading', { level: 1, name: 'HR Inbox' }),
    ).toBeInTheDocument()
  })

  it('follows the Home link to the dashboard', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('link', { name: 'Home' }))

    // `findBy`, like every other assertion after a click in this file.
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Home' }),
    ).toBeInTheDocument()
  })

  it('follows the quick action', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('button', { name: 'Upload a document' }))

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Documents' }),
    ).toBeInTheDocument()
  })

  it('signs out to the login page', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    // Waited for, like every other assertion after a click in this file.
    // Signing out clears the session and the redirect to the login page is
    // applied in an effect, so the render straight after the click can
    // still be the shell. Asserting the login page has arrived first is
    // also what makes the `queryByRole` below meaningful: a "navigation is
    // gone" check that runs too early passes for the wrong reason.
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Navigation' })).toBeNull()
  })
})

/**
 * The phone slide-over (ON-67).
 *
 * **jsdom applies no stylesheet and answers no media query**, so none of
 * this is proof that the menu button is on screen at 375px or hidden at
 * 1280px. What it does prove is the part that is JavaScript: the markup
 * the phone width styles, and every route in and out of the open state.
 * The widths themselves are asserted against the stylesheet text further
 * down, and what neither can establish is listed in the ticket's report.
 */
describe('the slide-over', () => {
  it('offers a menu button that says what it controls', () => {
    const { container } = renderApp({ path: '/chat', token: HR_TOKEN })

    const button = screen.getByRole('button', { name: MENU_BUTTON_LABEL })

    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).toHaveAttribute('aria-controls', MENU_ID)
    // The thing it names has to exist, or the attribute is decoration.
    expect(container.querySelector(`#${MENU_ID}`)).not.toBeNull()
  })

  it('is not a dialog until it is open', () => {
    const { container } = renderApp({ path: '/chat', token: HR_TOKEN })

    const rail = container.querySelector(`#${MENU_ID}`)

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rail).toHaveAttribute('data-open', 'false')
    expect(rail).not.toHaveAttribute('aria-modal')
  })

  it('becomes a named dialog, and moves focus into it, when it opens', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    const menu = await openMenu()

    expect(menu).toHaveAttribute('aria-modal', 'true')
    expect(menu).toHaveAttribute('data-open', 'true')
    expect(screen.getByRole('button', { name: MENU_BUTTON_LABEL })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    // Into it, onto the first thing in it.
    expect(screen.getByRole('button', { name: CLOSE_MENU_LABEL })).toHaveFocus()
    expect(menu).toContainElement(document.activeElement as HTMLElement)
  })

  it('makes the rest of the page inert while it is open', async () => {
    const { container } = renderApp({ path: '/chat', token: HR_TOKEN })

    const body = container.querySelector('.shell__body')
    const skip = screen.getByRole('link', { name: 'Skip to content' })
    expect(body).not.toHaveAttribute('inert')
    expect(skip).not.toHaveAttribute('inert')

    await openMenu()

    // The top bar and the page, and the skip link, which sits outside
    // the body and would otherwise be the one thing left behind.
    expect(body).toHaveAttribute('inert')
    expect(skip).toHaveAttribute('inert')

    await userEvent.keyboard('{Escape}')

    await waitFor(() => {
      expect(body).not.toHaveAttribute('inert')
    })
    expect(skip).not.toHaveAttribute('inert')
  })

  it('traps Tab inside it', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    const menu = await openMenu()
    const stops = [CLOSE_MENU_LABEL, 'Upload a document', 'Home', 'Documents', 'HR Inbox', 'Chat', 'Sign out']

    // Focus starts on the close control, so one lap is the rest of the
    // menu and then back to it - never out into the inert page.
    expect(await tabOrder(stops.length)).toEqual([...stops.slice(1), stops[0]])
    expect(menu).toContainElement(document.activeElement as HTMLElement)
  })

  it('traps Shift+Tab inside it too', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    const menu = await openMenu()

    // Backwards off the first stop wraps to the last, rather than
    // leaving by the top of the panel.
    await userEvent.tab({ shift: true })

    expect(screen.getByRole('button', { name: 'Sign out' })).toHaveFocus()
    expect(menu).toContainElement(document.activeElement as HTMLElement)
  })

  it('pulls focus back in if something has lost it', async () => {
    // The path that is not the happy one. A control that unmounts, or a
    // click on the page behind, leaves focus on `<body>` - and a trap
    // written as "if focus is on the last stop, wrap" does nothing from
    // there, so the next Tab walks into the page the menu is covering.
    renderApp({ path: '/chat', token: HR_TOKEN })

    const menu = await openMenu()
    ;(document.activeElement as HTMLElement).blur()
    expect(document.activeElement).toBe(document.body)

    await userEvent.tab()

    expect(menu).toContainElement(document.activeElement as HTMLElement)
    expect(screen.getByRole('button', { name: CLOSE_MENU_LABEL })).toHaveFocus()
  })
})

describe('closing the slide-over', () => {
  it('closes on Escape and gives focus back to the menu button', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await openMenu()
    await userEvent.keyboard('{Escape}')

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(screen.getByRole('button', { name: MENU_BUTTON_LABEL })).toHaveFocus()
  })

  it('closes on Escape even when nothing in it has focus', async () => {
    // The specific failure a dialog on the Documents page shipped three
    // days ago: its key handler was bound to an element that never held
    // focus, so after anything moved focus to `<body>` the handler never
    // fired again and the only way out was the mouse. This shell binds
    // the handler to the document for that reason, and this is the test
    // that would go red if it moved onto the panel.
    renderApp({ path: '/chat', token: HR_TOKEN })

    await openMenu()
    ;(document.activeElement as HTMLElement).blur()
    expect(document.activeElement).toBe(document.body)

    await userEvent.keyboard('{Escape}')

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(screen.getByRole('button', { name: MENU_BUTTON_LABEL })).toHaveFocus()
  })

  it('closes on the close control and gives focus back to the menu button', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await openMenu()
    await userEvent.click(screen.getByRole('button', { name: CLOSE_MENU_LABEL }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(screen.getByRole('button', { name: MENU_BUTTON_LABEL })).toHaveFocus()
  })

  it('closes when a destination is chosen, and gives focus back', async () => {
    renderApp({ path: '/chat', token: HR_TOKEN })

    await openMenu()
    await userEvent.click(screen.getByRole('link', { name: 'HR Inbox' }))

    // `findBy`, because react-router applies the route change inside a
    // transition - see the note at the top of this file.
    expect(
      await screen.findByRole('heading', { level: 1, name: 'HR Inbox' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: MENU_BUTTON_LABEL })).toHaveFocus()
    })
  })

  it('survives signing out from inside it', async () => {
    // Signing out unmounts the shell, so the button focus is owed to is
    // gone by the time the effect runs. Nothing should throw, and the
    // login page should be what is on screen.
    renderApp({ path: '/chat', token: HR_TOKEN })

    await openMenu()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

/**
 * What the stylesheets say about the three widths.
 *
 * Read as text, for the reason the token tests are: jsdom resolves no
 * stylesheet and matches no media query, so there is no way to ask the
 * rendered page what happens at 800px. Reading the file is weaker than
 * looking at a browser and stronger than nothing - it catches a
 * breakpoint written at the wrong width, and it catches the one mistake
 * that would undo this ticket's point, which is hiding a label in a way
 * that takes its name out of the accessibility tree.
 */
describe('the breakpoints', () => {
  const PHONE = '(width < 640px)'
  const ICONS = '(640px <= width < 1024px)'

  it('are the two widths the ticket names, and no others', () => {
    // Both lanes were given the same two figures so that "phone" means
    // the same thing in both. A `max-width: 639px` would be a third
    // number, and a one-pixel gap or overlap depending on rounding.
    const found = new Set<string>()

    for (const name of ['AppShell.css', 'NavRail.css', 'TopBar.css']) {
      const conditions = stylesheet(name).match(/@media[^{]*/g) ?? []
      expect(conditions.length, `${name} has no media query`).toBeGreaterThan(0)

      for (const width of conditions.flatMap(
        (condition) => condition.match(/[\d.]+px/g) ?? [],
      )) {
        found.add(width)
        expect(['640px', '1024px'], `${name} invents the width ${width}`).toContain(width)
      }
    }

    // And both are in use, so the assertion above is not passing over an
    // empty list.
    expect([...found].sort()).toEqual(['1024px', '640px'])
  })

  it('collapse the rail to icons between 640px and 1023px', () => {
    const block = mediaBlock(stylesheet('NavRail.css'), ICONS)

    expect(block).toContain('.rail__label')
    expect(block).toContain('clip-path: inset(50%)')
  })

  it('clip the labels at icon width rather than removing them', () => {
    // The failure this ticket exists to prevent: an icon whose label was
    // hidden with `display: none` or `visibility: hidden` is a button
    // that announces nothing at all.
    const block = mediaBlock(stylesheet('NavRail.css'), ICONS)

    expect(block).not.toMatch(/display:\s*none/)
    expect(block).not.toMatch(/visibility:\s*hidden/)
    expect(block).not.toMatch(/aria-hidden/)
  })

  it('turn the rail into a slide-over under 640px', () => {
    const block = mediaBlock(stylesheet('NavRail.css'), PHONE)

    expect(block).toMatch(/position:\s*fixed/)
    // Closed, it is out of the tab order as well as off the screen. A
    // transform alone would leave every link in it tabbable.
    expect(block).toMatch(/visibility:\s*hidden/)
    expect(block).toContain('.rail[data-open="true"]')
    expect(block).toMatch(/visibility:\s*visible/)
  })

  it('switches the panel into visibility rather than animating it', () => {
    // Found in Chrome at 375px, not here: `visibility` written into the
    // transition as `visibility var(--transition)` holds the *visible*
    // end of the step for the whole duration, so at the frame the panel
    // opens it still computes as hidden - and the effect that moves
    // focus into it runs in that frame and silently does nothing.
    //
    // This assertion is weaker than the thing it protects, because jsdom
    // resolves no stylesheet and cannot be asked what `visibility`
    // computes to. It encodes the shape of the fix so that reverting it
    // to the tidier-looking version is not silent.
    const block = mediaBlock(stylesheet('NavRail.css'), PHONE)

    // Open: no duration at all, so the panel is focusable in the same
    // frame the attribute changes.
    expect(block).toMatch(/\[data-open="true"\][^}]*visibility 0s;/)
    // Closed: still no duration, just delayed until the slide finishes.
    expect(block).toMatch(/visibility 0s linear var\(--transition-duration\)/)
    // And never interpolated.
    expect(block).not.toMatch(/visibility var\(--transition\)/)
  })

  it('show the close control only under 640px', () => {
    const css = stylesheet('NavRail.css')

    expect(css).toMatch(/\.rail__close\.oa-button\s*\{\s*display:\s*none/)
    expect(mediaBlock(css, PHONE)).toMatch(/\.rail__close\.oa-button\s*\{[^}]*display:\s*inline-flex/)
  })

  it('show the menu button only under 640px', () => {
    const css = stylesheet('TopBar.css')

    expect(css).toMatch(/\.topbar__menu\s*\{\s*display:\s*none/)
    expect(mediaBlock(css, PHONE)).toMatch(/\.topbar__menu\s*\{[^}]*display:\s*inline-flex/)
  })

  it('raise every phone control to the touch target token', () => {
    // 44px lives in tokens.css like every other length; what has to be
    // checked here is that the controls under the phone breakpoint
    // actually refer to it.
    for (const [name, selectors] of [
      ['NavRail.css', ['.rail__link', '.rail__close.oa-button', '.rail__user .oa-button']],
      ['TopBar.css', ['.topbar__menu']],
    ] as const) {
      const block = mediaBlock(stylesheet(name), PHONE)

      expect(block, `${name} does not use the token`).toContain(
        'min-height: var(--touch-target-min)',
      )
      for (const selector of selectors) {
        expect(block, `${name} does not raise ${selector}`).toContain(selector)
      }
    }

    expect(readFileSync(fromSrc('styles', 'tokens.css'), 'utf8')).toMatch(
      /--touch-target-min:\s*2\.75rem/,
    )
  })
})

describe('axe', () => {
  // The shell chrome, at the two states only this ticket produces. The
  // five pages are covered by their own files; what is unique here is the
  // open slide-over, which exists nowhere else.
  //
  // **axe under jsdom does not check colour contrast** - it needs real
  // layout to know what is drawn over what - so a pass here says nothing
  // about the palette. The contrast figures are in the token tests.
  it('finds nothing wrong with the shell', async () => {
    const { container } = renderApp({ path: '/chat', token: HR_TOKEN })

    expect(await axe(container)).toHaveNoViolations()
  })

  it('finds nothing wrong with the slide-over open', async () => {
    const { container } = renderApp({ path: '/chat', token: HR_TOKEN })

    await openMenu()

    expect(await axe(container)).toHaveNoViolations()
  })
})
