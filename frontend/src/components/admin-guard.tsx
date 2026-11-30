import React, { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { RoutePageSkeleton } from "@/components/page-skeleton";
import { useT } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";

export function AdminGuard({ children }: { children: React.ReactNode }) {
  const tr = useT();
  const { isAdmin, isLoading } = useCurrentUser();
  const navigate = useNavigate();

  useEffect(() => {
    if (!isLoading && !isAdmin) {
      void navigate({ to: "/dashboard", replace: true });
    }
  }, [isLoading, isAdmin, navigate]);

  if (isLoading) {
    return <RoutePageSkeleton label={tr("auth.verifyingAdmin")} />;
  }

  if (!isAdmin) {
    return null;
  }

  return <>{children}</>;
}
