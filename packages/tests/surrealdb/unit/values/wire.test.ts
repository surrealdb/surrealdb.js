/**
 * Decision 26: the strict wire check. Before a value is encoded, what the wire cannot carry is
 * refused with the path to it, and nothing is returned.
 *
 * The rules are one list, `wireRejections`, and the table of cases below has to name every one
 * of them to compile (`typecheck/values/wire.ts` holds the negative tests). Each codec refuses
 * every rule but those of `jsonOnlyWireRejections`, which only JSON has, and carries those. What
 * a type cannot see is a value built at run time, so the rest are property tests: any value the
 * wire carries passes and comes back, and an offender put anywhere is reported at exactly that
 * path.
 */
import { describe, expect, test } from "bun:test";
import {
    BoundIncluded,
    CborCodec,
    DateTime,
    Decimal,
    Duration,
    JsonCodec,
    type JsonOnlyWireRejection,
    jsonOnlyWireRejections,
    Range,
    RecordId,
    ShapedCodec,
    Table,
    Uuid,
    type WirePath,
    type WireRejection,
    WireValueError,
    wireRejections,
} from "@surrealdb/sqon";
import fc from "fast-check";

const SECOND = 1_000_000_000n;

/** What every codec encodes with */
interface Encoder {
    readonly encode: (value: unknown) => unknown;
}

/** The rules every codec has */
type CommonRejection = Exclude<WireRejection, JsonOnlyWireRejection>;

const jsonOnly: ReadonlySet<WireRejection> = new Set(jsonOnlyWireRejections);
const commonRejections = wireRejections.filter(
    (reason): reason is CommonRejection => !jsonOnly.has(reason),
);

/** Each codec, the rules it refuses, and the rules it carries what breaks */
const codecs = {
    cbor: { codec: new CborCodec({}), refuses: commonRejections, carries: jsonOnlyWireRejections },
    "cbor.2": {
        codec: new CborCodec({ version: 2 }),
        refuses: commonRejections,
        carries: jsonOnlyWireRejections,
    },
    shaped: {
        codec: new ShapedCodec({ blockThreshold: 4 }),
        refuses: commonRejections,
        carries: jsonOnlyWireRejections,
    },
    json: { codec: new JsonCodec({}), refuses: wireRejections, carries: [] },
} as const satisfies {
    readonly [name: string]: {
        readonly codec: Encoder;
        readonly refuses: readonly WireRejection[];
        readonly carries: readonly JsonOnlyWireRejection[];
    };
};

/** The error an encode was refused with, or undefined when it was not */
const refusal = (codec: Encoder, value: unknown): WireValueError | undefined => {
    try {
        codec.encode(value);
        return undefined;
    } catch (error) {
        if (error instanceof WireValueError) return error;
        throw error;
    }
};

class Point {
    constructor(
        readonly x: number,
        readonly y: number,
    ) {}
}

/** One offender for each rule. A rule with no case, or a case for no rule, does not compile */
const offenders = {
    map: () => new Map([["a", 1]]),
    instance: () => new Point(1, 2),
    symbol: () => Symbol("s"),
    function: () => () => 1,
    "symbol-key": () => ({ visible: 1, [Symbol("hidden")]: 2 }),
    cycle: () => {
        const node: { next?: unknown } = {};
        node.next = node;
        return node;
    },
    "lone-surrogate": () => "half \ud83d",
    "out-of-range": () => new DateTime(new Date(8_640_000_000_000_000)),
    "non-finite": () => Number.NaN,
} as const satisfies { readonly [Reason in WireRejection]: () => unknown };

/** Where the reported path of an offender ends, below where it was put */
const within: { readonly [Reason in WireRejection]: WirePath } = {
    map: [],
    instance: [],
    symbol: [],
    function: [],
    "symbol-key": [],
    cycle: ["next"],
    "lone-surrogate": [],
    "out-of-range": [],
    "non-finite": [],
};

