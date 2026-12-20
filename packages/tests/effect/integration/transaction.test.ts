import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { RecordId } from "surrealdb";
import { has3x, outcome, runWith } from "../helpers";

const is3x = await has3x();

const a = new RecordId("account", "a");
const b = new RecordId("account", "b");

const seed = SurrealClient.request((db) =>
    db.query("CREATE account:a SET balance = 100; CREATE account:b SET balance = 0;"),
);

const balanceOf = (id: RecordId) =>
    SurrealClient.request((db) => db.select(id), {
        schema: Schema.Struct({ balance: Schema.Number }),
    }).pipe(Effect.map((account) => account.balance));

const transfer = (amount: number) =>
    Effect.gen(function* () {
        yield* SurrealClient.request((tx) =>
            tx.query("UPDATE $a SET balance -= $n", { a, n: amount }),
        );
        yield* SurrealClient.request((tx) =>
            tx.query("UPDATE $b SET balance += $n", { b, n: amount }),
        );
    });

describe.skipIf(!is3x)("withTransaction", () => {
    test("commits when the body succeeds", async () => {
        const balances = await runWith(
            Effect.gen(function* () {
                yield* seed;
                yield* SurrealClient.withTransaction(transfer(10));
                return [yield* balanceOf(a), yield* balanceOf(b)];
            }),
        );

        expect(balances).toEqual([90, 10]);
    });

    test("cancels when the body fails, including writes of an Effect made before it began", async () => {
        const [exit, balance] = await runWith(
            Effect.gen(function* () {
                yield* seed;
                const drain = SurrealClient.request((db) =>
                    db.query("UPDATE $a SET balance = 0", { a }),
                );
                const exit = yield* SurrealClient.withTransaction(
                    Effect.gen(function* () {
                        yield* drain;
                        return yield* Effect.fail("boom" as const);
                    }),
                ).pipe(Effect.exit);
                return [exit, yield* balanceOf(a)] as const;
            }),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        expect(balance).toBe(100);
    });

    test("cancels when the body is interrupted", async () => {
        const balance = await runWith(
            Effect.gen(function* () {
                yield* seed;
                yield* SurrealClient.withTransaction(
                    Effect.gen(function* () {
                        yield* transfer(10);
                        yield* Effect.never;
                    }),
                ).pipe(Effect.timeout("200 millis"), Effect.exit);
                return yield* balanceOf(a);
            }),
        );

        expect(balance).toBe(100);
    });

    test("withoutTransaction escapes it", async () => {
        const balance = await runWith(
            Effect.gen(function* () {
                yield* seed;
                yield* SurrealClient.withTransaction(
                    SurrealClient.withoutTransaction(
                        SurrealClient.request((db) => db.query("UPDATE $b SET balance = 7", { b })),
                    ).pipe(Effect.andThen(Effect.fail("x"))),
                ).pipe(Effect.exit);
                return yield* balanceOf(b);
            }),
        );

        expect(balance).toBe(7);
    });

    test("misuse is a defect: an outlived context, a session call, nesting", async () => {
        const outcomes = await runWith(
            Effect.gen(function* () {
                yield* seed;

                let leaked: Effect.Effect<unknown, unknown> = Effect.void;
                yield* SurrealClient.withTransaction(
                    Effect.gen(function* () {
                        const context = yield* Effect.context<SurrealClient.SurrealClient>();
                        leaked = Effect.provideContext(
                            SurrealClient.request((tx) => tx.query("RETURN 1")),
                            context,
                        );
                    }),
                );

                return [
                    outcome(yield* Effect.exit(leaked)),
                    outcome(
                        yield* SurrealClient.withTransaction(
                            SurrealClient.use({ database: "x" }),
                        ).pipe(Effect.exit),
                    ),
                    outcome(
                        yield* SurrealClient.withTransaction(
                            SurrealClient.withTransaction(Effect.void),
                        ).pipe(Effect.exit),
                    ),
                ];
            }),
        );

        expect(outcomes).toEqual(["defect", "defect", "defect"]);
    });

    test("conflicting transactions all land when retried while isRetryable", async () => {
        let attempts = 0;
        const increment = (n: number) =>
            SurrealClient.withSession(
                SurrealClient.withTransaction(
                    Effect.gen(function* () {
                        attempts++;
                        yield* SurrealClient.request((tx) =>
                            tx.query("UPDATE $a SET balance += $n", { a, n }),
                        );
                        yield* Effect.sleep("150 millis");
                    }),
                ).pipe(Effect.retry({ while: (error) => error.isRetryable, times: 5 })),
                { fork: true },
            );

        const balance = await runWith(
            Effect.gen(function* () {
                yield* seed;
                yield* Effect.all([increment(1), increment(2)], { concurrency: 2 });
                return yield* balanceOf(a);
            }),
        );

        expect(balance).toBe(103);
        expect(attempts).toBeGreaterThanOrEqual(2);
    });
});

describe("over HTTP", () => {
    test("an interactive transaction is reason UnsupportedError; a batch one works", async () => {
        const [interactive, batch] = await runWith(
            Effect.gen(function* () {
                yield* seed;
                const interactive = yield* SurrealClient.withTransaction(transfer(10)).pipe(
                    Effect.exit,
                );
                const batch = yield* SurrealClient.transaction([
                    "UPDATE account:a SET balance -= 10",
                    "UPDATE account:b SET balance += 10",
                ]);
                return [outcome(interactive), batch] as const;
            }),
            "http",
        );

        expect(interactive).toBe("UnsupportedError");
        expect(batch).toHaveLength(2);
    });
});
