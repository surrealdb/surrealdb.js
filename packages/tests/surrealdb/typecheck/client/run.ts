/** Function calls have session scope. A transaction can still use a bound query. */

import type {
    CallFailure,
    RunOptions,
    Session,
    SurrealDecodeError,
    SurrealUnsupportedFeatureError,
    TransactionHandle,
} from "@surrealdb/effect";
import type {
    CallOptions,
    Failures,
    PromiseQueryable,
    PromiseSession,
} from "@surrealdb/effect/promise";
import type { Effect, Schema, Types } from "effect";

interface Lookup {
    readonly lookup: unique symbol;
}
declare const decoder: Schema.Codec<number, string, Lookup>;
declare const session: Session;
declare const provided: PromiseSession<Lookup>;
declare const missing: PromiseSession<never>;
declare const tx: TransactionHandle<never>;
declare const promiseTx: PromiseQueryable<Lookup>;

const forward = (name: string, args: readonly unknown[], options?: RunOptions) =>
    session.run(name, args, options);
const forwardPromise = (
    name: string,
    args: readonly unknown[],
    options?: RunOptions & CallOptions,
) => provided.run(name, args, options);
const typed = session.run("fn::lookup", [], { decoder });
const promise = provided.run("fn::lookup", [], { decoder });
const model = provided.run("ml::model", [1], { decoder, functionVersion: "1.0.0" });
type Assert<T extends true> = T;
export type NativeRun = [
    Assert<
        Types.Equals<
            Effect.Error<ReturnType<typeof forward>>,
            CallFailure | SurrealUnsupportedFeatureError
        >
    >,
    Assert<
        Types.Equals<
            Failures<ReturnType<typeof forwardPromise>>,
            CallFailure | SurrealUnsupportedFeatureError
        >
    >,
    Assert<Types.Equals<Effect.Success<typeof typed>, number>>,
    Assert<Types.Equals<Effect.Error<typeof typed>, CallFailure | SurrealDecodeError>>,
    Assert<Types.Equals<Effect.Services<typeof typed>, Lookup>>,
    Assert<Types.Equals<Failures<typeof promise>, CallFailure | SurrealDecodeError>>,
    Assert<
        Types.Equals<
            Failures<typeof model>,
            CallFailure | SurrealDecodeError | SurrealUnsupportedFeatureError
        >
    >,
];

// @ts-expect-error a transaction cannot execute a native function
tx.run("fn::write");
// @ts-expect-error Promise transactions have the same restriction
promiseTx.run("fn::write");
// @ts-expect-error this Promise session cannot provide the decoder's Lookup service
missing.run("fn::lookup", [], { decoder });
// @ts-expect-error a name's argument bindings must be an array
session.run("fn::lookup", { id: 1 });
