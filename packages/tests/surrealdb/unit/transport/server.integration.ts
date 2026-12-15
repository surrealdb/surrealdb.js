/**
 * The WebSocket and HTTP transports against a real SurrealDB server: connect, query, drop and
 * reconnect, with the session restored, a streamed query and a live query.
 *
 * This file needs the `surreal` command and is not named `*.test.ts`, so `bun run v3:unit`, which
 * needs no server, does not run it. Run it by name:
 *
 *     cd packages/tests/surrealdb && bun test ./unit/transport/server.integration.ts
 *
 * Each test starts its own server in memory on a free port, and the reconnect test kills it and
 * starts it again on the same port. The clock is the real one.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { CborCodec, ShapedCodec, Uuid } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Database, LiveQueryId, Namespace } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealTimeoutError, SurrealUsageError } from "../../../../sdk/src/errors.ts";
import { killLate } from "../../../../sdk/src/Live.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { connect, open, WebSocketTransport } from "../../../../sdk/src/transport/WebSocket.ts";
import { start as startClientServer } from "../../integration/client/server.ts";
import { startHookLimit } from "../../integration/limits.ts";
import {
    killedOnKill,
    refreshTokens,
    sessions,
    streaming,
    structuredErrors,
    testOn,
    typeCheckNames,
} from "../../integration/server-version.ts";

// The server under test: the one `server-version.ts` reads, so a gate and the run agree.
const surreal = process.env.SURREAL_EXECUTABLE_PATH ?? Bun.which("surreal");

/** One server process, in memory, with a root user. */
interface Server {
    readonly port: number;
    readonly stop: () => Promise<void>;
}

const running: Array<Server> = [];

const healthy = async (port: number): Promise<boolean> => {
    try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        return response.status === 200;
    } catch {
        return false;
    }
};

