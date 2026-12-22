/**
 * Negative type tests of the facade (decision 14, with 30, 32 and 36). Each marked line must fail
 * to compile, for the reason it names. Nothing here runs.
 */

import {
    type BoundQuery,
    type Capability,
    eq,
    LiveQueryId,
    ok,
    type QueryOptions,
    RecordId,
    type StartupFailure,
    type Surreal,
    statement,
    surql,
    Table,
} from "@surrealdb/effect";
import {
    expr,
    type Failures,
    isSurrealError,
    type PromiseSessionHandle,
    SurrealClient,
} from "@surrealdb/effect/promise";
import { Context, Effect, type Layer, Schedule, Schema } from "effect";

declare const http: SurrealClient<never>;
declare const db: SurrealClient<Capability.All>;
const person = new Table("person");
const Person = Schema.Struct({ name: Schema.String });

// ---- Decision 30: what the layer did not provide cannot be called.

// @ts-expect-error a live query over a client whose layer has no `Capability.Live`
http.live(person);
// @ts-expect-error an existing live query over a client whose layer has no `Capability.Live`
http.liveOf(LiveQueryId("q"));
// @ts-expect-error attaching to a query changes none of what it selects, filters or fetches
db.liveOf(LiveQueryId("q"), { select: "diff" });
// @ts-expect-error streamed rows over a client whose layer has no `Capability.Streaming`
http.queryRows("SELECT * FROM person");
// @ts-expect-error an interactive transaction over a client whose layer has no `Capability.Transactions`
http.withTransaction(async () => 1);
// @ts-expect-error a second session over a client whose layer has no `Capability.Sessions`
http.newSession();

// ---- A layer that does not provide the client, or needs something, is not a client.

declare const capabilitiesOnly: Layer.Layer<Capability.All>;
declare const needsConfig: Layer.Layer<Surreal, StartupFailure, Capability.Live>;
// @ts-expect-error a layer that provides no `Surreal`
SurrealClient.connect(capabilitiesOnly);
// @ts-expect-error a layer that still needs a service
SurrealClient.connect(needsConfig);

// ---- Decision 34: the URL form takes an address typed by its scheme, and the options of its transport.

declare const address: string;
// @ts-expect-error a plain string is not an address: it goes through `isWebSocketUrl` or `isHttpUrl` first
SurrealClient.connect(address);
// @ts-expect-error an address with a scheme neither transport takes
SurrealClient.connect("tcp://127.0.0.1:8000");
// @ts-expect-error HTTP has no connection to lose, so it takes no reconnect schedule
SurrealClient.connect("http://127.0.0.1:8000/rpc", { reconnect: Schedule.recurs(3) });
// @ts-expect-error a key no form of `connect` names: a misspelt `timeout`
SurrealClient.connect("ws://127.0.0.1:8000/rpc", { timout: 1000 });
// @ts-expect-error a namespace is text: the facade takes a string or the brand, not a number
SurrealClient.connect("ws://127.0.0.1:8000/rpc", { namespace: 42 });
// @ts-expect-error a password is text or `Redacted` text, even from a credentials provider
SurrealClient.connect("ws://127.0.0.1:8000/rpc", {
    auth: () => ({ username: "root", password: 42 }),
});
// @ts-expect-error a credentials provider gives credentials, a token or nothing
SurrealClient.connect("ws://127.0.0.1:8000/rpc", { auth: async () => 42 });
// @ts-expect-error HTTP has no connection to lose, so it takes no reconnect options either
SurrealClient.connect("http://127.0.0.1:8000/rpc", { reconnect: true });
// @ts-expect-error a key 2.2.2's reconnect options do not name: a misspelt `attempts`
SurrealClient.connect("ws://127.0.0.1:8000/rpc", { reconnect: { attemps: 3 } });
const byAddress = await SurrealClient.connect("http://127.0.0.1:8000/rpc");
byAddress.transaction(["CREATE person:batch SET n = 1", "SELECT VALUE n FROM person:batch"]);
// @ts-expect-error a client over an HTTP address has no `Capability.Live`
byAddress.live(person);
// @ts-expect-error HTTP cannot stream rows
byAddress.queryRows("SELECT * FROM person");
// @ts-expect-error HTTP cannot begin an interactive transaction
byAddress.withTransaction(async () => 1);
// @ts-expect-error HTTP cannot open another session
byAddress.newSession();
(await SurrealClient.connect("ws://127.0.0.1:8000/rpc")).live(person);

