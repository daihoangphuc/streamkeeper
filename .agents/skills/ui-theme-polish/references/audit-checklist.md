# Audit checklist and triage rubric

Use this in step 3 (audit). The goal is a short, honest list of what is actually wrong, not a list of everything that could be different. If an item passes, write nothing about it.

## Triage rubric

Label every finding with exactly one verdict.

| Verdict | Use when | Action |
|---|---|---|
| **KEEP** | Works, is consistent with the dark-mode identity, and has no accessibility failure | Do not touch. Do not even reformat the file. |
| **FIX** | Objectively broken: fails contrast, unreadable or invisible element, hard-coded color that breaks one theme, missing state, layout overflow, inconsistent with the rest of the app | Fix it, at the highest layer that solves it (token, then primitive, then page) |
| **OPTIONAL** | Taste or larger-scope improvement: restructure a section, new illustration, new component, copy change | List in the report with a one-line rationale; do not do it unless asked |

Tie-breaker: when unsure between FIX and KEEP, choose KEEP. When unsure between FIX and OPTIONAL, choose OPTIONAL. The user asked for a targeted job; surprise diffs cost more trust than a missed nitpick.

## What counts as "objectively broken"

- Text below 4.5:1 (normal) or 3:1 (large ≥24px, or ≥18.66px bold); meaningful icons, input borders, focus rings below 3:1.
- Elements that depend on white-alpha, dark-only shadows or glows and disappear on light.
- Two surfaces that are indistinguishable (card = page background with no border or shadow).
- Interactive element without a hover, focus-visible, active or disabled state.
- Status information conveyed only by color.
- Horizontal scroll, clipped or overlapping content at 390px width.
- Same component rendered with different radius, padding or type size in different places without a reason.
- Theme toggle that does not persist, flashes on load, or leaves some components stuck in the other theme.

## Checklist by area

Walk through each page in **both themes**, at **1440px and 390px** wide.

**Hierarchy and layout**
- One clear primary action per view; secondary actions visibly quieter.
- Consistent spacing scale (4/8px multiples); related things closer together than unrelated things.
- Content width and alignment consistent across pages; no accidental centering/left mix.
- Empty areas are intentional, not leftover.

**Typography**
- A small, consistent type scale; heading levels visibly distinct.
- Body line length roughly 45–80 characters; line height 1.4–1.7.
- Muted text is still readable (see contrast).
- Font weights do real work (title vs label vs body), not decoration.

**Color and contrast**
- Run `scripts/find_hardcoded_colors.py` and review the top files.
- Check text/background pairs with `scripts/contrast.py ratio`.
- Accent used as text passes 4.5:1 in light mode (use a darker accent-text shade).
- Status colors keep the same meaning in both themes.

**Components and states**
- Buttons, inputs, selects, toggles, tabs, tables, badges, cards, modals, menus, toasts: each has default, hover, focus-visible, active, disabled; inputs also error and success.
- Loading, empty and error states exist for lists and data views and are styled in both themes.
- Icons are aligned to text baseline and scale with font size.

**Responsive**
- Nav collapses sensibly; tap targets ≥44px on touch.
- Tables and code scroll inside their own container.
- No fixed widths that break at 390px.

**Accessibility floor**
- Visible keyboard focus everywhere; logical tab order.
- Images/icons that carry meaning have labels; decorative ones are hidden from assistive tech.
- `prefers-reduced-motion` respected for non-essential animation.

**Motion**
- Motion answers an action or draws attention once; no gratuitous entrance animation on every section.

**Theme switching**
- See the end of `light-mode-playbook.md`.

## Triage table format

Keep it compact and group by area. Example rows:

| Area | Finding | Verdict | Plan |
|---|---|---|---|
| Tokens | Light `--text-muted` is 3.1:1 on card | FIX | Darken token to `#6B6B76` |
| Header | Dark header looks good, light header has no bottom border | FIX | Add `border-subtle` token to header |
| Cards | Light cards flat against page | FIX | Page bg tint + `shadow-sm` token |
| Hero | Gradient headline in dark | KEEP | Untouched |
| Pricing | Could use comparison table | OPTIONAL | Mention in report |
