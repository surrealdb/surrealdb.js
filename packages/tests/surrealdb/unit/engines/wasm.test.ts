/**
 * `WasmEngine.layerLocal` and `WasmEngine.layerWorker` against the WebAssembly engine, in memory.
 * The worker runs the package's own worker script. No server, no network.
 */
import { describe, expect, test } from "bun:test";
import { SurrealCallTerminatedError, SurrealTransport, type Transport } from "@surrealdb/effect";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { running } from "../../../../node/src-ts/embedded/engine.ts";
import { WasmEngine } from "../../../../wasm/src-ts/index.ts";
import { openWorker } from "../../../../wasm/src-ts/remote.ts";
import { against, engineSuite } from "./suite.ts";

const script = new URL("../../../../wasm/src-ts/worker/worker-agent.ts", import.meta.url);

/** Makes the worker, and counts the workers made and terminated. */
const workers = { made: 0, terminated: 0 };
const createWorker = (): Worker => {
    const worker = new Worker(script, { type: "module" });
    const terminate = worker.terminate.bind(worker);
    workers.made += 1;
    worker.terminate = () => {
        workers.terminated += 1;
        terminate();
    };
    return worker;
};

engineSuite(
    "WasmEngine.layerLocal",
    () => WasmEngine.layerLocal({ storage: "memory" }),
    () => WasmEngine.layerLocal({ storage: "memory", engine: { defaults: false } }),
);
engineSuite(
    "WasmEngine.layerWorker",
    () => WasmEngine.layerWorker({ storage: "memory", createWorker }),
    () => WasmEngine.layerWorker({ storage: "memory", createWorker, engine: { defaults: false } }),
);

describe("WasmEngine.layerWorker", () => {
    test("terminates its worker when the layer closes", async () => {
        const before = { ...workers };
        await against(
            WasmEngine.layerWorker({ storage: "memory", createWorker }),
            Effect.flatMap(SurrealTransport, (transport) =>
                transport.request({ method: "version", params: [] }),
            ),
        );
        expect(workers.made - before.made).toBe(1);
        expect(workers.terminated - before.terminated).toBe(1);
    });

    test("a worker script that fails to load fails the layer, and does not leave it waiting", async () => {
        const broken = new URL("./fixtures/broken-worker.ts", import.meta.url);
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    SurrealTransport,
                    WasmEngine.layerWorker({
                        storage: "memory",
                        createWorker: () => new Worker(broken, { type: "module" }),
                    }),
                ),
            ),
        );
        expect(exit._tag).toBe("Failure");
        expect(JSON.stringify(exit)).toContain("SurrealConnectError");
    });

    test("a worker that cannot be made fails the layer with SurrealConnectError", async () => {
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    SurrealTransport,
                    WasmEngine.layerWorker({
                        storage: "memory",
                        createWorker: () => {
                            throw new Error("no workers here");
                        },
                    }),
                ),
            ),
        );
        expect(exit._tag).toBe("Failure");
        expect(JSON.stringify(exit)).toContain("SurrealConnectError");
    });

    test("an interrupted handshake terminates a silent worker without waiting for a reply", async () => {
        let terminated = 0;
        const requested = Deferred.makeUnsafe<void>();
        const worker = new Worker(new URL("./fixtures/silent-close-worker.ts", import.meta.url), {
            type: "module",
        });
        const terminate = worker.terminate.bind(worker);
        worker.terminate = () => {
            terminated++;
            terminate();
        };
        const posted: string[] = [];
        worker.postMessage = (message: { readonly kind: string }) => {
            posted.push(message.kind);
            if (message.kind === "connect") Deferred.doneUnsafe(requested, Exit.void);
        };
        try {
            const result = await Effect.runPromise(
                Effect.gen(function* () {
                    const opening = yield* Effect.forkChild(
                        Effect.scoped(
                            Layer.build(
                                WasmEngine.layerWorker({
                                    storage: "memory",
                                    createWorker: () => worker,
                                }),
                            ),
                        ),
                    );
                    yield* Deferred.await(requested);
                    const stopping = yield* Effect.forkChild(Fiber.interrupt(opening));
                    for (let i = 0; i < 32; i++) yield* Effect.yieldNow;
                    const closed = terminated;
                    // Let a broken implementation finish without leaving a background worker.
                    if (!closed) worker.dispatchEvent(new Event("error"));
                    yield* Fiber.join(stopping);
                    return { closed, exit: yield* Fiber.await(opening) };
                }),
            );
            expect(result.closed).toBe(1);
            expect(Exit.hasInterrupts(result.exit)).toBe(true);
            expect(posted).toEqual(["connect"]);
            expect(terminated).toBe(1);
        } finally {
            if (!terminated) terminate();
        }
    });

    test("closing waits five seconds at most for a worker that does not answer, then terminates it", async () => {
        const silent = new URL("./fixtures/silent-close-worker.ts", import.meta.url);
        const posted: Array<string> = [];
        let terminated = 0;
        const createWorker = (): Worker => {
            const worker = new Worker(silent, { type: "module" });
            const post = worker.postMessage.bind(worker);
            const terminate = worker.terminate.bind(worker);
            worker.postMessage = (message: { readonly kind: string }, transfer?: unknown) => {
                posted.push(message.kind);
                // type assertion: the layer passes `postMessage` a transfer list or nothing.
                post(message, (transfer ?? []) as Array<Transferable>);
            };
            worker.terminate = () => {
                terminated += 1;
                terminate();
            };
            return worker;
        };
        /** Lets the worker's messages in: the test clock does not wait on the event loop. */
        const settle = Effect.promise(() => Bun.sleep(5));
        await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    Effect.scoped(
                        Effect.provide(
                            Effect.void,
                            WasmEngine.layerWorker({ storage: "memory", createWorker }),
                        ),
                    ),
                );
                while (!posted.includes("close")) yield* settle;
                yield* TestClock.adjust("4999 millis");
                yield* settle;
                expect(terminated).toBe(0);
                expect(fiber.pollUnsafe()).toBeUndefined();
                yield* TestClock.adjust("1 millis");
                yield* Fiber.join(fiber);
                expect(terminated).toBe(1);
                expect(posted.filter((kind) => kind === "close")).toHaveLength(1);
            }).pipe(Effect.provide(TestClock.layer())),
        );
    });
});

