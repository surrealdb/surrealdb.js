/**
 * `api({ endpoint: true })`: each call goes to the server's `/api/:namespace/:database` endpoint
 * through `Capability.Endpoints`, as 2.2.2's calls over HTTP did (`apiOverHttp`), and not through
 * `api::invoke`. On the scripted transport, which grants the endpoints with a script: what is sent,
 * how the answer is read by its content type, and what is refused before anything is sent.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealEncodeError, SurrealUsageError } from "../../../../sdk/src/errors.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";
import {
    connection,
    type EndpointAnswer,
    type EndpointRequest,
} from "../../../../sdk/src/transport/Transport.ts";

const cbor = new CborCodec({});

/** The client on a scripted transport whose endpoints answer `answer`, recording each request. */
const client = (
    answer: EndpointAnswer,
    requests: Array<EndpointRequest>,
    selected: { readonly namespace?: Namespace; readonly database?: Database } = {
        namespace: Namespace("shop"),
        database: Database("main"),
    },
) =>
    Surreal.layer(selected).pipe(
        Layer.provideMerge(
            TestTransport.layer({
                endpoints: (request) => {
                    requests.push(request);
                    return Effect.succeed(answer);
                },
            }),
        ),
    );

const cborAnswer = (status: number, body: unknown): EndpointAnswer => ({
    status,
    contentType: "application/cbor",
    body: cbor.encode(body),
});

/** Runs a program on the client, and gives how it ended and every query the transport got. */
const run = <A, E>(
    layer: ReturnType<typeof client>,
    program: Effect.Effect<
        A,
        E,
        Surreal | TestTransport.TestTransport | Capability.Endpoints | Capability.Sessions
    >,
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const exit = yield* Effect.exit(program);
                const controls = yield* TestTransport.TestTransport;
                const queries = (yield* controls.received).filter(
                    (received) => received.call.method === "query",
                );
                return { exit, queries: queries.length };
            }),
        ).pipe(Effect.provide(layer)),
    );

const failure = (exit: Exit.Exit<unknown, unknown>) => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

