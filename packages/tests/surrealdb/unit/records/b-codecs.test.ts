/**
 * `DriverOptions.codecs`, as `transport.codecs` of `layerHttp`: the codec the caller gives is
 * the one each call is written with. A codec that writes a `Date` as its day's text sends a
 * binding of a `Date` as that text, where the default codec sends a datetime.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Surreal } from "../../../../sdk/src/Surreal.ts";

const plain = new CborCodec({});

/** A server over `fetch`: it records the parameters of each query it is sent. */
const recorded = () => {
    const sent: Array<unknown> = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const body = plain.decode<{ id: unknown; method: unknown; params?: unknown }>(
            new Uint8Array(await request.arrayBuffer()),
        );
        if (body.method === "query") sent.push(body.params);
        const result =
            body.method === "version"
                ? "surrealdb-3.3.4"
                : body.method === "query"
                  ? [{ status: "OK", time: "1ms", result: null }]
                  : null;
        return new Response(Uint8Array.from(plain.encode({ id: body.id, result })), {
            status: 200,
            headers: { "content-type": "application/cbor" },
        });
    };
    return { sent, fetch };
};

const day = new Date("2024-02-03T00:00:00Z");

const bindingSent = async (codecs?: { readonly cbor: CborCodec }) => {
    const { sent, fetch } = recorded();
    const exit = await Effect.runPromiseExit(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.query("RETURN $v", { bindings: { v: day } });
            }),
            Surreal.layerHttp(
                "http://127.0.0.1:1",
                codecs === undefined ? { transport: { fetch } } : { transport: { fetch, codecs } },
            ),
        ),
    );
    if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
    const params = sent[0];
    return Array.isArray(params) ? params[1] : undefined;
};

describe("transport.codecs", () => {
    test("each call is written with the codec the caller gave", async () => {
        const cbor = new CborCodec({
            valueEncodeVisitor: (value) =>
                value instanceof Date ? value.toISOString().slice(0, 10) : value,
        });
        expect(await bindingSent({ cbor })).toEqual({ v: "2024-02-03" });
        const byDefault = await bindingSent();
        expect(byDefault).not.toEqual({ v: "2024-02-03" });
    });
});
