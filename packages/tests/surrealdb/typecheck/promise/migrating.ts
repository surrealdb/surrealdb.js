/**
 * The examples of `MIGRATING.md`, compiled. Each block of the guide that shows 3.0 code is here,
 * under the heading it has there, so that the guide cannot show code that does not compile.
 * Nothing here runs.
 */

import {
    Auth,
    Database,
    isTransactionConflict,
    isWebSocketUrl,
    Namespace,
    ok,
    RecordId,
    Surreal,
    SurrealNotFoundError,
    statement,
    surql,
    Table,
    WebSocketTransport,
} from "@surrealdb/effect";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
    type CallOptions,
    isSurrealError,
    type PromiseSession,
    SurrealClient,
} from "../../../../sdk/src/promise/index.ts";

const Person = Schema.Struct({ id: Schema.instanceOf(RecordId), name: Schema.String });
const person = new Table("person");
const credentials = { username: "root", password: Redacted.make("root") };
const plainCredentials = { username: "root", password: "root" };

// ---- Connecting

const effectConnect = Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
    namespace: Namespace("app"),
    database: Database("main"),
    auth: Auth.provider(Effect.succeed({ username: "root", password: Redacted.make("root") })),
    reconnect: Schedule.exponential("1 second"),
});

const promiseConnect = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc", {
        namespace: "app",
        database: "main",
        auth: { username: "root", password: "root" },
        reconnect: { retryDelay: 1000, retryDelayMultiplier: 1 },
    });
    return await db.version();
};

const fromConfig = (address: string) =>
    isWebSocketUrl(address) ? SurrealClient.connect(address) : undefined;

const configured = Surreal.layerConfig({
    url: Config.String("SURREAL_URL"),
    namespace: Config.String("SURREAL_NAMESPACE").pipe(Config.map(Namespace)),
    database: Config.String("SURREAL_DATABASE").pipe(Config.map(Database)),
    user: Config.all({
        username: Config.String("SURREAL_USER"),
        password: Config.Redacted("SURREAL_PASS"),
    }),
});

const promiseConfigured = async () => {
    await using db = await SurrealClient.connect(configured);
    return await db.version();
};

const withHeartbeat = async () => {
    await using db = await SurrealClient.connect(
        Layer.provideMerge(
            Surreal.layer({ namespace: Namespace("app") }),
            WebSocketTransport.layer("ws://127.0.0.1:8000/rpc", {
                heartbeat: { interval: 30_000, timeout: 10_000 },
            }),
        ),
    );
    return await db.version();
};

// ---- Records

const effectRecords = Effect.gen(function* () {
    const db = yield* Surreal;
    const all = yield* db.select(person, { decoder: Schema.Array(Person) });
    const one = yield* db.create(new RecordId("person", "ada"), {
        content: { name: "Ada" },
        decoder: Person,
    });
    return [all, one] as const;
});

const promiseRecords = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    const all = await db.select(person, { decoder: Schema.Array(Person) });
    const one = await db.create(new RecordId("person", "ada"), {
        content: { name: "Ada" },
        decoder: Person,
    });
    return [all, one] as const;
};

// ---- Builders become SurrealQL

const effectBuilder = Effect.gen(function* () {
    const db = yield* Surreal;
    const [adults] = yield* db.query(
        surql`SELECT name FROM person WHERE age >= ${18} ORDER BY name LIMIT ${10}`,
        { decoder: Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]) },
    );
    return adults;
});

const promiseBuilder = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    const [adults] = await db.query(
        surql`SELECT name FROM person WHERE age >= ${18} ORDER BY name LIMIT ${10}`,
        undefined,
        { decoder: Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]) },
    );
    return adults;
};

// ---- Custom API endpoints

type Paths = { "/users": { get: [undefined, ReadonlyArray<{ readonly name: string }>] } };
const Users = Schema.Array(Schema.Struct({ name: Schema.String }));

const effectApi = Effect.gen(function* () {
    const db = yield* Surreal;
    const users = yield* db.api<Paths>().get("/users", { decoder: Users, value: true });
    const same = yield* db
        .api<Paths>({ endpoint: true })
        .get("/users", { decoder: Users, value: true });
    return [users, same] as const;
});

const promiseApi = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    const listed = await db.api<Paths>().get("/users", { decoder: Users, value: true });
    return listed;
};

// ---- Typed statements

const byName = statement({
    text: "SELECT * FROM person WHERE name = $name",
    bind: (name: string) => ok({ name }),
    decode: (results) => ok(results[0]),
    classify: false,
});

const effectStatement = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.execute(byName, "Ada");
});

const promiseStatement = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    return await db.execute(byName, ["Ada"]);
};

// ---- Function calls from alpha.8: the native run operation belongs to a session.
const effectFunction = (value: number) =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        return yield* db.withTransaction((tx) =>
            Effect.gen(function* () {
                const [answer] = yield* tx.query(surql`RETURN fn::write(${value})`);
                return answer;
            }),
        );
    });
