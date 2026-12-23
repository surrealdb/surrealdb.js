/**
 * Ported from 2.x `integration/query/api.test.ts`. `api` calls the endpoints a database defines
 * with `DEFINE API`, by `api::invoke`, on every target. Changed by decision 9: `.header()`,
 * `.query()` and `.value()` are the options `headers`, `query` and `value`, a prefix is the
 * option `prefix`, and `SurrealApi#header` gives a new value. `.compile()` has no form (decision
 * 9): its text is `api::invoke`, which the unit tests read (`unit/client/api.test.ts`). An answer
 * is `unknown` unless the call has a decoder (decision 10).
 */
import { expect } from "bun:test";
import { AccessName, RecordId, Surreal, SurrealUnsuccessfulApiError } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { run, suite, Target } from "../../harness.ts";
import { inPage } from "../../harness-host.ts";
import type { ServerGate } from "../../server-version.ts";

/** `DEFINE API` and `api::invoke`: SurrealDB 3.0.0 and later. */
const definedApis: ServerGate = {
    from: "3.0.0",
    reason: "the server has no DEFINE API, so 3.0 answers SurrealUnsupportedFeatureError, as 2.2.2's feature check refuses",
};

const Payload = Schema.Struct({ foo: Schema.String });

/** The endpoints of 2.x's `defineMockApi`. */
const defineMockApi = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query(`
        DEFINE API '/identity'
            FOR get THEN { RETURN { body: NONE, headers: $request.headers }; }
            FOR post THEN { RETURN { body: $request.body, headers: $request.headers }; };
        DEFINE API '/nested/path' FOR get THEN { RETURN { body: "nested" }; };
        DEFINE API '/params' FOR get THEN { RETURN { body: $request.query, headers: $request.headers }; };
        DEFINE API '/error' FOR get, post THEN { RETURN { status: 500 }; };
    `);
});

run(
    suite({
        name: "api",
        tests: [
            {
                name: "invoke",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineMockApi;
                    const body = { foo: "bar" };
                    const response = yield* db
                        .api()
                        .invoke("/identity", { body, method: "post", decoder: Payload });
                    expect(response).toMatchObject({ body, status: 200, ok: true });
                }),
            },
            {
                name: "global headers",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineMockApi;
                    const api = db.api().header("X-Test", "test");
                    const response = yield* api.invoke("/identity");
                    expect(response).toMatchObject({ status: 200, headers: { "x-test": "test" } });
                }),
            },
            {
                name: "request headers",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineMockApi;
                    const response = yield* db
                        .api()
                        .invoke("/identity", { headers: { "X-Test": "test" } });
                    expect(response).toMatchObject({ status: 200, headers: { "x-test": "test" } });
                }),
            },
            {
                name: "request params",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineMockApi;
                    const response = yield* db
                        .api()
                        .invoke("/params", { query: { hello: "world", foo: "bar" } });
                    expect(response).toMatchObject({
                        body: { foo: "bar", hello: "world" },
                        status: 200,
                    });
                }),
            },
            {
                name: "method specific",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineMockApi;
                    const api = db.api<{ "/identity": { get: [undefined, undefined] } }>();
                    const response = yield* api.get("/identity");
                    expect(response).toMatchObject({ headers: {}, status: 200 });
                    expect(response.body).toBeUndefined();
                }),
            },
            {
                name: "value",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineMockApi;
                    const api = db.api();
                    const body = { foo: "bar" };
                    // Successful
                    const value = yield* api.invoke("/identity", {
                        body,
                        method: "post",
                        value: true,
                        decoder: Payload,
                    });
                    expect(value.foo).toEqual("bar");
                    // Unsuccessful
                    const failed = yield* Effect.match(
                        api.invoke("/error", { body, method: "post", value: true }),
                        { onFailure: (error) => error, onSuccess: () => undefined },
                    );
                    expect(failed).toBeInstanceOf(SurrealUnsuccessfulApiError);
                    expect(failed).toMatchObject({ status: 500, path: "/error", method: "post" });
                    expect(failed).toBeInstanceOf(SurrealUnsuccessfulApiError);
                    expect(failed).toMatchObject({ status: 500, path: "/error", method: "post" });
                }),
            },
            {
                name: "prefix",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineMockApi;
                    const response = yield* db.api({ prefix: "/nested" }).invoke("/path");
                    expect(response).toMatchObject({ body: "nested", headers: {}, status: 200 });
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "api in a transaction",
        needs: ["transactions"],
        tests: [
            {
                name: "joins the transaction it is invoked in",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`
                        DEFINE TABLE person SCHEMALESS;
                        DEFINE API '/touch' FOR get THEN {
                            CREATE person:api;
                            RETURN { status: 200, body: true };
                        };
                    `);
                    const touched = new RecordId("person", "api");
                    // The body fails after its checks, so the transaction is cancelled.
                    const ended = yield* Effect.exit(
                        db.withTransaction((tx) =>
                            Effect.gen(function* () {
                                const response = yield* tx.api().get("/touch");
                                expect(response.status).toBe(200);
                                expect(yield* tx.select(touched)).toBeDefined();
                                expect(yield* db.select(touched)).toBeUndefined();
                                return yield* new SurrealUnsuccessfulApiError({
                                    path: "/touch",
                                    method: "get",
                                    status: 0,
                                    headers: {},
                                    body: "cancel",
                                });
                            }),
                        ),
                    );
                    expect(ended._tag).toBe("Failure");
                    expect(yield* db.select(touched)).toBeUndefined();
                }),
            },
        ],
    }),
);

