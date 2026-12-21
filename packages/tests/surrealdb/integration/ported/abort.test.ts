/**
 * Ported from 2.x `integration/abort.test.ts`. 3.0 has no `AbortSignal` in its Effect API
 * (decision 9): a call is abandoned by interrupting its fiber, with `Fiber.interrupt` or
 * `Effect.timeout`, and interruption abandons the wait without undoing what the server did
 * (decision 20). The promise facade turns a signal into that interruption (decision 14), and its
 * tests are the `promise` lane's. What 2.x tested of the signal itself is recorded on the file's
 * row of `v3/PARITY.md`.
 *
 * 2.x ran these over WebSocket and HTTP only, and so do most of these: closing an embedded engine
 * waits for the calls it is running, so each would take the five seconds of `SLOW`. The engines
 * run their own suites at the end, with a shorter statement. An interrupted stream ends at once on
 * both engines: the Node engine's close of a stream, which waits for the statement, runs in the
 * engine layer's scope, not in the reader's.
 */
import { expect } from "bun:test";
import { RecordId, Surreal } from "@surrealdb/effect";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { remoteClient, remoteTargets, root, run, suite, Target } from "../harness.ts";
import { sessions, streaming, structuredErrors } from "../server-version.ts";

/** A statement far slower than any of these tests is willing to wait. */
const SLOW = "SLEEP 5s";

/**
 * How long a call abandoned after a fraction of a second may take to report it. Far below SLOW,
 * and generous enough for a loaded machine.
 */
const PROMPT = 2000;

/** How long an effect takes, in milliseconds, and how it ended. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
        const started = performance.now();
        const exit = yield* Effect.exit(effect);
        return { ms: performance.now() - started, exit };
    });

/** Runs `effect` on a fiber of its own, and interrupts it after `after` milliseconds. */
const interruptedAfter = <A, E, R>(effect: Effect.Effect<A, E, R>, after: number) =>
    timed(
        Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(effect);
            yield* Effect.sleep(after);
            yield* Fiber.interrupt(fiber);
            return yield* Fiber.await(fiber);
        }),
    );

/** The fiber's own exit, as `interruptedAfter` answers it, was an interruption. */
const interrupted = (exit: Exit.Exit<Exit.Exit<unknown, unknown>, unknown>): boolean =>
    Exit.isSuccess(exit) && Exit.isFailure(exit.value) && Exit.hasInterrupts(exit.value);

/** The call failed with the `TimeoutError` of `Effect.timeout`. */
const timedOut = (exit: Exit.Exit<unknown, unknown>): boolean => {
    const error = Exit.findErrorOption(exit);
    return error._tag === "Some" && Cause.isTimeoutError(error.value);
};

/** 2.x's `defineSlowFunction`: `sleep` as an expression, which `run` can call. */
const defineSlowFunction = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query("DEFINE FUNCTION fn::slow() { RETURN sleep(5s); }");
});

