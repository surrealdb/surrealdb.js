/**
 * Ported from 2.x `integration/transactions.test.ts`, "conflicts": two connections to one server
 * each run a batch that updates the same record and stays open long enough for the other to as
 * well. Without a repeat, the loser fails with the conflict, not with a consequence of it; with
 * `retryConflicts` (decision 37) it is run again and both go through. 2.x's third case, a retry
 * with a predicate on the conflict's message, is removed with `RetryOptions` (decision 37).
 *
 * Two connections to one server, which an embedded engine does not offer, so this runs over
 * WebSocket, the transport of 2.x's remote target.
 */
import { describe, expect } from "bun:test";
import { isTransactionConflict, Surreal } from "@surrealdb/effect";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { codecServer } from "../codec/server.ts";
import {
    conflictsReported,
    gatedBy,
    mislabelledConflicts,
    structuredConflicts,
    structuredErrors,
    testOn,
} from "../server-version.ts";

const { client } = codecServer(2);

// Each updates the same record, and stays open long enough for the other to as well
const increment = ["UPDATE counter:c SET n += 1", "SLEEP 300ms"];

// Repeats for longer than the other transaction stays open, as a server may report a conflict
// as soon as it happens, which is before the first one has committed.
const patient = Schedule.spaced("10 millis").pipe(Schedule.upTo({ times: 100 }));

/**
 * Two connections run `increment` at once, on a counter at 0; their exits and the counter. Both
 * clients are connected before either batch is sent, so the batches overlap however long a
 * connection takes to open on a loaded machine.
 */
const race = (database: number, options?: Parameters<Surreal["Service"]["transaction"]>[1]) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const first = Context.get(yield* Layer.build(client("ws", database)), Surreal);
                const second = Context.get(yield* Layer.build(client("ws", database)), Surreal);
                yield* first.query("CREATE counter:c SET n = 0");
                const exits = yield* Effect.all(
                    [
                        Effect.exit(first.transaction(increment, options)),
                        Effect.exit(second.transaction(increment, options)),
                    ],
                    { concurrency: 2 },
                );
                const counter = yield* Effect.exit(
                    first.query("SELECT VALUE n FROM ONLY counter:c"),
                );
                return { exits, counter };
            }),
        ),
    );

const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
    const found = Exit.findErrorOption(exit);
    return found._tag === "Some" ? found.value : undefined;
};

const messageOf = (error: unknown): string =>
    typeof error === "object" && error !== null ? String(Reflect.get(error, "message")) : "";

describe("conflicts of a batch, on two connections", () => {
    // 2.2.7 often acknowledges both, loses one update and reports nothing, so there is no loser
    testOn(conflictsReported, mislabelledConflicts)(
        "without retry, the loser throws the conflict rather than a consequence of it",
        async () => {
            const { exits, counter } = await race(1);
            const losers = exits.filter(Exit.isFailure);
            expect(losers).toHaveLength(1);
            // The error of the loser is the conflict, which the COMMIT reports last, and not the
            // error of an update which was rolled back as a consequence of it.
            const reason = failureOf(losers[0] ?? Exit.void);
            expect(messageOf(reason)).toMatch(/conflict/i);
            // A server before 3.0 reports the conflict only inside the message of each statement it
            // did not run, so that message is the cause there, as 2.2.2 found it (decision 25).
            if (gatedBy(structuredErrors) === undefined) {
                expect(messageOf(reason)).not.toMatch(/not executed due to a/);
            }
            // Before 3.1.0 a conflict is only a message, from then on it is structured
            if (gatedBy(structuredConflicts) === undefined) {
                expect(isTransactionConflict(reason)).toBe(true);
            }
            expect(counter).toStrictEqual(Exit.succeed([1]));
        },
        20_000,
    );

    testOn(structuredConflicts, mislabelledConflicts)(
        "with retry, the loser is replayed and both go through",
        async () => {
            const { exits, counter } = await race(2, { retryConflicts: patient });
            expect(exits.every(Exit.isSuccess)).toBe(true);
            expect(counter).toStrictEqual(Exit.succeed([2]));
        },
        20_000,
    );
});
