import * as React from "react"
import { Sidebar } from "@/components/layout/Sidebar"
import { TopBar } from "@/components/layout/TopBar"
import { CommandPalette } from "@/components/layout/CommandPalette"
import { useEventStream } from "@/features/realtime/useEventStream"

export function AppShell({ children }: { children: React.ReactNode }) {
  // Mount the live event stream exactly once, at the shell root.
  useEventStream()
  return (
    <div className="flex h-dvh w-full overflow-hidden">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <main className="flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-7xl p-4 md:p-6">{children}</div>
        </main>
      </div>
      <CommandPalette />
    </div>
  )
}
