import { jsonResponse } from "./cors.ts";

// Set by an administrator in `app_metadata`, which users cannot edit.
export const ACCESS_FLAG = "nimba_sms";

export interface Caller {
  userId: string | null;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// `verify_jwt = true` also accepts the public anon key, so every function that
// touches the Nimba account must identify its caller.
export async function requireAccess(req: Request): Promise<Caller | Response> {
  const token = (req.headers.get("Authorization") ?? "")
    .replace(/^Bearer\s+/i, "").trim();
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!serviceKey) {
    return jsonResponse({ error: "Server misconfigured" }, { status: 500 });
  }
  if (timingSafeEqual(token, serviceKey)) return { userId: null };

  const user = token ? await fetchUser(token, serviceKey) : null;
  if (!user) return jsonResponse({ error: "Unauthorized" }, { status: 401 });
  if (user.app_metadata?.[ACCESS_FLAG] !== true) {
    return jsonResponse({ error: "Forbidden" }, { status: 403 });
  }
  return { userId: user.id };
}

interface AuthUser {
  id: string;
  app_metadata?: Record<string, unknown>;
}

async function fetchUser(
  token: string,
  apikey: string,
): Promise<AuthUser | null> {
  try {
    const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, {
      headers: { apikey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    const user = await res.json();
    return res.ok && typeof user?.id === "string" ? user : null;
  } catch {
    return null;
  }
}
