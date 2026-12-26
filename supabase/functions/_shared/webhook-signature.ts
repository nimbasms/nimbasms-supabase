import { timingSafeEqual } from "./auth.ts";

export const TOLERANCE_SECONDS = 300;

// Nimba SMS signs `<timestamp>.<raw body>` with the webhook secret of the
// account. The `?secret=` form is kept for URLs registered before signatures.
export async function isAuthenticWebhook(
  req: Request,
  rawBody: string,
  secret: string,
  now: number = Date.now(),
): Promise<boolean> {
  const stamp = req.headers.get("x-nimba-timestamp");
  if (stamp === null) {
    const provided = new URL(req.url).searchParams.get("secret") ??
      req.headers.get("x-nimba-signature") ?? "";
    return timingSafeEqual(provided, secret);
  }
  if (
    !/^\d+$/.test(stamp) ||
    Math.abs(now / 1000 - Number(stamp)) > TOLERANCE_SECONDS
  ) return false;
  const expected = `sha256=${await hmacHex(secret, `${stamp}.${rawBody}`)}`;
  return timingSafeEqual(req.headers.get("x-nimba-signature") ?? "", expected);
}

export async function hmacHex(secret: string, data: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return [...new Uint8Array(mac)]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
