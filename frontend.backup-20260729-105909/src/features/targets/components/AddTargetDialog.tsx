import { useEffect, useMemo, useRef, useState } from "react"
import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { useQueryClient } from "@tanstack/react-query"
import { Loader2, Plus } from "lucide-react"
import { createTargetBody } from "@/api/schemas"
import {
  DISCOVERY_MIN_QUERY_LENGTH,
  normalizeHandle,
  useSearchProfiles,
  type ProfileSuggestion,
} from "@/api/discovery"
import { ProfileSuggestionList } from "@/features/targets/components/ProfileSuggestionList"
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

const SUGGESTION_LIST_ID = "add-target-suggestions"

/** Delays a value so one request is sent per typing pause, not per keystroke. */
function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

export function AddTargetDialog() {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(-1)
  // Closed after picking a suggestion (or pressing Escape) so the dropdown does
  // not pop straight back open over the filled-in field.
  const [listOpen, setListOpen] = useState(false)
  const pickedRef = useRef<string | null>(null)
  const queryClient = useQueryClient()
  const platforms = useListPlatforms()

  const form = useForm<FormValues>({
    resolver: zodResolver(createTargetBody),
    defaultValues: { platform: "tiktok", username: "" },
  })
  const platform = form.watch("platform") || "tiktok"

  const create = useCreateTarget({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ predicate: pathPredicate("/targets") })
        toast.success("Target added")
        resetAll()
        setOpen(false)
      },
      onError: (err: unknown) => toast.error((err as Error)?.message ?? "Could not add target"),
    },
  })

  const debouncedQuery = useDebounced(query, 350)
  const normalized = normalizeHandle(debouncedQuery)
  const search = useSearchProfiles(platform, debouncedQuery, {
    // Do not re-search the handle the user just picked from the list.
    enabled: open && listOpen && pickedRef.current !== normalized,
  })

  const suggestions = useMemo<ProfileSuggestion[]>(
    () => search.data?.results ?? [],
    [search.data],
  )
  const supported = search.data?.supported ?? true
  const isTooShort = normalizeHandle(query).length < DISCOVERY_MIN_QUERY_LENGTH
  const showList = open && listOpen && !isTooShort

  useEffect(() => {
    // Any new result set invalidates the previous highlight.
    setActiveIndex(-1)
  }, [search.data])

  function resetAll() {
    form.reset({ platform: "tiktok", username: "" })
    setQuery("")
    setActiveIndex(-1)
    setListOpen(false)
    pickedRef.current = null
  }

  function pickSuggestion(suggestion: ProfileSuggestion) {
    pickedRef.current = suggestion.username
    form.setValue("platform", suggestion.platform as FormValues["platform"], {
      shouldValidate: true,
    })
    form.setValue("username", suggestion.username, { shouldValidate: true })
    setQuery(suggestion.username)
    setListOpen(false)
    setActiveIndex(-1)
  }

  function onUsernameKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      if (showList) {
        // Close the dropdown first; a second Escape closes the dialog.
        event.preventDefault()
        event.stopPropagation()
        setListOpen(false)
      }
      return
    }
    if (!showList || suggestions.length === 0) {
      if (event.key === "ArrowDown") setListOpen(true)
      return
    }
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((index) => (index + 1) % suggestions.length)
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((index) => (index <= 0 ? suggestions.length - 1 : index - 1))
    } else if (event.key === "Enter" && activeIndex >= 0) {
      // Enter picks the highlighted account instead of submitting a half-typed handle.
      event.preventDefault()
      pickSuggestion(suggestions[activeIndex])
    } else if (event.key === "Tab" && activeIndex >= 0) {
      pickSuggestion(suggestions[activeIndex])
    }
  }

  const enabledPlatforms = (platforms.data ?? []).filter((p) => p.is_enabled)

  const onSubmit = (values: FormValues) =>
    create.mutate({ data: { ...values, username: normalizeHandle(values.username) } })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) resetAll()
      }}
    >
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
                  <Select
                    value={field.value}
                    onValueChange={(value) => {
                      field.onChange(value)
                      // Results are per-platform, so drop the current highlight.
                      pickedRef.current = null
                      setActiveIndex(-1)
                    }}
                  >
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
                  <div className="relative">
                    <FormControl>
                      <Input
                        {...field}
                        placeholder="Search a creator or paste a profile link"
                        autoComplete="off"
                        autoFocus
                        role="combobox"
                        aria-expanded={showList}
                        aria-controls={SUGGESTION_LIST_ID}
                        aria-autocomplete="list"
                        aria-activedescendant={
                          activeIndex >= 0 ? `${SUGGESTION_LIST_ID}-option-${activeIndex}` : undefined
                        }
                        value={field.value}
                        onChange={(event) => {
                          const value = event.target.value
                          field.onChange(value)
                          setQuery(value)
                          pickedRef.current = null
                          setListOpen(true)
                        }}
                        onFocus={() => setListOpen(true)}
                        onKeyDown={onUsernameKeyDown}
                      />
                    </FormControl>
                    {search.isFetching && !isTooShort ? (
                      <Loader2 className="text-muted-foreground pointer-events-none absolute top-1/2 right-2 size-4 -translate-y-1/2 animate-spin" />
                    ) : null}
                    {showList ? (
                      <ProfileSuggestionList
                        listId={SUGGESTION_LIST_ID}
                        suggestions={suggestions}
                        activeIndex={activeIndex}
                        isLoading={search.isFetching}
                        isError={search.isError}
                        isTooShort={isTooShort}
                        supported={supported}
                        onSelect={pickSuggestion}
                        onActiveIndexChange={setActiveIndex}
                      />
                    ) : null}
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={create.isPending}>
                {create.isPending ? "Adding..." : "Add target"}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
