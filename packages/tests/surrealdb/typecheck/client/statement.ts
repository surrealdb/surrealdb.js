/**
 * The typed statement against the real declarations of `surrealdb` (decision 11). Nothing
 * here runs. The examples and the mistakes are those of `v3/target`, and
 * `statement-portable.ts` is a producer that imports nothing from Effect.
 */

import {
    type CallFailure,
    type Capability,
    type Connection,
    err,
    inTransactionScope,
    isTransactionHandle,
    ok,
    type ServerFailure,
    statement,
    statementTarget,
} from "@surrealdb/effect";
import { Context, Data, Effect, type Types } from "effect";

declare const db: Connection;

// The typed statement (decision 11). A producer with no Effect dependency returns plain
//     records; one that uses Effect returns effects. Both hand the SDK the same kind of value, and
//     `execute` gives exact channels at the call.
const personName = statement({
    text: "SELECT VALUE name FROM ONLY type::record('person', $id)",
    bind: (id: string) => ok({ id }),
    decode: ([name]) => (typeof name === "string" ? ok(name) : err({ _tag: "NotAName" as const })),
    classify: false,
});

class Locale extends Context.Service<Locale, { readonly language: string }>()("example/Locale") {}
class Denied extends Data.TaggedError("Denied")<{ readonly reason: string }> {}
class BadRow extends Data.TaggedError("BadRow")<{ readonly row: unknown }> {}

const greeting = statement({
    text: "SELECT VALUE name FROM ONLY type::record('person', $id)",
    bind: (input: { readonly id: string; readonly polite?: boolean }) => ok({ id: input.id }),
    decode: ([name]) =>
        Effect.gen(function* () {
            const locale = yield* Locale;
            if (typeof name !== "string") return yield* new BadRow({ row: name });
            return locale.language === "fr" ? `Bonjour ${name}` : `Hello ${name}`;
        }),
    // A server error the producer knows becomes its own; every other one is kept as it is.
    classify: (error: ServerFailure) =>
        error._tag === "SurrealNotAllowedError" ? new Denied({ reason: error.message }) : error,
});

const portable = db.execute(personName, "ada");
const withServices = db.execute(greeting, { id: "ada" });
const inTransaction = db.withTransaction((tx) => tx.execute(personName, "ada"));
// A boundary that handles the producer's errors, by tag, and provides its service.
const handled = withServices.pipe(
    Effect.catchTag("Denied", () => Effect.succeed("not allowed")),
    Effect.catchTag("BadRow", () => Effect.succeed("unreadable")),
    Effect.provideService(Locale)({ language: "en" }),
);

type NotServer = Exclude<CallFailure, ServerFailure>;
export const exactStatements: {
    readonly portableAnswer: Types.Equals<Effect.Success<typeof portable>, string>;
    readonly portableFails: Types.Equals<
        Effect.Error<typeof portable>,
        NotServer | { _tag: "NotAName" } | ServerFailure
    >;
    readonly portableNeeds: Types.Equals<Effect.Services<typeof portable>, never>;
    readonly withServicesAnswer: Types.Equals<Effect.Success<typeof withServices>, string>;
    readonly withServicesFails: Types.Equals<
        Effect.Error<typeof withServices>,
        | NotServer
        | BadRow
        | Denied
        | Exclude<ServerFailure, { readonly _tag: "SurrealNotAllowedError" }>
    >;
    readonly withServicesNeeds: Types.Equals<Effect.Services<typeof withServices>, Locale>;
    readonly inTransactionNeeds: Types.Equals<
        Effect.Services<typeof inTransaction>,
        Capability.Transactions
    >;
    readonly handledFails: Types.Equals<
        Effect.Error<typeof handled>,
        NotServer | Exclude<ServerFailure, { readonly _tag: "SurrealNotAllowedError" }>
    >;
    readonly handledNeeds: Types.Equals<Effect.Services<typeof handled>, never>;
} = {
    portableAnswer: true,
    portableFails: true,
    portableNeeds: true,
    withServicesAnswer: true,
    withServicesFails: true,
    withServicesNeeds: true,
    inTransactionNeeds: true,
    handledFails: true,
    handledNeeds: true,
};

// ---- A typed statement is run with its own arguments, and its declared errors stay (decision 11).

const byInput = statement({
    text: "SELECT * FROM ONLY type::record('person', $id)",
    bind: (input: { readonly id: string }) => ok({ id: input.id }),
    decode: ([row]) => ok(row),
    classify: false,
});
const guarded = statement({
    text: "SELECT VALUE name FROM ONLY $id",
    bind: (id: string) => ok({ id }),
    decode: ([name]) => Effect.map(Locale, () => String(name)),
    classify: (error) =>
        error._tag === "SurrealNotAllowedError" ? new Denied({ reason: error.message }) : error,
});

// @ts-expect-error a statement is run with the arguments its `bind` takes: one is missing
export const missingBinding = db.execute(personName);

// @ts-expect-error a binding of the wrong type does not compile
export const mistypedBinding = db.execute(personName, 9);

// @ts-expect-error an argument the statement does not take does not compile
export const extraBinding = db.execute(personName, "ada", "grace");

// @ts-expect-error a binding the statement requires cannot be left out of its input
export const missingField = db.execute(byInput, {});

// @ts-expect-error nor given with the wrong type
export const mistypedField = db.execute(byInput, { id: 9 });

// @ts-expect-error a declared error cannot be dropped at a boundary that does not allow it
export const unhandledDeclared: Effect.Effect<string, CallFailure, Locale> = db.execute(
    guarded,
    "ada",
);

// @ts-expect-error nor can the service a hook needs
export const unprovidedHook: Effect.Effect<string, CallFailure | Denied> = db.execute(
    guarded,
    "ada",
);

// @ts-expect-error the answer is what `decode` gives, not a type the caller chose
export const chosenAnswer: Effect.Effect<number, unknown, never> = db.execute(personName, "ada");

export const untaggedError = statement({
    text: "RETURN 1",
    bind: () => ok({}),
    // @ts-expect-error a hook's error is a tagged value, not free text
    decode: () => err("failed"),
    classify: false,
});

declare const unknownNeeds: Effect.Effect<string, Denied, unknown>;
export const unknownHook = statement({
    text: "RETURN 1",
    bind: () => ok({}),
    // @ts-expect-error a hook's services are known: `unknown` cannot reach the requirements
    decode: () => unknownNeeds,
    classify: false,
});

// @ts-expect-error a statement of another version of the protocol is not this one
export const otherVersion = db.execute({ ...personName, "~surrealdb/statement": 2 }, "ada");

/** Hook observations cannot supply a handle, a transaction lease or proof of a commit. */
export const targetShape: Types.Equals<
    typeof statementTarget,
    Effect.Effect<"session" | "transaction" | "unknown">
> = true;
// @ts-expect-error a session call can also run inside a transaction body
export const guaranteedTransaction: Effect.Effect<"transaction"> = statementTarget;

export const scopeShape: Types.Equals<typeof inTransactionScope, Effect.Effect<boolean>> = true;
// @ts-expect-error seeing the context cannot provide an execution handle
export const observationIsNotAnExecutor: Effect.Effect<Pick<Connection, "execute">> =
    inTransactionScope;

declare const candidate: unknown;
if (isTransactionHandle(candidate)) {
    // @ts-expect-error a runtime identity check cannot supply a transaction region
    candidate.execute(personName, "ada");
}
