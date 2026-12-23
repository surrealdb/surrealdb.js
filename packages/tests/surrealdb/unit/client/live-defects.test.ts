/**
 * The live-query defects of 2.2.2 (`v3/DEFECTS.md`, D10 to D13), each through the client's live
 * stream, against a scripted transport.
 */
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Stream } from "effect";
import { closed, created, drain, person, setup, thenEnd, uuids } from "./live-fakes.ts";
import { capturedLogs, failed } from "./tx-live-fakes.ts";

describe("the live-query defects of 2.2.2", () => {
    test("D10: what arrives before the events are read is kept, not lost for want of a reader", async () => {
        const staged = Effect.runSync(Deferred.make<void>());
        const { operations, provide } = setup([
            Stream.concat(
                Stream.make(created(1), created(2), created(3)),
                Stream.unwrap(Effect.as(Deferred.succeed(staged, undefined), Stream.never)),
            ),
        ]);
        const ids = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person);
                    // Nobody reads while the notifications arrive.
                    yield* Deferred.await(staged);
                    return (yield* Stream.runCollect(Stream.take(handle.events, 3))).map((event) =>
                        event.action === "GAP" ? "gap" : event.id.id,
                    );
                }),
            ),
        );
        expect(ids).toStrictEqual([1, 2, 3]);
    });

    test("D11: 500 buffered events followed by a kill are all delivered, then the end", async () => {
        const notifications = Array.from({ length: 500 }, (_, n) => created(n));
        const staged = Effect.runSync(Deferred.make<void>());
        const { operations, provide, kills } = setup([
            Stream.ensuring(
                thenEnd(notifications, closed("killed")),
                Deferred.succeed(staged, undefined),
            ),
        ]);
        const { seen, end } = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person);
                    yield* Deferred.await(staged);
                    return yield* drain(handle.events);
                }),
            ),
        );
        expect(seen.map((event) => (event.action === "GAP" ? -1 : event.id.id))).toStrictEqual(
            notifications.map((_, n) => n),
        );
        expect(end).toStrictEqual(closed("killed"));
        // The server ended the query: there is nothing to kill.
        expect(kills()).toHaveLength(0);
    });

    test("D12: a KILL that fails is logged and not tried again, and does not stop the next one", async () => {
        const logs = capturedLogs();
        const { operations, provide, kills } = setup([thenEnd([], "open"), thenEnd([], "open")], {
            kill: () =>
                Effect.succeed([failed("Internal", undefined, "Cannot execute KILL statement")]),
        });
        const first = await Effect.runPromise(
            Effect.exit(Effect.provide(provide(operations.live(person)), logs.layer)),
        );
        expect(Exit.isSuccess(first)).toBe(true);
        expect(kills()).toHaveLength(1);
        expect(logs.lines).toHaveLength(1);
        expect(logs.lines[0]?.level).toBe("Warn");
        expect(String(logs.lines[0]?.message)).toContain("kill failed, and is not tried again");
        // A second query is killed for itself: nothing of the first failure was kept.
        await Effect.runPromise(
            Effect.exit(Effect.provide(provide(operations.live(person)), logs.layer)),
        );
        expect(kills()).toHaveLength(2);
        expect(kills()[1]?.params[1]).toStrictEqual({ bind__0: uuids[1] });
    });

    test("D13: with no choice made, a full buffer ends the stream with overflow after what it holds, and drops nothing silently", async () => {
        const many = Array.from({ length: 1030 }, (_, n) => created(n));
        const staged = Effect.runSync(Deferred.make<void>());
        const { operations, provide, kills } = setup([
            Stream.ensuring(thenEnd(many, "open"), Deferred.succeed(staged, undefined)),
        ]);
        const { seen, end } = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person);
                    yield* Deferred.await(staged);
                    return yield* drain(handle.events);
                }),
            ),
        );
        // The default buffer holds 1,024: those are delivered, in order, from the first.
        expect(seen.map((event) => (event.action === "GAP" ? -1 : event.id.id))).toStrictEqual(
            many.slice(0, 1024).map((_, n) => n),
        );
        expect(end).toStrictEqual(closed("overflow"));
        expect(kills()).toHaveLength(1);
    });
    test("N14: an overflow the transport reports ends the stream with overflow, and the query is killed once when the scope closes", async () => {
        // The transport's own error, a value of its own, not the client queue's.
        const { operations, provide, kills } = setup([thenEnd([created(1)], closed("overflow"))]);
        const { seen, end } = await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    const handle = yield* operations.live(person);
                    return yield* drain(handle.events);
                }),
            ),
        );
        expect(seen).toHaveLength(1);
        expect(end).toStrictEqual(closed("overflow"));
        expect(kills()).toHaveLength(1);
    });
});
