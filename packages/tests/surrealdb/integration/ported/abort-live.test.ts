/**
 * Ported from 2.x `integration/abort-live.test.ts`. A live query belongs to the scope it was made
 * in: closing that scope, or interrupting the fiber that holds it, kills it on the server
 * (decisions 13 and 21). That stands in for 2.x's signal on a request scope. Registration cannot
 * be interrupted half-way, so however an interruption falls against it nothing is left on the
 * server. Each test runs over every target with live queries.
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RecordId, Surreal, SurrealLiveClosedError } from "surrealdb";
import { run, suite } from "../harness.ts";
import { personTable } from "./fixtures.ts";

/** The live queries the server holds for `person`. */
const lives = Effect.gen(function* () {
    const db = yield* Surreal;
    const [info] = yield* db.query("INFO FOR TABLE person");
    return typeof info === "object" &&
        info !== null &&
        "lives" in info &&
        typeof info.lives === "object" &&
        info.lives !== null
        ? Object.keys(info.lives)
        : [];
});

/** `lives`, asked again every 100 ms until none is left or five seconds have passed. */
const livesSettled = Effect.gen(function* () {
    for (let attempt = 0; attempt < 50; attempt++) {
        const left = yield* lives;
        if (left.length === 0) return left;
        yield* Effect.sleep(100);
    }
    return yield* lives;
});

const setup = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query("DEFINE TABLE person SCHEMALESS");
});

run(
    suite({
        name: "live queries and their scope",
        needs: ["live"],
        tests: [
            {
                name: "closing its scope kills the live query on the server, and reading ends cleanly",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const scope = yield* Scope.make();
                    const handle = yield* Scope.provide(db.live(personTable), scope);
                    expect(yield* lives).toHaveLength(1);
                    const received: Array<string> = [];
                    const reading = yield* Effect.forkChild(
                        Stream.runForEach(handle.events, (event) =>
                            Effect.sync(() => received.push(event.action)),
                        ),
                    );
                    yield* db.create(new RecordId("person", 1), { content: { n: 1 } });
                    for (let attempt = 0; attempt < 50 && received.length === 0; attempt++) {
                        yield* Effect.sleep(20);
                    }
                    expect(received).toEqual(["CREATE"]);
                    yield* Scope.close(scope, Exit.void);
                    // Reading ends with the reason: the query was killed. 2.x ended the iteration
                    // without one; 3.0's stream always says why it ended (decision 13).
                    const ended = yield* Fiber.await(reading);
                    const reason = Exit.findErrorOption(ended);
                    expect(
                        reason._tag === "Some" &&
                            reason.value instanceof SurrealLiveClosedError &&
                            reason.value.reason,
                    ).toBe("killed");
                    // Gone from the server too, which is what stops it leaking.
                    expect(yield* livesSettled).toEqual([]);
                    // And the connection is none the worse for it.
                    yield* db.create(new RecordId("person", 2), { content: { n: 2 } });
                    expect(received).toHaveLength(1);
                    expect(yield* db.query("RETURN 1")).toStrictEqual([1]);
                }),
            },
            {
                name: "however an interruption falls against registering, nothing is left on the server",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    let settled = 0;
                    // Interrupts at every moment from before the request is sent to after it has
                    // been answered.
                    for (let delay = 0; delay < 30; delay++) {
                        const registering = yield* Effect.forkChild(
                            Effect.scoped(Effect.andThen(db.live(personTable), Effect.never)),
                        );
                        yield* Effect.sleep(delay % 4);
                        yield* Fiber.interrupt(registering);
                        settled += 1;
                    }
                    expect(settled).toBe(30);
                    // One registered after its caller stopped waiting is killed as it lands.
                    expect(yield* livesSettled).toEqual([]);
                }),
            },
            {
                name: "a live query whose scope stays open is untouched when another's closes",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const gone = yield* Scope.make();
                    yield* Scope.provide(db.live(personTable), gone);
                    yield* db.live(personTable);
                    expect(yield* lives).toHaveLength(2);
                    yield* Scope.close(gone, Exit.void);
                    for (let attempt = 0; attempt < 50; attempt++) {
                        if ((yield* lives).length === 1) break;
                        yield* Effect.sleep(100);
                    }
                    expect(yield* lives).toHaveLength(1);
                }),
            },
        ],
    }),
);
