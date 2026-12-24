import { expect, test } from "bun:test";
import { CborCodec, U8 } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { BoundQuery } from "../../../../sdk/src/BoundQuery.ts";
import { deliveryOf, SurrealEncodeError } from "../../../../sdk/src/errors.ts";
import { HttpQueryBudget } from "../../../../sdk/src/HttpQueryBudget.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR2_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";

test("an HTTP query limit guards the single negotiated encoding, including the id and variables", async () => {
    const writes: Array<{ id: number; bytes: number }> = [];
    const codec = new CborCodec({ version: 2 });
    let encodes = 0;
    const layer = HttpQueryBudget.layer("http://127.0.0.1:8000/rpc", {
        transport: {
            codecs: {
                cbor: CborCodec.DEFAULT,
                cbor2: {
                    encode: (value) => {
                        if (
                            typeof value === "object" &&
                            value !== null &&
                            "method" in value &&
                            value.method === "query"
                        )
                            encodes++;
                        return codec.encode(value);
                    },
                    decode: (bytes) => codec.decode(bytes),
                },
            },
            fetch: async (_, init) => {
                if (!(init.body instanceof ArrayBuffer)) throw new Error("missing RPC body");
                const { method, id, params } = codec.decode<{
                    method: string;
                    id: number;
                    params: [string, Record<string, unknown>];
                }>(new Uint8Array(init.body));
                if (method === "query") {
                    expect(params[1].label).toBe("測定");
                    expect(params[1].value).toBeInstanceOf(U8);
                    writes.push({ id, bytes: init.body.byteLength });
                }
                return new Response(
                    exactBuffer(
                        codec.encode({
                            id,
                            result:
                                method === "version"
                                    ? "surrealdb-4.0.2"
                                    : [{ status: "OK", time: "1ms", result: 7 }],
                        }),
                    ),
                    { headers: { "Content-Type": CBOR2_MEDIA_TYPE } },
                );
            },
        },
    });
    await Effect.runPromise(
        Effect.gen(function* () {
            const db = yield* Surreal;
            yield* db.set("label", "測定");
            const statement = new BoundQuery("RETURN $value;", { value: new U8(7) });
            const send = (maxBytes: number) =>
                HttpQueryBudget.send({ mode: "query", statement, maxBytes });
            const before = encodes;
            expect(yield* send(4096)).toEqual([7]);
            expect(encodes - before).toBe(1);
            const first = writes[0];
            if (!first) throw new Error("no query");
            for (let id = first.id + 1; id < 24; id++) yield* send(first.bytes);
            expect(writes.at(-1)?.id).toBe(23);
            const count = writes.length;
            const refusal = yield* Effect.flip(send(first.bytes));
            expect(refusal).toBeInstanceOf(SurrealEncodeError);
            expect(deliveryOf(refusal)).toBe("never-sent");
            expect(refusal).toMatchObject({
                path: "request.body",
                cause: {
                    reason: "query-body-too-large",
                    limit: first.bytes,
                    bytes: first.bytes + 1,
                },
            });
            for (const invalid of [0, -1, NaN, 1.5]) {
                expect(deliveryOf(yield* Effect.flip(send(invalid)))).toBe("never-sent");
            }
            expect(writes).toHaveLength(count);
            expect(yield* db.query(statement)).toEqual([7]);
            expect(writes).toHaveLength(count + 1);
        }).pipe(Effect.provide(layer)),
    );
});
