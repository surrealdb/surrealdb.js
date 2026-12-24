/**
 * What `api` sends for three things the rows of `SurrealApi` claim and `unit/client/api.test.ts`
 * does not pin: `header(name, null)` removes the header, so it is not sent at all; a call's own
 * header wins over one of the same name on the `SurrealApi` value, as 2.2.2's `ApiPromise#header`
 * did over its instance's; and `invoke` with no method sends `get`, as 2.2.2's did.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import type { Call } from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "../client/scripted.ts";

const routeOn = (transport: Route["transport"]): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit: Effect.void,
});

const okResponse = { status: 200, headers: {}, body: null };

/** The request of an `api::invoke` call: its second binding. */
const requestOf = (call: Call | undefined): unknown => {
    const [text, bindings] = call?.params ?? [];
    const names = [...String(text).matchAll(/\$(\w+)/g)].map((match) => match[1] ?? "");
    const name = names[1];
    return typeof bindings === "object" && bindings !== null && name !== undefined
        ? Reflect.get(bindings, name)
        : undefined;
};

const headersOf = (call: Call | undefined): unknown => {
    const request = requestOf(call);
    return typeof request === "object" && request !== null
        ? Reflect.get(request, "headers")
        : undefined;
};

describe("the headers and the method an api call sends", () => {
    test("header(name, null) removes the header: it is not sent at all", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok(okResponse)]));
        const api = queryable<never>(routeOn(transport))
            .api({ headers: { keep: "1", drop: "2" } })
            .header("drop", null);
        await Effect.runPromise(api.get("/a"));
        expect(headersOf(calls[0])).toStrictEqual({ keep: "1" });
    });

    test("a call's header wins over one of the same name on the api value", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok(okResponse)]));
        const api = queryable<never>(routeOn(transport))
            .api({ headers: { "x-who": "value" } })
            .header("x-also", "value");
        await Effect.runPromise(api.get("/a", { headers: { "x-who": "call", "x-also": "call" } }));
        expect(headersOf(calls[0])).toStrictEqual({ "x-who": "call", "x-also": "call" });
    });

    test("invoke with no method sends get", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok(okResponse)]));
        await Effect.runPromise(queryable<never>(routeOn(transport)).api().invoke("/a"));
        expect(requestOf(calls[0])).toMatchObject({ method: "get" });
    });
});
