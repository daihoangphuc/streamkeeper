# StreamKeeper Frontend Guide

This document has two parts:

1. A research-backed **Senior Frontend competency map** for shipping standards-compliant UI/UX.
2. **How this dashboard applies** each competency, so the FE stays maintainable as the backend grows.

---

## Part 1 — What a Senior Frontend engineer needs for proper UI/UX

### 1. Core platform fundamentals
- **Semantic HTML5**: landmarks (`header/nav/main/footer`), correct element roles, forms with real `<label>`s. Semantics are the backbone of accessibility and SEO.
- **Modern CSS**: Flexbox & Grid, custom properties (design tokens), `clamp()`/fluid type, logical properties, container/media queries, `color-mix()`, `prefers-color-scheme`, `prefers-reduced-motion`.
- **JavaScript / TypeScript (ES2022+)**: modules, async/await, fetch, the DOM & events, `IntersectionObserver`, `AbortController`. TypeScript for type-safe contracts at scale.

### 2. UI architecture & state
- Component thinking, unidirectional data flow, a single source of truth for state, and predictable re-rendering.
- Routing (history or hash), URL as state, and separation of **data layer** (API client) from **view layer**.
- Framework fluency (React/Vue/Svelte) *and* the judgment to go framework-free when a build step isn't warranted.

### 3. Design systems & visual craft
- **Design tokens** (color, spacing scale, radius, typography, elevation) instead of magic numbers.
- Theming (light/dark), consistent 4/8px spacing rhythm, type hierarchy, and Figma-to-code fidelity.
- Reusable, composable components with documented states.

### 4. UX principles
- Clear information hierarchy and visual affordances.
- Every async surface handles **four states**: loading, empty, error, success. Never a blank screen.
- Feedback: optimistic updates, toasts, inline validation. Laws: Fitts, Hick, Jakob, Miller. Progressive disclosure to reduce cognitive load.

### 5. Accessibility (a11y) — WCAG 2.2 AA
- Full keyboard operability, visible focus, logical tab order, focus trapping in dialogs.
- ARIA only where semantics fall short; live regions for async announcements.
- Color contrast >= 4.5:1, touch targets >= 44px, respect reduced motion, screen-reader labels.

### 6. Responsive & cross-device
- Mobile-first, fluid layouts, sensible breakpoints, safe-area insets, and touch-friendly hit areas.
- Test across viewport sizes, input modalities, and pixel densities.

### 7. Performance (Core Web Vitals)
- Optimize **LCP, INP, CLS**: lazy-load images, code-split, cache, minimize reflows, debounce/throttle polling.
- Ship less JS, defer non-critical work, and reserve layout space to avoid layout shift.

### 8. API integration & data handling
- Robust `fetch` wrapper: auth headers, JSON parsing, typed errors, ret/timeout, pagination, and race-condition avoidance.
- Graceful handling of 401/403/404/5xx with localized, human messages.

### 9. Internationalization (i18n) & localization (l10n)
- Externalized message catalogs with interpolation and pluralization.
- Locale-aware formatting of dates, numbers, and file sizes (`Intl`). RTL awareness.

### 10. Security
- **XSS prevention**: escape/encode all user-derived HTML; prefer `textContent`.
- Sensible token storage tradeoffs, no secrets in the bundle, CSP awareness, safe `target=_blank` (`rel=noopener`).

### 11. Tooling, testing & quality
- Bundlers (Vite/esbuild), linting/formatting (ESLint/Prettier), Git hygiene.
- Testing pyramid: unit (Vitest/Jest), component (Testing Library), E2E (Playwright), plus visual/a11y regression.

### 12. Observability & resilience
- Client error boundaries, correlation IDs propagated to the backend, graceful degradation, and offline/empty-data handling.

### 13. Product & collaboration sense
- Partner with design/backend, review for a11y and content design, write docs, and make pragmatic scope calls.

---

## Part 2 — How this dashboard applies the map

| Competency | Where it shows up |
|---|---|
| Semantic HTML | `header/nav/main/footer`, dialog with `role="dialog" aria-modal`, labelled forms, `noscript` fallback |
| Design tokens & theming | `styles.css` `:root` tokens + `[data-theme=light]`; persisted light/dark toggle; `prefers-color-scheme` default |
| State architecture | Single `state` object + `render()` in `app.js`; API layer isolated in `api.js`; i18n isolated in `i18n.js` |
| Four async states | Loading skeleton/spinner, empty states, error banner with retry, success toasts |
| Accessibility | `:focus-visible`, `aria-pressed`/`aria-current`, `aria-live` toasts, reduced-motion media query, 44px controls |
| Responsive | Mobile-first grid; tables reflow to stacked cards under 820px; safe-area `viewport-fit=cover` |
| Performance | Lazy thumbnail loading via `IntersectionObserver`; polling paused while typing or when a modal is open; zero-dependency, no bundle |
| API integration | Typed `ApiError`, Bearer auth, 401 -> auto sign-out, localized error surfacing, presigned-URL download flow |
| i18n / l10n | EN/VI catalogs mirroring server locales; `Intl` date formatting; locale-aware bytes/duration; language switch persisted |
| Security | `esc()` HTML-escaping of all dynamic strings; API key in `localStorage` with explicit sign-out; `rel=noopener` downloads |

### Notes & tradeoffs
- **Framework-free by design.** The sandbox has no reliable npm network and the app is served as static files by FastAPI, so a vanilla ES-module SPA avoids a build step while keeping a clean data/view split. Swapping in React/Vite later only touches `frontend/`.
- **Download & thumbnails.** Browsers can't attach the `Authorization` header to `<a>`/`<img>` navigations, and can't read a cross-origin 302 `Location`. So the API gained additive `?redirect=false` JSON variants on `GET /recordings/{id}/download` and a new `GET /recordings/{id}/thumbnail`. Existing 302 behavior is unchanged.
- **Same-origin.** The SPA is served by the API, so no CORS layer is needed. If you host the FE elsewhere, add `CORSMiddleware`.
- **Demo mode.** Append `?demo=1` to preview the UI with mock data and no backend (used for visual QA).
