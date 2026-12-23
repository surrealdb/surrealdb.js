/**
 * The examples of `packages/tests/surrealdb/typecheck/target/api-examples.ts` that `v3/TRACE.md` cites for decisions 33, 36 and 37
 * and that no other file checks against `surrealdb`. Each is copied with its name, against
 * the real declarations: if the client's types drift from the target's, a line here stops
 * compiling. Nothing here runs.
 */

import {
    type CallFailure,
    type Capability,
    type Connection,
    isTransactionConflict,
    type RecordId,
    type Table,
    type Transaction,
    type TransactionBody,
    type TransactionHandle,
} from "@surrealdb/effect";
import { Context, Effect, Schema, type Stream, type Types } from "effect";

declare const db: Connection;
declare const id: RecordId;
declare const person: Table;
declare const knows: Table;
const Person = Schema.Struct({ id: Schema.Unknown, name: Schema.String, age: Schema.Number });
const options = { decoder: Person, bufferRows: 16 };

// ---- What a decoder gives back (decision 36).

const calls = {
    queryDecoded: db.query("RETURN 1", { decoder: Schema.Tuple([Schema.Number]) }),
    // An options object held in a variable still selects the form with the decoder.
    queryRowsFromVariable: db.queryRows("SELECT * FROM person", options),
    // With no content, the decoder is still in the options and is still used.
    createDecodedOnly: db.create(person, { decoder: Person }),
    updateDecoded: db.update(person, { decoder: Person }),
    insertDecoded: db.insert(person, { content: [{}], decoder: Person }),
    // With no content, the decoder is still the fourth argument and is still used.
    relateDecodedOnly: db.relate(id, knows, id, { decoder: Person }),
};

export const decoded: {
    readonly decodedAnswer: Types.Equals<
        Effect.Success<typeof calls.queryDecoded>,
        readonly [number]
    >;
    readonly decodedRow: Types.Equals<
        Stream.Success<typeof calls.queryRowsFromVariable>,
        { readonly name: string; readonly age: number; readonly id: unknown }
    >;
    readonly recordDecodedAnswer: Types.Equals<
        [
            Effect.Success<typeof calls.createDecodedOnly>,
            Effect.Success<typeof calls.updateDecoded>,
            Effect.Success<typeof calls.insertDecoded>,
        ],
        [typeof Person.Type, typeof Person.Type, typeof Person.Type]
    >;
    readonly relateDecodedAnswer: Types.Equals<
        Effect.Success<typeof calls.relateDecodedOnly>,
        { readonly name: string; readonly age: number; readonly id: unknown }
    >;
} = {
    decodedAnswer: true,
    decodedRow: true,
    recordDecodedAnswer: true,
    relateDecodedAnswer: true,
};

// ---- A conflict is repeated only for a unit the SDK made atomic (decision 37).

// A conflict can be told apart from other failures. It is not repeated by hand: a query of
// several statements may have applied the ones before it. Handling it leaves the rest of the
// union as it was.
export const reportConflict = (connection: Connection) =>
    connection
        .query("UPDATE counter SET n += 1")
        .pipe(
            Effect.catchIf(isTransactionConflict, (conflict) =>
                Effect.succeed(conflict.details.kind),
            ),
        );
export const reportedConflict: Types.Equals<
    Effect.Error<ReturnType<typeof reportConflict>>,
    CallFailure
> = true;

// ---- Where the transaction's type stops (decision 33, `v3/TYPES.md` technique 4).

// A service of the caller's own, even one keyed by the SDK's `Transaction` type, stays a
// requirement of `withTransaction`: only the body's own transaction is removed.
const Unrelated = Context.Service<Transaction<unknown>, { readonly n: number }>("unrelated");
const usesUnrelated = db.withTransaction(() =>
    Effect.gen(function* () {
        const unrelated = yield* Unrelated;
        return unrelated.n;
    }),
);
export const unrelatedServiceKept: Types.Equals<
    Effect.Services<typeof usesUnrelated>,
    Capability.Transactions | Transaction<unknown>
> = true;

// The same holds when the body also uses its handle, before the service or after it.
const handleThenUnrelated = db.withTransaction((tx) =>
    Effect.gen(function* () {
        yield* tx.select(id);
        return (yield* Unrelated).n;
    }),
);
const unrelatedThenHandle = db.withTransaction((tx) =>
    Effect.gen(function* () {
        const unrelated = yield* Unrelated;
        yield* tx.select(id);
        return unrelated.n;
    }),
);
export const unrelatedServiceKeptInEitherOrder: {
    readonly after: Types.Equals<
        Effect.Services<typeof handleThenUnrelated>,
        Capability.Transactions | Transaction<unknown>
    >;
    readonly before: Types.Equals<
        Effect.Services<typeof unrelatedThenHandle>,
        Capability.Transactions | Transaction<unknown>
    >;
} = { after: true, before: true };

// A function generic in the region can name it, and so can meet the requirement by hand. This
// compiles: the type proves only that a call is not run outside its body by accident. The handle
// is revoked when the transaction ends, and the call is checked when it runs.
const metByHand = <Region>(tx: TransactionHandle<Region>) =>
    tx
        .select(id)
        .pipe(
            Effect.provideService(Context.Service<Transaction<Region>, void>("by-hand"))(undefined),
        );
const escapedByHand = db.withTransaction((tx) => Effect.succeed(metByHand(tx)));
export const regionMetByHand: Types.Equals<
    Effect.Services<Effect.Success<typeof escapedByHand>>,
    never
> = true;

// A call that was not run, widened to need `unknown`, can leave the body: `Effect` is covariant
// in what it needs, so `Transaction<Region>` widens to `unknown`, and any service meets that.
const widenedCall = db.withTransaction((tx) => {
    const call: Effect.Effect<unknown, CallFailure, unknown> = tx.select(id);
    return Effect.succeed(call);
});
export const widenedCallLeaves: Types.Equals<
    Effect.Services<Effect.Success<typeof widenedCall>>,
    unknown
> = true;

// A body declared apart from the call has the type `TransactionBody`, and needs only what the
// call does. One declared with an unbounded region of its own needs `Transaction<unknown>`,
// which nothing provides, so its program would not compile where it is run.
const readAda: TransactionBody<unknown, CallFailure, never> = (tx) => tx.select(id);
const declaredApart = db.withTransaction(readAda);
export const bodyDeclaredApart: Types.Equals<
    Effect.Services<typeof declaredApart>,
    Capability.Transactions
> = true;
const unbounded = db.withTransaction(<Rg>(tx: TransactionHandle<Rg>) => tx.select(id));
export const unboundedBodyNeedsMore: Types.Equals<
    Effect.Services<typeof unbounded>,
    Capability.Transactions | Transaction<unknown>
> = true;

// The handle can be widened to a type of the caller's own that has the calls it uses, because
// each call is covariant in what it needs. `Queryable<unknown>` is refused by name only
// (`typecheck/client/negative.ts`, `stashed`). The revocation stands behind this too.
interface Reader {
    readonly select: (what: Table | RecordId) => Effect.Effect<unknown, CallFailure, unknown>;
}
const structural = db.withTransaction((tx) => Effect.succeed<Reader>(tx));
export const structuralHandleLeaves: Types.Equals<Effect.Success<typeof structural>, Reader> = true;
