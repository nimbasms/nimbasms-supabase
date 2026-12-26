# API Reference

Every Edge Function in this project is exposed at
`https://<project-ref>.supabase.co/functions/v1/<name>`. Unless noted
otherwise, requests must carry an `Authorization: Bearer <token>` header.

Every function that uses the Nimba account identifies its caller. The public
anon key is refused. Two callers are accepted:

- your backend or a Postgres trigger, with the **service-role key**;
- a signed-in user whose `app_metadata` contains `"nimba_sms": true`.

Grant the flag from a trusted environment, only to people allowed to spend your
SMS credit and read your contacts. Users cannot edit `app_metadata` themselves:

```ts
await admin.auth.admin.updateUserById(userId, {
  app_metadata: { nimba_sms: true },
});
```

The underlying Nimba SMS REST API uses **HTTP Basic auth** with
`NIMBA_ACCOUNT_SID` (username) and `NIMBA_AUTH_TOKEN` (password). The Nimba
dashboard labels these `SERVICE_ID` and `SECRET_TOKEN` respectively.

---

## `POST /send-sms`

The only sending endpoint. Wraps `POST /v1/messages` 1:1.

**Request**

```jsonc
{
  "to": ["224623273737", "224621000000"],   // array of 1..50 phone numbers
  "sender_name": "MyApp",                   // optional → NIMBA_DEFAULT_SENDER
  "message": "Hello, world!"                // required, ≤ 665 chars
}
```

`to` may also be a single string for convenience — the function wraps it into
a 1-element array and returns `wrapped_single: true` so callers can detect
the coercion. Pass an array whenever possible to match the wire contract.

**Response — `200 OK`**

```json
{
  "message_id":     "8f12abc…",
  "batch_id":       "9e3bcd…",
  "recipients":     ["224623273737", "224621000000"],
  "status":         "sent",
  "wrapped_single": false,
  "provider_response": { "messageid": "8f12abc…" }
}
```

**Errors**

| Status | When |
| ------ | ---- |
| `400`  | Invalid body — missing `to`/`message`, malformed JSON, no valid recipients, or more than 50 recipients |
| `401`  | No signed-in user (the anon key alone is refused) |
| `403`  | The user does not hold the `nimba_sms` flag |
| `502`  | Nimba SMS rejected the request — see `error` + `code` fields |
| `500`  | Server is misconfigured (missing `NIMBA_ACCOUNT_SID` / `NIMBA_AUTH_TOKEN`) |

Each successful send writes **one row per recipient** into `public.sms_logs`,
all sharing the same `message_id` and `batch_id`.

---

## `GET /check-balance`

Returns the SMS credit balance. Wraps `GET /v1/accounts`.

**Response — `200 OK`**

```json
{ "balance": { "sms": 1234 } }
```

---

## `GET /get-sendernames`

Lists Sender IDs registered on the account. Wraps `GET /v1/sendernames`.

**Query params** — `limit` (default 100), `offset` (default 0)

**Response — `200 OK`**

```json
{
  "results": [
    { "name": "MyBrand", "status": "accepted" },
    { "name": "Beta",    "status": "pending"  }
  ],
  "next": null
}
```

---

## `GET /list-messages`

Paginated message history from Nimba SMS. Wraps `GET /v1/messages`.

**Query params** — `limit`, `offset`, `search` (free-text), `status` (one of
`sent`, `received`, `failure`, `no_credit`, `not_available`)

**Response — `200 OK`** — Nimba paginated payload `{ results: [...], next, count }`.

---

## `GET /list-contacts`

Lists contacts saved on the Nimba account. Wraps `GET /v1/contacts`.

**Query params** — `limit`, `offset`, `search`

**Response — `200 OK`** — Nimba paginated payload `{ results: [...], next, count }`.

---

## `POST /create-contact`

Creates a contact on the Nimba account. Wraps `POST /v1/contacts`.

**Request**

```jsonc
{
  "numero": "224623000000",   // required
  "name":   "Aisha Camara",   // optional
  "groups": ["clients"]       // optional, array of group slugs/names
}
```

**Response — `201 Created`** — the created contact as returned by Nimba.

---

## `POST /sms-webhook`

