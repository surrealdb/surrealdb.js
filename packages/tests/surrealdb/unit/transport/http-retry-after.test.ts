/**
 * A 503 with `Retry-After` does not prove the call was not run: a gateway may have passed it to a
 * server that ran it and then answered 503 itself. So it is never sent again: the call fails with
 * the status, once, and the caller decides.
 */
import { describe, expect, test } from "bun:test";
import { CborCodec } from "@surrealdb/sqon";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { SurrealHttpError } from "../../../../sdk/src/errors.ts";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";
import { CBOR_MEDIA_TYPE } from "../../../../sdk/src/internal/http.ts";
import { type Fetch, HttpTransport } from "../../../../sdk/src/transport/Http.ts";
import { SurrealTransport } from "../../../../sdk/src/transport/Transport.ts";

const cbor = new CborCodec({});

/**
 * A gateway in front of a server that counts: each query reaching it runs the increment, and the
 * gateway answers the first `refusals.length` of them with a 503 of its own after they ran.
 */
const server = (refusals: ReadonlyArray<Record<string, string> | undefined>) => {
    let queries = 0;
    let counter = 0;
    const fetch: Fetch = (_input, init) => {
        const raw = init.body;
        const body =
            raw instanceof ArrayBuffer
                ? cbor.decode<{ readonly id: unknown; readonly method: string }>(
                      new Uint8Array(raw),
                  )
                : { id: 0, method: "unknown" };
        if (body.method === "query") {
            const refusal = refusals[queries];
            queries += 1;
            counter += 1;
            if (queries <= refusals.length) {
                return Promise.resolve(
                    new Response("upstream timed out", { status: 503, headers: refusal ?? {} }),
                );
            }
        }
        const result = body.method === "version" ? "surrealdb-3.3.4" : [counter];
        return Promise.resolve(
            new Response(exactBuffer(cbor.encode({ id: body.id, result })), {
                status: 200,
                headers: { "Content-Type": CBOR_MEDIA_TYPE },
            }),
        );
    };
    return { fetch, queries: () => queries, counter: () => counter };
};

const query = (fetch: Fetch, requestTimeout?: Duration.Input) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const transport = Context.get(
                    yield* Layer.build(
                        HttpTransport.layer("http://127.0.0.1:8000/rpc", {
                            fetch,
                            ...(requestTimeout === undefined ? {} : { requestTimeout }),
                        }),
                    ),
                    SurrealTransport,
                );
                yield* transport.ready ?? Effect.void;
                return yield* Effect.exit(
                    transport.request({ method: "query", params: ["RETURN 1"] }),
                );
            }),
        ),
    );

const failure = (exit: Exit.Exit<unknown, unknown>): unknown => {
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return "succeeded";
    const error = Object(found.value);
    return [Reflect.get(error, "_tag"), Reflect.get(error, "status") ?? Reflect.get(error, "sent")];
};

describe("a 503 with Retry-After", () => {
    test("is not sent again: the increment ran once and one request reached the upstream", async () => {
        const { fetch, queries, counter } = server([{ "Retry-After": "0" }]);
        expect(failure(await query(fetch))).toEqual(["SurrealHttpError", 503]);
        expect(queries()).toBe(1);
        expect(counter()).toBe(1);
    });

    test("a wait it names is not waited: the call fails at once, inside its timeout", async () => {
        const { fetch, queries } = server([{ "Retry-After": "3" }]);
        expect(failure(await query(fetch, "1 second"))).toEqual(["SurrealHttpError", 503]);
        expect(queries()).toBe(1);
    });

    test("a 503 without Retry-After is not sent again", async () => {
        const { fetch, queries } = server([undefined]);
        expect(failure(await query(fetch))).toEqual(["SurrealHttpError", 503]);
        expect(queries()).toBe(1);
    });

    /** The wait the caller is given, in milliseconds, or `undefined` when it is given none. */
    const waitOf = (exit: Exit.Exit<unknown, unknown>): number | undefined => {
        const found = Exit.findErrorOption(exit);
        if (found._tag === "None") return undefined;
        const error = found.value;
        if (!(error instanceof SurrealHttpError)) return undefined;
        return error.retryAfter === undefined ? undefined : Duration.toMillis(error.retryAfter);
    };

    test("gives the caller the wait it names, in seconds", async () => {
        const { fetch } = server([{ "Retry-After": "7" }]);
        expect(waitOf(await query(fetch))).toBe(7000);
    });

    test("gives the caller the wait to a date it names", async () => {
        const at = new Date(Date.now() + 60_000).toUTCString();
        const { fetch } = server([{ "Retry-After": at }]);
        const wait = waitOf(await query(fetch));
        expect(wait).toBeGreaterThan(55_000);
        expect(wait).toBeLessThanOrEqual(60_000);
    });

    test("gives the caller no wait without the header, or with one it cannot read", async () => {
        expect(waitOf(await query(server([undefined]).fetch))).toBeUndefined();
        expect(waitOf(await query(server([{ "Retry-After": "soon" }]).fetch))).toBeUndefined();
    });
});
