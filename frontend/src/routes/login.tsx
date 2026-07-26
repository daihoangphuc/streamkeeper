import { useState } from "react"
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router"
import type { SearchSchemaInput } from "@tanstack/react-router"
import { Radio } from "lucide-react"
import { useAuthStore, isAuthenticated } from "@/store/auth"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

/*
 * PERF (P2): validateSearch dung ham thuan thay cho zod schema.
 *
 * TanStack Router giu route options (validateSearch/beforeLoad) trong bundle
 * EAGER ke ca khi autoCodeSplitting da tach component ra chunk rieng -- boi vi
 * router phai biet cach parse URL truoc khi quyet dinh tai chunk nao. Vi vay
 * mot dong `import { z } from "zod"` o day keo ca chunk `forms`
 * (zod + react-hook-form) vao initial load, du form thuc su chi xuat hien
 * trong AddTargetDialog/WebhookForm (deu la lazy).
 *
 * `& SearchSchemaInput` la BAT BUOC: no noi voi router rang DAU VAO co the
 * thieu key (giong z.optional() cu), con DAU RA thi da duoc ham nay chuan hoa.
 * Thieu no thi moi <Link to="/login"> se bi TypeScript doi truyen `search`.
 *
 * Hanh vi doi nhe: query param sai kieu truoc day bi zod nem loi, gio duoc bo
 * qua va tra ve undefined. Voi search param cua UI thi day la hanh vi tot hon.
 */
export type LoginSearch = { redirect?: string }

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown> & SearchSchemaInput): LoginSearch => ({
    redirect: asString(search.redirect),
  }),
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
