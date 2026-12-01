/**
 * Defect D30 of `v3/DEFECTS.md`: 2.2.2 wrote a record id's number key as `String(num)`, so a key
 * that is not an integer of `i64` got text that names another record or none: `person:1.5` and
 * `person:NaN`, which the server refuses, `person:⟨1e+21⟩` and `person:⟨9223372036854775808⟩`,
 * the text of a string key, and `person:-9223372036854775809`, which the server reads as one.
 * That text reaches the server whenever a `StringRecordId` is made from a `RecordId`.
 *
 * The key is now written by the server's rule (`escapeIdPart` in `sqon/src/utils/escape.ts`):
 * a number key is an integer of `i64`, in digits, and nothing else is a number key; a string key
 * is delimited wherever the server delimits it. A literal with a fraction does not compile
 * (`typecheck/values/record-id.ts`); the rest is shown here, against the protocol's vectors and
 * the answers SurrealDB 3.3.4 gave.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
    BoundIncluded,
    CborCodec,
    escapeIdPart,
    escapeNumber,
    InvalidRecordIdError,
    RecordId,
    RecordIdRange,
    type RecordIdValue,
    StringRecordId,
} from "@surrealdb/sqon";
import fc from "fast-check";
import { parse } from "yaml";

const MIN_I64 = -(2n ** 63n);
const MAX_I64 = 2n ** 63n - 1n;

/** A record id vector of the protocol: its value's text, as SurrealQL, and its CBOR */
interface TextVector {
    readonly name: string;
    readonly kind: string;
    readonly surql?: string;
    readonly cbor: string;
}

function protocolVectors(): readonly TextVector[] {
    for (let dir = import.meta.dir; dir !== dirname(dir); dir = dirname(dir)) {
        const file = join(dir, "node_modules/@surrealdb/protocol/spec/vectors/cbor.yaml");
        if (existsSync(file)) {
            const { vectors }: { vectors: TextVector[] } = parse(readFileSync(file, "utf8"));
            return vectors;
        }
    }
    throw new Error("@surrealdb/protocol is not installed");
}

const bytes = (hex: string) =>
    Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16));

/**
 * The canonical vectors whose key is a scalar or a range, where the protocol's text is the SDK's
 * text exactly. An array or object key is written by `toSurqlString`, with spaces and `s"..."`,
 * which the server reads as the same key (below), so its text is not compared.
 */
const exact = [
    "record-id-string-key",
    "record-id-int-key",
    "record-id-negative-int-key",
    "record-id-numeric-string-key",
    "record-id-string-key-with-space",
    "record-id-uuid-key",
    "record-id-range-key",
    "record-id-range-key-unbounded-start",
    "record-id-table-needs-escaping",
] as const;

/**
 * What SurrealDB 3.3.4 answered for a key: the text it writes for it with
 * `<string> type::record("person", key)`, and, for the text the SDK writes, what key it reads
 * back from it with `record::id(...)`. Its delimiter is a backtick where the SDK's is `⟨⟩`, which
 * every supported version reads.
 */
interface ServerKey {
    readonly key: RecordIdValue;
    readonly sdk: string;
    readonly server: string;
}

