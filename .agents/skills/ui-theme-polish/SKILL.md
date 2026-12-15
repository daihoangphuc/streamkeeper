---
name: ui-theme-polish
description: Surgical frontend polish for an existing app. Treats the current dark mode as the design source of truth and brings light mode (and weak UI/UX) up to the same quality, without rewriting parts that already work. Use whenever the user asks to refactor, redesign, beautify, restyle or clean up a frontend, UI or UX; fix an ugly, flat or low-contrast light mode; make light and dark themes match; fix color contrast; move hard-coded colors into design tokens; or says things like "FE xấu", "light mode xấu", "làm đẹp giao diện", "chỉnh UI/UX", "đồng bộ light/dark", "refactor FE" - even if they never say "theme" or "skill".
---

# UI Theme Polish

Upgrade an existing frontend so that **light mode looks as deliberate as dark mode**, and fix real UI/UX problems on the way, while leaving everything that already works exactly as it is.

The owner likes the dark theme and considers light mode ugly with no UX thought behind it. They explicitly do **not** want a full rewrite: "if it's already fine, don't touch it". Treat that as the core requirement. A small, well-explained diff that fixes what is broken is worth more to them than an ambitious redesign they now have to review and re-test.

## Ground rules (and why)

1. **Dark mode is the reference.** Its palette, accent, type, radius, density and tone define the product's identity. Light mode is derived from it. Only change dark values for a concrete bug (e.g. contrast failure, broken state), because the owner already approves of how dark looks.
2. **Triage before touching anything.** Label each finding KEEP, FIX or OPTIONAL (rubric in `references/audit-checklist.md`). Do FIX items; list OPTIONAL ones in the report. This keeps the diff reviewable.
3. **Change the highest layer that solves the problem:** design tokens first, then shared primitives (button, input, card, badge, nav), then individual pages. One token edit that repairs forty usages is better than forty edits, and it keeps the two themes from drifting apart again.
4. **Visual layer only.** Do not change behavior, routing, data fetching, state, API calls, or user-facing copy (except an obvious typo or broken string). Mixing visual and logic changes makes regressions hard to find.
5. **Follow the codebase.** Use its existing stack, naming, file layout and theme mechanism. Do not add a UI library, CSS framework or font unless the user asks. Code comments follow whatever language the codebase already uses.
6. **Talk to the user in their language** (Vietnamese if they write Vietnamese).

## Workflow

### Step 1: Recon (understand before editing)

Find out, and write down in two or three lines:
- Framework and build tool (React/Next/Vue/Svelte/plain, Vite/Webpack...).
- Styling approach (Tailwind, CSS modules, SCSS, CSS-in-JS, component library such as MUI/shadcn/Chakra/Ant).
- **How themes are switched** (class `dark`, `data-theme`, `prefers-color-scheme`, a theme object) and where light and dark values are defined.
- Existing tokens or variables, and whether components use them.
- How to run the app, build, lint and tests.

Do not guess the theme mechanism; open the config, the root layout and the theme toggle component.

### Step 2: Capture the dark-mode "design DNA"

From screenshots the user supplied, or by running the app and capturing dark mode yourself, extract and record: background and surface colors, border treatment, text levels, accent and status colors, font families and scale, radius, spacing rhythm, shadow usage, and component anatomy. Prefer exact values read from code over eyeballing.

If `references/dark-style-reference.md` matches the app, use it as a sanity check for the overall character. It was read from a screenshot, so code always wins.

The point of this step is to avoid inventing a new look. Everything you do in light mode should look like it came from the same designer.

### Step 3: Audit

1. Run `python scripts/find_hardcoded_colors.py <src_dir> --ignore <token files>` to find hard-coded and theme-unaware colors. White-alpha borders and `bg-white/10` style values are the usual reason light mode looks flat.
2. Capture **before** screenshots in both themes, desktop (about 1440px) and mobile (about 390px), for the main pages. Use Playwright or the browser tooling available. If you cannot run the app, audit from code and say so.
3. Walk `references/audit-checklist.md` and check contrast with `python scripts/contrast.py ratio <fg> <bg>`.
4. Produce the **triage table** (format at the end of the checklist). Keep it short; skip anything that passes.

