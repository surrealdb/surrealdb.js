/**
 * N08, the transaction's half: a call a transaction admitted while the socket was down is checked
 * again in the turn the transport writes it. When its transaction ended meanwhile, it is refused
 * `transaction-ended` and nothing is written.
 */
import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type { SessionId } from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { Surreal } from "../../../../sdk/src/Surreal.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";
import { scriptedTransactions } from "./tx-live-fakes.ts";

// A session id is sealed: only a transport makes one. This test stands in for a transport.
const sessionId = "00000000-0000-4000-8000-000000000001" as SessionId; // type assertion: a scripted transport's session

describe("a transaction's call that waited (N08)", () => {
    test("is checked again when written: its transaction ended, it is refused", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let entered: () => void = () => undefined;
        const reached = new Promise<void>((resolve) => {
            entered = resolve;
        });
        // The transport holds the query, as one whose socket is down, then runs the call's
        // check where it would write it.
        const written: Array<string> = [];
        const script = scripted((call) =>
            call.method === "query"
                ? Effect.promise(async () => {
                      entered();
                      await gate;
                      const check = "recheck" in call ? call.recheck : undefined;
                      const refusal = typeof check === "function" ? check() : "no check";
                      if (refusal === undefined) written.push("query");
                      return [ok(refusal === undefined ? "written" : refusal)];
                  })
                : Effect.succeed(null),
        );
        const transactions = scriptedTransactions(script.transport.connection);
        const layer = Layer.mergeAll(
            Surreal.layer({}).pipe(
                Layer.provide(Layer.succeed(SurrealTransport, script.transport)),
            ),
            Layer.succeed(Capability.Transactions, transactions.shape),
            Layer.succeed(Capability.Sessions, {
                capability: "sessions",
                connection: script.transport.connection,
                attach: Effect.succeed(sessionId),
                detach: () => Effect.void,
            }),
        );
        const exit = await Effect.runPromiseExit(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    const outer = yield* Scope.make();
                    const fiber = yield* db.withTransaction((tx) =>
                        Effect.gen(function* () {
                            const held = yield* Effect.forkIn(outer)(tx.query("RETURN 1"));
                            yield* Effect.promise(() => reached);
                            return held;
                        }),
                    );
                    // The transaction has committed: its lease is closed.
                    release();
                    const answer = yield* Fiber.join(fiber);
                    yield* Scope.close(outer, Exit.void);
                    return answer;
                }),
                layer,
            ),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value).toEqual([expect.objectContaining({ reason: "transaction-ended" })]);
        expect(written).toEqual([]);
        expect(transactions.steps.map((step) => step.kind)).toEqual(["begin", "commit"]);
    });
});
