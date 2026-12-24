/**
 * The typed statement: the seam that query builders and generated `.surql` modules hand the SDK
 * (decision 11).
 *
 * A statement is a plain value. Its hooks may return a plain `{ ok, value }` or `{ ok, error }`
 * record, or an `Effect`, so a producer with no Effect dependency writes one with a type-only
 * import of this file, or with none: the interface is structural, and its version is the string
 * key `"~surrealdb/statement"`. `execute` on a session or a transaction runs it: it binds, checks
 * the bindings against the wire, sends once, decodes the whole answer and classifies a server
 * failure.
 *
 * The types prove: the arguments are those `bind` takes, so one missing or of the wrong type does
 * not compile; the success is what `decode` gives; the error is the transport's failures, the
 * hooks' errors and what `classify` gives in place of the server's, so a declared error left
 * unhandled at a boundary that does not allow it does not compile; and the requirements are the
 * session's or the transaction's and the hooks', none of them `unknown`. They do not prove that
 * the text has as many statements as `decode` reads, that each binding the text names is given,
 * or that `decode` rejects what does not fit (`decoder-runs` in `v3/TYPES.md`).
 *
 * Nothing here needs a content mapper or TypeScript 7.1: these are ordinary declarations, and a
 * consumer on TypeScript 5.9 compiles against them.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { type Bindings, render } from "./BoundQuery.ts";
import type { Exactly } from "./body.ts";
import type { CallFailure, ServerFailure } from "./errors.ts";
import { isServerFailure, type Route, resultsOf, send } from "./Route.ts";
import { operation } from "./telemetry.ts";

/** An error a hook gives: a tagged value. */
export interface Tagged {
    readonly _tag: string;
}

/** A hook's success, as a plain record. */
export interface Ok<out A> {
    readonly ok: true;
    readonly value: A;
}

/** A hook's failure, as a plain record. */
export interface Err<out E extends Tagged> {
    readonly ok: false;
    readonly error: E;
}

/**
 * What a hook returns: a plain record, or an `Effect` whose error is tagged and whose services are
 * known. `NonNullable<unknown>` admits every service and `never`, and not `unknown`.
 */
export type Work<A> = Ok<A> | Err<Tagged> | Effect.Effect<A, Tagged, NonNullable<unknown>>;

/** What `classify` is: `false` to leave server errors as they are, or a total function of them. */
export type Classifier = false | ((error: ServerFailure) => Tagged);

/**
 * A typed statement. `"~surrealdb/statement": 1` is the version of the protocol: a later version
 * is a new value of the key, which this declaration does not accept.
 */
export interface Statement<
    Args extends ReadonlyArray<unknown>,
    B extends Work<Bindings>,
    O extends Work<unknown>,
    F extends Classifier,
> {
    readonly "~surrealdb/statement": 1;
    /** The SurrealQL text. The SDK does not parse it. */
    readonly text: string;
    /** The bindings for these arguments. */
    readonly bind: (...args: Args) => B;
    /** The result, from the answer of every statement of the text, in order. */
    readonly decode: (results: ReadonlyArray<unknown>) => O;
    /** What a server failure becomes, or `false` to keep it. Transport failures do not reach it. */
    readonly classify: F;
}

/** What a hook's work gives. */
export type ValueOf<W> = W extends Ok<infer A>
    ? A
    : W extends Err<Tagged>
      ? never
      : W extends Effect.Effect<infer A, infer _E, infer _R>
        ? A
        : never;

/** What a hook's work fails with. */
export type FailureOf<W> = W extends Err<infer E>
    ? E
    : W extends Ok<unknown>
      ? never
      : W extends Effect.Effect<infer _A, infer E, infer _R>
        ? E
        : never;

/** What a hook's work needs. A plain record needs nothing. */
export type NeedsOf<W> = W extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;

/** What the server's failures become: the classifier's errors, or the server's own. */
export type Reported<F> = F extends (error: ServerFailure) => infer E ? E : ServerFailure;

/** What `execute` fails with: the transport's failures, the hooks' and the classified server's. */
export type ExecuteFailure<B, O, F> =
    | Exclude<CallFailure, ServerFailure>
    | FailureOf<B>
    | FailureOf<O>
    | Reported<F>;

/**
 * Runs a statement. `R` is what every call of the session or transaction needs. The arguments
 * are inferred from the statement and checked here, not inferred from what is passed.
 */
export type Execute<R> = <
    Args extends ReadonlyArray<unknown>,
    B extends Work<Bindings>,
    O extends Work<unknown>,
    F extends Classifier,
>(
    statement: Statement<Args, B, O, F>,
    ...args: NoInfer<Args>
) => Effect.Effect<ValueOf<O>, ExecuteFailure<B, O, F>, R | NeedsOf<B> | NeedsOf<O>>;

/** A plain success, for a hook. */
export const ok = <A>(value: A): Ok<A> => Object.freeze({ ok: true, value });

/** A plain failure, for a hook. */
export const err = <E extends Tagged>(error: E): Err<E> => Object.freeze({ ok: false, error });

/**
 * Makes a statement from its parts, frozen, with the version key. The hooks are typed in context,
 * so a classifier's errors and a hook's records keep their literal types.
 */
export const statement = <
    Args extends ReadonlyArray<unknown>,
    B extends Work<Bindings>,
    O extends Work<unknown>,
    F extends Classifier,
>(parts: {
    readonly text: string;
    readonly bind: (...args: Args) => B;
    readonly decode: (results: ReadonlyArray<unknown>) => O;
    readonly classify: F;
}): Statement<Args, B, O, F> => Object.freeze({ "~surrealdb/statement": 1, ...parts });

