import { createFileRoute, redirect } from "@tanstack/react-router"

// The default landing page is the Overview dashboard (\u00a73).
export const Route = createFileRoute("/")({
  beforeLoad: () => {
    throw redirect({ to: "/overview" })
  },
})
