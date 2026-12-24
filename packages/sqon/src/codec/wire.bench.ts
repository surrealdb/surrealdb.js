import { bench, do_not_optimize, run, summary } from "mitata";
import { DateTime } from "../value/datetime.ts";
import { RecordId } from "../value/record-id.ts";
import { U8 } from "../value/sized.ts";
import { CborCodec } from "./cbor/codec.ts";
import { JsonCodec } from "./json/codec.ts";
import { ShapedCodec } from "./shaped/codec.ts";

// Run with: bun run src/codec/wire.bench.ts
//
// What the strict wire check (decision 26) costs a request that passes it: one statement's rows
// encoded by every codec, and decoded back, where the check does not run. `v3/SPEED.md` records
// the numbers from before the check and after it, measured with this file on each.

const ROWS = 10_000;

const people = Array.from({ length: ROWS }, (_, i) => ({
    active: i % 3 !== 0,
    age: new U8(18 + (i % 60)),
    created: new DateTime([BigInt(1_700_000_000 + i), BigInt((i * 7919) % 1_000_000_000)]),
    email: `person${i}@example.com`,
    id: new RecordId("person", i),
    name: `Person Number ${i}`,
    ...(i % 2 === 0 ? { nickname: `p${i}` } : {}),
    score: (i % 1000) / 7,
    tags: ["a", `t${i % 17}`],
}));

const cbor = new CborCodec({});
const cbor2 = new CborCodec({ version: 2 });
const shaped = new ShapedCodec({});
const json = new JsonCodec({});

const cborBytes = cbor.encode(people);
const jsonTree = json.encode(people);

summary(() => {
    bench("cbor encode", () => do_not_optimize(cbor.encode(people)));
    bench("cbor.2 encode", () => do_not_optimize(cbor2.encode(people)));
    bench("shaped encode", () => do_not_optimize(shaped.encode(people)));
    bench("json encode", () => do_not_optimize(json.encode(people)));
    bench("cbor decode", () => do_not_optimize(cbor.decode(cborBytes)));
    bench("json decode", () => do_not_optimize(json.decode(jsonTree)));
});

await run({ format: "markdown" });
