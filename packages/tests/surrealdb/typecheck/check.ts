/**
 * The 3.0 port of 2.x's `typecheck/check.ts`: the same programs, section by section, in the
 * Promise facade, which is where an `async` program of 2.x goes. Each section of 2.x either has
 * its 3.0 form here, with the mistakes 2.x refused refused again, or says by which decision it
 * has none. Nothing here runs.
 *
 * Gone from 2.x's file, each with its reason:
 * - `.as(identity)` on every builder, and a transaction's `as`: decision 30, as ruled. A call runs
 *   as its session; another identity is another session (`newSession`, then `signin`).
 * - `withSignal` and `SurrealRequestScope`: decision 9. Each call takes its own `signal`.
 * - A builder's `.stream`, `.compile` and `.retry`: decision 9. A row stream is `queryRows`, and
 *   a retry is the client's policy. The chains themselves are here, each method an option.
 * - A record type carried by a `Table` into the answer: decision 10. An answer is decoded by a
 *   decoder or `unknown`; the table's own types are kept.
 * - `authentication: { resolve, when, cache }`: decision 24. A provider is asked whenever the
 *   session needs credentials, after every reconnect too; a cache is the caller's own.
 * - `export`, `exportModel` and `import`, and a list of queries given to `query`: their rows of
 *   `v3/PARITY.md` say what is left.
 */

import {
    AccessName,
    AccessToken,
    Auth,
    BoundExcluded,
    BoundIncluded,
    Database,
    DateTime,
    Decimal,
    Duration,
    Namespace,
    RecordId,
    RecordIdRange,
    StringRecordId,
    SurrealNotFoundError,
    surql,
    Table,
    Uuid,
} from "@surrealdb/effect";
import {
    type RecordResult,
    SurrealClient,
    type WebSocketConnectOptions,
} from "@surrealdb/effect/promise";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

const Person = Schema.Struct({ name: Schema.String, age: Schema.Number });
type Person = typeof Person.Type;

