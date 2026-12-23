/**
 * The Promise facade against a real server (`server-answers` in `v3/TYPES.md`, decision 14). What
 * a type proves is not tested here. This is what only a server can say: that the URL form of
 * `connect` dials the transport its address names and starts the session it was given, that a
 * server's refusal rejects with the instance of the class the core exports, that an interactive
 * transaction commits when its body resolves and is cancelled when it rejects, that a live query
 * delivers the server's events and ends when it is killed, and that closing the client settles
 * what it owns.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./unit/promise/client.server.ts`.
 */
/// <reference lib="esnext.disposable" />
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
    Auth,
    type Capability,
    Database,
    type HttpUrl,
    Namespace,
    RecordId,
    SurrealAuthenticationError,
    SurrealAuthResolverError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealDecodeError,
    SurrealEncodeError,
    SurrealThrownError,
    SurrealUsageError,
    Table,
    type WebSocketUrl,
} from "@surrealdb/effect";
import { Effect, Redacted, Schedule, Schema } from "effect";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { type Server, start } from "../../integration/client/server.ts";
import { startHookLimit } from "../../integration/limits.ts";
import {
    gqlMethod,
    relateReturnsNone,
    serverFlags,
    sessions,
    streaming,
    structuredErrors,
    testOn,
} from "../../integration/server-version.ts";
import { reason } from "./support.ts";

