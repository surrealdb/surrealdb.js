import { describe, expect, test } from "bun:test";
import { BoundQuery, Surreal, SurrealEncodeError, surql } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { CborCodec } from "@surrealdb/sqon";
import { Context, Effect, Fiber, Layer, Schedule } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { batchVersion } from "../../../../sdk/src/internal/batch.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { transactionOn } from "../../../../sdk/src/Transaction.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { reason } from "../promise/support.ts";
import { run, settle } from "../transport/clock.ts";
import { answer, fakeServer } from "../transport/fake-server.ts";
import { failureOf, ok, scriptedTransport } from "./tx-live-fakes.ts";

const first = "UPDATE probe:counter SET n = 1 RETURN NONE";
const last = "UPDATE probe:counter SET n = 2 RETURN NONE";
const branch = "IF true { RETURN 1 }";

describe("an escaping batch RETURN is refused before the first write", () => {
    for (const api of ["effect", "promise"]) {
        test(`${api} keeps the query index on 3.3.5 and sends no query`, async () => {
            const server = fakeServer({
                version: "surrealdb-3.3.5",
                refuse: ({ method }) =>
                    method === "query"
                        ? { code: -32000, message: "unexpected dispatch" }
                        : undefined,
            });
            const layer = Surreal.layer({ requestTimeout: "2 seconds" }).pipe(
                Layer.provide(
                    WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", { dial: server.dial }),
                ),
            );
            await using db = await SurrealClient.connect(layer);
            for (const [queries, index] of [
                [[first, branch, last], 1],
                [[first, "1 + (IF true { RETURN 9 })", last], 1],
                [[first, surql`math::abs((IF ${true} { RETURN 1 }))`, last], 1],
                [[first, new BoundQuery(`${branch}; ${last}`)], 1],
                [[`${first}; ${branch}`, last], 0],
                [[first, surql`${new BoundQuery(branch)}`, last], 1],
                [[first, "LET $a = { RETURN 1 }", last], 1],
                [[first, "FOR $x IN [1] { RETURN $x }", last], 1],
            ] as const) {
                const error = await reason(
                    api === "promise"
                        ? db.transaction(queries)
                        : db.runEffect(Effect.flatMap(Surreal, (sdk) => sdk.transaction(queries))),
                );
                expect(server.received.filter((call) => call.method === "query")).toHaveLength(0);
                expect(error).toStrictEqual(
                    new SurrealEncodeError({
                        path: `queries[${index}]`,
                        cause: { reason: "return-before-end", index },
                    }),
                );
            }
        });
    }
});

test("a negotiated 4.x keeps block values and the top-level RETURN rule", async () => {
    const fake = scriptedTransport(() => Effect.succeed([ok(null), ok(1), ok(2), ok(null)]));
    const transport = { ...fake.shape, [batchVersion]: () => "surrealdb-4.0.2" };
    const batch = transactionOn({ transport, session: undefined, admit: Effect.void });
    for (const query of [branch, "LET $a = { RETURN 1 }"]) {
        expect(await Effect.runPromise(batch([query, last]))).toEqual([1, 2]);
    }
    expect(await Effect.runPromise(Effect.flip(batch(["RETURN 1", last])))).toStrictEqual(
        new SurrealEncodeError({
            path: "queries[0]",
            cause: { reason: "return-before-end", index: 0 },
        }),
    );
    expect(fake.calls).toHaveLength(2);
});

