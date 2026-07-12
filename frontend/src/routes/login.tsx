import { useState } from "react"
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router"
import { Radio } from "lucide-react"
import { z } from "zod"
import { useAuthStore, isAuthenticated } from "@/store/auth"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

const searchSchema = z.object({ redirect: z.string().optional() })

export const Route = createFileRoute("/login")({
  validateSearch: searchSchema,
  beforeLoad: ({ search }) => {
    if (isAuthenticated()) {
      throw redirect({ to: search.redirect ?? "/overview" })
    }
  },
  component: LoginPage,
})

function LoginPage() {
  const navigate = useNavigate()
  const search = Route.useSearch()
  const setApiKey = useAuthStore((s) => s.setApiKey)
  const [value, setValue] = useState("")

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!value.trim()) return
    setApiKey(value)
    navigate({ to: search.redirect ?? "/overview" })
  }

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <div className="mb-2 flex size-11 items-center justify-center rounded-xl bg-status-live/15">
            <Radio className="size-6 text-status-live" />
          </div>
          <CardTitle role="heading" aria-level={1}>StreamKeeper</CardTitle>
          <CardDescription>Enter your API key to access the dashboard.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={onSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="apiKey">API key</Label>
              <Input
                id="apiKey"
                type="password"
                autoFocus
                autoComplete="off"
                placeholder="sk_\u2026"
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Stored in memory + sessionStorage for this tab only (not localStorage).
              </p>
            </div>
            <Button type="submit" className="w-full" disabled={!value.trim()}>Sign in</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
