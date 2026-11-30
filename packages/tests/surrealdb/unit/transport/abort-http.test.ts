/**
 * Ported from `packages/tests/surrealdb/unit/abort/http.test.ts` of 2.2.2: giving up on a call
 * over HTTP.
 *
 * 2.2.2 gives up through an `AbortSignal` and rejects with its reason. 3.0 has no signal of the
 * caller's: a call is an Effect, giving up on it is interrupting its fiber, and the `fetch` is
 * handed the signal of that interruption. Interruption abandons and does not undo (decision 20).
 *
 * Two parts of 2.2.2's file have nothing left to test. "Signals are not held on to" was about the
 * listeners a caller's signal held, and 3.0 takes none. `fetchOptions` merged into each request,
 * and kept from replacing the method, the body, the headers and the signal, is in 3.0 the
 * caller's own `fetch`, which is handed the request the transport made and does with it what it
 * chooses (`v3/PARITY.md`, the `FetchOptions` rows).
 *
 * One case of 2.2.2 is not ported: "a response arriving after an abort is released rather than
 * left unread". A `fetch` that honours its signal, as the platform's does, rejects when it is
 * aborted, so no answer comes late. Only a caller's `fetch` that ignores the signal can answer
 * after it, and releasing that answer would need a handler on a promise nothing waits for, which
 * the client does not hold (`AGENTS.md`, no detached work).
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, make } from "../../../../sdk/src/transport/Http.ts";

const url = "http://127.0.0.1:8000/rpc";
const codec = new CborCodec({});

const answer = (result: unknown): Response =>
    new Response(exactBuffer(codec.encode({ id: 1, result })), {
        status: 200,
        headers: { "Content-Type": CBOR_MEDIA_TYPE },
    });

/** A `fetch` that never answers, and gives up only when its signal tells it to. */
const honouring: Fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });

/** A `fetch` that never answers and ignores its signal. */
const ignoring: Fetch = () => new Promise<Response>(() => {});

/** Starts a call, lets it reach `fetch`, interrupts it, and gives its exit. */
const interrupted = (fetch: Fetch, wait = 5) =>
    Effect.runPromise(
        Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
                make(url, { fetch }).request({ method: "version" }),
            );
            yield* Effect.sleep(`${wait} millis`);
            yield* Fiber.interrupt(fiber);
            return yield* Fiber.await(fiber);
        }),
    );

describe("giving up on a call over HTTP", () => {
    test("a call that is not interrupted is answered as before", async () => {
        const value = await Effect.runPromise(
            make(url, { fetch: async () => answer("surrealdb-3.0.0") }).request({
                method: "version",
            }),
        );
        expect(value).toBe("surrealdb-3.0.0");
    });

    test("the fetch is handed a signal, which interrupting the call aborts", async () => {
        const signals: Array<AbortSignal | null | undefined> = [];
        const exit = await interrupted((input, init) => {
            signals.push(init.signal);
            return honouring(input, init);
        });
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(true);
    });

    test("interrupting does not wait for a fetch that ignores its signal", async () => {
        const started = performance.now();
        const exit = await interrupted(ignoring);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(performance.now() - started).toBeLessThan(1000);
    });

    test("interrupting while the body is being read ends the call at once", async () => {
        const started = performance.now();
        const exit = await interrupted(
            async () =>
                new Response(new ReadableStream({ pull() {} }), {
                    status: 200,
                    headers: { "Content-Type": CBOR_MEDIA_TYPE },
                }),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(performance.now() - started).toBeLessThan(1000);
    });

    test("an error answer is read so that interrupting it ends the call too", async () => {
        const exit = await interrupted(
            async () => new Response(new ReadableStream({ pull() {} }), { status: 500 }),
        );
        expect(Exit.hasInterrupts(exit)).toBe(true);
    });
});
