# Light-mode playbook: deriving light from dark

Read this in step 5 (implement) of SKILL.md, or earlier if you are unsure how to translate a dark-mode decision. Contents:

1. Why "just invert" fails
2. Semantic token set
3. Role-by-role translation
4. Worked example (illustrative values, verified with `scripts/contrast.py`)
5. Component recipes
6. Wiring it into common stacks
7. Theme switching quality

---

## 1. Why "just invert" fails

Dark UIs communicate depth with **lightness** (higher surface = lighter) and often use translucent white for borders, hovers and overlays. Light UIs communicate depth with **shadow, border and surface tint**. A literal inversion produces what the user is complaining about: flat, low-contrast, no hierarchy, borders that vanish, accent text that is unreadable.

So translate **roles**, not values. Keep the brand identity (hue family, accent, type, radius, density, tone) and rebuild the contrast mechanics for a light canvas.

## 2. Semantic token set

Components should consume roles, never raw colors. A compact set that covers most apps (rename to match the codebase's existing convention if it already has tokens):

| Group | Tokens |
|---|---|
| Surfaces | `bg-page`, `bg-surface` (cards/panels), `bg-raised` (popovers/menus), `bg-subtle` (hover rows, table stripes, inputs-on-surface), `bg-overlay` (modal scrim) |
| Text | `text-primary`, `text-secondary`, `text-muted`, `text-on-accent`, `text-accent` (accent used *as text/link*) |
| Borders | `border-subtle` (decorative dividers), `border-default`, `border-strong` (input/control boundaries) |
| Accent | `accent` (fills), `accent-hover`, `accent-active`, `accent-soft` (tinted background), `focus-ring` |
| Status | for each of `success`, `warning`, `danger`, `info`: `*-bg` (tint), `*-text`, `*-border`, `*-solid` |
| Effects | `shadow-sm`, `shadow-md`, `shadow-lg`, `glow` (may be `none` in light) |

Two accent roles (`accent` for fills, `text-accent` for text) are the single most important idea here: a bright accent that glows on near-black is usually under 3:1 on white.

## 3. Role-by-role translation

**Surfaces.** Page background is a slightly tinted off-white (same hue family as the dark neutrals, very low chroma), cards are pure or near-white. That 1–3% lightness gap between page and card, plus a hairline border and a soft shadow, is what creates hierarchy. All-white-on-white is the most common "no UI/UX" smell.

**Text.** Primary text is near-black tinted toward the dark theme's hue, not `#000`. Secondary and muted text must still reach **4.5:1** on the surface they sit on; muted gray at 3:1 is the usual failure. Disabled text is exempt, but keep it distinguishable.

**Borders.** Dark: `rgba(255,255,255,.06–.12)`. Light: a neutral 200-ish gray or `rgba(0,0,0,.08–.12)`. Interactive control boundaries (inputs, checkboxes, outlined buttons) need **3:1** against their surroundings, so use `border-strong`. Purely decorative dividers can stay subtle.

**Accent.** Keep the brand hue. Fills (primary button, active tab indicator, toggles) keep the bright accent; choose label color by contrast (`text-on-accent`, often near-black on amber/yellow/orange, white on deep blue/red). For accent **as text, links, icons-with-meaning, focus rings** derive a darker shade of the same hue until it hits 4.5:1:

```bash
python scripts/contrast.py shade "#F5A442" "#FFFFFF" --target 4.5
```

**Status colors / badges.** Dark mode often shows saturated text on a translucent tint. In light mode use a pale tint background (≈8–15% of the hue), a dark shade of the hue for text (4.5:1 against the tint), and optionally a 1px border one step darker than the tint. Keep the same four hues the dark UI already uses so the semantics do not change.

**Shadows and glow.** Dark UIs mostly have none, or colored glows. Light needs soft, low-opacity, slightly blurred shadows (two layers look best: a tight one for contact, a wide one for lift). Replace accent glows with either nothing or a very faint accent-tinted shadow. Do not add shadows to dark mode.

**Gradients and hero treatments.** Gradient text must stay legible at its lightest stop. Background radial glows become very low-opacity tints (≤8%) or disappear. If the hero uses an image or video, check text over it in both themes.

**Logos, icons, illustrations.** Assets drawn for a dark background (light strokes, white wordmark) need a light-mode variant or a dark plate. Do not `filter: invert()` a brand mark. Use `currentColor` for monochrome icons.

**Overlays.** Scrim in light mode is dark with 35–50% opacity; keep backdrop blur if the dark theme has it.

**Focus.** A 2px ring with a 2px offset, using `focus-ring` that has ≥3:1 against both the element and the surface behind it. Use `:focus-visible`, never remove outlines without a replacement.

**Everything else that carries color:** scrollbars, text selection, code blocks and syntax themes, table stripes, chart series and gridlines, skeleton loaders, tooltips, toasts, form autofill, `color-scheme`, `<meta name="theme-color">`, favicon, and any `box-shadow`/`border` written in white alpha.

## 4. Worked example (illustrative only)

Derived from a near-black UI with an amber accent and red/amber/cyan/green status chips. **Do not copy these numbers. Sample the real dark tokens from the codebase and derive from those.** Ratios below were checked with `scripts/contrast.py`.

| Role | Light value | Check |
|---|---|---|
| `bg-page` | `#F4F4F6` | |
| `bg-surface` | `#FFFFFF` | |
| `bg-subtle` | `#EDEDF0` | |
| `border-subtle` | `#E0E0E6` | decorative, no ratio needed |
| `border-strong` | `#8E8E9A` | 3.24:1 on white (control boundary ≥3) |
| `text-primary` | `#14141A` | 18.35:1 on white |
| `text-secondary` | `#4A4A55` | 8.74:1 on white |
| `text-muted` | `#6B6B76` | 4.79:1 on `bg-page`, 5.26:1 on white |
| `accent` (fill) | `#F5A442` | keep brand amber |
| `text-on-accent` | `#1A1206` | 9.07:1 on the accent |
| `text-accent` | `#A06201` | 4.95:1 on white, 4.51:1 on `bg-page` |
| danger chip | bg `#FDECEA` / text `#B42318` | 5.75:1 |
| warning chip | bg `#FEF3E2` / text `#8A4B00` | 6.20:1 |
| info chip | bg `#E0F4FD` / text `#05668D` | 5.63:1 |
| success chip | bg `#E4F7EC` / text `#0B6B3A` | 5.92:1 |

Note the accent as text lands at 4.51:1 on `bg-page`, only just passing. When text sits on the tinted page background, either nudge it darker or place it on `bg-surface`.

## 5. Component recipes

- **Primary button:** `accent` fill, `text-on-accent` label, hover one step darker (not lighter), visible focus ring, subtle shadow-sm in light only.
- **Secondary/outline button:** `bg-surface`, `border-strong`, `text-primary`; hover `bg-subtle`.
- **Input:** `bg-surface` on a `bg-page` form, `border-strong`, placeholder at `text-muted` (still ≥4.5:1 or clearly secondary to typed text), focus = accent border + ring.
- **Card:** `bg-surface`, `border-subtle`, `shadow-sm`; hover only if clickable.
- **Nav / header:** if translucent with blur in dark, use `bg-surface` at ~80% with the same blur in light, plus a bottom border. Active item needs more than a color change (underline, pill, weight).
- **Table:** header `bg-subtle` with `text-secondary`, row dividers `border-subtle`, hover `bg-subtle`.
- **Status badge:** see section 3.
- **Code / mono blocks:** `bg-subtle`, `border-subtle`, switch the syntax theme with the app theme.
- **Charts:** per-theme series palette, gridlines at `border-subtle`, axis labels at `text-muted`.

## 6. Wiring into common stacks

Detect the existing mechanism first and **extend it**; do not introduce a second one.

- **Plain CSS / SCSS:** custom properties on `:root` (light) and the dark selector the app already uses (`[data-theme="dark"]`, `.dark`, or `@media (prefers-color-scheme: dark)`). Add `color-scheme: light` / `dark` to each block.
- **Tailwind:** point `theme.extend.colors` at CSS variables (`'surface': 'rgb(var(--bg-surface) / <alpha-value>)'`), then use `bg-surface`, `text-primary`. This removes the need for `dark:` on every element. If the codebase already uses many `dark:` pairs and they work, leave those alone and only fix the ones that are wrong.
- **MUI / Chakra / Mantine / Ant:** edit the light theme object's palette and component overrides; leave the dark theme object alone.
- **CSS-in-JS (styled-components, emotion):** put values in the theme object and replace literals with `theme.*`.
- **shadcn/ui:** the tokens already exist as CSS variables in `globals.css` (`--background`, `--card`, `--muted-foreground`, ...). Fix the `:root` block, keep `.dark`.

## 7. Theme switching quality

Check these once, fix only what is broken:

- Default follows `prefers-color-scheme` when the user has not chosen; the choice persists.
- No flash of the wrong theme on load (set the theme attribute with a tiny inline script in `<head>` before first paint).
- Transitions limited to `background-color, border-color, color, fill, stroke` and not applied on initial load.
- `color-scheme` set so native controls, scrollbars and autofill match.
- Toggle has an accessible name and exposes its state.
