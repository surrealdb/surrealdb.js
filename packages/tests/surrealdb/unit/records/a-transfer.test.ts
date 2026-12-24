/**
 * `Surreal#import` of 2.2.2, kept: only a limit of `withRequestTimeout` bounds it, and that one
 * limit covers the wait for a background start and the request alike (decision 19). An import
 * asked while the start is under way is given what is left of the limit, not the limit again.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import { Namespace } from "../../../../sdk/src/Brand.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import * as TestTransport from "../../../../sdk/src/testing/TestTransport.ts";
import type { EndpointAnswer, EndpointRequest } from "../../../../sdk/src/transport/Transport.ts";

describe("import after a background start", () => {
    test("is given what is left of withRequestTimeout's limit once the start is done", async () => {
        const asked: Array<EndpointRequest> = [];
        const layer = Surreal.layer({ startup: "background", namespace: Namespace("n") }).pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    script: { use: () => Effect.as(Effect.sleep("3 seconds"), null) },
                    endpoints: (request) =>
                        Effect.sync(() => {
                            asked.push(request);
                            const answered: EndpointAnswer = {
                                status: 200,
                                contentType: null,
                                body: new Uint8Array(),
                            };
                            return answered;
                        }),
                }),
            ),
        );
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const fiber = yield* Effect.forkChild(
                        Effect.exit(
                            db
                                .import("OPTION IMPORT;")
                                .pipe(Surreal.withRequestTimeout("5 seconds")),
                        ),
                    );
                    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
                    yield* TestClock.adjust("3 seconds");
                    for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
                    yield* Fiber.join(fiber);
                }),
            ).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
        );
        expect(asked).toHaveLength(1);
        const timeout = asked[0]?.timeout;
        expect(timeout === undefined ? undefined : Duration.toMillis(timeout)).toBe(2_000);
    });
});

describe("a progress callback that threw", () => {
    test("is logged as a warning with what it threw, and the transfer succeeds", async () => {
        const thrown = new Error("the caller's own");
        const logged: Array<{ readonly level: string; readonly message: unknown }> = [];
        const logger = Logger.make((options) => {
            logged.push({ level: options.logLevel, message: options.message });
        });
        const layer = Surreal.layer().pipe(
            Layer.provideMerge(
                TestTransport.layer({
                    endpoints: () =>
                        Effect.sync(() => {
                            const answered: EndpointAnswer = {
                                status: 200,
                                contentType: null,
                                body: new CborCodec({}).encode([]),
                                progressThrew: { error: thrown },
                            };
                            return answered;
                        }),
                }),
            ),
        );
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.import("OPTION IMPORT;");
                }),
            ).pipe(Effect.provide(layer), Effect.provide(Logger.layer([logger]))),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        const warning = logged.find((line) => line.level === "Warn");
        expect(warning?.message).toEqual([
            "surrealdb: a progress callback threw, and was not called again",
            thrown,
        ]);
    });
});
