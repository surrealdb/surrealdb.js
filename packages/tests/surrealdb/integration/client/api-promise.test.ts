/**
 * The Promise facade's `api` against a real server, over WebSocket and HTTP: what only a server
 * can say. A call by `api::invoke` and one through the `/api` endpoint resolve with the API's
 * answer; an unsuccessful status asked for its `value` rejects with the instance of the class the
 * core exports; and an API that answers a redirect is the call's answer, the API it points to
 * never run, as 2.2.2 sent every api call with `redirect: "manual"`.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/api-promise.test.ts`.
 */
/// <reference lib="esnext.disposable" />
import { beforeAll, describe, expect } from "bun:test";
import {
    Database,
    type HttpUrl,
    Namespace,
    SurrealUnsuccessfulApiError,
    type WebSocketUrl,
} from "@surrealdb/effect";
import { Redacted } from "effect";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { reason } from "../../unit/promise/support.ts";
import { inPage, type Server, server as start, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, testOn } from "../server-version.ts";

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
stopAfterFile();

const root = () => ({ username: "root", password: Redacted.make("root") });
const namespace = Namespace("promiseapi");

const connect = (transport: "ws" | "http", database: Database) => {
    const options = { namespace, database, auth: root };
    if (transport === "ws") {
        const url: WebSocketUrl = server.ws;
        return Facade.SurrealClient.connect(url, options);
    }
    const url: HttpUrl = server.http;
    return Facade.SurrealClient.connect(url, options);
};

/** The APIs of these tests, in the client's database. */
const define = (database: Database) => `
    DEFINE NAMESPACE IF NOT EXISTS promiseapi; USE NS promiseapi;
    DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};
    DEFINE TABLE OVERWRITE hit SCHEMALESS;
    DEFINE API OVERWRITE '/greet' FOR get MIDDLEWARE api::res::body('cbor')
        THEN { RETURN { status: 200, body: 'hi' }; };
    DEFINE API OVERWRITE '/secret' FOR get MIDDLEWARE api::res::body('cbor')
        THEN { RETURN { status: 403, body: 'no' }; };
    DEFINE API OVERWRITE '/moved' FOR post THEN {
        RETURN { status: 307, headers: { location: '/api/promiseapi/${database}/target' } };
    };
    DEFINE API OVERWRITE '/target' FOR post THEN { CREATE hit; RETURN { status: 200 }; };
`;

describe("api in the Promise facade, against the server", () => {
    for (const transport of ["ws", "http"] as const) {
        test(`over ${transport}: both forms answer, a refusal rejects with the core's class, and a redirect is the answer`, async () => {
            const database = Database(`api${transport}`);
            await using db = await connect(transport, database);
            await db.query(define(database));
            expect(await db.api().get("/greet", { value: true })).toBe("hi");
            expect(await db.api({ endpoint: true }).get("/greet", { value: true })).toBe("hi");
            const refused = await reason(db.api().get("/secret", { value: true }));
            expect(refused).toBeInstanceOf(SurrealUnsuccessfulApiError);
            expect(refused).toMatchObject({ path: "/secret", status: 403 });
            const location = `/api/promiseapi/${database}/target`;
            const invoked = await db.api().post("/moved", { body: { a: 1 } });
            expect(invoked.status).toBe(307);
            expect(invoked.headers.location).toBe(location);
            const moved = await db.api({ endpoint: true }).post("/moved", { body: { a: 1 } });
            expect(moved.status).toBe(inPage ? 0 : 307);
            if (inPage) expect(moved.headers.location).toBeUndefined();
            else expect(moved.headers.location).toBe(location);
            expect(await db.query("RETURN count(SELECT * FROM hit)")).toEqual([0]);
        });
    }
});
