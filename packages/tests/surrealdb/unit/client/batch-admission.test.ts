/**
 * B-R07.1: a batch ending in `RETURN` read the server's version, `supports`, before its
 * admission, so under a background start, before the version was known, it was refused as if
 * the server were older than 3.0.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { transactionOn } from "../../../../sdk/src/Transaction.ts";
import { ok, scriptedTransport } from "./tx-live-fakes.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.exit(effect));

describe("B-R07.1: a batch is admitted before the server's version is read", () => {
    test("a batch ending in RETURN, under a start that has not ended, is sent once admitted", async () => {
        const transport = scriptedTransport(() =>
            Effect.succeed([ok(null), ok({}), ok(7), ok(null)]),
        );
        // The version is known only once the start has ended, which admission waits for.
        let started = false;
        const batch = transactionOn({
            transport: Object.freeze({
                ...transport.shape,
                supports: (feature: Parameters<typeof transport.shape.supports>[0]) =>
                    started && transport.shape.supports(feature),
            }),
            session: undefined,
            admit: Effect.sync(() => {
                started = true;
            }),
        });
        // Before the fix: refused as `return-replaces-results`, and nothing sent.
        expect(await run(batch(["CREATE person:a", "RETURN 7"]))).toStrictEqual(
            Exit.succeed([{}, 7]),
        );
        expect(transport.calls).toHaveLength(1);
    });
});