export async function main() {
    // ---- Connection: an address, the selection and the credentials, in one call.
    await using db = await SurrealClient.connect("ws://localhost:8000/rpc", {
        namespace: Namespace("test"),
        database: Database("test"),
        auth: () => ({ username: "root", password: Redacted.make("root") }),
    });
    await db.use({ namespace: Namespace("test"), database: Database("test") });
    await db.signin({ username: "root", password: Redacted.make("root") });

    // ---- Authentication providers: credentials, a token, or a function of either.
    const url = "ws://localhost:8000/rpc";
    await SurrealClient.connect(url, {
        auth: () => ({ username: "root", password: Redacted.make("root") }),
    });
    await SurrealClient.connect(url, {
        auth: async () => ({
            access: AccessName("staff"),
            username: "default",
            password: Redacted.make("secret"),
        }),
    });
    await SurrealClient.connect(url, {
        auth: Auth.token(AccessToken(Redacted.make("an.access.token"))),
    });
    // ---- Plain values: the facade takes a string for each name, password, key and token.
    const _plainPassword: WebSocketConnectOptions = {
        auth: () => ({ username: "root", password: "root" }),
    };
    const _plainNamespace: WebSocketConnectOptions = { namespace: "test", database: "test" };
    const _plainCredentials: WebSocketConnectOptions = {
        auth: { username: "root", password: "root" },
    };
    const _plainToken: WebSocketConnectOptions = { auth: "an.access.token" };
    const _reconnectOptions: WebSocketConnectOptions = {
        reconnect: { attempts: 5, retryDelay: 500, retryDelayMax: 10_000 },
    };
    const _noReconnect: WebSocketConnectOptions = { reconnect: false };
    await db.use({ namespace: "test", database: "test" });
    await db.signin({ username: "root", password: "root" });
    await db.authenticate("an.access.token");

    // ---- Record IDs, tables and values: as 2.x has them.
    const stringId = new RecordId("person", "tobie");
    const numberId = new RecordId("person", 123);
    const _uuidId = new RecordId("person", new Uuid("d2f72714-a387-487a-8eae-451330796ff4"));
    const table = new Table("person");
    const _strId = new StringRecordId("person:tobie");
    const _range = new RecordIdRange("person", new BoundIncluded("a"), new BoundExcluded("z"));
    const _dt = new DateTime(new Date());
    const _dec = new Decimal("3.14");
    const _dur = new Duration("1h30m");

    // ---- CRUD: the decoder says what comes back, and without one it is `unknown`.
    const created = await db.create(table, {
        content: { name: "Tobie", age: 30 },
        decoder: Person,
    });
    const selected = await db.select(table, { decoder: Schema.Array(Person) });
    const updated = await db.update(stringId, { merge: { age: 31 }, decoder: Person });
    const deleted = await db.delete(stringId);
    const decodedCrud: Types.Equals<
        [typeof created, typeof selected, typeof updated, typeof deleted],
        [Person, ReadonlyArray<Person>, Person, unknown]
    > = true;
    // @ts-expect-error a record is written by one of content, merge, replace or patch, not two
    await db.update(stringId, { merge: { age: 31 }, content: { name: "Tobie", age: 31 } });

    // ---- Builders: 2.x's chains, sent when awaited. Each method is an option of the call.
    const page = await db
        .select(table, { decoder: Schema.Array(Person) })
        .fields("name", "age")
        .where(surql`age > ${25}`)
        .start(10)
        .limit(10)
        .timeout(new Duration("5s"));
    const merged = await db
        .update(stringId, { decoder: Person })
        .merge({ age: 31 })
        .output("after");
    const [second] = await db.query("RETURN 1; RETURN 2").collect(1);
    const chained: Types.Equals<
        [typeof page, typeof merged, typeof second],
        [ReadonlyArray<Person>, Person, unknown]
    > = true;
    // @ts-expect-error a record is written by one of content, merge, replace or patch, not two
    await db.update(stringId).merge({ age: 31 }).content({ name: "Tobie", age: 31 });

    // ---- Queries: the bindings after the text, as 2.x took them, then the options, the decoder
    // among them; the answer is one per statement.
    const [adults] = await db.query(
        "SELECT * FROM $table WHERE age > $age",
        { table, age: 25 },
        { decoder: Schema.Tuple([Schema.Array(Person)]) },
    );
    const [_bound] = await db.query(surql`SELECT * FROM person WHERE age > ${25}`);
    const decodedQuery: Types.Equals<typeof adults, ReadonlyArray<Person>> = true;

    // ---- Calls as another identity: none. A call runs as its session (decision 30).
    // @ts-expect-error a call has no identity of its own: `as` is not an option
    await db.select(table, { as: "an.access.token" });
    await using other = await db.newSession();
    await other.signin({ username: "root", password: Redacted.make("root") });
    await other.select(table);

    // ---- Cancellation: a signal and a time limit on every call.
    const controller = new AbortController();
    const signal = controller.signal;
    await db.query("SELECT * FROM person", undefined, { signal, timeout: 5_000 });
    await db.select(table, { decoder: Schema.Array(Person), signal });
    await db.create(table, {
        content: { name: "Tobie", age: 30 },
        signal: AbortSignal.timeout(2_000),
    });
    await db.update(stringId, { merge: { age: 32 }, signal });
    await db.delete(stringId, { signal });
    await db.insert(table, [{ name: "Tobie", age: 30 }], { signal });
    await db.relate(stringId, new Table("knows"), numberId, undefined, { signal });
    await db.run("fn::count", [], { signal, timeout: 10 });
    // @ts-expect-error a signal is an AbortSignal
    db.query("SELECT * FROM person", undefined, { signal: "not a signal" });
    // @ts-expect-error a time limit is a number of milliseconds
    db.query("SELECT * FROM person", undefined, { timeout: "5s" });
    // @ts-expect-error there is no view of the client bound to a signal: each call takes its own
    db.withSignal(signal);

    // ---- Streamed rows: each row decoded, ended by leaving the loop.
    for await (const row of db.queryRows("SELECT * FROM person", { decoder: Person, signal })) {
        const decodedRow: Types.Equals<typeof row, Person> = true;
        void decodedRow;
    }

    // ---- Live queries: a subscription to loop over, killed when the loop ends or by `kill`.
    await using live = await db.live(table, { decoder: Person });
    for await (const event of live) {
        if (event.action === "GAP") continue;
        const decodedEvent: Types.Equals<typeof event.value, Person> = true;
        void decodedEvent;
        break;
    }
    await live.kill();

    // ---- Transactions: a list of queries as one request, and the callback form 2.x lacked.
    const results = await db.transaction(
        [
            surql`UPDATE ONLY ${stringId} SET age = 1`,
            surql`UPDATE ONLY ${numberId} SET age += ${1}`,
        ],
        { signal, timeout: 5_000 },
    );
    const moved = await db.withTransaction(async (tx) => {
        await tx.update(stringId, { merge: { age: 2 } });
        return "moved";
    });
    const transactionAnswers: Types.Equals<
        [typeof results, typeof moved],
        [ReadonlyArray<unknown>, string]
    > = true;
    // A conflict is repeated by a schedule of conflicts, for a unit known to be atomic (decision 37).
    await db.transaction(["RETURN 1"], { retryConflicts: Schedule.recurs(3) });
    // @ts-expect-error 2.x's `retry: true` is not an option: the retry is `retryConflicts`, a schedule
    await db.transaction(["RETURN 1"], { retry: true });
    // @ts-expect-error a transaction takes a list of queries, not one
    await db.transaction("'a'");
    await db.withTransaction(async (tx) => {
        // @ts-expect-error transactions do not nest: the handle has no withTransaction
        await tx.withTransaction(async () => undefined);
    });

    // ---- One answer per statement, a failed one in its place: 2.x's `responses()`.
    const [first] = await db.queryAnswers("RETURN 1; THROW 'no'");
    if (first?.ok === true) {
        const value: unknown = first.value;
        void value;
    } else if (first !== undefined) {
        const tag: string = first.error._tag;
        void tag;
    }

    // ---- Errors: a rejection is the core's tagged error, the same instance.
    try {
        await db.select(new RecordId("person", "nobody"));
    } catch (thrown) {
        if (!(thrown instanceof SurrealNotFoundError)) throw thrown;
    }

    return [decodedCrud, decodedQuery, chained, transactionAnswers] as const;
}

