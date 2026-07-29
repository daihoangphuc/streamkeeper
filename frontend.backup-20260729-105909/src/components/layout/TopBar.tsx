import { Search, LogOut } from "lucide-react"
import { useNavigate } from "@tanstack/react-router"
import { Button } from "@/components/ui/button"
import { ThemeToggle } from "@/components/layout/ThemeToggle"
import { ConnectionStatus } from "@/components/layout/ConnectionStatus"
import { MobileNavigation } from "@/components/layout/MobileNavigation"
import { useUiStore } from "@/store/ui"
import { useAuthStore } from "@/store/auth"

export function TopBar() {
  const setCommandOpen = useUiStore((s) => s.setCommandOpen)
  const clear = useAuthStore((s) => s.clear)
  const navigate = useNavigate()

  const logout = () => {
    clear()
    navigate({ to: "/login" })
  }

  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3 sm:gap-3 sm:px-4">
      <MobileNavigation />
      <div className="flex min-w-0 flex-1 items-center">
        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-transparent px-3 text-sm text-muted-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Open command palette"
        >
          <Search className="size-4 shrink-0" />
          <span className="truncate">Search or jump to…</span>
          <kbd className="ml-auto hidden rounded border border-border px-1.5 py-0.5 text-xs sm:inline">⌘K</kbd>
        </button>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
        <ConnectionStatus />
        <ThemeToggle />
        <Button variant="ghost" size="icon" onClick={logout} aria-label="Log out">
          <LogOut />
        </Button>
      </div>
    </header>
  )
}
