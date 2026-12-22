/**
 * Type tests of the facade's builders (decision 9, as amended for the facade). Nothing here runs.
 *
 * - A chain keeps the answer and the failures of the call it was made from: a builder is a
 *   `SurrealPromise` of exactly the core's success and error union, whatever the chain sets.
 * - `where` given an expression adds `SurrealExpressionError`; `json` gives `Jsonify` of the answer.
 * - A method that would set what the chain already chose is gone once it is called: a second way
 *   of writing the record, `value` after `fields`, a second `json`, and `responses` on a query
 *   with a decoder, which the decoder does not read.
 */

import {
    type CallFailure,
    type Capability,
    DateTime,
    Duration,
    eq,
    type Jsonify,
    RecordId,
    type StatementAnswer,
    type SurrealDecodeError,
    type SurrealExpressionError,
    surql,
    Table,
} from "@surrealdb/effect";
import type {
    Failures,
    SelectBuilder,
    SurrealClient,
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
    .insert(person, { content: [{ a: 1 }] })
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
// @ts-expect-error `value` selects one field: it is gone after `fields`
db.select(person).fields("a").value("b");
// @ts-expect-error `json` once
db.select(person).json().json();
// @ts-expect-error `relation` once
db.insert(person, { content: [] }).relation().relation();
// @ts-expect-error a decoder reads the results, not each statement's answer: no `responses`
db.query("RETURN 1", { decoder: Schema.Tuple([Schema.Number]) }).responses();
// @ts-expect-error each statement's answer is not made of JSON values: no `responses` after `json`
db.query("RETURN 1").json().responses();

// ---- 2.2.2's members the facade does not have.

// @ts-expect-error a call runs as its session: `as` is decision 30's
db.select(person).as;
// @ts-expect-error a row stream is `queryRows`, with its own options
db.query("RETURN 1").stream;
// @ts-expect-error `where` takes a condition, not text
db.select(person).where("age > 1");
// @ts-expect-error the server's timeout is a duration
db.select(person).timeout(1000);
