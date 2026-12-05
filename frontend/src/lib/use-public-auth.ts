import { hasAnyAuthCredential } from "@/lib/auth-token";
import { useBffSelector } from "@/lib/bff-auth";

export function usePublicAuthState(): boolean {
  const bffAuthed = useBffSelector((s) => (s.enabled ? s.authenticated : null));
  if (bffAuthed !== null) return bffAuthed;
  return hasAnyAuthCredential();
}
