/**
 * Type tests of the facade's calls (decision 9). Nothing here runs.
 *
 * - A call is a `SurrealPromise` of exactly the core's success and error union, whatever options
 *   it is given, and `SurrealExpressionError` when its `where` may be an expression.
 * - A type given to a call, or carried by its table, types the answer as 2.2.2's did; nothing
 *   checks it. Without one, the answer is `unknown`. Given one, the options' `content`, `merge`
 *   and `replace` are checked against its fields.
 * - The options take what 2.2.2's chain methods took, and refuse a key they do not have.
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
    type SurrealEncodeError,
    type SurrealExpressionError,
    type SurrealUnsupportedFeatureError,
    surql,
    Table,
    type TransactionFailure,
} from "@surrealdb/effect";
import {
    type Failures,
    jsonify,
    type SurrealClient,
    type SurrealIterable,
    type SurrealPromise,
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

const plain = db.select(person, {
    fields: ["name"],
    where: surql`age > 1`,
    start: 1,
    limit: 2,
    fetch: ["friends"],
    version: new DateTime(),
    serverTimeout: new Duration("1s"),
    signal: AbortSignal.abort(),
    requestTimeout: "none",
});
const bare = db.select(person);
const decoded = db.select(person, { decoder: Person, limit: 1 });
const expressed = db.select(person, { where: eq("name", "a") });
const decodedExpressed = db.select(person, { decoder: Person, where: eq("name", "a") });
const nothing = db.select(person, { where: null });
const written = db.update(id, { merge: { a: 1 }, output: "diff", where: surql`a = 1` });
const writtenExpressed = db.update(id, { merge: { a: 1 }, where: eq("a", 1) });
const created = db.create(person, { content: { a: 1 }, output: "after", version: new DateTime() });
const inserted = db.insert(person, [{ a: 1 }], { relation: true, ignore: true });
const deleted = db.delete(id, { output: "before", serverTimeout: new Duration("1s") });
const related = db.relate(id, new Table("likes"), id, undefined, { output: "none" });
const ran = db.run("fn::f", [1], { decoder: Stamped });
const queried = db.query("RETURN 1; RETURN 2");
const answered = db.queryAnswers("RETURN 1");

export type Answers = [
    Assert<Is<typeof plain, unknown, CallFailure>>,
    Assert<Is<typeof bare, unknown, CallFailure>>,
    Assert<Is<typeof decoded, typeof Person.Type, CallFailure | SurrealDecodeError>>,
    Assert<Is<typeof expressed, unknown, CallFailure | SurrealExpressionError>>,
    Assert<
        Is<
            typeof decodedExpressed,
            typeof Person.Type,
            CallFailure | SurrealDecodeError | SurrealExpressionError
        >
    >,
    Assert<Is<typeof nothing, unknown, CallFailure>>,
    Assert<Is<typeof written, unknown, CallFailure>>,
    Assert<Is<typeof writtenExpressed, unknown, CallFailure | SurrealExpressionError>>,
    Assert<Is<typeof created, unknown, CallFailure>>,
    Assert<Is<typeof inserted, unknown, CallFailure>>,
    Assert<Is<typeof deleted, unknown, CallFailure>>,
    Assert<Is<typeof related, unknown, CallFailure>>,
    Assert<Is<typeof ran, Stamp, CallFailure | SurrealDecodeError>>,
    Assert<Is<typeof queried, ReadonlyArray<unknown>, CallFailure>>,
    Assert<Is<typeof answered, ReadonlyArray<StatementAnswer>, CallFailure>>,
];

/** 2.2.2's `json()` is `jsonify` of the answer. */
export const jsonified = async () => {
    const answer = jsonify(await ran);
    const check: Types.Equals<typeof answer, Jsonify<Stamp>> = true;
    const at: Types.Equals<typeof answer.at, string> = true;
    return [check, at];
};

// ---- 2.2.2's type parameters: from the call, or from the target's table. Nothing checks them.

