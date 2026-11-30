/**
 * What a session shows of itself, and the calls 2.2.2's `SurrealSession` had beyond sign-in
 * (`namespace`, `database`, `parameters`, `accessToken`, `session`, `isValid`, `reset`,
 * `revoke`, `pgsql`, `mysql`, `forkSession`), against the real declarations. Nothing runs.
 *
 * - The state is shown as values to read, never as something to write (decision 35).
 * - Tokens are branded and `Redacted`: text in their place does not compile (decision 29).
 * - A fork needs `Capability.Sessions`, so over HTTP it does not compile (decision 30).
 */
import { Effect, Redacted } from "effect";
import { AccessToken, type Connection, Namespace, type SqlResult, Surreal } from "surrealdb";

declare const db: Connection;

export const readNamespace: Effect.Effect<Namespace | undefined> = db.namespace;

export const variablesAreACopy = Effect.map(db.variables, (variables) => {
    // @ts-expect-error the variables shown are read-only: setting one changes nothing
    variables.name = "x";
    return variables;
});

export const notWritable = () => {
    // @ts-expect-error the session's namespace is read, not set: use `use` to change it
    db.namespace = Effect.succeed(Namespace("other"));
};

// @ts-expect-error a token is an AccessToken and a RefreshToken, both Redacted, not text
export const plainTokens = db.revoke({ access: "a", refresh: "r" });

const access = AccessToken(Redacted.make("a"));
// @ts-expect-error a refresh token is not an access token: the brands differ
export const swapped = db.revoke({ access, refresh: access });

// @ts-expect-error an isolation level the server does not know is refused
export const isolation = db.pgsql("SELECT 1", { atomic: true, isolation: "chaos" });

export const rowsUnknown = Effect.map(db.pgsql("SELECT 1"), (result: SqlResult) => {
    const first = result.statements[0];
    if (first?.status !== "OK") return 0;
    // @ts-expect-error a row is not decoded: it is unknown until the caller checks it
    return first.rows?.[0].name;
});

declare const httpUrl: `http://${string}`;
const forkedOverHttp = Effect.provide(
    Effect.scoped(
        Effect.gen(function* () {
            return yield* (yield* Surreal).fork;
        }),
    ),
    Surreal.layerHttp(httpUrl),
);
// @ts-expect-error a fork needs Capability.Sessions, which HTTP does not provide
export const forkOverHttp: Effect.Effect<unknown, unknown, never> = forkedOverHttp;
