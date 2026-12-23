/**
 * Ported from 2.x `integration/query/api-http.test.ts`. A server that refuses arbitrary queries
 * to guests and record users still serves them its APIs through the `/api` endpoint, which 2.2.2
 * reached over HTTP and 3.0 reaches with `api({ endpoint: true })`, over HTTP as in 2.x. The same
 * call by `api::invoke` is refused, as 2.x's `query("api::invoke(...)")` was. Not over WebSocket:
 * such a server refuses a guest's `use` there (`NotAllowed`, method `use`), so a client that selects
 * a namespace cannot start; over HTTP the selection goes as headers. 2.x tested HTTP only.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import { AccessName, Auth, Database, Namespace, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import getPort from "get-port";
import { type ServerGate, testOn } from "../../server-version.ts";

/** `DEFINE API` and its `/api` endpoint: SurrealDB 3.0.0 and later. */
const definedApis: ServerGate = {
    from: "3.0.0",
    reason: "the server has no DEFINE API and no /api endpoint",
};

const namespace = Namespace("test");
const database = Database("test");

let server: ReturnType<typeof Bun.spawn> | undefined;
let port = 0;

beforeAll(async () => {
    port = await getPort();
    server = Bun.spawn(
        [
            process.env.SURREAL_EXECUTABLE_PATH ?? "surreal",
            "start",
            "memory",
            "--bind",
            `127.0.0.1:${port}`,
            "--user",
            "root",
            "--pass",
            "root",
            "--allow-all",
            "--deny-arbitrary-query",
            "guest,record",
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    for (let attempt = 0; attempt < 200; attempt++) {
        const healthy = await fetch(`http://127.0.0.1:${port}/health`).then(
            (response) => response.ok,
            () => false,
        );
        if (healthy) break;
        await Bun.sleep(50);
    }
    await fetch(`http://127.0.0.1:${port}/sql`, {
        method: "POST",
        headers: { Authorization: `Basic ${btoa("root:root")}`, Accept: "application/json" },
        body: `
            DEFINE NAMESPACE IF NOT EXISTS test; USE NS test;
            DEFINE DATABASE IF NOT EXISTS test; USE DB test;
            CREATE user:ada;
            DEFINE ACCESS user ON DATABASE TYPE RECORD
                SIGNIN (SELECT * FROM type::record('user', $id));
            DEFINE API '/whoami' FOR get MIDDLEWARE api::res::body('cbor')
                THEN { RETURN { body: <string>$auth.id }; };
            DEFINE API '/hello' FOR get MIDDLEWARE api::res::body('cbor')
                THEN { RETURN { body: { hello: 'world' } }; };
            DEFINE API '/echo' FOR post
                MIDDLEWARE api::req::body('cbor'), api::res::body('cbor')
                THEN { RETURN { status: 201, body: $request.body }; };
        `,
    });
}, 30_000);

afterAll(() => {
    server?.kill();
});

const layerOf = (auth?: Auth) =>
    Surreal.layerHttp(`http://127.0.0.1:${port}/rpc`, {
        namespace,
        database,
        ...(auth === undefined ? {} : { auth }),
    });

const asUser = Auth.provider(
    Effect.succeed({ access: AccessName("user"), namespace, database, variables: { id: "ada" } }),
);

const test = testOn(definedApis);

test("HTTP APIs work when guest and record queries are disabled", async () => {
    const guest = Effect.gen(function* () {
        const db = yield* Surreal;
        const invoked = yield* Effect.exit(db.query("api::invoke('/hello')"));
        expect(Exit.isFailure(invoked)).toBe(true);
        const api = db.api({ endpoint: true });
        expect(yield* api.get("/hello", { value: true })).toEqual({ hello: "world" });
        expect(yield* api.post("/echo", { body: { ok: true } })).toMatchObject({
            status: 201,
            body: { ok: true },
        });
    });
    await Effect.runPromise(Effect.scoped(Effect.provide(guest, layerOf())));

    const record = Effect.gen(function* () {
        const db = yield* Surreal;
        const invoked = yield* Effect.exit(db.query("api::invoke('/whoami')"));
        expect(Exit.isFailure(invoked)).toBe(true);
        expect(yield* db.api({ endpoint: true }).get("/whoami", { value: true })).toBe("user:ada");
    });
    await Effect.runPromise(Effect.scoped(Effect.provide(record, layerOf(asUser))));
}, 30_000);