interface User {
    readonly id: RecordId<"user", string>;
    readonly name: string;
}
type Named = { readonly name: string };
type Edge = { readonly since: number };
const users = new Table<"user", User>("user");
const typedTable = db.select(users, { limit: 1 });
const typedId = db.select(new RecordId(users, "a"));
const typedRange = db.select(new RecordIdRange(users, new BoundIncluded(1), new BoundExcluded(5)));
const typedExpressed = db.select(users, { where: eq("name", "a") });
const givenTable = db.select<User>(person);
const givenId = db.select<User>(id);
const givenFields = db.select<Named>(person);
const givenExpressed = db.select<User>(person, { where: eq("name", "a") });
const givenQuery = db.select<User>(person, { where: surql`name = "a"`, limit: 1 });
const updatedOne = db.update<User>(id, { merge: { name: "b" } });
const updatedExpressed = db.update<User>(person, { merge: { name: "b" }, where: eq("a", 1) });
const createdMany = db.create(users, { content: { name: "a" } });
const upsertedOne = db.upsert<User>(id, { replace: { name: "a" } });
const insertedTyped = db.insert(users, [{ name: "a" }], { output: "after" });
const insertedGiven = db.insert<User>(person, { name: "a" });
const insertedFields = db.insert(users, { name: "a", content: "a field, as any other" });
const insertedOwn = db.insert<User>({ id: new RecordId(users, "a"), name: "a" });
const relatedOne = db.relate<Edge>(id, new Table("since"), id, { since: 1 });
const relatedMany = db.relate<Edge>([id], new Table("since"), [id], { since: 1 });
const ranTyped = db.run<number>("fn::f", [1]);
const ranVersioned = db.run<number>("ml::model", "1.0.0", [1]);
const ranDecoded = db.run("fn::f", [1], { decoder: Numeric });
const ranEncoded = db.run<number>("fn::f", [1], { encoder: Arguments });
const ranInTransaction = db.withTransaction(async (tx) => await tx.run<number>("fn::f", [1]));
const queriedTyped = db.query<[number, string]>("RETURN $a; RETURN $b", { a: 1, b: "b" });
const authTyped = db.auth<User>();
const untyped = db.select(person);

export type Typed = [
    Assert<Is<typeof typedTable, Array<User>, CallFailure>>,
    Assert<Is<typeof typedId, User | undefined, CallFailure>>,
    Assert<Is<typeof typedRange, Array<User>, CallFailure>>,
    Assert<Is<typeof typedExpressed, Array<User>, CallFailure | SurrealExpressionError>>,
    Assert<Is<typeof givenTable, Array<User>, CallFailure>>,
    Assert<Is<typeof givenId, User | undefined, CallFailure>>,
    Assert<
        Is<typeof givenFields, Array<{ readonly id: RecordId; readonly name: string }>, CallFailure>
    >,
    Assert<Is<typeof givenExpressed, Array<User>, CallFailure | SurrealExpressionError>>,
    Assert<Is<typeof givenQuery, Array<User>, CallFailure>>,
    Assert<Is<typeof updatedOne, User, CallFailure>>,
    Assert<Is<typeof updatedExpressed, Array<User>, CallFailure | SurrealExpressionError>>,
    Assert<Is<typeof createdMany, Array<User>, CallFailure>>,
    Assert<Is<typeof upsertedOne, User, CallFailure>>,
    Assert<Is<typeof insertedTyped, Array<User>, CallFailure>>,
    Assert<Is<typeof insertedGiven, Array<User>, CallFailure>>,
    Assert<Is<typeof insertedFields, Array<User>, CallFailure>>,
    Assert<Is<typeof insertedOwn, Array<User>, CallFailure>>,
    Assert<Is<typeof relatedOne, Edge, CallFailure>>,
    Assert<Is<typeof relatedMany, Array<Edge>, CallFailure>>,
    Assert<Is<typeof ranTyped, number, CallFailure>>,
    Assert<Is<typeof ranVersioned, number, CallFailure | SurrealUnsupportedFeatureError>>,
    Assert<Is<typeof ranDecoded, number, CallFailure | SurrealDecodeError>>,
    Assert<Is<typeof ranEncoded, number, CallFailure>>,
    Assert<Is<typeof ranInTransaction, number, TransactionFailure>>,
    Assert<Is<typeof queriedTyped, [number, string], CallFailure>>,
    Assert<Is<typeof authTyped, User | undefined, CallFailure>>,
    Assert<Is<typeof untyped, unknown, CallFailure>>,
];

/** `SurrealEncodeError`, what an encoder's refusal rejects with, is a `CallFailure`. */
export const encodeFailure: Types.Equals<Extract<CallFailure, SurrealEncodeError>, never> = false;

// ---- A query's streams, each its own call: 2.2.2's `stream()`, `rows()` and `statements()`.

