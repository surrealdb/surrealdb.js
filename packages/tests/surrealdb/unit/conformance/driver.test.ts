/**
 * The conformance driver's pure parts, with no server: typed JSON in and out, the runner's list
 * of ops, and the answers it gives before the client's layers exist.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import fc from "fast-check";
import { Surreal, SurrealLiveClosedError } from "surrealdb";
import { answer, endOf, opNames, unsupportedOps } from "../../conformance/driver.ts";
import { fromJson, type Json, toJson } from "../../conformance/json.ts";
import { committedLayers, type LayersLanded } from "../../conformance/layers.ts";

/** The runner's source, in the installed `@surrealdb/protocol`. */
const runnerProtocol = (): string => {
    let dir = import.meta.dir;
    for (let depth = 0; depth < 8; depth++) {
        const candidate = join(
            dir,
            "node_modules/@surrealdb/protocol/conformance/runner/protocol.ts",
        );
        try {
            return readFileSync(candidate, "utf8");
        } catch {
            dir = dirname(dir);
        }
    }
    return "";
};

const roundTrip = (json: Json) => Effect.runSync(Effect.flatMap(fromJson(json), toJson));

// Canonical typed JSON: the form `toJson` writes, so reading and writing it gives it back.
const key = fc.string({ minLength: 1, maxLength: 6 }).filter((text) => !text.startsWith("$"));
const datetime = fc
    .tuple(
        fc.integer({ min: -2_000_000_000, max: 4_000_000_000 }),
        fc.integer({ min: 0, max: 999_999_999 }),
    )
    .map(([seconds, nanos]): Json => {
        const base = new Date(seconds * 1000).toISOString().slice(0, -5);
        return { $datetime: `${base}${nanos === 0 ? "" : `.${String(nanos).padStart(9, "0")}`}Z` };
    });
const leaf: fc.Arbitrary<Json> = fc.oneof(
    fc.constant(null),
    fc.boolean(),
    fc.string({ maxLength: 8 }),
    fc.integer({ min: -(2 ** 53), max: 2 ** 53 }),
    fc
        .bigInt({ min: 2n ** 53n + 1n, max: 2n ** 63n - 1n })
        .map((n): Json => ({ $int: n.toString() })),
    fc
        .double({ noNaN: true, noDefaultInfinity: true })
        .filter((n) => !Object.is(n, -0))
        .map((n): Json => ({ $float: n })),
    fc.constantFrom<Json>(
        { $float: 2 },
        { $float: 0 },
        { $float: "NaN" },
        { $float: "Infinity" },
        { $float: "-Infinity" },
        { $float: "-0" },
        { $none: null },
    ),
    fc.uuid().map((uuid): Json => ({ $uuid: uuid })),
    fc.integer({ min: 0, max: 1_000_000 }).map((n): Json => ({ $decimal: `${n}.5` })),
    datetime,
    fc
        .tuple(fc.integer({ min: 0, max: 2 ** 40 }), fc.integer({ min: 0, max: 999_999_999 }))
        .map(([s, ns]): Json => ({ $duration: [s, ns] })),
    key.map((name): Json => ({ $table: name })),
    fc
        .tuple(
            key,
            fc.oneof(fc.integer({ min: 0, max: 1000 }), fc.string({ minLength: 1, maxLength: 6 })),
        )
        .map(([table, id]): Json => ({ $record: { table, key: id } })),
    fc.uint8Array({ maxLength: 8 }).map(
        (bytes): Json => ({
            $bytes: [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""),
        }),
    ),
    fc
        .tuple(fc.integer({ min: 0, max: 127 }), fc.integer({ min: 0, max: 255 }))
        .map(([i, u]): Json => [{ $i8: i }, { $u8: u }]),
);
const value: fc.Arbitrary<Json> = fc.letrec<{ value: Json }>((tie) => ({
    value: fc.oneof(
        { maxDepth: 3 },
        leaf,
        fc.array(tie("value"), { maxLength: 4 }),
        fc.dictionary(key, tie("value"), { maxKeys: 4 }),
    ),
})).value;