const start = async (port: number): Promise<Server> => {
    if (surreal === null) throw new Error("the surreal command is not installed");
    const process = Bun.spawn(
        [
            surreal,
            "start",
            "--username",
            "root",
            "--password",
            "root",
            "--bind",
            `127.0.0.1:${port}`,
            "--log",
            "none",
            "memory",
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    for (let tries = 0; tries < 200; tries++) {
        if (await healthy(port)) break;
        await Bun.sleep(50);
    }
    const server: Server = {
        port,
        stop: async () => {
            process.kill("SIGKILL");
            await process.exited;
        },
    };
    running.push(server);
    return server;
};

afterEach(async () => {
    for (const server of running.splice(0)) await server.stop();
});

const freePort = (): number => 20000 + Math.floor(Math.random() * 20000);

/** The result of the one statement of a query's answer. */
const resultOf = (answer: unknown): unknown => {
    if (!Array.isArray(answer)) return answer;
    const [first] = answer;
    return typeof first === "object" && first !== null && "result" in first ? first.result : first;
};

const runScoped = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(program));

describe("the WebSocket transport against a server", () => {
    test("connect, query, drop and reconnect: the session is restored before the next call", async () => {
        const port = freePort();
        let server = await start(port);
        const results = await runScoped(
            Effect.gen(function* () {
                const connection = yield* connect(`ws://127.0.0.1:${port}/rpc`, {
                    reconnect: Schedule.spaced("100 millis"),
                });
                const restored = yield* Effect.forkScoped(
                    Stream.runCollect(Stream.take(connection.restores, 1)),
                );
                // The provider's sign-in, then the hand-over (decision 24). A server started
                // again has a new key, so it refuses the old server's token: the restore falls
                // through to the credentials provider.
                yield* connection.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                yield* connection.credentials(
                    undefined,
                    Effect.succeed({ username: "root", password: Redacted.make("root") }),
                );
                yield* connection.request({ method: "use", params: ["test", "test"] });
                yield* connection.request({ method: "let", params: ["greeting", "hello"] });
                const ask = {
                    method: "query",
                    params: ["RETURN [session::ns(), session::db(), $greeting]"],
                } as const;
                const before = resultOf(yield* connection.request(ask));
                yield* connection.request({
                    method: "query",
                    params: ["CREATE person:one SET name = 'one'"],
                });

                // The server goes away and comes back, empty, on the same address.
                yield* Effect.promise(() => server.stop());
                yield* Effect.sleep("300 millis");
                const dropped = yield* connection.status.current;
                server = yield* Effect.promise(() => start(port));

                const after = resultOf(yield* connection.request(ask, { timeout: "15 seconds" }));
                // Only the root user may ask this: the restore authenticated the session again.
                // (The server started again in memory and lost the namespace, and a `use` made
                // before authenticating does not define it, so writing into it is not the test.)
                const created = resultOf(
                    yield* connection.request({ method: "query", params: ["INFO FOR ROOT"] }),
                );
                return {
                    before,
                    after,
                    dropped,
                    created,
                    restored: yield* Fiber.join(restored),
                    status: yield* connection.status.current,
                };
            }),
        );
        expect(results.before).toEqual(["test", "test", "hello"]);
        expect(results.dropped).toBe("reconnecting");
        // Restored on every server: a 2.x server refuses `let` on a socket not yet signed in, and
        // the restore sends it once more after it authenticated (ruling 16).
        expect(results.after).toEqual(["test", "test", "hello"]);
        expect(typeof results.created === "object" && results.created !== null).toBe(true);
        expect(results.created).toHaveProperty("namespaces");
        expect(results.restored.map((each) => each.authentication)).toEqual(["credentials"]);
        // The old token's refusal is in the report.
        expect(results.restored[0]?.refusals).toHaveLength(1);
        expect(results.status).toBe("connected");
    }, 30_000);

    testOn(streaming)(
        "a streamed query gives its rows as the server sends them, then ends",
        async () => {
            const port = freePort();
            await start(port);
            const chunks = await runScoped(
                Effect.gen(function* () {
                    const connection = yield* connect(`ws://127.0.0.1:${port}/rpc`);
                    expect(connection.supports("query-streaming")).toBe(true);
                    yield* connection.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    yield* connection.request({ method: "use", params: ["test", "test"] });
                    yield* connection.request({
                        method: "query",
                        params: ["FOR $n IN 1..=5 { CREATE item SET n = $n }"],
                    });
                    return yield* Stream.runCollect(
                        connection.stream({
                            method: "query",
                            params: ["SELECT VALUE n FROM item ORDER BY n; RETURN 7"],
                        }),
                    );
                }),
            );
            const rows = chunks.flatMap((chunk) =>
                chunk.kind === "rows" && chunk.statement === 0 ? [...chunk.rows] : [],
            );
            expect(rows).toEqual([1, 2, 3, 4, 5]);
            const ends = chunks.filter(
                (chunk) => chunk.kind === "finished" || chunk.kind === "single",
            );
            expect(ends.map((chunk) => chunk.statement)).toEqual([0, 1]);
            const single = chunks.find((chunk) => chunk.kind === "single");
            expect(single?.kind === "single" ? single.value : undefined).toBe(7);
        },
        30_000,
    );

    testOn(streaming)(
        "a streamed query is under its timeout, and one whose check refuses writes nothing",
        async () => {
            const port = freePort();
            await start(port);
            const refused = new SurrealUsageError({ reason: "session-closed" });
            const found = await runScoped(
                Effect.gen(function* () {
                    const connection = yield* connect(`ws://127.0.0.1:${port}/rpc`);
                    yield* connection.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    yield* connection.request({ method: "use", params: ["test", "test"] });
                    yield* connection.request({ method: "query", params: ["DEFINE TABLE item"] });
                    const began = Date.now();
                    const slow = yield* Effect.exit(
                        Stream.runDrain(
                            connection.stream(
                                { method: "query", params: ["SLEEP 2s; RETURN 5"] },
                                { timeout: "100 millis" },
                            ),
                        ),
                    );
                    const elapsed = Date.now() - began;
                    const checked = yield* Effect.exit(
                        Stream.runDrain(
                            connection.stream(
                                { method: "query", params: ["CREATE item:checked"] },
                                { recheck: () => refused },
                            ),
                        ),
                    );
                    const stored = resultOf(
                        yield* connection.request({
                            method: "query",
                            params: ["SELECT VALUE id FROM item"],
                        }),
                    );
                    return { slow, elapsed, checked, stored };
                }),
            );
            const slow = Exit.findErrorOption(found.slow);
            const timedOut = slow._tag === "Some" ? slow.value : undefined;
            expect(timedOut).toBeInstanceOf(SurrealTimeoutError);
            expect(timedOut instanceof SurrealTimeoutError && timedOut.sent).toBe(true);
            expect(found.elapsed).toBeLessThan(1500);
            const checked = Exit.findErrorOption(found.checked);
            expect(checked._tag === "Some" ? checked.value : undefined).toBe(refused);
            expect(found.stored).toEqual([]);
        },
        30_000,
    );

    testOn(killedOnKill)(
        "a live query's notifications reach its reader, and its kill ends the stream",
        async () => {
            const port = freePort();
            await start(port);
            const { seen, reason } = await runScoped(
                Effect.gen(function* () {
                    const connection = yield* connect(`ws://127.0.0.1:${port}/rpc`);
                    yield* connection.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    yield* connection.request({ method: "use", params: ["test", "test"] });
                    // Writing as root defines the namespace and the database the live query needs.
                    yield* connection.request({ method: "query", params: ["CREATE person:zero"] });
                    const registered = resultOf(
                        yield* connection.request({
                            method: "query",
                            params: ["LIVE SELECT * FROM person"],
                        }),
                    );
                    // The answer holds a UUID, of the copy of sqon the transport decoded it with.
                    if (typeof registered !== "object" || registered === null) {
                        throw new Error("no live query id");
                    }
                    const id = LiveQueryId(String(registered));
                    const seen: Array<string> = [];
                    const reader = yield* Effect.forkScoped(
                        Effect.flip(
                            Stream.runForEach(connection.notifications(id), (notification) =>
                                Effect.sync(() => seen.push(notification.action)),
                            ),
                        ),
                    );
                    // One query each: a server, 2.x or 3.3, may send the notifications of the
                    // statements of one query out of order, so one query of three would not prove
                    // the order.
                    for (const text of [
                        "CREATE person:one",
                        "UPDATE person:one SET n = 1",
                        "DELETE person:one",
                    ]) {
                        yield* connection.request({ method: "query", params: [text] });
                    }
                    // The kill waits for the three notifications, not for a fixed time: under load
                    // they can come later than any wait chosen in advance, and a kill sent before
                    // them ends the stream without them.
                    for (let waited = 0; seen.length < 3 && waited < 10_000; waited += 20) {
                        yield* Effect.sleep("20 millis");
                    }
                    yield* connection.request({ method: "query", params: [`KILL u'${id}'`] });
                    const closed = yield* Fiber.join(reader).pipe(Effect.timeout("5 seconds"));
                    return { seen, reason: closed.reason };
                }),
            );
            expect(seen).toEqual(["CREATE", "UPDATE", "DELETE"]);
            expect(["killed", "disconnected"]).toContain(reason);
        },
        30_000,
    );
});

describe("the WebSocket layer's capabilities against a server", () => {
    test("F26: health asks the server's /health endpoint, beside the socket's address", async () => {
        const port = freePort();
        await start(port);
        const asked: Array<string> = [];
        const exit = await runScoped(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(
                        WebSocketTransport.layer(`ws://127.0.0.1:${port}/rpc`, {
                            health: {
                                fetch: (input, init) => {
                                    asked.push(input.toString());
                                    return fetch(input, init);
                                },
                            },
                        }),
                    ),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                return yield* Effect.exit(transport.health ?? Effect.void);
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(asked).toEqual([`http://127.0.0.1:${port}/health`]);
    });

    testOn(sessions)(
        "a transaction's calls carry its id; once committed, the server refuses it as Validation",
        async () => {
            const port = freePort();
            await start(port);
            const { inside, outsideBefore, outsideAfter, refused } = await runScoped(
                Effect.gen(function* () {
                    const context = yield* Layer.build(
                        WebSocketTransport.layer(`ws://127.0.0.1:${port}/rpc`),
                    );
                    const transport = Context.get(context, SurrealTransport);
                    const transactions = Context.get(context, Capability.Transactions);
                    yield* transport.ready ?? Effect.void;
                    yield* transport.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    yield* transport.request({ method: "use", params: ["test", "test"] });
                    yield* transport.request({
                        method: "query",
                        params: ["DEFINE TABLE account SCHEMALESS"],
                    });
                    const transaction = yield* transactions.begin(undefined);
                    const inside = resultOf(
                        yield* transport.request({
                            method: "query",
                            params: [
                                "CREATE account:one RETURN VALUE id; SELECT VALUE id FROM account",
                            ],
                            transaction,
                        }),
                    );
                    const outsideBefore = resultOf(
                        yield* transport.request({
                            method: "query",
                            params: ["SELECT VALUE id FROM account"],
                        }),
                    );
                    yield* transactions.commit(transaction, undefined);
                    const outsideAfter = resultOf(
                        yield* transport.request({
                            method: "query",
                            params: ["SELECT VALUE id FROM account"],
                        }),
                    );
                    const refused = yield* Effect.flip(
                        transport.request({ method: "query", params: ["RETURN 1"], transaction }),
                    );
                    return { inside, outsideBefore, outsideAfter, refused };
                }),
            );
            expect(Array.isArray(inside) ? inside.length : 0).toBe(1);
            expect(outsideBefore).toEqual([]);
            expect(Array.isArray(outsideAfter) ? outsideAfter.length : 0).toBe(1);
            // 2.2.2 gets the same kind: the id is a UUID on the wire, as it sends it.
            expect(refused._tag).toBe("SurrealValidationError");
        },
        30_000,
    );

    test("offered a shaped codec, the server's choice of format carries every call", async () => {
        const port = freePort();
        await start(port);
        const answer = await runScoped(
            Effect.gen(function* () {
                const connection = yield* connect(`ws://127.0.0.1:${port}/rpc`, {
                    codecs: {
                        cbor: new CborCodec({}),
                        cbor2: new CborCodec({ version: 2 }),
                        shaped: new ShapedCodec({}),
                    },
                });
                yield* connection.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                yield* connection.request({ method: "use", params: ["test", "test"] });
                return resultOf(
                    yield* connection.request({
                        method: "query",
                        params: ["RETURN [1, 'two', { three: 3 }]"],
                    }),
                );
            }),
        );
        expect(answer).toEqual([1, "two", { three: 3 }]);
    }, 30_000);
});

describe("the HTTP transport against a server", () => {
    test("ready checks the version; the session's selection and token travel with each call", async () => {
        const port = freePort();
        await start(port);
        const answer = await runScoped(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    HttpTransport.layer(`http://127.0.0.1:${port}/rpc`),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                // Over HTTP a namespace and a database are selected by headers, which name only
                // what exists.
                yield* transport.request({
                    method: "query",
                    params: ["DEFINE NAMESPACE test; USE NS test; DEFINE DATABASE test"],
                });
                yield* transport.request({ method: "use", params: ["test", "test"] });
                yield* transport.request({ method: "let", params: ["greeting", "hi"] });
                return resultOf(
                    yield* transport.request({
                        method: "query",
                        params: [
                            "CREATE person:one SET name = $greeting RETURN VALUE name; RETURN session::ns()",
                        ],
                    }),
                );
            }),
        );
        expect(answer).toEqual(["hi"]);
    }, 30_000);
    test("an expired token is refused with 401, and the call goes again with the provider's", async () => {
        const port = freePort();
        await start(port);
        const answer = await runScoped(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    HttpTransport.layer(`http://127.0.0.1:${port}/rpc`),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                yield* transport.request({
                    method: "query",
                    params: [
                        "DEFINE USER brief ON ROOT PASSWORD 'brief' ROLES OWNER DURATION FOR TOKEN 1s",
                    ],
                });
                // A token that lasts one second, then the root user's provider for the next.
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "brief", pass: "brief" }],
                });
                yield* transport.credentials?.(
                    undefined,
                    Effect.succeed({ username: "root", password: Redacted.make("root") }),
                ) ?? Effect.void;
                yield* Effect.sleep("2500 millis");
                return resultOf(
                    yield* transport.request({ method: "query", params: ["RETURN 42"] }),
                );
            }),
        );
        expect(answer).toBe(42);
    }, 30_000);
});

