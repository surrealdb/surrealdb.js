/**
 * The version bounds of 2.2.2, as `surrealdb` exports them, the fields the version error keeps,
 * and a `reconnect` schedule other than the default followed delay by delay.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import { isVersionSupported, MAXIMUM_VERSION, MINIMUM_VERSION } from "../../../../sdk/src/index.ts";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run, settle } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

describe("the supported versions", () => {
    test("MAXIMUM_VERSION is 2.2.2's 5.0.0, and the first version not supported", () => {
        expect(MAXIMUM_VERSION).toBe("5.0.0");
        expect(MINIMUM_VERSION).toBe("2.1.0");
        expect(isVersionSupported("surrealdb-4.9.9")).toBe(true);
        expect(isVersionSupported("surrealdb-5.0.0")).toBe(false);
        expect(isVersionSupported("surrealdb-2.1.0")).toBe(true);
        expect(isVersionSupported("surrealdb-2.0.9")).toBe(false);
    });

    test("versions compare by their numbers, not their text, at either end, as 2.2.2's collation does", () => {
        // As text, 3.10.0 sorts before 3.3.0 and 3.9.0 after 3.10.0.
        expect(isVersionSupported("surrealdb-3.10.0", "3.3.0")).toBe(true);
        expect(isVersionSupported("surrealdb-3.9.0", "2.1.0", "3.10.0")).toBe(true);
        expect(isVersionSupported("surrealdb-3.10.0", "2.1.0", "3.9.0")).toBe(false);
    });

    test("an unsupported version fails with the version, the minimum and the maximum", async () => {
        const server = fakeServer({ version: "surrealdb-1.5.0" });
        const exit = await run(
            Effect.exit(connect(url, { dial: server.dial, reconnect: Schedule.recurs(0) })),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealUnsupportedVersionError",
            version: "surrealdb-1.5.0",
            minimum: MINIMUM_VERSION,
            maximum: MAXIMUM_VERSION,
        });
    });
});

describe("reconnect, a Schedule", () => {
    test("Schedule.recurs(0) does not dial again: connecting fails with one attempt", async () => {
        const server = fakeServer({ sockets: () => "refuse" });
        const exit = await run(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(connect(url, { dial: server.dial, reconnect: Schedule.recurs(0) })),
                );
                yield* settle;
                yield* TestClock.adjust("1 hour");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        // One attempt walks the ladder of subprotocols: two sockets, and no more.
        expect(server.sockets).toHaveLength(2);
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealConnectError",
            attempts: 1,
        });
    });

    test("Schedule.recurs(2) dials twice more: connecting fails with three attempts", async () => {
        const server = fakeServer({ sockets: () => "refuse" });
        const exit = await run(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(connect(url, { dial: server.dial, reconnect: Schedule.recurs(2) })),
                );
                yield* settle;
                yield* TestClock.adjust("1 hour");
                yield* settle;
                return yield* Fiber.join(fiber);
            }),
        );
        // Three attempts, each walking the ladder of subprotocols: six sockets.
        expect(server.sockets).toHaveLength(6);
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealConnectError",
            attempts: 3,
        });
    });

    test("an exponential schedule dials again after 1, 2 and 4 seconds, then gives up", async () => {
        const server = fakeServer({ sockets: () => "refuse" });
        const dialled: Array<number> = [];
        const exit = await run(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkScoped(
                    Effect.exit(
                        connect(url, {
                            dial: server.dial,
                            reconnect: Schedule.exponential("1 second", 2).pipe(
                                Schedule.upTo({ times: 3 }),
                            ),
                        }),
                    ),
                );
                yield* settle;
                dialled.push(server.sockets.length);
                const steps = [
                    "999 millis",
                    "1 millis",
                    "1999 millis",
                    "1 millis",
                    "4 seconds",
                ] as const;
                for (const step of steps) {
                    yield* TestClock.adjust(step);
                    yield* settle;
                    dialled.push(server.sockets.length);
                }
                return yield* Fiber.join(fiber);
            }),
        );
        // Each attempt walks the ladder of subprotocols: two sockets.
        expect(dialled).toEqual([2, 2, 4, 4, 6, 8]);
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toMatchObject({
            _tag: "SurrealConnectError",
            attempts: 4,
        });
    });

    test("a jittered schedule dials again within 20 % of its delay, not at the delay itself", async () => {
        const delays: Array<number> = [];
        for (let round = 0; round < 5; round++) {
            const server = fakeServer({ sockets: () => "refuse" });
            const dialled: Array<number> = [];
            let at = 0;
            await run(
                Effect.gen(function* () {
                    const fiber = yield* Effect.forkScoped(
                        Effect.exit(
                            connect(url, {
                                dial: server.dial,
                                reconnect: Schedule.spaced("10 seconds").pipe(
                                    Schedule.jittered,
                                    Schedule.upTo({ times: 1 }),
                                ),
                            }),
                        ),
                    );
                    yield* settle;
                    dialled.push(server.sockets.length);
                    yield* TestClock.adjust("7999 millis");
                    yield* settle;
                    dialled.push(server.sockets.length);
                    // Then in steps of 100 ms up to 12 s, noting when the second attempt dials.
                    for (let elapsed = 8000; elapsed <= 12000; elapsed += 100) {
                        yield* TestClock.adjust(elapsed === 8000 ? "1 millis" : "100 millis");
                        yield* settle;
                        if (at === 0 && server.sockets.length > 2) at = elapsed;
                    }
                    dialled.push(server.sockets.length);
                    return yield* Fiber.join(fiber);
                }),
            );
            expect(dialled).toEqual([2, 2, 4]);
            delays.push(at);
        }
        for (const delay of delays) {
            expect(delay).toBeGreaterThanOrEqual(8000);
            expect(delay).toBeLessThanOrEqual(12000);
        }
        // Without the jitter every delay is exactly 10 s.
        expect(delays.some((delay) => delay !== 10000)).toBe(true);
    });
});