const serverKeys: readonly ServerKey[] = [
    { key: "alice", sdk: "person:alice", server: "person:alice" },
    { key: "a b", sdk: "person:⟨a b⟩", server: "person:`a b`" },
    { key: "a⟩b", sdk: "person:`a⟩b`", server: "person:`a⟩b`" },
    { key: "123", sdk: "person:⟨123⟩", server: "person:`123`" },
    { key: "-1", sdk: "person:⟨-1⟩", server: "person:`-1`" },
    { key: "0", sdk: "person:⟨0⟩", server: "person:`0`" },
    { key: "1.5", sdk: "person:⟨1.5⟩", server: "person:`1.5`" },
    {
        key: "9223372036854775808",
        sdk: "person:⟨9223372036854775808⟩",
        server: "person:`9223372036854775808`",
    },
    { key: "_", sdk: "person:⟨_⟩", server: "person:`_`" },
    { key: "_a", sdk: "person:_a", server: "person:_a" },
    { key: "a_1", sdk: "person:a_1", server: "person:a_1" },
    { key: "NaN", sdk: "person:⟨NaN⟩", server: "person:`NaN`" },
    { key: "Infinity", sdk: "person:⟨Infinity⟩", server: "person:`Infinity`" },
    { key: "inf", sdk: "person:inf", server: "person:inf" },
    { key: "café", sdk: "person:⟨café⟩", server: "person:`café`" },
    { key: "a-b", sdk: "person:⟨a-b⟩", server: "person:`a-b`" },
    // A keyword or a key that begins with a digit is bare, by the server's key rule
    { key: "select", sdk: "person:select", server: "person:select" },
    { key: "1e3", sdk: "person:1e3", server: "person:1e3" },
    {
        key: "8pkgf59qqokxbqjtured",
        sdk: "person:8pkgf59qqokxbqjtured",
        server: "person:8pkgf59qqokxbqjtured",
    },
    // But for a `d`, `s`, `u` or `r`, alone or after digits, which 2.x servers misread inside
    // `r"…"`
    { key: "1d", sdk: "person:⟨1d⟩", server: "person:1d" },
    { key: "d", sdk: "person:⟨d⟩", server: "person:d" },
    { key: -1, sdk: "person:-1", server: "person:-1" },
    { key: -0, sdk: "person:0", server: "person:0" },
    { key: MAX_I64, sdk: "person:9223372036854775807", server: "person:9223372036854775807" },
    { key: MIN_I64, sdk: "person:-9223372036854775808", server: "person:-9223372036854775808" },
    { key: [1, "a"], sdk: 'person:[ 1, s"a" ]', server: "person:[1, 'a']" },
    {
        key: { a: 1, b: "x" },
        sdk: 'person:{ "a": 1, "b": s"x" }',
        server: "person:{ a: 1, b: 'x' }",
    },
    { key: [1.5], sdk: "person:[ 1.5 ]", server: "person:[1.5f]" },
];

/**
 * A number that no record id key can be, each with the text 2.2.2 wrote for it. Their type is
 * widened: as literals, the fractions would not compile as keys
 */
const noKey: readonly { readonly key: number | bigint; readonly wrote: string }[] = [
    { key: 1.5, wrote: "person:1.5" },
    { key: Number.NaN, wrote: "person:⟨NaN⟩" },
    { key: Number.POSITIVE_INFINITY, wrote: "person:⟨Infinity⟩" },
    { key: 1e21, wrote: "person:⟨1e+21⟩" },
    { key: MAX_I64 + 1n, wrote: "person:⟨9223372036854775808⟩" },
    { key: MIN_I64 - 1n, wrote: "person:-9223372036854775809" },
];

/** Whether the server leaves a string key bare, as 3.3.4 does */
const serverBare = (key: string) =>
    /^[A-Za-z0-9_]+$/.test(key) && /[A-Za-z]/.test(key) && key !== "NaN" && key !== "Infinity";

/**
 * Whether 2.x servers misread the key's bare text inside `r"…"`, as `toSurqlString` writes a
 * record id: a `d`, `s`, `u` or `r`, alone or after digits (`integration/ported/escape.test.ts`)
 */
const misreadInRString = (key: string) => /^(?:[0-9][0-9_]*)?[dsur]$/.test(key);

