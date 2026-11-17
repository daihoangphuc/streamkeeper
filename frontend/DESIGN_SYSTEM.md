# StreamKeeper — Design System Standardization

Applied with the `frontend-design` skill. This document is the single source of truth for the
visual language of the whole console. Every route inherits it through the tokens in
`src/styles.css` and the shared primitives in `src/components/ui` — do not hard-code colours or
fonts inside route files.

## 1. Subject, audience, job

- **Subject:** a live-broadcast recording control room. StreamKeeper watches creators on TikTok,
  Twitch, YouTube and Kick, records every livestream, and archives the result.
- **Audience:** broadcast operators and engineers. They read dense status information at a glance
  and act on it.
- **Primary job:** at-a-glance signal monitoring plus recording control.

The interface is a **signal desk**: calm instrument surfaces, with colour reserved for tally and
health. That framing drives every decision below.

## 2. Design plan (tokens)

### Colour — "broadcast graphite"

A cool graphite base with a controlled set of _semantic signal_ colours borrowed from real
broadcast hardware (tally lights). The brand amber `#f0a14a` and tally red `#e54c2a` come from the
product logo, so they are brand assets rather than generic accents.

| Token          | Role                      | Dark value (oklch) |
| -------------- | ------------------------- | ------------------ |
| `--background` | app canvas                | `0.135 0.012 255`  |
| `--surface`    | panel                     | `0.175 0.014 255`  |
| `--surface-2`  | inset / raised            | `0.215 0.016 255`  |
| `--border`     | hairline                  | `0.27 0.015 255`   |
| `--foreground` | primary text              | `0.94 0.006 255`   |
| `--primary`    | main action (tally amber) | `0.79 0.14 68`     |
| `--live`       | LIVE tally red            | `0.63 0.22 27`     |
| `--record`     | REC amber                 | `0.79 0.15 70`     |
| `--signal`     | data / telemetry cyan     | `0.76 0.13 220`    |
| `--success`    | healthy green             | `0.73 0.15 155`    |
| `--warn`       | degraded amber            | `0.80 0.14 92`     |

Signal colours are **only** used for status. Nothing decorative uses red/amber/cyan/green.

### Type — deliberate, non-default

- **Display** — `Chakra Petch`: headings, KPI values, the wordmark. Squared, technical, reads like
  equipment labelling.
- **Body / UI** — `IBM Plex Sans`: all interface copy.
- **Data** — `IBM Plex Mono`: timecodes, IDs, endpoints, counts, table data. Tabular figures.

A clear scale is defined through the `page-header-*`, `section-*`, `metric-*` utilities. Default
body line length stays under 80 characters where prose appears (guides, settings hints).

### Layout — instrument panels, not cards

- Left-aligned, dense, grid-based. Control rooms are read, not browsed.
- Panels are **flat** with a single hairline border; no blanket drop shadows, no identical rounded
  card kit. Radius expresses hierarchy: `4px` controls → `6px` inputs → `8px` panels → `12px`
  dialogs.
- Hairline dividers and section eyebrows encode structure (they are information, not decoration).
- One memorable element: the live signal strip on the overview. Everything around it stays quiet.

### Principles

1. Status is the hero — signal colours are reserved strictly for status.
2. Calm surfaces, loud signals — graphite recedes so tally colours pop.
3. Hierarchy through weight, size and spacing, not decoration.
4. Typography as instrumentation — mono for data, tabular figures, deliberate scale.
5. Radii express hierarchy, never a single value on everything.
6. Restraint — cut decoration that does not serve the brief.

## 3. Review against the generic defaults

Worked through the skill's list of AI-generated tells and revised the plan where it collided:

| Default tell                                                                       | How this plan avoids it                                                                                               |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Warm cream + serif + terracotta                                                    | Cool graphite + technical sans; terracotta never used.                                                                |
| Near-black + single acid accent                                                    | Multi-signal tally system (red/amber/cyan/green) rooted in broadcast hardware; brand amber is the only action colour. |
| Broadsheet hairlines / zero radius                                                 | Hairlines used for structure, but a deliberate radius hierarchy is kept.                                              |
| SaaS card kit (uniform rounded cards + soft grey shadow)                           | Flat panels, no blanket shadows, radius hierarchy by hierarchy.                                                       |
| ALL-CAPS eyebrows, middle dots, `WORD — fragment`, mono micro-labels, trailing `→` | Eyebrows are sentence case; middle-dot meta strings removed; mono reserved for real data; no decorative arrows.       |

