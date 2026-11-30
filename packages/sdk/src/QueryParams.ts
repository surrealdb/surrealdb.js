/**
 * 2.2.2's `queryParams` (`internal/trace.ts:159`), restored by ruling 18 of the run to completion:
 * the parameters of a `query` or `gql` call, the text and its bindings, and the call's options
 * when it asks for a trace, which only `query` takes. A call with none sends nothing for them, so
 * that it is the same for a server that knows nothing of options.
 *
 * 2.2.2 read the text of a `BoundQuery` it was given; 3.0 renders it, as every operation does
 * (`render`), so a name bound to two values fails with `SurrealEncodeError` and nothing is thrown
 * (decision 25).
 */
import * as Effect from "effect/Effect";
import { type BoundQuery, render } from "./BoundQuery.ts";
import type { SurrealEncodeError } from "./errors.ts";
import type { TraceKind } from "./Trace.ts";

/** The parameters of a `query` or `gql` call of `query`. */
export const queryParams = (
    query: string | BoundQuery,
    method: "query" | "gql",
    options?: { readonly trace?: ReadonlyArray<TraceKind> },
): Effect.Effect<ReadonlyArray<unknown>, SurrealEncodeError> =>
    Effect.map(render(query), (text) => {
        const trace = method === "query" ? options?.trace : undefined;
        return Object.freeze(
            trace !== undefined && trace.length > 0
                ? [text.query, text.bindings, { trace: [...trace] }]
                : [text.query, text.bindings],
        );
    });
