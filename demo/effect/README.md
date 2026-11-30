# Effect demo

A small shop built on `@surrealdb/effect`: an HTTP API with products of limited stock, orders placed in transactions, and a live feed of purchases over Server-Sent Events.

```sh
bun run build:node        # once, for the embedded engine
bun run demo:effect
```

The script opens the shop on an embedded in-memory database, then drives it the way customers would:

- Twelve customers order the last five lamps at once. Each order is an interactive transaction which reads the stock, checks it and takes it; racing transactions conflict, and the losers are retried with `Effect.retry` until they see the stock the winners left. Exactly five are sold.
- An unknown product, a quantity of zero and too large an order each come back as a status code, from a domain error, a schema error or a `SurrealError` reason.
- A dashboard watching `/orders/feed` sees every purchase live.

To run it against a server instead of the embedded engine:

```sh
surreal start --user root --pass root memory
SURREAL_URL=ws://127.0.0.1:8000/rpc SURREAL_USER=root SURREAL_PASS=root bun run demo:effect
```

| File | What it holds |
| --- | --- |
| `shop.ts` | The domain: schemas, errors, and the operations, as Effects which need `SurrealClient` |
| `server.ts` | The HTTP API, mapping every failure to a status code, and the live feed as Server-Sent Events |
| `demo.ts` | The layer, from `Config`, and the scripted customers |