// ---- Typed tables: the types of `Table`, `RecordId` and `RecordIdRange` are 2.x's.
{
    interface User {
        name: string;
    }
    interface Post {
        title: string;
    }
    const a = new Table("users");
    const b = new Table<"users">("users");
    const c = new Table<User>("users");
    const d: Table<"users", User> = new Table("users");
    const e = new Table<"users", User>("users");
    const f = Table.of<User>()("users");
    const tables: [
        Types.Equals<typeof a, Table<"users", unknown>>,
        Types.Equals<typeof b, Table<"users", unknown>>,
        Types.Equals<typeof c, Table<string, User>>,
        Types.Equals<typeof d, Table<"users", User>>,
        Types.Equals<typeof e, Table<"users", User>>,
        Types.Equals<typeof f, Table<"users", User>>,
    ] = [true, true, true, true, true, true];
    void tables;
    // @ts-expect-error: wrong table name
    const _g: Table<"user", User> = new Table("users");
    // @ts-expect-error: wrong record type
    const _h: Table<"users", Post> = d;
    // @ts-expect-error: the loose form does not carry the literal name
    const _i: Table<"users", User> = c;
    const widened: Table = c;
    void widened;
    // The record type flows from the table into record IDs and ranges.
    const id = new RecordId(f, "john");
    const range = new RecordIdRange(f, new BoundIncluded(1), new BoundExcluded(5));
    const flows: [
        Types.Equals<typeof id, RecordId<"users", string, User>>,
        Types.Equals<typeof id.table, Table<"users", User>>,
        Types.Equals<typeof range, RecordIdRange<"users", number, User>>,
    ] = [true, true, true];
    void flows;
    // The facade's select of a typed table answers its records, as 2.2.2's did. Nothing checks
    // them: a decoder does (decision 10).
    const _answer = async (db: SurrealClient<never>) => {
        const answer = await db.select(f);
        const typed: Types.Equals<typeof answer, Array<RecordResult<User>>> = true;
        return typed;
    };
}
