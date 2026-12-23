/**
 * Type tests of the check of an operation's body (`body.ts`, decision 32 as ruled at the first
 * milestone review). Nothing here runs.
 *
 * An operation of `Query.ts` and `Statement.ts` with several forms is given its public type by a
 * type assertion, and its body is checked first: what the compiler infers of its answer, its error and its
 * services must be exactly what the widest of its forms declares. Here a copy of `select`'s body,
 * written the same way, passes the check, and three changed copies are refused: one that fails
 * with an error no signature names, one that needs a service no signature names, and one that
 * answers with something other than the decoder's output.
 */
import { Context, Effect } from "effect";
import type { BoundQuery } from "../../../../sdk/src/BoundQuery.ts";
import type { Exactly } from "../../../../sdk/src/body.ts";
import type { CallFailure, SurrealDecodeError } from "../../../../sdk/src/errors.ts";
import type { Queryable, StatementAnswer } from "../../../../sdk/src/Query.ts";
import { send } from "../../../../sdk/src/Route.ts";
import {
    type AnyStatement,
    type ExecuteBodyFailure,
    executeBody,
    type HookServices,
    type StatementOutput,
} from "../../../../sdk/src/Statement.ts";

/** What a decoder gives inside a body: opaque, as `Query.ts` has it. */
declare const outputId: unique symbol;
interface Output {
    readonly [outputId]: typeof outputId;
}
/** The decoder's services inside a body: opaque, as `Query.ts` has them. */
declare const servicesId: unique symbol;
interface Services {
    readonly [servicesId]: typeof servicesId;
}
type Decoding = CallFailure | SurrealDecodeError;

declare const route: Parameters<typeof send>[0];
declare const decode: (input: unknown) => Effect.Effect<Output, SurrealDecodeError, Services>;

/** A service the program has and no operation declares. */
class Audit extends Context.Service<Audit, { readonly note: (text: string) => void }>()(
    "tests/Audit",
) {}

// The body as it is: it passes.
const select = Effect.fn("select")(function* (what: string) {
    const answer = yield* send(route, "query", [what]);
    return yield* decode(answer);
});
select satisfies Exactly<typeof select, Output, Decoding, Services>;

// A failure no signature names.
const failsUndeclared = Effect.fn("select")(function* (what: string) {
    if (what === "") return yield* Effect.fail(new Error("no target"));
    const answer = yield* send(route, "query", [what]);
    return yield* decode(answer);
});
// @ts-expect-error the body fails with an `Error`, which the declaration does not name
failsUndeclared satisfies Exactly<typeof failsUndeclared, Output, Decoding, Services>;

// A service no signature names.
const needsUndeclared = Effect.fn("select")(function* (what: string) {
    const audit = yield* Audit;
    audit.note(what);
    const answer = yield* send(route, "query", [what]);
    return yield* decode(answer);
});
// @ts-expect-error the body needs `Audit`, which the declaration does not name
needsUndeclared satisfies Exactly<typeof needsUndeclared, Output, Decoding, Services>;

// An answer that is not the decoder's.
const answersOther = Effect.fn("select")(function* (what: string) {
    const answer = yield* send(route, "query", [what]);
    if (answer === null) return 42;
    return yield* decode(answer);
});
// @ts-expect-error the body can answer `42`, which is not what the decoder gave
answersOther satisfies Exactly<typeof answersOther, Output, Decoding, Services>;

// A body that declares a failure it cannot have is refused too: the union is exact.
const neverDecodes = Effect.fn("select")(function* (what: string) {
    return yield* send(route, "query", [what]);
});
// @ts-expect-error the body never fails with `SurrealDecodeError`, which this declaration names
neverDecodes satisfies Exactly<typeof neverDecodes, unknown, Decoding, never>;

// N04: `queryAnswers`, `queryTraced` and `queryStream` have one form each, and take their
// public type from their body with no assertion. A copy of `queryAnswers` whose body fails with
// an error, or needs a service, that its declaration does not name does not compile.
type Answers = Queryable<never>["queryAnswers"];
declare const readAnswers: (answer: unknown) => Effect.Effect<ReadonlyArray<StatementAnswer>>;

const queryAnswers = Effect.fn("queryAnswers")(function* (query: string | BoundQuery) {
    return yield* Effect.flatMap(send(route, "query", [query]), readAnswers);
});
queryAnswers satisfies Answers;

const answersFailing = Effect.fn("queryAnswers")(function* (query: string | BoundQuery) {
    if (query === "") return yield* Effect.fail(new Error("no text"));
    return yield* Effect.flatMap(send(route, "query", [query]), readAnswers);
});
// @ts-expect-error the body fails with an `Error`, which `queryAnswers` does not declare
answersFailing satisfies Answers;

const answersNeeding = Effect.fn("queryAnswers")(function* (query: string | BoundQuery) {
    (yield* Audit).note(String(query));
    return yield* Effect.flatMap(send(route, "query", [query]), readAnswers);
});
// @ts-expect-error the body needs `Audit`, which `queryAnswers` does not declare
answersNeeding satisfies Answers;

// `execute`'s body, as `Statement.ts` has it, passes its check with the exact union.
const execute = executeBody(route);
execute satisfies Exactly<typeof execute, StatementOutput, ExecuteBodyFailure, HookServices>;

// The same body with one tagged failure that no signature names. The hooks' and the classifier's
// failures are opaque inside the body, so this one is a member of its own, and is refused; were
// they `Tagged`, it would be absorbed and this would compile.
const executeStray = Effect.fn("execute")(function* (
    statement: AnyStatement,
    ...args: ReadonlyArray<unknown>
) {
    if (args.length > 8) return yield* Effect.fail({ _tag: "Stray" } as const);
    return yield* executeBody(route)(statement, ...args);
});
// @ts-expect-error the body fails with `{ _tag: "Stray" }`, which the declaration does not name
executeStray satisfies Exactly<
    typeof executeStray,
    StatementOutput,
    ExecuteBodyFailure,
    HookServices
>;