/** The string a delimited key holds, or undefined when the text is not one delimited key */
function undelimit(text: string): string | undefined {
    if (text.startsWith("⟨") && text.endsWith("⟩")) return text.slice(1, -1);
    if (text.length >= 2 && text.startsWith("`") && text.endsWith("`")) {
        return text.slice(1, -1).replace(/\\([\\`])/g, "$1");
    }
    return undefined;
}

describe("D30: a record id key is written by the server's rule", () => {
    test("the defect of 2.x: a number that no key can be has no text, and is no key", () => {
        for (const { key, wrote } of noKey) {
            expect(() => escapeNumber(key), wrote).toThrow(InvalidRecordIdError);
            expect(() => new RecordId("person", key), wrote).toThrow(InvalidRecordIdError);
            expect(
                () => new RecordIdRange("person", undefined, new BoundIncluded(key)),
                wrote,
            ).toThrow(InvalidRecordIdError);
        }
    });

    test("the defect of 2.x: digits past i64 are not the text of a number key", () => {
        // The server reads them as a string key, so they are that key's text, and only its
        expect(new RecordId("person", "9223372036854775808").toString()).toBe(
            "person:⟨9223372036854775808⟩",
        );
        expect(() => new RecordId("person", 9223372036854775808n)).toThrow(InvalidRecordIdError);
        expect(() => new StringRecordId(new RecordId("person", 2 ** 64))).toThrow(
            InvalidRecordIdError,
        );
    });

    test("the defect of 2.x: a key of -0 goes on the wire as the integer 0, not a float", () => {
        // 2.2.2 wrote it as the half float -0.0 (f9 8000), and the server refused the request
        const cbor = new CborCodec({});
        expect(cbor.encode(new RecordId("person", -0))).toEqual(
            cbor.encode(new RecordId("person", 0)),
        );
        expect(cbor.encode([-0])).toEqual(bytes("81f98000"));
    });

    test("the protocol's text of each scalar and range key is the SDK's", () => {
        const codec = new CborCodec({});
        const wanted: ReadonlySet<string> = new Set(exact);
        const vectors = protocolVectors().filter((v) => wanted.has(v.name));
        expect(vectors.map((v) => v.name).sort()).toEqual([...exact].sort());
        for (const vector of vectors) {
            const value: unknown = codec.decode(bytes(vector.cbor));
            expect([vector.name, vector.surql]).toEqual([vector.name, String(value)]);
        }
    });

    test("every key SurrealDB 3.3.4 was asked about reads back from the SDK's text", () => {
        for (const { key, sdk, server } of serverKeys) {
            expect(new RecordId("person", key).toString(), server).toBe(sdk);
            // Where the server leaves a key bare, the SDK does too, or delimits it as an ident
            if (sdk !== server && typeof key === "string") {
                expect(undelimit(sdk.slice("person:".length)), server).toBe(key);
            }
        }
    });

    test("a string key is bare by the server's key rule, but for what 2.x misreads in an r-string, and else holds the key", () => {
        fc.assert(
            fc.property(
                fc.oneof(
                    fc.string(),
                    fc.string({ unit: "grapheme" }),
                    fc.stringMatching(/^[A-Za-z0-9_]{1,6}$/),
                    fc.constantFrom(
                        "_",
                        "__",
                        "_1",
                        "1_000",
                        "NaN",
                        "Infinity",
                        "select",
                        "1e10",
                        "8pkgf59qqokxbqjtured",
                        "1d",
                        "1_0s",
                        "⟩",
                        "\\",
                    ),
                    fc.stringMatching(/^(?:[0-9][0-9_]{0,3})?[dsurDSUR]$/),
                ),
                (key) => {
                    const text = escapeIdPart(key);
                    expect(text === key, key).toBe(serverBare(key) && !misreadInRString(key));
                    if (text !== key) expect(undelimit(text)).toBe(key);
                },
            ),
            { numRuns: 20_000 },
        );
    });

    test("an integer of i64 is its digits, and any other number is refused", () => {
        fc.assert(
            fc.property(
                fc.oneof(
                    fc.bigInt({ min: MIN_I64, max: MAX_I64 }),
                    fc.bigInt({ min: MIN_I64 * 4n, max: MAX_I64 * 4n }),
                    fc.integer(),
                    fc.double(),
                ),
                (key) => {
                    const integral = typeof key === "bigint" || Number.isInteger(key);
                    const inRange = integral && BigInt(key) >= MIN_I64 && BigInt(key) <= MAX_I64;
                    if (inRange) {
                        const text = escapeNumber(key);
                        expect(text).toMatch(/^-?\d+$/);
                        expect(BigInt(text)).toBe(BigInt(key));
                        expect(new RecordId("person", key).toString()).toBe(`person:${text}`);
                    } else {
                        expect(() => escapeNumber(key)).toThrow(InvalidRecordIdError);
                        expect(() => new RecordId("person", key)).toThrow(InvalidRecordIdError);
                    }
                },
            ),
            { numRuns: 20_000 },
        );
    });
});