run(
    suite({
        name: "interruption",
        // Closing an engine waits for its calls in flight: the engine suites below.
        targets: remoteTargets,
        tests: [
            {
                name: "a slow query is abandoned promptly when its fiber is interrupted",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const { ms, exit } = yield* interruptedAfter(db.query(SLOW), 100);
                    expect(interrupted(exit)).toBe(true);
                    expect(ms).toBeLessThan(PROMPT);
                }),
            },
            {
                name: "Effect.timeout abandons it with Effect's TimeoutError",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const { ms, exit } = yield* timed(Effect.timeout(db.query(SLOW), 150));
                    expect(timedOut(exit)).toBe(true);
                    expect(ms).toBeLessThan(PROMPT);
                }),
            },
            {
                name: "the connection remains usable after queries have been abandoned",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* Effect.exit(Effect.timeout(db.query(SLOW), 100));
                    const { ms, exit } = yield* timed(db.query("RETURN 1 + 1"));
                    expect(exit).toStrictEqual(Exit.succeed([2]));
                    expect(ms).toBeLessThan(PROMPT);
                }),
            },
            {
                name: "many abandoned queries leave nothing behind",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const fibers = yield* Effect.forEach(Array.from({ length: 25 }), () =>
                        Effect.forkChild(db.query(SLOW)),
                    );
                    yield* Effect.sleep(100);
                    yield* Fiber.interruptAll(fibers);
                    const exits = yield* Effect.forEach(fibers, Fiber.await);
                    expect(exits.every((exit) => Exit.hasInterrupts(exit))).toBe(true);
                    const { ms, exit } = yield* timed(db.query("RETURN 1"));
                    expect(exit).toStrictEqual(Exit.succeed([1]));
                    expect(ms).toBeLessThan(PROMPT);
                }),
            },
            {
                name: "a call of run() is abandoned promptly",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* defineSlowFunction;
                    const { ms, exit } = yield* timed(Effect.timeout(db.run("fn::slow"), 100));
                    expect(timedOut(exit)).toBe(true);
                    expect(ms).toBeLessThan(PROMPT);
                }),
            },
            {
                name: "a write which had been sent before the interruption is not undone",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE TABLE person SCHEMALESS");
                    // The write is done at once, and the rest of the query takes a while.
                    const { exit } = yield* timed(
                        Effect.timeout(
                            db.query(`CREATE person:written SET name = 'Tobie'; ${SLOW}`),
                            300,
                        ),
                    );
                    expect(timedOut(exit)).toBe(true);
                    // The caller stopped waiting, but not the server: the write is there.
                    const written = yield* db.select(new RecordId("person", "written"));
                    expect(written).toMatchObject({ name: "Tobie" });
                }),
            },
            {
                name: "it is told apart from the TIMEOUT clause which the server enforces",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("CREATE person:1; CREATE person:2; CREATE person:3;");
                    // The server gives up on this one, long before the client would.
                    const { ms, exit } = yield* timed(
                        db.query("SELECT sleep(300ms) FROM person TIMEOUT 100ms"),
                    );
                    expect(timedOut(exit)).toBe(false);
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" && error.value._tag).toBe("SurrealQueryError");
                    expect(ms).toBeLessThan(PROMPT);
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "interrupting a stream",
        // Closing an engine waits for its calls in flight: the engine suites below.
        targets: remoteTargets,
        needs: ["streaming"],
        tests: [
            {
                name: "a stream of rows ends when its fiber is interrupted, and lets go of what it held",
                server: streaming,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const { ms, exit } = yield* interruptedAfter(
                        Stream.runDrain(db.queryRows("RETURN sleep(5s)")),
                        100,
                    );
                    expect(interrupted(exit)).toBe(true);
                    expect(ms).toBeLessThan(PROMPT);
                    expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "interruption on a session of its own",
        // Closing an engine waits for its calls in flight: the engine suites below.
        targets: remoteTargets,
        needs: ["sessions"],
        tests: [
            {
                name: "a query of another session is abandoned, and the session carries on",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const target = yield* Target;
                    // A new session has nothing of the first: it is signed in on a server, where an
                    // engine has no users.
                    const session = yield* db.newSession({
                        namespace: target.namespace,
                        database: target.database,
                        ...(target.server === undefined ? {} : { auth: root }),
                    });
                    const { exit } = yield* timed(Effect.timeout(session.query(SLOW), 100));
                    expect(timedOut(exit)).toBe(true);
                    expect(yield* session.query("RETURN 1")).toStrictEqual([1]);
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "interruption inside a transaction",
        // Closing an engine waits for its calls in flight: the engine suites below.
        targets: remoteTargets,
        needs: ["transactions"],
        tests: [
            {
                name: "a query abandoned inside a transaction cancels it, and the connection is usable",
                server: sessions,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE TABLE person SCHEMALESS");
                    const { exit } = yield* timed(
                        Effect.timeout(
                            db.withTransaction((tx) =>
                                Effect.gen(function* () {
                                    yield* tx.create(new RecordId("person", "inside"), {
                                        content: { name: "Inside" },
                                    });
                                    yield* tx.query(SLOW);
                                }),
                            ),
                            300,
                        ),
                    );
                    expect(timedOut(exit)).toBe(true);
                    expect(yield* db.query("SELECT * FROM person")).toStrictEqual([[]]);
                    expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "requestTimeout",
        targets: remoteTargets,
        tests: [
            {
                name: "a connection default limits the wait for every query",
                run: Effect.gen(function* () {
                    yield* defineSlowFunction;
                    const client = remoteClient(yield* Target, { requestTimeout: 200 });
                    if (client === undefined) return;
                    yield* Effect.provide(
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            const { ms, exit } = yield* timed(db.query(SLOW));
                            const error = Exit.findErrorOption(exit);
                            expect(error._tag === "Some" && error.value._tag).toBe(
                                "SurrealTimeoutError",
                            );
                            expect(ms).toBeLessThan(PROMPT);
                            // A call of run() is held to it too, and the next query is not.
                            const ran = Exit.findErrorOption(
                                yield* Effect.exit(db.run("fn::slow")),
                            );
                            expect(ran._tag === "Some" && ran.value._tag).toBe(
                                "SurrealTimeoutError",
                            );
                            expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                        }),
                        client,
                    );
                }),
            },
            {
                name: "queries which finish in time are unaffected",
                run: Effect.gen(function* () {
                    const client = remoteClient(yield* Target, { requestTimeout: 5000 });
                    if (client === undefined) return;
                    const answer = yield* Effect.provide(
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            return yield* db.query("RETURN 1");
                        }),
                        client,
                    );
                    expect(answer).toStrictEqual([1]);
                }),
            },
        ],
    }),
);

/** A statement slow enough to interrupt, and short enough for an engine to finish soon after. */
const SHORT = 1500;

/** A slow call made with the client, interrupted after 100 ms, ends long before it would finish. */
const abandonedPromptly = <A, E, R>(
    call: (db: Surreal["Service"]) => Effect.Effect<A, E, R>,
): Effect.Effect<void, never, Surreal | R> =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        const { ms, exit } = yield* interruptedAfter(call(db), 100);
        expect(interrupted(exit)).toBe(true);
        expect(ms).toBeLessThan(SHORT - 500);
    });

const slowQuery = (db: Surreal["Service"]) => db.query(`SLEEP ${SHORT}ms`);
const slowRows = (db: Surreal["Service"]) =>
    Stream.runDrain(db.queryRows(`RETURN sleep(${SHORT}ms)`));

run(
    suite({
        name: "interruption over an embedded engine",
        targets: ["node", "wasm"],
        tests: [
            {
                name: "a slow query is abandoned promptly when its fiber is interrupted",
                run: abandonedPromptly(slowQuery),
            },
        ],
    }),
);

run(
    suite({
        name: "interrupting a stream over an embedded engine",
        needs: ["streaming"],
        targets: ["wasm"],
        tests: [
            {
                name: "a stream of rows ends promptly when its fiber is interrupted",
                run: abandonedPromptly(slowRows),
            },
        ],
    }),
);

run(
    suite({
        name: "interrupting a stream over an embedded engine",
        needs: ["streaming"],
        targets: ["node"],
        tests: [
            {
                name: "a stream of rows ends promptly when its fiber is interrupted",
                run: abandonedPromptly(slowRows),
            },
        ],
    }),
);
