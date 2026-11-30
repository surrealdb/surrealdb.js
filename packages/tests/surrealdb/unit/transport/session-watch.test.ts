/**
 * What a watcher of a session's view is told (ruling 4): each outcome the ledger installs, and not
 * the step of a restore in between, a refresh token taken out to be sent.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { AccessToken } from "../../../../sdk/src/Brand.ts";
import { watchedLedger } from "../../../../sdk/src/internal/session-view.ts";

const wire = new CborCodec({});
const copy = (value: unknown): unknown => wire.decode<unknown>(wire.encode(value));

describe("a watcher of a session's view", () => {
    test("is told of a refresh's outcome, never of its refresh token taken out to be sent", async () => {
        const seen = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { ledger, session } = yield* watchedLedger(copy);
                    ledger.observe(
                        { method: "signin", params: [{}] },
                        { kind: "answered", value: { access: "a-1", refresh: "r-1" } },
                    );
                    const watching = yield* Effect.forkScoped(
                        Stream.runCollect(Stream.take(session(undefined).changes, 2)),
                    );
                    yield* Effect.yieldNow;
                    ledger.spend(undefined);
                    ledger.authenticated(undefined, {
                        access: AccessToken(Redacted.make("a-2")),
                        refresh: undefined,
                    });
                    return [...(yield* Fiber.join(watching))].map((view) => [
                        view?.access === undefined ? undefined : Redacted.value(view.access),
                        view?.refresh === undefined ? undefined : Redacted.value(view.refresh),
                    ]);
                }),
            ),
        );
        expect(seen).toEqual([
            ["a-1", "r-1"],
            ["a-2", undefined],
        ]);
    });
});
