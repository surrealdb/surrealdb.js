/**
 * Transactions and live queries against a real SurrealDB server (decisions 12, 13, 21, 33 and
 * 37): what the server answers, and the SurrealQL the SDK builds (`server-answers` in
 * `v3/TYPES.md`).
 *
 * This file needs the `surreal` binary and the network, so it is under `integration/`, which
 * `bun run v3:unit` does not run, and `bun run v3:integration` does.
 *
 * It starts a server in memory on a free port, and stops it after. Each test builds the transport
 * lane's WebSocket layer, or an HTTP transport over its module, and runs `Transaction.ts` and
 * `Live.ts` on it with the session's own calls as the handle (`parts.ts`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RecordId, Table, Uuid } from "@surrealdb/sqon";
import {
    Context,
    Deferred,
    Effect,
    Exit,
    Fiber,
    Layer,
    Redacted,
    Schedule,
    type Scope,
    Stream,
} from "effect";
import getPort from "get-port";
import { surql } from "../../../../sdk/src/BoundQuery.ts";
import { AccessToken, Database, LiveQueryId, Namespace } from "../../../../sdk/src/Brand.ts";
import type * as Capability from "../../../../sdk/src/Capability.ts";
import { expr, gt } from "../../../../sdk/src/Expr.ts";
import {
    isTransactionConflict,
    type ServerFeature,
    SurrealAlreadyExistsError,
    SurrealUsageError,
    type TransactionConflict,
} from "../../../../sdk/src/errors.ts";
import { type LiveQueryFields, liveOn } from "../../../../sdk/src/Live.ts";
import { handleOf } from "../../../../sdk/src/parts.ts";
import {
    type SessionRoute,
    type Transaction,
    type TransactionHandle,
    transactionOn,
    withTransactionOn,
} from "../../../../sdk/src/Transaction.ts";
import * as Http from "../../../../sdk/src/transport/Http.ts";
import {
    connection,
    SurrealTransport,
    type TransportShape,
} from "../../../../sdk/src/transport/Transport.ts";
import * as WebSocket from "../../../../sdk/src/transport/WebSocket.ts";
import { failureOf, successOf } from "../../unit/client/tx-live-fakes.ts";
import {
    liveBindings,
    mislabelledConflicts,
    serverBefore,
    sessions,
    structuredConflicts,
    structuredErrors,
    testOn,
} from "../server-version.ts";

const namespace = Namespace("txlive");
const database = Database("txlive");
let server: ReturnType<typeof Bun.spawn> | undefined;
let port = 0;

beforeAll(async () => {
    port = await getPort();
    server = Bun.spawn(
        [
            // The server under test: the one `server-version.ts` reads, so a gate and the run agree.
            process.env.SURREAL_EXECUTABLE_PATH ?? "surreal",
            "start",
            "--user",
            "root",
            "--pass",
            "root",
            "--bind",
            `127.0.0.1:${port}`,
            "memory",
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    for (let attempt = 0; attempt < 100; attempt++) {
        const healthy = await fetch(`http://127.0.0.1:${port}/health`).then(
            (response) => response.ok,
            () => false,
        );
        if (healthy) return;
        await Bun.sleep(100);
    }
    throw new Error("the server did not start");
}, 20_000);

afterAll(() => {
    server?.kill();
});

// What the HTTP route below says the server has: what a server before 3.0 lacks, it does not claim.
const features: ReadonlyArray<ServerFeature> = serverBefore("3.0.0")
    ? []
    : ["transactions", "sessions"];

/** The tables the tests write and read. */
const tables = [
    "batch",
    "atomic",
    "committed",
    "isolated",
    "cancelled",
    "interrupted",
    "leaked",
    "counter",
    "contested",
    "watched",
    "selected",
];

/**
 * A WebSocket connection, signed in as root and using the test's namespace and database, as the
 * client's start would leave it: the transport lane's layer, built in the caller's scope.
 */
