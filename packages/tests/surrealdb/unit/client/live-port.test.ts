/**
 * The 2.x unit tests of live queries on a request scope, ported: `packages/tests/surrealdb/unit/abort/live.test.ts`
 * and `unit/abort/live-credentials.test.ts`. A request scope's signal is the caller's own scope
 * here (decision 9): leaving it kills the query, and interrupting the caller stops it. What
 * `live.test.ts` and `live-defects.test.ts` already cover is not repeated; `v3/PARITY.md` says what
 * became of the rest.
 */
import { describe, expect, test } from "bun:test";
import { Uuid } from "@surrealdb/sqon";
import { Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealLiveClosedError } from "../../../../sdk/src/errors.ts";
import { closed, created, drain, isLive, person, setup, thenEnd, uuids } from "./live-fakes.ts";
import { capturedLogs, failed, failureOf, ok } from "./tx-live-fakes.ts";

/** The live capability of a setup, as a layer. */
const liveLayer = (live: { readonly shape: Capability.LiveShape }) =>
    Layer.succeed(Capability.Live, live.shape);

/** The id the server gives the `n`th registration. */
const nthId = (n: number) => new Uuid(`018f0f4e-0000-7000-8000-${String(n).padStart(12, "0")}`);

/** The first event of a stream. */
const first = <A, E, R>(events: Stream.Stream<A, E, R>) =>
    Effect.map(Stream.runCollect(Stream.take(events, 1)), (all) => all[0]);

/** The id a `KILL` was sent with. */
const killedId = (params: ReadonlyArray<unknown>): string => {
    const bindings = params[1];
    const id =
        typeof bindings === "object" && bindings !== null && "bind__0" in bindings
            ? bindings.bind__0
            : undefined;
    return id instanceof Uuid ? id.toString() : "";
};

describe("a live query's scope is the request it belongs to", () => {
    test("a query in a scope that stays open is not touched by another scope's end", async () => {
        const { operations, provide, kills } = setup([
            thenEnd([created(1)], "open"),
            thenEnd([created(2)], "open"),
        ]);
        const seen = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const stays = yield* operations.live(person);
                    // Another request's query, in a scope of its own that ends.
                    yield* Effect.scoped(operations.live(person));
                    const event = yield* first(stays.events);
                    return { event, killedSoFar: kills().length };
                }),
            ),
        );
        expect(seen.event).toMatchObject({ action: "CREATE", value: { n: 1 } });
        // Only the query whose scope ended was killed while the other stayed.
        expect(seen.killedSoFar).toBe(1);
        expect(killedId(kills()[0]?.params ?? [])).toBe(uuids[1]?.toString());
    });

    test("a query the server ended is not killed when its scope closes", async () => {
        const { operations, provide, kills } = setup([thenEnd([created(1)], closed("killed"))]);
        const { seen, end } = await Effect.runPromise(
            provide(Effect.flatMap(operations.live(person), (handle) => drain(handle.events))),
        );
        expect(seen).toHaveLength(1);
        expect(end).toStrictEqual(closed("killed"));
        expect(kills()).toHaveLength(0);
    });

    test("a caller interrupted before it runs registers nothing", async () => {
        const { operations, provide, transport } = setup([]);
        const exit = await Effect.runPromise(
            Effect.exit(provide(Effect.andThen(Effect.interrupt, operations.live(person)))),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(transport.calls).toHaveLength(0);
    });

    test("a reader interrupted while it reads leaves the query to its scope, which kills it once", async () => {
        const { operations, live, kills } = setup([thenEnd([], "open")]);
        await Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const handle = yield* Scope.provide(scope)(operations.live(person)).pipe(
                    Effect.provide(liveLayer(live)),
                );
                const reader = yield* Effect.forkChild(drain(handle.events));
                yield* Effect.yieldNow;
                yield* Fiber.interrupt(reader);
                expect(kills()).toHaveLength(0);
                yield* Scope.close(scope, Exit.void);
            }),
        );
        expect(kills()).toHaveLength(1);
    });

    test("many requests come and go, and each kills its own query, once", async () => {
        const requests = 25;
        const { operations, provide, kills, transport } = setup(
            Array.from({ length: requests }, () => thenEnd([], "open")),
            { register: (attempt) => Effect.succeed([ok(nthId(attempt))]) },
        );
        await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    for (let request = 0; request < requests; request++) {
                        yield* Effect.scoped(operations.live(person));
                    }
                }),
            ),
        );
        expect(transport.calls.filter(isLive)).toHaveLength(requests);
        expect(kills()).toHaveLength(requests);
        // Each by its own id: no query was killed twice, and none was left.
        const killed = new Set(kills().map((call) => killedId(call.params)));
        expect(killed.size).toBe(requests);
    });
});

describe("a conflict is not sent again (decisions 21 and 37)", () => {
    test("a registration the server reports as a conflict is the failure, and is sent once", async () => {
        const { operations, provide, transport } = setup([], {
            register: () => Effect.succeed([failed("Query", "TransactionConflict", "conflict")]),
        });
        const exit = await Effect.runPromise(Effect.exit(provide(operations.live(person))));
        expect(failureOf(exit)?._tag).toBe("SurrealQueryError");
        expect(transport.calls.filter(isLive)).toHaveLength(1);
    });
});

describe("a KILL refused with a conflict did nothing, and is sent again a bounded number of times (decision 21)", () => {
    test("a KILL the server reports as a conflict each time is sent three times, then logged once", async () => {
        const logs = capturedLogs();
        const { operations, provide, kills } = setup([thenEnd([], "open")], {
            kill: () => Effect.succeed([failed("Query", "TransactionConflict", "conflict")]),
        });
        await Effect.runPromise(provide(operations.live(person)).pipe(Effect.provide(logs.layer)));
        expect(kills()).toHaveLength(3);
        expect(logs.lines.map((line) => String(line.message))).toStrictEqual([
            "surrealdb: kill failed, and is not tried again",
        ]);
    });
});

describe("what ends a stream says why", () => {
    test("the end of the scope ends the stream with killed, after what was buffered", async () => {
        const { operations, live, kills } = setup([thenEnd([created(1), created(2)], "open")]);
        const { seen, end } = await Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const handle = yield* Scope.provide(scope)(operations.live(person)).pipe(
                    Effect.provide(liveLayer(live)),
                );
                for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
                yield* Scope.close(scope, Exit.void);
                return yield* drain(handle.events);
            }),
        );
        expect(seen).toHaveLength(2);
        expect(end).toBeInstanceOf(SurrealLiveClosedError);
        expect(end).toStrictEqual(closed("killed"));
        expect(kills()).toHaveLength(1);
    });
});
