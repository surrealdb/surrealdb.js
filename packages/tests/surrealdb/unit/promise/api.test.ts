/**
 * `api` in the Promise facade, over the real core and the scripted transport: each call is the
 * core's, a typed failure rejects with the core's own instance, `header` gives a new value, and
 * `signal` and `timeout` are the facade's and do not reach the endpoint.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import {
    SurrealDecodeError,
    SurrealEncodeError,
    SurrealUnsuccessfulApiError,
} from "@surrealdb/effect";
import { Effect, Layer, Schema } from "effect";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import * as TestTransport from "../../../../sdk/src/testing/index.ts";
import type { EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";
import { reason } from "./support.ts";

/** The requests every `api::invoke` sent, by their bindings. */
const answering = (response: unknown, sent: Array<unknown>) =>
    Core.Surreal.layer().pipe(
        Layer.provide(
            TestTransport.layer({
                script: {
                    query: (call) => {
                        sent.push(call.params[1]);
                        return Effect.succeed([{ status: "OK", time: "1ms", result: response }]);
                    },
                },
            }),
        ),
    );

const requests = (sent: ReadonlyArray<unknown>) =>
    sent.map((bindings) =>
        typeof bindings === "object" && bindings !== null
            ? Object.values(bindings).find((value) => typeof value === "object")
            : undefined,
    );

describe("api in the Promise facade", () => {
    test("a call resolves with the response, and value with its body", async () => {
        const sent: Array<unknown> = [];
        const response = { status: 200, headers: {}, body: ["ada"] };
        await using db = await Facade.SurrealClient.connect(answering(response, sent));
        const api = db.api({ prefix: "v1" });
        expect(await api.get("/users")).toEqual({ ok: true, ...response });
        expect(await api.get("/users", { value: true })).toEqual(["ada"]);
        expect(
            await api.post("/users", { value: true, decoder: Schema.Array(Schema.String) }),
        ).toEqual(["ada"]);
    });

    test("an unsuccessful status rejects with the core's SurrealUnsuccessfulApiError", async () => {
        const sent: Array<unknown> = [];
        await using db = await Facade.SurrealClient.connect(
            answering({ status: 403, headers: {}, body: "no" }, sent),
        );
        const rejected = await reason(db.api().get("/secret", { value: true }));
        expect(rejected).toBeInstanceOf(SurrealUnsuccessfulApiError);
        expect(rejected).toMatchObject({ path: "/secret", status: 403, body: "no" });
        const decoded = await reason(
            Facade.SurrealClient.connect(
                answering({ status: 200, headers: {}, body: "text" }, []),
            ).then((other) =>
                other
                    .api()
                    .get("/a", { decoder: Schema.Number })
                    .finally(() => other.close()),
            ),
        );
        expect(decoded).toBeInstanceOf(SurrealDecodeError);
    });

    test("header gives a new value, and signal and timeout do not reach the endpoint", async () => {
        const sent: Array<unknown> = [];
        await using db = await Facade.SurrealClient.connect(
            answering({ status: 200, headers: {} }, sent),
        );
        const plain = db.api();
        const named = plain.header("x-app", "a");
        const signal = new AbortController().signal;
        await named.get("/a", { signal, timeout: 1000, query: { q: "1" } });
        await plain.get("/a");
        expect(requests(sent)).toEqual([
            { method: "get", headers: { "x-app": "a" }, query: { q: "1" } },
            { method: "get", headers: {}, query: {} },
        ]);
    });

    test("requestTimeout is the call's own limit, carried to the query, and not sent", async () => {
        const limits: Array<unknown> = [];
        const sent: Array<unknown> = [];
        const layer = Core.Surreal.layer().pipe(
            Layer.provide(
                TestTransport.layer({
                    script: {
                        query: (call) => {
                            limits.push(call.timeout);
                            sent.push(call.params[1]);
                            return Effect.succeed([
                                { status: "OK", time: "1ms", result: { status: 200, headers: {} } },
                            ]);
                        },
                    },
                }),
            ),
        );
        await using db = await Facade.SurrealClient.connect(layer);
        await db.api().get("/a", { requestTimeout: "2 minutes" });
        await db.api().get("/a");
        expect(limits).toEqual(["2 minutes", undefined]);
        expect(requests(sent)).toEqual([
            { method: "get", headers: {}, query: {} },
            { method: "get", headers: {}, query: {} },
        ]);
    });

    test("an aborted signal rejects with its reason, and nothing is sent", async () => {
        const sent: Array<unknown> = [];
        await using db = await Facade.SurrealClient.connect(
            answering({ status: 200, headers: {} }, sent),
        );
        const controller = new AbortController();
        controller.abort(new Error("stop"));
        const rejected = await reason(db.api().get("/a", { signal: controller.signal }));
        expect(rejected).toBe(controller.signal.reason);
        expect(sent).toEqual([]);
    });

    test("the endpoint form goes to /api/:ns/:db, through the core's endpoints", async () => {
        const requests: Array<EndpointRequest> = [];
        const layer = Core.Surreal.layer({
            namespace: Core.Namespace("shop"),
            database: Core.Database("main"),
        }).pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    endpoints: (request) => {
                        requests.push(request);
                        return Effect.succeed({
                            status: 200,
                            contentType: "text/plain",
                            body: new TextEncoder().encode("hi"),
                        });
                    },
                }),
            ),
        );
        await using db = await Facade.SurrealClient.connect(layer);
        expect(await db.api({ endpoint: true }).get("/greet", { value: true })).toBe("hi");
        expect(requests.map((request) => [request.method, request.path])).toEqual([
            ["GET", "/api/shop/main/greet"],
        ]);
    });

    test("in a transaction's body, a call joins the transaction", async () => {
        const transactions: Array<unknown> = [];
        const layer = Core.Surreal.layer().pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    script: {
                        query: (call) => {
                            transactions.push(call.transaction);
                            return Effect.succeed([
                                { status: "OK", time: "1ms", result: { status: 200, headers: {} } },
                            ]);
                        },
                    },
                }),
            ),
        );
        await using db = await Facade.SurrealClient.connect(layer);
        await db.withTransaction(async (tx) => {
            await tx.api().get("/inside");
        });
        await db.api().get("/outside");
        expect(transactions.length).toBe(2);
        expect(typeof transactions[0]).toBe("string");
        expect(transactions[1]).toBeUndefined();
    });

    test("request refuses a body with the core's SurrealEncodeError, and header(name, null) removes", async () => {
        const sent: Array<unknown> = [];
        await using db = await Facade.SurrealClient.connect(
            answering({ status: 200, headers: {} }, sent),
        );
        const rejected = await reason(
            db.api().post("/users", {
                body: { name: 1 },
                request: Schema.Struct({ name: Schema.String }),
            }),
        );
        expect(rejected).toBeInstanceOf(SurrealEncodeError);
        expect(sent).toEqual([]);
        await db
            .api({ headers: { "x-app": "a" } })
            .header("x-app", null)
            .get("/users");
        expect(requests(sent)).toEqual([{ method: "get", headers: {}, query: {} }]);
    });
});
