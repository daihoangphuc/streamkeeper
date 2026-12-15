import { useSyncExternalStore } from "react";
import { hasAnyAuthCredential, subscribeAuthChange } from "@/lib/auth-token";
import { useBffSelector } from "@/lib/bff-auth";

export function useLocalAuthCredential(): boolean {
  return useSyncExternalStore(subscribeAuthChange, hasAnyAuthCredential, () => false);
}

export function usePublicAuthState(): boolean {
  const bffAuthed = useBffSelector((s) => (s.enabled ? s.authenticated : null));
  const localAuthed = useLocalAuthCredential();
  if (bffAuthed !== null) return bffAuthed;
  return localAuthed;
}
