/**
 * `DriverOptions.fetchImpl`, as `fetch`: with no `fetch` given, the HTTP transport sends each
 * request with the global `fetch`, as 2.2.2 did. The global is replaced for the one case by a
 * function that records the requests and answers them, and put back after.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Surreal } from "../../../../sdk/src/Surreal.ts";

const codec = new CborCodec({});
const original: unknown = Reflect.get(globalThis, "fetch");

afterEach(() => {
    Reflect.set(globalThis, "fetch", original);
});

describe("the default fetch", () => {
    test("is the global fetch: every request of the client goes through it", async () => {
        const methods: Array<unknown> = [];
        const recording = async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const body = codec.decode<{ id: unknown; method: unknown }>(
                new Uint8Array(await request.arrayBuffer()),
            );
            methods.push(body.method);
            const result =
                body.method === "version"
                    ? "surrealdb-3.3.4"
                    : body.method === "query"
                      ? [{ status: "OK", time: "1ms", result: 1 }]
                      : null;
            return new Response(Uint8Array.from(codec.encode({ id: body.id, result })), {
                status: 200,
                headers: { "content-type": "application/cbor" },
            });
        };
        Reflect.set(globalThis, "fetch", recording);
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* db.query("RETURN 1");
                }),
                Surreal.layerHttp("http://127.0.0.1:1"),
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value).toEqual([1]);
        expect(methods).toContain("query");
    });
});
