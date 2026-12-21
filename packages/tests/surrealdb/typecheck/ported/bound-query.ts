/**
 * Type tests of the 2.x `BoundQuery` tests that 3.0 replaces with a type. Nothing here runs.
 *
 * 2.2.2 copied a query with its constructor and appended text with bindings to it in place.
 * 3.0's query is an immutable value: there is nothing to copy, the constructor takes text, and
 * `append` takes another query or text.
 */
import { BoundQuery, surql } from "@surrealdb/effect";

const original = new BoundQuery("SELECT * FROM $table", { table: "person" });

// @ts-expect-error a query is an immutable value: the constructor takes its text, not another query
export const copied: BoundQuery = new BoundQuery(original);

// @ts-expect-error `append` takes a query or text, not text with a separate bindings object
export const appendedWithBindings: BoundQuery = original.append(" WHERE x = $x", { x: 1 });

// 2.2.2's `surql<[User[]]>` typed the rows a query answers. 3.0 types an answer by the decoder
// given to the operation (decision 10), so the tag takes no type argument.
// @ts-expect-error surql has no type parameter: a query's answer is typed by its decoder
export const typedTemplate: BoundQuery = surql<[{ name: string }[]]>`SELECT * FROM user`;
