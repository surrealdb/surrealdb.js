/**
 * Ruling 2 of the second review against a real server: `Surreal.withRequestTimeout` replaces the
 * configured `requestTimeout` for the calls inside it, over WebSocket and HTTP, whose transports
 * apply the limit themselves. A query that takes a second runs out of a limit of half a second, and
 * is answered within a longer one, or none.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/request-timeout.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;

/** The configured limit: half the time the query takes. */
const limit: Duration.Input = "500 millis";

const layerOf = (transport: "ws" | "http") => {
    const config = {
        namespace: Namespace("timeouts"),
        database: Database("timeouts"),
        auth: Auth.provider(Effect.succeed(root)),
        requestTimeout: limit,
    };
    return transport === "ws"
        ? Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config)
        : Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, config);
};

/** How a query of one second ended, with `around` applied to it. */
const slow = (
    transport: "ws" | "http",
    around: (query: Effect.Effect<unknown, unknown>) => Effect.Effect<unknown, unknown>,
) =>
    Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(Effect.service(Surreal), (db) =>
                    around(db.query("SLEEP 1s; RETURN 1")),
                ),
                layerOf(transport),
            ),
        ),
    ).then((exit) => {
        if (Exit.isSuccess(exit)) return "answered";
        const found = Exit.findErrorOption(exit);
        return found._tag === "Some"
            ? String(Reflect.get(Object(found.value), "_tag"))
            : "no error";
    });

describe.each(["ws", "http"] as const)(
    "withRequestTimeout against the server, over %s",
    (transport) => {
        test("the configured limit fails a query that takes longer", async () => {
            expect(await slow(transport, (query) => query)).toBe("SurrealTimeoutError");
        });

        test("a longer limit lets it answer", async () => {
            expect(
                await slow(transport, (query) =>
                    query.pipe(Surreal.withRequestTimeout("5 seconds")),
                ),
            ).toBe("answered");
        });

        test('"none" lets it answer', async () => {
            expect(
                await slow(transport, (query) => query.pipe(Surreal.withRequestTimeout("none"))),
            ).toBe("answered");
        });
    },
);
