/**
 * Run-time tests of `api`, the custom API endpoints, over a scripted transport. What the types
 * prove (the paths, the methods and the bodies a definition allows, each call's answer, error
 * union and requirements) is in `typecheck/client/api.ts`; these cover what a type cannot: what is
 * sent, how a response is read, `value`, the decoder, `header`, and the version gate.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import {
    SurrealDecodeError,
    SurrealEncodeError,
    SurrealProtocolError,
    SurrealUnsuccessfulApiError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
} from "../../../../sdk/src/errors.ts";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import type { Call } from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";

const routeOn = (transport: Route["transport"], admit: Route["admit"] = Effect.void): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit,
});

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

/** A transport whose every query is answered with this response. */
const answering = (response: unknown) => scripted(() => Effect.succeed([ok(response)]));

/** The path and the request of an `api::invoke` call, read from its text and bindings. */
const invocation = (call: Call | undefined) => {
    expect(call?.method).toBe("query");
    const [text, bindings] = call?.params ?? [];
    expect(text).toMatch(/^api::invoke\(\$\w+, \$\w+\)$/);
    const names = [...String(text).matchAll(/\$(\w+)/g)].map((match) => match[1] ?? "");
    const value = (name: string | undefined) =>
        typeof bindings === "object" && bindings !== null && name !== undefined
            ? Reflect.get(bindings, name)
            : undefined;
    return { path: value(names[0]), request: value(names[1]) };
};

const okResponse = { status: 200, headers: { "content-type": "application/json" }, body: [1, 2] };

