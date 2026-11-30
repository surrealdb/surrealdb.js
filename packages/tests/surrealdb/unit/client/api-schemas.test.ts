/**
 * Ported from 2.x `unit/schema-validation.test.ts`, its "api() schemas" part. 2.2.2's
 * `.request(schema)` is the option `request`, and `.response(schema)` the option `decoder`
 * (decision 9). A refused request body is `SurrealEncodeError`, nothing sent, and a refused
 * response body `SurrealDecodeError`, where 2.2.2 rejected with `SchemaValidationError`
 * (decision 25). Over a scripted transport.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { SurrealDecodeError, SurrealEncodeError } from "../../../../sdk/src/errors.ts";
import { queryable } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { ok, scripted } from "./scripted.ts";

const routeOn = (transport: Route["transport"]): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit: Effect.void,
});

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

const body = Schema.Struct({ name: Schema.String });

/** A transport that answers every query with this response, and the calls it was given. */
const replying = (status: number, responseBody: unknown) =>
    scripted(() => Effect.succeed([ok({ status, body: responseBody, headers: {} })]));

describe("api() schemas", () => {
    test("request() rejects an invalid body and sends nothing", async () => {
        const { transport, calls } = replying(200, null);
        const api = queryable<never>(routeOn(transport)).api();
        const error = errorOf(
            await Effect.runPromiseExit(api.post("/users", { body: {}, request: body })),
        );
        expect(error).toBeInstanceOf(SurrealEncodeError);
        expect(error).toMatchObject({ path: "body" });
        expect(calls).toHaveLength(0);
    });

    test("request() lets a valid body through", async () => {
        const { transport, calls } = replying(200, { name: "Ada" });
        const api = queryable<never>(routeOn(transport)).api();
        const response = await Effect.runPromise(
            api.post("/users", { body: { name: "Ada" }, request: body }),
        );
        expect(response.status).toBe(200);
        expect(calls).toHaveLength(1);
    });

    test("an asynchronous request schema is awaited", async () => {
        const { transport, calls } = replying(200, null);
        const api = queryable<never>(routeOn(transport)).api();
        const later = {
            "~standard": {
                version: 1,
                vendor: "test",
                validate: async (value: unknown) => ({ value }),
            },
        } as const;
        await Effect.runPromise(api.post("/users", { body: { name: "Ada" }, request: later }));
        expect(calls).toHaveLength(1);
    });

    test("response() validates the body, with and without value()", async () => {
        const good = queryable<never>(routeOn(replying(200, { name: "Ada" }).transport)).api();
        const user: { readonly name: string } = await Effect.runPromise(
            good.get("/users/1", { decoder: body, value: true }),
        );
        expect(user.name).toBe("Ada");
        const full = await Effect.runPromise(good.get("/users/1", { decoder: body }));
        expect(full.ok ? full.body?.name : undefined).toBe("Ada");

        const bad = queryable<never>(routeOn(replying(200, { nope: true }).transport)).api();
        const error = errorOf(await Effect.runPromiseExit(bad.get("/users/1", { decoder: body })));
        expect(error).toBeInstanceOf(SurrealDecodeError);
    });

    test("response() leaves the body of an unsuccessful response alone", async () => {
        const api = queryable<never>(
            routeOn(replying(404, { error: "not found" }).transport),
        ).api();
        const response = await Effect.runPromise(api.get("/users/9", { decoder: body }));
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: "not found" });
    });
});