describe("conformance driver: typed JSON", () => {
    test("bytes retain their length and only the visible part of a view", () => {
        const bytes = Uint8Array.of(0x77, 0, 0xff, 0x10, 0x88);
        expect(Effect.runSync(toJson(bytes.subarray(1, 4)))).toEqual({ $bytes: "00ff10" });
        expect(Effect.runSync(toJson(bytes.buffer))).toEqual({ $bytes: "7700ff1088" });
        expect(Effect.runSync(toJson(new ArrayBuffer(0)))).toEqual({ $bytes: "" });
    });

    test("property: every canonical value reads into the SDK and writes back as it was", () => {
        fc.assert(
            fc.property(value, (json) => {
                expect(roundTrip(json)).toEqual(json);
            }),
            { numRuns: 500 },
        );
    });

    test("an object that would read as a typed value is written with $object, and reads back", () => {
        expect(roundTrip({ $object: { $uuid: "x" } })).toEqual({ $object: { $uuid: "x" } });
    });

    test("ranges, sets, files and geometry keep their form", () => {
        const samples: ReadonlyArray<Json> = [
            { $range: { start: { included: 1 }, end: { excluded: 5 } } },
            { $range: { start: null, end: { included: 2 } } },
            { $record: { table: "t", key: { $range: { start: { included: 1 }, end: null } } } },
            { $set: [1, 2] },
            { $file: { bucket: "b", key: "/k" } },
            { $geometry: { type: "Point", coordinates: [1.5, 2.5] } },
            {
                $geometry: {
                    type: "LineString",
                    coordinates: [
                        [1, 2],
                        [3, 4],
                    ],
                },
            },
        ];
        for (const sample of samples) expect(roundTrip(sample)).toEqual(sample);
    });

    test("a regex has no CBOR form, and is reported as such, not thrown", () => {
        const exit = Effect.runSyncExit(fromJson({ $regex: "a.*" }));
        expect(exit._tag).toBe("Failure");
    });
});

describe("conformance driver: the runner's contract", () => {
    test("the driver's list of ops is the runner's", () => {
        const source = runnerProtocol();
        const list = source.slice(
            source.indexOf("export const OPS = ["),
            source.indexOf("] as const satisfies"),
        );
        const runner = [...list.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
        expect(runner.length).toBeGreaterThan(0);
        expect<ReadonlyArray<string | undefined>>([...opNames]).toEqual(runner);
    });

    test("the client's layers exist, so connect is switched on and uses them", () => {
        const landed: LayersLanded = true;
        expect(landed).toBe(true);
        expect(committedLayers).toBe(Surreal);
    });

    test("an op the runner does not have, and one with no 3.0 form, are Unsupported", async () => {
        for (const op of ["no_such_op", "list_sessions", "raw_rpc"]) {
            const reply = await Effect.runPromise(answer(op, {}));
            expect(reply.ok ? undefined : reply.error.kind).toBe("Unsupported");
        }
    });

    test("connect reads the runner's format: cbor.2 alone is Unsupported, nothing is dialled", async () => {
        // The runner of protocol 0.15.0 passes a scenario's `format` to `connect`
        expect(runnerProtocol()).toContain('connect: ["url", "transport", "format"]');
        const url = "ws://127.0.0.1:9/rpc";
        const cbor2 = await Effect.runPromise(
            answer("connect", { url, transport: "ws", format: "cbor.2" }),
        );
        expect(cbor2.ok ? undefined : cbor2.error.kind).toBe("Unsupported");
        const json = await Effect.runPromise(
            answer("connect", { url, transport: "ws", format: "json" }),
        );
        expect(json.ok ? undefined : json.error).toMatchObject({
            kind: "Internal",
            message: 'the runner sent a format that is not one: "json"',
        });
    });

    test("hello names the driver and the ops it implements", async () => {
        const reply = await Effect.runPromise(answer("hello", {}));
        expect(reply.ok).toBe(true);
        expect(reply.ok ? reply.result : undefined).toMatchObject({ name: "surrealdb.js" });
        const ops = opNames.filter((op) => !unsupportedOps.includes(op));
        expect(reply.ok ? reply.result : undefined).toMatchObject({ ops });
        expect(ops).toContain("info");
        expect(ops).toContain("fork_session");
        for (const op of unsupportedOps) {
            const refused = await Effect.runPromise(answer(op, {}));
            expect(refused.ok ? undefined : refused.error.kind).toBe("Unsupported");
        }
    });
});

describe("conformance driver: the end of a live query (N21)", () => {
    const closed = (reason: SurrealLiveClosedError["reason"]) =>
        Exit.fail(new SurrealLiveClosedError({ reason, cause: undefined }));

    test("a query the client says was killed is the runner's KILLED", () => {
        expect(endOf(closed("killed"))).toEqual({ _tag: "Event", json: { action: "KILLED" } });
    });

    test("any other end is an error that names it, never KILLED", () => {
        for (const reason of ["disconnected", "overflow", "restart-failed"] as const) {
            const item = endOf(closed(reason));
            expect(item._tag).toBe("Ended");
            expect(
                item._tag === "Ended" && item.error._tag === "DriverFailure" && item.error.info,
            ).toEqual({
                kind: "Internal",
                message: `the live query ended: ${reason}`,
            });
        }
        expect(endOf(Exit.void)._tag).toBe("Ended");
    });
});
