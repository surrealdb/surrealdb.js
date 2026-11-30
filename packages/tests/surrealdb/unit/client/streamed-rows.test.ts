/**
 * Ported from `packages/tests/surrealdb/unit/streaming/views.test.ts` of 2.2.2, its "rows()" and
 * "statement order" sections, each case by its 2.x name: `Query#rows()` is `queryRows`, read from
 * the frames a scripted server sends over WebSocket, under the test clock. A parse is a decoder,
 * and a view is a `Stream` (decision 9): it sends nothing until it is run, and each run sends its
 * own query. The JSON form is `jsonify` (decision 10, row `Query#json`).
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { run, settle } from "../transport/clock.ts";
import { type FakeServer, fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

type Frame = Record<string, unknown>;

/** A batch of rows of statement `index`. */
const rows = (index: number, ...values: ReadonlyArray<unknown>): ReadonlyArray<Frame> => [
    { stream: "rows", index, values },
];
/** The last batch of statement `index`, and its end. */
const last = (index: number, ...values: ReadonlyArray<unknown>): ReadonlyArray<Frame> => [
    ...(values.length === 0 ? [] : rows(index, ...values)),
    { stream: "finished", index, time: "1ms", type: "other", single: false },
];
/** Statement `index` of one value, which ends it. */
const single = (index: number, value: unknown): ReadonlyArray<Frame> => [
    { stream: "value", index, value },
    { stream: "finished", index, time: "1ms", type: "other", single: true },
];
const failed = (index: number, message: string): ReadonlyArray<Frame> => [
    {
        stream: "finished",
        index,
        time: "1ms",
        error: { code: -32006, message, kind: "Thrown" },
    },
];
const query = (...statements: ReadonlyArray<ReadonlyArray<Frame>>): ReadonlyArray<Frame> => [
    { stream: "begin" },
    ...statements.flat(),
    { stream: "end" },
];

/**
 * One turn of the real event loop, which the test clock does not move: what a step that takes
 * real time needs to finish, such as the dynamic import by which a first Effect Schema decoder
 * loads its parser (`packages/sdk/src/decoder.ts`).
 */
const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/** How many turns of the real event loop a run waits for its query to be sent. */
const turns = 500;

/**
 * Runs `read` while the server answers each streamed query it is sent with `frames`, and gives
 * what was read, how it ended, and the server. Each run waits, in real time and at most `turns`
 * turns, until its query has been sent, and only then answers it: a query sent after a step that
 * takes real time, as a first decoder's is, would otherwise find its frames already gone.
 */
const streamed = <A>(
    frames: ReadonlyArray<Frame>,
    read: (db: Surreal["Service"]) => Stream.Stream<A, unknown, Scope.Scope | Capability.Streaming>,
    runs = 1,
) => {
    const server: FakeServer = fakeServer({ version: "surrealdb-3.3.4" });
    return run(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const seen: Array<A> = [];
                const view = read(db);
                yield* settle;
                // Made, and not yet run: nothing is sent.
                const before = server.pending("query_stream").length;
                let exit: Exit.Exit<unknown, unknown> | undefined;
                for (let turn = 0; turn < runs; turn += 1) {
                    const reader = yield* Effect.forkScoped(
                        Effect.exit(
                            Stream.runForEach(view, (each) => Effect.sync(() => seen.push(each))),
                        ),
                    );
                    yield* settle;
                    for (
                        let wait = 0;
                        wait < turns && server.pending("query_stream").length === 0;
                        wait += 1
                    ) {
                        yield* Effect.andThen(tick, settle);
                    }
                    for (const request of server.pending("query_stream")) {
                        for (const frame of frames) server.frame(request, frame);
                    }
                    // Until the reader ends, or has nothing more to read.
                    for (let wait = 0; wait < 64 && reader.pollUnsafe() === undefined; wait += 1) {
                        yield* settle;
                    }
                    const done = reader.pollUnsafe();
                    yield* Fiber.interrupt(reader);
                    exit =
                        done === undefined ? undefined : Exit.isSuccess(done) ? done.value : done;
                }
                const sent = server.received.filter((each) => each.method === "query_stream");
                const cancels = server.received.filter((each) => each.method === "query_cancel");
                return { seen, exit, before, sent: sent.length, cancels: cancels.length };
            }),
            Surreal.layerWebSocket(url, {
                reconnect: Schedule.recurs(0),
                transport: { dial: server.dial },
            }),
        ),
    );
};

