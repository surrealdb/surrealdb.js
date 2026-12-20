import { SurrealClient } from "@surrealdb/effect";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { escapeIdent } from "surrealdb";
import { SURREAL_PASS, SURREAL_PORT, SURREAL_USER } from "../surrealdb/integration/__helpers__/env";
import { requestVersion } from "../surrealdb/integration/__helpers__/surreal";

export const NAMESPACE = "effect";

let databases = 0;

/** A database of its own for each test, so that tests do not see each other's records */
export const freshDatabase = (): string => `db_${Date.now()}_${++databases}`;

export const url = (protocol: "ws" | "http" = "ws"): string =>
    protocol === "ws" ? `ws://127.0.0.1:${SURREAL_PORT}/rpc` : `http://127.0.0.1:${SURREAL_PORT}`;

/** Signed in as root, on a database of its own */
export const layerFor = (
    database: string,
    protocol: "ws" | "http" = "ws",
): Layer.Layer<SurrealClient.SurrealClient, unknown> =>
    SurrealClient.layer(url(protocol), {
        connect: { namespace: NAMESPACE, database },
        auth: Effect.succeed({ username: SURREAL_USER, password: Redacted.make(SURREAL_PASS) }),
    });

/** Defines the namespace and database the layer selected */
export const provision = (database: string) =>
    SurrealClient.request((db) =>
        db.query(
            `DEFINE NAMESPACE IF NOT EXISTS ${NAMESPACE}; USE NS ${NAMESPACE}; DEFINE DATABASE IF NOT EXISTS ${escapeIdent(database)};`,
        ),
    );

/**
 * Runs a program against a fresh database over the given protocol, with the namespace and database
 * defined first.
 */
export const runWith = <A, E>(
    program: Effect.Effect<A, E, SurrealClient.SurrealClient>,
    protocol: "ws" | "http" = "ws",
): Promise<A> => {
    const database = freshDatabase();
    return Effect.runPromise(
        Effect.gen(function* () {
            yield* provision(database);
            return yield* program;
        }).pipe(Effect.provide(layerFor(database, protocol))) as Effect.Effect<A, never>,
    );
};

/** The `_tag` of an Exit's failure: a `SurrealError`'s reason, `defect`, `interrupt` or `success` */
export const outcome = (exit: Exit.Exit<unknown, unknown>): string => {
    if (Exit.isSuccess(exit)) return "success";
    const error = Cause.findErrorOption(exit.cause);
    if (error._tag === "Some") {
        const value = error.value as { _tag?: string; reason?: { _tag: string } };
        return value.reason?._tag ?? value._tag ?? "failure";
    }
    if (Cause.hasDies(exit.cause)) return "defect";
    if (Cause.hasInterrupts(exit.cause)) return "interrupt";
    return "other";
};

/** Whether the server supports sessions and interactive transactions (3.0 and later) */
export const has3x = async (): Promise<boolean> => (await requestVersion()).is3x;
