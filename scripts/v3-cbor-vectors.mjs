/** Check #746 against the actual builds. Use --standalone to check the
 * independently released decoder, with exactly the same assertions. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as raw from "@surrealdb/cbor";
import { CborCodec as Sdk } from "../packages/sdk/dist/index.mjs";
import { CborCodec as Sqon } from "../packages/sqon/dist/sqon.mjs";

const vectors = [
    ["bytes", "5f42010243030405ff", [1, 2, 3, 4, 5]],
    ["text", "7f657374726561646d696e67ff", "streaming"],
    ["definite bytes", "450102030405", [1, 2, 3, 4, 5]],
    ["definite text", "6973747265616d696e67", "streaming"],
];
const version = JSON.parse(
    readFileSync(new URL("../node_modules/@surrealdb/cbor/package.json", import.meta.url), "utf8"),
).version;
const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === "--standalone"));
const codecs = args.length
    ? [[`@surrealdb/cbor ${version}`, raw]]
    : [1, 2].flatMap((version) => [
          [`SDK ${version}`, new Sdk({ version })],
          [`SQON ${version}`, new Sqon({ version })],
      ]);
const read = (value) => (typeof value === "string" ? value : [...new Uint8Array(value)]);
let failed = 0;
for (const [name, codec] of codecs) {
    for (const [kind, hex, expected] of vectors) {
        const decoded = codec.decode(new Uint8Array(Buffer.from(hex, "hex")));
        const roundTrip = codec.decode(codec.encode(decoded));
        for (const [phase, actual] of [
            ["read", read(decoded)],
            ["round trip", read(roundTrip)],
        ]) {
            try {
                assert.deepEqual(actual, expected);
            } catch {
                console.error(
                    name,
                    kind,
                    phase,
                    "expected length",
                    expected.length,
                    "got",
                    actual.length,
                );
                failed++;
            }
        }
    }
}
assert.equal(failed, 0, "CBOR string value mismatches");
console.log(codecs.length * vectors.length * 2, "checks passed");
