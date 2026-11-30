/**
 * Request framing and response routing (`packages/connection/src/frames.ts`) and the reader of
 * the server's errors (`server-errors.ts`). What a type proves is in `typecheck/machine/frames.ts`;
 * this is what it cannot: what bytes say, and that a message reaches the one call it names.
 */
import { describe, expect, test } from "bun:test";
import { type CallId, type ConnectionMachine, withMachine } from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import fc from "fast-check";
import {
    type Dialect,
    dialectOf,
    openWire,
    type Received,
    type Wire,
    wireIdOf,
} from "../../../../connection/src/frames.ts";
import {
    kindOfLegacyCode,
    readQueryError,
    readRpcError,
    serverErrorKinds,
} from "../../../../connection/src/server-errors.ts";

const cbor = new Sqon.CborCodec({});
const cbor2 = new Sqon.CborCodec({ version: 2 });
const shaped = new Sqon.ShapedCodec({});

/** Call ids, made the one way they can be: by a machine. */
const idsOf = <Owner>(
    machine: ConnectionMachine<Owner>,
    count: number,
): ReadonlyArray<CallId<Owner>> => {
    const out: Array<CallId<Owner>> = [];
    for (let at = 0; at < count; at++) {
        const made = machine.register("user", { method: "ping" });
        if (made.accepted) out.push(made.id);
    }
    return out;
};

const wire = <Owner = unknown>(dialect: Dialect = { format: "cbor", codec: cbor }): Wire<Owner> =>
    openWire<Owner>({ dialect, values: Sqon });

/** The ids of one machine, and wires that route them. Neither outlives the test that has them. */
interface Kit<Owner> {
    readonly ids: (count: number) => ReadonlyArray<CallId<Owner>>;
    readonly wire: (dialect?: Dialect) => Wire<Owner>;
}

/** A test body that runs with a new machine, whose owner only the body can name. */
const inMachine = (body: <Owner>(kit: Kit<Owner>) => void) => (): void =>
    withMachine(<Owner>(machine: ConnectionMachine<Owner>) =>
        body<Owner>({
            ids: (count) => idsOf(machine, count),
            wire: (dialect) => wire<Owner>(dialect),
        }),
    );

/** What the server would send, in the wire's own codec. */
const server = (dialect: Dialect, message: unknown): Uint8Array => dialect.codec.encode(message);

describe("dialect", () => {
    test("each subprotocol is read by the codec 2.x reads it with", () => {
        expect(dialectOf({ cbor, cbor2, shaped }, "shaped")).toEqual({
            format: "shaped",
            codec: shaped,
        });
        expect(dialectOf({ cbor, cbor2 }, "shaped")).toEqual({ format: "cbor", codec: cbor });
        expect(dialectOf({ cbor, cbor2, shaped }, "cbor.2")).toEqual({
            format: "cbor.2",
            codec: cbor2,
        });
        expect(dialectOf({ cbor, shaped }, "cbor.2")).toEqual({ format: "cbor.2", codec: shaped });
        expect(dialectOf({ cbor }, "cbor.2")).toEqual({ format: "cbor.2", codec: cbor });
        expect(dialectOf({ cbor, cbor2, shaped }, "")).toEqual({ format: "cbor", codec: cbor });
    });
});

describe("framing", () => {
    test(
        "a request is written under its id as text, with only the fields it has",
        inMachine(({ ids, wire }) => {
            const [id] = ids(1);
            if (id === undefined) throw new Error("no id");
            const framed = wire().frame(id, { method: "query", params: ["RETURN 1"] }, "reply");
            expect(framed.ok).toBe(true);
            if (!framed.ok) return;
            expect(cbor.decode<unknown>(framed.bytes)).toEqual({
                id: wireIdOf(id),
                method: "query",
                params: ["RETURN 1"],
            });
        }),
    );

    test(
        "a call is framed once on a socket, and again on the next",
        inMachine(({ ids, wire }) => {
            const [id] = ids(1);
            if (id === undefined) throw new Error("no id");
            const first = wire();
            expect(first.frame(id, { method: "ping" }, "reply").ok).toBe(true);
            expect(first.frame(id, { method: "ping" }, "reply")).toEqual({
                ok: false,
                reason: "framed",
            });
            expect(wire().frame(id, { method: "ping" }, "reply").ok).toBe(true);
        }),
    );

    test(
        "a request the codec refuses is not framed, and leaves nothing to route",
        inMachine(({ ids, wire }) => {
            const [id] = ids(1);
            if (id === undefined) throw new Error("no id");
            // A codec that refuses everything, as the strict wire check refuses what it cannot write.
            const refusing: Sqon.ValueCodec<Uint8Array> = {
                encode: () => {
                    throw new Error("refused");
                },
                decode: (bytes) => cbor.decode(bytes),
            };
            const one = wire({ format: "cbor", codec: refusing });
            const framed = one.frame(id, { method: "query", params: [1] }, "reply");
            expect(framed.ok).toBe(false);
            if (framed.ok) return;
            expect(framed.reason).toBe("encode");
            expect(
                one.read(server({ format: "cbor", codec: cbor }, { id: wireIdOf(id), result: 1 })),
            ).toEqual({
                kind: "unknown-call",
            });
        }),
    );
});

