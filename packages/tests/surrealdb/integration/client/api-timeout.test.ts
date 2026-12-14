/**
 * 2.2.2's `ApiPromise#requestTimeout` against a real server: a custom API whose handler takes a
 * second runs out of a limit of half a second, by `api::invoke` and through the `/api` endpoint,
 * over WebSocket and HTTP, and `Surreal.withRequestTimeout` gives it a longer one (ruling 2 of the
 * second review). 2.2.2 bounded an api call by the connection's `requestTimeout` too.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/api-timeout.test.ts`.
 */
import { afterAll, beforeAll, describe, expect } from "bun:test";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

/** `DEFINE API`, `api::invoke` and the `/api` endpoint: SurrealDB 3.0.0 and later. */
const definedApis: ServerGate = {
    from: "3.0.0",
    reason: "the server has no DEFINE API, so 3.0 answers SurrealUnsupportedFeatureError, as 2.2.2's feature check refuses",
};
const test = testOn(definedApis);

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;
const namespace = Namespace("apis");
const database = Database("apis");

/** The configured limit: half the time the handler takes. */
const limit: Duration.Input = "500 millis";

const layerOf = (transport: "ws" | "http") => {
    const config = {
        namespace,
        database,
        auth: Auth.provider(Effect.succeed(root)),
        requestTimeout: limit,
    };
    return transport === "ws"
        ? Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config)
        : Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, config);
};

/** How a call of the slow API ended, by `route`, with `around` applied to it. */
const slow = (
    transport: "ws" | "http",
    route: "invoke" | "endpoint",
    around: <R>(call: Effect.Effect<unknown, unknown, R>) => Effect.Effect<unknown, unknown, R>,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    // A slow definition must neither satisfy the timeout assertion nor
                    // borrow the short budget of the call under test.
                    yield* db
                        .query(
                            "DEFINE API OVERWRITE '/slow' FOR get MIDDLEWARE api::res::body('cbor') THEN { SLEEP 1s; RETURN { body: 'late' }; }",
                        )
                        .pipe(Surreal.withRequestTimeout("5 seconds"));
                    const call =
                        route === "endpoint"
                            ? db.api({ endpoint: true }).get("/slow", { value: true })
                            : db.api().get("/slow", { value: true });
                    return yield* Effect.exit(around(call));
                }),
                layerOf(transport),
            ),
        ),
    ).then((exit) => {
        if (Exit.isSuccess(exit)) return exit.value;
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" && found.value).toMatchObject({
            _tag: "SurrealTimeoutError",
            sent: true,
        });
        return found._tag === "Some"
            ? String(Reflect.get(Object(found.value), "_tag"))
            : "no error";
    });

describe.each(["ws", "http"] as const)(
    "an api call's limit against the server, over %s",
    (transport) => {
        for (const route of ["invoke", "endpoint"] as const) {
            test(`by ${route}, the configured limit fails a call whose handler takes longer`, async () => {
                expect(await slow(transport, route, (call) => call)).toBe("SurrealTimeoutError");
            });

            test(`by ${route}, a longer limit of withRequestTimeout lets it answer`, async () => {
                expect(
                    await slow(transport, route, (call) =>
                        call.pipe(Surreal.withRequestTimeout("5 seconds")),
                    ),
                ).toBe("late");
            });
        }
    },
);
