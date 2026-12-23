/** A stateless transaction works over HTTP without an interactive transaction capability. */
import { beforeAll, expect, test } from "bun:test";
import { Auth, Database, type HttpUrl, Namespace, RecordId, Surreal } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { runId, server, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";

stopAfterFile();
let url: HttpUrl;
beforeAll(async () => {
    url = (await server()).http;
}, startHookLimit);

const auth = () => ({ username: "root", password: Redacted.make("root") });
const namespace = Namespace(`batch_http_${runId}`);
const define = (database: Database) =>
    `DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace};
     DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};
     DEFINE TABLE person SCHEMALESS;`;
const queries = ["CREATE person:batch SET n = 1", "SELECT VALUE n FROM person:batch"];
const expected = [[{ id: new RecordId("person", "batch"), n: 1 }], [1]];

/** A separate client must see the committed row after the batch's client has closed. */
const verify = async (database: Database) => {
    const observer = await SurrealClient.connect(url, { namespace, database, auth });
    try {
        expect(await observer.query("SELECT VALUE n FROM person")).toStrictEqual([[1]]);
    } finally {
        await observer.close();
    }
};

test("Effect transaction over HTTP sees a staged write and commits it", async () => {
    const database = Database("effect_batch");
    const layer = Surreal.layerHttp(url, {
        namespace,
        database,
        auth: Auth.provider(Effect.succeed(auth())),
    });
    const result = await Effect.runPromise(
        Effect.gen(function* () {
            const db = yield* Surreal;
            yield* db.query(define(database));
            return yield* db.transaction(queries);
        }).pipe(Effect.provide(layer)),
    );
    expect(result).toStrictEqual(expected);
    await verify(database);
});

test("Promise transaction over HTTP sees a staged write and commits it", async () => {
    const database = Database("promise_batch");
    const db = await SurrealClient.connect(url, { namespace, database, auth });
    try {
        await db.query(define(database));
        expect(await db.transaction(queries)).toStrictEqual(expected);
    } finally {
        await db.close();
    }
    await verify(database);
});