const overWebSocket = Effect.gen(function* () {
    const context = yield* Layer.build(
        WebSocket.layer(`ws://127.0.0.1:${port}/rpc`, { reconnect: Schedule.recurs(0) }),
    );
    const shape = Context.get(context, SurrealTransport);
    if (shape.ready !== undefined) yield* shape.ready;
    yield* shape.request({ method: "signin", params: [{ user: "root", pass: "root" }] });
    yield* shape.request({
        method: "query",
        params: [
            `DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database};`,
        ],
    });
    yield* shape.request({ method: "use", params: [namespace, database] });
    // A server of 3.x refuses to read a table that does not exist, and a test that expects to
    // find nothing reads an empty one.
    yield* shape.request({
        method: "query",
        params: [tables.map((table) => `DEFINE TABLE IF NOT EXISTS ${table};`).join(" ")],
    });
    const route: SessionRoute = { transport: shape, session: undefined, admit: Effect.void };
    const capabilities = Layer.succeedContext(context);
    return { route, capabilities };
});

/** Runs a program on a fresh connection, closed after it. */
const withSocket = <A, E>(
    program: (
        connection: Effect.Success<typeof overWebSocket>,
    ) => Effect.Effect<A, E, Capability.Transactions | Capability.Live | Scope.Scope>,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.flatMap(overWebSocket, (made) =>
                Effect.provide(program(made), made.capabilities),
            ),
        ),
    );

/** The records of a table, read outside any transaction. */
const recordsOf = (route: SessionRoute, table: string) =>
    Effect.map(
        route.transport.request({ method: "query", params: [`SELECT VALUE id FROM ${table}`, {}] }),
        (answer) => (Array.isArray(answer) ? answer[0]?.result : undefined),
    );

describe("transaction([...]) against the server", () => {
    test("over WebSocket: the batch is applied, and each query's result is given without BEGIN and COMMIT", async () => {
        const { results, after } = await withSocket(({ route }) =>
            Effect.gen(function* () {
                const results = yield* transactionOn(route)([
                    "CREATE batch:1 SET n = 1",
                    "CREATE batch:2 SET n = 2",
                ]);
                return { results, after: yield* recordsOf(route, "batch") };
            }),
        );
        expect(results).toHaveLength(2);
        expect(after).toStrictEqual([new RecordId("batch", 1), new RecordId("batch", 2)]);
    });

    testOn(structuredErrors)(
        "over WebSocket: a failing statement fails the batch with its cause, and nothing of it is applied",
        async () => {
            const { exit, after } = await withSocket(({ route }) =>
                Effect.gen(function* () {
                    yield* transactionOn(route)(["CREATE atomic:1"]);
                    const exit = yield* Effect.exit(
                        transactionOn(route)([
                            "CREATE atomic:2",
                            "CREATE atomic:1",
                            "CREATE atomic:3",
                        ]),
                    );
                    return { exit, after: yield* recordsOf(route, "atomic") };
                }),
            );
            const error = failureOf(exit);
            expect(error).toBeInstanceOf(SurrealAlreadyExistsError);
            expect(error instanceof SurrealAlreadyExistsError && error.statement).toBe(2);
            expect(after).toStrictEqual([new RecordId("atomic", 1)]);
        },
    );

    test("over HTTP, which has no interactive transactions, the batch works the same", async () => {
        const http = Http.make(`http://127.0.0.1:${port}/rpc`);
        const signin = await Effect.runPromise(
            http.request({ method: "signin", params: [{ user: "root", pass: "root" }] }),
        );
        const token = AccessToken(Redacted.make(String(signin)));
        const session = { namespace, database, token };
        const shape: TransportShape = {
            connection: connection(),
            copy: http.copy,
            request: (call) => http.request({ method: call.method, params: call.params }, session),
            supports: (feature) => features.includes(feature),
            // This test reads nothing of the session's state.
            session: () => ({
                current: Effect.succeed(undefined),
                changes: Stream.make(undefined),
            }),
            status: { current: Effect.succeed("connected"), changes: Stream.empty },
        };
        const route: SessionRoute = { transport: shape, session: undefined, admit: Effect.void };
        const results = await Effect.runPromise(
            transactionOn(route)(["CREATE overhttp:1 SET n = 1", "SELECT VALUE n FROM overhttp"]),
        );
        expect(results).toHaveLength(2);
        expect(results[1]).toStrictEqual([1]);
    });
});