describe("routing", () => {
    /**
     * The property: whatever the server sends, a message reaches only a call this wire framed and
     * has not forgotten, a buffered call is answered once, a stream gets frames until its last,
     * and nothing that arrives makes the wire throw.
     */
    test(
        "a message reaches the one call it names, and each answer is delivered once",
        inMachine(<Owner>({ ids, wire }: Kit<Owner>) => {
            type Act =
                | { readonly do: "frame"; readonly pick: number; readonly stream: boolean }
                | { readonly do: "answer"; readonly pick: number; readonly error: boolean }
                | { readonly do: "frame-of"; readonly pick: number; readonly end: boolean }
                | { readonly do: "forget"; readonly pick: number }
                | { readonly do: "noise"; readonly bytes: Uint8Array };
            const act: fc.Arbitrary<Act> = fc.oneof(
                fc.record({
                    do: fc.constant("frame" as const),
                    pick: fc.nat(15),
                    stream: fc.boolean(),
                }),
                fc.record({
                    do: fc.constant("answer" as const),
                    pick: fc.nat(15),
                    error: fc.boolean(),
                }),
                fc.record({
                    do: fc.constant("frame-of" as const),
                    pick: fc.nat(15),
                    end: fc.boolean(),
                }),
                fc.record({ do: fc.constant("forget" as const), pick: fc.nat(15) }),
                fc.record({
                    do: fc.constant("noise" as const),
                    bytes: fc.uint8Array({ maxLength: 24 }),
                }),
            );
            fc.assert(
                fc.property(
                    fc.array(act, { minLength: 10, maxLength: 60, size: "max" }),
                    (acts) => {
                        const dialect: Dialect = { format: "cbor", codec: cbor };
                        const one = wire(dialect);
                        const pool = ids(16);
                        /** What the model says each id expects. */
                        const open = new Map<CallId<Owner>, "reply" | "frames">();
                        for (const step of acts) {
                            const id = pool[step.do === "noise" ? 0 : step.pick];
                            if (id === undefined) throw new Error("no id");
                            let got: Received<Owner>;
                            switch (step.do) {
                                case "frame": {
                                    const expects = step.stream ? "frames" : "reply";
                                    const framed = one.frame(id, { method: "query" }, expects);
                                    expect(framed.ok).toBe(!open.has(id));
                                    if (framed.ok) open.set(id, expects);
                                    continue;
                                }
                                case "forget":
                                    one.forget(id);
                                    if (open.get(id) === "reply") open.delete(id);
                                    continue;
                                case "answer":
                                    got = one.read(
                                        server(dialect, {
                                            id: wireIdOf(id),
                                            ...(step.error
                                                ? { error: { code: -32000, message: "no" } }
                                                : { result: 1 }),
                                        }),
                                    );
                                    break;
                                case "frame-of":
                                    got = one.read(
                                        server(dialect, {
                                            id: wireIdOf(id),
                                            result: { stream: step.end ? "end" : "rows", index: 0 },
                                        }),
                                    );
                                    break;
                                case "noise":
                                    got = one.read(step.bytes);
                                    expect(["fault", "unknown-call", "live"]).toContain(got.kind);
                                    continue;
                            }
                            const expects = open.get(id);
                            if (expects === undefined) {
                                expect(got).toEqual({ kind: "unknown-call" });
                            } else if (expects === "reply") {
                                expect(got.kind).toBe("reply");
                                if (got.kind === "reply") expect(got.id).toBe(id);
                                open.delete(id);
                            } else {
                                expect(got.kind).toBe("stream");
                                if (got.kind !== "stream") continue;
                                expect(got.id).toBe(id);
                                const ends =
                                    step.do === "answer" || (step.do === "frame-of" && step.end);
                                expect(got.last).toBe(ends);
                                if (ends) open.delete(id);
                            }
                        }
                    },
                ),
                { numRuns: 500 },
            );
        }),
    );

    test(
        "a reply carries the server's error, read into its kind",
        inMachine(({ ids, wire }) => {
            const dialect: Dialect = { format: "cbor", codec: cbor };
            const [id] = ids(1);
            if (id === undefined) throw new Error("no id");
            const one = wire(dialect);
            one.frame(id, { method: "query" }, "reply");
            const got = one.read(
                server(dialect, {
                    id: wireIdOf(id),
                    error: {
                        code: -32000,
                        message: "There was a problem with the database: table does not exist",
                        kind: "NotFound",
                        details: { kind: "Table", details: { name: "person" } },
                    },
                }),
            );
            expect(got).toMatchObject({
                kind: "reply",
                id,
                answer: {
                    ok: false,
                    error: {
                        source: "server",
                        kind: "NotFound",
                        details: { kind: "Table", details: { name: "person" } },
                    },
                },
            });
        }),
    );

    test(
        "an error that is not one the server sends is a protocol fault",
        inMachine(({ ids, wire }) => {
            const dialect: Dialect = { format: "cbor", codec: cbor };
            const [id] = ids(1);
            if (id === undefined) throw new Error("no id");
            const one = wire(dialect);
            one.frame(id, { method: "query" }, "reply");
            expect(one.read(server(dialect, { id: wireIdOf(id), error: "bad" }))).toMatchObject({
                kind: "reply",
                answer: { ok: false, error: { source: "protocol", reason: "unexpected-answer" } },
            });
        }),
    );

    test("what is not a binary frame, or not an envelope, is a fault", () => {
        const one = wire();
        expect(one.read("text")).toMatchObject({
            kind: "fault",
            fault: { reason: "unreadable-frame" },
        });
        expect(one.read(new Uint8Array([0xff]))).toMatchObject({ kind: "fault" });
        expect(one.read(cbor.encode([1, 2]))).toMatchObject({
            kind: "fault",
            fault: { reason: "unexpected-answer" },
        });
    });

    test("a live notification is routed by its query's id, and KILLED carries no record", () => {
        const dialect: Dialect = { format: "cbor", codec: cbor };
        const one = wire(dialect);
        const query = new Sqon.Uuid("018f0b50-6a2d-7000-8000-000000000001");
        const record = new Sqon.RecordId("person", "tobie");
        expect(
            one.read(
                server(dialect, {
                    result: { id: query, action: "CREATE", record, result: { name: "Tobie" } },
                }),
            ),
        ).toEqual({
            kind: "live",
            notification: {
                queryId: query.toString(),
                action: "CREATE",
                record,
                value: { name: "Tobie" },
            },
        } as Received); // type assertion: the expected value names a branded id as the plain text it is
        expect(one.read(server(dialect, { result: { id: query, action: "KILLED" } }))).toEqual({
            kind: "live",
            notification: { queryId: query.toString(), action: "KILLED" },
        } as Received); // type assertion: as above
        expect(
            one.read(server(dialect, { result: { id: query, action: "CREATE", result: {} } })),
        ).toMatchObject({ kind: "fault" });
        expect(
            one.read(server(dialect, { result: { id: "not a uuid", action: "CREATE" } })),
        ).toMatchObject({ kind: "fault" });
    });

    test("a notification whose value is not an object is routed with its value (D39)", () => {
        // A live query made with `select: { value: "n" }` notifies the field's value alone. 2.2.2
        // took only an object, dropped the frame and published an error (`engine/websocket.ts:1116`).
        for (const dialect of [
            { format: "cbor", codec: cbor },
            { format: "shaped", codec: shaped },
        ] satisfies ReadonlyArray<Dialect>) {
            const one = wire(dialect);
            const query = new Sqon.Uuid("018f0b50-6a2d-7000-8000-000000000002");
            const record = new Sqon.RecordId("selected", 1);
            for (const value of [7, "seven", true, null, undefined, [1, 2], 9007199254740993n]) {
                const got = one.read(
                    server(dialect, {
                        result: { id: query, action: "UPDATE", record, result: value },
                    }),
                );
                expect(got.kind).toBe("live");
                if (got.kind !== "live" || got.notification.action === "KILLED") continue;
                expect(got.notification.record).toEqual(record);
                expect(got.notification.value).toEqual(value);
            }
            // A notification that names no value at all is still not one the server sends.
            expect(
                one.read(server(dialect, { result: { id: query, action: "UPDATE", record } })),
            ).toMatchObject({ kind: "fault", fault: { reason: "unexpected-answer" } });
        }
    });

    test(
        "a shaped socket reads the blocks of an answer, a stream and a notification as rows",
        inMachine(({ ids, wire }) => {
            const dialect: Dialect = { format: "shaped", codec: shaped };
            // Rows the shaped codec finds worth a block: wide integers, a fixed width each.
            const rows = Array.from({ length: 40 }, (_, at) => ({
                n: 1_000_000_000_000 + at,
                m: 2_000_000_000_000 + at,
            }));
            // The fixture really carries a block: the codec alone gives one back unread.
            expect(
                shaped.decode<{ result: unknown }>(shaped.encode({ result: rows })).result,
            ).toBeInstanceOf(Sqon.ShapedBlock);
            const [call, stream] = ids(2);
            if (call === undefined || stream === undefined) throw new Error("no id");
            const one = wire(dialect);
            one.frame(call, { method: "query" }, "reply");
            one.frame(stream, { method: "query_stream" }, "frames");
            expect(one.read(server(dialect, { id: wireIdOf(call), result: rows }))).toEqual({
                kind: "reply",
                id: call,
                answer: { ok: true, value: rows },
            });
            expect(
                one.read(
                    server(dialect, {
                        id: wireIdOf(stream),
                        result: { stream: "rows", index: 0, values: rows },
                    }),
                ),
            ).toEqual({
                kind: "stream",
                id: stream,
                payload: { kind: "frame", frame: { stream: "rows", index: 0, values: rows } },
                last: false,
            });
        }),
    );
});