describe("a session authenticated as B after a sign-up as A, over a reconnect", () => {
    /** A server whose store is a directory, so that a restart keeps the access method's key. */
    const startKept = async (port: number, directory: string): Promise<Server> => {
        if (surreal === null) throw new Error("the surreal command is not installed");
        const child = Bun.spawn(
            [
                surreal,
                "start",
                "--username",
                "root",
                "--password",
                "root",
                "--bind",
                `127.0.0.1:${port}`,
                "--log",
                "none",
                `surrealkv://${directory}`,
            ],
            { stdout: "ignore", stderr: "ignore" },
        );
        for (let tries = 0; tries < 200; tries++) {
            if (await healthy(port)) break;
            await Bun.sleep(50);
        }
        const server: Server = {
            port,
            stop: async () => {
                child.kill("SIGKILL");
                await child.exited;
            },
        };
        running.push(server);
        return server;
    };

    testOn(refreshTokens)(
        "the restore never pairs B's token with A's refresh token: it does not come back as A",
        async () => {
            const port = freePort();
            const directory = `${tmpdir()}/surreal-refresh-${port}-${Date.now()}`;
            let server = await startKept(port, directory);
            const found = await Promise.resolve(
                runScoped(
                    Effect.gen(function* () {
                        const connection = yield* connect(`ws://127.0.0.1:${port}/rpc`, {
                            reconnect: Schedule.spaced("100 millis"),
                        });
                        const restored = yield* Effect.forkScoped(
                            Stream.runCollect(Stream.take(connection.restores, 1)),
                        );
                        yield* connection.request({
                            method: "signin",
                            params: [{ user: "root", pass: "root" }],
                        });
                        yield* connection.request({
                            method: "query",
                            params: [
                                [
                                    "DEFINE NAMESPACE test; USE NS test; DEFINE DATABASE test; USE NS test DB test;",
                                    "DEFINE TABLE user SCHEMALESS PERMISSIONS FULL;",
                                    "DEFINE ACCESS user ON DATABASE TYPE RECORD",
                                    "SIGNUP (CREATE user SET name = $name) SIGNIN (SELECT * FROM user WHERE name = $name)",
                                    "WITH REFRESH DURATION FOR TOKEN 2s, FOR GRANT 1h;",
                                ].join(" "),
                            ],
                        });
                        yield* connection.request({ method: "use", params: ["test", "test"] });
                        // A's grant: an access token and a refresh token.
                        yield* connection.request({
                            method: "signup",
                            params: [{ ac: "user", ns: "test", db: "test", name: "a" }],
                        });
                        // B's token, issued on a connection of its own, then given to this session.
                        const other = Context.get(
                            yield* Layer.build(HttpTransport.layer(`http://127.0.0.1:${port}/rpc`)),
                            SurrealTransport,
                        );
                        yield* other.ready ?? Effect.void;
                        const issued = yield* other.request({
                            method: "signup",
                            params: [{ ac: "user", ns: "test", db: "test", name: "b" }],
                        });
                        const access =
                            typeof issued === "object" && issued !== null
                                ? Reflect.get(issued, "access")
                                : issued;
                        yield* connection.request({ method: "authenticate", params: [access] });
                        const before = resultOf(
                            yield* connection.request({
                                method: "query",
                                params: ["RETURN $auth.name"],
                            }),
                        );
                        // B's token expires; the server goes away and comes back with its store.
                        yield* Effect.sleep("2500 millis");
                        yield* Effect.promise(() => server.stop());
                        yield* Effect.sleep("300 millis");
                        server = yield* Effect.promise(() => startKept(port, directory));
                        // Restored as nobody, the session is refused; restored as A, it answers "a".
                        const after = yield* Effect.exit(
                            Effect.map(
                                connection.request(
                                    { method: "query", params: ["RETURN $auth.name"] },
                                    { timeout: "15 seconds" },
                                ),
                                resultOf,
                            ),
                        );
                        return { before, after, restored: yield* Fiber.join(restored) };
                    }),
                ),
            ).finally(async () => {
                await server.stop();
                await Bun.$`rm -rf ${directory}`.quiet().nothrow();
            });
            expect(found.before).toBe("b");
            expect(Exit.isSuccess(found.after) ? found.after.value : "refused").toBe("refused");
            expect(found.restored.map((each) => each.authentication)).toEqual(["unauthenticated"]);
        },
        30_000,
    );
});

