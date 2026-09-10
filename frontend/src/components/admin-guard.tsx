import React, { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useCurrentUser } from "@/lib/use-current-user";

export function AdminGuard({ children }: { children: React.ReactNode }) {
  const { isAdmin, isLoading } = useCurrentUser();
  const navigate = useNavigate();

  useEffect(() => {
    if (!isLoading && !isAdmin) {
      void navigate({ to: "/", replace: true });
    }
  }, [isLoading, isAdmin, navigate]);

  if (isLoading) {
    return (
      <div className="min-app-frame grid place-items-center bg-background">
        <div className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground animate-pulse">
          verifying permissions…
        </div>
      </div>
    );
  }

  if (!isAdmin) {
    return null;
  }

  return <>{children}</>;
}
