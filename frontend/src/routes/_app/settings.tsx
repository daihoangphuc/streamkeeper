import { createFileRoute, useNavigate } from "@tanstack/react-router"
import { useListPlatforms } from "@/features/targets/hooks"
import { useAuthStore } from "@/store/auth"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"

export const Route = createFileRoute("/_app/settings")({ component: SettingsPage })

// Retention (30 days) and quality defaults are backend-configured settings
// surfaced read-only here; the API exposes no endpoint to mutate them.
function SettingsPage() {
  const navigate = useNavigate()
  const clearApiKey = useAuthStore((s) => s.clear)
  const platforms = useListPlatforms()

  const signOut = () => {
    clearApiKey()
    navigate({ to: "/login" })
  }

  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>

      <Card>
        <CardHeader>
          <CardTitle>API key</CardTitle>
          <CardDescription>Your key is held in memory + sessionStorage for this tab only.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="destructive" onClick={signOut}>Sign out & clear key</Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Retention policy</CardTitle>
          <CardDescription>Configured on the backend.</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm">Recordings are retained for <span className="font-medium">30 days</span> by default.</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Platforms</CardTitle>
          <CardDescription>Sources available for new targets.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {(platforms.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">No platforms reported.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {(platforms.data ?? []).map((p) => (
                <Badge key={p.code} variant={p.is_enabled ? "secondary" : "outline"}>
                  {p.display_name}{!p.is_enabled ? " (disabled)" : ""}
                </Badge>
              ))}
            </div>
          )}
          <Separator />
          <p className="text-xs text-muted-foreground">Quality defaults are set per-target on each target's detail page.</p>
        </CardContent>
      </Card>
    </div>
  )
}
