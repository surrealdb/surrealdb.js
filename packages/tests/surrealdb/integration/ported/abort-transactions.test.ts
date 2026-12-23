/**
 * Ported from 2.x `integration/abort-transactions.test.ts`. A batch of queries, `transaction([...])`,
 * is one request, so it runs over HTTP as well as WebSocket. Abandoning it is interrupting its
 * fiber, with `Effect.timeout` here, in place of 2.x's signal. 2.x ran these over WebSocket and
 * HTTP only, and so do these: closing an embedded engine waits for the calls it is running.
 */
import { expect } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { remoteClient, remoteTargets, run, suite, Target } from "../harness.ts";
import { structuredErrors } from "../server-version.ts";

/** A statement far slower than any of these tests is willing to wait. */
const SLOW = "SLEEP 5s";

/** How long something abandoned after a fraction of a second may take to report it. */
const PROMPT = 2000;

const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
        const started = performance.now();
        const exit = yield* Effect.exit(effect);
        return { ms: performance.now() - started, exit };
    });

const timedOut = (exit: Exit.Exit<unknown, unknown>): boolean => {
    const error = Exit.findErrorOption(exit);
    return error._tag === "Some" && Cause.isTimeoutError(error.value);
};

const tagOf = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string | undefined => {
    const error = Exit.findErrorOption(exit);
    return error._tag === "Some" ? error.value._tag : undefined;
};

run(
    suite({
        name: "transaction([...]) and interruption",
        targets: remoteTargets,
        tests: [
            {
                name: "a batch is abandoned promptly, and the connection answers the next",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const { ms, exit } = yield* timed(
                        // Bare expressions: a `RETURN` ends a transaction there and then.
                        Effect.timeout(db.transaction(["1", SLOW, "2"]), 150),
                    );
                    expect(timedOut(exit)).toBe(true);
                    expect(ms).toBeLessThan(PROMPT);
                    expect(yield* db.transaction(["1", "2"])).toStrictEqual([1, 2]);
                }),
            },
            {
                name: "the requestTimeout of the connection applies to a batch",
                run: Effect.gen(function* () {
                    const client = remoteClient(yield* Target, { requestTimeout: 200 });
                    if (client === undefined) return;
                    const { ms, exit } = yield* timed(
                        Effect.provide(
                            Effect.gen(function* () {
                                const db = yield* Surreal;
                                return yield* db.transaction([SLOW]);
                            }),
                            client,
                        ),
                    );
                    expect(tagOf(exit)).toBe("SurrealTimeoutError");
                    expect(ms).toBeLessThan(PROMPT);
                }),
            },
            {
                name: "the error which made a batch fail is the one it fails with",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const exit = yield* Effect.exit(
                        db.transaction(["'a'", "THROW 'the real cause'"]),
                    );
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" && error.value._tag).toBe("SurrealThrownError");
                    expect(error._tag === "Some" && error.value.message).toContain(
                        "the real cause",
                    );
                }),
            },
            {
                name: "a batch which is abandoned is still atomic: both of its records exist, or neither",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE TABLE person SCHEMALESS");
                    // The two records are written before the wait and committed after it. Whether
                    // the server carries on to commit is not for the client to tell.
                    yield* Effect.exit(
                        Effect.timeout(
                            db.transaction([
                                "CREATE person:one",
                                "CREATE person:two",
                                "SLEEP 600ms",
                            ]),
                            150,
                        ),
                    );
                    yield* Effect.sleep(1200);
                    const one = yield* db.select(new RecordId("person", "one"));
                    const two = yield* db.select(new RecordId("person", "two"));
                    expect(one === undefined).toBe(two === undefined);
                }),
            },
        ],
    }),
);