/**
 * A value the wire carries, of every kind the codecs write. JSON has no infinite number, and
 * writes -0 as 0, which the check lets through, so its doubles are finite and 0 has no sign.
 */
const carriedBy = (json: boolean): fc.Arbitrary<unknown> =>
    fc.letrec((tie) => ({
        value: fc.oneof(
            { depthSize: "small", withCrossShrink: true },
            fc.constantFrom(null, undefined, true, false),
            fc.integer(),
            json
                ? fc.double({ noNaN: true, noDefaultInfinity: true }).map((n) => (n === 0 ? 0 : n))
                : fc.double({ noNaN: true }),
            fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
            fc.string({ unit: "grapheme" }),
            fc.uint8Array({ maxLength: 8 }),
            // Every datetime the server holds, from -262143-01-01 to +262142-12-31
            fc
                .bigInt({ min: -8_334_601_228_800n * SECOND, max: 8_210_266_876_799n * SECOND })
                .map((ns) => DateTime.fromEpochNanoseconds(ns)),
            fc.bigInt({ min: 0n, max: 10n ** 15n }).map((ns) => Duration.nanoseconds(ns)),
            fc.integer().map((n) => new Decimal(n)),
            fc.uuid().map((text) => new Uuid(text)),
            fc.integer().map((id) => new RecordId("person", id)),
            fc.constant(new Table("person")),
            fc.array(tie("value"), { maxLength: 4 }),
            fc.dictionary(
                fc.string({ unit: "grapheme" }).filter((key) => key !== "__proto__"),
                tie("value"),
                { maxKeys: 4 },
            ),
        ),
    })).value;

/** An integer as JSON text writes it, digits only, so that a number and a bigint compare as text */
const INTEGER_TEXT = /^-?\d+$/;

/** `value` as its digits, when JSON writes it as an integer, so a bigint and a number compare */
const digitsOf = (value: unknown): unknown =>
    (typeof value === "number" || typeof value === "bigint") && INTEGER_TEXT.test(String(value))
        ? { digits: String(value) }
        : value;

/** A SQON-J tree with each integer as its digits */
const asText = (tree: unknown): unknown => {
    if (Array.isArray(tree)) return tree.map(asText);
    if (typeof tree === "object" && tree !== null) {
        return Object.fromEntries(Object.entries(tree).map(([k, v]) => [k, asText(v)]));
    }
    return digitsOf(tree);
};

/**
 * The JSON text of a SQON-J tree, with a bigint written as the integer it is, read back with each
 * integer as the digits the text holds: JSON has one kind of number
 */
const throughText = (tree: unknown): unknown =>
    JSON.parse(
        JSON.stringify(tree, (_, v: unknown) =>
            typeof v === "bigint" ? JSON.rawJSON(String(v)) : v,
        ),
        (_, v: unknown, context?: { readonly source?: string }) =>
            typeof v === "number" &&
            context?.source !== undefined &&
            INTEGER_TEXT.test(context.source)
                ? { digits: context.source }
                : v,
    );

/** A step down to where an offender goes: an index of an array, or a key of an object */
const step = fc.oneof(
    fc.nat({ max: 3 }),
    fc.string({ unit: "grapheme", minLength: 1 }).filter((key) => key !== "__proto__"),
);

/** `leaf` at `path` inside containers whose other members the wire carries */
function nest(path: WirePath, leaf: unknown, filler: unknown): unknown {
    let value = leaf;
    for (const at of [...path].reverse()) {
        if (typeof at === "number") {
            const array: unknown[] = Array.from({ length: at }, () => filler);
            array.push(value);
            value = array;
        } else {
            const object: Record<string, unknown> = { before: filler };
            object[at] = value;
            value = object;
        }
    }
    return value;
}