let server: Server;
beforeAll(async () => {
    server = await start(serverFlags);
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const ws = (): WebSocketUrl => `ws://127.0.0.1:${server.port}/rpc`;
const http = (): HttpUrl => `http://127.0.0.1:${server.port}/rpc`;

const root = () => ({ username: "root", password: Redacted.make("root") });
const namespace = Namespace("promise");

/** A database of its own for each test, so that tests do not see each other's records. */
let databases = 0;
const freshDatabase = () => Database(`test${++databases}`);

/** A 3.x server needs the namespace and the database the client selected to be defined. */
/** Generic in `S`: a client's type is not a subtype of `PromiseSession<unknown>`, and need not be. */
const define = async <S>(db: Facade.PromiseSession<S>, database: Database): Promise<void> => {
    await db.query(
        `DEFINE NAMESPACE IF NOT EXISTS promise; USE NS promise; DEFINE DATABASE IF NOT EXISTS ${database}`,
    );
    // A 3.x server refuses to select from, or to watch, a table that is not defined.
    await db.query("DEFINE TABLE IF NOT EXISTS person SCHEMALESS");
};

const person = new Table("person");
const Person = Schema.Struct({ id: Schema.instanceOf(RecordId), name: Schema.String });

describe("the URL form of connect", () => {
    testOn(sessions)(
        "a WebSocket address gives a client with every capability, signed in and selected",
        async () => {
            const database = freshDatabase();
            await using db = await Facade.SurrealClient.connect(ws(), {
                namespace,
                database,
                auth: root,
            });
            await define(db, database);
            expect(await db.query("RETURN session::ns(); RETURN session::db()")).toEqual([
                "promise",
                database,
            ]);
            expect(await db.status()).toBe("connected");
            await using session = await db.newSession({ namespace, database, auth: root });
            expect(await session.query("RETURN session::db()")).toEqual([database]);
        },
    );

    testOn(sessions)(
        "plain strings for every name, password and token reach the server as the brands do",
        async () => {
            const database = `plain${++databases}`;
            await using db = await Facade.SurrealClient.connect(ws(), {
                namespace: "promise",
                database,
                auth: { username: "root", password: "root" },
                reconnect: { attempts: 3, retryDelay: 100 },
            });
            await define(db, Database(database));
            expect(await db.query("RETURN session::ns(); RETURN session::db()")).toEqual([
                "promise",
                database,
            ]);
            const tokens = await db.signin({ username: "root", password: "root" });
            await db.authenticate(Facade.reveal(tokens.access));
            await db.use({ namespace: "promise", database });
            expect(await db.query("RETURN session::db()")).toEqual([database]);
            await using session = await db.newSession({
                namespace: "promise",
                database,
                auth: { username: "root", password: "root" },
            });
            expect(await session.query("RETURN session::db()")).toEqual([database]);
            const refused = await reason(db.signin({ username: "root", password: "wrong" }));
            expect(refused).toBeInstanceOf(Facade.SurrealAuthenticationError);
        },
    );

    test("an HTTP address gives a client over HTTP, signed in and selected", async () => {
        const database = freshDatabase();
        await using db = await Facade.SurrealClient.connect(http(), {
            namespace,
            database,
            auth: async () => root(),
        });
        await define(db, database);
        const created = await db.create(new RecordId("person", "a"), {
            content: { name: "a" },
            decoder: Person,
        });
        expect(created.name).toBe("a");
        expect(await db.query("RETURN session::db()")).toEqual([database]);
    });

    test("A-R12: frozen options and options of a class's getters reach the server's identity, on both transports", async () => {
        class Options {
            readonly #database: Database;
            constructor(database: Database) {
                this.#database = database;
            }
            get namespace() {
                return namespace;
            }
            get database() {
                return this.#database;
            }
            get auth() {
                return root;
            }
        }
        const forms = [
            (database: Database) => Object.freeze({ namespace, database, auth: root }),
            (database: Database) => new Options(database),
            (database: Database) => Object.freeze(new Options(database)),
        ];
        /** Only a root user may define a namespace: an anonymous client is refused here. */
        const selected = async <S>(db: Facade.SurrealClient<S>, database: Database) => {
            await define(db, database);
            expect(await db.query("RETURN session::ns(); RETURN session::db()")).toEqual([
                "promise",
                database,
            ]);
            expect(await db.namespace()).toBe(namespace);
        };
        for (const form of forms) {
            const overWebSocket = freshDatabase();
            await using webSocket = await Facade.SurrealClient.connect(ws(), form(overWebSocket));
            await selected(webSocket, overWebSocket);
            const overHttp = freshDatabase();
            await using overHttpClient = await Facade.SurrealClient.connect(http(), form(overHttp));
            await selected(overHttpClient, overHttp);
        }
    });

    test("the core's own Auth is taken as it is", async () => {
        const database = freshDatabase();
        const signedIn = await Facade.SurrealClient.connect(ws(), {
            namespace,
            database,
            auth: Auth.provider(Effect.succeed(root())),
        });
        await signedIn.close();
        expect(await reason(signedIn.version())).toBeInstanceOf(SurrealConnectionUnavailableError);
    });

    testOn(structuredErrors)(
        "a rejected sign-in rejects connect with the core's error, and is not retried",
        async () => {
            const rejected = await reason(
                Facade.SurrealClient.connect(ws(), {
                    auth: () => ({ username: "root", password: Redacted.make("wrong") }),
                }),
            );
            expect(rejected).toBeInstanceOf(SurrealAuthenticationError);
        },
    );

    test("a credentials provider that rejects fails connect with SurrealAuthResolverError", async () => {
        const failure = new Error("no credentials");
        const rejected = await reason(
            Facade.SurrealClient.connect(http(), {
                auth: () => Promise.reject(failure),
            }),
        );
        expect(rejected).toBeInstanceOf(SurrealAuthResolverError);
        if (rejected instanceof SurrealAuthResolverError) expect(rejected.cause).toBe(failure);
    });

    test("an address nothing listens on rejects with SurrealConnectError once the schedule gives up", async () => {
        const closed = await start();
        const port = closed.port;
        await closed.stop();
        const rejected = await reason(
            Facade.SurrealClient.connect(`ws://127.0.0.1:${port}/rpc`, {
                reconnect: Schedule.recurs(1),
            }),
        );
        expect(rejected).toBeInstanceOf(SurrealConnectError);
    });
});

describe("a call against the server", () => {
    const connected = async () => {
        const database = freshDatabase();
        const db = await Facade.SurrealClient.connect(ws(), { namespace, database, auth: root });
        await define(db, database);
        return db;
    };

    testOn(structuredErrors)(
        "a server's refusal rejects with the instance of the class the core exports",
        async () => {
            await using db = await connected();
            const rejected = await reason(db.query('THROW "refused"'));
            expect(rejected).toBeInstanceOf(SurrealThrownError);
            expect(Facade.isSurrealError(rejected)).toBe(true);
            if (Facade.isSurrealError(rejected)) {
                expect(rejected._tag).toBe("SurrealThrownError");
                expect(Facade.deliveryOf(rejected)).toBe("answered");
            }
        },
    );

    test("an aborted call rejects with the signal's reason", async () => {
        await using db = await connected();
        const controller = new AbortController();
        const pending = reason(db.query("SLEEP 2s", undefined, { signal: controller.signal }));
        const why = new Error("stopped");
        controller.abort(why);
        expect(await pending).toBe(why);
        // The client is still usable.
        expect(await db.query("RETURN 1")).toEqual([1]);
    });

    testOn(streaming)("a statement's rows arrive as a loop", async () => {
        await using db = await connected();
        await db.query("CREATE person:1 SET name = 'a'; CREATE person:2 SET name = 'b'");
        const names: Array<string> = [];
        for await (const row of db.queryRows("SELECT * FROM person ORDER BY name", {
            decoder: Person,
        })) {
            names.push(row.name);
        }
        expect(names).toEqual(["a", "b"]);
    });

    testOn(sessions)("withTransaction commits when its body resolves", async () => {
        await using db = await connected();
        const answer = await db.withTransaction(async (tx) => {
            await tx.create(new RecordId("person", "kept"), { content: { name: "kept" } });
            return "done";
        });
        expect(answer).toBe("done");
        expect(await db.query("SELECT VALUE name FROM person")).toEqual([["kept"]]);
    });

    testOn(sessions)(
        "withTransaction cancels when its body rejects, and rejects with the same value",
        async () => {
            await using db = await connected();
            const failure = new Error("body failed");
            const rejected = await reason(
                db.withTransaction(async (tx) => {
                    await tx.create(new RecordId("person", "dropped"), {
                        content: { name: "dropped" },
                    });
                    throw failure;
                }),
            );
            expect(rejected).toBe(failure);
            expect(await db.query("SELECT VALUE name FROM person")).toEqual([[]]);
        },
    );

    testOn(sessions)(
        "a call on a transaction's handle after its body ended fails with SurrealUsageError",
        async () => {
            await using db = await connected();
            let kept: Facade.PromiseQueryable<Capability.All> | undefined;
            await db.withTransaction(async (tx) => {
                kept = tx;
            });
            const rejected = await reason(kept?.select(person) ?? Promise.resolve());
            expect(rejected).toBeInstanceOf(SurrealUsageError);
        },
    );

    test("data is always data: bindings and fields named as options are sent as data", async () => {
        await using db = await connected();
        expect(await db.query("RETURN [$timeout, $signal]", { timeout: 1, signal: "a" })).toEqual([
            [1, "a"],
        ]);
        const id = new RecordId("person", "t");
        expect(await db.insert(person, { id, name: "t", timeout: 5 })).toEqual([
            { id, name: "t", timeout: 5 },
        ]);
    });

    test("insert without a table puts each record in the table of its id", async () => {
        await using db = await connected();
        await db.query("DEFINE TABLE IF NOT EXISTS animal SCHEMALESS");
        const records = [
            { id: new RecordId("person", "a"), name: "a" },
            { id: new RecordId("animal", "b"), name: "b" },
        ];
        expect(await db.insert(records)).toEqual(records);
        expect(
            await db.query("SELECT VALUE name FROM person; SELECT VALUE name FROM animal"),
        ).toEqual([["a"], ["b"]]);
    });

    test("insert without a table refuses a record that names no id, and writes nothing", async () => {
        await using db = await connected();
        // type assertion: a record with no id, which the types refuse, to read the server's answer
        const unnamed = [{ name: "a" }] as unknown as ReadonlyArray<{ id: RecordId }>;
        const refused = await reason(db.insert(unnamed));
        expect(Facade.isSurrealError(refused) && Facade.deliveryOf(refused)).toBe("answered");
        expect(await db.query("SELECT VALUE name FROM person")).toEqual([[]]);
    });

    test("relate with no data takes its options after it", async () => {
        await using db = await connected();
        const a = new RecordId("person", "a");
        const b = new RecordId("person", "b");
        await db.insert(person, [{ id: a }, { id: b }]);
        const Edge = Schema.Struct({
            in: Schema.instanceOf(RecordId),
            out: Schema.instanceOf(RecordId),
        });
        const edge = await db.relate(a, new Table("knows"), b, undefined, { decoder: Edge });
        expect([edge.in, edge.out]).toEqual([a, b]);
        expect(await db.query("RETURN count(SELECT * FROM knows)")).toEqual([1]);
    });

    testOn(relateReturnsNone)("relate with no data and output none answers nothing", async () => {
        await using db = await connected();
        const a = new RecordId("person", "a");
        const b = new RecordId("person", "b");
        await db.insert(person, [{ id: a }, { id: b }]);
        expect(await db.relate(a, new Table("knows"), b, undefined, { output: "none" })).toBe(
            undefined,
        );
        expect(await db.query("RETURN count(SELECT * FROM knows)")).toEqual([1]);
    });

    testOn(gqlMethod)("gql takes its bindings, then its options", async () => {
        await using db = await connected();
        await db.query(
            "CREATE person:alice SET name = 'Alice', age = 30; CREATE person:bob SET name = 'Bob', age = 25;",
        );
        const Names = Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]);
        const [names] = await db.gql(
            "MATCH (p:person) WHERE p.age > $min RETURN p.name AS name ORDER BY name",
            { min: 26 },
            { decoder: Names },
        );
        expect(names).toEqual([{ name: "Alice" }]);
    });

    testOn(sessions)(
        "run in a transaction is a statement of the transaction, and is cancelled with it",
        async () => {
            await using db = await connected();
            await db.query(
                "DEFINE FUNCTION fn::mark($name: string) { CREATE person SET name = $name; RETURN $name; }",
            );
            const failure = new Error("body failed");
            let ran: unknown;
            const rejected = await reason(
                db.withTransaction(async (tx) => {
                    ran = await tx.run("fn::mark", ["dropped"]);
                    throw failure;
                }),
            );
            expect(rejected).toBe(failure);
            expect(ran).toBe("dropped");
            expect(await db.query("SELECT VALUE name FROM person")).toEqual([[]]);
            await db.withTransaction(async (tx) => {
                await tx.run("fn::mark", ["kept"]);
            });
            expect(await db.query("SELECT VALUE name FROM person")).toEqual([["kept"]]);
        },
    );

    test("run checks its arguments before sending by its encoder, and its answer by its decoder", async () => {
        await using db = await connected();
        await db.query("DEFINE FUNCTION fn::twice($n: number) { RETURN $n * 2; }");
        const numbers = Schema.toStandardSchemaV1(Schema.Tuple([Schema.Number]));
        const number = Schema.toStandardSchemaV1(Schema.Number);
        expect(await db.run("fn::twice", [2], { encoder: numbers, decoder: number })).toBe(4);
        expect(await reason(db.run("fn::twice", ["a"], { encoder: numbers }))).toBeInstanceOf(
            SurrealEncodeError,
        );
        const text = Schema.toStandardSchemaV1(Schema.String);
        expect(await reason(db.run("fn::twice", [2], { decoder: text }))).toBeInstanceOf(
            SurrealDecodeError,
        );
    });

    test("a live query delivers the server's events and ends when killed", async () => {
        await using db = await connected();
        const live = await db.live(person, { decoder: Person });
        const received: Array<string> = [];
        const loop = (async () => {
            for await (const event of live) {
                if (event.action === "GAP") continue;
                received.push(`${event.action} ${event.value.name}`);
                if (received.length === 2) break;
            }
        })();
        await db.create(new RecordId("person", "x"), { content: { name: "x" } });
        await db.update(new RecordId("person", "x"), { content: { name: "y" } });
        await loop;
        expect(received).toEqual(["CREATE x", "UPDATE y"]);
        // The loop ended, so the query was killed; killing it again does nothing, and never rejects.
        await live.kill();
        await db.create(new RecordId("person", "z"), { content: { name: "z" } });
        expect(received).toHaveLength(2);
    });

    testOn(sessions)(
        "closing the client rejects later calls at once, and ends its sessions",
        async () => {
            const db = await connected();
            const session = await db.newSession({ namespace, auth: root });
            await db.close();
            expect(await reason(db.query("RETURN 1"))).toBeInstanceOf(
                SurrealConnectionUnavailableError,
            );
            expect(Facade.isSurrealError(await reason(session.query("RETURN 1")))).toBe(true);
            // Closing again gives the same Promise, and never rejects.
            await db.close();
            await session.close();
        },
    );
});
