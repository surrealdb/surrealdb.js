/** The caller already owns a dedicated worker. No second worker is needed for OPFS. */

import { Database, Namespace, Surreal } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { Layer } from "effect";
import { WasmEngine, type WasmStorage } from "../../../../../wasm/src-ts/index.ts";

self.onmessage = async (event: MessageEvent<WasmStorage>) => {
    const live = Surreal.layer({ namespace: Namespace("browser"), database: Database("browser") });
    try {
        let result: unknown;
        {
            await using db = await SurrealClient.connect(
                Layer.provideMerge(live, WasmEngine.layerLocal({ storage: event.data })),
            );
            result = await db.query("SELECT VALUE branch FROM marker:one");
        }
        self.postMessage(result);
    } catch {
        self.postMessage(null);
    }
};
