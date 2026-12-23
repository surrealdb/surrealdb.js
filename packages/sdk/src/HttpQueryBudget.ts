/** Optional HTTP body budgeting. Ordinary HTTP, WebSocket and engine layers keep
 * their existing channels. Only this HTTP constructor provides the grant. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BoundQuery } from "./BoundQuery.ts";
import * as Capability from "./Capability.ts";
import {
    type CallFailure,
    type StartupFailure,
    SurrealEncodeError,
    SurrealUsageError,
} from "./errors.ts";
import { type HttpConfig, Surreal } from "./Surreal.ts";
import { scopedQueryBytes } from "./transport/Http.ts";
import type { ConnectionId } from "./transport/Transport.ts";
import type { HttpUrl } from "./Url.ts";

type Request = {
    readonly mode: "query" | "atomic";
    readonly statement: BoundQuery;
    readonly maxBytes: number;
};
interface HttpQueryBudgetShape {
    readonly connection: ConnectionId;
    readonly send: (
        request: Request,
    ) => Effect.Effect<ReadonlyArray<unknown>, CallFailure, Surreal | Capability.Endpoints>;
}

// Both the service and its static accessor take the caller's ceiling now.
// Read only the declared fields, including on frozen or getter-based input.
const snapshot =
    <R>(send: (request: Request) => Effect.Effect<ReadonlyArray<unknown>, CallFailure, R>) =>
    (request: Request): Effect.Effect<ReadonlyArray<unknown>, CallFailure, R> => {
        try {
            return send({
                mode: request?.mode,
                statement: request?.statement,
                maxBytes: request?.maxBytes,
            });
        } catch {
            return Effect.fail(
                new SurrealEncodeError({
                    path: "request",
                    cause: { reason: "unreadable-query-options" },
                }),
            );
        }
    };

/** Opt in with `HttpQueryBudget.layer(url, httpConfig)`. Each send checks the
 * client and endpoint connection before running one query or one atomic batch.
 * A positive safe-integer ceiling includes all bytes of the encoded RPC body.
 * Oversize bodies fail with a never-sent SurrealEncodeError at request.body. */
export class HttpQueryBudget extends Context.Service<HttpQueryBudget, HttpQueryBudgetShape>()(
    "surrealdb/HttpQueryBudget",
) {
    static readonly layer = (
        url: HttpUrl,
        config?: HttpConfig,
    ): Layer.Layer<
        Surreal | Capability.Endpoints | Capability.Transfer | HttpQueryBudget,
        StartupFailure
    > => {
        const grant = Layer.effect(
            HttpQueryBudget,
            Effect.gen(function* () {
                const owner = yield* Surreal;
                const { connection } = yield* Capability.Endpoints;
                const send: HttpQueryBudgetShape["send"] = (input) =>
                    Effect.gen(function* () {
                        const current = yield* Surreal;
                        const endpoints = yield* Capability.Endpoints;
                        if (current !== owner || endpoints.connection !== connection)
                            return yield* Effect.fail(
                                new SurrealUsageError({ reason: "other-connection" }),
                            );
                        const mode = input?.mode;
                        if (mode !== "query" && mode !== "atomic") {
                            return yield* Effect.fail(
                                new SurrealEncodeError({
                                    path: "request.mode",
                                    cause: { reason: "invalid-query-mode" },
                                }),
                            );
                        }
                        const { maxBytes, statement } = input;
                        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
                            return yield* Effect.fail(
                                new SurrealEncodeError({
                                    path: "request.maxBytes",
                                    cause: { reason: "invalid-query-byte-limit" },
                                }),
                            );
                        }
                        if (!(statement instanceof BoundQuery))
                            return yield* Effect.fail(
                                new SurrealEncodeError({
                                    path: "request.statement",
                                    cause: { reason: "expected-bound-query" },
                                }),
                            );
                        const request =
                            mode === "atomic"
                                ? current.transaction([statement])
                                : current.query(statement);
                        return yield* Effect.provideService(scopedQueryBytes)(maxBytes)(request);
                    });
                return Object.freeze({ connection, send: snapshot(send) });
            }),
        );
        return Layer.provideMerge(grant, Surreal.layerHttp(url, config));
    };
    static readonly send = snapshot((request) =>
        Effect.flatMap(HttpQueryBudget, (grant) => grant.send(request)),
    );
}
