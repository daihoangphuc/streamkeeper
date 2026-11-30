import { hasAnyAuthCredential } from "@/lib/auth-token";
import { useAuth0 } from "@/lib/auth0";
import { useBffSession } from "@/lib/bff-auth";

export function usePublicAuthState(): boolean {
  const bff = useBffSession();
  const auth0 = useAuth0();
  if (bff.enabled) return bff.authenticated;
  return (auth0.isConfigured && auth0.isAuthenticated) || hasAnyAuthCredential();
}
