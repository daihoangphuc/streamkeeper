import { LayoutDashboard, Settings, Users, Video, Webhook } from "lucide-react"

export const NAV = [
  { to: "/overview", label: "Overview", icon: LayoutDashboard },
  { to: "/targets", label: "Targets", icon: Users },
  { to: "/recordings", label: "Recordings", icon: Video },
  { to: "/webhooks", label: "Webhooks", icon: Webhook },
  { to: "/settings", label: "Settings", icon: Settings },
] as const

export const activeProps = { className: "bg-accent text-accent-foreground" }
