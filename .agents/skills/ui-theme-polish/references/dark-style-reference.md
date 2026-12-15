# Dark-mode style reference (observed from the owner's screenshot)

This is a description of the dark theme as seen in one screenshot of the home page, to anchor what "the identity we are preserving" looks like. It was read by eye, not from code. **Always confirm exact values (hex, font names, radii) in the codebase and prefer those.** If the app in front of you clearly differs from this description, trust the app.

## Overall feel
Technical, calm, product-dashboard feel. Near-black canvas, one warm amber/orange accent, lots of breathing room, content organized into bordered panels. Not glossy: almost no shadows or gradients, depth comes from thin borders and slightly lighter surfaces.

## Observed traits

- **Canvas and surfaces:** near-black page background; panels/cards a hair lighter with a 1px low-contrast border and a medium radius (~8–12px).
- **Accent:** warm amber/orange. Used for the primary button fill (dark label on it), the active nav underline, small eyebrow labels above headings, step numbers (01/02/03), and the "Record" badge.
- **Typography:** wide-set geometric grotesk for headings (large, bold, tight), a clean sans for body and UI. Headline is large and light gray rather than pure white; body copy is a softer gray.
- **Header:** logo left, text nav with the active item shown as a lighter pill plus an amber underline; right side has small pill-shaped controls (plan badge, language select, theme toggle, user menu) with subtle borders.
- **Announcement strip** under the header: slightly different dark tone, small dim-amber text.
- **Hero:** left-aligned eyebrow, big headline, supporting paragraph, one primary amber button, a thin divider, then three stats (value in bold, caption muted).
- **Info panel (right):** a titled panel with a header row and a short list of rows, each row = title + muted description on the left, a colored status pill and a value on the right. A green "Always-on 24/7" text in the panel header.
- **Status pills:** small, rounded, tinted background with colored text. Four hues are in use: red ("Auto"), amber ("Record"), cyan ("Watch"), green ("MP4").
- **Section below the hero:** "How it works" with a muted subtitle and three equal bordered cards, each with an amber step number, bold title, muted description.

## What must carry over to light mode
- Same amber identity and the same four status hues.
- Same layout, spacing, radius, type scale, and component anatomy.
- Same quiet character: thin borders, restrained shadow, no new decoration.

## What has to be rebuilt for light mode
- Hierarchy via page tint + white surfaces + soft shadow (instead of lightness steps).
- Accent as text/links/step numbers in a darker amber shade (bright amber fails on white).
- Status pills as pale tint + dark text.
- Borders in neutral gray, not white alpha.
- Logo/wordmark variant that reads on light backgrounds.
- Header pills, banner strip and divider lines re-tuned so they are visible but quiet.
