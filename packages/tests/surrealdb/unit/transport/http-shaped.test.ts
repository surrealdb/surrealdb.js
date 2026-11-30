/**
 * The `shaped` format over HTTP, as 2.2.2's HTTP engine negotiates it (`engine/http.ts:76-94`,
 * `:340-420`): asked for once a `cbor.2` answer has shown the server to be 4.0 or later, request
 * bodies written in it once an answer came in it, and no longer asked for once a server answered
 * the ask in neither format. A shaped answer's blocks are read as rows, in a scope of its own.
 *
 * 2.2.2 has no test of this over HTTP; its `unit/shaped.test.ts` covers WebSocket, which
 * `shaped.test.ts` here ports. The negotiation is pure, and a property would only restate it, so
 * these are examples of the order of the exchange against a fake `fetch`.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec, ShapedCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import {
    CBOR_MEDIA_TYPE,
    CBOR2_MEDIA_TYPE,
    formatsFor,
    initialNegotiation,
    learn,
    SHAPED_MEDIA_TYPE,
} from "../../../../sdk/src/internal/http.ts";
import { type Fetch, make } from "../../../../sdk/src/transport/Http.ts";
import {
    batchMessage,
    Fixed,
    Kind,
    row,
    shapeMessage,
    taggedByteString,
} from "../values/sqon/codecs/__helpers__/shaped.ts";

const url = "http://127.0.0.1:8000/rpc";
const shaped = new ShapedCodec({});
const codecs = { cbor: new CborCodec({}), cbor2: shaped, shaped };

/** A block of rows of one `n: int` column, announcing its shape under id 1. */
const numbers = (values: ReadonlyArray<bigint>): Uint8Array =>
    taggedByteString(
        new Uint8Array([
            1,
            ...shapeMessage(1, {
                fixedSize: 8,
                columns: [{ name: "n", kind: Kind.Int, slot: 0 }],
            }),
            ...batchMessage(
                1,
                values.map((n) => row({ fixed: new Fixed(8).i64(0, n).bytes })),
            ),
        ]),
    );

/** `{ id, result }` in CBOR, with `result` already encoded. The id is below 24. */
const envelopeOf = (id: number, result: Uint8Array): Uint8Array => {
    const text = (value: string) => [0x60 + value.length, ...new TextEncoder().encode(value)];
    return new Uint8Array([0xa2, ...text("id"), id, ...text("result"), ...result]);
};

interface Seen {
    readonly contentType: string | null;
    readonly accept: string | null;
}

/** A server that answers each call as `answers` says, in order, and records its headers. */
const server = (answers: ReadonlyArray<(id: number) => Response>) => {
    const seen: Array<Seen> = [];
    const fetch: Fetch = (_input, init) => {
        const headers = new Headers(init.headers);
        seen.push({ contentType: headers.get("Content-Type"), accept: headers.get("Accept") });
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? shaped.decode<{ readonly id: number }>(new Uint8Array(raw))
                : { id: 0 };
        const answer = answers[seen.length - 1];
        if (answer === undefined) throw new Error("no answer scripted");
        return Promise.resolve(answer(body.id));
    };
    return { fetch, seen };
};

const inCbor2 = (result: unknown) => (id: number) =>
    new Response(exactBuffer(shaped.encode({ id, result })), {
        status: 200,
        headers: { "Content-Type": CBOR2_MEDIA_TYPE },
    });
const inCbor = (result: unknown) => (id: number) =>
    new Response(exactBuffer(codecs.cbor.encode({ id, result })), {
        status: 200,
        headers: { "Content-Type": CBOR_MEDIA_TYPE },
    });
const inShaped = (block: Uint8Array) => (id: number) =>
    new Response(exactBuffer(envelopeOf(id, block)), {
        status: 200,
        headers: { "Content-Type": SHAPED_MEDIA_TYPE },
    });

const query = { method: "query", params: ["SELECT n FROM t"] } as const;

describe("negotiating shaped over HTTP", () => {
    test("asked for after a cbor.2 answer; a shaped answer's block is read as its rows", async () => {
        const { fetch, seen } = server([inCbor2(1), inShaped(numbers([1n, 2n, 3n])), inCbor2(2)]);
        const http = make(url, { fetch, codecs });
        const results = await Effect.runPromise(
            Effect.all([http.request(query), http.request(query), http.request(query)]),
        );
        expect(results).toEqual([1, [{ n: 1 }, { n: 2 }, { n: 3 }], 2]);
        expect(seen).toEqual([
            { contentType: CBOR_MEDIA_TYPE, accept: CBOR2_MEDIA_TYPE },
            { contentType: CBOR2_MEDIA_TYPE, accept: SHAPED_MEDIA_TYPE },
            { contentType: CBOR2_MEDIA_TYPE, accept: SHAPED_MEDIA_TYPE },
        ]);
    });

    test("a server that answers the ask in plain cbor is not asked again", async () => {
        const { fetch, seen } = server([inCbor2(1), inCbor(2), inCbor2(3)]);
        const http = make(url, { fetch, codecs });
        await Effect.runPromise(
            Effect.all([http.request(query), http.request(query), http.request(query)]),
        );
        expect(seen.map((each) => each.accept)).toEqual([
            CBOR2_MEDIA_TYPE,
            SHAPED_MEDIA_TYPE,
            CBOR2_MEDIA_TYPE,
        ]);
    });

    test("without a shaped codec it is never asked for", async () => {
        const { fetch, seen } = server([inCbor2(1), inCbor2(2)]);
        const http = make(url, { fetch, codecs: { cbor: codecs.cbor, cbor2: shaped } });
        await Effect.runPromise(Effect.all([http.request(query), http.request(query)]));
        expect(seen.map((each) => each.accept)).toEqual([CBOR2_MEDIA_TYPE, CBOR2_MEDIA_TYPE]);
    });

    test("bodies are written in shaped only once an answer came in it", () => {
        const offered = { cbor2: true, shaped: true };
        const afterCbor2 = learn(offered, initialNegotiation, CBOR2_MEDIA_TYPE);
        expect(afterCbor2).toEqual({
            cbor2: true,
            shapedConfirmed: false,
            shapedUnavailable: false,
        });
        const afterShaped = learn(offered, afterCbor2, `${SHAPED_MEDIA_TYPE}; charset=binary`);
        expect(afterShaped.shapedConfirmed).toBe(true);
        expect(formatsFor(offered, afterShaped)).toEqual({
            contentType: CBOR2_MEDIA_TYPE,
            accept: SHAPED_MEDIA_TYPE,
        });
        // Learning nothing new keeps the same record.
        expect(learn(offered, afterShaped, SHAPED_MEDIA_TYPE)).toBe(afterShaped);
    });
});
