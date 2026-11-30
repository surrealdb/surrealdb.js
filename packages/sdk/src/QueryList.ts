/**
 * The list form of `query` (ruling 11 of the second review): 2.2.2's `query([...])`
 * (`api/queryable.ts:145`, `internal/compose-queries.ts`), which runs several queries in one
 * request, as if their statements had been written one after another.
 *
 * It is a batch, not a transaction: the statements are not atomic, and a failing one does not stop
 * those after it. Results are per statement, not per input: a text of three statements takes
 * three places. 3.0 has no builders (decision 9), so an input is a text or a `BoundQuery`.
 *
 * As in 2.2.2, each input ends on a line of its own followed by `;`, so that an input that ends in
 * a line comment cannot swallow the next, and an empty input, which would take no place and move
 * every result after it, is refused with `SurrealEncodeError`; nothing is sent. A parameter that
 * two inputs bind to different values is refused as every query's is (`render`), since one would
 * read the other's value. 2.2.2 refused a name bound twice even to one value; 3.0 sends it, since
 * then neither reads a value it was not given, and the values a `surql` template interpolates are
 * named when the whole is rendered, so they never meet.
 *
 * Internal but for `QueryInput`, which the entry exports.
 */
import * as Effect from "effect/Effect";
import { BoundQuery, render } from "./BoundQuery.ts";
import { SurrealEncodeError } from "./errors.ts";

/** What `query` runs: a text, a `BoundQuery`, or a list of them, run as one request. */
export type QueryInput = string | BoundQuery | ReadonlyArray<string | BoundQuery>;

/** Why one input of a list was refused, as `SurrealEncodeError`'s `cause`. */
export interface QueryListRefusal {
    readonly reason: "empty-query";
}

/** What separates two inputs, as 2.2.2's `SEPARATOR`. */
const SEPARATOR = "\n;\n";

const refused = (index: number, cause: QueryListRefusal) =>
    Effect.fail(new SurrealEncodeError({ path: `queries.${index}`, cause }));

/** The one query a list stands for, or the input itself. */
export const composed = (
    input: QueryInput,
): Effect.Effect<string | BoundQuery, SurrealEncodeError> => {
    if (typeof input === "string" || input instanceof BoundQuery) return Effect.succeed(input);
    return Effect.gen(function* () {
        let whole: BoundQuery = new BoundQuery("");
        for (const [index, part] of input.entries()) {
            // Its text as `render` gives it: a binding conflict inside one input is refused here.
            const text = yield* render(part);
            if (text.query.trim() === "") return yield* refused(index, { reason: "empty-query" });
            whole = whole.append(index === 0 ? "" : SEPARATOR).append(part);
        }
        return whole;
    });
};
