/**
 * Type tests of the facade's builders (decision 9, as amended for the facade). Nothing here runs.
 *
 * - A chain keeps the answer and the failures of the call it was made from: a builder is a
 *   `SurrealPromise` of exactly the core's success and error union, whatever the chain sets.
 * - `where` given an expression adds `SurrealExpressionError`; `json` gives `Jsonify` of the answer.
 * - A method that would set what the chain already chose is gone once it is called: a second way
 *   of writing the record, `value` after `fields`, a second `json`, and `responses` on a query
 *   with a decoder, which the decoder does not read.
 * - A type given to a call, or carried by its table, types the answer as 2.2.2's did; nothing
 *   checks it. Without one, the answer is `unknown`.
 * - A query's streams are there for a client that streams, and not after a decoder or `json`.
 */

import {
    BoundExcluded,
    BoundIncluded,
    type CallFailure,
    type Capability,
    DateTime,
    Duration,
    eq,
    type Jsonify,
    type QueryChunk,
    RecordId,
    RecordIdRange,
    type StatementAnswer,
    type StatementResult,
    type SurrealDecodeError,
    type SurrealExpressionError,
    type SurrealUnsupportedFeatureError,
    surql,
    Table,
    type TransactionFailure,
} from "@surrealdb/effect";
import type {
    Failures,
    SelectBuilder,
    SurrealClient,
    SurrealIterable,
    SurrealPromise,
} from "@surrealdb/effect/promise";
import { Schema, type StandardSchema, type Types } from "effect";

declare const db: SurrealClient<Capability.All>;
const person = new Table("person");
const id = new RecordId("person", 1);
const Person = Schema.Struct({ name: Schema.String });
/** A record whose JSON form differs from it: `jsonify` writes a record id and a date as text. */
type Stamp = { readonly id: RecordId; readonly at: DateTime };
declare const Stamped: StandardSchema.StandardSchemaV1<unknown, Stamp>;
declare const Numeric: StandardSchema.StandardSchemaV1<unknown, number>;
declare const Arguments: StandardSchema.StandardSchemaV1<unknown, readonly [number]>;

type Assert<T extends true> = T;
/** True when a Promise answers `A` and fails with exactly `E`. */
type Is<P, A, E> = Types.Equals<[Awaited<P>, Failures<P>], [A, E]>;

const plain = db
    .select(person)
    .fields("name")
    .where(surql`age > 1`)
    .start(1)
    .limit(2)
    .fetch("friends")
    .version(new DateTime())
    .timeout(new Duration("1s"))
    .signal(AbortSignal.abort())
    .requestTimeout(0);
const decoded = db.select(person, { decoder: Person }).limit(1);
const expressed = db.select(person).where(eq("name", "a"));
const json = db.select(person, { decoder: Stamped }).json();
const written = db.update(id).merge({ a: 1 }).output("diff").where(surql`a = 1`);
const created = db.create(person).content({ a: 1 }).output("after").version(new DateTime());
const inserted = db
    .insert(person, [{ a: 1 }])
    .relation()
    .ignore();
const deleted = db.delete(id).output("before").timeout(new Duration("1s"));
const related = db.relate(id, new Table("likes"), id).output("none");
const ran = db.run("fn::f", [1], { decoder: Stamped }).json();
const queried = db.query("RETURN 1; RETURN 2").collect(1, 0);
const answered = db.query("RETURN 1").responses();
const answeredAt = db.query("RETURN 1").responses(0);

export type Answers = [
    Assert<Is<typeof plain, unknown, CallFailure>>,
    Assert<Is<typeof decoded, typeof Person.Type, CallFailure | SurrealDecodeError>>,
    Assert<Is<typeof expressed, unknown, CallFailure | SurrealExpressionError>>,
    Assert<Is<typeof json, Jsonify<Stamp>, CallFailure | SurrealDecodeError>>,
    Assert<Types.Equals<Awaited<typeof json>["at"], string>>,
    Assert<Is<typeof written, unknown, CallFailure>>,
    Assert<Is<typeof created, unknown, CallFailure>>,
    Assert<Is<typeof inserted, unknown, CallFailure>>,
    Assert<Is<typeof deleted, unknown, CallFailure>>,
    Assert<Is<typeof related, unknown, CallFailure>>,
    Assert<Is<typeof ran, Jsonify<Stamp>, CallFailure | SurrealDecodeError>>,
    Assert<Is<typeof queried, readonly [unknown, unknown], CallFailure>>,
    Assert<Is<typeof answered, ReadonlyArray<StatementAnswer>, CallFailure>>,
    Assert<Is<typeof answeredAt, readonly [StatementAnswer | undefined], CallFailure>>,
];

