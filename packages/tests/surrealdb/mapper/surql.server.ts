/**
 * Check 14 of `v3/GOAL.md` (decision 11): a `.surql` file imported through `effect-surrealkit`'s
 * content mapper, run with `execute` against a server.
 *
 * Install only Kit here, leaving its peers to the workspace. Its Bun loader renders
 * the `.surql` import as the mapper does for `tsc`:
 *
 *     cd packages/tests/surrealdb/mapper
 *     bun ci --omit peer --ignore-scripts
 *     bun test --preload ./node_modules/effect-surrealkit/dist/register.js ./surql.server.ts
 *
 * Its types are checked by this directory's tsconfig with `--runExternalCode`, which types the
 * import; without the flag the import is TS2307.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { Auth, type Capability, Database, Namespace, Surreal } from "@surrealdb/effect";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import { type Server, start } from "../integration/client/server.ts";
import { startHookLimit } from "../integration/limits.ts";
import { names } from "./statements.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;

/** The namespace and database the client selected, holding three people. */
const seeded = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query(
        "DEFINE NAMESPACE IF NOT EXISTS mapper; USE NS mapper; DEFINE DATABASE IF NOT EXISTS people; USE DB people;" +
            "UPSERT person:ada SET name = 'Ada', age = 36; UPSERT person:alan SET name = 'Alan', age = 41;" +
            "UPSERT person:kim SET name = 'Kim', age = 9;",
    );
});

const run = <A, E>(program: Effect.Effect<A, E, Surreal | Capability.All | Scope.Scope>) =>
    Effect.runPromiseExit(
        Effect.scoped(
            Effect.provide(
                Effect.andThen(seeded, program),
                Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                    namespace: Namespace("mapper"),
                    database: Database("people"),
                    auth: Auth.provider(Effect.succeed(root)),
                }),
            ),
        ),
    );

const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
    if (Exit.isFailure(exit)) {
        const found = Cause.findErrorOption(exit.cause);
        if (found._tag === "Some") return found.value;
    }
    throw new Error("expected a failure");
};

describe("a .surql file through effect-surrealkit's content mapper (check 14)", () => {
    test("Kit and the fixture load the workspace SDK and Effect", () => {
        const kit = import.meta.resolveSync("effect-surrealkit/statement");
        const sdk = realpathSync(`${import.meta.dir}/../../../sdk/dist/index.mjs`);
        const effect = realpathSync(Bun.resolveSync("effect", sdk));
        for (const from of [kit, import.meta.path]) {
            expect(realpathSync(Bun.resolveSync("@surrealdb/effect", from))).toBe(sdk);
            expect(realpathSync(Bun.resolveSync("effect", from))).toBe(effect);
        }
    });

    test("the loader preserves the text, slots and declared THROW", () => {
        expect(names["~surrealdb/statement"]).toBe(1);
        expect(names.text).toContain('THROW "negative age"');
        expect(names.slots).toBe(3);
        expect(names.valueSlot).toBe(3);
        expect(names.throws).toEqual(["negative age"]);
    });

    test("execute binds and decodes on the client, a session and its transaction", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const all = yield* db.execute(names, { min: 9 });
                const session = yield* db.fork;
                const adults = yield* session.execute(names, { min: 30 });
                const oldest = yield* session.withTransaction((tx) =>
                    tx.execute(names, { min: 40 }),
                );
                return [all, adults, oldest];
            }),
        );
        expect(exit).toEqual(Exit.succeed([["Ada", "Alan", "Kim"], ["Ada", "Alan"], ["Alan"]]));
    });

    test("the binding codec refuses a fractional age", async () => {
        const exit = await run(Effect.flatMap(Surreal, (db) => db.execute(names, { min: 1.5 })));
        expect(failure(exit)).toMatchObject({ _tag: "StatementEncodeError", binding: "min" });
    });

    test("decode rejects a missing slot, a stray value and a malformed row", async () => {
        for (const [results, slot] of [
            [[undefined, undefined], 0],
            [[undefined, "stray", ["Ada"]], 2],
            [[undefined, undefined, [42]], 3],
        ] as const) {
            const exit = await Effect.runPromiseExit(names.decode(results));
            // Decoding supplied data has no execution or commit to report.
            expect(failure(exit)).toMatchObject({
                _tag: "StatementDecodeError",
                slot,
                committed: false,
            });
        }
    });

    test("execute retains the decode failure for a malformed server row", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                yield* db.query("UPDATE person:ada SET name = 42");
                return yield* db.execute(names, { min: 30 });
            }),
        );
        expect(failure(exit)).toMatchObject({
            _tag: "StatementWriteOutcomeError",
            cause: { _tag: "StatementDecodeError", slot: 3, committed: true },
        });
    });

    test("a mapped decode failure inside a transaction stays provisional and rolls back", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const failed = yield* Effect.exit(
                    db.withTransaction((tx) =>
                        Effect.andThen(
                            tx.query("UPDATE person:ada SET name = 42"),
                            tx.execute(names, { min: 30 }),
                        ),
                    ),
                );
                expect(failure(failed)).toMatchObject({
                    _tag: "StatementDecodeError",
                    slot: 3,
                    committed: false,
                });
                return yield* db.query("SELECT VALUE name FROM person:ada");
            }),
        );
        expect(exit).toEqual(Exit.succeed([["Ada"]]));
    });

    test("execute classifies the declared THROW", async () => {
        const exit = await run(Effect.flatMap(Surreal, (db) => db.execute(names, { min: -1 })));
        expect(failure(exit)).toMatchObject({ _tag: "StatementThrown", reason: "negative age" });
    });

    test("the same classifier distinguishes an undeclared server THROW", async () => {
        const exit = await run(Effect.flatMap(Surreal, (db) => db.query('THROW "unknown";')));
        const error = failure(exit);
        expect(error._tag).toBe("SurrealThrownError");
        if (error._tag === "SurrealThrownError") {
            expect(names.classify(error)).toMatchObject({
                _tag: "StatementUnexpectedThrow",
                reason: "unknown",
            });
        }
    });
});
