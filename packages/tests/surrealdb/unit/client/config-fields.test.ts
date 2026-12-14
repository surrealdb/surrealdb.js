/**
 * Every field of a layer's configuration is read by its name: one given through a getter
 * of a class reaches the transport and the start as an own property does. A type cannot show
 * how a value is read, so this runs the layer over a recorded `fetch`.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { Database, Namespace } from "../../../../sdk/src/Brand.ts";
import { Auth } from "../../../../sdk/src/Session.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";

const codec = new CborCodec({});

/** A server over `fetch`: it records each call and answers a sign-in with a token. */
const recorded = () => {
    const calls: Array<{ method: unknown; ns: string | null; db: string | null }> = [];
    const requestOptions = new Set<string>();
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        // The caller supplies these options through its own fetch. The SDK
        // must leave them to the caller, including when fetch is a getter.
        for (const field of [
            "cache",
            "credentials",
            "integrity",
            "keepalive",
            "mode",
            "priority",
            "redirect",
            "referrer",
            "referrerPolicy",
            "window",
        ]) {
            if (init && Object.hasOwn(init, field)) requestOptions.add(field);
        }
        const request = input instanceof Request ? input : new Request(input, init);
        const body = codec.decode<{ id: unknown; method: unknown }>(
            new Uint8Array(await request.arrayBuffer()),
        );
        calls.push({
            method: body.method,
            ns: request.headers.get("surreal-ns"),
            db: request.headers.get("surreal-db"),
        });
        const result =
            body.method === "signin"
                ? "token-1"
                : body.method === "version"
                  ? "surrealdb-3.3.4"
                  : null;
        return new Response(Uint8Array.from(codec.encode({ id: body.id, result })), {
            status: 200,
            headers: { "content-type": "application/cbor" },
        });
    };
    return { calls, fetch, requestOptions };
};

describe("a configuration given through getters", () => {
    test("layerHttp reads the selection, the auth and the transport's fetch by name", async () => {
        const { calls, fetch, requestOptions } = recorded();
        class Transport {
            get fetch() {
                return fetch;
            }
        }
        class Config {
            get namespace() {
                return Namespace("app");
            }
            get database() {
                return Database("main");
            }
            get auth() {
                return Auth.provider(
                    Effect.succeed({ username: "root", password: Redacted.make("secret") }),
                );
            }
            get transport() {
                return new Transport();
            }
        }
        const exit = await Effect.runPromiseExit(
            Effect.provide(Effect.void, Surreal.layerHttp("http://127.0.0.1:1", new Config())),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(calls.map((call) => call.method)).toContain("signin");
        expect(calls.find((call) => call.method === "signin")).toMatchObject({
            ns: "app",
            db: "main",
        });
        expect([...requestOptions]).toEqual([]);
        expect(calls.some((call) => call.method === "use" || call.ns === "app")).toBe(true);
    });
});
