/**
 * The application shell (ON-65, made responsive in ON-67).
 *
 * Every signed-in page renders inside this: the rail, the top bar, and a
 * content area that scrolls on its own so the navigation stays put. The
 * login page renders outside it.
 *
 * The shell holds no page logic. The only thing it knows about the page
 * is its title, which it reads out of the route table rather than being
 * told - otherwise every page would have to remember to set it, and the
 * one that forgot would show the previous page's.
 *
 * ## The three widths, and what JavaScript knows about them (ON-67)
 *
 * 1024px and wider is the full rail; 640px to 1023px collapses it to
 * icons; under 640px it becomes a slide-over opened from the top bar.
 * **All three are CSS.** Nothing here reads the window width, and that is
 * deliberate: a `matchMedia` branch means the markup differs between
 * widths, so the rail would be a different element - or two elements - at
 * different sizes, and a resize would remount the navigation.
 *
 * What React owns is one boolean: is the slide-over open. At 640px and
 * above the button that sets it is `display: none`, so it cannot be
 * clicked or focused and the boolean stays false. That is why the
 * `role="dialog"` below is honest at every width rather than only on a
 * phone: it is applied when the menu is open, and the menu can only be
 * opened where it is a slide-over.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import { Outlet, useLocation } from 'react-router'

import NavRail from './NavRail'
import TopBar from './TopBar'
import { routeFor } from './navigation'
import './AppShell.css'

export const CONTENT_ID = 'main-content'

/** What the top bar's menu button says it controls. */
export const MENU_ID = 'app-menu'

export default function AppShell() {
  const location = useLocation()
  const route = routeFor(location.pathname)

  const [menuOpen, setMenuOpen] = useState(false)
  const menuButton = useRef<HTMLButtonElement>(null)
  /** Whether the menu has been open since focus was last handed back. */
  const owesFocus = useRef(false)

  // Stable, because the rail's Escape and Tab handling is a document
  // listener keyed on it: a fresh closure each render would tear that
  // listener down and build it again on every render of this component.
  const closeMenu = useCallback(() => setMenuOpen(false), [])
  const openMenu = useCallback(() => setMenuOpen(true), [])

  // Choosing a destination closes the menu. Without this it would still
  // be covering the page the person just asked for.
  useEffect(() => {
    setMenuOpen(false)
  }, [location.pathname])

  /*
   * Focus goes back to the button that opened the menu, by every route
   * out of it: Escape, the close control, or picking a destination.
   *
   * It is an effect rather than a line in each of those handlers, for one
   * reason that is easy to get wrong: while the menu is open the button
   * is inside an `inert` subtree, and `focus()` on an element inside one
   * silently does nothing - checked in Chrome on this shell, where
   * focusing both a control in `.shell__body` and the skip link while the
   * menu was open left `document.activeElement` unchanged. An effect runs
   * after React has committed the DOM, so the attribute is already gone
   * by the time this calls `focus()`.
   *
   * jsdom does not implement inert, so a version that called `focus()`
   * straight from the click handler would pass every test in this
   * repository and still strand the keyboard on `<body>` in a browser.
   * That is the shape of the false focus-return claim the Documents page
   * shipped three days ago.
   *
   * `owesFocus` is what keeps it from stealing focus on first render: the
   * menu starts closed, and a shell that grabbed focus on mount would
   * move the keyboard away from wherever the person actually was.
   */
  useEffect(() => {
    if (menuOpen) {
      owesFocus.current = true
      return
    }
    if (!owesFocus.current) {
      return
    }
    owesFocus.current = false
    // Signing out unmounts the whole shell, so the button may be gone by
    // now. Focusing a detached node does nothing useful in any browser.
    if (menuButton.current !== null && document.contains(menuButton.current)) {
      menuButton.current.focus()
    }
  }, [menuOpen])

  return (
    <div className="shell">
      {/*
        First thing in the tab order, hidden until it has focus. Without it
        a keyboard user tabs through the whole rail on every page before
        reaching anything they came for.

        Inert along with the rest of the page while the slide-over is
        open: it sits outside `.shell__body`, so it would otherwise be the
        one control behind the menu still left in the accessibility tree.
      */}
      <a className="shell__skip" href={`#${CONTENT_ID}`} inert={menuOpen}>
        Skip to content
      </a>

      <NavRail menuId={MENU_ID} menuOpen={menuOpen} onClose={closeMenu} />

      {/*
        No scrim behind the slide-over, and that is a choice rather than
        an omission. One would need a colour, every colour in this
        frontend is a token, and the token gallery's manifest - which a
        test holds to the token file - is not this ticket's to edit. The
        panel is opaque and raised, Escape and the close control both
        dismiss it, so what is lost is tap-outside-to-close: a mouse user
        who clicks the inert page gets no response. Recorded as debt
        rather than solved by inventing a value.

        `inert` rather than `aria-hidden`, and rather than a real
        `<dialog>`.

        - `aria-hidden` alone hides the page from a screen reader and
          leaves every control in it tabbable, which is the half-fix that
          makes a slide-over worse than none.
        - `<dialog>` with `showModal()` would give the trap and the
          backdrop for free, but it is `display: none` until opened - so
          the rail could not be the same element as the desktop rail, and
          the navigation would exist twice in the DOM or be remounted on
          resize.
        - `inert` removes the subtree from the tab order *and* from the
          accessibility tree in one attribute, and leaves the rail a plain
          element the other two widths can style.

        Checked in Chrome at 375px: with the menu open, `focus()` on a
        control behind it and on the skip link both did nothing. Other
        engines are taken on their documented support rather than looked
        at. jsdom reflects the attribute but does not implement the
        behaviour at all, which is why the tests assert the attribute
        rather than the effect, and why the focus trap below is written by
        hand instead of leaning on inert to provide one.
      */}
      <div className="shell__body" inert={menuOpen}>
        <TopBar
          menuButtonRef={menuButton}
          menuId={MENU_ID}
          menuOpen={menuOpen}
          onOpenMenu={openMenu}
          title={route?.title ?? 'OnboardAI'}
        />
        {/*
          tabIndex -1 so the skip link can actually move focus here. A
          plain anchor to a non-focusable target scrolls the page and
          leaves the keyboard where it was, which is the usual reason a
          skip link appears to do nothing.
        */}
        <main className="shell__content" id={CONTENT_ID} tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  )
}
