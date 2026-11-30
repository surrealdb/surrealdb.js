/**
 * 2.2.2's `mergeBindings` (`utils/bound-query.ts:11`), restored by ruling 18 of the run to
 * completion. 2.2.2 copied `source` into `target` and threw when a name was in both, even with one
 * value; 3.0 throws nothing (decision 25) and changes no caller's object, so it gives the merged
 * bindings, frozen, or fails with `SurrealEncodeError` naming the first name both hold, as
 * `render` refuses a conflict (`BindingConflict`).
 */
import * as Effect from "effect/Effect";
import type { BindingConflict, Bindings } from "./BoundQuery.ts";
import { SurrealEncodeError } from "./errors.ts";

/** The bindings of `target` and of `source`, or the refusal of a name both hold. */
export const mergeBindings = (
    target: Bindings,
    source: Bindings,
): Effect.Effect<Bindings, SurrealEncodeError> => {
    const merged: Record<string, unknown> = {};
    for (const name of Object.keys(target)) merged[name] = target[name];
    for (const name of Object.keys(source)) {
        if (Object.hasOwn(merged, name)) {
            const cause: BindingConflict = { reason: "binding-conflict", name };
            return Effect.fail(new SurrealEncodeError({ path: `bindings.${name}`, cause }));
        }
        merged[name] = source[name];
    }
    return Effect.succeed(Object.freeze(merged));
};
