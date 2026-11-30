/**
 * Type tests of `BoundQuery` and `surql` (decision 11). Nothing here runs.
 *
 * A query is a value: its fields cannot be written. A caller cannot choose the type of its answer,
 * as `surql<T>` in 2.2.2 let it. Where the text and the binding names are literals, a binding the
 * text never mentions does not compile.
 *
 * `BoundQuery` is not wired into the entry yet, so this file imports it by its path.
 */
import type { Effect, Types } from "effect";
import {
    type Bindings,
    BoundQuery,
    type QueryText,
    render,
    surql,
} from "../../../../sdk/src/BoundQuery.ts";
import type { SurrealEncodeError } from "../../../../sdk/src/errors.ts";

declare const text: string;
declare const someBindings: Bindings;

// Every binding that the literal text mentions is accepted, alone or with others.
const mentioned = new BoundQuery("SELECT * FROM person WHERE age > $min", { min: 18 });
const several = new BoundQuery("SELECT * FROM $tb WHERE id = $id LIMIT $id_limit", {
    tb: "person",
    id: 1,
    id_limit: 10,
});
// A name may be followed by anything that cannot continue it.
const punctuated = new BoundQuery("RETURN [$a,$b];", { a: 1, b: 2 });
// With no bindings, or with a text or bindings whose names are not literals, nothing is asked.
const bare = new BoundQuery("INFO FOR DB");
const fromText = new BoundQuery(text, { anything: 1 });
const fromBindings = new BoundQuery("SELECT * FROM person", someBindings);

// @ts-expect-error a misspelt binding: the text mentions $min, the bindings name `mni`
new BoundQuery("SELECT * FROM person WHERE age > $min", { mni: 18 });
// @ts-expect-error `$id_limit` is a different name: `id` alone is never mentioned
new BoundQuery("SELECT * FROM person LIMIT $id_limit", { id: 1, id_limit: 10 });
// @ts-expect-error a name without its `$` is not a mention
new BoundQuery("SELECT min FROM person", { min: 1 });

// A query is a value: what it reads as cannot be written.
// @ts-expect-error the text of a query cannot be replaced
mentioned.query = "DELETE person";
// @ts-expect-error the bindings of a query cannot be changed
mentioned.bindings.min = 0;

// The caller cannot choose the type of an answer: `surql` takes no type argument.
// @ts-expect-error there is no `surql<T>`: an answer is `unknown` until a decoder runs
surql<[ReadonlyArray<{ readonly name: string }>]>`SELECT name FROM person`;

const composed: BoundQuery = surql`SELECT * FROM person WHERE ${mentioned} LIMIT ${10}`;
const appended: BoundQuery = composed.append(" FETCH friends").append(several);

// What an operation sends, and the one way it can be refused before it is sent.
const rendered = render(composed, { extra: 1 });
const renderedA: Types.Equals<Effect.Success<typeof rendered>, QueryText> = true;
const renderedE: Types.Equals<Effect.Error<typeof rendered>, SurrealEncodeError> = true;
const renderedR: Types.Equals<Effect.Services<typeof rendered>, never> = true;
// @ts-expect-error a query is a text or a BoundQuery, not any object with a `query` field
render({ query: "SELECT 1", bindings: {} });

// Annotated: an exported value needs a declaration, and a BoundQuery has private fields.
export const proofs: ReadonlyArray<unknown> = [
    mentioned,
    several,
    punctuated,
    bare,
    fromText,
    fromBindings,
    composed,
    appended,
    renderedA,
    renderedE,
    renderedR,
];
