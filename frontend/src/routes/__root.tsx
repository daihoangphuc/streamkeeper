import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Outlet, createRootRouteWithContext, useRouter } from "@tanstack/react-router"
import { useEffect } from "react"

import { AppSidebar } from "@/components/app-shell"
import { Toaster } from "@/components/ui/sonner"
import { reportLovableError } from "@/lib/lovable-error-reporting"

// SPA root route. Document <head>, <html> and <body> now live in index.html
// (the previous version used TanStack Start's shellComponent/HeadContent/
// Scripts, which only exist in an SSR build).
function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="max-w-md text-center">
        <div className="mb-4 font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground">
          signal lost
        </div>
        <h1 className="text-7xl font-black tracking-tighter">404</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          This route doesn't exist on the console.
        </p>
        <a
          href="/"
          className="mt-6 inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:brightness-110"
        >
          Return to overview
        </a>
      </div>
    </div>
  )
}

function ErrorComponent({ error, reset }: { error: Error; reset: () => void }) {
  console.error(error)
  const router = useRouter()
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" })
  }, [error])

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight">Console error</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something crashed on this pane. Try again or return to overview.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate()
              reset()
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:brightness-110"
          >
            Retry
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-border bg-surface px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Overview
          </a>
        </div>
      </div>
    </div>
  )
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext()

  return (
    <QueryClientProvider client={queryClient}>
      <div className="flex min-h-screen w-full">
        <AppSidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <Outlet />
        </main>
      </div>
      {/* Toast host: every mutation reports success/failure here. */}
      <Toaster position="bottom-right" closeButton richColors />
    </QueryClientProvider>
  )
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
})