Receives delivery reports from Nimba SMS. Authenticated with
`NIMBA_WEBHOOK_SECRET` — NOT a Supabase JWT (`verify_jwt = false` in
`config.toml`). `GET` answers `200` so that Nimba SMS can check the URL.

**Expected payload (from Nimba)**

```json
{
  "messageid": "8f12abc…",
  "contact":   "224623273737",
  "status":    "received",
  "error":     null,
  "metadata":  { "message_type": "API" }
}
```

The function updates the `sms_logs` row matching `(message_id, recipient)`.

**Status mapping**

| Nimba `status` | `sms_logs.status` |
| -------------- | ----------------- |
| `received` | `delivered` |
| `sent` | `sent` |
| `failed`, `failure`, `no_credit`, `not_available` | `failed` |
| anything else | `pending` |

**Signature** — `x-nimba-signature` must equal
`sha256=HMAC-SHA256(secret, "<x-nimba-timestamp>.<raw body>")`, with a timestamp
less than 5 minutes old. When no timestamp is sent, the secret itself is accepted
in a `?secret=` query string. Answers `401` otherwise, and `500` when
`NIMBA_WEBHOOK_SECRET` is not set.

---

## `POST /send-otp`

Public. Triggers Nimba SMS's **managed verification flow**
(`POST /v1/verifications`). Nimba generates the code, sends the SMS, and tracks
the attempts. The returned `verification_id` must be passed to `confirm-otp`.

**Request** — only the phone number is read from the caller.

```json
{ "to": "224623273737" }
```

**Response — `201 Created`**

```json
{ "verification_id": "5efd1356-2d84-4a3e-962f-bc4c29ce0c75" }
```

**Configuration** — project secrets, all optional except the sender:

| Secret | Default | Role |
| ------ | ------- | ---- |
| `NIMBA_DEFAULT_SENDER` | — | Sender name |
| `NIMBA_OTP_MESSAGE` | Nimba template | Text, must contain `<1234>` |
| `NIMBA_OTP_CODE_LENGTH` | `6` | Number of digits, 4 to 8 |
| `NIMBA_OTP_PHONE_LIMIT` | `5` | Codes per phone and per hour |
| `NIMBA_OTP_IP_LIMIT` | `20` | Codes per IP and per hour |
| `NIMBA_OTP_TOTAL_LIMIT` | `500` | Codes per project and per hour |

Raise the last two if many users share an IP or if you expect sign-up peaks.

**Errors** — `400` (invalid phone), `429` (rate limit), `502` (code not sent),
`503` (database unavailable).

---

## `POST /confirm-otp`

Submits the code typed by the user to Nimba's managed verification
(`PATCH /v1/verifications/{verificationid}`).

**Request**

```json
{ "verification_id": "5efd1356-…", "code": 123456 }
```

`code` is sent to Nimba as an integer per the official OpenAPI spec.
This endpoint also accepts a string and parses it.

**Response — `200 OK`**

```json
{ "approved": true,  "status": "approved", "phone": "224623273737" }   // code correct
{ "approved": false, "status": "received" }   // wrong but still has attempts
```

`phone` is the number recorded by `send-otp`, never a value sent by the caller.

`status` mirrors Nimba's enum: `pending`, `sent`, `expired`, `failure`,
`received`, `too_many_attemps`, `approved`, `read`.

**Errors** — `400` (expired, attempts exhausted, malformed code),
`404` (verification ID unknown), `429` (rate limit), `502` (upstream).

---

## Underlying Nimba SMS endpoints

For reference, every Edge Function above wraps exactly one Nimba endpoint:

| Method | Path                                  | Edge Function    |
| ------ | ------------------------------------- | ---------------- |
| POST   | `/v1/messages`                        | `send-sms`       |
| GET    | `/v1/messages`                        | `list-messages`  |
| GET    | `/v1/accounts`                        | `check-balance`  |
| GET    | `/v1/sendernames`                     | `get-sendernames`|
| GET    | `/v1/contacts`                        | `list-contacts`  |
| POST   | `/v1/contacts`                        | `create-contact` |
| POST   | `/v1/verifications`                   | `send-otp`       |
| PATCH  | `/v1/verifications/{verificationid}`  | `confirm-otp`    |

Auth: HTTP Basic with `NIMBA_ACCOUNT_SID` (user) and `NIMBA_AUTH_TOKEN`
(password).