/** 2.x's `defineMockApi` for a remote server: the bodies go as CBOR through the endpoint. */
const defineEndpointApi = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query(`
        DEFINE API '/identity'
            FOR get MIDDLEWARE api::res::body('cbor')
                THEN { RETURN { body: NONE, headers: $request.headers }; }
            FOR post MIDDLEWARE api::req::body('cbor'), api::res::body('cbor')
                THEN { RETURN { body: $request.body, headers: $request.headers }; };
        DEFINE API '/nested/path' FOR get MIDDLEWARE api::res::body('cbor')
            THEN { RETURN { body: "nested" }; };
        DEFINE API '/params' FOR get MIDDLEWARE api::res::body('cbor')
            THEN { RETURN { body: $request.query }; };
        DEFINE API '/error' FOR get THEN { RETURN { status: 500 }; };
    `);
});

run(
    suite({
        name: "api through the endpoint",
        needs: ["endpoints"],
        tests: [
            {
                name: "invoke, with its body, through /api",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineEndpointApi;
                    const body = { foo: "bar" };
                    const response = yield* db
                        .api({ endpoint: true })
                        .invoke("/identity", { body, method: "post", decoder: Payload });
                    expect(response).toMatchObject({ body, status: 200, ok: true });
                }),
            },
            {
                name: "request params and prefix, through /api",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineEndpointApi;
                    const params = yield* db
                        .api({ endpoint: true })
                        .get("/params", { query: { hello: "world" }, value: true });
                    expect(params).toEqual({ hello: "world" });
                    const nested = yield* db
                        .api({ endpoint: true, prefix: "/nested" })
                        .get("/path", { value: true });
                    expect(nested).toBe("nested");
                }),
            },
            {
                name: "a call through /api runs as the user the session signed in as",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const target = yield* Target;
                    yield* db.query(`
                        CREATE user:ada;
                        DEFINE ACCESS user ON DATABASE TYPE RECORD
                            SIGNIN (SELECT * FROM type::record('user', $id));
                        DEFINE API '/whoami' FOR get MIDDLEWARE api::res::body('cbor')
                            THEN { RETURN { body: <string>$auth.id }; };
                    `);
                    yield* db.signin({
                        access: AccessName("user"),
                        namespace: target.namespace,
                        database: target.database,
                        variables: { id: "ada" },
                    });
                    const whoami = yield* db
                        .api({ endpoint: true })
                        .get("/whoami", { value: true });
                    expect(whoami).toBe("user:ada");
                }),
            },
            {
                name: "a JSON body through /api, and its JSON answer read by a decoder",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`
                        DEFINE API '/json' FOR post
                            MIDDLEWARE api::req::body('json'), api::res::body('json')
                            THEN { RETURN { body: $request.body }; };
                    `);
                    // A Standard Schema that reads JSON text: the client parses no JSON itself.
                    const parsed = (text: string): unknown => JSON.parse(text);
                    const fromJson = {
                        "~standard": {
                            version: 1,
                            vendor: "test",
                            validate: (input: unknown) =>
                                typeof input === "string"
                                    ? { value: parsed(input) }
                                    : { issues: [{ message: "not text" }] },
                        },
                    } as const;
                    const echoed = yield* db.api({ endpoint: true }).post("/json", {
                        body: { a: 1 },
                        headers: { "Content-Type": "application/json" },
                        decoder: fromJson,
                        value: true,
                    });
                    expect(echoed).toEqual({ a: 1 });
                }),
            },
            {
                name: "invocation carries handler headers a cross-origin endpoint can hide",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`
                        DEFINE API '/tea' FOR get MIDDLEWARE api::res::body('cbor')
                            THEN { RETURN { headers: { 'x-why': 'tea' }, body: 1 }; };
                    `);
                    const invoked = yield* db.api().get("/tea");
                    const reached = yield* db.api({ endpoint: true }).get("/tea");
                    expect(invoked.headers["x-why"]).toBe("tea");
                    expect(reached.status).toBe(200);
                    expect(reached.body).toEqual(invoked.body);
                    if (inPage) expect(reached.headers["x-why"]).toBeUndefined();
                    else expect(reached.headers["x-why"]).toBe("tea");
                    // Choose invocation up front when a header is required. Replaying a
                    // write for an unavailable header could execute the handler twice.
                    expect(reached.headers["x-why"] ?? invoked.headers["x-why"]).toBe("tea");
                }),
            },
            {
                name: "a binary upload returns a receipt in the body even when the header is hidden",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`
                        DEFINE TABLE receipt SCHEMALESS;
                        DEFINE API '/upload' FOR post
                            MIDDLEWARE api::req::body('cbor'), api::res::body('cbor')
                            THEN {
                                CREATE receipt;
                                RETURN { status: 200, headers: { 'x-receipt': 'received' },
                                    body: { receipt: 'received', payload: $request.body.bytes } };
                            };
                    `);
                    const bytes = new Uint8Array([0, 1, 127, 128, 255]);
                    const invoked = yield* db.api().post("/upload", {
                        body: new CborCodec({}).encode({ bytes }),
                        headers: { "content-type": "application/cbor" },
                    });
                    const reached = yield* db
                        .api({ endpoint: true })
                        .post("/upload", { body: { bytes } });
                    expect(invoked).toMatchObject({ status: 200 });
                    expect(invoked.headers["x-receipt"]).toBe("received");
                    if (inPage) expect(reached.headers["x-receipt"]).toBeUndefined();
                    else expect(reached.headers["x-receipt"]).toBe("received");
                    for (const response of [invoked, reached]) {
                        expect(response.status).toBe(200);
                        expect(response.body).toEqual({
                            receipt: "received",
                            payload: bytes.buffer,
                        });
                    }
                    expect(yield* db.query("RETURN count(SELECT * FROM receipt)")).toEqual([2]);
                }),
            },
            {
                name: "a CBOR body answers api::invoke and /api alike, for one decoder",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineEndpointApi;
                    // The response middleware serialises the body as CBOR on both routes.
                    const options = { decoder: Schema.String, value: true } as const;
                    const invoked = yield* db.api().get("/nested/path", options);
                    const reached = yield* db.api({ endpoint: true }).get("/nested/path", options);
                    expect(invoked).toBe("nested");
                    expect(reached).toBe("nested");
                }),
            },
            {
                name: "value, through /api",
                server: definedApis,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineEndpointApi;
                    const failed = yield* Effect.match(
                        db.api({ endpoint: true }).get("/error", { value: true }),
                        { onFailure: (error) => error, onSuccess: () => undefined },
                    );
                    expect(failed).toBeInstanceOf(SurrealUnsuccessfulApiError);
                    expect(failed).toMatchObject({ status: 500, path: "/error", method: "get" });
                }),
            },
        ],
    }),
);
