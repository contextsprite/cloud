# ContextSprite cloud

The hosted pieces of [ContextSprite](https://github.com/contextsprite). None of them ever stores or can read user data.

- **Relay**: a blind pipe between a phone and its box when the phone is away from home. End-to-end encrypted; the relay sees ciphertext and sizes.
- **Push**: content-free wake-ups ("something changed, ask your box").
- **Recovery blobs**: passkey-encrypted blobs the service cannot open.

Nothing is built yet. The first work here is the relay and push in slice 2
(tracked in [hub](https://github.com/contextsprite/hub), issues labelled `in:cloud`).