describe("a 401 renewal while the caller signs in as someone else, against a server", () => {
    test("the caller's identity stays current and the refused call is not sent again", async () => {
        const port = freePort();
        await start(port);
        const found = await runScoped(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer(`http://127.0.0.1:${port}/rpc`)),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                yield* transport.request({
                    method: "query",
                    params: [
                        [
                            "DEFINE USER alice ON ROOT PASSWORD 'alice' ROLES OWNER DURATION FOR TOKEN 1s;",
                            "DEFINE USER bob ON ROOT PASSWORD 'bob' ROLES OWNER;",
                            "DEFINE NAMESPACE test; USE NS test; DEFINE DATABASE test; USE NS test DB test;",
                            "DEFINE TABLE counter SCHEMALESS;",
                        ].join(" "),
                    ],
                });
                yield* transport.request({ method: "use", params: ["test", "test"] });
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "alice", pass: "alice" }],
                });
                const gate = yield* Deferred.make<void>();
                yield* transport.credentials?.(
                    undefined,
                    Effect.as(Deferred.await(gate), {
                        username: "alice",
                        password: Redacted.make("alice"),
                    }),
                ) ?? Effect.void;
                yield* Effect.sleep("2500 millis");
                const refused = yield* Effect.forkScoped(
                    Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["CREATE counter SET by = $token.ID"],
                        }),
                    ),
                );
                yield* Effect.sleep("100 millis");
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "bob", pass: "bob" }],
                });
                yield* Deferred.succeed(gate, undefined);
                const exit = yield* Fiber.join(refused);
                const who = resultOf(
                    yield* transport.request({ method: "query", params: ["RETURN $token.ID"] }),
                );
                const rows = resultOf(
                    yield* transport.request({
                        method: "query",
                        params: ["SELECT VALUE by FROM counter"],
                    }),
                );
                return { exit, who, rows };
            }),
        );
        const error = Exit.findErrorOption(found.exit);
        expect(error._tag === "Some" ? Reflect.get(error.value, "status") : "ran").toBe(401);
        expect(found.who).toBe("bob");
        expect(found.rows).toEqual([]);
    }, 30_000);
});

describe("a manual HTTP sign-in after the session's token expired", () => {
    test("is sent without the expired bearer: it succeeds, and the next call runs as it", async () => {
        const port = freePort();
        await start(port);
        const found = await runScoped(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(HttpTransport.layer(`http://127.0.0.1:${port}/rpc`)),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                yield* transport.request({
                    method: "query",
                    params: [
                        "DEFINE USER brief ON ROOT PASSWORD 'brief' ROLES OWNER DURATION FOR TOKEN 1s",
                    ],
                });
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "brief", pass: "brief" }],
                });
                yield* Effect.sleep("2500 millis");
                const signed = yield* Effect.exit(
                    transport.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    }),
                );
                const user = resultOf(
                    yield* transport.request({ method: "query", params: ["RETURN 42"] }),
                );
                return { signed, user };
            }),
        );
        expect(Exit.isSuccess(found.signed)).toBe(true);
        expect(found.user).toBe(42);
    }, 30_000);
});

/**
 * Ported from `packages/tests/surrealdb/integration/protocol/websocket.test.ts` and `http.test.ts`
 * of 2.2.2. 2.2.2's "connection unavailable" waited on `ready` of a client that was never told to
 * connect; a 3.0 transport connects when its layer is built, so its counterpart is a call made
 * after the layer's scope closed, which fails at once and sends nothing (decision 22). Its
 * "reconnect on disconnect" is the WebSocket case above, "connect, query, drop and reconnect",
 * with the status the reconnect goes through below.
 */
