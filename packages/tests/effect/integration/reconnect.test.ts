import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { SurrealClient } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import getPort from "get-port";
import { Table } from "surrealdb";
import {
    SURREAL_EXECUTABLE_PATH,
    SURREAL_PASS,
    SURREAL_USER,
} from "../../surrealdb/integration/__helpers__/env";
import { has3x, NAMESPACE, outcome } from "../helpers";

const is3x = await has3x();

/**
 * A server of this file's own, which it stops and starts again on the same data, so that a client
 * reconnects to what it had.
 */
const port = await getPort();
const folder = `test.db/effect-reconnect-${port}`;
let server: ReturnType<typeof Bun.spawn> | undefined;

async function start(): Promise<void> {
    server = Bun.spawn([SURREAL_EXECUTABLE_PATH, "start", `rocksdb:${folder}`], {
        stdout: "ignore",
        stderr: "ignore",
        env: {
            SURREAL_BIND: `127.0.0.1:${port}`,
            SURREAL_USER,
            SURREAL_PASS,
        },
    });

    for (let i = 0; i < 100; i++) {
        try {
            if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
        } catch {}
        await Bun.sleep(100);
    }

    throw new Error("The server did not start");
}

/** Kills the server outright, as a crash or a lost network would, without letting calls finish */
async function stop(): Promise<void> {
    server?.kill("SIGKILL");
    await server?.exited;
    server = undefined;
}

beforeAll(start);

afterAll(async () => {
    await stop();
    await rm(folder, { recursive: true, force: true });
});

const DATABASE = "reconnect";

const Db = SurrealClient.layer(`ws://127.0.0.1:${port}/rpc`, {
    connect: {
        namespace: NAMESPACE,
        database: DATABASE,
        reconnect: { retryDelay: 100, retryDelayMax: 200 },
    },
    auth: Effect.succeed({ username: SURREAL_USER, password: Redacted.make(SURREAL_PASS) }),
});

const run = <A, E>(program: Effect.Effect<A, E, SurrealClient.SurrealClient>): Promise<A> =>
    Effect.runPromise(
        Effect.gen(function* () {
            yield* SurrealClient.request((db) =>
                db.query(
                    `DEFINE NAMESPACE IF NOT EXISTS ${NAMESPACE}; USE NS ${NAMESPACE}; DEFINE DATABASE IF NOT EXISTS ${DATABASE}; USE NS ${NAMESPACE} DB ${DATABASE}; DEFINE TABLE IF NOT EXISTS counter SCHEMALESS;`,
                ),
            );
            return yield* program;
        }).pipe(Effect.provide(Layer.fresh(Db))) as Effect.Effect<A, never>,
    );

/** Stops the server, waits a little, and starts it again */
const restart = Effect.promise(async () => {
    await stop();
    await Bun.sleep(300);
    await start();
});

describe("reconnect", () => {
    test("status reports the drop and the reconnect", async () => {
        const statuses = await run(
            Effect.gen(function* () {
                const statuses: string[] = [];
                const watcher = yield* SurrealClient.status.pipe(
                    Stream.runForEach((status) => Effect.sync(() => statuses.push(status))),
                    Effect.forkChild,
                );
                yield* Effect.sleep("100 millis");
                yield* restart;
                yield* Effect.sleep("2 seconds");
                yield* Fiber.interrupt(watcher);
                return statuses;
            }),
        );

        expect(statuses[0]).toBe("connected");
        expect(statuses).toContain("reconnecting");
        expect(statuses.at(-1)).toBe("connected");
    }, 20_000);

    test("a call cut off by a dropped connection fails with an unknown outcome, and is not sent again", async () => {
        const [result, retryable] = await run(
            Effect.gen(function* () {
                const fiber = yield* SurrealClient.request((db) => db.query("SLEEP 5s")).pipe(
                    Effect.flip,
                    Effect.forkChild,
                );
                yield* Effect.sleep("300 millis");
                yield* restart;
                const error = yield* Fiber.join(fiber).pipe(Effect.timeout("10 seconds"));
                return [error.reason, error.isRetryable] as const;
            }),
        );

        expect(result._tag).toBe("ConnectionError");
        expect(result._tag === "ConnectionError" && result.delivery).toBe("outcome-unknown");
        expect(retryable).toBe(false);
    }, 20_000);

    test.skipIf(!is3x)(
        'a live query registered again after a reconnect is marked with resubscribe: "mark"',
        async () => {
            const actions = await run(
                Effect.gen(function* () {
                    const fiber = yield* SurrealClient.live((db) => db.live(new Table("counter")), {
                        resubscribe: "mark",
                    }).pipe(
                        Stream.map((event) => event.action),
                        Stream.takeUntil((action) => action === "RESUBSCRIBED"),
                        Stream.runCollect,
                        Effect.forkChild,
                    );
                    yield* Effect.sleep("300 millis");
                    yield* restart;
                    return [...(yield* Fiber.join(fiber).pipe(Effect.timeout("10 seconds")))];
                }),
            );

            expect(actions).toContain("RESUBSCRIBED");
        },
        20_000,
    );

    test.skipIf(!is3x)(
        'a live query registered again after a reconnect fails with resubscribe: "fail"',
        async () => {
            const exit = await run(
                Effect.gen(function* () {
                    const fiber = yield* SurrealClient.live((db) => db.live(new Table("counter")), {
                        resubscribe: "fail",
                    }).pipe(Stream.runDrain, Effect.exit, Effect.forkChild);
                    yield* Effect.sleep("300 millis");
                    yield* restart;
                    return yield* Fiber.join(fiber).pipe(Effect.timeout("10 seconds"));
                }),
            );

            expect(outcome(exit)).toBe("LiveQueryError");
        },
        20_000,
    );
});
