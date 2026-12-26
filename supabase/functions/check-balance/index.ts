// GET /functions/v1/check-balance
//
// Returns the SMS credit balance of the configured Nimba SMS account.
// 1:1 mapping with `GET /v1/accounts`. Use `get-sendernames` to list approved
// Sender IDs.

import { requireAccess } from "../_shared/auth.ts";
import { handlePreflight, jsonResponse } from "../_shared/cors.ts";
import { NimbaSMSClient, NimbaSMSError } from "../_shared/nimba-client.ts";

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, { status: 405 });
  }

  const caller = await requireAccess(req);
  if (caller instanceof Response) return caller;

  let client: NimbaSMSClient;
  try {
    client = NimbaSMSClient.fromEnv();
  } catch (err) {
    return jsonResponse(
      { error: (err as Error).message, code: "configuration_error" },
      { status: 500 },
    );
  }

  try {
    const balance = await client.getBalance();
    return jsonResponse({ balance });
  } catch (err) {
    const e = err as NimbaSMSError;
    const status = e.status && e.status >= 400 ? e.status : 502;
    return jsonResponse(
      { error: e.message, code: e.code ?? "fetch_failed" },
      { status },
    );
  }
});
