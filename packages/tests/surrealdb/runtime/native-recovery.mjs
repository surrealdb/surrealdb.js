/** Copied beside one exact native peer by scripts/v3-native-recovery.mjs. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
    BoundQuery,
    Database,
    DateTime,
    Decimal,
    Namespace,
    RecordId,
    Surreal,
    SurrealConnectError,
    Uuid,
} from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { NodeEngine, ownedNodeStorage } from "@surrealdb/node";
import { Effect, Exit, Layer, Scope } from "effect";

const [version, operation, scheme, folder] = process.argv.slice(2);
assert.equal(basename(import.meta.filename), "probe.mjs");
assert.equal(await Effect.runPromise(NodeEngine.version), version);
assert.match(scheme, /^(surrealkv|rocksdb)$/);
assert.match(folder, /^(original|export-copy|4\.\d+\.\d+(-restored)?)$/);

const at = new DateTime("2026-01-01T00:00:00.123456789Z");
const id = new RecordId("reading", ["site", at]);
const amount = new Decimal("1234567890123456789.123456789");
const uuid = new Uuid("01923599-93d8-74df-a268-3308edbdff89");
const count = 9007199254740993n;

async function check(db) {
    if (operation === "seed") {
        await db.query(
            "DEFINE NAMESPACE IF NOT EXISTS example; USE NS example; DEFINE DATABASE IF NOT EXISTS test; USE DB test; DEFINE TABLE reading SCHEMALESS; DEFINE INDEX by_uuid ON reading FIELDS token UNIQUE;",
        );
        await db.query(
            new BoundQuery("CREATE $id CONTENT $row", { id, row: { amount, count, token: uuid } }),
        );
    }
    if (operation === "import") await db.import(readFileSync("export.surql", "utf8"));
    const [rows, catalog] = await db.query("SELECT * FROM reading; INFO FOR TABLE reading");
    assert.equal(rows.length, 1);
    const [row] = rows;
    for (const [value, expected] of [
        [row.id, id],
        [row.id.id[1], at],
        [row.amount, amount],
        [row.token, uuid],
    ]) {
        assert.equal(Object.getPrototypeOf(value), Object.getPrototypeOf(expected));
        assert(expected.equals(value));
    }
    assert.equal(row.id.id[1].nanoseconds, at.nanoseconds);
    assert.equal(row.count, count);
    assert.match(catalog.indexes.by_uuid, /UNIQUE/);
    const [found] = await db.query(
        new BoundQuery("SELECT VALUE id FROM reading WHERE token = $wanted", { wanted: uuid }),
    );
    assert.equal(found.length, 1);
    assert(id.equals(found[0]));
    if (operation === "export") writeFileSync("export.surql", await db.export(), { flag: "wx" });
}

const scope = await Effect.runPromise(Scope.make());
try {
    const storage = `${scheme}://${resolve(folder)}`;
    const owner = await Effect.runPromise(Scope.provide(ownedNodeStorage({ storage }), scope));
    const open = () =>
        SurrealClient.connect(
            Surreal.layer({ namespace: Namespace("example"), database: Database("test") }).pipe(
                Layer.provideMerge(owner.layer),
            ),
        );
    if (operation === "refuse") {
        await assert.rejects(
            open(),
            (error) =>
                error instanceof SurrealConnectError &&
                /written by SurrealDB 3\.x.*refused by default/.test(String(error.cause)),
        );
    } else {
        const db = await open();
        try {
            await check(db);
        } finally {
            await db.close();
            await Effect.runPromise(owner.awaitReleased("5 seconds"));
        }
    }
} finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
}
