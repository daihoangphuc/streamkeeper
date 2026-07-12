import { Toaster as Sonner } from "sonner"
import { useUiStore, resolveTheme } from "@/store/ui"

const toastOptions = {
  classNames: {
    toast: "group border-border bg-card text-card-foreground shadow-lg",
  },
}

export function Toaster(props: React.ComponentProps<typeof Sonner>) {
  const theme = useUiStore((s) => s.theme)
  return (
    <Sonner theme={resolveTheme(theme)} className="toaster group" toastOptions={toastOptions} {...props} />
  )
}

export { toast } from "sonner"