describe("a worker that dies after it was ready (F21)", () => {
    const dying = new URL("./fixtures/dying-worker.ts", import.meta.url);
    const payload = new Uint8Array([0]);
    /** Lets the worker's messages in. */
    const settle = Effect.promise(() => Bun.sleep(20));

    test("fails the call in flight, a waiting frame pull, and every later request at once", async () => {
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const engine = yield* openWorker(
                        () => new Worker(dying, { type: "module" }),
                        "mem://",
                        undefined,
                        running(),
                    );
                    const frames = yield* engine.queryStream(payload);
                    const pull = yield* Effect.forkChild(Effect.exit(frames.next));
                    yield* settle;
                    const inFlight = yield* Effect.exit(engine.execute(payload));
                    const pulled = yield* Effect.timeoutOrElse(Fiber.join(pull), {
                        duration: "1 second",
                        orElse: () => Effect.succeed("still waiting" as const),
                    });
                    const later = yield* Effect.timeoutOrElse(
                        Effect.exit(engine.execute(payload)),
                        {
                            duration: "1 second",
                            orElse: () => Effect.succeed("still waiting" as const),
                        },
                    );
                    const notification = yield* Effect.timeoutOrElse(
                        Effect.exit(engine.notification),
                        {
                            duration: "1 second",
                            orElse: () => Effect.succeed("still waiting" as const),
                        },
                    );
                    return { inFlight, pulled, later, notification };
                }),
            ),
        );
        const failedWith = <A, E>(exit: Exit.Exit<A, E> | "still waiting") =>
            exit === "still waiting" ? exit : Exit.isFailure(exit) && JSON.stringify(exit);
        expect(failedWith(result.inFlight)).toContain("NativeRejection");
        expect(failedWith(result.pulled)).toContain("NativeRejection");
        expect(failedWith(result.later)).toContain("NativeRejection");
        expect(failedWith(result.notification)).toContain("NativeRejection");
    }, 15_000);
});

describe("closing a worker with a frame pull waiting (B-R12.2)", () => {
    const pending = new URL("./fixtures/pending-frames-worker.ts", import.meta.url);
    const payload = new Uint8Array([0]);

    test("the pull fails with the worker's closing, instead of waiting for ever", async () => {
        const pulled = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const scope = yield* Scope.make();
                    const engine = yield* Scope.provide(
                        openWorker(
                            () => new Worker(pending, { type: "module" }),
                            "mem://",
                            undefined,
                            running(),
                        ),
                        scope,
                    );
                    const frames = yield* engine.queryStream(payload);
                    const pull = yield* Effect.forkChild(Effect.exit(frames.next));
                    yield* Effect.promise(() => Bun.sleep(20));
                    yield* Scope.close(scope, Exit.void);
                    return yield* Effect.timeoutOrElse(Fiber.join(pull), {
                        duration: "1 second",
                        orElse: () => Effect.succeed("still waiting" as const),
                    });
                }),
            ),
        );
        expect(pulled === "still waiting" ? pulled : JSON.stringify(pulled)).toContain(
            "NativeRejection",
        );
    }, 15_000);
});

describe("closing a WebAssembly engine with a statement in flight (A-R14)", () => {
    /** Closes the layer 50 ms into a 450 ms statement: how long the close took, and the call. */
    const closeInFlight = (layer: Transport.EngineTransportLayer) =>
        Effect.runPromise(
            Effect.gen(function* () {
                const scope = yield* Scope.make();
                const context = yield* Scope.provide(Layer.build(layer), scope);
                const transport = Context.get(context, SurrealTransport);
                yield* transport.request({ method: "use", params: ["main", "main"] });
                const call = yield* Effect.forkChild(
                    Effect.exit(
                        transport.request({ method: "query", params: ["SLEEP 450ms; RETURN 8"] }),
                    ),
                );
                yield* Effect.sleep("50 millis");
                const started = performance.now();
                yield* Scope.close(scope, Exit.void);
                const closeTook = performance.now() - started;
                return { inFlight: yield* Fiber.join(call), closeTook };
            }),
        );

    for (const [name, layer] of [
        ["layerLocal", () => WasmEngine.layerLocal({ storage: "memory" })],
        ["layerWorker", () => WasmEngine.layerWorker({ storage: "memory", createWorker })],
    ] as const) {
        test(`${name}: the close ends the call as \`closed\` and does not wait for its statement`, async () => {
            const { inFlight, closeTook } = await closeInFlight(layer());
            expect(closeTook).toBeLessThan(150);
            const found = Exit.findErrorOption(inFlight);
            const error = found._tag === "Some" ? found.value : undefined;
            expect(error).toBeInstanceOf(SurrealCallTerminatedError);
            expect(error instanceof SurrealCallTerminatedError && error.reason).toBe("closed");
        });
    }
});