// ---- What a decoder or a program needs must be what the layer provided.

class Clock extends Context.Service<Clock, { readonly now: number }>()("test/Clock") {}
declare const NeedsClock: Schema.Codec<number, string, Clock>;
// @ts-expect-error a decoder whose services the client's layer did not provide
db.select(person, { decoder: NeedsClock });
// @ts-expect-error a program that needs a service the client's layer did not provide
db.runEffect(Effect.service(Clock));
// The same decoder and program compile once the layer provides the service.
declare const withClock: SurrealClient<Capability.All | Clock>;
withClock.select(person, { decoder: NeedsClock });
withClock.runEffect(Effect.service(Clock));
// A session runs a program with the client's services, and with no other.
declare const session: PromiseSessionHandle<Capability.All>;
// @ts-expect-error a program on a session that needs a service the client's layer did not provide
session.runEffect(Effect.service(Clock));
declare const sessionWithClock: PromiseSessionHandle<Capability.All | Clock>;
sessionWithClock.runEffect(Effect.service(Clock));
declare const onSurreal: Effect.Effect<number, never, Surreal>;
session.runEffect(onSurreal);
declare const needsLive: Effect.Effect<void, never, Surreal | Capability.Live>;
// @ts-expect-error a program over HTTP that needs a capability its transport does not provide
(await SurrealClient.connect("http://127.0.0.1:8000/rpc")).runEffect(needsLive);
(await SurrealClient.connect("ws://127.0.0.1:8000/rpc")).runEffect(needsLive);

// ---- Decision 36: an object that may hold a decoder is never taken for plain options.

declare const loose: Record<string, unknown>;
declare const queryOptions: QueryOptions;
// @ts-expect-error a `Record<string, unknown>` could hold a decoder, so it is not plain options
db.select(person, loose);
db.query("SELECT 1", undefined, queryOptions);
db.select(person, { decoder: Person });
// @ts-expect-error a key no form of the call names: a misspelt `signal`
db.select(person, { signl: AbortSignal.abort() });
// @ts-expect-error a key the options of `query` do not name, beside a real one
db.query("SELECT 1", undefined, { signal: AbortSignal.abort(), signl: 1 });
// @ts-expect-error the bindings come before the options, not among them
db.query("SELECT 1", undefined, { decoder: Person, bindings: {} });

// ---- 2.2.2's positional data. The data is always the data, whatever keys it has, and the
// options come after it; typed data is checked against the fields of its type.

type Named = { readonly name: string };
interface NamedRecord {
    readonly name: string;
}
declare const named: NamedRecord;
db.insert(person, { name: "a" });
db.insert(person, [loose]);
db.insert(person, loose);
db.insert(person, { name: "a", timeout: 1 });
db.insert(person, { content: [] }, { ignore: true });
db.insert<Named>(person, { id: new RecordId("person", 1), name: "a", age: 1 });
db.insert<NamedRecord>(person, named);
db.insert({ id: new RecordId("person", 1), name: "a" });
db.insert([{ id: new RecordId("person", 1) }], { ignore: true });
db.query("RETURN $name", { name: "a" });
db.query("RETURN $timeout", { timeout: 1 });
db.query("RETURN 1", loose);
db.query("RETURN $a", { a: 1 }, { signal: AbortSignal.abort() });
db.create<Named>(new RecordId("person", 1)).content({ name: "a", age: 1 });
// @ts-expect-error `insert` names its table or takes records, and a table is not a record
db.insert(person);
// @ts-expect-error a record `insert` puts in no table must name its own id
db.insert({ name: "a" });
// @ts-expect-error typed data whose field is of another type than its type's
db.insert<Named>(person, { name: 1 });
// @ts-expect-error the content of a typed create whose field is of another type than its type's
db.create<Named>(new RecordId("person", 1)).content({ name: 1 });
// @ts-expect-error the merge of a typed update whose field is of another type than its type's
db.update<Named>(new RecordId("person", 1)).merge({ name: 1 });
// @ts-expect-error bindings are an object of names
db.query("RETURN 1", "not bindings");
// @ts-expect-error an option `insert` does not have
db.insert(person, [], { content: [] });

