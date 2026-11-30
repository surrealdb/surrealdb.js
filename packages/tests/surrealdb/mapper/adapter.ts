/**
 * The adapter from an `effect-surrealkit` statement to the SDK's typed statement, protocol 1
 * (decision 11). `effect-surrealkit`'s statements are its own type, not the SDK's protocol, so a
 * `.surql` module it renders reaches `execute` through this.
 *
 * What maps: `sql` is the text; `params`, one codec per binding, make `bind`, which encodes each
 * argument through its codec; `slots`, `valueSlot` and `result` make `decode`, which checks the
 * answer has `slots` results, that every one but the value's is NONE, and decodes the value's.
 *
 * What protocol 1 has no field for, the adapter keeps here: which result is the value
 * (`valueSlot`) and that the others are NONE are checked by `decode`, the text's own rule. A
 * declared `THROW` can become a typed error only through `classify`, which sees a server failure
 * and not the value thrown: so a thrown failure of a statement that declares `throws` becomes
 * `SurqlThrown` with the messages it declares, and which one it was is not told, since a server's
 * message is not read for meaning. `transactional`, `writes`, `nonEmpty`, `tables` and the other
 * facts have no counterpart: `execute` does not read them.
 */

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Codec, Input, Statement as KitStatement, Params } from "effect-surrealkit/statement";
import { type Bindings, type ServerFailure, type Statement, statement } from "surrealdb";

/** An argument its binding's codec refused. Nothing was sent. */
export class SurqlBindError extends Data.TaggedError("SurqlBindError")<{
    readonly binding: string;
    readonly cause: Schema.SchemaError;
}> {}

/**
 * An answer that is not the one the text gives: another number of results, a result other than
 * the value's that is not NONE, or a value its codec refused.
 */
export class SurqlDecodeError extends Data.TaggedError("SurqlDecodeError")<{
    readonly slot: number;
    readonly cause: Schema.SchemaError | undefined;
}> {}

/** A `THROW` the text declares: one of `declared`, though the server's failure cannot say which. */
export interface SurqlThrown<T extends string> {
    readonly _tag: "SurqlThrown";
    readonly declared: ReadonlyArray<T>;
    readonly cause: ServerFailure;
}

/** The arguments of a statement: its input, as `effect-surrealkit` types it. */
export type SurqlArgs<P extends Params> = readonly [input: Input<P>];

/** The SDK's statement for an `effect-surrealkit` statement. */
export type SurqlStatement<P extends Params, R extends Codec, T extends string> = Statement<
    SurqlArgs<P>,
    Effect.Effect<Bindings, SurqlBindError>,
    Effect.Effect<R["Type"], SurqlDecodeError>,
    (error: ServerFailure) => SurqlThrown<T> | ServerFailure
>;

/** Encodes each argument through its binding's codec, in the order of `params`. */
const bindWith =
    <P extends Params>(params: P) =>
    (input: Input<P>): Effect.Effect<Bindings, SurqlBindError> => {
        // `Input<P>` is a mapped type of `P`'s names; read by name it is a record of them.
        const values: { readonly [name: string]: unknown } = input;
        return Effect.map(
            Effect.forEach(Object.entries(params), ([binding, codec]) =>
                Effect.map(
                    Effect.mapError(
                        Schema.encodeUnknownEffect(codec)(values[binding]),
                        (cause) => new SurqlBindError({ binding, cause }),
                    ),
                    (value) => [binding, value] as const,
                ),
            ),
            (entries): Bindings => Object.fromEntries(entries),
        );
    };

/** Checks the answer has the text's results, and decodes the value's. */
const decodeWith =
    <R extends Codec>(kit: {
        readonly slots: number;
        readonly valueSlot: number;
        readonly result: R;
    }) =>
    (results: ReadonlyArray<unknown>): Effect.Effect<R["Type"], SurqlDecodeError> => {
        if (results.length !== kit.slots) {
            return Effect.fail(new SurqlDecodeError({ slot: results.length, cause: undefined }));
        }
        const stray = results.findIndex(
            (result, index) => index !== kit.valueSlot - 1 && result !== undefined,
        );
        if (stray !== -1)
            return Effect.fail(new SurqlDecodeError({ slot: stray + 1, cause: undefined }));
        return Effect.mapError(
            Schema.decodeUnknownEffect(kit.result)(results[kit.valueSlot - 1]),
            (cause) => new SurqlDecodeError({ slot: kit.valueSlot, cause }),
        );
    };

/** The SDK's statement for an `effect-surrealkit` statement. */
export const fromSurrealkit = <
    P extends Params,
    R extends Codec,
    T extends string,
    U extends string,
>(
    kit: KitStatement<P, R, T, U>,
): SurqlStatement<P, R, T> =>
    statement({
        text: kit.sql,
        bind: bindWith(kit.params),
        decode: decodeWith(kit),
        classify: (error: ServerFailure): SurqlThrown<T> | ServerFailure =>
            error._tag === "SurrealThrownError" && kit.throws.length > 0
                ? { _tag: "SurqlThrown", declared: kit.throws, cause: error }
                : error,
    });
