/**
 * Signing in with a bearer access method's key, 2.2.2's `AccessBearerAuth`, against a real
 * server: the key is exchanged for a token, and the session is then the user the key was granted
 * for.
 */
import { beforeAll, describe, expect } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { AccessName, Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { type Server, server as start, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, testOn } from "../server-version.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
stopAfterFile();

const root = { username: "root", password: Redacted.make("root") } as const;

/** `DEFINE ACCESS ... TYPE BEARER` and `ACCESS ... GRANT` came with SurrealDB 3.0. */
const bearerAccess: ServerGate = {
    from: "3.0.0",
    reason: "a bearer access method and its GRANT statement are not in SurrealDB 2.x",
};

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

// Over WebSocket. Over HTTP, SurrealDB 3.3.4 answers the sign-in with a token, then refuses that
// token on the next request with a 401 whose body is a parse error of the user's name: what the
// server does with a bearer grant's token over HTTP is left to a test of its own.
describe.each(["ws"] as const)("a bearer key, over %s", (transport) => {
    testOn(bearerAccess)("is exchanged for a token, as the user it was granted for", async () => {
        const url = `127.0.0.1:${new URL(server.http).port}/rpc`;
        const namespace = Namespace("bearer");
        const database = Database(`bearer_${transport}`);
        const config = { namespace, database, auth: Auth.provider(Effect.succeed(root)) };
        const layer =
            transport === "ws"
                ? Surreal.layerWebSocket(`ws://${url}`, config)
                : Surreal.layerHttp(`http://${url}`, config);
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        const granted = yield* db.query(
                            `DEFINE NAMESPACE IF NOT EXISTS bearer; USE NS bearer; DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};
                             DEFINE USER IF NOT EXISTS keyed ON DATABASE PASSWORD 'unused' ROLES VIEWER;
                             DEFINE ACCESS IF NOT EXISTS api ON DATABASE TYPE BEARER FOR USER;
                             ACCESS api ON DATABASE GRANT FOR USER keyed;`,
                        );
                        const grant = granted.at(-1);
                        const inner =
                            typeof grant === "object" && grant !== null && "grant" in grant
                                ? grant.grant
                                : undefined;
                        const key =
                            typeof inner === "object" && inner !== null && "key" in inner
                                ? inner.key
                                : undefined;
                        if (typeof key !== "string") return { key, tokens: undefined, who: [] };
                        yield* db.invalidate;
                        const tokens = yield* db.signin({
                            access: AccessName("api"),
                            key: Redacted.make(key),
                            namespace,
                            database,
                        });
                        // The session is the user now: it may read what a viewer reads.
                        const who = yield* db.query("INFO FOR DB");
                        return { key, tokens, who };
                    }),
                    layer,
                ),
            ),
        );
        const got = value(exit);
        expect(typeof got.key).toBe("string");
        expect(got.tokens?.access).toBeDefined();
        expect(JSON.stringify(got.tokens)).not.toContain(String(got.key));
    });
});
