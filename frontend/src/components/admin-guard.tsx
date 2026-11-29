import React, { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useT } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";

export function AdminGuard({ children }: { children: React.ReactNode }) {
  const tr = useT();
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
        <div className="section-eyebrow animate-pulse">{tr("auth.verifyingAdmin")}</div>
      </div>
    );
  }

  if (!isAdmin) {
    return null;
  }

  return <>{children}</>;
}
