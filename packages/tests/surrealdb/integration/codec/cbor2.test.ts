/**
 * Ported from 2.x `integration/codec/cbor2.test.ts`: a server that speaks `cbor.2` sends and
 * reads the sized numbers as their kinds; a client that offers plain `cbor` alone sends them
 * widened; and an integer past the signed 64-bit range is refused before it is sent. 2.2.2 left
 * out its `cbor.2` codec with `DriverOptions.codecs: { cbor2: () => undefined }`; 3.0 gives
 * `transport.codecs` the one codec it is to speak (decision 15). Each case runs over WebSocket
 * and over HTTP, where 2.x ran it on its one remote target.
 */
import { describe, expect, test } from "bun:test";
import {
    Decimal,
    deliveryOf,
    F16,
    F32,
    Float,
    I8,
    I16,
    I32,
    SizedNumber,
    Surreal,
    SurrealEncodeError,
    U8,
    U16,
    U32,
    U64,
} from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { cbor2Protocol, testOn } from "../server-version.ts";
import { codecServer, exitOver, over, transports } from "./server.ts";

const { client } = codecServer(1);

const SIZED = [
    new I8(-128),
    new U8(255),
    new I16(-32768),
    new U16(65535),
    new I32(-2147483648),
    new U32(4294967295),
    new U64(18446744073709551615n),
    new F16(1.5),
    new F32(0.1),
];

const expectSame = (actual: unknown, expected: ReadonlyArray<SizedNumber>) => {
    expect(Array.isArray(actual) ? actual : []).toHaveLength(expected.length);
    for (const [i, value] of expected.entries()) {
        const got: unknown = Array.isArray(actual) ? actual[i] : undefined;
        expect([i, got instanceof SizedNumber && got.equals(value)]).toEqual([i, true]);
    }
};

for (const transport of transports) {
    test(`explicit and literal floats stay distinct from integers over ${transport}`, async () => {
        const query = Effect.flatMap(Surreal, (db) =>
            db.query("RETURN $n; RETURN 2; RETURN 3f; RETURN 1.25f", {
                bindings: { n: new Float(2) },
            }),
        );
        expect(await over(client(transport, 1), query)).toEqual([2, 2, 3, 1.25]);
        const cbor = new CborCodec({ preserveIntegralFloats: true });
        const cbor2 = new CborCodec({ version: 2, preserveIntegralFloats: true });
        for (const codecs of [{ cbor }, { cbor, cbor2 }]) {
            const [bound, integer, literal, fraction] = await over(
                client(transport, 1, codecs),
                query,
            );
            expect(bound instanceof Float && bound.value).toBe(2);
            expect(integer).toBe(2);
            expect(literal instanceof Float && literal.value).toBe(3);
            expect(fraction).toBe(1.25);
        }
    });

    test(`copied Float markers are refused unsent over ${transport}`, async () => {
        const original = new Float(2);
        await over(
            client(transport, 1),
            Effect.gen(function* () {
                const db = yield* Surreal;
                for (const n of [{ ...original }, Object.assign({}, original)]) {
                    const exit = yield* Effect.exit(db.query("RETURN $n", { bindings: { n } }));
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" ? error.value : undefined).toBeInstanceOf(
                        SurrealEncodeError,
                    );
                    if (error._tag === "Some") expect(deliveryOf(error.value)).toBe("never-sent");
                }
            }),
        );
    });

    describe(`cbor.2, over ${transport}`, () => {
        testOn(cbor2Protocol)("reads the sized numbers as their kinds", async () => {
            const [values] = await over(
                client(transport, 1),
                Effect.flatMap(Surreal, (db) =>
                    db.query(
                        "RETURN [-128i8, 255u8, -32768i16, 65535u16, -2147483648i32, 4294967295u32, 18446744073709551615u64, 1.5f16, 0.1f32]",
                    ),
                ),
            );
            expectSame(values, SIZED);
        });

        testOn(cbor2Protocol)("sends the sized numbers with their kinds", async () => {
            const [kinds, values] = await over(
                client(transport, 1),
                Effect.flatMap(Surreal, (db) =>
                    db.query("RETURN $values.map(|$v| type::of($v)); RETURN $values", {
                        bindings: { values: SIZED },
                    }),
                ),
            );
            expect(kinds).toEqual(SIZED.map((value) => value.kind));
            expectSame(values, SIZED);
        });

        testOn(cbor2Protocol)("an int stays an int", async () => {
            const [values] = await over(
                client(transport, 1),
                Effect.flatMap(Surreal, (db) => db.query("RETURN [5, 5u8]")),
            );
            expect(Array.isArray(values) ? values[0] : undefined).toBe(5);
            expect(Array.isArray(values) ? values[1] : undefined).toBeInstanceOf(U8);
        });
    });

    describe(`plain cbor, over ${transport}`, () => {
        test("sends and reads the sized numbers widened", async () => {
            // No cbor.2 codec: the connection speaks plain cbor, whatever the server
            const [values] = await over(
                client(transport, 1, { cbor: new CborCodec({}) }),
                Effect.flatMap(Surreal, (db) =>
                    db.query("RETURN $values", { bindings: { values: SIZED } }),
                ),
            );
            expect(values).toEqual([
                -128,
                255,
                -32768,
                65535,
                -2147483648,
                4294967295,
                new Decimal("18446744073709551615"),
                1.5,
                Math.fround(0.1),
            ]);
        });
    });

    describe(`integers past the signed 64-bit range, over ${transport}`, () => {
        test("are refused before they are sent, rather than wrapped", async () => {
            const exit = await exitOver(
                client(transport, 1),
                Effect.flatMap(Surreal, (db) =>
                    db.query("RETURN $v", { bindings: { v: 2n ** 63n } }),
                ),
            );
            const found = Exit.findErrorOption(exit);
            expect(found._tag === "Some" ? found.value : undefined).toBeInstanceOf(
                SurrealEncodeError,
            );
        });
    });
}
