/**
 * Ported from 2.x `integration/codec/cbor.test.ts`: a value visitor of the CBOR codec sees what
 * the server sends, on its way to the caller. 2.2.2 took the visitors as
 * `DriverOptions.codecOptions`; 3.0 takes the codec itself, made with them, as
 * `transport.codecs` (decision 15). Each case runs over WebSocket and over HTTP.
 *
 * 2.x's first case is named "value encode visitor" but gives a decode visitor, as its second
 * does; it is ported as it was. The case after them gives an encode visitor, which the first
 * case's name promised.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import { codecServer, over, transports } from "./server.ts";

const { client } = codecServer(6);

let databases = 0;

/** The client over `transport` with `cbor` as its codec, on a database of its own. */
const clientWith = (transport: (typeof transports)[number], cbor: CborCodec) => {
    databases += 1;
    return client(transport, databases, { cbor });
};

const idOf = (record: unknown): unknown =>
    typeof record === "object" && record !== null ? Reflect.get(record, "id") : undefined;

describe("cbor codec", () => {
    for (const transport of transports) {
        test(`value encode visitor, over ${transport}`, async () => {
            const layer = clientWith(
                transport,
                new CborCodec({
                    valueDecodeVisitor: (value) =>
                        value instanceof RecordId ? new RecordId("person", "jaime") : value,
                }),
            );
            const [result] = await over(
                layer,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.create(new RecordId("person", "tobie"));
                    return yield* db.query("SELECT * FROM ONLY person LIMIT 1");
                }),
            );
            expect(String(idOf(result))).toEqual("person:jaime");
        });

        test(`value decode visitor, over ${transport}`, async () => {
            const layer = clientWith(
                transport,
                new CborCodec({
                    valueDecodeVisitor: (value) =>
                        value instanceof RecordId ? new RecordId("foo", "bar") : value,
                }),
            );
            const [result] = await over(
                layer,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return yield* db.query(`RETURN { one: hello:world, two: "test", three: 123 }`);
                }),
            );
            expect(result).toEqual({ one: new RecordId("foo", "bar"), two: "test", three: 123 });
        });

        test(`a value encode visitor rewrites what is sent, over ${transport}`, async () => {
            const layer = clientWith(
                transport,
                new CborCodec({
                    valueEncodeVisitor: (value) =>
                        value instanceof RecordId && value.id === "tobie"
                            ? new RecordId("person", "jaime")
                            : value,
                }),
            );
            const [stored] = await over(
                layer,
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.create(new RecordId("person", "tobie"));
                    return yield* db.query("SELECT VALUE id FROM person");
                }),
            );
            expect(stored).toEqual([new RecordId("person", "jaime")]);
        });
    }
});
