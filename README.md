# ContextSprite cloud

The hosted pieces of [ContextSprite](https://github.com/contextsprite). None of them ever stores or can read user data.

- **Relay**: a blind pipe between a phone and its box when the phone is away from home. End-to-end encrypted; the relay sees ciphertext and sizes.
- **Push**: content-free wake-ups ("something changed, ask your box").
- **Recovery blobs**: passkey-encrypted blobs the service cannot open.

## Push relay (`push/`)

A Cloudflare Worker. A box asks it to wake a phone:

```
POST /v1/push   {"platform":"apns","token":"<device token>","environment":"production","kind":"restart","box_id":"box_…"}
GET  /v1/net    which network the relay sees the caller on, as a tag
```

It accepts only the kinds `restart`, `checkin` and `news`, sends Apple a fixed
line of text for each, and refuses anything else. `news` also takes `ref`, a
whole number: which of the box's notices this is about. The phone asks its
own box for the words. So there is no field a box could put content in. It stores nothing and logs no request bodies. What it can
see: that some address asked for some phone to be woken, and when.

The tag in `/v1/net`, which is also inside every push, is a keyed hash of the
caller's network (an IPv4 /24 or an IPv6 /48). A phone uses it to tell
whether a restarted box is where it was when the phone last trusted it.

Run the tests with `npm test` in `push/` (Node 24 or later). To deploy your
own: set the secrets named in `push/wrangler.jsonc`, then `wrangler deploy`,
and point boxes at it with `SPRITE_PUSH_URL`.

Not built yet: the pass-through relay, pushes to Android, recovery blobs.