const tagOf = (exit: Exit.Exit<unknown, unknown> | undefined): string => {
    if (exit === undefined) return "pending";
    if (Exit.isSuccess(exit)) return "success";
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? String(Reflect.get(Object(found.value), "_tag")) : "defect";
};

describe("rows() (2.x unit/streaming/views.test.ts)", () => {
    test("are the rows of every statement, in order, as the chunks arrive", async () => {
        const { seen } = await streamed(
            query(rows(0, 1, 2), last(0, 3), single(1, "one"), last(2, 4, 5)),
            (db) => db.queryRows("IRRELEVANT"),
        );
        expect(seen).toEqual([1, 2, 3, "one", 4, 5]);
    });

    test("a statement which is NONE is no row, but a NONE inside a list is", async () => {
        const { seen } = await streamed(
            query(single(0, undefined), last(1, undefined, 1, undefined), single(2, null)),
            (db) => db.queryRows("IRRELEVANT"),
        );
        expect(seen).toEqual([undefined, 1, undefined, null]);
    });

    test("a failed statement throws after the rows which preceded it", async () => {
        const { seen, exit } = await streamed(
            query(last(0, 1, 2), rows(1, 3), failed(1, "nope"), last(2, 9)),
            (db) => db.queryRows("IRRELEVANT"),
        );
        // Provisional: 3 was given for the statement which then failed, and is void.
        expect(seen).toEqual([1, 2, 3]);
        expect(tagOf(exit)).toBe("SurrealThrownError");
    });

    test("parse is applied to each row as it arrives", async () => {
        const { seen } = await streamed(query(last(0, 1, 2), single(1, 3)), (db) =>
            db.queryRows("IRRELEVANT", { decoder: Schema.Number }),
        );
        expect(seen).toEqual([1, 2, 3]);
    });

    test("a query sent only after a step that takes real time is answered, as a first decoder's is", async () => {
        // The step is a real-time wait the test clock does not move, which stands for the
        // dynamic import of a first decoder's parser: under Node and vitest that import takes
        // long enough that frames written at once found no query to answer.
        const { seen, exit } = await streamed(query(last(0, 1, 2)), (db) =>
            Stream.unwrap(
                Effect.as(
                    Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20))),
                    db.queryRows("IRRELEVANT"),
                ),
            ),
        );
        expect(seen).toEqual([1, 2]);
        expect(tagOf(exit)).toBe("success");
    });

    test("a parse which throws ends the iteration and stops the query", async () => {
        const { seen, exit } = await streamed(query(last(0, 1, "two", 3)), (db) =>
            db.queryRows("IRRELEVANT", { decoder: Schema.Number }),
        );
        expect(seen).toEqual([1]);
        expect(tagOf(exit)).toBe("SurrealDecodeError");
    });

    test("nothing is sent until the first read, and each view sends its own", async () => {
        const { before, sent } = await streamed(query(last(0, 1)), (db) => db.queryRows("x"), 2);
        expect(before).toBe(0);
        expect(sent).toBe(2);
    });

    test("asks for a stream", async () => {
        const { sent } = await streamed(query(last(0, 1)), (db) => db.queryRows("x"));
        expect(sent).toBe(1);
    });

    test("is finished once it has been read to the end", async () => {
        const { exit, cancels } = await streamed(query(last(0, 1)), (db) => db.queryRows("x"));
        expect(tagOf(exit)).toBe("success");
        // Read to its end, it has nothing to cancel.
        expect(cancels).toBe(0);
    });
});