describe("withTransaction against the server", () => {
    testOn(sessions)("a body that succeeds is committed: what it wrote is seen after", async () => {
        const after = await withSocket(({ route }) =>
            Effect.gen(function* () {
                yield* withTransactionOn(route, handleOf)((tx) => tx.query("CREATE committed:1"));
                return yield* recordsOf(route, "committed");
            }),
        );
        expect(after).toStrictEqual([new RecordId("committed", 1)]);
    });

    testOn(sessions)("what a body writes is not seen outside it until it commits", async () => {
        const { inside, outside } = await withSocket(({ route }) =>
            Effect.gen(function* () {
                let outside: unknown;
                const inside = yield* withTransactionOn(
                    route,
                    handleOf,
                )((tx) =>
                    Effect.gen(function* () {
                        yield* tx.query("CREATE isolated:1");
                        outside = yield* recordsOf(route, "isolated");
                        return yield* tx.query("SELECT VALUE id FROM isolated");
                    }),
                );
                return { inside, outside };
            }),
        );
        expect(outside).toStrictEqual([]);
        expect(inside).toStrictEqual([[new RecordId("isolated", 1)]]);
    });

    testOn(sessions)("a body that fails is cancelled: nothing it wrote is applied", async () => {
        const { exit, after } = await withSocket(({ route }) =>
            Effect.gen(function* () {
                const exit = yield* Effect.exit(
                    withTransactionOn(
                        route,
                        handleOf,
                    )((tx) =>
                        Effect.andThen(
                            tx.query("CREATE cancelled:1"),
                            Effect.fail(new SurrealUsageError({ reason: "session-closed" })),
                        ),
                    ),
                );
                return { exit, after: yield* recordsOf(route, "cancelled") };
            }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(after).toStrictEqual([]);
    });

    testOn(sessions)(
        "a body that is interrupted is cancelled: nothing it wrote is applied",
        async () => {
            const after = await withSocket(({ route }) =>
                Effect.gen(function* () {
                    const wrote = yield* Deferred.make<void>();
                    const fiber = yield* Effect.forkChild(
                        withTransactionOn(
                            route,
                            handleOf,
                        )((tx) =>
                            Effect.andThen(
                                Effect.andThen(
                                    tx.query("CREATE interrupted:1"),
                                    Deferred.succeed(wrote, undefined),
                                ),
                                Effect.never,
                            ),
                        ),
                    );
                    yield* Deferred.await(wrote);
                    yield* Fiber.interrupt(fiber);
                    return yield* recordsOf(route, "interrupted");
                }),
            );
            expect(after).toStrictEqual([]);
        },
    );

    testOn(sessions)(
        "a call left behind by the body fails when it runs after, and the server never sees it",
        async () => {
            const { late, after } = await withSocket(({ route }) =>
                Effect.gen(function* () {
                    let leaked: Effect.Effect<unknown, unknown> | undefined;
                    const capture = <Region>(tx: TransactionHandle<Region>) =>
                        Effect.map(Effect.context<Transaction<Region>>(), (context) => {
                            leaked = Effect.provideContext(tx.query("CREATE leaked:1"), context);
                        });
                    yield* withTransactionOn(route, handleOf)((tx) => capture(tx));
                    const late = yield* Effect.exit(leaked ?? Effect.void);
                    return { late, after: yield* recordsOf(route, "leaked") };
                }),
            );
            expect(failureOf(late)).toStrictEqual(
                new SurrealUsageError({ reason: "transaction-ended" }),
            );
            expect(after).toStrictEqual([]);
        },
    );

    /**
     * A transaction that updates a record, and waits while another transaction updates the same
     * record and commits first, so that its own commit conflicts.
     */
    const losesAConflict = (
        table: string,
        options: { readonly retryConflicts?: Schedule.Schedule<unknown, TransactionConflict> },
    ) =>
        withSocket(({ route }) =>
            Effect.gen(function* () {
                yield* route.transport.request({
                    method: "query",
                    params: [`CREATE ${table}:1 SET n = 0`, {}],
                });
                let attempts = 0;
                const read = yield* Deferred.make<void>();
                const other = yield* Deferred.make<void>();
                const first = yield* Effect.forkChild(
                    withTransactionOn(route, handleOf)(
                        (tx) =>
                            Effect.gen(function* () {
                                attempts += 1;
                                yield* tx.query(`UPDATE ${table}:1 SET n += 1`);
                                if (attempts === 1) {
                                    yield* Deferred.succeed(read, undefined);
                                    yield* Deferred.await(other);
                                }
                                return attempts;
                            }),
                        options,
                    ),
                );
                yield* Deferred.await(read);
                yield* withTransactionOn(
                    route,
                    handleOf,
                )((tx) => tx.query(`UPDATE ${table}:1 SET n += 10`));
                yield* Deferred.succeed(other, undefined);
                const exit = yield* Effect.exit(Fiber.join(first));
                const rows = yield* route.transport.request({
                    method: "query",
                    params: [`SELECT VALUE n FROM ${table}:1`, {}],
                });
                return { exit, n: Array.isArray(rows) ? rows[0]?.result : undefined, attempts };
            }),
        );

    testOn(structuredConflicts, mislabelledConflicts)(
        "with retryConflicts a transaction that lost a conflict runs again, and its write lands once",
        async () => {
            const { exit, n, attempts } = await losesAConflict("counter", {
                retryConflicts: Schedule.recurs(3),
            });
            // It lost the conflict once, and ran once more.
            expect(attempts).toBe(2);
            expect(successOf(exit)).toBe(2);
            // The other transaction's 10, and this one's 1, once.
            expect(n).toStrictEqual([11]);
        },
    );

    testOn(structuredConflicts, mislabelledConflicts)(
        "without retryConflicts the conflict is the failure, and nothing of the transaction is applied",
        async () => {
            const { exit, n, attempts } = await losesAConflict("contested", {});
            expect(attempts).toBe(1);
            expect(isTransactionConflict(failureOf(exit))).toBe(true);
            expect(n).toStrictEqual([10]);
        },
    );
});

describe("live and liveOf against the server", () => {
    const isKilled = (route: SessionRoute, uuid: Uuid) =>
        Effect.map(
            route.transport.request({ method: "query", params: ["KILL $id", { id: uuid }] }),
            (answer) => (Array.isArray(answer) ? answer[0]?.status : undefined) === "ERR",
        );

    test("live registers a LIVE SELECT, its id is the server's, and leaving the scope kills it", async () => {
        const { id, killed } = await withSocket(({ route }) =>
            Effect.gen(function* () {
                yield* route.transport.request({
                    method: "query",
                    params: ["DEFINE TABLE IF NOT EXISTS watched", {}],
                });
                const id = yield* Effect.scoped(
                    Effect.flatMap(
                        liveOn(route).live(new Table("watched")),
                        (handle) => handle.id.current,
                    ),
                );
                // A second KILL of the same id is refused: the first, from the scope, ended it.
                return { id, killed: yield* isKilled(route, new Uuid(id)) };
            }),
        );
        expect(new Uuid(id).toString()).toBe(id);
        expect(killed).toBe(true);
    });

    test("a record is watched through its table, which the server accepts", async () => {
        const id = await withSocket(({ route }) =>
            Effect.gen(function* () {
                yield* route.transport.request({
                    method: "query",
                    params: ["DEFINE TABLE IF NOT EXISTS watched", {}],
                });
                return yield* Effect.scoped(
                    Effect.flatMap(
                        liveOn(route).live(new RecordId("watched", 1)),
                        (handle) => handle.id.current,
                    ),
                );
            }),
        );
        expect(new Uuid(id).toString()).toBe(id);
    });

    test("liveOf attaches to a query registered by hand, and leaving the scope kills it", async () => {
        const killed = await withSocket(({ route }) =>
            Effect.gen(function* () {
                yield* route.transport.request({
                    method: "query",
                    params: ["DEFINE TABLE IF NOT EXISTS watched", {}],
                });
                const answer = yield* route.transport.request({
                    method: "query",
                    params: ["LIVE SELECT * FROM watched", {}],
                });
                const uuid = Array.isArray(answer) ? answer[0]?.result : undefined;
                if (!(uuid instanceof Uuid)) return yield* Effect.die("the server gave no id");
                yield* Effect.scoped(liveOn(route).liveOf(LiveQueryId(uuid.toString())));
                return yield* isKilled(route, uuid);
            }),
        );
        expect(killed).toBe(true);
    });

    /** The first `count` events of a live query of `selected`, after `writes` ran. */
    const eventsOf = (
        fields: LiveQueryFields,
        writes: ReadonlyArray<string>,
        count: number,
        what: Table | RecordId = new Table("selected"),
    ) =>
        withSocket(({ route }) =>
            Effect.gen(function* () {
                yield* route.transport.request({
                    method: "query",
                    params: ["DELETE selected", {}],
                });
                const handle = yield* liveOn(route).live(what, fields);
                const events = yield* Effect.forkChild(
                    Stream.runCollect(Stream.take(handle.events, count)),
                );
                for (const write of writes) {
                    yield* route.transport.request({ method: "query", params: [write, {}] });
                }
                return yield* Fiber.join(events);
            }),
        );

    test("live gives the events of the records it watches, as the server sends them", async () => {
        const events = await eventsOf(
            {},
            ["CREATE selected:1 SET n = 1", "UPDATE selected:1 SET n = 2", "DELETE selected:1"],
            3,
        );
        expect(events.map((event) => event.action)).toStrictEqual(["CREATE", "UPDATE", "DELETE"]);
        expect(events[0]).toMatchObject({ id: new RecordId("selected", 1), value: { n: 1 } });
    });

    testOn(liveBindings)("where: only the records for which the condition holds", async () => {
        const where = Effect.runSync(expr(gt("n", 10)));
        const events = await eventsOf(
            { where },
            ["CREATE selected:1 SET n = 1", "CREATE selected:2 SET n = 20"],
            1,
        );
        expect(events).toMatchObject([{ action: "CREATE", id: new RecordId("selected", 2) }]);
    });

    testOn(liveBindings)(
        "where on one record: that record, while the condition holds",
        async () => {
            const events = await eventsOf(
                { where: surql`n > ${10}` },
                [
                    "CREATE selected:1 SET n = 20",
                    "CREATE selected:2 SET n = 30",
                    "UPDATE selected:1 SET n = 40",
                ],
                2,
                new RecordId("selected", 1),
            );
            expect(
                events.map((event) => (event.action === "GAP" ? undefined : event.id)),
            ).toStrictEqual([new RecordId("selected", 1), new RecordId("selected", 1)]);
        },
    );

    testOn(liveBindings)("select fields: each event's value holds those fields only", async () => {
        const events = await eventsOf(
            { select: { fields: ["n"] } },
            ["CREATE selected:1 SET n = 1, m = 2"],
            1,
        );
        expect(events[0]?.action === "GAP" ? undefined : events[0]?.value).toStrictEqual({ n: 1 });
    });

    /**
     * Defect D39 of `v3/DEFECTS.md`: 2.2.2's frame check refused a notification whose value is not
     * an object, and ended the socket. The machine now delivers it.
     */
    testOn(liveBindings)(
        "select value of a scalar field: each event's value is the field (D39)",
        async () => {
            const events = await eventsOf(
                { select: { value: "n" } },
                ["CREATE selected:1 SET n = 7"],
                1,
            );
            expect(events[0]?.action === "GAP" ? undefined : events[0]?.value).toBe(7);
        },
    );

    test("select diff: each event's value is the patches of the change", async () => {
        const events = await eventsOf(
            { select: "diff" },
            ["CREATE selected:1 SET n = 1", "UPDATE selected:1 SET n = 2"],
            2,
        );
        const update = events[1];
        expect(update?.action).toBe("UPDATE");
        expect(update?.action === "GAP" ? undefined : update?.value).toContainEqual(
            expect.objectContaining({ op: "replace", path: "/n", value: 2 }),
        );
    });

    test("fetch: the links named are fetched into each event's value", async () => {
        const events = await eventsOf(
            { fetch: ["friend"] },
            ["CREATE selected:2 SET n = 2", "CREATE selected:1 SET friend = selected:2"],
            2,
        );
        const linking = events.find((event) => event.action !== "GAP" && event.id.id === 1);
        expect(linking?.action === "GAP" ? undefined : linking?.value).toMatchObject({
            friend: { id: new RecordId("selected", 2), n: 2 },
        });
    });

    // The paths 2.2.2 fetched through `type::fields`: an index, the last item, every item, and a
    // name already delimited. Each is fetched, or the test fails with what was not.
    const linked = [
        "CREATE selected:9 SET n = 9",
        "CREATE selected:8 SET n = 8, owner = selected:9",
        "CREATE selected:1 SET friends = [selected:8], meta = { refs: [selected:9] }, `best-friend` = selected:9",
    ];
    const owner = { id: new RecordId("selected", 9), n: 9 };
    const friend = { id: new RecordId("selected", 8), n: 8 };
    // Before 4.0 a live query's FETCH through an array fetches the items and leaves a link past
    // them a link, written out or bound as 2.2.2 bound it; from 4.0 it fetches the whole path.
    const past = serverBefore("4.0.0") ? new RecordId("selected", 9) : owner;
    for (const [path, expected] of [
        ["friends[*].owner", { friends: [{ ...friend, owner: past }] }],
        ["friends[0]", { friends: [friend] }],
        ["friends[$]", { friends: [friend] }],
        ["meta.refs[*]", { meta: { refs: [owner] } }],
        ["`best-friend`", { "best-friend": owner }],
    ] as const) {
        test(`fetch: ${path} is fetched as 2.2.2 fetched it`, async () => {
            const events = await eventsOf({ fetch: [path] }, linked, 3);
            const linking = events.find((event) => event.action !== "GAP" && event.id.id === 1);
            expect(linking?.action === "GAP" ? undefined : linking?.value).toMatchObject(expected);
        });
    }

    test("fetch: a name that must be escaped, and a path through a link, are fetched as named", async () => {
        const events = await eventsOf(
            { fetch: ["best-friend", "best-friend.friend"] },
            [
                "CREATE selected:3 SET n = 3",
                "CREATE selected:2 SET n = 2, friend = selected:3",
                "CREATE selected:1 SET `best-friend` = selected:2",
            ],
            3,
        );
        const linking = events.find((event) => event.action !== "GAP" && event.id.id === 1);
        expect(linking?.action === "GAP" ? undefined : linking?.value).toMatchObject({
            "best-friend": { id: new RecordId("selected", 2), friend: { n: 3 } },
        });
    });
});
