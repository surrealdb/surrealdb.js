/**
 * Decoding an answer: one abstraction over an Effect Schema and any Standard Schema.
 *
 * An answer is `unknown` until a decoder has run (decision 10). A decoder is either an Effect
 * Schema, whose decoding services go into the requirements of the operation that uses it, or a
 * Standard Schema, which needs none. Either way its failure is a `SurrealDecodeError`, which says
 * which statement's answer did not fit.
 *
 * An Effect Schema is not a Standard Schema and cannot decode by itself: decoding with one needs
 * `effect/SchemaParser`, one of Effect's schema modules. The core entry loads no schema module,
 * so this file loads that one by a dynamic import, the first time it is given an Effect Schema.
 * By then the application has loaded Effect's schema modules itself, to build the schema, and a
 * program that never uses an Effect Schema never loads them. This is the one exemption from the
 * rule that the core loads no schema module, and `bun run v3:imports` allows it here only.
 *
 * A decoder is never dropped (decision 36). The types do most of it: the form of a call with a
 * decoder is declared first, and the form without one takes `WithoutDecoder`, so an options object
 * that holds a decoder never matches the form without one. A decoder that reaches an operation at
 * run time is always used, whatever form the compiler chose: `fromOptions` reads it.
 */
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as StandardSchema from "effect/StandardSchema";
import { SurrealDecodeError } from "./errors.ts";

// ---------------------------------------------------------------------------------------------
// The types of a decoder
// ---------------------------------------------------------------------------------------------

/**
 * What can decode an answer: an Effect Schema whose decoding services are known, or any Standard
 * Schema.
 *
 * The bound uses no `any`. A schema that can only encode has `unknown` for its decoding services,
 * and `unknown` is not assignable to `NonNullable<unknown>`, so such a schema is rejected and
 * `unknown` cannot reach the requirements of an operation.
 */
export type AnyDecoder =
    | Schema.ConstraintDecoder<unknown, NonNullable<unknown>>
    | StandardSchema.StandardSchemaV1<unknown, unknown>;

/**
 * The type a decoder decodes to. A value that is both a Standard Schema and an Effect Schema is
 * run as a Standard Schema, since `~standard` is what `load` reads first, so it is typed as one:
 * one precedence for the type and the run.
 */
export type Decoded<D> = D extends StandardSchema.StandardSchemaV1<unknown, infer A>
    ? A
    : D extends Schema.ConstraintDecoder<infer A, infer _RD>
      ? A
      : never;

/**
 * The services a decoder needs. A Standard Schema needs none, a value that is both kinds
 * included: it is run as a Standard Schema.
 */
export type DecoderServices<D> = D extends StandardSchema.StandardSchemaV1<unknown, unknown>
    ? never
    : D extends Schema.ConstraintDecoder<infer _A, infer RD>
      ? RD
      : never;

/** The options of the form of a call that takes a decoder. */
export interface WithDecoder<D extends AnyDecoder> {
    readonly decoder: D;
}

/**
 * Marks the options of the form of a call that takes no decoder, so that an object that holds one
 * cannot match that form by accident, whether it is written inline or held in a variable.
 */
export interface WithoutDecoder {
    readonly decoder?: never;
}

/**
 * A decoder made ready to run: it takes the answer of one statement and the statement's index,
 * and gives the decoded value, a `SurrealDecodeError` that names the statement, and needs the
 * decoder's services.
 */
export type Decode<A, R> = (
    input: unknown,
    statement: number,
) => Effect.Effect<A, SurrealDecodeError, R>;

// ---------------------------------------------------------------------------------------------
// Making a decoder ready
// ---------------------------------------------------------------------------------------------

/**
 * True for a Standard Schema. The specification makes `~standard` the mark of one, and an Effect
 * Schema does not carry it.
 */
const isStandardSchema = (
    decoder: AnyDecoder,
): decoder is StandardSchema.StandardSchemaV1<unknown, unknown> => "~standard" in decoder;

/**
 * A Standard Schema, ready to run. `validate` may answer at once or later; an answer that comes
 * later is awaited inside the Effect, so nothing is left detached. A validator that throws is a defect of
 * the validator, not a decode error, and stays a defect.
 */
