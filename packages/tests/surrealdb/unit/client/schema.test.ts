/**
 * Run-time tests of the `surrealdb/schema` entry: what its schemas accept and refuse, and that a
 * value survives the wire, which a type cannot show. That each decodes into the core's own brand is
 * proved in `typecheck/client/schema.ts`.
 */

import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import { Effect, Exit, Redacted, Schema, SchemaParser } from "effect";
import * as SurrealSchema from "../../../../sdk/src/schema/index.ts";
import { fromHex, hexOf } from "../../runtime/suites/bytes.ts";

const decodes = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown) =>
    Exit.isSuccess(Effect.runSyncExit(SchemaParser.decodeUnknownEffect(schema)(input)));

describe("decision 29: a name or a token is checked where it enters", () => {
    const names: ReadonlyArray<readonly [string, Schema.Codec<string, string>]> = [
        ["Namespace", SurrealSchema.NamespaceFromString],
        ["Database", SurrealSchema.DatabaseFromString],
        ["AccessName", SurrealSchema.AccessNameFromString],
    ];
    for (const [label, schema] of names) {
        test(`${label} takes a name and refuses an empty one or a value that is not text`, () => {
            expect(SchemaParser.decodeUnknownSync(schema)("main")).toBe("main");
            expect(decodes(schema, "")).toBe(false);
            expect(decodes(schema, 1)).toBe(false);
            expect(Exit.isFailure(Effect.runSyncExit(schema.makeEffect("")))).toBe(true);
        });
    }

    const tokens: ReadonlyArray<
        readonly [string, Schema.Codec<Redacted.Redacted<string>, string>]
    > = [
        ["AccessToken", SurrealSchema.AccessTokenFromString],
        ["RefreshToken", SurrealSchema.RefreshTokenFromString],
    ];
    for (const [label, schema] of tokens) {
        test(`${label} is read redacted, never prints, and is never encoded back`, () => {
            const token = SchemaParser.decodeUnknownSync(schema)("eyJ.secret.sig");
            expect(Redacted.isRedacted(token)).toBe(true);
            expect(Redacted.value(token)).toBe("eyJ.secret.sig");
            expect(String(token)).not.toContain("secret");
            expect(JSON.stringify({ token })).not.toContain("secret");
            expect(decodes(schema, "")).toBe(false);
            const encoded = Effect.runSyncExit(SchemaParser.encodeUnknownEffect(schema)(token));
            expect(Exit.isFailure(encoded)).toBe(true);
        });
    }

    test("LiveQueryId takes the server's UUID and refuses other text", () => {
        const id = "0189d6e3-8eac-703a-9a48-d9faa78b44b9";
        const read: string = SchemaParser.decodeUnknownSync(SurrealSchema.LiveQueryIdFromString)(
            id,
        );
        expect(read).toBe(id);
        expect(decodes(SurrealSchema.LiveQueryIdFromString, "not-a-uuid")).toBe(false);
    });
});

describe("decision 26: NoneAsAbsent reads NONE as an absent field", () => {
    const Record = Schema.Struct({
        a: SurrealSchema.NoneAsAbsent(Schema.String),
        b: Schema.Null,
    });
    const decode = SchemaParser.decodeUnknownSync(Record);
    const encode = SchemaParser.encodeUnknownSync(Record);
    const codec = new CborCodec({});

    test("the protocol's vector of NONE and NULL in an object: NONE is absent, NULL stays", () => {
        // none-and-null-in-object: { a: NONE, b: NULL }
        const wire = codec.decode<unknown>(fromHex("a26161c6f66162f6"));
        const read = decode(wire);
        expect(read).toEqual({ b: null });
        expect(Object.hasOwn(read, "a")).toBe(false);
        // Encoded again, the absent field is not sent at all, not sent as NONE.
        const sent = hexOf(codec.encode(encode(read)));
        expect(sent).toBe("a16162f6");
    });

    test("a value is kept, an absent key stays absent, and NULL is not taken for NONE", () => {
        expect(decode({ a: "x", b: null })).toEqual({ a: "x", b: null });
        expect(Object.hasOwn(decode({ b: null }), "a")).toBe(false);
        expect(() => decode({ a: null, b: null })).toThrow();
        expect(encode({ a: "x", b: null })).toEqual({ a: "x", b: null });
    });
});
