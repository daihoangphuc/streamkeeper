import { useEffect } from "react"
import { useNavigate } from "@tanstack/react-router"
import { LayoutDashboard, Users, Video, Webhook, Settings, Moon, Sun } from "lucide-react"
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { useUiStore } from "@/store/ui"

const ROUTES = [
  { to: "/overview", label: "Overview", icon: LayoutDashboard },
  { to: "/targets", label: "Targets", icon: Users },
  { to: "/recordings", label: "Recordings", icon: Video },
  { to: "/webhooks", label: "Webhooks", icon: Webhook },
  { to: "/settings", label: "Settings", icon: Settings },
] as const

export function CommandPalette() {
  const open = useUiStore((s) => s.commandOpen)
  const setOpen = useUiStore((s) => s.setCommandOpen)
  const setTheme = useUiStore((s) => s.setTheme)
  const navigate = useNavigate()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setOpen(!useUiStore.getState().commandOpen)
      }
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [setOpen])

  const go = (to: string) => {
    setOpen(false)
    navigate({ to })
  }

  return (
    <CommandDialog open={open} onOpenChange={setOpen}>
      <CommandInput placeholder="Type a command or search\u2026" />
      <CommandList>
        <CommandEmpty>No results found.</CommandEmpty>
        <CommandGroup heading="Navigation">
          {ROUTES.map(({ to, label, icon: Icon }) => (
            <CommandItem key={to} onSelect={() => go(to)} value={label}>
              <Icon /> {label}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Theme">
          <CommandItem onSelect={() => { setTheme("light"); setOpen(false) }} value="light theme">
            <Sun /> Light theme
          </CommandItem>
          <CommandItem onSelect={() => { setTheme("dark"); setOpen(false) }} value="dark theme">
            <Moon /> Dark theme
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  )
}