test("a block RETURN last is allowed from 3.0 and rejected before it", async () => {
    const fake = scriptedTransport(() => Effect.succeed([ok(null), ok(1), ok(2), ok(null)]));
    const runOn = (version: string) => {
        const transport = {
            ...fake.shape,
            [batchVersion]: () => version,
            supports: () => version !== "2.2.2",
        };
        return transactionOn({ transport, session: undefined, admit: Effect.void });
    };
    expect(await Effect.runPromise(runOn("3.3.5")([first, branch]))).toEqual([1, 2]);
    const error = await Effect.runPromise(
        Effect.flip(runOn("2.2.2")([first, "LET $a = { RETURN 1 }"])),
    );
    expect(error).toStrictEqual(
        new SurrealEncodeError({
            path: "queries[1]",
            cause: { reason: "return-replaces-results", index: 1 },
        }),
    );
    expect(fake.calls).toHaveLength(1);
});

for (const [version, queries, reasonCode] of [
    ["surrealdb-3.3.5", [first, branch, last], "return-before-end"],
    ["surrealdb-2.2.2", [first, branch], "return-replaces-results"],
] as const) {
    test(`a queued 4.x batch is checked again before a ${version} socket writes it`, async () => {
        const server = fakeServer({
            version: undefined,
            refuse: ({ method }) =>
                method === "query" ? { code: -32000, message: "unexpected write" } : undefined,
        });
        const exit = await run(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                        dial: server.dial,
                        reconnect: Schedule.spaced("1 second"),
                    }),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* settle;
                answer(server, "version", "surrealdb-4.0.2");
                yield* settle;
                server.sockets[0]?.emit("close", { code: 1006 });
                yield* settle;
                const batch = transactionOn({
                    transport,
                    session: undefined,
                    admit: Effect.void,
                    recheck: () => undefined,
                });
                const fiber = yield* Effect.forkScoped(Effect.exit(batch(queries)));
                yield* settle;
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 second");
                yield* settle;
                answer(server, "version", version);
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        expect(server.received.filter((request) => request.method === "query")).toHaveLength(0);
        expect(failureOf(exit)).toStrictEqual(
            new SurrealEncodeError({
                path: "queries[1]",
                cause: { reason: reasonCode, index: 1 },
            }),
        );
    });
}

test("both HTTP facades refuse the batch without a query or a second version call", async () => {
    const codec = new CborCodec({});
    const methods: Array<string> = [];
    const fetch: Fetch = async (_input, init) => {
        const body = init.body;
        const method =
            body instanceof ArrayBuffer
                ? codec.decode<{ readonly method: string }>(new Uint8Array(body)).method
                : "unknown";
        methods.push(method);
        const result = method === "version" ? "surrealdb-3.3.5" : [];
        return new Response(exactBuffer(codec.encode({ id: 1, result })), {
            status: 200,
            headers: { "Content-Type": CBOR_MEDIA_TYPE },
        });
    };
    const layer = Surreal.layer().pipe(
        Layer.provide(HttpTransport.layer("http://127.0.0.1:8000", { fetch })),
    );
    await using db = await SurrealClient.connect(layer);
    const queries = [first, branch, last];
    const error = new SurrealEncodeError({
        path: "queries[1]",
        cause: { reason: "return-before-end", index: 1 },
    });
    expect(await reason(db.transaction(queries))).toStrictEqual(error);
    expect(
        await reason(db.runEffect(Effect.flatMap(Surreal, (sdk) => sdk.transaction(queries)))),
    ).toStrictEqual(error);
    expect(methods).toEqual(["version"]);
});

test("without a negotiated version an early block return is refused but value blocks run", async () => {
    const fake = scriptedTransport(() => Effect.succeed([ok(null), ok(1), ok(2), ok(null)]));
    const batch = transactionOn({ transport: fake.shape, session: undefined, admit: Effect.void });
    expect(await Effect.runPromise(Effect.flip(batch([first, branch, last])))).toStrictEqual(
        new SurrealEncodeError({
            path: "queries[1]",
            cause: { reason: "return-before-end", index: 1 },
        }),
    );
    expect(fake.calls).toHaveLength(0);
    expect(await Effect.runPromise(batch(["LET $a = { LET $b = 1; $b }", last]))).toEqual([1, 2]);
    expect(fake.calls).toHaveLength(1);
});
