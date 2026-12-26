// POST /functions/v1/sms-webhook
//
// Receives delivery reports from Nimba SMS and updates the matching row in
// `public.sms_logs`. The Nimba payload looks like:
//
//   { "messageid": "...", "contact": "224...", "status": "received"|"failed",
//     "error": "...", "metadata": { ... } }
//
// Because one `messageid` may map to several `sms_logs` rows (one per
// recipient in a batch send), we update the row matching BOTH `message_id`
// AND `contact`.
//
// Requests are authenticated with `NIMBA_WEBHOOK_SECRET`, the webhook secret of
// your Nimba SMS account: see `_shared/webhook-signature.ts`. Without it, every
// request is refused.
//
// `verify_jwt` is disabled for this function (see supabase/config.toml).

import { createClient } from "npm:@supabase/supabase-js@2.46.1";
import { handlePreflight, jsonResponse } from "../_shared/cors.ts";
import { formatGuineanNumber } from "../_shared/nimba-client.ts";
import { isAuthenticWebhook } from "../_shared/webhook-signature.ts";
import type { NimbaWebhookPayload, SmsLogStatus } from "../_shared/types.ts";

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  // Nimba SMS checks that the URL answers before saving it.
  if (req.method === "GET") return jsonResponse({ ok: true });
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, { status: 405 });
  }

  const secret = Deno.env.get("NIMBA_WEBHOOK_SECRET");
  if (!secret) {
    console.error("NIMBA_WEBHOOK_SECRET is not set: request refused.");
    return jsonResponse({ error: "Server misconfigured" }, { status: 500 });
  }
  const rawBody = await req.text();
  if (!(await isAuthenticWebhook(req, rawBody, secret))) {
    return jsonResponse({ error: "Unauthorized" }, { status: 401 });
  }

  let payload: NimbaWebhookPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, { status: 400 });
  }

  const messageId = payload.messageid;
  const contactRaw = payload.contact;
  const providerStatus = payload.status;
  if (!messageId || !contactRaw || !providerStatus) {
    return jsonResponse(
      { error: "Missing required fields (messageid, contact, status)" },
      { status: 400 },
    );
  }
  // Normalize to the same wire format we store (bare digits, e.g. `224...`).
  const contact = formatGuineanNumber(contactRaw);

  // ── Map Nimba's status vocabulary to ours ───────────────────────────────
  let mapped: SmsLogStatus;
  switch (providerStatus) {
    case "received":
      mapped = "delivered";
      break;
    case "failed":
    case "failure":
    case "no_credit":
    case "not_available":
      mapped = "failed";
      break;
    case "sent":
      mapped = "sent";
      break;
    default:
      mapped = "pending";
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } },
  );

  const update: Record<string, unknown> = {
    status: mapped,
    error: payload.error ?? null,
  };
  if (mapped === "delivered") update.delivered_at = new Date().toISOString();

  // Update the specific recipient row inside the batch.
  const { error, count } = await supabase
    .from("sms_logs")
    .update(update, { count: "exact" })
    .eq("message_id", messageId)
    .eq("recipient", contact);

  if (error) {
    console.error("sms_logs update failed", error);
    return jsonResponse({ error: "Database update failed" }, { status: 500 });
  }

  return jsonResponse({ ok: true, updated: count ?? 0 });
});