describe("server errors", () => {
    const anything = fc.anything({ withMap: false, withSet: false });

    test("any value is read without throwing, into a known kind", () => {
        fc.assert(
            fc.property(
                fc.oneof(
                    anything,
                    fc.record({
                        code: fc.integer(),
                        message: fc.string(),
                        kind: fc.string(),
                        details: anything,
                        cause: anything,
                    }),
                ),
                (raw) => {
                    const report = readRpcError(Sqon, raw);
                    if (report === undefined) return;
                    expect(serverErrorKinds).toContain(report.kind);
                    if (report.kind !== "Internal") expect(report.sentKind).toBe(report.kind);
                },
            ),
        );
    });

    test("an error without a kind takes it from its legacy code, and an unknown code is Internal", () => {
        for (const [code, kind] of Object.entries(kindOfLegacyCode))
            expect(readRpcError(Sqon, { code: Number(code), message: "m" })?.kind).toBe(kind);
        expect(readRpcError(Sqon, { code: 12, message: "m" })?.kind).toBe("Internal");
    });

    test("a kind this version does not know is Internal, and keeps what was sent", () => {
        expect(readRpcError(Sqon, { code: 0, message: "m", kind: "Novel" })).toMatchObject({
            kind: "Internal",
            sentKind: "Novel",
        });
    });

    test("a detail is kept only with the fields its kind has", () => {
        const of = (kind: string, details: unknown) =>
            readRpcError(Sqon, { code: 0, message: "m", kind, details })?.details;
        expect(of("NotFound", { kind: "Table", details: { name: "t" } })).toEqual({
            kind: "Table",
            details: { name: "t" },
        });
        expect(of("NotFound", { kind: "Table", details: { name: 3 } })).toBeUndefined();
        expect(of("NotFound", { kind: "Parse" })).toBeUndefined();
        expect(of("Validation", { kind: "Parse" })).toEqual({ kind: "Parse" });
        expect(
            of("NotAllowed", {
                kind: "Auth",
                details: { kind: "InvalidRole", details: { name: "r" } },
            }),
        ).toEqual({ kind: "Auth", details: { kind: "InvalidRole", details: { name: "r" } } });
        expect(of("NotAllowed", { kind: "Auth", details: { kind: "Novel" } })).toBeUndefined();
        expect(
            of("Query", { kind: "TimedOut", details: { duration: { secs: 1, nanos: 0 } } }),
        ).toEqual({
            kind: "TimedOut",
            details: { duration: { secs: 1, nanos: 0 } },
        });
        const duration = new Sqon.Duration("1s");
        expect(of("Query", { kind: "TimedOut", details: { duration } })).toEqual({
            kind: "TimedOut",
            details: { duration },
        });
        expect(of("NotFound", { kind: "Session", details: { id: null } })).toEqual({
            kind: "Session",
            details: { id: null },
        });
        expect(of("Thrown", { kind: "Anything", details: { a: 1 } })).toEqual({
            kind: "Anything",
            details: { a: 1 },
        });
    });

    test("a chain of causes is read, and cut at its limit", () => {
        let raw: Record<string, unknown> = { kind: "Query", message: "deepest" };
        for (let at = 0; at < 100; at++) raw = { kind: "Internal", message: `${at}`, cause: raw };
        let report = readRpcError(Sqon, { code: 0, message: "top", cause: raw });
        let depth = 0;
        while (report !== undefined) {
            depth++;
            report = report.cause;
        }
        expect(depth).toBe(33);
    });

    test("a statement's error has its message in `result`, and an unwrapped detail", () => {
        expect(
            readQueryError(Sqon, {
                status: "ERR",
                result: "conflict",
                kind: "Query",
                details: { kind: "Query", details: { kind: "TransactionConflict" } },
            }),
        ).toMatchObject({
            kind: "Query",
            code: 0,
            message: "conflict",
            details: { kind: "TransactionConflict" },
        });
        expect(readQueryError(Sqon, { status: "OK", result: 1 })).toBeUndefined();
    });
});
