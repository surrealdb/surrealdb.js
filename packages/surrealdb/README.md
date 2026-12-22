# surrealdb

The official SurrealDB SDK for JavaScript, with a Promise API.

This package is the Promise entry of [`@surrealdb/effect`](../sdk), which holds the client. Use `@surrealdb/effect` to work with Effect directly.

## Use

```ts
import { RecordId, SurrealClient, surql } from "surrealdb";

await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc", {
    namespace: "app",
    database: "main",
    auth: { username: "root", password: "root" },
    reconnect: { attempts: 10, retryDelayMax: 10_000 },
});

await db.create(new RecordId("person", "tobie"), { content: { name: "Tobie" } });
const [people] = await db.query(surql`SELECT * FROM person WHERE name = ${"Tobie"}`);
```

A program imports nothing from `effect`. Each namespace, database, access method, password, key and token is a string, and `reconnect` takes the `ReconnectOptions` of 2.x. A password, a key or a token may also be a `Secret`, which prints as `<redacted>`. A token the client gives back is an `AccessToken` or a `RefreshToken`, each a `Secret`: `reveal(token)` gives its text where it must leave the program. A rejection is the same tagged error the Effect API fails with, so `instanceof` and `_tag` both work.

The package exports every value of the SurrealQL data model (`RecordId`, `Table`, `DateTime` and the rest), `surql`, the expression helpers with `expr`, and the errors. Coming from 2.x? Read [`MIGRATING.md`](../../MIGRATING.md).
