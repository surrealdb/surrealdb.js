/**
 * Type tests of the spans. Nothing here runs.
 *
 * Every span is named from one list, and nothing a span carries can hold a binding, a record's
 * content or an answer: each field of what `annotate` takes is a name or a count, and none of them
 * accepts an arbitrary value.
 *
 * The spans are not wired into the entry yet, so this file imports them by their path.
 */
import { Effect, type Types } from "effect";
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import {
    annotate,
    type OperationName,
    operation,
    type operationNames,
    type SpanAttributes,
    type SpanName,
    type SpanTarget,
    type spanName,
} from "../../../../sdk/src/telemetry.ts";

/** The fields of a type that accept any value at all. */
type Open<T> = { readonly [K in keyof T]-?: unknown extends T[K] ? K : never }[keyof T];

// No field of what a call may say about itself, and no attribute, accepts an arbitrary value.
const targetClosed: Types.Equals<Open<SpanTarget>, never> = true;
const attributesClosed: Types.Equals<Open<SpanAttributes>, never> = true;

/** True when no element of a tuple appears twice. */
type Distinct<T extends ReadonlyArray<unknown>> = T extends readonly [infer Head, ...infer Rest]
    ? Head extends Rest[number]
        ? false
        : Distinct<Rest>
    : true;
// The list of operations names each once.
const namedOnce: Distinct<typeof operationNames> = true;
// @ts-expect-error the check finds a name written twice
const twiceFound: Distinct<readonly ["query", "select", "query"]> = true;

const selectSpan: Types.Equals<ReturnType<typeof spanName<"select">>, "surrealdb.select"> = true;
const everySpan: Types.Equals<SpanName, `surrealdb.${OperationName}`> = true;

// An operation keeps the channels of its body.
const select = operation("select")(function* (limit: number) {
    yield* annotate({ namespace: Namespace("app"), database: Database("main") });
    return limit;
});
const selected = select(1);
const selectedA: Types.Equals<Effect.Success<typeof selected>, number> = true;
const selectedE: Types.Equals<Effect.Error<typeof selected>, never> = true;
const selectedR: Types.Equals<Effect.Services<typeof selected>, never> = true;

// @ts-expect-error a span is named from the list of operations only
operation("selectAll");
// @ts-expect-error a binding is not something a span may carry
annotate({ bindings: { password: "secret" } });
// @ts-expect-error a target is a table or a record id, not text that could hold anything
annotate({ target: "person:ada" });
// @ts-expect-error a namespace is the branded name, not any string
annotate({ namespace: "app" });
// @ts-expect-error a record's content is not something a span may carry
annotate({ target: undefined, content: { name: "ada" } });

export const proofs = [
    targetClosed,
    attributesClosed,
    namedOnce,
    twiceFound,
    selectSpan,
    everySpan,
    selectedA,
    selectedE,
    selectedR,
    Effect.void,
];
