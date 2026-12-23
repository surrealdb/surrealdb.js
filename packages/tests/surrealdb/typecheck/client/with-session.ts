/**
 * `Surreal.withSession` (decision 14), against the real declarations of `surrealdb`. Nothing
 * here runs.
 *
 * - It changes neither the success nor the error union of what it is piped to.
 * - The connection is still needed: the result requires `Surreal`, whatever the program
 *   required, and keeps the program's other requirements.
 * - It takes a session, and nothing else: a transaction's handle is not one.
 * - One connection carries a session for each namespace, database and principal, and code
 *   written against `Surreal` runs on each.
 */

import {
    Auth,
    type Capability,
    type Connection,
    Database,
    Namespace,
    type Session,
    type SessionFailure,
    Surreal,
    type TransactionHandle,
} from "@surrealdb/effect";
import { Effect, Redacted, type Scope, type Types } from "effect";

declare const db: Connection;
declare const session: Session;
declare const handle: TransactionHandle<"region">;
type Assert<T extends true> = T;

/** Code of a library: it knows `Surreal`, and not which session it runs on. */
const asked = Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.query("RETURN 1"));
const forking = Effect.flatMap(Effect.service(Surreal), (surreal) => surreal.fork);

const onSession = asked.pipe(Surreal.withSession(session));
const applied = Surreal.withSession(session)(asked);
const needingNothing = Effect.succeed(1).pipe(Surreal.withSession(session));
const onSessionForking = forking.pipe(Surreal.withSession(session));

export type WithSessionChannels = [
    Assert<Types.Equals<Effect.Success<typeof onSession>, Effect.Success<typeof asked>>>,
    Assert<Types.Equals<Effect.Error<typeof onSession>, Effect.Error<typeof asked>>>,
    Assert<Types.Equals<Effect.Services<typeof onSession>, Surreal>>,
    Assert<Types.Equals<typeof applied, typeof onSession>>,
    Assert<Types.Equals<Effect.Services<typeof needingNothing>, Surreal>>,
    Assert<
        Types.Equals<
            Effect.Services<typeof onSessionForking>,
            Surreal | Scope.Scope | Capability.Sessions
        >
    >,
];

// The connection is a session too, its own: a program given it runs as it would without.
export const onOwn = asked.pipe(Surreal.withSession(db));

/** One connection, and a session for each namespace, database and principal from `newSession`. */
const tenants = [
    {
        namespace: Namespace("north"),
        database: Database("readings"),
        auth: Auth.provider(
            Effect.succeed({ username: "reader", password: Redacted.make("first") }),
        ),
    },
    {
        namespace: Namespace("south"),
        database: Database("accounts"),
        auth: Auth.provider(
            Effect.succeed({ username: "writer", password: Redacted.make("second") }),
        ),
    },
];

export const perTenant = Effect.scoped(
    Effect.gen(function* () {
        const surreal = yield* Surreal;
        const answers: Array<ReadonlyArray<unknown>> = [];
        for (const tenant of tenants) {
            const own = yield* surreal.newSession(tenant);
            answers.push(yield* asked.pipe(Surreal.withSession(own)));
        }
        return answers;
    }),
);

export type PerTenantChannels = [
    Assert<Types.Equals<Effect.Success<typeof perTenant>, Array<ReadonlyArray<unknown>>>>,
    Assert<
        Types.Equals<Effect.Error<typeof perTenant>, SessionFailure | Effect.Error<typeof asked>>
    >,
    Assert<Types.Equals<Effect.Services<typeof perTenant>, Surreal | Capability.Sessions>>,
];

// @ts-expect-error a transaction's handle is not a session: it selects nothing and signs in nobody
Surreal.withSession(handle);

// @ts-expect-error the connection is still needed: a session alone does not provide `Surreal`
export const alone: Effect.Effect<ReadonlyArray<unknown>, unknown> = onSession;

// @ts-expect-error a stream is not an effect: the session is given to the effect that reads it
Surreal.withSession(session)(db.queryStream("RETURN 1"));