describe("the protocols of 2.2.2 against a server", () => {
    const transports = {
        websocket: (port: number) =>
            WebSocketTransport.layer(`ws://127.0.0.1:${port}/rpc`, {
                reconnect: Schedule.spaced("100 millis"),
            }),
        http: (port: number) => HttpTransport.layer(`http://127.0.0.1:${port}/rpc`),
    } as const;

    for (const [name, layerOf] of Object.entries(transports)) {
        test(`${name}: ready, a query, and the status from connecting to closed`, async () => {
            const port = freePort();
            await start(port);
            const statuses: Array<string> = [];
            const info = await runScoped(
                Effect.gen(function* () {
                    const scope = yield* Scope.make();
                    const transport = Context.get(
                        yield* Layer.buildWithScope(layerOf(port), scope),
                        SurrealTransport,
                    );
                    const watcher = yield* Effect.forkScoped(
                        Stream.runForEach(transport.status.changes, (status) =>
                            Effect.sync(() => statuses.push(status)),
                        ),
                    );
                    yield* transport.ready ?? Effect.void;
                    yield* transport.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    const info = resultOf(
                        yield* transport.request({ method: "query", params: ["INFO FOR ROOT"] }),
                    );
                    yield* Scope.close(scope, Exit.void);
                    yield* Effect.sleep("50 millis");
                    yield* Fiber.interrupt(watcher);
                    return info;
                }),
            );
            expect(info).toHaveProperty("namespaces");
            expect(statuses[0]).toBe("connecting");
            expect(statuses).toContain("connected");
            expect(statuses.at(-1)).toBe("closed");
        }, 30_000);
    }

    test("websocket: a call made after the layer's scope closed fails at once, unsent", async () => {
        const port = freePort();
        await start(port);
        const failure = await runScoped(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const transport = Context.get(
                    yield* Layer.buildWithScope(transports.websocket(port), scope),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                yield* Scope.close(scope, Exit.void);
                return yield* Effect.flip(transport.request({ method: "ping", params: [] }));
            }),
        );
        expect(failure._tag).toBe("SurrealConnectionUnavailableError");
    }, 30_000);

    test("http: ready after the layer's scope closed fails, as the connection is gone", async () => {
        const port = freePort();
        await start(port);
        const failure = await runScoped(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const transport = Context.get(
                    yield* Layer.buildWithScope(transports.http(port), scope),
                    SurrealTransport,
                );
                yield* Scope.close(scope, Exit.void);
                return yield* Effect.flip(transport.ready ?? Effect.void);
            }),
        );
        expect(failure._tag).toBe("SurrealConnectError");
    }, 30_000);

    test("websocket: a dropped server is reconnected, through reconnecting back to connected", async () => {
        const port = freePort();
        let server = await start(port);
        const statuses: Array<string> = [];
        await runScoped(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(transports.websocket(port)),
                    SurrealTransport,
                );
                yield* Effect.forkScoped(
                    Stream.runForEach(transport.status.changes, (status) =>
                        Effect.sync(() => statuses.push(status)),
                    ),
                );
                yield* transport.ready ?? Effect.void;
                yield* Effect.promise(() => server.stop());
                yield* Effect.sleep("300 millis");
                server = yield* Effect.promise(() => start(port));
                yield* transport
                    .request({ method: "ping", params: [] })
                    .pipe(Effect.timeout("15 seconds"));
            }),
        );
        const reconnecting = statuses.indexOf("reconnecting");
        expect(reconnecting).toBeGreaterThan(-1);
        expect(statuses.slice(reconnecting)).toContain("connected");
    }, 30_000);
});

/**
 * Ported from `packages/tests/surrealdb/unit/connect.test.ts` of 2.2.2: an address where nothing
 * listens, dialled with the platform's own `WebSocket`. 2.2.2's `reconnect: false` and
 * `attempts: 2` are schedules in 3.0, and both of its errors, `UnexpectedConnectionError` and
 * `ReconnectExhaustionError`, are `SurrealConnectError`, which counts the attempts.
 */
describe("a refused address", () => {
    const refused = () => `ws://127.0.0.1:${freePort()}/rpc` as const;

    const attempt = (reconnect: Schedule.Schedule<unknown, unknown>) =>
        runScoped(
            Effect.gen(function* () {
                const connection = yield* open(refused(), { reconnect });
                const first = yield* Effect.flip(connection.ready);
                // Asked again, `ready` gives the same answer: the connection was not made.
                const again = yield* Effect.flip(connection.ready);
                return { first, again, status: yield* connection.status.current };
            }),
        );

    test("with no reconnect, connecting fails at once with one attempt", async () => {
        const { first, again, status } = await attempt(Schedule.recurs(0));
        expect(first._tag).toBe("SurrealConnectError");
        expect(first._tag === "SurrealConnectError" ? first.attempts : 0).toBe(1);
        expect(again).toBe(first);
        expect(status).toBe("closed");
    }, 30_000);

    test("with two attempts more, it fails once they are spent, and counts all three", async () => {
        const { first, status } = await attempt(
            Schedule.spaced("5 millis").pipe(Schedule.upTo({ times: 2 })),
        );
        expect(first._tag).toBe("SurrealConnectError");
        expect(first._tag === "SurrealConnectError" ? first.attempts : 0).toBe(3);
        expect(status).toBe("closed");
    }, 30_000);
});

/**
 * N01, with F02: a session the caller signed in itself is never made to act as the credentials
 * provider, neither by the HTTP 401 renewal nor by a WebSocket restore that cannot authenticate
 * it. The record user's refused call is not carried out as anyone else.
 */
