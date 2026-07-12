import { useState } from "react"
import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { useQueryClient } from "@tanstack/react-query"
import { Plus } from "lucide-react"
import { createTargetBody } from "@/api/schemas"
import { useCreateTarget, useListPlatforms } from "@/features/targets/hooks"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog"
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { z } from "zod"

type FormValues = z.infer<typeof createTargetBody>

export function AddTargetDialog() {
  const [open, setOpen] = useState(false)
  const queryClient = useQueryClient()
  const platforms = useListPlatforms()
  const form = useForm<FormValues>({
    resolver: zodResolver(createTargetBody),
    defaultValues: { platform: "tiktok", username: "" },
  })

  const create = useCreateTarget({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ predicate: pathPredicate("/targets") })
        toast.success("Target added")
        form.reset({ platform: "tiktok", username: "" })
        setOpen(false)
      },
      onError: (err: unknown) => toast.error((err as Error)?.message ?? "Could not add target"),
    },
  })

  const enabledPlatforms = (platforms.data ?? []).filter((p) => p.is_enabled)

  const onSubmit = (values: FormValues) => create.mutate({ data: values })

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>
          <Plus /> Add target
        </Button>
      </DialogTrigger>
      <DialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          form.setFocus("username")
        }}
      >
        <DialogHeader>
          <DialogTitle>Add a target</DialogTitle>
          <DialogDescription>Watch a creator's live status and auto-record their streams.</DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="platform"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Platform</FormLabel>
                  <Select value={field.value} onValueChange={field.onChange}>
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Select a platform" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {enabledPlatforms.length > 0 ? (
                        enabledPlatforms.map((p) => (
                          <SelectItem key={p.code} value={p.code}>{p.display_name}</SelectItem>
                        ))
                      ) : (
                        <SelectItem value="tiktok">TikTok</SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="username"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Username</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g. charlidamelio" autoComplete="off" autoFocus {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={create.isPending}>
                {create.isPending ? "Adding\u2026" : "Add target"}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