### Step 4: Plan and checkpoint

Summarize the plan to the user in a few lines: token changes, primitives to touch, pages affected, and anything OPTIONAL you are *not* doing.

Proceed without waiting if the plan is token/primitive-level and small. Pause for confirmation when the plan touches more than roughly 15 files, changes page layout or structure, or requires new assets (such as a light logo variant) that the user must supply.

### Step 5: Implement in layers

Read `references/light-mode-playbook.md` first. It explains how to translate dark-mode roles into light mode (surface hierarchy, borders, accent-as-text, status chips, shadows, gradients, logos).

Order of work:
1. **Tokens.** Introduce or complete semantic tokens (surfaces, text, borders, accent, status, shadows). Give light-mode values that follow the playbook. Leave dark values untouched.
2. **Primitives.** Replace hard-coded colors in shared components with tokens. Add any missing states (hover, focus-visible, disabled, error, empty, loading).
3. **Pages.** Fix only what remains wrong after layers 1 and 2.
4. **Theme-switch quality**, only if broken: persistence, flash on load, `color-scheme`.

Keep commits or logical groups small enough that each can be reviewed on its own.

### Step 6: Verify

- Build, lint and run existing tests. Do not leave new warnings behind.
- Capture **after** screenshots with the same pages, viewports and themes as before.
- **Dark-mode regression check:** dark screenshots should be unchanged, or differ only where a documented bug was fixed. If dark changed unintentionally, fix that first.
- Re-run `find_hardcoded_colors.py` and compare; verify key pairs with `contrast.py`.
- Look at the after screenshots critically (as a designer would): is the hierarchy clear, is anything flat, cramped, washed out or inconsistent with dark? Fix and recapture once or twice at most.

### Step 7: Report

Reply concisely, in the user's language:

```
## Summary
One or two sentences on what changed and why light mode now works.

## Changed
- Tokens: ...
- Components: ...
- Pages: ...

## Deliberately left alone
- ... (already good / matches dark identity)

## Optional ideas (not done)
- ...

## Verification
- Build/lint/tests: ...
- Contrast: key pairs and ratios
- Screenshots: before/after paths, both themes, desktop and mobile
- Dark-mode regression: none / list
```

Do not pad the report. If a section is empty, omit it.

## Principles for judgment calls

- **Restraint over flourish.** Do not add decoration, gradients, animations or new sections the dark mode does not have. Quality here means clarity, contrast, hierarchy and consistency.
- **Depth is mechanism-specific.** Dark uses lightness steps and translucent borders; light needs tinted page background, white surfaces, neutral borders and soft shadows. Do not invert colors.
- **One accent, two jobs.** The bright accent is for fills; a darker shade of the same hue is for text, links and focus. This alone fixes most "ugly accent on white" cases.
- **Accessibility is the floor, not a feature:** 4.5:1 for text, 3:1 for control boundaries and focus rings, visible keyboard focus, reduced motion respected.
- **If something looks fine in both themes, leave it.** Say so in the report; the user values knowing what you did not touch.

## Bundled resources

- `references/light-mode-playbook.md`: token set, role-by-role dark-to-light translation, worked example, component recipes, stack-specific wiring, theme-switching checks. Read before step 5.
- `references/audit-checklist.md`: KEEP/FIX/OPTIONAL rubric, what counts as objectively broken, area-by-area checklist, triage table format. Read in step 3.
- `references/dark-style-reference.md`: observed description of the owner's dark theme. Read in step 2.
- `scripts/find_hardcoded_colors.py`: lists hard-coded colors, white-alpha values, raw Tailwind palette classes and `dark:` sprawl per file.
- `scripts/contrast.py`: WCAG ratio checker and `shade` command that derives an accessible text shade of a brand color.
