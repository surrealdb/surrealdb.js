/**
 * Ruling 2 of the second review, for the calls whose deadline is not a plain call's: `newSession`,
 * `fork` and `health` take the limit of `Surreal.withRequestTimeout` in place of the configured
 * one, over the WebSocket and HTTP transports, which apply the limit themselves, and over a
 * transport whose `attach` applies none, an engine's. A longer limit lets the slow call answer, a
 * shorter one fails it first, and `"none"` waits without limit. Under the test clock.
 */

import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import type { SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import type { Fetch } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { nextTurn } from "../../runtime/suites/turn.ts";
import { run, settle } from "../transport/clock.ts";
import { answer, fakeServer } from "../transport/fake-server.ts";
import { scripted } from "./scripted.ts";

const url = "ws://127.0.0.1:8000/rpc";
const httpUrl = "http://127.0.0.1:8000/rpc";
const codec = new CborCodec({});
/** The configured limit: half the time the slow call takes. */
const configured: Duration.Input = "1 second";

type Around = <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
const plain: Around = (self) => self;
const longer: Around = Surreal.withRequestTimeout("5 seconds");
const shorter: Around = Surreal.withRequestTimeout("200 millis");
const none: Around = Surreal.withRequestTimeout("none");

/** Lets a promise the test resolved reach the fiber that waits on it. */
const flush = Effect.andThen(
    Effect.promise(() => nextTurn()),
    settle,
);

/** How a call ended, by its error's tag, or `"pending"` if it had not. */
const outcome = (exit: Exit.Exit<unknown, unknown> | undefined): string => {
    if (exit === undefined) return "pending";
    if (Exit.isSuccess(exit)) return "answered";
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? String(Reflect.get(Object(found.value), "_tag")) : "defect";
};

/**
 * Runs `call` on the client of `layer`, moves the clock by `wait`, lets `release` answer it, and
 * says how it had ended by then.
 */
const after = <E, R>(
    layer: Layer.Layer<Surreal | R, E>,
    call: (db: Surreal["Service"]) => Effect.Effect<unknown, unknown, Scope.Scope | R>,
    wait: Duration.Input,
    release: () => void,
) =>
    run(
        Effect.provide(
            Effect.gen(function* () {
                const db = yield* Surreal;
                const fiber = yield* Effect.forkScoped(Effect.exit(Effect.scoped(call(db))));
                yield* settle;
                yield* TestClock.adjust(wait);
                yield* settle;
                // Twice: once for the call, once for what leaving its scope sends.
                release();
                yield* flush;
                release();
                yield* flush;
                const done = fiber.pollUnsafe();
                yield* Fiber.interrupt(fiber);
                return outcome(
                    done === undefined ? undefined : Exit.isSuccess(done) ? done.value : done,
                );
            }),
            layer,
        ),
    );

describe("withRequestTimeout over newSession and fork, on WebSocket", () => {
    const layerOf = (server: ReturnType<typeof fakeServer>) =>
        Surreal.layerWebSocket(url, {
            reconnect: Schedule.recurs(0),
            requestTimeout: configured,
            transport: { dial: server.dial },
        });
    const newSession = (around: Around) => (db: Surreal["Service"]) => around(db.newSession());
    const fork = (around: Around) => (db: Surreal["Service"]) => around(db.fork);
    const slow = (
        call: (
            db: Surreal["Service"],
        ) => Effect.Effect<unknown, unknown, Scope.Scope | Capability.Sessions>,
    ) => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        return after(layerOf(server), call, "2 seconds", () => {
            for (const method of server.received.map((each) => each.method)) {
                if (method !== "version") answer(server, method, null);
            }
        });
    };

    test("the configured limit fails an attach that takes longer", async () => {
        expect(await slow(newSession(plain))).toBe("SurrealTimeoutError");
    });
    test("a longer limit lets newSession answer", async () => {
        expect(await slow(newSession(longer))).toBe("answered");
    });
    test("a longer limit lets fork answer", async () => {
        expect(await slow(fork(longer))).toBe("answered");
    });
    test('"none" lets newSession answer', async () => {
        expect(await slow(newSession(none))).toBe("answered");
    });
    test("a shorter limit fails newSession before the configured one would", async () => {
        const server = fakeServer({ version: "surrealdb-3.3.4" });
        expect(await after(layerOf(server), newSession(shorter), "500 millis", () => {})).toBe(
            "SurrealTimeoutError",
        );
    });
});

