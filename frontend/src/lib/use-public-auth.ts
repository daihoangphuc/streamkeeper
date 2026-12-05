import { hasAnyAuthCredential } from "@/lib/auth-token";
import { useAuth0 } from "@/lib/auth0";
import { useBffSelector } from "@/lib/bff-auth";

export function usePublicAuthState(): boolean {
  const bffAuthed = useBffSelector((s) => (s.enabled ? s.authenticated : null));
  const auth0 = useAuth0();
  if (bffAuthed !== null) return bffAuthed;
  return (auth0.isConfigured && auth0.isAuthenticated) || hasAnyAuthCredential();
}
