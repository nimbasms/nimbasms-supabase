import { assert, assertEquals } from "jsr:@std/assert@1";
import { hmacHex, isAuthenticWebhook } from "../_shared/webhook-signature.ts";

type Handler = (req: Request) => Response | Promise<Response>;

const SERVICE_KEY = "service-role-key";
const SECRET = "webhook-secret";
const USERS: Record<string, unknown> = {
  staff: { id: "u-1", app_metadata: { nimba_sms: true } },
  visitor: { id: "u-2", app_metadata: {}, user_metadata: { nimba_sms: true } },
  truthy: { id: "u-3", app_metadata: { nimba_sms: "true" } },
};

Object.entries({
  SUPABASE_URL: "https://project.test",
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  NIMBA_ACCOUNT_SID: "sid",
  NIMBA_AUTH_TOKEN: "token",
  NIMBA_DEFAULT_SENDER: "NIMBA",
  NIMBA_WEBHOOK_SECRET: SECRET,
}).forEach(([name, value]) => Deno.env.set(name, value));

let calls: { url: string; method: string; body: string }[] = [];
let replies: Record<string, unknown> = {};

globalThis.fetch = async (input, init) => {
  const req = new Request(input as Request | string, init);
  const url = new URL(req.url);
  if (url.pathname === "/auth/v1/user") {
    const token = (req.headers.get("Authorization") ?? "").slice(7);
    return Response.json(USERS[token] ?? {}, {
      status: USERS[token] ? 200 : 401,
    });
  }
  calls.push({ url: req.url, method: req.method, body: await req.text() });
  const reply = url.host === "project.test"
    ? replies[url.pathname] ?? null
    : replies.nimba ?? {};
  return Response.json(reply, { headers: { "content-range": "0-0/1" } });
};

async function load(name: string): Promise<Handler> {
  let handler: Handler | undefined;
  const serve = Deno.serve;
  Object.assign(Deno, { serve: (fn: Handler) => (handler = fn) });
  await import(`../${name}/index.ts`);
  Object.assign(Deno, { serve });
  return handler!;
}

const PROTECTED: [string, string, unknown?][] = [
  ["check-balance", "GET"],
  ["get-sendernames", "GET"],
  ["list-messages", "GET"],
  ["list-contacts", "GET"],
  ["create-contact", "POST", { numero: "224620000000" }],
  ["send-sms", "POST", { to: ["224620000000"], message: "Bonjour" }],
];

const handlers = new Map<string, Handler>();
for (
  const name of [
    ...PROTECTED.map(([fn]) => fn),
    "send-otp",
    "confirm-otp",
    "sms-webhook",
  ]
) handlers.set(name, await load(name));

function invoke(
  name: string,
  { method = "POST", token, body, headers = {}, query = "" }: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
    query?: string;
  } = {},
) {
  calls = [];
  return handlers.get(name)!(
    new Request(`https://project.test/functions/v1/${name}${query}`, {
      method,
      headers: token
        ? { ...headers, Authorization: `Bearer ${token}` }
        : headers,
      body: typeof body === "string" || body === undefined
        ? body as string | undefined
        : JSON.stringify(body),
    }),
  );
}

for (const [name, method, body] of PROTECTED) {
  for (
    const [token, status] of [
      [undefined, 401],
      ["anon", 401],
      ["visitor", 403],
      ["truthy", 403],
    ] as const
  ) {
    Deno.test(`${name} refuses ${token ?? "no token"}`, async () => {
      assertEquals(
        (await invoke(name, { method, body, token })).status,
        status,
      );
      assertEquals(calls, []);
    });
  }
  for (const token of ["staff", SERVICE_KEY]) {
    Deno.test(`${name} accepts ${token}`, async () => {
      assert((await invoke(name, { method, body, token })).ok);
      assert(calls.some(({ url }) => url.startsWith("https://api.nimbasms")));
    });
  }
}