describe("api", () => {
    test("get sends api::invoke with the path, the method, the headers and the query", async () => {
        const { transport, calls } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api({
            prefix: "/v1",
            headers: { "x-app": "a" },
        });
        const response = await Effect.runPromise(
            api.get("/users/", { headers: { "x-call": "b" }, query: { page: "2" } }),
        );
        expect(response).toEqual({ ok: true, ...okResponse });
        expect(calls.length).toBe(1);
        expect(invocation(calls[0])).toEqual({
            path: "/v1/users",
            request: {
                method: "get",
                headers: { "x-app": "a", "x-call": "b" },
                query: { page: "2" },
            },
        });
    });

    test("each method sends its name, and a body only when there is one", async () => {
        const { transport, calls } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api();
        await Effect.runPromise(api.post("/a", { body: { name: "ada" } }));
        await Effect.runPromise(api.put("/a", { body: 1 }));
        await Effect.runPromise(api.delete("/a"));
        await Effect.runPromise(api.patch("/a", { body: [1] }));
        await Effect.runPromise(api.trace("/a"));
        await Effect.runPromise(api.invoke("a", { method: "head" }));
        const requests = calls.map((call) => invocation(call).request);
        expect(requests).toEqual([
            { method: "post", headers: {}, query: {}, body: { name: "ada" } },
            { method: "put", headers: {}, query: {}, body: 1 },
            { method: "delete", headers: {}, query: {} },
            { method: "patch", headers: {}, query: {}, body: [1] },
            { method: "trace", headers: {}, query: {} },
            { method: "head", headers: {}, query: {} },
        ]);
        expect(invocation(calls[5]).path).toBe("/a");
    });

    test("header gives a new value and leaves the one it was called on as it was", async () => {
        const { transport, calls } = answering(okResponse);
        const plain = queryable<never>(routeOn(transport)).api({
            headers: { keep: "1", drop: "2" },
        });
        const changed = plain.header("x-new", "3").header("drop", null);
        await Effect.runPromise(changed.get("/a"));
        await Effect.runPromise(plain.get("/a"));
        expect(invocation(calls[0]).request).toMatchObject({
            headers: { keep: "1", "x-new": "3" },
        });
        expect(invocation(calls[1]).request).toMatchObject({ headers: { keep: "1", drop: "2" } });
        expect(Object.isFrozen(plain)).toBe(true);
    });

    test("a header's name has no case: one spelling is sent, and null removes any", async () => {
        const { transport, calls } = answering(okResponse);
        const tenant = queryable<never>(routeOn(transport)).api({
            headers: { "X-Tenant": "alice", "X-Version": "v1" },
        });
        await Effect.runPromise(tenant.header("x-tenant", null).get("/a"));
        await Effect.runPromise(
            tenant.header("X-VERSION", "upper").get("/a", { headers: { "x-version": "call" } }),
        );
        expect(calls.map((call) => invocation(call).request.headers)).toEqual([
            { "x-version": "v1" },
            { "x-tenant": "alice", "x-version": "call" },
        ]);
    });

    test("value answers the body of a successful response", async () => {
        const { transport } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api();
        expect(await Effect.runPromise(api.get("/a", { value: true }))).toEqual([1, 2]);
    });

    test("value fails with SurrealUnsuccessfulApiError on a status outside 200 to 299", async () => {
        const response = { status: 404, headers: { "x-reason": "gone" }, body: "missing" };
        const { transport } = answering(response);
        const api = queryable<never>(routeOn(transport)).api({ prefix: "v1" });
        const error = errorOf(await Effect.runPromiseExit(api.post("/a", { value: true })));
        expect(error).toBeInstanceOf(SurrealUnsuccessfulApiError);
        // Every field 2.2.2's UnsuccessfulApiError kept, the answer's headers among them.
        expect(
            error instanceof SurrealUnsuccessfulApiError
                ? {
                      path: error.path,
                      method: error.method,
                      status: error.status,
                      headers: error.headers,
                      body: error.body,
                  }
                : undefined,
        ).toEqual({
            path: "/v1/a",
            method: "post",
            status: 404,
            headers: { "x-reason": "gone" },
            body: "missing",
        });
        // Without `value` the response is answered, whatever its status.
        const answered: unknown = await Effect.runPromise(api.post("/a"));
        expect(answered).toEqual({ ok: false, ...response });
    });

    test("the decoder reads the body of a successful response, and not of another", async () => {
        const decoder = Schema.Array(Schema.Number);
        const good = queryable<never>(routeOn(answering(okResponse).transport)).api();
        expect(await Effect.runPromise(good.get("/a", { decoder, value: true }))).toEqual([1, 2]);
        const bad = queryable<never>(
            routeOn(answering({ status: 200, headers: {}, body: "text" }).transport),
        ).api();
        const error = errorOf(await Effect.runPromiseExit(bad.get("/a", { decoder })));
        expect(error).toBeInstanceOf(SurrealDecodeError);
        const failed = queryable<never>(
            routeOn(answering({ status: 500, headers: {}, body: "text" }).transport),
        ).api();
        // The body of a failed response is not the decoder's type: it is read as `unknown`.
        const answered: unknown = await Effect.runPromise(failed.get("/a", { decoder }));
        expect(answered).toEqual({
            ok: false,
            status: 500,
            headers: {},
            body: "text",
        });
    });

    test("an answer without a numeric status is a protocol error", async () => {
        const { transport } = answering({ body: 1 });
        const api = queryable<never>(routeOn(transport)).api();
        const error = errorOf(await Effect.runPromiseExit(api.get("/a")));
        expect(error).toBeInstanceOf(SurrealProtocolError);
        expect(error).toMatchObject({ reason: "unexpected-answer" });
    });

    test("a server before 3.0 sends nothing but its version, and the call fails", async () => {
        const { transport, calls } = scripted(() => Effect.succeed("surrealdb-2.3.7"));
        const api = queryable<never>(routeOn({ ...transport, supports: () => false })).api();
        const error = errorOf(await Effect.runPromiseExit(api.get("/a")));
        expect(error).toBeInstanceOf(SurrealUnsupportedFeatureError);
        expect(error).toMatchObject({ feature: "api", version: "surrealdb-2.3.7" });
        expect(calls.map((call) => call.method)).toEqual(["version"]);
    });

    test("a call that is not admitted sends nothing", async () => {
        const { transport, calls } = answering(okResponse);
        const refused = Effect.fail(new SurrealUsageError({ reason: "session-closed" }));
        const api = queryable<never>(routeOn(transport, refused)).api();
        const error = errorOf(await Effect.runPromiseExit(api.get("/a")));
        expect(error).toBeInstanceOf(SurrealUsageError);
        expect(calls).toEqual([]);
    });

    test("request checks the body first and sends what it gives", async () => {
        const { transport, calls } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api();
        // A Standard Schema that reads a number from its text: what it gives is what is sent.
        const request = {
            "~standard": {
                version: 1,
                vendor: "test",
                validate: (input: unknown) => ({
                    value: { n: Number(Reflect.get(Object(input), "n")) },
                }),
            },
        } as const;
        await Effect.runPromise(api.post("/a", { body: { n: "2" }, request }));
        expect(invocation(calls[0]).request).toMatchObject({ body: { n: 2 } });
    });

    test("a body the request decoder refuses fails with SurrealEncodeError, nothing sent", async () => {
        const { transport, calls } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api();
        const request = Schema.Struct({ n: Schema.Number });
        const error = errorOf(
            await Effect.runPromiseExit(api.invoke("/a", { body: { n: "x" }, request })),
        );
        expect(error).toBeInstanceOf(SurrealEncodeError);
        expect(error).toMatchObject({ path: "body" });
        expect(calls).toEqual([]);
    });

    test("a header or a parameter that is not text, from untyped code, fails at its name, nothing sent", async () => {
        const { transport, calls } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api();
        // The types refuse a value that is not text; untyped JavaScript can still give one.
        const headers: Record<string, string> = {};
        Reflect.set(headers, "x-count", 1);
        const query: Record<string, string> = {};
        Reflect.set(query, "page", 2);
        const header = errorOf(await Effect.runPromiseExit(api.get("/a", { headers })));
        const parameter = errorOf(await Effect.runPromiseExit(api.get("/a", { query })));
        expect(header).toBeInstanceOf(SurrealEncodeError);
        expect(header).toMatchObject({ path: "headers.x-count", cause: { reason: "not-text" } });
        expect(parameter).toMatchObject({ path: "query.page", cause: { reason: "not-text" } });
        const own = errorOf(
            await Effect.runPromiseExit(
                queryable<never>(routeOn(transport)).api({ headers }).get("/a"),
            ),
        );
        expect(own).toMatchObject({ path: "headers.x-count", cause: { reason: "not-text" } });
        expect(calls).toEqual([]);
    });

    test("a response without a body keeps its body key, as 2.2.2's did", async () => {
        const { transport } = answering({ status: 204, headers: {} });
        const response = await Effect.runPromise(
            queryable<never>(routeOn(transport)).api().get("/a"),
        );
        expect("body" in response).toBe(true);
        expect(response.body).toBeUndefined();
    });

    test("a falsy body is still sent by api::invoke", async () => {
        const { transport, calls } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api();
        for (const body of [0, false, ""]) await Effect.runPromise(api.post("/a", { body }));
        expect(calls.map((call) => Reflect.get(Object(invocation(call).request), "body"))).toEqual([
            0,
            false,
            "",
        ]);
    });

    test("a call's own header replaces the API's header of the same name, as 2.2.2 merged them", async () => {
        const { transport, calls } = answering(okResponse);
        const api = queryable<never>(routeOn(transport)).api({ headers: { "x-app": "a" } });
        await Effect.runPromise(api.get("/a", { headers: { "x-app": "b" } }));
        expect(invocation(calls[0]).request).toMatchObject({ headers: { "x-app": "b" } });
    });

    test("only a status from 200 to 299 is ok: 199 and 300 are not, and value fails on both", async () => {
        for (const status of [199, 300]) {
            const { transport } = answering({ status, headers: {}, body: "moved" });
            const api = queryable<never>(routeOn(transport)).api();
            const response = await Effect.runPromise(api.get("/a"));
            expect(response.ok).toBe(false);
            const error = errorOf(await Effect.runPromiseExit(api.get("/a", { value: true })));
            expect(error).toMatchObject({ _tag: "SurrealUnsuccessfulApiError", status });
        }
        const { transport } = answering({ status: 299, headers: {} });
        const response = await Effect.runPromise(
            queryable<never>(routeOn(transport)).api().get("/a"),
        );
        expect(response.ok).toBe(true);
    });

    test("a header of the answer that is not text is left out of the response", async () => {
        const { transport } = answering({ status: 200, headers: { kept: "1", dropped: 2 } });
        const response = await Effect.runPromise(
            queryable<never>(routeOn(transport)).api().get("/a"),
        );
        expect(response.headers).toEqual({ kept: "1" });
    });

    test("a body that comes as bytes is read by its content type, as through the endpoint", async () => {
        const bytes = new TextEncoder().encode("hello");
        const read = async (headers: Readonly<Record<string, string>>) => {
            const { transport } = answering({ status: 200, headers, body: bytes });
            const response = await Effect.runPromise(
                queryable<never>(routeOn(transport)).api().get("/a"),
            );
            return response.body;
        };
        expect(await read({ "Content-Type": "text/plain; charset=utf-8" })).toBe("hello");
        expect(await read({ "content-type": "application/octet-stream" })).toEqual(bytes);
        expect(await read({})).toEqual(bytes);
    });

    test("a call with no method is a get, and one with no body sends no body key", async () => {
        const { transport, calls } = answering(okResponse);
        await Effect.runPromise(queryable<never>(routeOn(transport)).api().invoke("/a"));
        const { request } = invocation(calls[0]);
        expect(request).toMatchObject({ method: "get" });
        expect(Object.keys(Object(request))).not.toContain("body");
    });
});