describe("decision 26: the strict wire check", () => {
    test("every rule has its case", () => {
        expect(Object.keys(offenders).sort()).toEqual([...wireRejections].sort());
    });

    for (const [name, { codec, refuses, carries }] of Object.entries(codecs)) {
        describe(name, () => {
            for (const reason of refuses) {
                test(`refuses ${reason}, with the path to it`, () => {
                    const error = refusal(codec, {
                        id: 1,
                        params: [new RecordId("person", 1), { deep: [0, offenders[reason]()] }],
                    });
                    expect(error?.reason).toBe(reason);
                    expect(error?.path).toEqual(["params", 1, "deep", 1, ...within[reason]]);
                });
            }

            for (const reason of carries) {
                test(`carries what JSON refuses as ${reason}`, () => {
                    expect(refusal(codec, [offenders[reason]()])).toBeUndefined();
                });
            }

            test("an offender anywhere is reported at exactly its path", () => {
                fc.assert(
                    fc.property(
                        fc.array(step, { maxLength: 6 }),
                        fc.constantFrom(...refuses),
                        (path, reason) => {
                            const error = refusal(codec, nest(path, offenders[reason](), 1));
                            expect(error?.reason).toBe(reason);
                            expect(error?.path).toEqual([...path, ...within[reason]]);
                        },
                    ),
                    { numRuns: 1_000 },
                );
                // Half a second alone; the limit fits a thousand runs on a loaded machine.
            }, 60_000);

            test("what the wire carries passes the check and comes back", () => {
                fc.assert(
                    fc.property(carriedBy(codec instanceof JsonCodec), (value) => {
                        expect(refusal(codec, value)).toBeUndefined();
                        if (codec instanceof JsonCodec) {
                            // JSON's wire is text: the tree must come back from it as it was
                            const tree = codec.encode(value);
                            expect(throughText(tree)).toEqual(asText(tree));
                            expect(codec.encode(codec.decode(tree))).toEqual(tree);
                        } else {
                            const bytes = codec.encode(value);
                            expect(codec.encode(codec.decode(bytes))).toEqual(bytes);
                        }
                    }),
                    { numRuns: 2_000 },
                );
            });
        });
    }

    test("a key that UTF-8 cannot carry is refused at its own path", () => {
        const error = refusal(codecs.cbor.codec, { a: { "bad \udc00": 1 } });
        expect(error?.reason).toBe("lone-surrogate");
        expect(error?.path).toEqual(["a", "bad \udc00"]);
        expect(error?.detail).toBe("in a key");
    });

    test("a row of a block is refused at its path, as it would be in an array", () => {
        // Rows with fixed columns, which the codec does send as a block
        const rows = Array.from({ length: 64 }, (_, i) => ({
            at: new DateTime([BigInt(1_000_000_000 + i), 5n]),
            name: `row ${i}`,
            score: i / 7,
        }));
        expect(codecs.shaped.codec.block(rows)).toBeDefined();

        const bad = rows.map((row, i) => (i === 40 ? { ...row, name: "x\ud800" } : row));
        const keyed = rows.map((row, i) => (i === 9 ? { ...row, [Symbol("s")]: 1 } : row));
        const inner = rows.map((row, i) => (i === 3 ? { ...row, name: new Map() } : row));

        expect(refusal(codecs.shaped.codec, rows)).toBeUndefined();
        expect(refusal(codecs.shaped.codec, bad)?.path).toEqual([40, "name"]);
        expect(refusal(codecs.shaped.codec, keyed)?.path).toEqual([9]);
        expect(refusal(codecs.shaped.codec, inner)?.path).toEqual([3, "name"]);
    });

    test("a value seen twice that does not contain itself is sent", () => {
        const shared = { a: 1 };
        expect(refusal(codecs.cbor.codec, [shared, shared, { shared }])).toBeUndefined();
    });

    test("a cycle is placed however deep it starts", () => {
        let leaf: Record<string, unknown> = {};
        const root = leaf;
        for (let i = 0; i < 50_000; i++) {
            const next = {};
            leaf.x = next;
            leaf = next;
        }
        leaf.x = root;
        const error = refusal(codecs.cbor.codec, root);
        expect(error?.reason).toBe("cycle");
        expect(error?.path.length).toBe(50_001);
        expect(error?.detail).toBe("it is the value at $");
    });

    test("a cycle is placed however deep it starts, in JSON too", () => {
        let leaf: Record<string, unknown> = {};
        const root = leaf;
        for (let i = 0; i < 50_000; i++) {
            const next = {};
            leaf.x = next;
            leaf = next;
        }
        leaf.x = root;
        const error = refusal(codecs.json.codec, root);
        expect(error?.reason).toBe("cycle");
        expect(error?.path.length).toBe(50_001);
        expect(error?.detail).toBe("it is the value at $");
    });

    test("a value nested 20,000 deep is written in JSON, at no cost of stack", () => {
        // Objects, arrays, sets, record ids and ranges in turn, each inside the one before
        const depth = 20_000;
        let value: unknown = "end";
        for (let i = 0; i < depth; i++) {
            switch (i % 5) {
                case 0:
                    value = { x: value };
                    break;
                case 1:
                    value = [value];
                    break;
                case 2:
                    value = new Set([value]);
                    break;
                case 3:
                    value = new RecordId("person", [value]);
                    break;
                default:
                    value = new Range(new BoundIncluded(value), undefined);
            }
        }
        const tree = codecs.json.codec.encode(value);
        // Down the tree it wrote, one level for each level of the value, to the leaf
        let at: unknown = tree;
        for (let i = depth - 1; i >= 0; i--) {
            const node = Object(at);
            switch (i % 5) {
                case 0:
                    at = node.x;
                    break;
                case 1:
                    at = node[0];
                    break;
                case 2:
                    at = node.$set[0];
                    break;
                case 3:
                    at = node.$recordId.id[0];
                    break;
                default:
                    at = node.$range.begin.$boundIncluded;
            }
        }
        expect(at).toBe("end");
    });

    test("the defect of 2.x: JSON wrote what it cannot carry as something else", () => {
        const json = codecs.json.codec;
        expect(refusal(json, { m: new Map([["a", 1]]) })?.path).toEqual(["m"]);
        expect(refusal(json, [1, Number.POSITIVE_INFINITY])?.reason).toBe("non-finite");
        expect(refusal(json, { s: new Set([0, Number.NaN]) })?.path).toEqual(["s", 1]);
        expect(refusal(json, new Int16Array([1, 2]))?.detail).toBe("Int16Array");
        expect(refusal(json, new Table("bad \udc00"))?.reason).toBe("lone-surrogate");
        expect(refusal(json, new RecordId("person", [new Map()]))?.path).toEqual([0]);
        expect(json.encode(new Uint8Array([1, 2]).buffer)).toEqual(
            json.encode(new Uint8Array([1, 2])),
        );
    });

    test("the defect of 2.x: a key named __proto__ and a field that is NONE are kept", () => {
        const json = codecs.json.codec;
        const value: unknown = JSON.parse('{"__proto__": {"a": 1}, "gone": null}');
        const tree = json.encode(value);
        expect(Object.keys(Object(tree))).toEqual(["__proto__", "gone"]);
        expect(Object.getPrototypeOf(tree)).toBe(Object.prototype);

        const read = json.decode<Record<string, unknown>>(json.encode({ a: undefined, b: null }));
        expect(Object.keys(read)).toEqual(["a", "b"]);
        expect(read.a).toBeUndefined();
        expect(read.b).toBeNull();
    });

    test("the message names the rule, the value and where it is", () => {
        expect(
            refusal(codecs.cbor.codec, { people: [{ "first name": new Point(0, 0) }] })?.message,
        ).toBe(
            'Cannot send an instance of a class that is not a SurrealDB value (Point) at $.people[0]["first name"]',
        );
    });
});
