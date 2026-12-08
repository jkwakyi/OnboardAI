/**
 * The left rail (ON-65), which is also the phone slide-over (ON-67).
 *
 * The app name as plain text, one quick action, the routes this role may
 * open, and who is signed in with a way out at the bottom.
 *
 * The links are `NavLink`s, which set `aria-current="page"` on the active
 * one for us. That is the part a hand-rolled highlight usually misses: a
 * colour change says "you are here" to someone looking at it and nothing
 * at all to someone listening to it.
 *
 * ## One element, three presentations (ON-67)
 *
 * Wide, it is the rail. Between 640px and 1023px the stylesheet clips the
 * text away and leaves the icons - *clips*, not `display: none`, because
 * an icon whose label has been removed from the accessibility tree is a
 * button that reads as nothing, which is the failure this whole pass is
 * about. Under 640px it is a slide-over over the page, and then it is a
 * dialog in all but name: focus goes into it, Tab cycles inside it,
 * Escape closes it, and the page behind it is inert.
 *
 * The dialog role and the trap are tied to `menuOpen`, not to a width.
 * Nothing here measures the window; see the note in `AppShell`.
 */
import { useEffect, useRef } from 'react'

import { NavLink, useNavigate } from 'react-router'

import { Button, QuickAction, accentClass, cx } from '../components'
import { LogOut, UserRound, X } from '../components/icons'
import { ROLE_LABELS } from '../session/roles'
import { useSession } from '../session/SessionContext'
import { LOGIN_PATH, QUICK_ACTIONS, navigationFor } from './navigation'
import './NavRail.css'

/** What the slide-over calls itself to a screen reader. */
export const MENU_LABEL = 'Main menu'

export const CLOSE_MENU_LABEL = 'Close menu'

/**
 * Everything inside `root` a Tab can land on.
 *
 * No visibility filtering, and that is a real limitation rather than an
 * oversight: jsdom reports every element as zero by zero and resolves no
 * stylesheet, so any "is it on screen" test would exclude the whole panel
 * under test. It is sound for this panel because nothing in it is hidden
 * at the one width where it is a slide-over - the close control is hidden
 * *above* 640px, where the menu cannot be opened at all.
 */
function focusStops(root: HTMLElement | null): HTMLElement[] {
  if (root === null) {
    return []
  }

  return [
    ...root.querySelectorAll<HTMLElement>(
      'a[href]:not([tabindex="-1"]), button:not([disabled]), input:not([disabled]), ' +
        'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ]
}

export interface NavRailProps {
  /** The id the top bar's menu button names in `aria-controls`. */
  menuId: string
  /** Whether the slide-over is open. Only ever true under 640px. */
  menuOpen: boolean
  onClose: () => void
}

export default function NavRail({ menuId, menuOpen, onClose }: NavRailProps) {
  const { session, signOut } = useSession()
  const navigate = useNavigate()
  const panel = useRef<HTMLDivElement>(null)

  /*
   * Focus moves into the panel when it opens, onto the close control -
   * the first thing in it, so Tab from there walks the menu in the order
   * it is drawn.
   */
  useEffect(() => {
    if (!menuOpen) {
      return
    }
    focusStops(panel.current)[0]?.focus()
  }, [menuOpen])

  /*
   * Escape, and the Tab trap.
   *
   * **On `document`, not on the panel.** A handler bound to the panel
   * only fires for keys pressed while focus is inside it, so the moment
   * anything puts focus elsewhere - a control that unmounted, a click on
   * the inert page, a browser that moved focus to `<body>` - Escape stops
   * working and the menu cannot be dismissed by keyboard at all. That
   * exact shape shipped on the Documents page three days ago with a
   * docstring promising Escape worked. The handler here fires wherever
   * focus is, and the Tab branch pulls focus back into the panel if it
   * has escaped rather than assuming it never did.
   */
  useEffect(() => {
    if (!menuOpen) {
      return
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== 'Tab') {
        return
      }

      const stops = focusStops(panel.current)
      if (stops.length === 0 || panel.current === null) {
        return
      }
      const first = stops[0]
      const last = stops[stops.length - 1]
      const active = document.activeElement

      // Focus is not in the menu at all: put it back, at the end the
      // person was tabbing towards.
      if (!(active instanceof HTMLElement) || !panel.current.contains(active)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
        return
      }

      // Wrap at each end. In between, the browser's own order is the
      // visual order, so there is nothing to correct.
      if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [menuOpen, onClose])

  if (session === null) {
    // The rail only renders inside the shell, which only renders for a
    // signed-in user. Belt and braces: nothing here would make sense.
    return null
  }

  const routes = navigationFor(session.role)
  const quickAction = QUICK_ACTIONS[session.role]

  return (
    <div
      aria-label={menuOpen ? MENU_LABEL : undefined}
      aria-modal={menuOpen ? true : undefined}
      className="rail"
      data-open={menuOpen}
      id={menuId}
      ref={panel}
      role={menuOpen ? 'dialog' : undefined}
    >
      {/*
        Only on a phone: above 640px the stylesheet takes it out of the
        document's flow entirely, so it is neither drawn nor tabbable,
        and the rail has nothing to be closed from.
      */}
      <Button
        aria-label={CLOSE_MENU_LABEL}
        className="rail__close"
        icon={<X />}
        onClick={onClose}
        size="sm"
        variant="ghost"
      />

      {/* Plain text, no mark. The epic rules out product branding. */}
      <p className="rail__name">OnboardAI</p>

      <section aria-labelledby="rail-quick" className="rail__group">
        <h2 className="section-label rail__group-title" id="rail-quick">
          Quick actions
        </h2>
        <QuickAction
          accent={quickAction.accent}
          label={quickAction.label}
          onClick={() => navigate(quickAction.path)}
        />
      </section>

      <nav aria-labelledby="rail-nav" className="rail__group">
        <h2 className="section-label rail__group-title" id="rail-nav">
          Navigation
        </h2>
        <ul className="rail__links" role="list">
          {routes.map((route) => (
            <li key={route.path}>
              <NavLink
                className={({ isActive }) =>
                  cx('rail__link', accentClass(route.accent), isActive && 'rail__link--active')
                }
                to={route.path}
              >
                <route.icon aria-hidden="true" className="rail__icon" />
                {/*
                  The label is its own element so the icons-only width can
                  clip it without taking it out of the accessibility tree.
                  It is what gives each link its accessible name at every
                  width.
                */}
                <span className="rail__label">{route.title}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>

      <div className="rail__user">
        <UserRound aria-hidden="true" className="rail__avatar" />
        <div className="rail__who">
          <p className="rail__full-name">{session.fullName}</p>
          <p className="rail__role">{ROLE_LABELS[session.role]}</p>
        </div>
        <Button
          aria-label="Sign out"
          icon={<LogOut />}
          onClick={() => {
            signOut()
            navigate(LOGIN_PATH, { replace: true })
          }}
          size="sm"
          variant="ghost"
        />
      </div>
    </div>
  )
}
