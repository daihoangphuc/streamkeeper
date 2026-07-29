import { Link } from "@tanstack/react-router"
import { Radio, PanelLeftClose, PanelLeft } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { useUiStore } from "@/store/ui"
import { NAV, activeProps } from "./Navigation"

export function Sidebar() {
  const collapsed = useUiStore((s) => s.sidebarCollapsed)
  const toggle = useUiStore((s) => s.toggleSidebar)
  return (
    <aside
      className={cn(
        "hidden shrink-0 flex-col border-r border-border bg-card/40 transition-all duration-200 md:flex",
        collapsed ? "w-16" : "w-60",
      )}
    >
      <div className={cn("flex h-14 items-center border-b border-border px-4", collapsed ? "justify-center px-0" : "justify-between") }>
        {!collapsed && (
          <div className="flex min-w-0 items-center gap-2">
            <Radio className="size-5 text-status-live" />
            <span className="truncate font-semibold tracking-tight">StreamKeeper</span>
          </div>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={toggle}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          className={cn("shrink-0", collapsed && "ml-0")}
        >
          {collapsed ? <PanelLeft /> : <PanelLeftClose />}
        </Button>
      </div>
      <nav className="flex-1 space-y-1 p-2" aria-label="Primary">
        {NAV.map(({ to, label, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            className={cn(
              "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              collapsed && "justify-center px-0",
            )}
            activeProps={activeProps}
            title={collapsed ? label : undefined}
          >
            <Icon className="size-4 shrink-0" />
            {!collapsed && <span>{label}</span>}
          </Link>
        ))}
      </nav>
    </aside>
  )
}
