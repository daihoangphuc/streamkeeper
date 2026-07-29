import { useState } from "react"
import { Link } from "@tanstack/react-router"
import { Menu, Radio } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { activeProps, NAV } from "./Navigation"

export function MobileNavigation() {
  const [open, setOpen] = useState(false)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" className="shrink-0 md:hidden" aria-label="Open navigation">
          <Menu />
        </Button>
      </DialogTrigger>
      <DialogContent className="left-0 top-0 h-dvh w-[min(18rem,calc(100%-2rem))] max-w-none translate-x-0 translate-y-0 rounded-r-xl rounded-l-none p-4">
        <DialogHeader className="border-b border-border pb-4">
          <DialogTitle className="flex items-center gap-2">
            <Radio className="size-5 text-status-live" />
            StreamKeeper
          </DialogTitle>
        </DialogHeader>
        <nav className="space-y-1" aria-label="Mobile primary navigation">
          {NAV.map(({ to, label, icon: Icon }) => (
            <Link
              key={to}
              to={to}
              activeProps={activeProps}
              onClick={() => setOpen(false)}
              className="flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Icon className="size-4" />
              {label}
            </Link>
          ))}
        </nav>
      </DialogContent>
    </Dialog>
  )
}
