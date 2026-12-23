/**
 * `Surreal.layerConfig` against a server: the address it reads from Effect `Config` names the
 * transport, and the session selects the namespace and database it read and is signed in as the
 * system user it read, over WebSocket and HTTP. `unit/client/layer-config.test.ts` shows the same
 * calls with no server.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/layer-config.test.ts`.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { Database, Namespace, Surreal } from "@surrealdb/effect";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type Server, server as start, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
stopAfterFile();

const fields = {
    url: Config.String("SURREAL_URL"),
    namespace: Config.String("SURREAL_NAMESPACE").pipe(Config.map(Namespace)),
    database: Config.String("SURREAL_DATABASE").pipe(Config.map(Database)),
    user: Config.all({
        username: Config.String("SURREAL_USER"),
        password: Config.Redacted("SURREAL_PASS"),
    }),
};

/** Where the session is, and whether it may read what only a root user may. */
const where = Effect.gen(function* () {
    const db = yield* Surreal;
    const [selected] = yield* db.query("RETURN [session::ns(), session::db()]");
    const root = yield* Effect.exit(db.query("INFO FOR ROOT"));
    return { selected, root: root._tag, token: (yield* db.accessToken) !== undefined };
});

describe("Surreal.layerConfig against a server", () => {
    for (const scheme of ["ws", "http"] as const) {
        test(`over ${scheme}: it selects what it read and signs in as the user it read`, async () => {
            const layer = Surreal.layerConfig(fields).pipe(
                Layer.provide(
                    ConfigProvider.layer(
                        ConfigProvider.fromEnvRecord({
                            SURREAL_URL: `${scheme}://127.0.0.1:${new URL(server.http).port}`,
                            SURREAL_NAMESPACE: "configured",
                            SURREAL_DATABASE: scheme,
                            SURREAL_USER: "root",
                            SURREAL_PASS: "root",
                        }),
                    ),
                ),
            );
            const outcome = await Effect.runPromise(Effect.provide(where, layer));
            expect(outcome).toEqual({
                selected: ["configured", scheme],
                root: "Success",
                token: true,
            });
        });
    }
});