// ---- 2.2.2's type parameters: from the call, or from the target's table. Nothing checks them.

interface User {
    readonly id: RecordId<"user", string>;
    readonly name: string;
}
type Named = { readonly name: string };
type Edge = { readonly since: number };
const users = new Table<"user", User>("user");
const typedTable = db.select(users).limit(1);
const typedId = db.select(new RecordId(users, "a"));
const typedRange = db.select(new RecordIdRange(users, new BoundIncluded(1), new BoundExcluded(5)));
const givenTable = db.select<User>(person);
const givenId = db.select<User>(id);
const givenFields = db.select<Named>(person);
const updatedOne = db.update<User>(id).merge({ name: "b" });
const createdMany = db.create(users).content({ name: "a" });
const insertedTyped = db.insert(users, [{ name: "a" }], { output: "after" });
const insertedGiven = db.insert<User>(person, { name: "a" });
const insertedFields = db.insert(users, { name: "a", content: "a field, as any other" });
const insertedOwn = db.insert<User>({ id: new RecordId(users, "a"), name: "a" });
const relatedOne = db.relate<Edge>(id, new Table("since"), id, { since: 1 });
const relatedMany = db.relate<Edge>([id], new Table("since"), [id], { since: 1 });
const ranTyped = db.run<number>("fn::f", [1]);
const ranVersioned = db.run<number>("ml::model", "1.0.0", [1]);
const ranReturns = db.run("fn::f", [1]).returns(Numeric);
const ranInTransaction = db.withTransaction(async (tx) => await tx.run<number>("fn::f", [1]));
const queriedTyped = db.query<[number, string]>("RETURN $a; RETURN $b", { a: 1, b: "b" });
const collectedTyped = db.query("RETURN 1").collect<[number]>();
const authTyped = db.auth<User>();
const untyped = db.select(person);

export type Typed = [
    Assert<Is<typeof typedTable, Array<User>, CallFailure>>,
    Assert<Is<typeof typedId, User | undefined, CallFailure>>,
    Assert<Is<typeof typedRange, Array<User>, CallFailure>>,
    Assert<Is<typeof givenTable, Array<User>, CallFailure>>,
    Assert<Is<typeof givenId, User | undefined, CallFailure>>,
    Assert<
        Is<typeof givenFields, Array<{ readonly id: RecordId; readonly name: string }>, CallFailure>
    >,
    Assert<Is<typeof updatedOne, User, CallFailure>>,
    Assert<Is<typeof createdMany, Array<User>, CallFailure>>,
    Assert<Is<typeof insertedTyped, Array<User>, CallFailure>>,
    Assert<Is<typeof insertedGiven, Array<User>, CallFailure>>,
    Assert<Is<typeof insertedFields, Array<User>, CallFailure>>,
    Assert<Is<typeof insertedOwn, Array<User>, CallFailure>>,
    Assert<Is<typeof relatedOne, Edge, CallFailure>>,
    Assert<Is<typeof relatedMany, Array<Edge>, CallFailure>>,
    Assert<Is<typeof ranTyped, number, CallFailure>>,
    Assert<Is<typeof ranVersioned, number, CallFailure | SurrealUnsupportedFeatureError>>,
    Assert<Is<typeof ranReturns, number, CallFailure | SurrealDecodeError>>,
    Assert<Is<typeof ranInTransaction, number, TransactionFailure>>,
    Assert<Is<typeof queriedTyped, [number, string], CallFailure>>,
    Assert<Is<typeof collectedTyped, [number], CallFailure>>,
    Assert<Is<typeof authTyped, User | undefined, CallFailure>>,
    Assert<Is<typeof untyped, unknown, CallFailure>>,
];

// ---- A query's streams, each its own call: 2.2.2's `stream()`, `rows()` and `statements()`.

export const streams = () => {
    const streamed = db.query("SELECT * FROM person; RETURN 1").stream();
    const rowsOf = db.query("SELECT * FROM user WHERE name = $name", { name: "a" }).rows<User>();
    const statementsOf = db.query("RETURN 1").signal(AbortSignal.abort()).statements();
    type Failed = CallFailure | SurrealUnsupportedFeatureError;
    const checks: [
        Types.Equals<typeof streamed, SurrealIterable<QueryChunk, Failed>>,
        Types.Equals<typeof rowsOf, SurrealIterable<User, Failed>>,
        Types.Equals<typeof statementsOf, SurrealIterable<StatementResult, Failed>>,
    ] = [true, true, true];
    return checks;
};

