/**
 * `Surreal#health` of 2.2.2, kept: the server is healthy only when `/health` answers 200, as
 * 2.2.2's `fetchSurreal` accepted only 200. Any other status, a success among them, fails it with
 * `SurrealHttpError` and that status.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import type { Fetch } from "../../../../sdk/src/transport/Http.ts";
import { run } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

/** The health check over WebSocket against a `/health` that answers `status`. */
const healthAnswering = (status: number) => {
    const server = fakeServer();
    const fetch: Fetch = () => Promise.resolve(new Response(null, { status }));
    return run(
        Effect.exit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.health;
                }),
                Surreal.layerWebSocket("ws://127.0.0.1:8000/rpc", {
                    reconnect: Schedule.recurs(0),
                    transport: { dial: server.dial, health: { fetch } },
                }),
            ),
        ),
    );
};

const statusOf = (exit: Exit.Exit<unknown, unknown>): number | "healthy" | undefined => {
    if (Exit.isSuccess(exit)) return "healthy";
    const found = Exit.findErrorOption(exit);
    const error = found._tag === "Some" ? found.value : undefined;
    return typeof error === "object" && error !== null && "status" in error
        ? Number(error.status)
        : undefined;
};

describe("the health check", () => {
    test("is healthy only on 200: a 204 or a 404 fails it with that status", async () => {
        expect(statusOf(await healthAnswering(200))).toBe("healthy");
        expect(statusOf(await healthAnswering(204))).toBe(204);
        expect(statusOf(await healthAnswering(404))).toBe(404);
    });
});
