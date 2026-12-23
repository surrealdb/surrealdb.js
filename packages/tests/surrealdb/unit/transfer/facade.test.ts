/**
 * `import`, `export`, `exportModel` and `exportStream` in the Promise facade, over the real core
 * and the scripted transport: each reaches the endpoint the core reaches, passes its progress
 * and its options by name, and rejects with the core's own error class.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import { SurrealImportError } from "@surrealdb/effect";
import { CborCodec } from "@surrealdb/sqon";
import { Effect, Layer } from "effect";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import * as TestTransport from "../../../../sdk/src/testing/index.ts";
import type { EndpointAnswer, EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";
import { reason } from "../promise/support.ts";

const cbor = new CborCodec({});
const encoder = new TextEncoder();

/** The client over a server whose endpoints answer `reply`, recording each request. */
const answering = (reply: (request: EndpointRequest) => EndpointAnswer) => {
    const asked: Array<EndpointRequest> = [];
    const layer = Core.Surreal.layer().pipe(
        Layer.provideMerge(
            TestTransport.layer({
                endpoints: (request) =>
                    Effect.sync(() => {
                        asked.push(request);
                        return reply(request);
                    }),
            }),
        ),
    );
    return { asked, layer };
};

const ok = (body: Uint8Array): EndpointAnswer => ({ status: 200, contentType: null, body });

describe("import and export in the Promise facade", () => {
    test("import resolves, and passes its progress to the core by name", async () => {
        const { asked, layer } = answering(() => ok(cbor.encode([])));
        await using db = await Facade.SurrealClient.connect(layer);
        const told = (): void => undefined;
        await db.import("OPTION IMPORT;", { progress: told, timeout: 5000 });
        expect(asked[0]?.path).toBe("/import");
        expect(asked[0]?.uploadProgress).toBe(told);
    });

    test("import rejects with the core's SurrealImportError", async () => {
        const { layer } = answering(() => ({
            status: 422,
            contentType: null,
            body: cbor.encode([{ kind: "Thrown", result: "boom", status: "ERR" }]),
        }));
        await using db = await Facade.SurrealClient.connect(layer);
        const rejected = await reason(db.import("OPTION IMPORT; THROW 'boom';"));
        expect(rejected).toBeInstanceOf(SurrealImportError);
        expect(rejected).toMatchObject({ failed: 1 });
    });

    test("export resolves with the text, and its options travel by name beside the call's", async () => {
        const { asked, layer } = answering(() => ok(encoder.encode("-- the export")));
        await using db = await Facade.SurrealClient.connect(layer);
        expect(await db.export({ tables: ["a"], records: false, timeout: 5000 })).toBe(
            "-- the export",
        );
        const body = asked[0]?.body;
        expect(body instanceof Uint8Array ? cbor.decode<unknown>(body) : undefined).toEqual({
            tables: ["a"],
            records: false,
        });
    });

    test("exportModel resolves with the bytes, and exportStream yields them", async () => {
        const bytes = new Uint8Array([7, 8, 9]);
        const { asked, layer } = answering(() => ok(bytes));
        await using db = await Facade.SurrealClient.connect(layer);
        expect(await db.exportModel({ name: "m", version: "1" })).toEqual(bytes);
        expect(asked[0]?.path).toBe("/ml/export/m/1");
        const chunks: Array<Uint8Array> = [];
        for await (const chunk of db.exportStream()) chunks.push(chunk);
        expect(chunks).toEqual([bytes]);
    });
});
