# Phone OTP Authentication Guide

Nimba generates, stores and verifies the code. Your app only calls the
`send-otp` and `confirm-otp` Edge Functions. A runnable page lives in
[`examples/phone-otp-auth`](../examples/phone-otp-auth).

> Earlier versions of this guide described a custom flow where the browser
> generated the code and stored its hash. Anyone could validate any phone number
> with it. Remove it if you deployed it: see
> [Upgrading](../README.md#upgrading-from-an-earlier-version).

## How it works

```
┌──────────┐  1. POST send-otp { to: "224..." }   ┌──────────────┐
│ Browser  │ ──────────────────────────────────▶ │ Edge Function │
│          │                                     │   send-otp    │
│          │                                     └──────┬───────┘
│          │                                            │ POST /v1/verifications
│          │                                            ▼
│          │                                       Nimba SMS API
│          │                                            │
│          │   2. ← { verification_id: "uuid" }         │
│          │                                            │
│          │   3. ← (user receives SMS)                 │
│          │                                            │
│          │  4. POST confirm-otp { verification_id, code: 123456 }
│          │ ──────────────────────────────────▶ Edge Function
│          │                                       confirm-otp
│          │                                            │ PATCH /v1/verifications/{id}
│          │                                            ▼
│          │                                       Nimba SMS API
│          │                                            │
│          │   5. ← { approved: true, status: "approved" }
└──────────┘
```

Client-side sketch (vanilla JS + supabase-js):

```ts
import { createClient } from "@supabase/supabase-js";
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// Step 1 — request OTP delivery
const { data: send } = await supabase.functions.invoke("send-otp", {
  body: { to: "224620000000" },
});
const verificationId = send.verification_id;
// Persist `verificationId` in component state (or sessionStorage).

// Step 2 — submit the code the user typed
const { data: check } = await supabase.functions.invoke("confirm-otp", {
  body: { verification_id: verificationId, code: 123456 },
});
if (check.approved) {
  // The result is only informative here: anyone can fake it in a browser.
  // Open the session on the server (see "Hooking into Supabase Auth").
}
```

Nimba's enum (`check.status`) tells you *why* a verification didn't pass:

| `status`            | Meaning |
| ------------------- | ------- |
| `pending`           | Queued for delivery |
| `sent`              | Carrier accepted the SMS |
| `received`          | Wrong code submitted (still has attempts) |
| `expired`           | TTL elapsed before approval |
| `too_many_attemps`  | Attempt cap reached |
| `failure`           | Send failed (no balance, invalid sender, etc.) |
| `approved`          | ✅ Code correct — proceed to sign-in |
| `read`              | Verification read (WhatsApp channel only) |

---

## Security checklist

1. **Generate codes on the server.** Never let a browser create, hash or store a
   code: whoever creates it can validate any number.
2. **Tune the limits.** `send-otp` allows 5 codes per phone, 20 per IP and 500
   per project every hour. See the [API reference](API_REFERENCE.md#post-send-otp).
3. **Add a captcha** in front of `send-otp` if your sign-up form is public.
4. **Use a transactional Sender ID.** Marketing Sender IDs are often rate-
   limited or blocked by carriers in West Africa.

## Hooking into Supabase Auth

Once the code is approved, you still need a Supabase session. Open it **inside
`confirm-otp`**, with the `phone` that the function reads from `otp_requests`.
Never write a separate function that takes a phone number or an `approved` flag
from the browser. Two common options:

### Option A — Email-shaped phone alias

Create or look up a user whose email is `<digits>@phone.local`, then use the
admin API to issue a magic-link or password sign-in. The function holding the
service-role key can call:

```ts
const { data, error } = await admin.auth.admin.generateLink({
  type: "magiclink",
  email: `${phone.replace(/\D/g, "")}@phone.local`,
});
```

Return `data.properties.action_link` to the client and let `supabase-js` consume it.

### Option B — Sign with a Supabase Auth Hook

Use [Auth Hooks](https://supabase.com/docs/guides/auth/auth-hooks)
(`MFAVerificationAttempt`, `CustomAccessToken`) to attach the verified phone
to an existing user. This keeps your sign-up flow inside Supabase Auth and
delegates only SMS delivery to Nimba.

## Localization

In West Africa, codes mixed with French context perform best:

```
Votre code Nimba: 482 391. Valide 5 minutes.
```

Tip: include a space every 3 digits — easier to type from memory.

## Troubleshooting

| Symptom                                                      | Likely cause |
| ------------------------------------------------------------ | ------------ |
| `"sender_name is required"` from `send-sms` / `send-otp`     | `NIMBA_DEFAULT_SENDER` not set, or the dashboard hasn't approved it yet |
| SMS shows as `sent` but never `delivered`                    | Webhook URL not configured in Nimba, or `NIMBA_WEBHOOK_SECRET` mismatch |
| `send-otp` 400 with "Le motif n'est pas présent dans le message" | `NIMBA_OTP_MESSAGE` is missing the `<1234>` placeholder Nimba uses to inject the code |
| `confirm-otp` returns `status: "too_many_attemps"`           | Caller exceeded the `attempts` cap (3–10) configured at send time — restart the flow |
| `confirm-otp` returns `status: "expired"`                    | More than `expiry_time` minutes elapsed since `send-otp` — restart the flow |
| `send-otp` returns `429`                                      | Hourly limit reached for this phone, IP or project |
