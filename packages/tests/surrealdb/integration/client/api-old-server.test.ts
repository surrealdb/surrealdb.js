/**
 * A custom API call against a server before 3.0.0, which has no `DEFINE API`: by `api::invoke`
 * and through the `/api` endpoint, over WebSocket and HTTP, the call fails with
 * `SurrealUnsupportedFeatureError` before it is sent, as 2.2.2's feature check refused it. The
 * other api server tests are gated before 3.0.0 on this answer; this test reads it.
 *
 * Needs the `surreal` binary of a server before 3.0.0, for example:
 * `SURREAL_EXECUTABLE_PATH=/path/to/surreal-2.3 bun test ./integration/client/api-old-server.test.ts`.
 */
import { afterAll, beforeAll, describe, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, testBetween } from "../server-version.ts";
import { type Server, start } from "./server.ts";

const any2x: ServerGate = { from: "2.0.0", reason: "the suite runs on 2.x and later" };
const definedApis: ServerGate = {
    from: "3.0.0",
    reason: "the server has DEFINE API, so there is no refusal to read: the api server tests run there",
};
const test = testBetween(any2x, definedApis);

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;

const layerOf = (transport: "ws" | "http") => {
    const config = {
        namespace: Namespace("apis"),
        database: Database("apis"),
        auth: Auth.provider(Effect.succeed(root)),
    };
    return transport === "ws"
        ? Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config)
        : Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, config);
};

/** The tag of each form's failure: `api::invoke` first, then the endpoint. */
const refusals = (transport: "ws" | "http") =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const tagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>) => {
                        const found = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
                        return found?._tag === "Some" ? found.value._tag : "succeeded";
                    };
                    const invoked = yield* Effect.exit(db.api().get("/greet"));
                    const reached = yield* Effect.exit(db.api({ endpoint: true }).get("/greet"));
                    return [tagOf(invoked), tagOf(reached)];
                }),
                layerOf(transport),
            ),
        ),
    );

describe("a custom API call on a server before 3.0.0", () => {
    for (const transport of ["ws", "http"] as const) {
        test(`over ${transport}: both forms fail with SurrealUnsupportedFeatureError`, async () => {
            expect(await refusals(transport)).toEqual([
                "SurrealUnsupportedFeatureError",
                "SurrealUnsupportedFeatureError",
            ]);
        });
    }
});
