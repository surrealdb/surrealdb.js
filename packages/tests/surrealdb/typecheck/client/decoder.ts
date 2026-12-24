/**
 * Type tests of decoding (decisions 10 and 36). Nothing here runs.
 *
 * An answer is `unknown` until a decoder runs. A decoder's type, failure and services reach the
 * operation that uses it. A schema that can only encode is refused. And an options object that
 * holds a decoder never matches the form of a call that takes none, so a decoder cannot be
 * dropped without an error.
 *
 * The decoder is not wired into the entry yet, so this file imports it by its path.
 */
import { Context, type Effect, Schema, type StandardSchema, type Types } from "effect";
import {
    type AnyDecoder,
    type Decode,
    type Decoded,
    type DecoderServices,
    decode,
    fromOptions,
    load,
    type WithDecoder,
    type WithoutDecoder,
} from "../../../../sdk/src/decoder.ts";
import type { SurrealDecodeError } from "../../../../sdk/src/errors.ts";

// A service that a schema needs to decode, as a schema that looks a value up would.
class Lookup extends Context.Service<Lookup, { readonly known: (name: string) => boolean }>()(
    "tests/Lookup",
) {}
declare const withServices: Schema.Codec<number, string, Lookup>;
declare const standard: StandardSchema.StandardSchemaV1<unknown, { readonly id: string }>;
/** A schema that can only encode: its decoding services are not known. */
declare const encodeOnly: Schema.ConstraintCodec<string, string, unknown, never>;

// ---------------------------------------------------------------------------------------------
// The type of an answer and the services of a decoder
// ---------------------------------------------------------------------------------------------

const decodedString: Types.Equals<Decoded<typeof Schema.String>, string> = true;
const decodedStandard: Types.Equals<Decoded<typeof standard>, { readonly id: string }> = true;
const decodedWithServices: Types.Equals<Decoded<typeof withServices>, number> = true;
const noServices: Types.Equals<DecoderServices<typeof Schema.String>, never> = true;
const standardNoServices: Types.Equals<DecoderServices<typeof standard>, never> = true;
const services: Types.Equals<DecoderServices<typeof withServices>, Lookup> = true;

// Every Effect Schema with known services and every Standard Schema is a decoder.
const schemaIsDecoder: AnyDecoder = Schema.Struct({ name: Schema.String });
const standardIsDecoder: AnyDecoder = standard;
const servicesAreDecoder: AnyDecoder = withServices;

// @ts-expect-error a schema that can only encode has unknown decoding services, and is refused
const encodeOnlyRefused: AnyDecoder = encodeOnly;
// @ts-expect-error a plain function is not a decoder: there is no unchecked `select<T>()`
const functionRefused: AnyDecoder = (input: unknown) => input;
// @ts-expect-error a plain object is not a decoder
const objectRefused: AnyDecoder = { decode: (input: unknown) => input };

// ---------------------------------------------------------------------------------------------
// The channels of a decode
// ---------------------------------------------------------------------------------------------

const decoded = decode(withServices, "1", 0);
const decodedA: Types.Equals<Effect.Success<typeof decoded>, number> = true;
const decodedE: Types.Equals<Effect.Error<typeof decoded>, SurrealDecodeError> = true;
const decodedR: Types.Equals<Effect.Services<typeof decoded>, Lookup> = true;

const decodedByStandard = decode(standard, {}, 0);
const standardA: Types.Equals<
    Effect.Success<typeof decodedByStandard>,
    { readonly id: string }
> = true;
const standardR: Types.Equals<Effect.Services<typeof decodedByStandard>, never> = true;

// Making a decoder ready cannot fail and needs nothing: its services are the decode's.
const loaded = load(withServices);
const loadedA: Types.Equals<Effect.Success<typeof loaded>, Decode<number, Lookup>> = true;
const loadedE: Types.Equals<Effect.Error<typeof loaded>, never> = true;
const loadedR: Types.Equals<Effect.Services<typeof loaded>, never> = true;

// @ts-expect-error decode refuses a schema that can only encode
decode(encodeOnly, "x", 0);
// @ts-expect-error decode refuses a value that is not a decoder
decode({ parse: (input: unknown) => input }, "x", 0);

// Read from the options, a decoder keeps its type and its services. Without one, the answer is
// `unknown` and nothing is required.
const read = fromOptions({ decoder: withServices });
const readR: Types.Equals<Effect.Success<typeof read>, Decode<number, Lookup>> = true;
const readNone = fromOptions(undefined);
const readNoneA: Types.Equals<Effect.Success<typeof readNone>, Decode<unknown, never>> = true;
// @ts-expect-error options that hold an encode-only schema match neither form of `fromOptions`
fromOptions({ decoder: encodeOnly });

