/**
 * No measurement is written into a shipped stylesheet (ON-64, ON-65).
 *
 * The sibling of the colour rule next door. A `padding: 14px` typed into a
 * component looks right on the screen of whoever typed it, survives
 * review, and then quietly does not move when the spacing scale does — so
 * the interface drifts out of alignment one component at a time.
 *
 * Ratios are not measurements and are allowed: percentages, `1fr`,
 * `aspect-ratio: 1`, a `brightness()` multiplier, an angle. What is banned
 * is an absolute or font-relative length. Anything a component genuinely
 * needs gets a token in `tokens.css`, which is where the token gallery can
 * see it and where the whole interface can change it at once.
 *
 * The rule covers the shared library and the application shell — the two
 * places whose stylesheets ship. The development galleries under `dev/`
 * are scaffolding that never reaches a user and do set their own reading
 * widths; the interface everyone else is built from does not get that
 * latitude.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { SRC_DIR } from '../test/paths'

/** The directories whose stylesheets ship. */
const SCANNED_DIRS = ['components', 'shell']

/**
 * A number followed by a length unit.
 *
 * The leading guard keeps it off the tail of an identifier, so
 * `--space-1in-use` or a class like `.oa-card--2px` would not be read as a
 * length. Angles (`deg`, `turn`, `rad`) and time (`ms`, `s`) are absent on
 * purpose: neither is a size, and both are already tokens where they
 * matter.
 */
const LENGTH =
  /(?<![\w-])\d*\.?\d+(px|rem|em|ch|ex|vh|vw|dvh|dvw|svh|svw|lvh|lvw|vmin|vmax|pt|pc|cm|mm|in|q)\b/gi

/**
 * The whole viewport is not a size anybody chose.
 *
 * A shell that fills the screen has to say so somehow, and `--full-height:
 * 100dvh` would be a token that means "the screen" - a name for something
 * that already has one. Any other fraction of the viewport is a design
 * value and gets no exemption: `80vh` for a panel is a decision, `100dvh`
 * is a fact about the window.
 */
const FULL_VIEWPORT = /^100(vh|vw|dvh|dvw|svh|svw|lvh|lvw)$/i

/** CSS comments, which may legitimately quote a pixel value. */
const COMMENTS = /\/\*[\s\S]*?\*\//g

/**
 * A media query's condition: everything from `@media` to the `{` that
 * opens its block (ON-67).
 *
 * This is the one place a length is not a design value a token could own.
 * A breakpoint is a *condition* - "is the window at least this wide" -
 * and CSS does not allow a custom property in a media feature's value:
 * `@media (min-width: var(--bp-tablet))` is invalid and silently never
 * matches, so the rule below cannot be satisfied by tokenising it. There
 * is no PostCSS plugin in this build either, so `@custom-media` is not
 * available.
 *
 * The exemption is the condition and nothing else. The `[^{]*` stops at
 * the brace, so the declarations inside the block are still scanned - a
 * `padding: 14px` written under a breakpoint is as much of an offence as
 * one written outside it, and the tests below prove that.
 */
