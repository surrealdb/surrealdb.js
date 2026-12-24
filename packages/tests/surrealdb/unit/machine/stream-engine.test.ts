/**
 * The 2.x tests of streaming a query over WebSocket (`packages/tests/surrealdb/unit/streaming/
 * engine.test.ts`), ported onto the whole connection. Each test keeps its 2.x name.
 *
 * The scripted server (`Driver.serve`) answers each frame the way 2.x's mocked socket did, after
 * the step that sent it. What 2.x's engine did in one place is split here, and each part is
 * tested where it is:
 *
 * - Whether a query is streamed is the connection's, from the caller's `StreamChoice` (2.x's
 *   `streaming` option is `configured`, its `stream: true` is `requested`, a transaction is
 *   `inTransaction`) and from what the socket learned of its server.
 * - When a stream is refused before any frame and may be answered buffered, the connection gives
 *   a `fallback` command, then settles the call with the refusal. Sending the query again as
 *   `query` is the transport's; `ask` below does it as the transport does, so each test still
 *   sees the requests 2.x saw.
 * - Letting go of a consumer at once, and racing a read against a timeout, are the client's
 *   `Stream`; here the consumer leaving is `cancel`, which answers at once.
 */
import { describe, expect, test } from "bun:test";
import {
    bufferPolicy,
    type CallId,
    type Chunk,
    type Connection,
    type LiveQueryId,
    type Outcome,
    type Request,
    type SessionId,
    type StreamChoice,
    type TransactionId,
    withConnection,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import { Driver, type Handler, options, query } from "./drive.ts";

/** What 2.x's `query` with streaming on, and nothing asked, chose. */
const chosen: StreamChoice = { requested: false, inTransaction: false, configured: true };
const wanted: StreamChoice = { requested: true, inTransaction: false, configured: true };

const absent = { code: -32601, message: "Method not found", kind: "NotFound" } as const;
const denied = (name: string) => ({
    code: -32602,
    message: "Method not allowed",
    kind: "NotAllowed",
    details: { kind: "Method", details: { name } },
});
const atLimit = {
    code: -32603,
    message: "Too many concurrent streaming queries",
    kind: "Validation",
} as const;

const ROWS_THEN_VALUE = [
    { stream: "begin", statements: 2 },
    { stream: "rows", index: 0, values: [{ n: 1 }, { n: 2 }] },
    { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
    { stream: "value", index: 1, value: 42 },
    { stream: "finished", index: 1, time: "1ms", type: "other", single: true },
    { stream: "end", results: 2, time: "2ms" },
] as const;

const buffered = (id: string, result: unknown) => ({
    id,
    result: [{ status: "OK", time: "1ms", result, type: "other" }],
});

/**
 * Serves streams with `frames`, or refuses them with `refuse`, and answers a buffered query with
 * one row, or with `refuseBuffered`.
 */
const serving =
    (options: {
        readonly frames?: ReadonlyArray<Readonly<Record<string, unknown>>>;
        readonly refuse?: Readonly<Record<string, unknown>>;
        readonly refuseBuffered?: Readonly<Record<string, unknown>>;
    }): Handler =>
    (frame, reply) => {
        if (frame.method === "query_stream") {
            if (options.refuse !== undefined) reply({ id: frame.id, error: options.refuse });
            else
                for (const each of options.frames ?? ROWS_THEN_VALUE)
                    reply({ id: frame.id, result: each });
        }
        if (frame.method === "query") {
            if (options.refuseBuffered !== undefined)
                reply({ id: frame.id, error: options.refuseBuffered });
            else reply(buffered(frame.id, [{ n: 1 }]));
        }
        if (frame.method === "query_cancel") reply({ id: frame.id, result: null });
    };

/** What one query came to, as the transport would see it. */
interface Asked<Owner> {
    readonly id: CallId<Owner>;
    readonly chunks: ReadonlyArray<Chunk>;
    readonly outcome: Outcome<unknown> | undefined;
    /** It was refused as a stream and asked for again as a buffered query. */
    readonly fellBack: boolean;
}

/** Sends one query, with a fallback to `query` as the transport makes one. */
const ask = <Owner>(
    driver: Driver<Owner>,
    choice: StreamChoice,
    request: Request = query,
): Asked<Owner> => {
    const from = driver.commands.length;
    const id = driver.call(request, { stream: choice });
    const fellBack = driver.commands
        .slice(from)
        .some((command) => command.kind === "fallback" && command.id === id);
    const answered = fellBack ? driver.call(request) : id;
    const chunks: Array<Chunk> = [];
    for (const command of driver.commands.slice(from))
        if (command.kind === "chunk" && command.id === answered) chunks.push(command.chunk);
    return { id: answered, chunks, outcome: driver.outcomes.get(answered), fellBack };
};

const connected =
    (body: <Owner>(driver: Driver<Owner>) => void, version = "surrealdb-3.3.4") =>
    (): void =>
        withConnection(options(), <Owner>(connection: Connection<Owner>) => {
            const driver = new Driver(connection);
            driver.connect("cbor", version);
            body(driver);
        });

const ended = { kind: "result", sent: true, value: undefined } as const;
const terminated = { kind: "terminated", sent: true, reason: "disconnected" } as const;

describe("websocket query streaming", () => {
    test(
        "a query is sent as a streaming request and answered by its frames",
        connected((driver) => {
            driver.serve(serving({}));
            const session = new Sqon.Uuid("018f0b50-6a2d-7000-8000-0000000000aa");
            // type assertion: a session id as the client makes one, for the frame to carry
            const sessionId = session.toString() as SessionId;
            const answer = ask(driver, chosen, {
                method: "query",
                params: ["SELECT * FROM person WHERE age > $age", { age: 18 }],
                session: sessionId,
            });
            const [stream] = driver.requestsFor("query_stream");
            expect(stream?.params).toEqual(["SELECT * FROM person WHERE age > $age", { age: 18 }]);
            expect(String(stream?.session)).toBe(session.toString());
            expect(driver.requestsFor("query")).toEqual([]);
            expect(answer.chunks.map((chunk) => chunk.kind)).toEqual([
                "rows",
                "finished",
                "single",
            ]);
            expect(answer.chunks[0]).toMatchObject({ rows: [{ n: 1 }, { n: 2 }] });
            expect(answer.chunks[2]).toMatchObject({ value: 42 });
            expect(answer.outcome).toEqual(ended);
        }),
    );

    test(
        "abandoning a stream cancels it and discards the frames still in flight",
        connected((driver) => {
            driver.serve(
                serving({
                    frames: [
                        { stream: "begin", statements: 1 },
                        { stream: "rows", index: 0, values: [{ n: 1 }] },
                    ],
                }),
            );
            const { id, chunks } = ask(driver, chosen);
            expect(chunks.map((chunk) => chunk.kind)).toEqual(["rows"]);
            driver.connection.cancel(id);
            driver.flush();
            const [stream] = driver.requestsFor("query_stream");
            expect(driver.requestsFor("query_cancel").map((frame) => frame.params)).toEqual([
                [stream?.id],
            ]);
            const from = driver.commands.length;
            driver.respond({
                id: stream?.id,
                result: {
                    stream: "end",
                    results: 0,
                    time: "1ms",
                    error: { code: -32005, message: "stopped", kind: "Query" },
                },
            });
            expect(driver.commands.slice(from)).toEqual([]);
            expect(driver.outcomes.has(id)).toBe(false);
        }),
    );

    for (const [what, refusal] of [
        ["absent", absent],
        ["denied", denied("query_stream")],
    ] as const)
        test(
            `a server which says the streaming method is ${what} is used as before`,
            connected((driver) => {
                driver.serve(serving({ refuse: refusal }));
                const first = ask(driver, chosen);
                expect(first.fellBack).toBe(true);
                expect(first.outcome).toMatchObject({
                    kind: "result",
                    value: [{ status: "OK", result: [{ n: 1 }] }],
                });
                // The absence is remembered, so the next query does not ask again.
                const second = ask(driver, chosen);
                expect(second.fellBack).toBe(false);
                expect(driver.requestsFor("query_stream")).toHaveLength(1);
                expect(driver.requestsFor("query")).toHaveLength(2);
            }),
        );

    test(
        "a stream refused for want of capacity falls back only for that query",
        connected((driver) => {
            driver.serve(serving({ refuse: atLimit }));
            const first = ask(driver, chosen);
            driver.serve(serving({}));
            const second = ask(driver, chosen);
            expect(first.fellBack).toBe(true);
            expect(first.outcome).toMatchObject({ kind: "result" });
            expect(second.chunks).toHaveLength(3);
            expect(driver.requestsFor("query_stream")).toHaveLength(2);
            expect(driver.requestsFor("query")).toHaveLength(1);
        }),
    );

    test(
        "a stream which failed after framing is never replayed as a buffered query",
        connected((driver) => {
            driver.serve(
                serving({
                    frames: [
                        { stream: "begin", statements: 1 },
                        {
                            stream: "end",
                            results: 0,
                            time: "1ms",
                            error: { code: -32004, message: "The query timed out", kind: "Query" },
                        },
                    ],
                }),
            );
            const answer = ask(driver, chosen);
            expect(answer.fellBack).toBe(false);
            expect(answer.outcome).toMatchObject({
                kind: "server-error",
                error: { message: "The query timed out" },
            });
            expect(driver.requestsFor("query")).toEqual([]);
        }),
    );

    test(
        "a stream is failed rather than replayed when its socket goes away",
        connected((driver) => {
            driver.serve(serving({ frames: [{ stream: "begin", statements: 1 }] }));
            const { id } = ask(driver, chosen);
            driver.drop();
            expect(driver.outcomes.get(id)).toEqual(terminated);
        }),
    );

    test(
        "a query inside a transaction is never streamed",
        connected((driver) => {
            driver.serve(serving({}));
            const answer = ask(driver, { ...chosen, inTransaction: true });
            expect(answer.outcome).toMatchObject({ kind: "result" });
            expect(driver.requestsFor("query_stream")).toEqual([]);
            expect(driver.requestsFor("query")).toHaveLength(1);
        }),
    );

    test(
        "streaming can be turned off for the driver",
        connected((driver) => {
            driver.serve(serving({}));
            ask(driver, { ...chosen, configured: false });
            expect(driver.requestsFor("query_stream")).toEqual([]);
            expect(driver.requestsFor("query")).toHaveLength(1);
        }),
    );

    describe("a stream which was asked for", () => {
        test(
            "streams inside a transaction, which a query merely awaited does not",
            connected((driver) => {
                driver.serve(serving({}));
                const txn = new Sqon.Uuid("018f0b50-6a2d-7000-8000-0000000000bb");
                // type assertion: a transaction id as the client reads one from a reply
                const txnId = txn.toString() as TransactionId;
                const request: Request = { ...query, txn: txnId };
                const asked = ask(driver, { ...wanted, inTransaction: true }, request);
                const accepted = ask(driver, { ...chosen, inTransaction: true }, request);
                expect(asked.chunks.map((chunk) => chunk.kind)).toEqual([
                    "rows",
                    "finished",
                    "single",
                ]);
                expect(accepted.chunks).toEqual([]);
                expect(accepted.outcome).toMatchObject({ kind: "result" });
                const [stream] = driver.requestsFor("query_stream");
                // The stream is run on the transaction it was asked for on, sent as a UUID.
                expect(stream?.txn).toBeInstanceOf(Sqon.Uuid);
                expect(String(stream?.txn)).toBe(txn.toString());
                expect(driver.requestsFor("query_stream")).toHaveLength(1);
                expect(driver.requestsFor("query")).toHaveLength(1);
            }),
        );

        test(
            "carries no transaction when it is not in one",
            connected((driver) => {
                driver.serve(serving({}));
                ask(driver, wanted, { method: "query", params: ["RETURN 1"] });
                const [stream] = driver.requestsFor("query_stream");
                expect(stream).toBeDefined();
                expect(stream !== undefined && "txn" in stream).toBe(false);
            }),
        );

        test(
            "streams in spite of the driver being configured not to",
            connected((driver) => {
                driver.serve(serving({}));
                const asked = ask(driver, { ...wanted, configured: false });
                const accepted = ask(driver, { ...chosen, configured: false });
                expect(asked.chunks).toHaveLength(3);
                expect(accepted.outcome).toMatchObject({ kind: "result" });
                expect(driver.requestsFor("query_stream")).toHaveLength(1);
                expect(driver.requestsFor("query")).toHaveLength(1);
            }),
        );

        test(
            "is refused, not quietly buffered, when the connection is at its limit",
            connected((driver) => {
                driver.serve(serving({ refuse: atLimit }));
                const refused = ask(driver, wanted);
                expect(refused.fellBack).toBe(false);
                expect(refused.outcome).toMatchObject({
                    kind: "server-error",
                    error: { message: "Too many concurrent streaming queries" },
                });
                expect(driver.requestsFor("query_stream")).toHaveLength(1);
                expect(driver.requestsFor("query")).toEqual([]);
                // The refusal is about that stream, so it is not remembered as the server's.
                driver.serve(serving({}));
                expect(ask(driver, wanted).chunks).toHaveLength(3);
            }),
        );

        for (const [what, refusal] of [
            ["absent", absent],
            ["denied", denied("query_stream")],
        ] as const)
            test(
                `is answered, buffered, by a server which cannot stream (${what})`,
                connected((driver) => {
                    driver.serve(serving({ refuse: refusal }));
                    const first = ask(driver, wanted);
                    // The stream is a way of receiving the answer, and the answer is still wanted.
                    expect(first.fellBack).toBe(true);
                    expect(first.outcome).toMatchObject({ kind: "result" });
                    // What the server cannot do is learned, so it is not asked again.
                    ask(driver, wanted);
                    expect(driver.requestsFor("query_stream")).toHaveLength(1);
                    expect(driver.requestsFor("query")).toHaveLength(2);
                }),
            );

        test(
            "a caller turned away is not the server being unable to stream",
            connected((driver) => {
                // `query` is refused for this identity, and so is the buffered method.
                driver.serve(serving({ refuse: denied("query"), refuseBuffered: denied("query") }));
                const refused = ask(driver, wanted);
                // Told so, rather than quietly served the same refusal from the buffered method.
                expect(refused.fellBack).toBe(false);
                expect(refused.outcome).toMatchObject({
                    kind: "server-error",
                    error: { kind: "NotAllowed" },
                });
                expect(driver.requestsFor("query")).toEqual([]);
                // Someone allowed signs in on the same socket: nothing was learned of the server.
                driver.serve(serving({}));
                expect(ask(driver, wanted).chunks).toHaveLength(3);
                expect(driver.requestsFor("query_stream")).toHaveLength(2);
                expect(driver.requestsFor("query")).toEqual([]);
            }),
        );

        test(
            "nor is it learned for a query which was simply awaited",
            connected((driver) => {
                driver.serve(serving({ refuse: denied("query"), refuseBuffered: denied("query") }));
                // Buffered afterwards, which is refused in its own right.
                const first = ask(driver, chosen);
                expect(first.fellBack).toBe(true);
                expect(first.outcome).toMatchObject({ kind: "server-error" });
                driver.serve(serving({}));
                expect(ask(driver, chosen).chunks).toHaveLength(3);
                expect(driver.requestsFor("query_stream")).toHaveLength(2);
            }),
        );

        test(
            "a denial which does not say what was denied is not learned either",
            connected((driver) => {
                driver.serve(serving({ refuse: { code: -32602, message: "Method not allowed" } }));
                ask(driver, chosen);
                ask(driver, chosen);
                // Asked every time, which costs a refused request each, and is never wrong.
                expect(driver.requestsFor("query_stream")).toHaveLength(2);
            }),
        );

        test(
            "an ordinary query is still buffered at the limit, for that query alone",
            connected((driver) => {
                driver.serve(serving({ refuse: atLimit }));
                const answer = ask(driver, chosen);
                expect(answer.fellBack).toBe(true);
                expect(answer.outcome).toMatchObject({ kind: "result" });
                expect(driver.requestsFor("query")).toHaveLength(1);
            }),
        );
    });

    describe("a server known to predate streaming", () => {
        for (const version of [
            "surrealdb-2.1.0",
            "surrealdb-3.0.5",
            "surrealdb-3.2.3",
            "3.2.3+20260721.40522d1",
            "3.2.99",
        ])
            test(
                `is not asked at all (${version})`,
                connected((driver) => {
                    driver.serve(serving({}));
                    // Asked for or not, it is not asked: it is known not to be able to.
                    ask(driver, chosen);
                    ask(driver, wanted);
                    expect(driver.requestsFor("query_stream")).toEqual([]);
                    expect(driver.requestsFor("query")).toHaveLength(2);
                }, version),
            );

        for (const version of [
            "surrealdb-3.3.0",
            "3.3.0",
            "3.4.0-nightly+20261005.8bd73c4",
            "3.3.0-beta.3",
            "surrealdb-6.0.0",
            "surrealdb-12.1.0",
        ])
            test(
                `is asked, as asking is what decides (${version})`,
                connected((driver) => {
                    driver.serve(serving({}));
                    expect(ask(driver, chosen).chunks).toHaveLength(3);
                    expect(driver.requestsFor("query_stream")).toHaveLength(1);
                }, version),
            );

        // 2.x also asked when no version was known at all; the handshake always reads one.
        for (const version of ["", "nightly", "not a version"])
            test(
                `is asked when the version is not known or not understood (${JSON.stringify(version)})`,
                connected((driver) => {
                    driver.serve(serving({}));
                    ask(driver, chosen);
                    expect(driver.requestsFor("query_stream")).toHaveLength(1);
                }, version),
            );
    });

    test(
        "a long burst of frames arrives complete and in order",
        connected((driver) => {
            const batches = [16, 32, 64, 128];
            while (batches.reduce((total, size) => total + size, 0) < 2000) batches.push(256);
            let next = 0;
            const frames: Array<Readonly<Record<string, unknown>>> = [
                { stream: "begin", statements: 1 },
            ];
            for (const size of batches)
                frames.push({
                    stream: "rows",
                    index: 0,
                    values: Array.from({ length: size }, () => next++),
                });
            frames.push({
                stream: "finished",
                index: 0,
                time: "1ms",
                type: "other",
                single: false,
            });
            frames.push({ stream: "end", results: 1, time: "1ms" });
            driver.serve(serving({ frames }));
            const rows = ask(driver, chosen).chunks.flatMap((chunk) =>
                chunk.kind === "rows" ? chunk.rows : [],
            );
            expect(rows).toEqual(Array.from({ length: next }, (_, index) => index));
        }),
    );

    test(
        "two streams on one connection keep their own frames",
        connected((driver) => {
            // The server answers both, interleaved, after both were sent.
            const held: Array<string> = [];
            driver.serve((frame) => {
                if (frame.method === "query_stream") held.push(frame.id);
            });
            const one = driver.call({ method: "query", params: ["SELECT 1"] }, { stream: chosen });
            const two = driver.call({ method: "query", params: ["SELECT 2"] }, { stream: chosen });
            const [first, second] = held;
            for (const id of [first, second])
                driver.respond({ id, result: { stream: "begin", statements: 1 } });
            for (const part of ["a", "b"])
                for (const [id, marker] of [
                    [first, "one"],
                    [second, "two"],
                ] as const)
                    driver.respond({
                        id,
                        result: { stream: "rows", index: 0, values: [`${marker}-${part}`] },
                    });
            const rowsOf = (id: typeof one) =>
                driver.commands.flatMap((command) =>
                    command.kind === "chunk" && command.id === id && command.chunk.kind === "rows"
                        ? command.chunk.rows
                        : [],
                );
            expect(rowsOf(one)).toEqual(["one-a", "one-b"]);
            expect(rowsOf(two)).toEqual(["two-a", "two-b"]);
        }),
    );

    test(
        "a stream abandoned between frames lets go of its consumer at once",
        connected((driver) => {
            driver.serve(
                serving({
                    frames: [
                        { stream: "begin", statements: 1 },
                        { stream: "rows", index: 0, values: [{ n: 1 }] },
                    ],
                }),
            );
            const { id } = ask(driver, chosen);
            // Leaving answers at once, whether or not a frame ever comes.
            expect(driver.connection.cancel(id)).toMatchObject({ was: "written", sent: true });
            driver.flush();
            const [stream] = driver.requestsFor("query_stream");
            expect(driver.requestsFor("query_cancel").map((frame) => frame.params)).toEqual([
                [stream?.id],
            ]);
        }),
    );

    test(
        "abandoning a read parked on a frame lets go of the consumer at once",
        connected((driver) => {
            driver.serve(
                serving({
                    frames: [
                        { stream: "begin", statements: 1 },
                        { stream: "rows", index: 0, values: [{ n: 1 }] },
                    ],
                }),
            );
            const { id } = ask(driver, chosen);
            driver.connection.cancel(id);
            // Leaving twice, as a race and a return both do, cancels once.
            expect(driver.connection.cancel(id)).toEqual({ was: "settled" });
            driver.flush();
            expect(driver.requestsFor("query_cancel")).toHaveLength(1);
        }),
    );

    test(
        "a stream which ran to its end is not cancelled",
        connected((driver) => {
            driver.serve(serving({}));
            const { id, outcome } = ask(driver, chosen);
            expect(outcome).toEqual(ended);
            expect(driver.connection.cancel(id)).toEqual({ was: "settled" });
            driver.flush();
            expect(driver.requestsFor("query_cancel")).toEqual([]);
        }),
    );

    test(
        "every streaming request carries its own id",
        connected((driver) => {
            driver.serve(serving({}));
            ask(driver, chosen, { method: "query", params: ["SELECT 1"] });
            ask(driver, chosen, { method: "query", params: ["SELECT 2"] });
            const ids = driver.requestsFor("query_stream").map((frame) => frame.id);
            expect(ids).toHaveLength(2);
            expect(new Set(ids).size).toBe(2);
            for (const id of ids) expect(id).toMatch(/^\d+$/);
        }),
    );

    test(
        "a response which is not a frame fails the stream",
        connected((driver) => {
            driver.serve((frame, reply) => {
                if (frame.method === "query_stream") reply({ id: frame.id, result: [{ n: 1 }] });
            });
            const answer = ask(driver, chosen);
            expect(answer.fellBack).toBe(false);
            expect(answer.outcome).toMatchObject({
                kind: "server-error",
                error: { source: "protocol", reason: "unexpected-answer" },
            });
        }),
    );

    test(
        "a query which lost its socket before any frame is failed, never sent again",
        connected((driver) => {
            // The socket dies with the request written and nothing framed. The server enqueues
            // `begin` ahead of executing, so a frame that never arrived does not show that the
            // query never ran, and sending it again would run it twice.
            driver.serve(undefined);
            const { id } = ask(driver, chosen, { method: "query", params: ["CREATE person"] });
            driver.drop();
            expect(driver.outcomes.get(id)).toEqual(terminated);
            driver.serve(serving({}));
            driver.connect();
            expect(driver.requestsFor("query_stream")).toHaveLength(1);
            expect(driver.requestsFor("query")).toEqual([]);
        }),
    );

    test(
        "closing fails a query in flight, streamed or buffered alike",
        connected((driver) => {
            driver.serve(undefined);
            const streamed = ask(driver, chosen).id;
            const plain = ask(driver, { ...chosen, configured: false }).id;
            driver.take({ kind: "shutdown", reason: "closed" });
            for (const id of [streamed, plain])
                expect(driver.outcomes.get(id)).toEqual({
                    kind: "terminated",
                    sent: true,
                    reason: "closed",
                });
        }),
    );

    test(
        "a query issued after closing is refused rather than queued",
        connected((driver) => {
            driver.take({ kind: "shutdown", reason: "closed" });
            expect(driver.connection.register("user", query, { stream: chosen })).toEqual({
                accepted: false,
                outcome: { kind: "unavailable", sent: false, reason: "closed" },
            });
            expect(driver.connection.next()).toBeUndefined();
        }),
    );

    test(
        "a query which lost its socket part way through is failed, never replayed",
        connected((driver) => {
            driver.serve(
                serving({
                    frames: [
                        { stream: "begin", statements: 1 },
                        { stream: "rows", index: 0, values: [{ n: 1 }] },
                    ],
                }),
            );
            const { id } = ask(driver, chosen);
            driver.drop();
            expect(driver.outcomes.get(id)).toEqual(terminated);
            driver.connect();
            expect(driver.requestsFor("query")).toEqual([]);
            expect(driver.requestsFor("query_stream")).toHaveLength(1);
        }),
    );

    test(
        "a second query and live notifications flow while a stream is open",
        connected((driver) => {
            const policy = bufferPolicy(8, "fail");
            if (policy === undefined) throw new Error("no policy");
            const live = new Sqon.Uuid("018f0b50-6a2d-7000-8000-0000000000cc");
            // type assertion: the id of a live query as the server makes it
            const liveId = live.toString() as LiveQueryId;
            let held: string | undefined;
            driver.serve((frame, reply) => {
                if (frame.method !== "query_stream") return;
                // The long running query is left open; anything else is answered in full.
                if (frame.params?.[0] === "SLEEP 5s") {
                    held = frame.id;
                    reply({ id: frame.id, result: { stream: "begin", statements: 1 } });
                    return;
                }
                for (const each of [
                    { stream: "begin", statements: 1 },
                    { stream: "value", index: 0, value: 7 },
                    { stream: "finished", index: 0, time: "1ms", type: "other", single: true },
                    { stream: "end", results: 1, time: "1ms" },
                ])
                    reply({ id: frame.id, result: each });
            });
            const sleeping = ask(driver, chosen, { method: "query", params: ["SLEEP 5s"] });
            driver.take({
                kind: "live-subscribe",
                generation: driver.generation,
                id: liveId,
                policy,
            });
            const second = ask(driver, chosen, { method: "query", params: ["RETURN 7"] });
            expect(second.chunks.at(-1)).toMatchObject({ kind: "single", value: 7 });
            // A live notification carries no request id, and is routed by its query's id.
            driver.respond({
                result: {
                    id: live,
                    action: "CREATE",
                    record: new Sqon.RecordId("thing", 1),
                    result: { n: 1 },
                },
            });
            const pulled = driver.connection.pull(driver.generation, liveId);
            expect(pulled.kind === "events" ? pulled.events[0].action : pulled.kind).toBe("CREATE");
            // And the held stream still completes on its own terms.
            for (const each of [
                { stream: "value", index: 0, value: "slept" },
                { stream: "finished", index: 0, time: "5s", type: "other", single: true },
                { stream: "end", results: 1, time: "5s" },
            ])
                driver.respond({ id: held, result: each });
            const chunks = driver.commands.flatMap((command) =>
                command.kind === "chunk" && command.id === sleeping.id ? [command.chunk] : [],
            );
            expect(chunks).toEqual([expect.objectContaining({ kind: "single", value: "slept" })]);
            expect(driver.outcomes.get(sleeping.id)).toEqual(ended);
        }),
    );
});