// ---------------------------------------------------------------------------------------------
// A decoder is never dropped (decision 36)
// ---------------------------------------------------------------------------------------------

/** The shape every operation with two forms has: the form with the decoder first. */
interface Options {
    readonly bindings?: { readonly [name: string]: unknown };
}
declare const query: {
    <D extends AnyDecoder>(
        text: string,
        options: Options & WithDecoder<D>,
    ): Effect.Effect<Decoded<D>, SurrealDecodeError, DecoderServices<D>>;
    (text: string, options?: Options & WithoutDecoder): Effect.Effect<unknown>;
};

// Written inline, the decoder picks the form with the decoder, and its channels come along.
const inline = query("SELECT 1", { decoder: withServices });
const inlineA: Types.Equals<Effect.Success<typeof inline>, number> = true;
const inlineE: Types.Equals<Effect.Error<typeof inline>, SurrealDecodeError> = true;
const inlineR: Types.Equals<Effect.Services<typeof inline>, Lookup> = true;

// Held in a variable, it still picks the form with the decoder.
const held = { bindings: { id: 1 }, decoder: withServices };
const fromVariable = query("SELECT 1", held);
const fromVariableR: Types.Equals<Effect.Services<typeof fromVariable>, Lookup> = true;

// Spread from another object, it still picks the form with the decoder.
const spread = query("SELECT 1", { ...held, bindings: {} });
const spreadE: Types.Equals<Effect.Error<typeof spread>, SurrealDecodeError> = true;

// Without a decoder the answer is `unknown`, and nothing is added to E or R.
const raw = query("SELECT 1");
const rawA: Types.Equals<Effect.Success<typeof raw>, unknown> = true;
const rawE: Types.Equals<Effect.Error<typeof raw>, never> = true;

declare const withoutDecoder: Options & WithoutDecoder;
// @ts-expect-error the options of the form without a decoder say that they hold none
const smuggled: Options & WithoutDecoder = { decoder: withServices };
// @ts-expect-error an options object that holds an encode-only schema matches neither form
query("SELECT 1", { decoder: encodeOnly });
// @ts-expect-error a decoder that is not a decoder matches neither form, so it is not dropped
query("SELECT 1", { decoder: (input: unknown) => input });
// @ts-expect-error the form without a decoder gives `unknown`, not the decoder's type
const notNarrowed: Effect.Effect<number, never, never> = query("SELECT 1", withoutDecoder);

export const proofs = [
    decodedString,
    decodedStandard,
    decodedWithServices,
    noServices,
    standardNoServices,
    services,
    schemaIsDecoder,
    standardIsDecoder,
    servicesAreDecoder,
    encodeOnlyRefused,
    functionRefused,
    objectRefused,
    decodedA,
    decodedE,
    decodedR,
    standardA,
    standardR,
    loadedA,
    loadedE,
    loadedR,
    readR,
    readNoneA,
    inlineA,
    inlineE,
    inlineR,
    fromVariableR,
    spreadE,
    rawA,
    rawE,
    smuggled,
    notNarrowed,
];

// ---------------------------------------------------------------------------------------------
// One precedence for a decoder of both kinds (F13)
// ---------------------------------------------------------------------------------------------

// A value that is an Effect Schema of `string` and a Standard Schema of `number`: `load` reads
// `~standard` first and runs it as the Standard Schema, so it is typed as the Standard Schema.
declare const bothKinds: typeof Schema.String & StandardSchema.StandardSchemaV1<unknown, number>;
export const bothKindsDecoded: Types.Equals<Decoded<typeof bothKinds>, number> = true;
export const bothKindsNeedsNothing: Types.Equals<DecoderServices<typeof bothKinds>, never> = true;
declare const bothKindsAnswer: Decoded<typeof bothKinds>;
// @ts-expect-error a decoder of both kinds is run as its Standard Schema, which gives a number
export const bothKindsAsString: string = bothKindsAnswer;

// Effect's own Standard Schema of a schema decodes to the schema's type and needs nothing.
const standardOfNumber = Schema.toStandardSchemaV1(Schema.Number);
export const standardOfSchema: Types.Equals<Decoded<typeof standardOfNumber>, number> = true;
export const standardOfSchemaNeedsNothing: Types.Equals<
    DecoderServices<typeof standardOfNumber>,
    never
> = true;