declare const overHttp: SurrealClient<Capability.Endpoints | Capability.Transfer>;
declare const either: SurrealClient<Capability.All> | typeof overHttp;
/** A query of a client typed as either of two runs, as each client's does. */
export const eitherQueried: SurrealPromise<ReadonlyArray<unknown>, CallFailure> = either.query(
    "RETURN $a",
    { a: 1 },
);
// @ts-expect-error a stream needs a transport that streams, and HTTP does not
overHttp.query("RETURN 1").rows();
// @ts-expect-error nor does a client that may be HTTP
either.query("RETURN 1").rows();
// @ts-expect-error a decoder reads the results, not a stream: no streams after one
db.query("RETURN 1", undefined, { decoder: Schema.Tuple([Schema.Number]) }).rows();
// @ts-expect-error a stream's rows are not made of JSON values: no streams after `json`
db.query("RETURN 1").json().stream();

/** A builder is a `SurrealPromise`: it goes wherever one goes. */
export const promised: SurrealPromise<unknown, CallFailure> = db.select(person).limit(1);
export const awaited = async (): Promise<unknown> => await db.select(person).limit(1);
/** The builder types are exported, for a helper that takes a chain part of the way. */
export const paged = <A, E>(builder: SelectBuilder<A, E>, page: number) =>
    builder.start(page * 10).limit(10);

// ---- What the chain already chose cannot be chosen again.

// @ts-expect-error a record is written one way: `content` is gone after `merge`
db.update(id).merge({ a: 1 }).content({ b: 2 });
// @ts-expect-error a record is written one way: `patch` is gone after `content`
db.create(person).content({ a: 1 }).patch([]);
// @ts-expect-error options that write the record give a chain without `content`
db.update(id, { merge: { a: 1 } }).content({ b: 2 });
// @ts-expect-error nor `merge`
db.upsert(id, { content: { a: 1 } }).merge({ b: 2 });
// @ts-expect-error nor `replace`
db.update(person, { patch: [] }).replace({ b: 2 });
// @ts-expect-error nor `patch`, after `content` in a create's options
db.create(person, { content: { a: 1 } }).patch([]);
// @ts-expect-error the same with a decoder
db.update(id, { merge: { a: 1 }, decoder: Person }).content({ b: 2 });
// @ts-expect-error beside a decoder, a key the options do not have is refused
db.update(id, { merg: { a: 1 }, output: "diff", decoder: Person });
// @ts-expect-error and so is a value of the wrong type
db.create(person, { output: "sideways", decoder: Person });
// Options that do not write the record leave the chain its four ways of writing.
db.update(id, { output: "diff" }).merge({ a: 1 });
db.create(person, { decoder: Person }).content({ name: "a" });
db.upsert(id, { content: undefined }).replace({ b: 2 });
// How the record is written is a value: the options may write it one way or another.
declare const merging: boolean;
db.update(id, merging ? { merge: { a: 1 } } : { content: { a: 1 } });
db.update(
    id,
    merging ? { merge: { a: 1 }, decoder: Person } : { content: { a: 1 }, decoder: Person },
);
// @ts-expect-error either way they write the record, so the chain has no way of writing left
db.update(id, merging ? { merge: { a: 1 } } : { content: { a: 1 } }).content({ b: 2 });
const eitherDecoded = merging
    ? { merge: { a: 1 }, decoder: Person }
    : { content: { a: 1 }, decoder: Person };
// @ts-expect-error the same with a decoder
db.update(id, eitherDecoded).merge({});
// @ts-expect-error `value` selects one field: it is gone after `fields`
db.select(person).fields("a").value("b");
// @ts-expect-error `json` once
db.select(person).json().json();
// @ts-expect-error `relation` once
db.insert(person, []).relation().relation();
// @ts-expect-error a decoder reads the results, not each statement's answer: no `responses`
db.query("RETURN 1", undefined, { decoder: Schema.Tuple([Schema.Number]) }).responses();
// @ts-expect-error `args` once
db.run("fn::f", [1]).args(Arguments).args(Arguments);
// @ts-expect-error each statement's answer is not made of JSON values: no `responses` after `json`
db.query("RETURN 1").json().responses();

// ---- 2.2.2's members the facade does not have.

// @ts-expect-error a call runs as its session: `as` is decision 30's
db.select(person).as;
// @ts-expect-error `where` takes a condition, not text
db.select(person).where("age > 1");
// @ts-expect-error the server's timeout is a duration
db.select(person).timeout(1000);
