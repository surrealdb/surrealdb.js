/**
 * A program as a user writes it, run from a directory outside this repository where the built
 * `surrealdb`, `@surrealdb/node` and `@surrealdb/wasm` are installed, so that each bare name
 * resolves as it does for a user. `integration/codec/installed-engines.test.ts` installs them and
 * runs it.
 *
 * It asks the Node engine, the WebAssembly engine and, when `WS_URL` is set, a server over
 * WebSocket for one value of each class the server sends, each in a query of its own, and prints
 * as JSON, for each target and value: whether it is `instanceof` the class `surrealdb` exports,
 * whether its prototype is that class's own, the name of its constructor, and the value as the
 * core's codec encodes it, so that the targets can be compared byte for byte. A value a server
 * cannot parse, such as a file reference before 3.0, is `null`.
 *
 * `instanceof` alone does not tell a copy of a class from the class: each value class answers it
 * by a brand that every copy carries. The prototype does.
 */

import * as core from "@surrealdb/effect";
import { NodeEngine } from "@surrealdb/node";
import { WasmEngine } from "@surrealdb/wasm";
import * as Effect from "effect/Effect";

/** One value of each class the server sends, by name: the `surrealdb` class it must be, and its text. */
const values = {
    RecordId: [core.RecordId, "a:1"],
    RecordIdRange: [core.RecordIdRange, "a:1..5"],
    Table: [core.Table, 'type::table("a")'],
    DateTime: [core.DateTime, 'd"2024-01-02T03:04:05.678Z"'],
    Decimal: [core.Decimal, "1.5dec"],
    Duration: [core.Duration, "1h30m"],
    Uuid: [core.Uuid, 'u"0191f0c6-5f63-7000-8000-000000000000"'],
    Range: [core.Range, "1..5"],
    FileRef: [core.FileRef, 'f"bucket:/key.txt"'],
    GeometryPoint: [core.GeometryPoint, "(1.5, 2.5)"],
    GeometryLine: [core.GeometryLine, '{ type: "LineString", coordinates: [[0, 0], [1, 1]] }'],
    GeometryPolygon: [
        core.GeometryPolygon,
        '{ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }',
    ],
    GeometryMultiPoint: [
        core.GeometryMultiPoint,
        '{ type: "MultiPoint", coordinates: [[0, 0], [1, 1]] }',
    ],
    GeometryMultiLine: [
        core.GeometryMultiLine,
        '{ type: "MultiLineString", coordinates: [[[0, 0], [1, 1]], [[2, 2], [3, 3]]] }',
    ],
    GeometryMultiPolygon: [
        core.GeometryMultiPolygon,
        '{ type: "MultiPolygon", coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]] }',
    ],
    GeometryCollection: [
        core.GeometryCollection,
        '{ type: "GeometryCollection", geometries: [{ type: "Point", coordinates: [1, 2] }] }',
    ],
};

const codec = new core.CborCodec({});
const hex = (value) => Buffer.from(codec.encode(value)).toString("hex");

/** What one value is, as seen from `surrealdb`. */
const seen = (Class, value) => ({
    instanceOf: value instanceof Class,
    sameClass: Object.getPrototypeOf(value) === Class.prototype,
    constructor: value?.constructor?.name ?? null,
    encoded: hex(value),
});

/** Every value, each asked for in a query of its own, on the transport `layer` gives. */
const ask = (layer, signin) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(core.SurrealTransport, (transport) =>
                    Effect.gen(function* () {
                        if (signin !== undefined) {
                            yield* transport.request({ method: "signin", params: [signin] });
                        }
                        yield* transport.request({ method: "use", params: ["main", "main"] });
                        const out = {};
                        for (const [name, [Class, literal]] of Object.entries(values)) {
                            const answer = yield* Effect.option(
                                transport.request({
                                    method: "query",
                                    params: [`RETURN ${literal};`],
                                }),
                            );
                            const statement = answer._tag === "Some" ? answer.value[0] : undefined;
                            out[name] =
                                statement?.status === "OK" ? seen(Class, statement.result) : null;
                        }
                        return out;
                    }),
                ),
                layer,
            ),
        ),
    );

// Under Node, the WASM engine's loader fetches its `.wasm` by a file URL, which Node's `fetch`
// does not support: it runs under Bun here, and in browsers in its own jobs.
const out = {
    node: await ask(NodeEngine.layer({ storage: "memory" })),
    ...(process.versions.bun === undefined
        ? {}
        : { wasm: await ask(WasmEngine.layerLocal({ storage: "memory" })) }),
};
if (process.env.WS_URL !== undefined) {
    out.ws = await ask(core.WebSocketTransport.layer(process.env.WS_URL), {
        user: "root",
        pass: "root",
    });
}
console.log(JSON.stringify(out));
