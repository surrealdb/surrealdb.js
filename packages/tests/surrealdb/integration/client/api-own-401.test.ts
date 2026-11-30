/**
 * An API's own 401 is its answer. A `DEFINE API` handler runs before it answers, so a 401 it
 * returns is not a refused token: the request is never sent again, even on a session whose
 * credentials provider could renew its token, as 2.2.2 passed an API call's every status
 * (`isApiStatus`) and never resent one. Over WebSocket and over HTTP, with the provider.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

/** `DEFINE API` and its `/api` endpoint: SurrealDB 3.0.0 and later. */
const definedApis: ServerGate = {
    from: "3.0.0",
    reason: "the server has no DEFINE API and no /api endpoint",
};

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
};

/** One post to an API that stores a charge and answers 401, on a session with a provider. */
const chargeOnce = async (scheme: "ws" | "http") => {
    let asked = 0;
    const config = {
        namespace: Namespace(`own_401_${scheme}`),
        database: Database("test"),
        auth: Auth.provider(
            Effect.sync(() => {
                asked += 1;
                return { username: "root", password: Redacted.make("root") };
            }),
        ),
    } as const;
    const layer =
        scheme === "ws"
            ? Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config)
            : Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, config);
    const exit = await Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`
                            DEFINE API OVERWRITE "/charge" FOR post
                                THEN { CREATE charge; RETURN { status: 401 }; };
                        `);
                    const before = asked;
                    const answer = yield* db.api({ endpoint: true }).post("/charge", {
                        body: { amount: 10 },
                    });
                    const providerAsked = asked - before;
                    const [charges] = yield* db.query("RETURN count(SELECT * FROM charge)");
                    return { status: answer.status, providerAsked, charges };
                }),
                layer,
            ),
        ),
    );
    expect(value(exit)).toEqual({ status: 401, providerAsked: 0, charges: 1 });
};

testOn(definedApis)("over ws, an API that answers 401 runs once", () => chargeOnce("ws"));
testOn(definedApis)("over http, an API that answers 401 runs once", () => chargeOnce("http"));
