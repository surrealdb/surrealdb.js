/** Public consumer, checked against both the source and the built SDK declarations. */
import { CborCodec, Float, RecordId, ShapedCodec, Surreal } from "@surrealdb/effect";

import type { FloatFromNumber, FloatSchema } from "@surrealdb/effect/schema";

export function floatSchema(n: typeof FloatFromNumber.Encoded): typeof FloatSchema.Type {
    return new Float(n);
}

// @ts-expect-error A primitive number is an encoded input, not a preserved Float.
export const plain: typeof FloatSchema.Type = 2;

export function numericCodecs(): void {
    const codecs = {
        cbor: new CborCodec({ preserveIntegralFloats: true }),
        cbor2: new CborCodec({ version: 2, preserveIntegralFloats: true }),
        shaped: new ShapedCodec({ preserveIntegralFloats: true }),
    };
    Surreal.layerWebSocket("ws://localhost:8000/rpc", { transport: { codecs } });
    Surreal.layerHttp("http://localhost:8000/rpc", { transport: { codecs } });
    const n: number = new Float(2).value;
    void n;
    // @ts-expect-error the caller must choose how to convert an exact integer
    new Float(2n);
    // @ts-expect-error the float marker is not an integer record key
    new RecordId("person", new Float(2));
    // @ts-expect-error codec options use booleans, not truthy strings
    new CborCodec({ preserveIntegralFloats: "true" });
}