// ---- D38: 2.x's `RelatePromise#unique()` set an option that nothing read. An option the call
// does not have does not compile, so a relation's uniqueness is written in SurrealQL or an index.
// An object in the data's place is the edge's data, as 2.2.2's `relate(from, edge, to, data)` took it.

export const relateUniqueIsNotAnOption = () =>
    db.relate(
        new RecordId("a", 1),
        new Table("e"),
        new RecordId("b", 2),
        undefined,
        // @ts-expect-error `unique` is not an option of `relate`
        { unique: true },
    );
export const relateUniqueIsData = () =>
    db.relate(new RecordId("a", 1), new Table("e"), new RecordId("b", 2), { unique: true });

// ---- `run`: 2.2.2's version as the argument after the name, and its checks of the answer.

db.run("ml::model", "1.0.0", [1]);
db.run("fn::sum", [1, 2]).returns(Schema.toStandardSchemaV1(Person));
// @ts-expect-error `returns` takes a Standard Schema, as 2.2.2's did: the option `decoder` takes the others
db.run("fn::sum", [1, 2]).returns(Person);
// @ts-expect-error a version is text
db.run("ml::model", 1, [1]);
// @ts-expect-error a call with a decoder has no `returns`: the decoder checks the answer
db.run("fn::sum", [1, 2], { decoder: Person }).returns(Schema.toStandardSchemaV1(Person));
// @ts-expect-error after `json` the answer is JSON values, which a schema would type wrongly
db.run("fn::sum", [1, 2]).json().returns(Schema.toStandardSchemaV1(Person));
// @ts-expect-error a version is given once, as the argument or as the option
db.run("ml::model", "1.0.0", [1], { functionVersion: "1.0.0" });

// ---- Decision 11: a statement's arguments are checked at the call.

const byId = statement({
    text: "SELECT * FROM ONLY $id",
    bind: (id: RecordId) => ok({ id }),
    decode: (results) => ok(results[0]),
    classify: false,
});
// @ts-expect-error a statement's argument is missing
db.execute(byId, []);
// @ts-expect-error a statement's argument of the wrong type
db.execute(byId, ["person:1"]);
db.execute(byId, [new RecordId("person", 1)]);

// ---- Decision 32: the failures a Promise names are exact.

declare const selected: Failures<ReturnType<typeof db.version>>;
// @ts-expect-error a version check cannot fail with a decode error: it has no decoder
selected._tag === "SurrealDecodeError";
// @ts-expect-error the failures of a call do not include a sign-in's
selected._tag === "SurrealAuthenticationError";

declare const thrown: unknown;
if (isSurrealError(thrown)) {
    // @ts-expect-error an error the client gives is not a plain string
    thrown satisfies string;
}

// ---- surql: a Promise is not a value. Its value is a binding once it is awaited. The facade's
// `expr` gives its query at once, as 2.2.2's did.

declare const unknownValue: unknown;
declare const values: ReadonlyArray<unknown>;
surql`SELECT * FROM person WHERE name = ${"a"} AND age > ${18} AND ${surql`active = true`}`;
surql`SELECT * FROM person WHERE data = ${unknownValue}`;
export const awaitedFirst = async (): Promise<BoundQuery> =>
    surql`SELECT * FROM person WHERE id = ${await db.select(person)} AND ${expr(eq("a", 1))}`;
export const spread = (strings: TemplateStringsArray): BoundQuery => surql(strings, ...values);
// @ts-expect-error a Promise is awaited before it is a binding of surql
surql`SELECT * FROM person WHERE id = ${db.select(person)}`;
// @ts-expect-error a builder is a Promise too
surql`SELECT * FROM person WHERE id = ${db.select(person).limit(1)}`;