describe("withRequestTimeout over newSession, on a transport whose attach applies no limit", () => {
    // A session id is sealed: only a transport makes one. This test stands in for an engine.
    const sessionId = "00000000-0000-4000-8000-0000000000b2" as SessionId; // type assertion: a scripted engine's session
    const layerOf = () => {
        const script = scripted();
        // An engine that answers `attach` only after two seconds.
        const sessions = Layer.succeed(Capability.Sessions, {
            capability: "sessions",
            connection: script.transport.connection,
            attach: Effect.as(Effect.sleep("2 seconds"), sessionId),
            detach: (_session: SessionId) => Effect.void,
        });
        return Layer.provideMerge(
            Surreal.layer({ requestTimeout: configured }).pipe(
                Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            ),
            sessions,
        );
    };
    const newSession = (around: Around) => (db: Surreal["Service"]) => around(db.newSession());

    test("the configured limit fails it", async () => {
        expect(await after(layerOf(), newSession(plain), "2 seconds", () => {})).toBe(
            "SurrealTimeoutError",
        );
    });
    test("a longer limit lets it answer", async () => {
        expect(await after(layerOf(), newSession(longer), "2 seconds", () => {})).toBe("answered");
    });
    test('"none" lets it answer', async () => {
        expect(await after(layerOf(), newSession(none), "2 seconds", () => {})).toBe("answered");
    });
    test("a shorter limit fails it before the configured one would", async () => {
        expect(await after(layerOf(), newSession(shorter), "500 millis", () => {})).toBe(
            "SurrealTimeoutError",
        );
    });
});

/** A `fetch` whose `/health` answers only once the test releases it; every other call answers. */
const held = (version: string) => {
    const waiting: Array<() => void> = [];
    const fetch: Fetch = (input, init) => {
        if (new URL(String(input)).pathname === "/health") {
            return new Promise<Response>((resolve) => {
                waiting.push(() => resolve(new Response(null, { status: 200 })));
            });
        }
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? codec.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        const result = body.method === "version" ? version : null;
        return Promise.resolve(
            new Response(Uint8Array.from(codec.encode({ id: body.id, result })), {
                status: 200,
                headers: { "content-type": "application/cbor" },
            }),
        );
    };
    const release = () => {
        for (const each of waiting.splice(0)) each();
    };
    return { fetch, release };
};

describe.each(["ws", "http"] as const)("withRequestTimeout over health, on %s", (transport) => {
    const slow = (around: Around, wait: Duration.Input = "2 seconds") => {
        const { fetch, release } = held("surrealdb-3.3.4");
        const layer =
            transport === "ws"
                ? Surreal.layerWebSocket(url, {
                      reconnect: Schedule.recurs(0),
                      requestTimeout: configured,
                      transport: { dial: fakeServer().dial, health: { fetch } },
                  })
                : Surreal.layerHttp(httpUrl, { requestTimeout: configured, transport: { fetch } });
        return after(layer, (db) => around(db.health), wait, release);
    };

    test("the configured limit fails a health check that takes longer", async () => {
        expect(await slow(plain)).toBe("SurrealTimeoutError");
    });
    test("a longer limit lets it answer", async () => {
        expect(await slow(longer)).toBe("answered");
    });
    test('"none" lets it answer', async () => {
        expect(await slow(none)).toBe("answered");
    });
    test("a shorter limit fails it before the configured one would", async () => {
        expect(await slow(shorter, "500 millis")).toBe("SurrealTimeoutError");
    });
});