describe("a record user's refused call against a server", () => {
    const setup = [
        "DEFINE NAMESPACE test; USE NS test; DEFINE DATABASE test; USE NS test DB test;",
        "DEFINE TABLE secret SCHEMALESS PERMISSIONS NONE;",
        "CREATE secret:one; CREATE secret:two;",
        "DEFINE ACCESS user ON DATABASE TYPE RECORD",
        "SIGNUP (CREATE user SET name = $name) SIGNIN (SELECT * FROM user WHERE name = $name)",
        "DURATION FOR TOKEN 2s, FOR SESSION 1h;",
    ].join(" ");
    const signup = {
        method: "signup",
        params: [{ ac: "user", ns: "test", db: "test", name: "reader" }],
    } as const;
    const root = Effect.succeed({ username: "root", password: Redacted.make("root") });

    test("http: after the record token expires the 401 is the answer; root is not asked", async () => {
        const port = freePort();
        await start(port);
        const found = await runScoped(
            Effect.gen(function* () {
                const context = yield* Layer.build(
                    HttpTransport.layer(`http://127.0.0.1:${port}/rpc`),
                );
                const transport = Context.get(context, SurrealTransport);
                yield* transport.ready ?? Effect.void;
                yield* transport.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                yield* transport.credentials?.(undefined, root) ?? Effect.void;
                yield* transport.request({ method: "query", params: [setup] });
                yield* transport.request({ method: "use", params: ["test", "test"] });
                // The caller takes the session over as a record user.
                yield* transport.request(signup);
                const denied = resultOf(
                    yield* transport.request({
                        method: "query",
                        params: ["DELETE secret:one RETURN BEFORE"],
                    }),
                );
                yield* Effect.sleep("3 seconds");
                const refused = yield* Effect.exit(
                    transport.request({
                        method: "query",
                        params: ["DELETE secret:two RETURN BEFORE"],
                    }),
                );
                // A second client, as root, reads what is left.
                const control = Context.get(
                    yield* Layer.build(HttpTransport.layer(`http://127.0.0.1:${port}/rpc`)),
                    SurrealTransport,
                );
                yield* control.ready ?? Effect.void;
                yield* control.request({
                    method: "signin",
                    params: [{ user: "root", pass: "root" }],
                });
                yield* control.request({ method: "use", params: ["test", "test"] });
                const left = resultOf(
                    yield* control.request({
                        method: "query",
                        params: ["SELECT VALUE id FROM secret ORDER BY id"],
                    }),
                );
                return { denied, refused, left };
            }),
        );
        expect(found.denied).toEqual([]);
        expect(Exit.isFailure(found.refused)).toBe(true);
        const error = Exit.findErrorOption(found.refused);
        expect(error._tag === "Some" ? Reflect.get(error.value, "status") : undefined).toBe(401);
        expect(String(found.left)).toBe(String(["secret:one", "secret:two"]));
        expect(Array.isArray(found.left) ? found.left.length : 0).toBe(2);
    }, 30_000);

    testOn(structuredErrors)(
        "websocket: a restore that cannot authenticate the record user leaves it signed out",
        async () => {
            const port = freePort();
            let server = await start(port);
            const found = await runScoped(
                Effect.gen(function* () {
                    const connection = yield* connect(`ws://127.0.0.1:${port}/rpc`, {
                        reconnect: Schedule.spaced("100 millis"),
                    });
                    const restored = yield* Effect.forkScoped(
                        Stream.runCollect(Stream.take(connection.restores, 1)),
                    );
                    yield* connection.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    yield* connection.credentials(undefined, root);
                    yield* connection.request({ method: "query", params: [setup] });
                    yield* connection.request({ method: "use", params: ["test", "test"] });
                    yield* connection.request(signup);
                    // The server goes away and comes back: the record user's token is refused.
                    yield* Effect.promise(() => server.stop());
                    yield* Effect.sleep("300 millis");
                    server = yield* Effect.promise(() => start(port));
                    const asRoot = yield* Effect.exit(
                        connection.request(
                            { method: "query", params: ["INFO FOR ROOT"] },
                            { timeout: "15 seconds" },
                        ),
                    );
                    return { asRoot, restored: yield* Fiber.join(restored) };
                }),
            );
            expect(found.restored.map((each) => each.authentication)).toEqual(["unauthenticated"]);
            // INFO FOR ROOT is refused: the session has no user, and is not root.
            const error = Exit.findErrorOption(found.asRoot);
            expect(error._tag === "Some" ? error.value._tag : "succeeded").toBe(
                "SurrealNotAllowedError",
            );
        },
        30_000,
    );
});

describe("a session's variables under a custom codec, against a server", () => {
    // A codec that writes a `Date` as the text of its day. The default codec would write it as a
    // datetime, so a variable copied through the default codec first reaches the server as
    // another type than a binding of the same value.
    const cbor = new CborCodec({
        valueEncodeVisitor: (value) =>
            value instanceof Date ? value.toISOString().slice(0, 10) : value,
    });
    const day = new Date("2024-02-03T00:00:00Z");
    const ask = "RETURN [type::is_string($v), type::is_datetime($v), <string>$v]";
    const expected = [[true, false, "2024-02-03"]];
    const auth = Auth.provider(
        Effect.succeed({ username: "root", password: Redacted.make("root") }),
    );

    testOn(typeCheckNames)(
        "over WebSocket a binding, `set`, a fork and a restore give the server one type",
        async () => {
            const port = freePort();
            let server = await start(port);
            const seen = await runScoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const bound = yield* db.query(ask, { bindings: { v: day } });
                        yield* db.set("v", day);
                        const set = yield* db.query(ask);
                        const fork = yield* db.fork;
                        const forked = yield* fork.query(ask);
                        yield* Effect.promise(() => server.stop());
                        server = yield* Effect.promise(() => start(port));
                        const restored = yield* db.query(ask);
                        return { bound, set, forked, restored };
                    }),
                    Surreal.layerWebSocket(`ws://127.0.0.1:${port}/rpc`, {
                        namespace: Namespace("test"),
                        database: Database("test"),
                        auth,
                        reconnect: Schedule.spaced("100 millis"),
                        transport: { codecs: { cbor } },
                    }),
                ),
            );
            expect(seen.bound).toEqual(expected);
            expect(seen.set).toEqual(expected);
            expect(seen.forked).toEqual(expected);
            expect(seen.restored).toEqual(expected);
        },
        30_000,
    );

    testOn(typeCheckNames)(
        "over HTTP a binding and `set` give the server one type",
        async () => {
            const port = freePort();
            await start(port);
            const seen = await runScoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const bound = yield* db.query(ask, { bindings: { v: day } });
                        yield* db.set("v", day);
                        const set = yield* db.query(ask);
                        return { bound, set };
                    }),
                    Surreal.layerHttp(`http://127.0.0.1:${port}/rpc`, {
                        namespace: Namespace("test"),
                        database: Database("test"),
                        auth,
                        transport: { codecs: { cbor } },
                    }),
                ),
            );
            expect(seen.bound).toEqual(expected);
            expect(seen.set).toEqual(expected);
        },
        30_000,
    );
});

/**
 * Withhold the first matching reply past the deadline, then hold the compensating request
 * until an unrelated query has finished. Only its own RPC reply establishes cleanup. The
 * relay can inspect server state before and after that reply on the same connection.
 */
