/**
 * Decision 14: how the facade settles a Promise from an Effect's exit. A type names the failures
 * a Promise can reject with; that the rejection is the same instance, that a signal and a timeout
 * interrupt the call, and the order in which a cause is read, run time shows.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import {
    SurrealConnectionUnavailableError,
    SurrealQueryError,
    SurrealUsageError,
} from "@surrealdb/effect";
import { Effect } from "effect";
import { isSurrealError } from "../../../../sdk/src/promise/index.ts";
import { makeRunner, queryError, reason } from "./support.ts";

describe("decision 14: a typed failure rejects with the same error instance", () => {
    test("the same instance, of the class the core exports, with its tag", async () => {
        const error = queryError("no");
        const rejected = await reason(makeRunner().run(Effect.fail(error)));
        expect(rejected).toBe(error);
        expect(rejected).toBeInstanceOf(SurrealQueryError);
        expect(rejected).toHaveProperty("_tag", "SurrealQueryError");
    });

    test("the success is the effect's value, the same object", async () => {
        const value = { name: "a" };
        expect(await makeRunner().run(Effect.succeed(value))).toBe(value);
    });

    test("a defect rejects with the defect itself", async () => {
        const defect = new RangeError("bug");
        expect(await reason(makeRunner().run(Effect.die(defect)))).toBe(defect);
    });

    test("a typed failure comes before an interruption of the same cause", async () => {
        const error = queryError("first");
        const both = Effect.all([Effect.fail(error), Effect.never], { concurrency: 2 });
        expect(await reason(makeRunner().run(both))).toBe(error);
    });

    test("a look-alike with a tag is not one of the client's errors", () => {
        expect(isSurrealError({ _tag: "SurrealQueryError" })).toBe(false);
        expect(isSurrealError(new SurrealUsageError({ reason: "session-closed" }))).toBe(true);
        expect(isSurrealError(queryError("no"))).toBe(true);
    });

    test("the facade's guard is the core's own, so both entries answer alike", () => {
        expect(isSurrealError).toBe(Core.isSurrealError);
    });
});

describe("decision 14: an AbortSignal becomes an interruption", () => {
    test("an abort interrupts the call and rejects with the signal's reason", async () => {
        const interrupted = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        const call = Effect.sync(() => started.resolve()).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
        );
        const controller = new AbortController();
        const why = new Error("user left");
        const pending = reason(makeRunner().run(call, { signal: controller.signal }));
        await started.promise;
        controller.abort(why);
        expect(await pending).toBe(why);
        await interrupted.promise;
    });

    test("an aborted signal rejects at once, and the effect never runs", async () => {
        let ran = false;
        const why = new Error("already");
        const call = Effect.sync(() => {
            ran = true;
        });
        expect(await reason(makeRunner().run(call, { signal: AbortSignal.abort(why) }))).toBe(why);
        expect(ran).toBe(false);
    });

    test("an abort after the call settled changes nothing", async () => {
        const controller = new AbortController();
        const answer = await makeRunner().run(Effect.succeed(1), { signal: controller.signal });
        controller.abort();
        expect(answer).toBe(1);
    });

    test("a timeout interrupts the call and rejects with a TimeoutError", async () => {
        const interrupted = Promise.withResolvers<void>();
        const call = Effect.never.pipe(
            Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
        );
        const rejected = await reason(makeRunner().run(call, { timeout: 5 }));
        expect(rejected).toBeInstanceOf(DOMException);
        expect(rejected).toHaveProperty("name", "TimeoutError");
        await interrupted.promise;
    });

    test("a typed failure before the timeout rejects with the failure", async () => {
        const error = queryError("fast");
        expect(await reason(makeRunner().run(Effect.fail(error), { timeout: "1 minute" }))).toBe(
            error,
        );
    });

    test("an interruption with no signal rejects with an AbortError", async () => {
        const rejected = await reason(makeRunner().run(Effect.interrupt));
        expect(rejected).toBeInstanceOf(DOMException);
        expect(rejected).toHaveProperty("name", "AbortError");
    });
});

describe("decision 22: a call made after closing began rejects at once", () => {
    test("with SurrealConnectionUnavailableError, and the effect never runs", async () => {
        const runner = makeRunner();
        runner.shared.close();
        let ran = false;
        const rejected = await reason(
            runner.run(
                Effect.sync(() => {
                    ran = true;
                }),
            ),
        );
        expect(rejected).toBeInstanceOf(SurrealConnectionUnavailableError);
        expect(rejected).toHaveProperty("reason", "closed");
        expect(ran).toBe(false);
    });

    test("every call in flight is known until it settles", async () => {
        const runner = makeRunner();
        const release = Promise.withResolvers<void>();
        const pending = runner.run(Effect.promise(() => release.promise));
        expect(runner.shared.inflight.size).toBe(1);
        release.resolve();
        await pending;
        expect(runner.shared.inflight.size).toBe(0);
    });
});
