import { useQuery } from "@tanstack/react-query";
import { useAuth0 } from "@/lib/auth0";
import { apiRequest } from "@/lib/api-client";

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
  const { user } = useAuth0();
  const auth0UserEmail = user?.email;

  const query = useQuery({
    queryKey: ["current-user-profile"],
    queryFn: async () => {
      const res = await apiRequest<UserProfile>("/api/v1/users/me");
      return res.data;
    },
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const email = (query.data?.email || auth0UserEmail || "").toLowerCase().trim();
  const role = (query.data?.role || "").toLowerCase().trim();

  // Admin access: explicit superadmin email OR role admin/owner in database
  const isAdmin = email === SUPER_ADMIN_EMAIL.toLowerCase() || role === "admin" || role === "owner";

  return {
    ...query,
    user: query.data,
    email,
    role,
    isAdmin,
  };
}
