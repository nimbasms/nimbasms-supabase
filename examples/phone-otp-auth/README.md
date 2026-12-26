# Phone OTP Authentication

A static page that verifies a phone number with **Nimba SMS**, through the
`send-otp` and `confirm-otp` Edge Functions.

## Flow

1. The user types their phone number; the page calls `send-otp`.
2. Nimba SMS generates the code and sends it. The browser never sees it.
3. The user types the code; the page calls `confirm-otp`.
4. The server checks the code and returns the verified phone number.

Opening a session must happen inside `confirm-otp`, on the server: see
[Hooking into Supabase Auth](../../docs/AUTH_OTP_GUIDE.md#hooking-into-supabase-auth).

## Configuration

Run `supabase db push`, deploy both functions, then replace in `index.html`:

- `SUPABASE_URL` with `https://<project-ref>.supabase.co`
- `SUPABASE_ANON_KEY` with your project's anon key

```bash
supabase secrets set \
  NIMBA_ACCOUNT_SID=xxx \
  NIMBA_AUTH_TOKEN=xxx \
  NIMBA_DEFAULT_SENDER=YourBrand
```

## Run locally

```bash
npx serve examples/phone-otp-auth
# then open http://localhost:3000
```

## Production checklist

- Review the [hourly limits](../../docs/API_REFERENCE.md#post-send-otp).
- Add a captcha in front of `send-otp`.
- Use a Sender ID approved for transactional messages in your Nimba dashboard.
- Localize the SMS body with `NIMBA_OTP_MESSAGE` (`Votre code : <1234>`).