const promiseFunction = async (value: number) => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    return await db.withTransaction(async (tx) => {
        const [written] = await tx.query(surql`RETURN fn::write(${value})`);
        return written;
    });
};

// ---- Transactions

const effectTransaction = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.withTransaction(
        (tx) =>
            Effect.gen(function* () {
                yield* tx.create(new RecordId("account", "a"), { content: { balance: 10 } });
                yield* tx.create(new RecordId("account", "b"), { content: { balance: 0 } });
                return "moved";
            }),
        { retryConflicts: Schedule.recurs(3) },
    );
});

const promiseTransaction = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    return await db.withTransaction(
        async (tx) => {
            await tx.create(new RecordId("account", "a"), { content: { balance: 10 } });
            await tx.create(new RecordId("account", "b"), { content: { balance: 0 } });
            return "moved";
        },
        { retryConflicts: Schedule.recurs(3) },
    );
};

const effectBatch = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.transaction(["CREATE person:a", "CREATE person:b"]);
});

// ---- Live queries

const effectLive = Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const live = yield* db.live(person, { decoder: Person, restart: true });
        yield* live.events.pipe(
            Stream.take(10),
            Stream.runForEach((event) =>
                event.action === "GAP" ? Effect.void : Effect.log(event.action, event.value.name),
            ),
        );
    }),
);

const promiseLive = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    await using live = await db.live(person, { decoder: Person, restart: true });
    for await (const event of live) {
        if (event.action === "GAP") continue;
        if (event.value.name === "stop") break;
    }
};

// ---- Connection events

const effectStatus = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.status.changes.pipe(
        Stream.take(3),
        Stream.runForEach((status) => Effect.log(status)),
    );
});

const promiseStatus = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    for await (const status of db.statusChanges()) {
        if (status === "closed") break;
    }
};

// ---- Errors

const effectErrors = Effect.gen(function* () {
    const db = yield* Surreal;
    return yield* db.select(new RecordId("person", "nobody")).pipe(
        Effect.catchTag("SurrealNotFoundError", () => Effect.succeed(undefined)),
        Effect.retry({ while: isTransactionConflict, times: 3 }),
    );
});

const promiseErrors = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    try {
        return await db.select(new RecordId("person", "nobody"));
    } catch (thrown) {
        if (thrown instanceof SurrealNotFoundError) return undefined;
        if (isSurrealError(thrown)) console.error(thrown._tag);
        throw thrown;
    }
};

// ---- Sessions

const promiseSessions = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    await using other = await db.newSession({
        namespace: "app",
        database: "b",
        auth: plainCredentials,
    });
    await other.set("tenant", "b");
    return await other.query("RETURN $tenant");
};

const effectSessions = Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const other = yield* db.newSession({
            namespace: Namespace("app"),
            database: Database("b"),
            auth: Auth.provider(Effect.succeed(credentials)),
        });
        yield* other.set("tenant", "b");
        return yield* other.query("RETURN $tenant");
    }),
);

const tenantOf = Effect.flatMap(Effect.service(Surreal), (surreal) =>
    surreal.query("RETURN $tenant"),
);

const effectOnSession = Effect.scoped(
    Effect.gen(function* () {
        const db = yield* Surreal;
        const other = yield* db.newSession({
            namespace: Namespace("app"),
            database: Database("b"),
            auth: Auth.provider(Effect.succeed(credentials)),
        });
        yield* other.set("tenant", "b");
        return yield* tenantOf.pipe(Surreal.withSession(other));
    }),
);

const promiseOnSession = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    await using other = await db.newSession({
        namespace: "app",
        database: "b",
        auth: plainCredentials,
    });
    await other.set("tenant", "b");
    return await other.runEffect(tenantOf);
};

// ---- A library's program, on the client or session its caller passes in

const tenant = <S>(db: PromiseSession<S>) => db.query("RETURN $tenant");

const rowsOf = <S>(db: PromiseSession<S>, table: Table, options?: CallOptions) =>
    db.runEffect(
        Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.select(table)),
        options,
    );

const countOnSession = async () => {
    await using db = await SurrealClient.connect("ws://127.0.0.1:8000/rpc");
    await using other = await db.newSession({
        namespace: "app",
        database: "b",
        auth: plainCredentials,
    });
    return [await rowsOf(db, new Table("person")), await rowsOf(other, new Table("person"))];
};

/** Every example, so that each is used. Their types are checked where they are written. */
export const examples: ReadonlyArray<unknown> = [
    effectConnect,
    promiseConnect,
    fromConfig,
    configured,
    promiseConfigured,
    withHeartbeat,
    effectRecords,
    promiseRecords,
    effectBuilder,
    promiseBuilder,
    effectStatement,
    promiseStatement,
    effectFunction,
    promiseFunction,
    tenant,
    effectTransaction,
    promiseTransaction,
    effectBatch,
    effectApi,
    promiseApi,
    effectLive,
    promiseLive,
    effectStatus,
    promiseStatus,
    effectErrors,
    promiseErrors,
    promiseSessions,
    effectSessions,
    effectOnSession,
    promiseOnSession,
    countOnSession,
];
