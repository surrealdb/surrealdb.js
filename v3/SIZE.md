# Size

Written by `bun run v3:size` (decision 28). Each program is bundled for the browser and minified by Bun 1.4.5, with everything it imports inside it, Effect 4.1.7 included, and then gzipped at level 9. The 2.2.2 column is the same program written for 2.2.2, measured from the 2.x code of this branch before it was removed, and carried over from the previous report. No budget is assumed.

| Program | 3.0 gzipped | 3.0 minified | 2.2.2 gzipped | 2.2.2 minified | What the 3.0 program holds |
| --- | --- | --- | --- | --- | --- |
| A minimal WebSocket client | 106.0 KiB | 336.3 KiB | 59.0 KiB | 212.9 KiB | `Surreal.layerWebSocket` and one `query`: the WebSocket transport, the connection machine and the client. |
| The same with a schema | 116.3 KiB | 367.5 KiB | 85.0 KiB | 291.5 KiB | The same client, decoding the answer with an Effect Schema, which the decoder loads with `effect/SchemaParser` when it first runs. 2.2.2 takes the same schema as a Standard Schema. |
| The Promise facade | 110.1 KiB | 349.3 KiB | 59.0 KiB | 212.9 KiB | `connect` of `surrealdb/promise` over the WebSocket layer, and one `query`. Every call of 2.2.2 returns a Promise, so its minimal client is the comparison. |