describe("api through the endpoint", () => {
    test("a call goes to /api/:ns/:db with its query and headers, and no query is run", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit, queries } = await run(
            client(cborAnswer(201, { made: true }), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                const api = db.api({ endpoint: true, prefix: "v1", headers: { "x-app": "a" } });
                return yield* api.post("/users/", { body: { name: "Ada" }, query: { q: "1" } });
            }),
        );
        expect(Exit.isSuccess(exit) ? exit.value : failure(exit)).toEqual({
            ok: true,
            status: 201,
            headers: { "content-type": "application/cbor" },
            body: { made: true },
        });
        expect(queries).toBe(0);
        expect(requests.length).toBe(1);
        const [sent] = requests;
        expect(sent?.method).toBe("POST");
        expect(sent?.path).toBe("/api/shop/main/v1/users");
        expect(sent?.search).toEqual([["q", "1"]]);
        expect(sent?.headers).toEqual({ "x-app": "a", "Content-Type": "application/cbor" });
        const uploaded: unknown =
            sent?.body instanceof Uint8Array ? cbor.decode(sent.body) : sent?.body;
        expect(uploaded).toEqual({ name: "Ada" });
    });

    test("a JSON content type sends JSON, and a JSON answer is its text for a decoder", async () => {
        const requests: Array<EndpointRequest> = [];
        const json: EndpointAnswer = {
            status: 200,
            contentType: "application/json; charset=utf-8",
            body: new TextEncoder().encode('{"hello":"world"}'),
        };
        const { exit } = await run(
            client(json, requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.api({ endpoint: true }).put("/x", {
                    body: { n: 1 },
                    headers: { "Content-Type": "application/json" },
                    value: true,
                });
            }),
        );
        expect(Exit.isSuccess(exit) ? exit.value : failure(exit)).toBe('{"hello":"world"}');
        expect(requests[0]?.body).toBe('{"n":1}');
    });

    test("text is read as text, other bytes as bytes, and nothing as an undefined body", async () => {
        const answers: Array<EndpointAnswer> = [
            { status: 200, contentType: "text/plain", body: new TextEncoder().encode("hi") },
            { status: 200, contentType: "application/octet-stream", body: new Uint8Array([1, 2]) },
            { status: 204, contentType: null, body: new Uint8Array() },
        ];
        const bodies: Array<unknown> = [];
        for (const answer of answers) {
            const { exit } = await run(
                client(answer, []),
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* db.api({ endpoint: true }).get("/x");
                }),
            );
            bodies.push(Exit.isSuccess(exit) ? exit.value.body : failure(exit));
            // An empty answer keeps its `body` key, as 2.2.2's did.
            expect(Exit.isSuccess(exit) && "body" in exit.value).toBe(true);
        }
        expect(bodies).toEqual(["hi", new Uint8Array([1, 2]), undefined]);
    });

    test("a GET with a body, a dot segment, and no database are refused, nothing sent", async () => {
        const requests: Array<EndpointRequest> = [];
        const refused = async (
            program: Effect.Effect<unknown, unknown, Surreal | Capability.Endpoints>,
            selected?: { readonly namespace?: Namespace; readonly database?: Database },
        ) => {
            const { exit } = await run(client(cborAnswer(200, null), requests, selected), program);
            return failure(exit);
        };
        const getWithBody = await refused(
            Effect.flatMap(Surreal, (db) =>
                db.api({ endpoint: true }).invoke("/x", { method: "get", body: 1 }),
            ),
        );
        expect(getWithBody).toBeInstanceOf(SurrealEncodeError);
        expect(getWithBody).toMatchObject({
            path: "body",
            cause: { reason: "body-with-get-or-head" },
        });
        const dotted = await refused(
            Effect.flatMap(Surreal, (db) => db.api({ endpoint: true }).get("/a/../b")),
        );
        expect(dotted).toMatchObject({ path: "path", cause: { reason: "dot-segment" } });
        const unselected = await refused(
            Effect.flatMap(Surreal, (db) => db.api({ endpoint: true }).get("/a")),
            { namespace: Namespace("shop") },
        );
        expect(unselected).toBeInstanceOf(SurrealEncodeError);
        expect(unselected).toMatchObject({
            path: "namespace",
            cause: { reason: "no-namespace-or-database" },
        });
        const dottedNamespace = await refused(
            Effect.flatMap(Surreal, (db) => db.api({ endpoint: true }).get("/a")),
            { namespace: Namespace(".."), database: Database("main") },
        );
        expect(dottedNamespace).toMatchObject({
            path: "namespace",
            cause: { reason: "dot-segment" },
        });
        const unknownMethod = await refused(
            Effect.flatMap(Surreal, (db) =>
                db.api({ endpoint: true }).invoke("/x", { method: "brew" }),
            ),
        );
        expect(unknownMethod).toMatchObject({
            path: "method",
            cause: { reason: "unknown-method" },
        });
        expect(requests).toEqual([]);
    });

    test("without endpoint, the same call is api::invoke and the endpoint is not asked", async () => {
        const requests: Array<EndpointRequest> = [];
        const { queries } = await run(
            client(cborAnswer(200, null), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* Effect.exit(db.api().get("/x"));
            }),
        );
        expect(queries).toBe(1);
        expect(requests).toEqual([]);
    });

    test("a falsy body is still sent, as CBOR", async () => {
        const requests: Array<EndpointRequest> = [];
        for (const body of [0, false, ""]) {
            await run(
                client(cborAnswer(200, null), requests),
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* db.api({ endpoint: true }).post("/x", { body });
                }),
            );
        }
        const sent = requests.map((request): unknown =>
            request.body instanceof Uint8Array ? cbor.decode(request.body) : request.body,
        );
        expect(sent).toEqual([0, false, ""]);
    });

    // That the transports never send such a request again, on a session whose provider could
    // renew its token, is proved against a server, over WebSocket and HTTP, by
    // `integration/client/api-own-401.test.ts`.
    test("an API call marks its every status as the endpoint's own answer", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit } = await run(
            client(cborAnswer(401, "denied"), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.api({ endpoint: true }).get("/secret");
            }),
        );
        expect(Exit.isSuccess(exit) ? exit.value : failure(exit)).toMatchObject({
            ok: false,
            status: 401,
            body: "denied",
        });
        expect(requests.map((request) => request.ownAnswer)).toEqual([true]);
    });

    test("withRequestTimeout is the endpoint request's own deadline", async () => {
        const requests: Array<EndpointRequest> = [];
        await run(
            client(cborAnswer(200, null), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                const api = db.api({ endpoint: true });
                yield* api.get("/x").pipe(Surreal.withRequestTimeout("2 minutes"));
                yield* api.get("/x");
            }),
        );
        expect(requests.map((request) => request.timeout)).toEqual(["2 minutes", undefined]);
    });

    test("a call of a session that was detached is refused, and nothing is sent", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit } = await run(
            client(cborAnswer(200, null), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                const api = yield* Effect.scoped(
                    Effect.map(
                        db.newSession({ namespace: Namespace("shop"), database: Database("main") }),
                        (second) => second.api({ endpoint: true }),
                    ),
                );
                return yield* api.get("/x");
            }),
        );
        expect(failure(exit)).toBeInstanceOf(SurrealUsageError);
        expect(failure(exit)).toMatchObject({ reason: "session-closed" });
        expect(requests).toEqual([]);
    });

    test("the request carries its session's check, which refuses it once the session is detached", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit } = await run(
            client(cborAnswer(200, null), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* Effect.scoped(
                    Effect.flatMap(
                        db.newSession({ namespace: Namespace("shop"), database: Database("main") }),
                        (second) => second.api({ endpoint: true }).get("/x"),
                    ),
                );
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(requests.length).toBe(1);
        // Checked again when it is written: a transport that writes it after the detach refuses it.
        expect(requests[0]?.recheck()).toMatchObject({
            _tag: "SurrealUsageError",
            reason: "session-closed",
        });
    });

    test("every header of the answer is the response's, as 2.2.2 gave them", async () => {
        const answer: EndpointAnswer = {
            ...cborAnswer(200, 1),
            headers: { "content-type": "application/cbor", "x-why": "tea" },
        };
        const { exit } = await run(
            client(answer, []),
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.api({ endpoint: true }).get("/x");
            }),
        );
        expect(Exit.isSuccess(exit) ? exit.value.headers : failure(exit)).toEqual({
            "content-type": "application/cbor",
            "x-why": "tea",
        });
    });

    test("a session's request carries its session, and the client's own carries none", async () => {
        const requests: Array<EndpointRequest> = [];
        await run(
            client(cborAnswer(200, null), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* db.api({ endpoint: true }).get("/x");
                yield* Effect.scoped(
                    Effect.flatMap(
                        db.newSession({ namespace: Namespace("shop"), database: Database("main") }),
                        (second) => second.api({ endpoint: true }).get("/x"),
                    ),
                );
            }),
        );
        expect(requests.length).toBe(2);
        expect(requests[0]?.session).toBeUndefined();
        expect(requests[1]?.session).toBeDefined();
    });

    test("a dot segment as the namespace or the database is refused, nothing sent", async () => {
        const requests: Array<EndpointRequest> = [];
        for (const selected of [
            { namespace: Namespace(".."), database: Database("main") },
            { namespace: Namespace("shop"), database: Database(".") },
        ]) {
            const { exit } = await run(
                client(cborAnswer(200, null), requests, selected),
                Effect.flatMap(Surreal, (db) => db.api({ endpoint: true }).get("/x")),
            );
            expect(failure(exit)).toMatchObject({
                _tag: "SurrealEncodeError",
                path: "namespace",
            });
        }
        expect(requests).toEqual([]);
    });

    test("a method the endpoint does not know is refused, nothing sent", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit } = await run(
            client(cborAnswer(200, null), requests),
            Effect.flatMap(Surreal, (db) =>
                db.api({ endpoint: true }).invoke("/x", { method: "brew" }),
            ),
        );
        expect(failure(exit)).toMatchObject({ _tag: "SurrealEncodeError", path: "method" });
        expect(requests).toEqual([]);
    });

    test("a body that is not text or bytes is refused for a type not CBOR or JSON, nothing sent", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit } = await run(
            client(cborAnswer(200, null), requests),
            Effect.flatMap(Surreal, (db) =>
                db
                    .api({ endpoint: true })
                    .post("/x", { body: { a: 1 }, headers: { "Content-Type": "text/plain" } }),
            ),
        );
        expect(failure(exit)).toMatchObject({
            _tag: "SurrealEncodeError",
            path: "body",
            cause: { reason: "not-text-or-bytes-for-content-type" },
        });
        expect(requests).toEqual([]);
    });

    test("a body CBOR cannot encode fails at body with the codec's cause, nothing sent", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit } = await run(
            client(cborAnswer(200, null), requests),
            Effect.flatMap(Surreal, (db) =>
                db.api({ endpoint: true }).post("/x", { body: () => 1 }),
            ),
        );
        const error = failure(exit);
        expect(error).toBeInstanceOf(SurrealEncodeError);
        expect(error).toMatchObject({ path: "body", cause: { name: "WireValueError" } });
        expect(requests).toEqual([]);
    });

    test("the endpoints of another connection are refused, nothing sent", async () => {
        const requests: Array<EndpointRequest> = [];
        let foreignAsked = 0;
        const foreign = Layer.succeed(Capability.Endpoints, {
            capability: "endpoints",
            connection: connection(),
            request: () => {
                foreignAsked += 1;
                return Effect.succeed({ status: 200, contentType: null, body: new Uint8Array() });
            },
            stream: () => Stream.empty,
        });
        const { exit } = await run(
            client(cborAnswer(200, null), requests),
            Effect.flatMap(Surreal, (db) =>
                Effect.provide(db.api({ endpoint: true }).get("/x"), foreign),
            ),
        );
        expect(failure(exit)).toMatchObject({
            _tag: "SurrealUsageError",
            reason: "other-connection",
        });
        expect(foreignAsked).toBe(0);
        expect(requests).toEqual([]);
    });

    test("a caller's content type is kept, in any case, and +json types send JSON", async () => {
        const requests: Array<EndpointRequest> = [];
        await run(
            client(cborAnswer(200, null), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                const api = db.api({ endpoint: true });
                yield* api.post("/x", {
                    body: { n: 1 },
                    headers: { "content-type": "Application/JSON" },
                });
                yield* api.post("/x", {
                    body: { n: 2 },
                    headers: { "Content-Type": "application/vnd.shop+json" },
                });
            }),
        );
        expect(requests.map((request) => request.body)).toEqual(['{"n":1}', '{"n":2}']);
        // Kept as given, by the header's name in lower case, which has no case (RFC 9110).
        expect(requests.map((request) => request.headers)).toEqual([
            { "content-type": "Application/JSON" },
            { "content-type": "application/vnd.shop+json" },
        ]);
    });

    test("a HEAD with a body is refused, nothing sent", async () => {
        const requests: Array<EndpointRequest> = [];
        const { exit } = await run(
            client(cborAnswer(200, null), requests),
            Effect.flatMap(Surreal, (db) =>
                db.api({ endpoint: true }).invoke("/x", { method: "head", body: 1 }),
            ),
        );
        expect(failure(exit)).toMatchObject({ _tag: "SurrealEncodeError", path: "body" });
        expect(requests).toEqual([]);
    });

    test("a CBOR answer that cannot be read is a protocol error, and 300 is not ok", async () => {
        const garbled: EndpointAnswer = {
            status: 200,
            contentType: "application/cbor",
            body: new Uint8Array([0xff, 0xff, 0xff]),
        };
        const { exit } = await run(
            client(garbled, []),
            Effect.flatMap(Surreal, (db) => db.api({ endpoint: true }).get("/x")),
        );
        expect(failure(exit)).toMatchObject({
            _tag: "SurrealProtocolError",
            reason: "unreadable-frame",
        });
        const moved = await run(
            client(cborAnswer(300, null), []),
            Effect.flatMap(Surreal, (db) => db.api({ endpoint: true }).get("/x")),
        );
        expect(Exit.isSuccess(moved.exit) ? moved.exit.value.ok : failure(moved.exit)).toBe(false);
    });

    test("an api made before use goes to the namespace and database selected when it is called", async () => {
        const requests: Array<EndpointRequest> = [];
        await run(
            client(cborAnswer(200, null), requests),
            Effect.gen(function* () {
                const db = yield* Surreal;
                const api = db.api({ endpoint: true });
                yield* api.get("/x");
                yield* db.use({ namespace: Namespace("other"), database: Database("next") });
                yield* api.get("/x");
            }),
        );
        expect(requests.map((request) => request.path)).toEqual([
            "/api/shop/main/x",
            "/api/other/next/x",
        ]);
    });
});
