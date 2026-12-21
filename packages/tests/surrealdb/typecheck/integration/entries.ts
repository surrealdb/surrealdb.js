/**
 * Type tests of the type-check configuration. Nothing here runs.
 *
 * Every 3.0 entry resolves by the name a consumer imports it by, and each reads the core's own
 * declarations: what the promise entry, the schema entry and the engines name of the core is the
 * core's type, not a copy of it. A name with no mapping in `tsconfig.json` and
 * `tsconfig.built.json` would not resolve, and this file would not compile.
 */

import type * as Core from "@surrealdb/effect";
import type * as SurrealPromise from "@surrealdb/effect/promise";
import type * as SurrealSchema from "@surrealdb/effect/schema";
import type { TestTransport, TestTransportLayer } from "@surrealdb/effect/testing";
import type { NodeEngine } from "@surrealdb/node";
import type { WasmEngine } from "@surrealdb/wasm";
import type { Types } from "effect";
import type * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

type Channels<L extends Layer.Any> = Core.Transport.Channels<L>;

export const everyEntryReadsTheCore: {
    readonly promise: Types.Equals<SurrealPromise.StartupFailure, Core.StartupFailure>;
    readonly schema: Types.Equals<
        typeof SurrealSchema.NamespaceFromString,
        Schema.Codec<Core.Namespace, string>
    >;
    readonly node: Types.Equals<
        Channels<ReturnType<typeof NodeEngine.layer>>,
        Channels<Core.Transport.EngineTransportLayer>
    >;
    readonly wasm: Types.Equals<
        Channels<ReturnType<typeof WasmEngine.layerLocal>>,
        Channels<Core.Transport.EngineTransportLayer>
    >;
    readonly testing: Types.Equals<
        Exclude<Layer.Success<TestTransportLayer>, TestTransport>,
        Layer.Success<Core.Transport.WebSocketTransportLayer>
    >;
} = { promise: true, schema: true, node: true, wasm: true, testing: true };

// @ts-expect-error a 3.0 entry the configuration does not map does not resolve
import type * as Missing from "surrealdb/missing";
export type MissingEntry = typeof Missing;
