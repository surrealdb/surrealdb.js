/**
 * The values of `@surrealdb/sqon` reach a caller through `surrealdb`, as 2.x re-exported
 * them (`v3/PARITY.md`, the exports of `surrealdb`). Nothing here runs.
 *
 * Every value the values package exports, its classes, codecs, utilities and errors among them,
 * is exported by the core under the same name. The built core carries its own copy of each
 * class, so a caller takes them from `surrealdb`: against the built declarations a class of
 * a separate `@surrealdb/sqon` is another type, as it is another class at run time.
 */
import type * as Sqon from "@surrealdb/sqon";
import type * as Core from "surrealdb";

type Assert<T extends true> = T;

/** True when `T` has no member. */
type None<T> = [T] extends [never] ? true : false;

/** The names of the values package's exports that the core does not export. */
type Missing = Exclude<keyof typeof Sqon, keyof typeof Core>;

export type ValuesEntry = [Assert<None<Missing>>];