export const streams = () => {
    const streamed = db.queryStream("SELECT * FROM person; RETURN 1");
    const rowsOf = db.queryRows("SELECT * FROM user WHERE name = $name", {
        bindings: { name: "a" },
    });
    const typedRows = db.queryRows<User>("SELECT * FROM user");
    const statementsOf = db.queryStatements("RETURN 1", { signal: AbortSignal.abort() });
    type Failed = CallFailure | SurrealUnsupportedFeatureError;
    const checks: [
        Types.Equals<typeof streamed, SurrealIterable<QueryChunk, Failed>>,
        Types.Equals<typeof rowsOf, SurrealIterable<unknown, Failed>>,
        Types.Equals<typeof typedRows, SurrealIterable<User, Failed>>,
        Types.Equals<typeof statementsOf, SurrealIterable<StatementResult, Failed>>,
    ] = [true, true, true, true];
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
overHttp.queryRows("RETURN 1");

/** A call is a `SurrealPromise`: it goes wherever one goes. */
export const promised: SurrealPromise<unknown, CallFailure> = db.select(person, { limit: 1 });
export const awaited = async (): Promise<unknown> => await db.select(person, { limit: 1 });

// ---- The options refuse what 2.2.2's chain methods did not take.

// @ts-expect-error given `T`, `content` is checked against its fields
db.create<User>(person, { content: { name: 1 } });
// @ts-expect-error and so is `merge`
db.update<User>(id, { merge: { name: 1 } });
// @ts-expect-error and so is `replace`
db.upsert<User>(id, { replace: { name: 1 } });
// @ts-expect-error a table's type checks `content` as a type given to the call does
db.create(users, { content: { name: 1 } });
// @ts-expect-error and `merge`, given a record id of that table
db.update(new RecordId(users, "a"), { merge: { name: 1 } });
// @ts-expect-error and `replace`, given a range of its ids
db.upsert(new RecordIdRange(users, new BoundIncluded(1), new BoundExcluded(5)), {
    replace: { name: 1 },
});
// A table's type takes the data that fits it.
db.create(users, { content: { name: "a" } });
db.update(new RecordId(users, "a"), { merge: { name: "b" }, where: eq("name", "a") });
// @ts-expect-error a record is written one way: `content` and `merge` together are refused
db.update(id, { merge: { a: 1 }, content: { b: 2 } });
// @ts-expect-error nor `patch` beside `content`, in a create's options
db.create(person, { content: { a: 1 }, patch: [] });
// @ts-expect-error the same with a decoder
db.update(id, { merge: { a: 1 }, content: { b: 2 }, decoder: Person });
// @ts-expect-error beside a decoder, a key the options do not have is refused
db.update(id, { merg: { a: 1 }, output: "diff", decoder: Person });
// @ts-expect-error and so is a value of the wrong type
db.create(person, { output: "sideways", decoder: Person });
// @ts-expect-error without a decoder, a key the options do not have is refused
db.select(person, { limt: 1 });
// @ts-expect-error `value` selects one field: it is refused beside `fields`
db.select(person, { fields: ["a"], value: "b" });
// @ts-expect-error `where` takes a condition, not text
db.select(person, { where: "age > 1" });
// @ts-expect-error the server's timeout is a duration
db.select(person, { serverTimeout: 1000 });
// @ts-expect-error a decoder reads the results: `queryAnswers` takes none
db.queryAnswers("RETURN 1", { decoder: Schema.Tuple([Schema.Number]) });
// @ts-expect-error an encoder gives the arguments as a list
db.run("fn::f", [1], { encoder: Numeric });
// @ts-expect-error a delete writes no record
db.delete(id, { content: { a: 1 } });
// How the record is written is a value: the options may write it one way or another.
declare const merging: boolean;
db.update(id, merging ? { merge: { a: 1 } } : { content: { a: 1 } });
db.update(
    id,
    merging ? { merge: { a: 1 }, decoder: Person } : { content: { a: 1 }, decoder: Person },
);

// ---- 2.2.2's members the facade does not have.

// @ts-expect-error a call is a Promise: 2.2.2's chain methods are its options
db.select(person).limit;
// @ts-expect-error nor `json`: `jsonify` takes the answer
db.select(person).json;
// @ts-expect-error a call runs as its session: `as` is decision 30's
db.select(person).as;