## 4. Implementation surface

- `index.html` — loads the three typefaces, sets theme colour.
- `src/styles.css` — palettes, font tokens, radius scale, refined utilities, focus + reduced motion.
- `src/components/ui/*` — shared primitives inherit the system.
- `src/components/app-shell.tsx` — sidebar rail + topbar.
- `src/components/overview/*`, `src/routes/index.tsx` — overview hero + plain-language eyebrows.

All 14 routes inherit the system automatically because they consume these tokens and utilities.

## 5. Verification

Run from `frontend/`:

```sh
npm run typecheck   # pass
npm run lint        # 0 errors / 0 warnings
npm run build       # pass (2322 modules, ~2s)
```

Rendered-DOM checks on `http://localhost:5173` (dev, mock API, logged in with an API key):

| Check                                                 | Result                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `document.documentElement.classList.contains("dark")` | `true` (default), toggles correctly to light and back                                                   |
| `body` background (dark)                              | `oklch(0.135 0.012 255)`                                                                                |
| `body` background (light)                             | `oklch(0.98 0.003 255)`                                                                                 |
| Loaded webfonts                                       | Chakra Petch 600/700, IBM Plex Sans 400+, IBM Plex Mono 400/500                                         |
| `h1` / `.metric-value` font                           | `Chakra Petch`                                                                                          |
| `.font-mono` font                                     | `IBM Plex Mono`                                                                                         |
| `.data-label`                                         | IBM Plex Mono, 11px, `text-transform: none` (no ALL-CAPS)                                               |
| `.panel` background / radius / shadow (dark)          | `oklch(0.175 0.014 255)` / `8px` / `none`                                                               |
| KPI channel-strip top border (LIVE)                   | `oklch(0.63 0.22 27)`                                                                                   |
| `document.scrollWidth` vs `innerWidth`                | equal on `/`, `/targets`, `/recordings`, `/targets/:id`, `/discovery` at 392px — no horizontal overflow |
| Console errors                                        | none from the app itself (mock API returns 502 for a few endpoints)                                     |

### 6 menu ADMIN (mock quyền tạm thời, sau đó revert hoàn toàn)

| Route        | `h1`                  | Font          | Radius | Shadow | Hard-coded palette | Overflow |
| ------------ | --------------------- | ------------- | ------ | ------ | ------------------ | -------- |
| `/nodes`     | Edge Nodes            | Chakra Petch  | 8px    | none   | 0                  | 0        |
| `/proxies`   | Proxies & Anti-Bot    | Chakra Petch  | 8px    | none   | 0                  | 0        |
| `/webhooks`  | Webhooks              | Chakra Petch  | 8px    | none   | 0                  | 0        |
| `/users`     | Quản lý người dùng    | Chakra Petch  | 8px    | none   | 0                  | 0        |
| `/guide`     | Hướng dẫn sử dụng     | Chakra Petch  | 8px    | none   | 0                  | 0        |
| `/settings`  | Cài đặt               | Chakra Petch  | 8px    | none   | 0                  | 0        |

Lỗi tìm thấy trong bước review và đã sửa: `Owner`/`Admin` trùng màu trong `/users`, badge
`recording.failed` dùng màu warn thay vì destructive, 2 CTA trong `/guide` dùng màu trạng thái
làm màu hành động, border `white/10` hard-code, `scroll-x` trên `TabsList` gây rủi ro clip focus
ring, và độ tương phản của `--signal-foreground` / `--success-foreground` ở theme sáng.

Built CSS confirms the generated utilities: `.data-label{font-family:var(--font-mono);...}`,
`.terminal{...}`, and `--font-display:"Chakra Petch", ...`.

### Files touched

- `index.html`, `public/logo.svg` — font loading, theme colour, wordmark typefaces.
- `src/styles.css` — palettes, radius hierarchy, typography, focus ring, reduced motion, and the
  `panel`, `terminal`, `data-label`, `page-*`, `metric-*` utilities.
- `src/components/ui/*` — button, card, badge, input, select, checkbox, tabs, dialog, alert-dialog.
- `src/components/app-shell.tsx`, `src/components/overview/*`, `src/components/node-detail-modal.tsx`.
- All 14 route files consume the shared tokens/utilities; the route edits only remove one-off
  hard-coded classes and template-chrome strings (middle dots, trailing arrows, ALL-CAPS labels).
