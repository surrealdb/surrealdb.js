/**
 * Run-time tests of decoding. The types of a decoder, its failure and its services, and that a
 * decoder cannot be dropped, are proved in `typecheck/client/decoder.ts`. These cover what a type
 * cannot: that a decoder rejects malformed input, that its failure names the statement, that a
 * Standard Schema may answer with a Promise, and that a decoder in the options is always used.
 */
import { describe, expect, test } from "bun:test";
import { Cause, Context, Effect, Exit, Schema, SchemaGetter, type StandardSchema } from "effect";
import { decode, fromOptions, load, type WithoutDecoder } from "../../../../sdk/src/decoder.ts";
import { SurrealDecodeError } from "../../../../sdk/src/errors.ts";

/** A Standard Schema written by hand, as a library other than Effect would supply one. */
const positive = (answer: "sync" | "async"): StandardSchema.StandardSchemaV1<unknown, number> => ({
    "~standard": {
        version: 1,
        vendor: "tests",
        validate: (value) => {
            const result =
                typeof value === "number" && value > 0
                    ? { value }
                    : { issues: [{ message: "not a positive number" }] };
            return answer === "sync" ? result : Promise.resolve(result);
        },
    },
});

const failureOf = <A>(exit: Exit.Exit<A, SurrealDecodeError>): SurrealDecodeError => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error("expected a typed failure");
    return found.value;
};

describe("decision 10: an answer is decoded by an Effect Schema or a Standard Schema", () => {
    test("an Effect Schema decodes, and rejects malformed input naming the statement", async () => {
        const person = Schema.Struct({ name: Schema.String, age: Schema.Number });
        expect(await Effect.runPromise(decode(person, { name: "ada", age: 36 }, 0))).toEqual({
            name: "ada",
            age: 36,
        });
        const exit = await Effect.runPromiseExit(decode(person, { name: "ada" }, 2));
        const error = failureOf(exit);
        expect(error).toBeInstanceOf(SurrealDecodeError);
        expect(error.statement).toBe(2);
        // The cause is the schema's own issue: for a struct, the composite of its fields' issues.
        expect(error.cause).toMatchObject({ _tag: "Composite" });
    });

    test("an Effect Schema transforms: the decoded type, not the wire type", async () => {
        const fromString = Schema.String.pipe(
            Schema.decodeTo(Schema.Number, {
                decode: SchemaGetter.transform((text: string) => Number(text)),
                encode: SchemaGetter.transform((value: number) => String(value)),
            }),
        );
        expect(await Effect.runPromise(decode(fromString, "42", 0))).toBe(42);
    });

    test("the services an Effect Schema needs are the decode's services", async () => {
        class Allowed extends Context.Service<Allowed, ReadonlySet<string>>()("tests/Allowed") {}
        const allowedName = Schema.String.pipe(
            Schema.decodeTo(Schema.String, {
                decode: SchemaGetter.checkEffect((name: string) =>
                    Effect.gen(function* () {
                        const allowed = yield* Allowed;
                        return allowed.has(name) ? undefined : `${name} is not allowed`;
                    }),
                ),
                encode: SchemaGetter.passthrough(),
            }),
        );
        const run = (name: string) =>
            Effect.runPromiseExit(
                decode(allowedName, name, 0).pipe(Effect.provideService(Allowed)(new Set(["ada"]))),
            );
        expect(Exit.isSuccess(await run("ada"))).toBe(true);
        expect(failureOf(await run("eve"))).toBeInstanceOf(SurrealDecodeError);
    });

    for (const answer of ["sync", "async"] as const) {
        test(`a Standard Schema that answers ${answer === "sync" ? "at once" : "with a Promise"} decodes and rejects`, async () => {
            expect(await Effect.runPromise(decode(positive(answer), 3, 0))).toBe(3);
            const error = failureOf(await Effect.runPromiseExit(decode(positive(answer), -1, 1)));
            expect(error.statement).toBe(1);
            expect(error.cause).toEqual([{ message: "not a positive number" }]);
        });
    }

    test("a validator that throws is a defect, not a decode error", async () => {
        const broken: StandardSchema.StandardSchemaV1<unknown, never> = {
            "~standard": {
                version: 1,
                vendor: "tests",
                validate: () => {
                    throw new Error("broken validator");
                },
            },
        };
        const exit = await Effect.runPromiseExit(decode(broken, 1, 0));
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    });

    test("a decoder made ready once decodes many answers", async () => {
        const run = await Effect.runPromise(load(Schema.Number));
        expect(await Effect.runPromise(run(1, 0))).toBe(1);
        expect(await Effect.runPromise(run(2, 1))).toBe(2);
        expect(failureOf(await Effect.runPromiseExit(run("3", 2))).statement).toBe(2);
    });
});

describe("decision 36: a decoder is never dropped", () => {
    test("a decoder in the options is used, whatever the compiler saw", async () => {
        // A widening the compiler allows hides the decoder from the signature: a variable of the
        // options type without a decoder, passed to the form without one. It is still used.
        const full = { bindings: {}, decoder: Schema.Number };
        const widened: { readonly bindings?: object } = full;
        const options: { readonly bindings?: object } & WithoutDecoder = widened;
        const run = await Effect.runPromise(fromOptions(options));
        const exit = await Effect.runPromiseExit(run("not a number", 0));
        expect(failureOf(exit)).toBeInstanceOf(SurrealDecodeError);
    });

    test("without a decoder the answer is kept as it is", async () => {
        const run = await Effect.runPromise(fromOptions(undefined));
        const answer = { anything: [1, "two"] };
        expect(await Effect.runPromise(run(answer, 0))).toBe(answer);
    });
});