describe("statement order (2.x unit/streaming/views.test.ts)", () => {
    // Inside a BEGIN ... COMMIT written in the query, the server sends the value of a statement
    // after the rows of the statements which follow it.
    const transaction = () =>
        query(
            rows(2, 10, 11, 12),
            single(0, undefined),
            single(1, 1),
            last(2, 13),
            single(3, undefined),
        );

    test("the rows are those of collect(), not those of the order the server sent them in", async () => {
        const { seen } = await streamed(transaction(), (db) => db.queryRows("x"));
        expect(seen).toEqual([1, 10, 11, 12, 13]);
    });

    test("nothing is held back where the statements finish in turn", async () => {
        // The first row is given before the first statement has finished.
        const { seen, exit } = await streamed([{ stream: "begin" }, ...rows(0, 1)], (db) =>
            db.queryRows("x"),
        );
        expect(seen).toEqual([1]);
        expect(exit).toBeUndefined();
    });

    test("rows held for a statement which never finishes are delivered when the query ends", async () => {
        // A block which returns early skips the statements which follow, so a statement ahead
        // of the rows which are held never finishes at all.
        const { seen } = await streamed(query(rows(1, "a", "b"), last(1, "c")), (db) =>
            db.queryRows("x"),
        );
        expect(seen).toEqual(["a", "b", "c"]);
    });

    test("held rows are not delivered once a statement fails", async () => {
        const { seen, exit } = await streamed(query(rows(2, "x"), failed(1, "nope")), (db) =>
            db.queryRows("x"),
        );
        expect(seen).toEqual([]);
        expect(tagOf(exit)).toBe("SurrealThrownError");
    });

    test("statements() are yielded as they finish, with their index", async () => {
        const { seen } = await streamed(transaction(), (db) => db.queryStatements("x"));
        expect(seen.map((statement) => statement.index)).toEqual([0, 1, 2, 3]);
    });
});

describe("a large statement (2.x unit/streaming/views.test.ts)", () => {
    test("is not taken from the front of an array a row at a time", async () => {
        // `shift()` moves every row behind the one it takes, which makes reading one statement
        // quadratic on some runtimes. Held behind a statement still running, and given whole.
        const big = Array.from({ length: 5_000 }, (_, index) => index);
        const original = Array.prototype.shift;
        let longShifts = 0;
        Array.prototype.shift = function (this: Array<unknown>) {
            if (this.length >= 1_000) longShifts += 1;
            return original.call(this);
        };
        try {
            const { seen } = await streamed(query(last(1, ...big), single(0, "first")), (db) =>
                db.queryRows("x"),
            );
            expect(seen.length).toBe(5_001);
            expect(seen[0]).toBe("first");
        } finally {
            Array.prototype.shift = original;
        }
        expect(longShifts).toBe(0);
    });
});

describe("a view which could not be opened (2.x unit/streaming/views.test.ts)", () => {
    test("the first read tells of it, and later reads find the view over", async () => {
        // The server refuses the streamed query: the stream fails with its error, and a later
        // run of the same view is a query of its own.
        const server: FakeServer = fakeServer({ version: "surrealdb-3.3.4" });
        const outcomes = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const view = db.queryRows("x");
                    const ended: Array<string> = [];
                    for (let turn = 0; turn < 2; turn += 1) {
                        const reader = yield* Effect.forkScoped(Effect.exit(Stream.runDrain(view)));
                        yield* settle;
                        for (const request of server.pending("query_stream")) {
                            server.error(request, {
                                code: -32000,
                                kind: "Internal",
                                message: "no",
                            });
                        }
                        yield* settle;
                        const done = reader.pollUnsafe();
                        yield* Fiber.interrupt(reader);
                        ended.push(
                            tagOf(
                                done === undefined
                                    ? undefined
                                    : Exit.isSuccess(done)
                                      ? done.value
                                      : done,
                            ),
                        );
                    }
                    return ended;
                }),
                Surreal.layerWebSocket(url, {
                    reconnect: Schedule.recurs(0),
                    transport: { dial: server.dial },
                }),
            ),
        );
        expect(outcomes).toEqual(["SurrealServerInternalError", "SurrealServerInternalError"]);
    });
});
