import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { SURREAL_PASS, SURREAL_USER } from "../../surrealdb/integration/__helpers__/env";
import { has3x, NAMESPACE, outcome, runWith, url } from "../helpers";

const is3x = await has3x();

describe.skipIf(!is3x)("withSession", () => {
    test("runs on a session of its own, closed afterwards", async () => {
        const [child, database, valid, root] = await runWith(
            Effect.gen(function* () {
                const [child, database] = yield* SurrealClient.withSession(
                    Effect.gen(function* () {
                        yield* SurrealClient.signin({
                            username: SURREAL_USER,
                            password: SURREAL_PASS,
                        });
                        yield* SurrealClient.use({ namespace: NAMESPACE, database: "other" });
                        const { session } = yield* SurrealClient.SurrealClient;
                        return [session, session.database] as const;
                    }),
                );
                const { session } = yield* SurrealClient.SurrealClient;
                return [child, database, child.isValid, session.database] as const;
            }),
        );

        expect(database).toBe("other");
        expect(root).not.toBe("other");
        expect(valid).toBe(false);
        expect(child).toBeDefined();
    });

    test("a new session is unauthenticated; a fork keeps the credentials", async () => {
        const [anonymous, forked] = await runWith(
            Effect.gen(function* () {
                const query = SurrealClient.request((db) => db.query("INFO FOR DB"));
                return [
                    outcome(yield* SurrealClient.withSession(query).pipe(Effect.exit)),
                    outcome(
                        yield* SurrealClient.withSession(query, { fork: true }).pipe(Effect.exit),
                    ),
                ];
            }),
        );

        expect(anonymous).not.toBe("success");
        expect(forked).toBe("success");
    });
});

describe("authentication", () => {
    test("a refused credential is reason AuthenticationError", async () => {
        const exit = await runWith(
            SurrealClient.signin({ username: SURREAL_USER, password: "wrong" }).pipe(Effect.exit),
        );

        // SurrealDB 3.0 and later say an error is a refused credential; 2.x does not, so there it
        // is the ServerError the server reported
        expect(outcome(exit)).toBe(is3x ? "AuthenticationError" : "ServerError");
    });

    test.skipIf(!is3x)("events delivers the session's auth and using events", async () => {
        const seen = await runWith(
            SurrealClient.withSession(
                Effect.gen(function* () {
                    const seen: string[] = [];
                    const listener = yield* SurrealClient.events.pipe(
                        Stream.runForEach((event) => Effect.sync(() => seen.push(event._tag))),
                        Effect.forkChild,
                    );
                    yield* Effect.sleep("50 millis");
                    yield* SurrealClient.signin({ username: SURREAL_USER, password: SURREAL_PASS });
                    yield* SurrealClient.use({ namespace: NAMESPACE, database: "events" });
                    yield* Effect.sleep("100 millis");
                    yield* Fiber.interrupt(listener);
                    return seen;
                }),
                { fork: true },
            ),
        );

        expect(seen).toContain("Auth");
        expect(seen).toContain("Using");
    });

    test("a failing credentials Effect fails the layer with stage resolver", async () => {
        const exit = await Effect.runPromiseExit(
            Effect.void.pipe(
                Effect.provide(
                    SurrealClient.layer(url(), { auth: Effect.fail("vault unavailable") }),
                ),
            ),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        expect(outcome(exit)).toBe("AuthenticationError");
    });
});
