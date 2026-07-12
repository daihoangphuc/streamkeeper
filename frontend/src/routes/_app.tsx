import { createFileRoute, redirect, Outlet } from "@tanstack/react-router"
import { isAuthenticated } from "@/store/auth"
import { AppShell } from "@/components/layout/AppShell"

// Auth guard for every screen behind the shell. Unauthenticated users are sent
// to /login with a redirect back to where they were headed.
export const Route = createFileRoute("/_app")({
  beforeLoad: ({ location }) => {
    if (!isAuthenticated()) {
      throw redirect({ to: "/login", search: { redirect: location.href } })
    }
  },
  component: AppLayout,
})

function AppLayout() {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  )
}
