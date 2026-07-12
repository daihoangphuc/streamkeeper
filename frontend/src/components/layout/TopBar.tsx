import { Search, LogOut } from "lucide-react"
import { useNavigate } from "@tanstack/react-router"
import { Button } from "@/components/ui/button"
import { ThemeToggle } from "@/components/layout/ThemeToggle"
import { ConnectionStatus } from "@/components/layout/ConnectionStatus"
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
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4">
      <button
        type="button"
        onClick={() => setCommandOpen(true)}
        className="flex h-9 w-full max-w-md items-center gap-2 rounded-md border border-border bg-transparent px-3 text-sm text-muted-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Open command palette"
      >
        <Search className="size-4" />
        <span>Search or jump to\u2026</span>
        <kbd className="ml-auto rounded border border-border px-1.5 py-0.5 text-xs">\u2318K</kbd>
      </button>
      <div className="ml-auto flex items-center gap-2">
        <ConnectionStatus />
        <ThemeToggle />
        <Button variant="ghost" size="icon" onClick={logout} aria-label="Log out">
          <LogOut />
        </Button>
      </div>
    </header>
  )
}