const MEDIA_CONDITION = /@media[^{]*/g

/** Every shipped stylesheet, as a path relative to `src/`. */
function stylesheets(): string[] {
  return SCANNED_DIRS.flatMap((dir) =>
    readdirSync(join(SRC_DIR, dir), { encoding: 'utf8' })
      .filter((entry) => entry.endsWith('.css'))
      .map((entry) => `${dir}/${entry}`),
  )
}

/**
 * The lengths in a stylesheet that a token should have owned.
 *
 * The scan and the exemption tests both go through here on purpose. When
 * they were separate, the test that proved the viewport exemption was
 * narrow could pass while the scan applied something else entirely - so
 * the proof was about a copy of the rule rather than the rule.
 */
function measurements(css: string): string[] {
  const scanned = css.replace(COMMENTS, '').replace(MEDIA_CONDITION, '@media')

  return (scanned.match(LENGTH) ?? []).filter((length) => !FULL_VIEWPORT.test(length))
}

function declarations(file: string): string {
  return readFileSync(join(SRC_DIR, file), 'utf8')
}

describe('shipped stylesheets', () => {
  it('are there to be scanned', () => {
    // Without this, a broken walk passes everything below by scanning
    // nothing, which is the usual way a rule like this stops working.
    const files = stylesheets()

    expect(files.length).toBeGreaterThan(10)
    expect(files).toContain('components/Button.css')
    expect(files).toContain('components/accents.css')
    expect(files).toContain('shell/AppShell.css')
  })

  it('contain no measurement', () => {
    const offences: string[] = []

    for (const file of stylesheets()) {
      const found = measurements(declarations(file))
      if (found.length > 0) {
        offences.push(`${file}: ${[...new Set(found)].join(', ')}`)
      }
    }

    expect(
      offences,
      'add a token to styles/tokens.css and refer to the custom property instead',
    ).toEqual([])
  })

  it('is a scan that would notice one', () => {
    // The inverse check. tokens.css is where lengths belong, so if the
    // pattern finds nothing there it is matching nothing anywhere and the
    // assertion above is empty.
    const tokens = readFileSync(join(SRC_DIR, 'styles', 'tokens.css'), 'utf8').replace(
      COMMENTS,
      '',
    )

    expect(tokens.match(LENGTH)?.length ?? 0).toBeGreaterThan(10)
  })

  it('exempts the whole viewport and nothing smaller', () => {
    // The exemption is narrow on purpose. Without this, widening it later
    // to "any viewport unit" would go unnoticed and let a chosen fraction
    // of the screen into a stylesheet.
    expect(measurements('height: 100dvh;')).toEqual([])
    expect(measurements('height: 100vh;')).toEqual([])
    expect(measurements('max-height: 80vh;')).toEqual(['80vh'])
    expect(measurements('width: 50vw;')).toEqual(['50vw'])
  })

  it('exempts a breakpoint, because no token can express one', () => {
    // ON-67. The shell has to say "at least 1024px wide" somewhere, and a
    // custom property is not allowed in a media feature's value.
    expect(measurements('@media (width >= 1024px) { .rail { gap: 0; } }')).toEqual([])
    expect(measurements('@media (min-width: 640px) { .rail { gap: 0; } }')).toEqual([])
    expect(measurements('@media (640px <= width < 1024px) { .rail { gap: 0; } }')).toEqual(
      [],
    )
  })

  it('exempts the condition and nothing inside the block', () => {
    // The half of the exemption that keeps it narrow, and the half a
    // blanket `@media` ignore would have lost. A measurement written
    // under a breakpoint is the same offence as one written above it -
    // in fact it is the likelier one, since "just for phones" is how a
    // stray pixel value gets talked into a stylesheet.
    expect(measurements('@media (width < 640px) { .rail { padding: 14px; } }')).toEqual([
      '14px',
    ])

    // The brace ends the exemption, so a length on the same line as the
    // condition is still caught.
    expect(measurements('@media (width < 640px) { .rail { inset-inline-start: 2rem; } }')).toEqual(
      ['2rem'],
    )

    // And so is one after the block closes.
    expect(
      measurements('@media (width < 640px) { .a { gap: 0; } } .b { gap: 3px; }'),
    ).toEqual(['3px'])

    // A declaration outside any media query is untouched by the change.
    expect(measurements('.rail { width: 1024px; }')).toEqual(['1024px'])

    // `@supports` and `@container` get no exemption: neither needs one,
    // and a length in a container query is a design value like any other.
    expect(measurements('@container (width > 30rem) { .a { gap: 0; } }')).toEqual(['30rem'])
  })

  it('are each imported by the module they belong to', () => {
    // A stylesheet nobody imports is dead weight that still passes every
    // other test in this file.
    const orphans = stylesheets().filter((file) => {
      const [dir, name] = file.split('/')
      const base = name.replace(/\.css$/, '')

      return ![`${base}.tsx`, `${base}.ts`].some((candidate) => {
        try {
          return readFileSync(join(SRC_DIR, dir, candidate), 'utf8').includes(`./${name}`)
        } catch {
          return false
        }
      })
    })

    expect(orphans, 'these stylesheets are not imported by their module').toEqual([])
  })
})
