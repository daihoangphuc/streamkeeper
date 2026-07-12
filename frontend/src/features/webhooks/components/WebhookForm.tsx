import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { useQueryClient } from "@tanstack/react-query"
import { createWebhookBody } from "@/api/schemas"
import { useCreateWebhook } from "@/features/webhooks/hooks"
import { useListTargets } from "@/features/targets/hooks"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form"
import type { z } from "zod"

// Event types the backend emits over webhooks (EventType enum in the spec).
const EVENT_TYPES = [
  "recording.started",
  "recording.finished",
  "recording.failed",
  "target.error",
] as const

const NONE = "__none__"
type FormValues = z.infer<typeof createWebhookBody>

export function WebhookForm() {
  const queryClient = useQueryClient()
  const targets = useListTargets()
  const form = useForm<FormValues>({
    resolver: zodResolver(createWebhookBody),
    defaultValues: { url: "", event_types: [], target_id: undefined, secret: undefined },
  })

  const create = useCreateWebhook({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ predicate: pathPredicate("/webhooks") })
        toast.success("Webhook created")
        form.reset({ url: "", event_types: [], target_id: undefined, secret: undefined })
      },
      onError: (e: unknown) => toast.error((e as Error)?.message ?? "Could not create webhook"),
    },
  })

  const selected = form.watch("event_types") ?? []
  const toggle = (value: string, on: boolean) => {
    const next = on ? [...selected, value] : selected.filter((v: string) => v !== value)
    form.setValue("event_types", next as FormValues["event_types"], { shouldValidate: true })
  }

  const onSubmit = (values: FormValues) => create.mutate({ data: values })

  return (
    <Card>
      <CardHeader><CardTitle>Add webhook</CardTitle></CardHeader>
      <CardContent>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="url"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Payload URL</FormLabel>
                  <FormControl>
                    <Input type="url" placeholder="https://example.com/hooks/streamkeeper" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="space-y-2">
              <Label>Event types</Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {EVENT_TYPES.map((ev) => (
                  <label key={ev} className="flex items-center gap-2 rounded-md border border-border p-2 text-sm">
                    <input
                      type="checkbox"
                      className="size-4 rounded border-border"
                      checked={selected.includes(ev)}
                      onChange={(e) => toggle(ev, e.target.checked)}
                    />
                    <code>{ev}</code>
                  </label>
                ))}
              </div>
              {form.formState.errors.event_types ? (
                <p className="text-xs text-status-error">Select at least one event type.</p>
              ) : null}
            </div>
            <div className="space-y-2">
              <Label>Target (optional)</Label>
              <Select
                value={form.watch("target_id") ?? NONE}
                onValueChange={(v) => form.setValue("target_id", v === NONE ? undefined : v)}
              >
                <SelectTrigger><SelectValue placeholder="All targets" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>All targets</SelectItem>
                  {(targets.data ?? []).map((t) => <SelectItem key={t.id} value={t.id}>@{t.username}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <FormField
              control={form.control}
              name="secret"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Signing secret (optional)</FormLabel>
                  <FormControl>
                    <Input type="password" placeholder="Used to sign delivery payloads" value={field.value ?? ""} onChange={field.onChange} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <Button type="submit" disabled={create.isPending}>
              {create.isPending ? "Creating\u2026" : "Create webhook"}
            </Button>
          </form>
        </Form>
      </CardContent>
    </Card>
  )
}
