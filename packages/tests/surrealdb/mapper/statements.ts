import type { Surreal } from "@surrealdb/effect";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import type { StatementThrown } from "effect-surrealkit/client";
import { sequence } from "effect-surrealkit/statement";
import { olderThan } from "./queries/people/olderThan.surql";

/** The mapped file supplies the free name, result slot and declared THROW. */
export const names = sequence(olderThan).define({
    params: { min: Schema.Int },
    result: Schema.Array(Schema.String),
});

// Compile only. Removing the mapper must also break the positive call.
export function bindings(db: Surreal["Service"]) {
    // @ts-expect-error min is numeric
    db.execute(names, { min: "30" });
    // @ts-expect-error the query needs min
    db.execute(names, {});
    return db.execute(names, { min: 30 });
}

type Assert<T extends true> = T;
type Call = ReturnType<typeof bindings>;
export type Channels = [
    Assert<Types.Equals<Effect.Success<Call>, ReadonlyArray<string>>>,
    Assert<Types.Equals<Effect.Services<Call>, never>>,
    Assert<
        Types.Equals<
            Extract<Effect.Error<Call>, { _tag: "StatementThrown" }>,
            StatementThrown<"negative age">
        >
    >,
];
