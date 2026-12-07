import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { netTag, prefix, providerToken, type Env } from "../src/worker.ts";

async function testEnv(): Promise<{ env: Env; publicKey: CryptoKey }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  // A throwaway key made for this test run, wrapped the way Apple's .p8 file is.
  const label = ["PRIVATE", "KEY"].join(" ");
  const pem = `-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...der))}\n-----END ${label}-----\n`;
  return { env: { APNS_KEY: pem, APNS_KEY_ID: "KEYID12345", APNS_TEAM_ID: "TEAMID1234", APNS_TOPIC: "com.example.app", NET_SECRET: "test-secret" }, publicKey: pair.publicKey };
}

const TOKEN = "ab".repeat(32);
const ask = (body: unknown, ip = "203.0.113.7") =>
  new Request("https://push.example/v1/push", { method: "POST", headers: { "cf-connecting-ip": ip }, body: JSON.stringify(body) });
const good = { platform: "apns", token: TOKEN, environment: "sandbox", kind: "restart", box_id: "box_0123456789abcdef" };

/** Stand in for Apple: record what is sent, answer as told. */
function apple(status = 200, reason = "") {
  const calls: { url: string; headers: Headers; body: any }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return new Response(status === 200 ? "" : JSON.stringify({ reason }), { status });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

test("a network is a /24 or a /48, and its tag needs the secret", async () => {
  assert.equal(prefix("203.0.113.7"), "v4:203.0.113");
  assert.equal(prefix("203.0.113.200"), "v4:203.0.113");
  assert.equal(prefix("2001:db8:1234:5678::1"), "v6:2001:db8:1234");
  assert.equal(prefix("2001:0db8:1234::"), "v6:2001:db8:1234");
  assert.equal(prefix("::1"), "v6:0:0:0");
  assert.equal(prefix(""), "unknown");
  const home = await netTag("203.0.113.7", "s1");
  assert.match(home, /^[0-9a-f]{16}$/);
  assert.equal(home, await netTag("203.0.113.99", "s1"), "the same network gives the same tag");
  assert.notEqual(home, await netTag("198.51.100.7", "s1"), "another network gives another");
  assert.notEqual(home, await netTag("203.0.113.7", "s2"), "and the tag means nothing without the secret");
  assert.equal(await netTag("", "s1"), "");
});

test("a wake-up reaches Apple signed, and carries nothing but its kind", async () => {
  const { env, publicKey } = await testEnv();
  const fake = apple();
  try {
    const resp = await worker.fetch(ask(good), env);
    assert.equal(resp.status, 200);
    const net = await netTag("203.0.113.7", "test-secret");
    assert.deepEqual(await resp.json(), { net });

    const [call] = fake.calls;
    assert.equal(call.url, `https://api.sandbox.push.apple.com/3/device/${TOKEN}`);
    assert.equal(call.headers.get("apns-topic"), "com.example.app");
    assert.equal(call.headers.get("apns-push-type"), "alert");
    assert.deepEqual(call.body, {
      aps: { alert: { title: "Sprite restarted", body: "Open Sprite to unlock it." }, "mutable-content": 1, "interruption-level": "passive" },
      sprite: { kind: "restart", box: "box_0123456789abcdef", net },
    });

    const [head, claims, signature] = call.headers.get("authorization")!.replace("bearer ", "").split(".");
    const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    assert.deepEqual(JSON.parse(new TextDecoder().decode(decode(head))), { alg: "ES256", kid: "KEYID12345" });
    assert.equal(JSON.parse(new TextDecoder().decode(decode(claims))).iss, "TEAMID1234");
    assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, decode(signature), new TextEncoder().encode(`${head}.${claims}`)));

    await worker.fetch(ask({ ...good, environment: "production" }), env);
    assert.ok(fake.calls[1].url.startsWith("https://api.push.apple.com/"));
    assert.equal(fake.calls[1].headers.get("authorization"), call.headers.get("authorization"), "the sign-in token is reused");
  } finally {
    fake.restore();
  }
});