const relay = (
    upstreamPort: number,
    holds: (request: Record<string, unknown>) => boolean = (request) => request.method === "begin",
) => {
    const codec = new CborCodec({});
    const held: Array<() => void> = [];
    let heldId: string | undefined;
    let heldResult: unknown;
    const cleanup = Promise.withResolvers<() => void>();
    const acknowledged = Promise.withResolvers<Record<string, unknown>>();
    const compensations: Array<Record<string, unknown>> = [];
    let heldSession: unknown;
    let upstream: WebSocket | undefined;
    /** What the client wrote before the relay's own socket opened. */
    const queued: Array<Uint8Array<ArrayBuffer>> = [];
    const asked = new Map<string, (answer: Record<string, unknown>) => void>();
    const server = Bun.serve({
        port: 0,
        fetch(request, served) {
            const offered = (request.headers.get("sec-websocket-protocol") ?? "")
                .split(",")
                .map((each) => each.trim());
            const protocol = offered.includes("cbor") ? "cbor" : (offered[0] ?? "");
            return served.upgrade(request, {
                headers: { "Sec-WebSocket-Protocol": protocol },
            })
                ? undefined
                : new Response("no upgrade", { status: 400 });
        },
        websocket: {
            open(client) {
                const socket = new WebSocket(`ws://127.0.0.1:${upstreamPort}/rpc`, "cbor");
                socket.binaryType = "arraybuffer";
                upstream = socket;
                socket.onopen = () => {
                    for (const each of queued.splice(0)) socket.send(each);
                };
                socket.onmessage = (event) => {
                    const bytes = new Uint8Array(event.data);
                    const decoded = codec.decode<Record<string, unknown>>(bytes);
                    const id = String(decoded.id);
                    if (decoded.id !== undefined && compensations[0]?.id === decoded.id) {
                        acknowledged.resolve(decoded);
                    }
                    const answered = asked.get(id);
                    if (answered !== undefined) {
                        asked.delete(id);
                        answered(decoded);
                        return;
                    }
                    if (id === heldId && held.length === 0) {
                        heldResult = decoded.result;
                        held.push(() => client.send(bytes));
                        return;
                    }
                    client.send(bytes);
                };
            },
            message(_client, data) {
                const bytes = new Uint8Array(
                    typeof data === "string" ? new TextEncoder().encode(data) : data,
                );
                const decoded = codec.decode<Record<string, unknown>>(bytes);
                if (holds(decoded) && heldId === undefined) {
                    heldId = String(decoded.id);
                    heldSession = decoded.session;
                }
                const socket = upstream;
                if (
                    decoded.method === "cancel" ||
                    decoded.method === "detach" ||
                    (decoded.method === "query" &&
                        Array.isArray(decoded.params) &&
                        decoded.params[0] === "KILL $uuid")
                ) {
                    compensations.push(decoded);
                    if (compensations.length === 1 && socket !== undefined) {
                        cleanup.resolve(() => socket.send(bytes));
                        return;
                    }
                }
                if (socket?.readyState === WebSocket.OPEN) socket.send(bytes);
                else queued.push(bytes);
            },
        },
    });
    return {
        port: server.port,
        heldReplies: () => held.length,
        compensations,
        finishCleanup: async () => {
            const forward = await cleanup.promise;
            forward();
            const reply = await acknowledged.promise;
            expect(reply).not.toHaveProperty("error");
            expect(reply).toHaveProperty("result");
            return reply;
        },
        /** Gives the client the answer held back. */
        release: () => {
            for (const send of held.splice(0)) send();
        },
        /** The session the held request was sent on. */
        heldSession: () => heldSession,
        heldResult: () => heldResult,
        /** A query on the client's own server connection, in the transaction `txn`. */
        ask: (
            query: string,
            txn: unknown,
            session?: unknown,
            method = "query",
        ): Promise<Record<string, unknown>> =>
            new Promise((resolve) => {
                const id = `relay-${asked.size}-${Math.random()}`;
                asked.set(id, resolve);
                upstream?.send(
                    new Uint8Array(
                        codec.encode({
                            id,
                            method,
                            params: method === "query" ? [query] : [],
                            ...(txn === undefined ? {} : { txn }),
                            ...(session === undefined ? {} : { session }),
                        }),
                    ),
                );
            }),
        stop: () => {
            upstream?.close();
            server.stop(true);
        },
    };
};

const liveCatalog = Schema.decodeUnknownSync(
    Schema.Struct({
        result: Schema.Tuple([
            Schema.Struct({
                status: Schema.Literal("OK"),
                result: Schema.Struct({ lives: Schema.Record(Schema.String, Schema.Unknown) }),
            }),
        ]),
    }),
);

