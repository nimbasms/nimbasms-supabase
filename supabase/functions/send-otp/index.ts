// POST /functions/v1/send-otp   Body: { "to": "224623273737" }
//
// Public endpoint: only the phone number comes from the caller. Everything
// else is read from the project secrets and every request is rate limited.
// Response (201): { "verification_id": "uuid" }

import { createClient } from "npm:@supabase/supabase-js@2.46.1";
import { handlePreflight, jsonResponse } from "../_shared/cors.ts";
import {
  formatGuineanNumber,
  NimbaSMSClient,
  NimbaSMSError,
} from "../_shared/nimba-client.ts";

const PHONE = /^\d{10,15}$/;

const limit = (name: string, fallback: number): number => {
  const value = Number(Deno.env.get(name));
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

const callerIp = (req: Request): string =>
  (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";

const sendCode = (to: string) =>
  NimbaSMSClient.fromEnv().createVerification({
    to,
    message: Deno.env.get("NIMBA_OTP_MESSAGE") || undefined,
    codeLength: limit("NIMBA_OTP_CODE_LENGTH", 6),
    attempts: 3,
    expiryTime: 5,
  });

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, { status: 405 });
  }

  const body = await req.json().catch(() => null);
  const to = formatGuineanNumber(
    typeof body?.to === "string" ? body.to : "",
  );
  if (!PHONE.test(to)) {
    return jsonResponse({ error: "`to` must be a phone number" }, {
      status: 400,
    });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } },
  );
  const { data: requestId, error } = await supabase.rpc(
    "register_otp_request",
    {
      p_phone: to,
      p_ip: callerIp(req),
      p_phone_limit: limit("NIMBA_OTP_PHONE_LIMIT", 5),
      p_ip_limit: limit("NIMBA_OTP_IP_LIMIT", 20),
      p_total_limit: limit("NIMBA_OTP_TOTAL_LIMIT", 500),
    },
  );
  if (error) {
    console.error("register_otp_request failed", error.message);
    return jsonResponse({ error: "Service unavailable" }, { status: 503 });
  }
  if (!requestId) {
    return jsonResponse({ error: "Too many requests", code: "rate_limited" }, {
      status: 429,
    });
  }

  try {
    const result = await sendCode(to);
    const { error: linkError } = await supabase.from("otp_requests")
      .update({ verification_id: result.verificationid }).eq("id", requestId);
    if (linkError) throw new NimbaSMSError(linkError.message);
    return jsonResponse({ verification_id: result.verificationid }, {
      status: 201,
    });
  } catch (err) {
    console.error("send-otp failed", (err as Error).message);
    return jsonResponse({ error: "Code not sent", code: "send_otp_failed" }, {
      status: 502,
    });
  }
});
