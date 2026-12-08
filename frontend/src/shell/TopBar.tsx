/**
 * The top bar (ON-65): which page this is, and who is looking at it - plus
 * the way into the navigation on a phone (ON-67).
 */
import type { RefObject } from 'react'

import { ROLE_LABELS } from '../session/roles'
import { useSession } from '../session/SessionContext'
import './TopBar.css'

export const MENU_BUTTON_LABEL = 'Menu'

export interface TopBarProps {
  title: string
  /** The id of the rail, which the menu button opens. */
  menuId: string
  menuOpen: boolean
  onOpenMenu: () => void
  /**
   * Held by the shell, which hands focus back to this button when the
   * slide-over closes.
   */
  menuButtonRef: RefObject<HTMLButtonElement | null>
}

export default function TopBar({
  title,
  menuId,
  menuOpen,
  onOpenMenu,
  menuButtonRef,
}: TopBarProps) {
  const { session } = useSession()

  return (
    <header className="topbar">
      {/*
        A plain `<button>` rather than the shared `Button`, for one
        reason: the shell needs a ref to it to hand focus back when the
        menu closes, and `ButtonProps` is built on `ButtonHTMLAttributes`,
        which does not carry `ref`. Styling it here is a dozen lines of
        tokens; widening a component another lane owns is not this
        ticket's to do.

        Its label is the visible word rather than a hamburger. The icon
        set has no menu glyph, and adding one means editing
        `components/icons.ts`, which this ticket does not own - a visible
        "Menu" is the honest version of that constraint and needs no
        `aria-label` to be announced correctly.

        Hidden above 640px by the stylesheet, which is also what keeps it
        out of the tab order at the two widths where the rail is already
        on screen.
      */}
      <button
        aria-controls={menuId}
        aria-expanded={menuOpen}
        className="topbar__menu"
        onClick={onOpenMenu}
        ref={menuButtonRef}
        type="button"
      >
        {MENU_BUTTON_LABEL}
      </button>

      <h1 className="topbar__title">{title}</h1>
      {session !== null && (
        <p className="topbar__chip">
          {/* The chip reads as a bare "HR administrator" otherwise, which
              is a fact with no subject. */}
          <span className="visually-hidden">Signed in as </span>
          {ROLE_LABELS[session.role]}
        </p>
      )}
    </header>
  )
}