describe("a written call answered after its deadline, against a server", () => {
    testOn(sessions)(
        "a commit applied before its answer times out remains unknown and is never replayed",
        async () => {
            const server = await startClientServer();
            running.push(server);
            const steps: string[] = [];
            const between = relay(server.port, (request) => {
                const method = request.method;
                if (method === "begin" || method === "commit" || method === "cancel")
                    steps.push(method);
                return method === "commit";
            });
            try {
                let bodies = 0;
                const result = await runScoped(
                    Effect.provide(
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            yield* db.query(
                                "DEFINE NAMESPACE delivery; USE NS delivery; DEFINE DATABASE delivery",
                            );
                            yield* db.use({
                                namespace: Namespace("delivery"),
                                database: Database("delivery"),
                            });
                            yield* db.query(
                                "DEFINE TABLE counter SCHEMALESS; CREATE counter:one SET n = 0",
                            );
                            const error = yield* Effect.flip(
                                db.withTransaction(
                                    (tx) => {
                                        bodies++;
                                        return tx.query("UPDATE counter:one SET n += 1");
                                    },
                                    { retryConflicts: Schedule.recurs(2) },
                                ),
                            );
                            expect(between.heldReplies()).toBe(1);
                            between.release();
                            return {
                                error,
                                stored: yield* db.query("SELECT VALUE n FROM counter:one"),
                            };
                        }),
                        Surreal.layerWebSocket(`ws://127.0.0.1:${between.port}/rpc`, {
                            requestTimeout: "2 seconds",
                            auth: Auth.provider(
                                Effect.succeed({
                                    username: "root",
                                    password: Redacted.make("root"),
                                }),
                            ),
                        }),
                    ),
                );
                expect(result.error).toMatchObject({
                    _tag: "SurrealTransactionOutcomeUnknownError",
                    cause: { _tag: "SurrealTimeoutError", sent: true },
                });
                expect(steps).toEqual(["begin", "commit"]);
                expect(bodies).toBe(1);
                expect(result.stored).toEqual([[1]]);
            } finally {
                between.stop();
            }
        },
        startHookLimit,
    );

    testOn(sessions)(
        "a begin answered late is cancelled: the server no longer has the transaction",
        async () => {
            const port = freePort();
            await start(port);
            const between = relay(port);
            try {
                const outcome = await runScoped(
                    Effect.gen(function* () {
                        const context = yield* Layer.build(
                            WebSocketTransport.layer(`ws://127.0.0.1:${between.port}/rpc`),
                        );
                        const transport = Context.get(context, SurrealTransport);
                        const transactions = Context.get(context, Capability.Transactions);
                        yield* transport.ready ?? Effect.void;
                        yield* transport.request({
                            method: "signin",
                            params: [{ user: "root", pass: "root" }],
                        });
                        yield* transport.request({ method: "use", params: ["test", "test"] });
                        const timedOut = yield* Effect.flip(
                            transactions.begin(undefined, { timeout: "300 millis" }),
                        );
                        // The server's answer reaches the client after its deadline.
                        expect(between.heldReplies()).toBe(1);
                        between.release();
                        const after = resultOf(
                            yield* transport.request({ method: "query", params: ["RETURN 7"] }),
                        );
                        yield* Effect.promise(between.finishCleanup);
                        const asked = yield* Effect.promise(() =>
                            between.ask("RETURN 1", between.heldResult()),
                        );
                        return { timedOut, after, asked };
                    }),
                );
                expect(outcome.timedOut).toBeInstanceOf(SurrealTimeoutError);
                expect(Reflect.get(outcome.timedOut, "sent")).toBe(true);
                expect(outcome.after).toBe(7);
                expect(between.heldResult()).toBeInstanceOf(Uuid);
                expect(between.compensations).toHaveLength(1);
                expect(between.compensations).toMatchObject([
                    { method: "cancel", params: [between.heldResult()] },
                ]);
                // A transaction still open would run the query; the server refuses a cancelled one.
                expect("error" in outcome.asked).toBe(true);
            } finally {
                between.stop();
            }
        },
        30_000,
    );

    test("a live query registered late is killed: INFO FOR TABLE no longer lists it", async () => {
        const port = freePort();
        await start(port);
        const live = (request: Record<string, unknown>) =>
            request.method === "query" &&
            Array.isArray(request.params) &&
            String(request.params[0]).startsWith("LIVE SELECT");
        const between = relay(port, live);
        try {
            const outcome = await runScoped(
                Effect.gen(function* () {
                    const context = yield* Layer.build(
                        WebSocketTransport.layer(`ws://127.0.0.1:${between.port}/rpc`),
                    );
                    const transport = Context.get(context, SurrealTransport);
                    yield* transport.ready ?? Effect.void;
                    yield* transport.request({
                        method: "signin",
                        params: [{ user: "root", pass: "root" }],
                    });
                    yield* transport.request({ method: "use", params: ["test", "test"] });
                    yield* transport.request({
                        method: "query",
                        params: ["DEFINE TABLE IF NOT EXISTS watched SCHEMALESS"],
                    });
                    const timedOut = yield* Effect.flip(
                        transport.request({
                            method: "query",
                            params: ["LIVE SELECT * FROM watched"],
                            timeout: "300 millis",
                            compensate: killLate(undefined),
                        }),
                    );
                    expect(between.heldReplies()).toBe(1);
                    between.release();
                    // RETURN can succeed while the relay still holds the KILL.
                    const after = resultOf(
                        yield* transport.request({ method: "query", params: ["RETURN 7"] }),
                    );
                    const inspect = () => between.ask("INFO FOR TABLE watched", undefined);
                    const before = yield* Effect.promise(inspect);
                    const killed = yield* Effect.promise(between.finishCleanup);
                    const info = yield* Effect.promise(inspect);
                    return { timedOut, after, before, killed, info };
                }),
            );
            expect(outcome.timedOut).toBeInstanceOf(SurrealTimeoutError);
            expect(Reflect.get(outcome.timedOut, "sent")).toBe(true);
            expect(outcome.after).toBe(7);
            const uuid = resultOf(between.heldResult());
            expect(uuid).toBeInstanceOf(Uuid);
            expect(between.compensations).toHaveLength(1);
            expect(between.compensations).toMatchObject([
                { method: "query", params: ["KILL $uuid", { uuid }] },
            ]);
            expect(outcome.killed.result).toMatchObject([{ status: "OK" }]);
            expect(Object.keys(liveCatalog(outcome.before).result[0].result.lives)).toEqual([
                String(uuid),
            ]);
            expect(Object.keys(liveCatalog(outcome.info).result[0].result.lives)).toEqual([]);
        } finally {
            between.stop();
        }
    }, 30_000);

    testOn(sessions)(
        "a session attached late is detached: the server no longer has it",
        async () => {
            const port = freePort();
            await start(port);
            const between = relay(port, (request) => request.method === "attach");
            try {
                const outcome = await runScoped(
                    Effect.gen(function* () {
                        const context = yield* Layer.build(
                            WebSocketTransport.layer(`ws://127.0.0.1:${between.port}/rpc`, {
                                requestTimeout: "300 millis",
                            }),
                        );
                        const transport = Context.get(context, SurrealTransport);
                        const sessions = Context.get(context, Capability.Sessions);
                        yield* transport.ready ?? Effect.void;
                        yield* transport.request({
                            method: "signin",
                            params: [{ user: "root", pass: "root" }],
                        });
                        const timedOut = yield* Effect.flip(sessions.attach);
                        expect(between.heldReplies()).toBe(1);
                        between.release();
                        const after = resultOf(
                            yield* transport.request({ method: "query", params: ["RETURN 7"] }),
                        );
                        yield* Effect.promise(between.finishCleanup);
                        const asked = yield* Effect.promise(() =>
                            between.ask("RETURN 1", undefined, between.heldSession()),
                        );
                        return { timedOut, after, asked };
                    }),
                );
                expect(outcome.timedOut).toBeInstanceOf(SurrealTimeoutError);
                expect(Reflect.get(outcome.timedOut, "sent")).toBe(true);
                expect(outcome.after).toBe(7);
                const session = between.heldSession();
                expect(session).toBeInstanceOf(Uuid);
                expect(between.compensations).toHaveLength(1);
                expect(between.compensations).toMatchObject([{ method: "detach", session }]);
                // A session still attached would refuse an anonymous query; one detached is not found.
                const error: unknown = outcome.asked.error;
                expect(Reflect.get(Object(error), "kind")).toBe("NotFound");
                expect(Reflect.get(Object(Reflect.get(Object(error), "details")), "kind")).toBe(
                    "Session",
                );
            } finally {
                between.stop();
            }
        },
        30_000,
    );
});
