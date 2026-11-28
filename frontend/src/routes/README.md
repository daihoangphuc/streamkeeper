# Routes

TanStack Router (SPA) uses **file-based routing**. Every `.tsx` file in this directory defines a route. Do **not** create `src/pages/`, `src/routes/_app/index.tsx`, or `app/layout.tsx` — those are Next.js / Remix conventions. The only root layout is `src/routes/__root.tsx`.

Keep shared dialogs, modals, and non-component helpers in `src/components/<domain>/` or `src/lib/` rather than exporting non-route helpers from route modules (preserves code-splitting and React Fast Refresh).

## Conventions

| File                     | URL                                                     |
| ------------------------ | ------------------------------------------------------- |
| `index.tsx`              | `/`                                                     |
| `about.tsx`              | `/about`                                                |
| `targets.index.tsx`      | `/targets` (sibling of `targets.$id.tsx`)               |
| `targets.$id.tsx`        | `/targets/:id` (dynamic — bare `$`, no curly braces)    |
| `recordings.index.tsx`   | `/recordings` (sibling of `recordings.$id.tsx`)         |
| `recordings.$id.tsx`     | `/recordings/:id`                                       |
| `posts/{-$category}.tsx` | `/posts/:category?` (optional segment)                  |
| `files/$.tsx`            | `/files/*` (splat — read via `_splat` param, never `*`) |
| `__root.tsx`             | app shell — wraps every page; preserve `<Outlet />`     |

`routeTree.gen.ts` is auto-generated. Don't edit it by hand.