// ---------------------------------------------------------------------------------------------
// Running a statement
// ---------------------------------------------------------------------------------------------

type Target = "session" | "transaction" | "unknown";
const CurrentTarget = Context.Reference<Target>("surrealdb/StatementTarget", {
    defaultValue: () => "unknown",
});

/**
 * Where the SDK is executing an Effect returned by a statement's `bind` or `decode`.
 * A result inside an interactive transaction is provisional until the owner commits.
 * A session used inside a transaction body still runs its own calls on the session.
 * Outside these hooks the answer is `"unknown"`. This is diagnostic information only.
 * It carries neither a transaction handle nor permission to retry a write.
 */
export const statementTarget: Effect.Effect<Target> = Effect.service(CurrentTarget);

/** What a hook gave, as an Effect: a plain record becomes its value or its error. */
const worked = <A, E extends Tagged, R>(
    work: Ok<A> | Err<E> | Effect.Effect<A, E, R>,
    route: Route,
): Effect.Effect<A, E, R> => {
    if (Effect.isEffect(work)) {
        return Effect.provideService(CurrentTarget)(
            route.transaction === undefined ? "session" : "transaction",
        )(work);
    }
    return work.ok ? Effect.succeed(work.value) : Effect.fail(work.error);
};

declare const StatementOutputId: unique symbol;

/**
 * What a statement's `decode` gave, inside the body of `execute`: a type only, which nothing else
 * has. The public type says what it is, `ValueOf<O>`. Inside the body it is opaque, so a body that
 * answers with anything else has another success type, and the check of the body refuses it.
 */
export interface StatementOutput {
    readonly [StatementOutputId]: typeof StatementOutputId;
}

declare const HookServicesId: unique symbol;

/**
 * The services of a statement's hooks, inside the body of `execute`: opaque, as its output is,
 * where the widest hook's `NonNullable<unknown>` would absorb any other service the body came to
 * need. The public type says what they are, `NeedsOf<B> | NeedsOf<O>`.
 */
export interface HookServices {
    readonly [HookServicesId]: typeof HookServicesId;
}

declare const HookFailureId: unique symbol;

/**
 * What a statement's hooks fail with, inside the body of `execute`: a tagged value that nothing
 * else is. At its widest a hook fails with any `Tagged`, which every failure of a call is too, so
 * a body that came to fail with another tagged error would still have `Tagged` as its error, and
 * its check would hold. Opaque, the hooks' failures are one member of the body's error, and any
 * other is another member, which the check refuses. The public type says what they are,
 * `FailureOf<B> | FailureOf<O>`.
 */
export interface HookFailure extends Tagged {
    readonly [HookFailureId]: typeof HookFailureId;
}

declare const ClassifiedId: unique symbol;

/**
 * What a statement's `classify` gives, inside the body of `execute`: opaque for the same reason.
 * The public type says what it is, `Reported<F>`.
 */
export interface Classified extends Tagged {
    readonly [ClassifiedId]: typeof ClassifiedId;
}

/** A hook's work as the body of `execute` reads it. */
type AnyWork<A> = Ok<A> | Err<HookFailure> | Effect.Effect<A, HookFailure, HookServices>;

/** The statement as the body of `execute` reads it: every hook at its widest. */
export type AnyStatement = Statement<
    ReadonlyArray<unknown>,
    AnyWork<Bindings>,
    AnyWork<StatementOutput>,
    false | ((error: ServerFailure) => Classified)
>;

/**
 * What the body of `execute` fails with, exactly: the call's failures, a refusal of the
 * bindings, the hooks' and the classifier's.
 */
export type ExecuteBodyFailure = CallFailure | HookFailure | Classified;

/**
 * `execute` on one session or transaction. It binds, renders the bindings (a name given two
 * values is refused before anything is sent), sends the text once, reads the result of every
 * statement and hands them all to `decode`. A server failure goes to `classify`; a failure of the
 * transport never does. The value's wire check is the transport's, before anything is written.
 *
 * The public type is generic in the statement's hooks, whose answers are worked out by
 * conditional types that a function body cannot be checked against. So the body is written over
 * the hooks' widest types, checked to answer, fail and need exactly what `Execute` gives for
 * those types (`body.ts`), and given the public type at one commented boundary. The types of
 * `typecheck/client/statement.ts` prove what a caller sees, and `unit/client/execute.test.ts`
 * that the body does what those types say.
 *
 * This is the body, exported for its type test only; the index does not export it.
 */
export const executeBody = (route: Route) =>
    operation("execute")(function* (statement: AnyStatement, ...args: ReadonlyArray<unknown>) {
        // A binding can do work. Refuse an expired transaction before invoking it.
        // The normal admission at send still checks the lease after binding.
        if (route.transaction !== undefined) yield* route.admit;
        const bindings = yield* worked(statement.bind(...args), route);
        const text = yield* render(statement.text, bindings);
        const classify = statement.classify;
        const results = yield* Effect.flatMap(
            send(route, "query", [text.query, text.bindings]),
            resultsOf,
        ).pipe(
            Effect.mapError((error): CallFailure | Classified =>
                classify !== false && isServerFailure(error) ? classify(error) : error,
            ),
        );
        return yield* worked(statement.decode(results), route);
    });

/** `execute` on one session or transaction, with its public type. */
export const executeOn = <R>(route: Route): Execute<R> => {
    const run = executeBody(route);
    // The hooks' failures and the classifier's are opaque, so the check names the exact union.
    const checked = run satisfies Exactly<
        typeof run,
        StatementOutput,
        ExecuteBodyFailure,
        HookServices
    >;
    // The one boundary of `execute`: see the comment above.
    return checked as unknown as Execute<R>; // type assertion: the hooks' conditional types, body checked above
};
