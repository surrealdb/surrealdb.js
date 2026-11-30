/**
 * Check 14 of `v3/GOAL.md` (decision 11): a `.surql` file imported through `effect-surrealkit`'s
 * content mapper, run with `execute` against a server.
 *
 * It needs `effect-surrealkit` in this directory's `node_modules` (`install.ts`), and runs with
 * the package's Bun loader, which renders the `.surql` import as the mapper does for `tsc`:
 *
 *     cd packages/tests/surrealdb/mapper
 *     bun test --preload ./node_modules/effect-surrealkit/dist/register.js ./surql.server.ts
 *
 * Its types are checked by this directory's tsconfig with `--runExternalCode`, which types the
 * import; without the flag the import is TS2307.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { Auth, Database, Namespace, Surreal } from "surrealdb";
import { type Server, start } from "../integration/client/server.ts";
import { startHookLimit } from "../integration/limits.ts";
import { olderThanKit, olderThanStatement } from "./statements.ts";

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

const run = <A, E>(program: Effect.Effect<A, E, Surreal>) =>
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
    test("the mapper's statement is the file's text, with its slots and its declared THROW", () => {
        expect(olderThanKit.sql).toContain('THROW "negative age"');
        expect(olderThanKit.slots).toBe(3);
        expect(olderThanKit.valueSlot).toBe(3);
        expect(olderThanKit.throws).toEqual(["negative age"]);
        expect(olderThanStatement["~surrealdb/statement"]).toBe(1);
        expect(olderThanStatement.text).toBe(olderThanKit.sql);
    });

    test("execute binds through the codecs, sends the text, and decodes the value's slot", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.execute(olderThanStatement, { min: 30 });
            }),
        );
        expect(exit).toEqual(Exit.succeed(["Ada", "Alan"]));
    });

    test("the declared THROW is the statement's own error, through classify", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const db = yield* Surreal;
                return yield* db.execute(olderThanStatement, { min: -1 });
            }),
        );
        const error = failure(exit);
        expect(error._tag).toBe("SurqlThrown");
        if (error._tag !== "SurqlThrown") return;
        expect(error.declared).toEqual(["negative age"]);
        expect(error.cause._tag).toBe("SurrealThrownError");
    });

    test("the arguments are those the mapper typed", () => {
        const typed = Effect.gen(function* () {
            const db = yield* Surreal;
            // @ts-expect-error `min` is a number: the mapper typed the file's one free name
            yield* db.execute(olderThanStatement, { min: "30" });
            // @ts-expect-error `min` is the binding the text reads: an input without it does not run
            yield* db.execute(olderThanStatement, {});
        });
        expect(Effect.isEffect(typed)).toBe(true);
    });
});
