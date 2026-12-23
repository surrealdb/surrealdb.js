/**
 * The clauses of the record operations (2.2.2's builder methods `where`, `limit`, `start`,
 * `fetch`, `fields`, `value`, `output`, `timeout`, `version`, `content`, `merge`, `replace`,
 * `patch`, `relation` and `ignore`), against the real declarations. Nothing here runs.
 *
 * - A record is written one way: two of `content`, `merge`, `replace` and `patch` do not compile.
 *   2.2.2 kept whichever builder method was called last.
 * - A condition is a `BoundQuery`, so text cannot be written into the statement.
 * - An output, a patch and a server timeout are what SurrealQL takes, and nothing else.
 * - A clause a statement does not have is refused, `unique` for `relate` among them (D38).
 */

import {
    type Connection,
    type DateTime,
    Duration,
    type RecordId,
    surql,
    type Table,
} from "@surrealdb/effect";
import { Schema } from "effect";

declare const db: Connection;
declare const id: RecordId;
declare const person: Table;
declare const knows: Table;
declare const when: DateTime;
const Person = Schema.Struct({ name: Schema.String });

/** What compiles: each clause where its statement has it. */
export const fine = [
    db.select(person, {
        fields: ["name", "age"],
        where: surql`age > ${18}`,
        start: 10,
        limit: 5,
        fetch: ["friends"],
        version: when,
        serverTimeout: new Duration("5s"),
    }),
    db.select(id, { value: "name", decoder: Schema.String }),
    db.create(person, { content: { name: "Ada" }, output: "none" }),
    db.create(person, { patch: [{ op: "add", path: "/name", value: "Ada" }] }),
    db.update(person, { merge: { age: 37 }, where: surql`name = ${"Ada"}`, output: "diff" }),
    db.upsert(id, { replace: { name: "Ada" }, decoder: Person }),
    db.update(id, { patch: [{ op: "remove", path: "/age" }] }),
    db.insert(person, { content: [{}], ignore: true, relation: false, output: "after" }),
    db.delete(id, { output: "before" }),
    db.relate(id, knows, id, { content: { since: 1952 }, output: "none" }),
];

// @ts-expect-error a record is written one way: content and merge together are refused
export const twoWays = db.update(id, { content: { name: "Ada" }, merge: { age: 37 } });

// @ts-expect-error the same with a decoder: two ways of writing are refused
export const twoWaysDecoded = db.upsert(id, { replace: {}, patch: [], decoder: Person });

// @ts-expect-error a CREATE does not merge into a record: it writes content or a patch
export const createMerge = db.create(person, { merge: { age: 37 } });

// @ts-expect-error a condition is a BoundQuery: text would be written into the statement
export const textCondition = db.select(person, { where: "age > 18" });

// @ts-expect-error an output SurrealQL does not have is refused
export const badOutput = db.delete(id, { output: "everything" });

// @ts-expect-error a patch operation JSON Patch does not have is refused
export const badPatch = db.update(id, { patch: [{ op: "append", path: "/a", value: 1 }] });

// @ts-expect-error a server timeout is a Duration, not text written into the statement
export const textTimeout = db.select(person, { serverTimeout: "1s; REMOVE TABLE person" });

// @ts-expect-error UPDATE has no VERSION clause
export const updateVersion = db.update(id, { content: {}, version: when });

// @ts-expect-error RELATE has no UNIQUE clause: 2.2.2's unique() was accepted and did nothing (D38)
export const relateUnique = db.relate(id, knows, id, { content: {}, unique: true });

// @ts-expect-error a record passed as the options, not as their content, is refused
export const recordAsOptions = db.create(person, { name: "Ada" });

// @ts-expect-error DELETE has no VERSION clause: 2.2.2 refused it when the statement was built
export const deleteVersion = db.delete(id, { version: when });

// N09: `fields` and `value` together would drop `fields`: neither form takes both.
// @ts-expect-error `value` with `fields`: one selection or the other
export const fieldsWithValue = db.select(id, { fields: ["a"], value: "b" });
const both = { fields: ["a"], value: "b", decoder: Schema.String } as const;
// @ts-expect-error `value` with `fields`, with a decoder: one selection or the other
export const fieldsWithValueDecoded = db.select(id, both);