const fromStandardSchema =
    <A>(schema: StandardSchema.StandardSchemaV1<unknown, A>): Decode<A, never> =>
    (input, statement) =>
        Effect.flatMap(
            Effect.sync(() => schema["~standard"].validate(input)),
            (pending) =>
                Effect.flatMap(
                    // A result has `value` or `issues`; an answer that is still pending has neither.
                    "value" in pending || "issues" in pending
                        ? Effect.succeed(pending)
                        : Effect.promise(() => pending),
                    (result) =>
                        result.issues === undefined
                            ? Effect.succeed(result.value)
                            : Effect.fail(
                                  new SurrealDecodeError({ statement, cause: result.issues }),
                              ),
                ),
        );

/**
 * An Effect Schema, ready to run. The parser is loaded here, by the one dynamic import of the
 * core, the first time an operation is given an Effect Schema; the module system holds it after
 * that. The schema's decoding services stay in the requirements, and its issue is the cause of
 * the decode error.
 */
const fromEffectSchema = <A, R>(
    schema: Schema.ConstraintDecoder<A, R>,
): Effect.Effect<Decode<A, R>> =>
    Effect.map(
        Effect.promise(() => import("effect/SchemaParser")),
        (parser) => {
            const run = parser.decodeUnknownEffect(schema);
            return (input: unknown, statement: number) =>
                Effect.mapError(
                    run(input),
                    (issue) => new SurrealDecodeError({ statement, cause: issue }),
                );
        },
    );

/**
 * Makes a decoder ready to run. An operation calls this once, before it decodes any answer, so a
 * stream of rows loads the parser once and decodes each row with the same function.
 *
 * Making a decoder ready cannot fail. If the parser cannot be loaded, the installation is broken,
 * and that is a defect.
 */
export const load = <D extends AnyDecoder>(
    decoder: D,
): Effect.Effect<Decode<Decoded<D>, DecoderServices<D>>> =>
    // Type assertion, at a boundary: `Decoded<D>` and `DecoderServices<D>` are conditional types of a type parameter,
    // which the compiler cannot reduce inside this function. Each branch is typed by the schema it
    // was given, and the two conditional types read the same two branches. The negative and
    // equality tests in `packages/tests/surrealdb/typecheck/client/decoder.ts` hold them together.
    (isStandardSchema(decoder)
        ? Effect.succeed(fromStandardSchema(decoder))
        : fromEffectSchema(decoder)) as Effect.Effect<Decode<Decoded<D>, DecoderServices<D>>>; // type assertion: see the comment above

/** Decodes one answer with a decoder. For an operation that decodes a single value. */
export const decode = <D extends AnyDecoder>(
    decoder: D,
    input: unknown,
    statement: number,
): Effect.Effect<Decoded<D>, SurrealDecodeError, DecoderServices<D>> =>
    Effect.flatMap(load(decoder), (run) => run(input, statement));

/** The decoder that keeps an answer as it is: `unknown`. */
const keep: Decode<unknown, never> = (input) => Effect.succeed(input);

/**
 * The decoder an operation runs, read from its options at run time.
 *
 * The public signature of an operation says which form the caller used. The implementation of
 * both forms is one function, and it cannot tell the forms apart, so it reads the options: a
 * decoder that is present is used, and an answer is kept as `unknown` only when there is none. So
 * a decoder that reaches an operation is never ignored, even one that a widening hid from the
 * compiler.
 *
 * The two forms mirror an operation's: the form with a decoder first, and the form without one
 * taking `WithoutDecoder`, so the form without one adds nothing to the requirements.
 *
 * **Stops at:** a decoder hidden by a widening is used, but its services were hidden with it. A
 * Standard Schema needs none. An Effect Schema that needs a service the program does not provide
 * fails for want of it, as any missing service does.
 */
export function fromOptions<D extends AnyDecoder>(
    options: WithDecoder<D>,
): Effect.Effect<Decode<Decoded<D>, DecoderServices<D>>>;
export function fromOptions(options?: WithoutDecoder): Effect.Effect<Decode<unknown, never>>;
export function fromOptions(options?: {
    readonly decoder?: AnyDecoder | undefined;
}): Effect.Effect<Decode<unknown, NonNullable<unknown>>> {
    return options?.decoder === undefined ? Effect.succeed(keep) : load(options.decoder);
}
