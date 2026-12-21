import { expect, test } from "bun:test";
import {
    BoundQuery,
    Capability,
    CborCodec,
    deliveryOf,
    HttpQueryBudget,
    Surreal,
} from "@surrealdb/effect";
import { Effect, ManagedRuntime } from "effect";
import { exactBuffer } from "../../../../sdk/src/internal/bytes.ts";

const open = () => {
    const sends: number[] = [];
    const codec = CborCodec.DEFAULT;
    const runtime = ManagedRuntime.make(
        HttpQueryBudget.layer("http://localhost:8000", {
            startup: "background",
            transport: {
                fetch: async (_url, init) => {
                    if (!(init.body instanceof ArrayBuffer)) throw new Error("missing body");
                    const rpc = codec.decode<{ id: number; method: string; params: [string] }>(
                        new Uint8Array(init.body),
                    );
                    const answer = { status: "OK", time: "1ms", result: 1 };
                    if (rpc.method === "query") sends.push(init.body.byteLength);
                    const result =
                        rpc.method === "version"
                            ? "surrealdb-4.0.2"
                            : rpc.params[0].startsWith("BEGIN;")
                              ? [answer, answer, answer]
                              : [answer];
                    return new Response(exactBuffer(codec.encode({ id: rpc.id, result })));
                },
            },
        }),
    );
    return { sends, runtime };
};
const query = (maxBytes: number) =>
    HttpQueryBudget.send({ mode: "atomic", statement: new BoundQuery("RETURN 1;"), maxBytes });
test("the opt-in grant refuses another connection or endpoints before dispatch", async () => {
    const a = open(),
        b = open();
    try {
        const grant = await a.runtime.runPromise(HttpQueryBudget);
        const other = await b.runtime.runPromise(Capability.Endpoints);
        const owner = await a.runtime.runPromise(Surreal);
        const swapped = await b.runtime.runPromise(
            Effect.flip(query(5000).pipe(Effect.provideService(HttpQueryBudget)(grant))),
        );
        const swappedClient = await b.runtime.runPromise(
            Effect.flip(query(5000).pipe(Effect.provideService(Surreal)(owner))),
        );
        const swappedEndpoints = await a.runtime.runPromise(
            Effect.flip(query(5000).pipe(Effect.provideService(Capability.Endpoints)(other))),
        );
        for (const error of [swapped, swappedClient, swappedEndpoints]) {
            expect(error).toMatchObject({ _tag: "SurrealUsageError", reason: "other-connection" });
            expect(deliveryOf(error)).toBe("never-sent");
        }
        expect(a.sends).toEqual([]);
        expect(b.sends).toEqual([]);
        expect(await a.runtime.runPromise(query(5000))).toEqual([1]);
        expect(b.sends).toEqual([]);
    } finally {
        await Promise.all([a.runtime.dispose(), b.runtime.dispose()]);
    }
});
test("a per-query cap cannot leak to concurrent siblings", async () => {
    const a = open();
    try {
        const [ok, refused] = await Promise.all([
            a.runtime.runPromise(query(5000)),
            a.runtime.runPromise(Effect.flip(query(1))),
        ]);
        expect(ok).toEqual([1]);
        expect(refused).toMatchObject({ cause: { reason: "query-body-too-large", limit: 1 } });
        const first = a.sends[0];
        if (!first) throw new Error("no request");
        await a.runtime.runPromise(query(first));
        expect(await a.runtime.runPromise(Effect.flip(query(first - 1)))).toMatchObject({
            cause: { bytes: first },
        });
        expect(a.sends).toEqual([first, first]);
    } finally {
        await a.runtime.dispose();
    }
});

test("a JavaScript caller cannot dispatch a missing or unknown mode, or an invalid byte limit", async () => {
    const { runtime, sends } = open();
    const statement = new BoundQuery("CREATE budget_probe:sample;");
    const request = (mode: unknown, maxBytes: unknown) => {
        const options = {
            statement,
            ...(mode === undefined ? {} : { mode }),
            ...(maxBytes === undefined ? {} : { maxBytes }),
        };
        // @ts-expect-error the public type requires both fields, but JavaScript can omit either
        return HttpQueryBudget.send(options);
    };
    try {
        const failures = [];
        for (const [mode, limit] of [
            [undefined, 1000],
            ["other", 1000],
            ["query", 0],
            ["atomic", NaN],
            ["atomic", undefined],
        ] as const) {
            const error = await runtime.runPromise(
                Effect.match(request(mode, limit), {
                    onSuccess: () => undefined,
                    onFailure: (error) => error,
                }),
            );
            failures.push(error);
        }
        expect(sends).toHaveLength(0);
        for (const [index, error] of failures.entries()) {
            expect(error).toMatchObject({
                _tag: "SurrealEncodeError",
                path: index < 2 ? "request.mode" : "request.maxBytes",
            });
            if (error !== undefined) expect(deliveryOf(error)).toBe("never-sent");
        }
        expect(await runtime.runPromise(query(1000))).toEqual([1]);
        expect(sends).toHaveLength(1);
    } finally {
        await runtime.dispose();
    }
});

test("a bounded request snapshots the selected limit and accepts only bound statements", async () => {
    const { runtime, sends } = open();
    try {
        for (const mode of ["query", "atomic"] as const) {
            for (const statement of [undefined, null, {}, 123, "RETURN 1"]) {
                // @ts-expect-error a JavaScript caller can supply an unbound value
                const op = HttpQueryBudget.send({ mode, maxBytes: 512, statement });
                const error = await runtime.runPromise(Effect.flip(op));
                expect(error).toMatchObject({
                    _tag: "SurrealEncodeError",
                    path: "request.statement",
                });
                expect(deliveryOf(error)).toBe("never-sent");
            }
            const input = { mode, maxBytes: 1, statement: new BoundQuery("RETURN 1") };
            const op = HttpQueryBudget.send(input);
            input.maxBytes = 512;
            const error = await runtime.runPromise(Effect.flip(op));
            expect(error).toMatchObject({ _tag: "SurrealEncodeError", path: "request.body" });
        }
        expect(sends).toHaveLength(0);
    } finally {
        await runtime.dispose();
    }
});

test("the provided service snapshots a direct call and reads only its named fields", async () => {
    const { runtime, sends } = open();
    try {
        const grant = await runtime.runPromise(HttpQueryBudget);
        const input = {
            mode: "query" as const,
            statement: new BoundQuery("RETURN 1"),
            maxBytes: 1,
            get extra(): never {
                throw new Error("unused field");
            },
        };
        const request = grant.send(input);
        input.maxBytes = 512;
        expect(await runtime.runPromise(Effect.flip(request))).toMatchObject({
            _tag: "SurrealEncodeError",
            path: "request.body",
        });
        const unreadable = {
            mode: "atomic" as const,
            statement: input.statement,
            get maxBytes(): never {
                throw new Error("unreadable");
            },
        };
        for (const failed of [grant.send(unreadable), HttpQueryBudget.send(unreadable)]) {
            expect(await runtime.runPromise(Effect.flip(failed))).toMatchObject({
                _tag: "SurrealEncodeError",
                path: "request",
            });
        }
        expect(sends).toHaveLength(0);
    } finally {
        await runtime.dispose();
    }
});