Deno.test("send-otp only takes the phone from the caller", async () => {
  replies = {
    "/rest/v1/rpc/register_otp_request": "r-1",
    nimba: { verificationid: "v-1" },
  };
  const res = await invoke("send-otp", {
    body: { to: "620000000", sender_name: "BANK", message: "<1234> evil" },
  });
  assertEquals([res.status, await res.json()], [201, {
    verification_id: "v-1",
  }]);
  const sent = calls.find(({ url }) => url.endsWith("/verifications"))!;
  assertEquals(JSON.parse(sent.body), {
    to: "224620000000",
    sender_name: "NIMBA",
    expiry_time: 5,
    attempts: 3,
    code_length: 6,
  });
});

Deno.test("send-otp stops at the rate limit", async () => {
  replies = {};
  const res = await invoke("send-otp", { body: { to: "620000000" } });
  assertEquals(res.status, 429);
  assert(!calls.some(({ url }) => url.includes("nimbasms")));
});

for (const body of ["{", "null", { to: ["620000000"] }, { to: "12" }]) {
  Deno.test(`send-otp rejects ${JSON.stringify(body)}`, async () => {
    assertEquals((await invoke("send-otp", { body })).status, 400);
    assertEquals(calls, []);
  });
}

Deno.test("confirm-otp returns the recorded phone", async () => {
  replies = {
    nimba: { status: "approved" },
    "/rest/v1/otp_requests": [{ phone: "224620000000" }],
  };
  const body = { verification_id: "v-1", code: 123456, phone: "224699999999" };
  const res = await invoke("confirm-otp", { body });
  assertEquals((await res.json()).phone, "224620000000");
});

Deno.test("confirm-otp refuses a verification it did not start", async () => {
  replies = { nimba: { status: "approved" }, "/rest/v1/otp_requests": [] };
  const body = { verification_id: "other", code: 123456 };
  assertEquals((await invoke("confirm-otp", { body })).status, 404);
});

const REPORT = JSON.stringify({
  messageid: "m-1",
  contact: "+224620000000",
  status: "received",
});

async function signed(body: string, age = 0, secret = SECRET) {
  const stamp = String(Math.floor(Date.now() / 1000) - age);
  return {
    "x-nimba-timestamp": stamp,
    "x-nimba-signature": `sha256=${await hmacHex(secret, `${stamp}.${body}`)}`,
  };
}

Deno.test("sms-webhook accepts a signed report", async () => {
  const headers = await signed(REPORT);
  const res = await invoke("sms-webhook", { body: REPORT, headers });
  assertEquals(res.status, 200);
});

Deno.test("sms-webhook still accepts the secret in the URL", async () => {
  const query = `?secret=${SECRET}`;
  assertEquals(
    (await invoke("sms-webhook", { body: REPORT, query })).status,
    200,
  );
});

Deno.test("sms-webhook answers the registration probe", async () => {
  assertEquals((await invoke("sms-webhook", { method: "GET" })).status, 200);
});

Deno.test("sms-webhook refuses forged or replayed reports", async () => {
  const attempts = [
    {},
    { "x-nimba-signature": "wrong" },
    await signed("{}"),
    await signed(REPORT, 301),
    await signed(REPORT, -301),
    await signed(REPORT, 0, "other"),
    { ...await signed(REPORT), "x-nimba-timestamp": "" },
    { "x-nimba-timestamp": "1", "x-nimba-signature": SECRET },
  ];
  for (const headers of attempts) {
    const res = await invoke("sms-webhook", {
      body: REPORT,
      headers: headers as Record<string, string>,
    });
    assertEquals(res.status, 401);
    assertEquals(calls, []);
  }
});

Deno.test("sms-webhook refuses everything without a secret", async () => {
  Deno.env.delete("NIMBA_WEBHOOK_SECRET");
  const res = await invoke("sms-webhook", { body: REPORT, query: "?secret=" });
  Deno.env.set("NIMBA_WEBHOOK_SECRET", SECRET);
  assertEquals(res.status, 500);
});

Deno.test("signature matches a vector computed by Python", async () => {
  const req = new Request("https://project.test/", {
    headers: {
      "x-nimba-timestamp": "1700000000",
      "x-nimba-signature":
        "sha256=49f24e537407743fa4a0242bb63b94b9a47ee99cbbe071ccd8a22550ae411686",
    },
  });
  assert(await isAuthenticWebhook(req, '{"a":1}', "secret", 1700000000_000));
});
