/**
 * Ported from 2.x `integration/escape.test.ts`. A name that `escapeIdent` delimits reaches the
 * server unchanged, as a table's name and as a record id's table and key.
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import { escapeIdent, RecordId, Surreal } from "surrealdb";
import { run, suite } from "../harness.ts";

const NAMES = [
    "hello-world",
    "back\\slash",
    "trailing\\",
    "with⟩angle",
    "\\⟩",
    "tick`",
    "tick`and⟩angle",
    "⟨both⟩",
    "ünïcödé",
];

const tablesOf = (info: unknown): ReadonlyArray<string> =>
    typeof info === "object" &&
    info !== null &&
    "tables" in info &&
    typeof info.tables === "object" &&
    info.tables !== null
        ? Object.keys(info.tables)
        : [];

run(
    suite({
        name: "escapeIdent()",
        tests: [
            {
                name: "table names reach the server unchanged",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(
                        NAMES.map((name) => `DEFINE TABLE ${escapeIdent(name)};`).join("\n"),
                    );
                    const [info] = yield* db.query("INFO FOR DB");
                    expect([...tablesOf(info)].sort()).toEqual([...NAMES].sort());
                }),
            },
            {
                name: "record ids reach the server unchanged",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    for (const name of NAMES) {
                        const id = new RecordId(name, name);
                        const [result] = yield* db.query(`RETURN ${id.toString()}`);
                        expect(result instanceof RecordId && result.equals(id)).toBe(true);
                    }
                }),
            },
        ],
    }),
);
