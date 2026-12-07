// The push relay: wakes a phone for a box, and learns nothing doing it.
//
// Apple delivers a push only from whoever holds the app's push key, and that
// key cannot sit on every box. A box therefore asks this relay. The request
// names a device's push token and a kind of wake-up (for news, also which
// notice, by number); it carries nothing the box holds, and the phone fetches whatever there is to fetch from its own
// box. The relay stores nothing and logs no request bodies.
//
// It has one more job. It tells the box, and tells the phone inside the
// push, a tag for the public network the box's request came from. A phone
// answers a restarted box without asking its person only when that tag is
// one it saw while the box was at home, so a box that is carried off and
// started elsewhere stays locked.

export interface Env {
  /** The APNs auth key: the contents of the .p8 file. */
  APNS_KEY: string;
  APNS_KEY_ID: string;
  APNS_TEAM_ID: string;
  /** The app's bundle identifier. */
  APNS_TOPIC: string;
  /** Any long random string. Makes network tags meaningless to anyone else. */
  NET_SECRET: string;
  /** Optional rate limiter binding. */
  PUSH_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

/** What the person sees if the app's own code does not get to rewrite it. */
const TEXT: Record<string, { title: string; body: string }> = {
  restart: { title: "Sprite restarted", body: "Open Sprite to unlock it." },
  checkin: { title: "Sprite", body: "Checking in with your box." },
  news: { title: "Sprite", body: "Your box has something for you. Open Sprite to read it." },
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip") ?? "";
    if (request.method === "GET" && url.pathname === "/v1/net") {
      return json(200, { net: await netTag(ip, env.NET_SECRET) });
    }
    if (request.method === "POST" && url.pathname === "/v1/push") {
      return push(request, env, ip);
    }
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Sprite push relay. It carries wake-ups with no content.\n", { headers: { "content-type": "text/plain" } });
    }
    return json(404, { error: "not found" });
  },
};

async function push(request: Request, env: Env, ip: string): Promise<Response> {
  let ask: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > 2048) return json(413, { error: "a wake-up request is small" });
    ask = JSON.parse(text);
  } catch {
    return json(400, { error: "the body is not JSON" });
  }
  const str = (key: string) => (typeof ask[key] === "string" ? (ask[key] as string) : "");
  const [platform, token, kind, box] = [str("platform"), str("token"), str("kind"), str("box_id")];
  const environment = str("environment") || "production";

  if (platform === "fcm") return json(501, { error: "this relay does not send to Android yet" });
  if (platform !== "apns") return json(400, { error: "platform is apns or fcm" });
  if (!/^[0-9a-fA-F]{64,200}$/.test(token)) return json(400, { error: "that is not a device token" });
  if (!(kind in TEXT)) return json(400, { error: "kind is restart, checkin or news" });
  // News names a notice on the box by its number, so the phone can ask its
  // box for the words. A number is all it may be.
  const ref = ask["ref"];
  const numbered = typeof ref === "number" && Number.isInteger(ref) && ref > 0 && ref < 2 ** 53;
  if (kind === "news" ? !numbered : ref !== undefined && ref !== null) return json(400, { error: "ref is a notice's number, and only news has one" });
  if (!/^box_[0-9a-z]{1,40}$/.test(box)) return json(400, { error: "box_id is missing" });
  if (environment !== "production" && environment !== "sandbox") return json(400, { error: "environment is production or sandbox" });

  if (env.PUSH_LIMIT) {
    // A phone is woken a handful of times a day at most; so is a network.
    const [byToken, byNetwork] = await Promise.all([env.PUSH_LIMIT.limit({ key: `t:${token}` }), env.PUSH_LIMIT.limit({ key: `n:${prefix(ip)}` })]);
    if (!byToken.success || !byNetwork.success) return json(429, { error: "too many wake-ups; try again in a minute" });
  }

  const net = await netTag(ip, env.NET_SECRET);
  const host = environment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const news = kind === "news";
  const payload = {
    aps: { alert: TEXT[kind], "mutable-content": 1, "interruption-level": news ? "active" : "passive", ...(news ? { sound: "default" } : {}) },
    sprite: news ? { kind, box, net, ref } : { kind, box, net },
  };
  let sent: Response;
  try {
    sent = await fetch(`https://${host}/3/device/${token.toLowerCase()}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${await providerToken(env)}`,
        "apns-topic": env.APNS_TOPIC,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
        // A second restart replaces the first on screen; each notice stays.
        "apns-collapse-id": `sprite-${kind}-${box}${news ? `-${ref}` : ""}`.slice(0, 64),
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return json(502, { error: "Apple's push service could not be reached" });
  }
  if (sent.ok) return json(200, { net });
  const reason = await sent
    .json()
    .then((b) => String((b as { reason?: string }).reason ?? ""))
    .catch(() => "");
  // The token is no longer good: say so, and the box stops using it.
  if (sent.status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") {
    return json(410, { error: "that device no longer takes pushes for this app" });
  }
  console.error(`apns answered ${sent.status} ${reason}`);
  return json(502, { error: "Apple's push service refused the wake-up" });
}

// ---- which network a request came from ----

/** The network a request came from, coarsely: an IPv4 /24 or an IPv6 /48. */
export function prefix(ip: string): string {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    return "v4:" + ip.split(".").slice(0, 3).join(".");
  }
  if (ip.includes(":")) {
    const [head, tail = ""] = ip.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
    if (groups.length === 8) {
      return "v6:" + groups.slice(0, 3).map((g) => (parseInt(g, 16) || 0).toString(16)).join(":");
    }
  }
  return "unknown";
}

/** A tag for that network that means nothing without the relay's secret. */
export async function netTag(ip: string, secret: string): Promise<string> {
  const where = prefix(ip);
  if (where === "unknown" || !secret) return "";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(where)));
  return [...mac.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- signing in to Apple ----

const b64url = (bytes: Uint8Array | string) => {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

let cached: { token: string; made: number; kid: string; key: string } | undefined;

/** Apple wants the same token reused for 20 to 60 minutes, not one per push. */
export async function providerToken(env: Env, now = Date.now()): Promise<string> {
  const fresh = cached && cached.kid === env.APNS_KEY_ID && cached.key === env.APNS_KEY && Math.abs(now - cached.made) < 40 * 60 * 1000;
  if (cached && fresh) return cached.token;
  const pem = env.APNS_KEY.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64url(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID }));
  const claims = b64url(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) }));
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${claims}`)));
  cached = { token: `${head}.${claims}.${b64url(signature)}`, made: now, kid: env.APNS_KEY_ID, key: env.APNS_KEY };
  return cached.token;
}