test("news names a notice by number, makes a sound, and does not replace other news", async () => {
  const { env } = await testEnv();
  const fake = apple();
  try {
    assert.equal((await worker.fetch(ask({ ...good, kind: "news", ref: 41 }), env)).status, 200);
    const net = await netTag("203.0.113.7", "test-secret");
    const [call] = fake.calls;
    assert.deepEqual(call.body, {
      aps: {
        alert: { title: "Sprite", body: "Your box has something for you. Open Sprite to read it." },
        "mutable-content": 1,
        "interruption-level": "active",
        sound: "default",
      },
      sprite: { kind: "news", box: "box_0123456789abcdef", net, ref: 41 },
    });
    assert.equal(call.headers.get("apns-collapse-id"), "sprite-news-box_0123456789abcdef-41");
  } finally {
    fake.restore();
  }
});

test("the sign-in token is made again after forty minutes", async () => {
  const { env } = await testEnv();
  const first = await providerToken(env, 1_000_000_000_000);
  assert.equal(await providerToken(env, 1_000_000_000_000 + 39 * 60_000), first);
  assert.notEqual(await providerToken(env, 1_000_000_000_000 + 41 * 60_000), first);
});

test("requests that are not wake-ups are refused before Apple hears of them", async () => {
  const { env } = await testEnv();
  const fake = apple();
  try {
    const status = async (body: unknown) => (await worker.fetch(ask(body), env)).status;
    assert.equal(await status({ ...good, token: "not-a-token" }), 400);
    assert.equal(await status({ ...good, kind: "You have mail from Samira" }), 400);
    assert.equal(await status({ ...good, box_id: "" }), 400);
    assert.equal(await status({ ...good, kind: "news" }), 400);
    assert.equal(await status({ ...good, kind: "news", ref: "Samira wrote" }), 400);
    assert.equal(await status({ ...good, kind: "news", ref: 1.5 }), 400);
    assert.equal(await status({ ...good, ref: 4 }), 400);
    assert.equal(await status({ ...good, platform: "carrier-pigeon" }), 400);
    assert.equal(await status({ ...good, platform: "fcm" }), 501);
    assert.equal(await status({ ...good, environment: "staging" }), 400);
    assert.equal(await status({ ...good, note: "x".repeat(3000) }), 413);
    assert.equal((await worker.fetch(new Request("https://push.example/v1/push", { method: "POST", body: "{" }), env)).status, 400);
    assert.equal((await worker.fetch(new Request("https://push.example/v1/elsewhere"), env)).status, 404);
    assert.equal(fake.calls.length, 0);
  } finally {
    fake.restore();
  }
});

test("a dead token and a refusal from Apple are told apart", async () => {
  const { env } = await testEnv();
  for (const [status, reason, expected] of [[410, "Unregistered", 410], [400, "BadDeviceToken", 410], [403, "InvalidProviderToken", 502], [503, "", 502]] as const) {
    const fake = apple(status, reason);
    try {
      assert.equal((await worker.fetch(ask(good), env)).status, expected, `${status} ${reason}`);
    } finally {
      fake.restore();
    }
  }
});

test("too many wake-ups for one phone or from one network are refused", async () => {
  const { env } = await testEnv();
  const seen: string[] = [];
  const limited = { ...env, PUSH_LIMIT: { limit: async ({ key }: { key: string }) => (seen.push(key), { success: !key.startsWith("t:") }) } };
  const fake = apple();
  try {
    assert.equal((await worker.fetch(ask(good), limited)).status, 429);
    assert.deepEqual(seen.sort(), ["n:v4:203.0.113", `t:${TOKEN}`]);
    assert.equal(fake.calls.length, 0);
  } finally {
    fake.restore();
  }
});

test("the box can ask which network it is seen on", async () => {
  const { env } = await testEnv();
  const resp = await worker.fetch(new Request("https://push.example/v1/net", { headers: { "cf-connecting-ip": "203.0.113.7" } }), env);
  assert.deepEqual(await resp.json(), { net: await netTag("203.0.113.7", "test-secret") });
});
