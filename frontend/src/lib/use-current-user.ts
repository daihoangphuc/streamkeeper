import { useQuery } from "@tanstack/react-query";
import { useAuth0 } from "@auth0/auth0-react";
import { apiRequest } from "@/lib/api-client";
import { isAuth0Configured } from "@/lib/auth0";

export const SUPER_ADMIN_EMAIL = "nguyendaihoangphuc24@gmail.com";

export interface UserProfile {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  role: string;
  auth_subject: string | null;
  auth_type: string;
}

export function useCurrentUser() {
  const auth0Configured = isAuth0Configured();
  let auth0UserEmail: string | undefined;

  try {
    if (auth0Configured) {
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const { user } = useAuth0();
      auth0UserEmail = user?.email;
    }
  } catch {
    // context not ready yet
  }

  const query = useQuery({
    queryKey: ["current-user-profile"],
    queryFn: async () => {
      const res = await apiRequest<UserProfile>("/api/v1/users/me");
      return res.data;
    },
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const email = (query.data?.email || auth0UserEmail || "").toLowerCase().trim();
  const role = (query.data?.role || "").toLowerCase().trim();

  // Admin access: explicit superadmin email OR role admin/owner in database
  const isAdmin =
    email === SUPER_ADMIN_EMAIL.toLowerCase() ||
    role === "admin" ||
    role === "owner";

  return {
    ...query,
    user: query.data,
    email,
    role,
    isAdmin,
  };
}
