/**
 * A custom API that answers a redirect, against a real server, through the `/api` endpoint over
 * WebSocket and HTTP: the 307 is the call's answer, with its `location`, and the API it points to
 * is never run, as 2.2.2 sent every api call with `redirect: "manual"`. Were the redirect followed,
 * `fetch` would post the call's body again to the second API, which records that it ran.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/api-redirect.test.ts`.
 */
import { beforeAll, describe, expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { inPage, type Server, server as start, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, testOn } from "../server-version.ts";

/** `DEFINE API` and the `/api` endpoint: SurrealDB 3.0.0 and later. */
const definedApis: ServerGate = {
    from: "3.0.0",
    reason: "the server has no DEFINE API, so 3.0 answers SurrealUnsupportedFeatureError, as 2.2.2's feature check refuses",
};
const test = testOn(definedApis);

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
stopAfterFile();

const root = { username: "root", password: Redacted.make("root") } as const;
const namespace = Namespace("redirects");
const database = Database("redirects");

const layerOf = (transport: "ws" | "http") => {
    const config = { namespace, database, auth: Auth.provider(Effect.succeed(root)) };
    return transport === "ws"
        ? Surreal.layerWebSocket(server.ws, config)
        : Surreal.layerHttp(server.http, config);
};

/** The answer of a POST to `/moved`, and how many times `/target` ran. */
const postMoved = (transport: "ws" | "http") =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`
                        DEFINE API OVERWRITE '/moved' FOR post THEN {
                            RETURN { status: 307, headers: { location: '/api/redirects/redirects/target' } };
                        };
                        DEFINE API OVERWRITE '/target' FOR post THEN {
                            CREATE hit:${transport};
                            RETURN { status: 200 };
                        };
                        DEFINE TABLE OVERWRITE hit SCHEMALESS;
                        DELETE hit;
                    `);
                    // Invocation carries the redirect as data, even in a browser.
                    const invoked = yield* db.api().post("/moved", { body: { posted: true } });
                    expect(invoked.status).toBe(307);
                    expect(invoked.headers.location).toBe("/api/redirects/redirects/target");
                    const answer = yield* db
                        .api({ endpoint: true })
                        .post("/moved", { body: { posted: true } });
                    const [hits] = yield* db.query("RETURN count(SELECT * FROM hit)");
                    return { status: answer.status, location: answer.headers.location, hits };
                }),
                layerOf(transport),
            ),
        ),
    );

describe("an API that answers a redirect, through the endpoint", () => {
    for (const transport of ["ws", "http"] as const) {
        test(`over ${transport}: the 307 is the answer, and its location is not asked`, async () => {
            const result = await postMoved(transport);
            // A page gets an opaque manual redirect. Neither route follows it.
            if (inPage) {
                expect(result.status).toBe(0);
                expect(result.location).toBeUndefined();
                expect(result.hits).toBe(0);
            } else {
                expect(result).toEqual({
                    status: 307,
                    location: "/api/redirects/redirects/target",
                    hits: 0,
                });
            }
        });
    }
});
