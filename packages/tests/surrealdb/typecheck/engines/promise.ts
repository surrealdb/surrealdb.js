/**
 * Type tests of a Promise program over an embedded engine. It imports what a program that does not
 * use Effect imports, `surrealdb` and an engine's package, and nothing from `effect`. Nothing here
 * runs.
 *
 * The engine form of `SurrealClient.connect` takes the engine's layer as `engine`, so the client
 * has what the engine provides: live queries, sessions, interactive transactions, streamed rows
 * and import and export, and no HTTP endpoint.
 */

import { engineVersion, NodeEngine } from "@surrealdb/node";
import { WasmEngine } from "@surrealdb/wasm";
import {
    type Failures,
    RecordId,
    type StartupFailure,
    SurrealClient,
    type SurrealConnectError,
} from "surrealdb";

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

export const version: string = engineVersion();

const connecting = SurrealClient.connect({
    engine: NodeEngine.layer({ storage: "surrealkv://data" }),
    namespace: "app",
    database: "main",
    auth: { username: "root", password: "root" },
    timeout: 1500,
});

// Not exported: its type names the client's, which a declaration of this module cannot.
const failures: Equals<Failures<typeof connecting>, SurrealConnectError | StartupFailure> = true;

export const node = async (): Promise<void> => {
    await using db = await connecting;
    await db.create(new RecordId("person", 1), { content: { name: "a" } });
    await db.query("RETURN 1");
    await db.live(new RecordId("person", 1));
    await db.withTransaction(async (tx) => tx.query("RETURN 1"));
    await db.newSession();
    for await (const row of db.queryRows("SELECT * FROM person")) void row;
    await db.import("CREATE person:2");
    await db.export();
    // @ts-expect-error an embedded engine has no HTTP endpoint, so no model export
    await db.exportModel({ name: "model", version: "1.0.0" });
};

export const wasm = async (): Promise<void> => {
    await using db = await SurrealClient.connect({
        engine: WasmEngine.layerWorker({ storage: "surrealkv://notes" }),
    });
    await db.live(new RecordId("note", 1));
    // @ts-expect-error nor does the WebAssembly engine
    await db.exportModel({ name: "model", version: "1.0.0" });
};

// @ts-expect-error an engine's layer does not take a reconnect schedule: the engine has no socket
SurrealClient.connect({ engine: NodeEngine.layer({ storage: "memory" }), reconnect: true });

export const checked: readonly [true] = [failures];
