/**
 * Streamed query frames (`packages/connection/src/streams.ts`). The types prove that only a
 * stream that received nothing is asked for again; this proves the rest: the order of frames,
 * what ends a stream, and that each stream ends once.
 */
import { describe, expect, test } from "bun:test";
import {
    type CallId,
    type ConnectionMachine,
    type Generation,
    withMachine,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import fc from "fast-check";
import type { CallError, StreamPayload } from "../../../../connection/src/frames.ts";
import { readRpcError } from "../../../../connection/src/server-errors.ts";
import {
    type Chunk,
    openStreams,
    predatesStreaming,
    type StreamCommand,
    type Streams,
} from "../../../../connection/src/streams.ts";

/** Ids and a generation, made the one way they can be: by a machine. */
const made = <Owner>(
    machine: ConnectionMachine<Owner>,
    count: number,
): { readonly ids: ReadonlyArray<CallId<Owner>>; readonly generation: Generation<Owner> } => {
    machine.step({ kind: "socket-opened" });
    const state = machine.state;
    if (state.phase !== "handshaking") throw new Error("no socket");
    const ids: Array<CallId<Owner>> = [];
    for (let at = 0; at < count; at++) {
        const registered = machine.register("user", { method: "query_stream" });
        if (registered.accepted) ids.push(registered.id);
    }
    return { ids, generation: state.generation };
};

const streamsOf = <Owner>(generation: Generation<Owner>): Streams<Owner> =>
    openStreams({ generation, values: Sqon });

const frame = (fields: Record<string, unknown>): StreamPayload => ({
    kind: "frame",
    frame: fields,
});

const serverError = (raw: Record<string, unknown>): CallError => {
    const report = readRpcError(Sqon, raw);
    if (report === undefined) throw new Error("not an error");
    return report;
};

const refused = (raw: Record<string, unknown>): StreamPayload => ({
    kind: "refused",
    error: serverError(raw),
});

/** The commands of an accepted step. */
const run = <Owner>(
    step: ReturnType<Streams<Owner>["receive"]>,
): ReadonlyArray<StreamCommand<Owner>> => {
    if (!step.accepted) throw new Error(`ignored: ${step.ignored}`);
    return step.commands;
};

const chunks = <Owner>(commands: ReadonlyArray<StreamCommand<Owner>>): ReadonlyArray<Chunk> =>
    commands.flatMap((command) => (command.kind === "chunk" ? [command.chunk] : []));

describe("streams", () =>
    withMachine(<Owner>(machine: ConnectionMachine<Owner>) => {
        const { ids, generation } = made(machine, 4);
        const [a, b] = ids;
        if (a === undefined || b === undefined) throw new Error("no id");

        test("a whole answer: rows, a single value, and an end that counts the statements", () => {
            const streams = streamsOf(generation);
            run(streams.open(a, false));
            const out = [
                ...run(streams.receive(a, frame({ stream: "begin", statements: 2 }), false)),
                ...run(
                    streams.receive(a, frame({ stream: "rows", index: 0, values: [1, 2] }), false),
                ),
                ...run(streams.receive(a, frame({ stream: "rows", index: 0, values: [3] }), false)),
                ...run(
                    streams.receive(a, frame({ stream: "finished", index: 0, time: "1ms" }), false),
                ),
                ...run(streams.receive(a, frame({ stream: "value", index: 1, value: "x" }), false)),
                ...run(
                    streams.receive(
                        a,
                        frame({ stream: "finished", index: 1, single: true }),
                        false,
                    ),
                ),
                ...run(streams.receive(a, frame({ stream: "end", results: 2 }), true)),
            ];
            expect(out.map((command) => command.kind)).toEqual([
                "chunk",
                "chunk",
                "chunk",
                "chunk",
                "stream-end",
            ]);
            expect(chunks(out)).toEqual([
                { kind: "rows", statement: 0, batch: 0, rows: [1, 2], traces: [] },
                { kind: "rows", statement: 0, batch: 1, rows: [3], traces: [] },
                {
                    kind: "finished",
                    statement: 0,
                    batch: 2,
                    time: "1ms",
                    type: undefined,
                    traces: [],
                },
                {
                    kind: "single",
                    statement: 1,
                    batch: 0,
                    value: "x",
                    time: undefined,
                    type: undefined,
                    traces: [],
                },
            ]);
            expect(streams.receive(a, frame({ stream: "rows", index: 0 }), false)).toEqual({
                accepted: false,
                ignored: "unknown-stream",
            });
        });

        test("a refusal before the first frame asks for the query again, once", () => {
            const streams = streamsOf(generation);
            run(streams.open(a, false));
            const out = run(streams.receive(a, refused({ code: -32000, message: "busy" }), true));
            expect(out).toHaveLength(1);
            expect(out[0]?.kind).toBe("fallback");
            // A refusal that is not that the server cannot stream leaves streaming on.
            expect(streams.streaming).toBe(true);
        });

        test("a server that cannot stream is not asked to again on this socket", () => {
            for (const raw of [
                { code: -32601, message: "Method not found" },
                {
                    code: -32602,
                    message: "not allowed",
                    kind: "NotAllowed",
                    details: { kind: "Method", details: { name: "query_stream" } },
                },
            ]) {
                const streams = streamsOf(generation);
                run(streams.open(a, true));
                expect(run(streams.receive(a, refused(raw), true))[0]?.kind).toBe("fallback");
                expect(streams.streaming).toBe(false);
                expect(
                    streams.choose({ requested: true, inTransaction: false, configured: true }),
                ).toBe("buffered");
            }
        });

        test("a caller who asked for a stream is told of a refusal that is about this one", () => {
            const streams = streamsOf(generation);
            run(streams.open(a, true));
            const denied = {
                code: -32602,
                message: "not allowed",
                kind: "NotAllowed",
                details: { kind: "Method", details: { name: "query" } },
            };
            expect(run(streams.receive(a, refused(denied), true))).toMatchObject([
                { kind: "stream-fail", failure: { kind: "server", sent: true } },
            ]);
            expect(streams.streaming).toBe(true);
        });

        test("a protocol fault before the first frame is not asked for again", () => {
            const streams = streamsOf(generation);
            run(streams.open(a, false));
            const fault: StreamPayload = {
                kind: "refused",
                error: { source: "protocol", reason: "unexpected-answer", cause: 1 },
            };
            expect(run(streams.receive(a, fault, true))).toMatchObject([
                { kind: "stream-fail", failure: { kind: "protocol" } },
            ]);
        });

        test("an end with an error withdraws every statement that did not finish, in order", () => {
            const streams = streamsOf(generation);
            run(streams.open(a, false));
            run(streams.receive(a, frame({ stream: "rows", index: 2, values: [1] }), false));
            run(streams.receive(a, frame({ stream: "rows", index: 0, values: [1] }), false));
            const out = run(
                streams.receive(
                    a,
                    frame({
                        stream: "end",
                        error: { code: -32000, kind: "Query", message: "stopped" },
                    }),
                    true,
                ),
            );
            expect(
                out.map((command) =>
                    command.kind === "chunk" ? command.chunk.statement : command.kind,
                ),
            ).toEqual([0, 2, "stream-fail"]);
            // The error reads as a buffered answer's would: with a code of 0.
            expect(out[2]).toMatchObject({
                failure: { kind: "server", error: { kind: "Query", code: 0 } },
            });
        });

        test("frames that contradict themselves break the stream, and it is cancelled", () => {
            const cases: ReadonlyArray<ReadonlyArray<Record<string, unknown>>> = [
                [{ stream: "begin", version: 2 }],
                [{ stream: "finished", index: 0, single: true }],
                [
                    { stream: "value", index: 0, value: 1 },
                    { stream: "finished", index: 0 },
                ],
                [{ stream: "rows", index: -1 }],
            ];
            for (const frames of cases) {
                const streams = streamsOf(generation);
                run(streams.open(a, false));
                const out = frames.flatMap((each) => run(streams.receive(a, frame(each), false)));
                expect(out.map((command) => command.kind)).toEqual(["stream-fail", "cancel"]);
                // What follows is discarded until the last frame.
                expect(run(streams.receive(a, frame({ stream: "rows", index: 0 }), false))).toEqual(
                    [],
                );
                expect(run(streams.receive(a, frame({ stream: "end" }), true))).toEqual([]);
                expect(streams.leave(a)).toEqual({ accepted: false, ignored: "unknown-stream" });
            }
            const counted = streamsOf(generation);
            run(counted.open(a, false));
            expect(
                run(counted.receive(a, frame({ stream: "end", results: 1 }), true)),
            ).toMatchObject([{ kind: "stream-fail", failure: { reason: "broken-stream" } }]);
        });

        test("a reader that leaves cancels the query on its own socket, once", () => {
            const streams = streamsOf(generation);
            run(streams.open(a, false));
            expect(run(streams.leave(a))).toEqual([
                {
                    kind: "cancel",
                    generation,
                    request: { method: "query_cancel", params: [String(a)] },
                },
            ]);
            expect(streams.leave(a)).toEqual({ accepted: false, ignored: "unknown-stream" });
            expect(
                run(streams.receive(a, frame({ stream: "rows", index: 0, values: [1] }), false)),
            ).toEqual([]);
        });

        test("a socket that ends fails every stream still read, and nothing after", () => {
            const streams = streamsOf(generation);
            run(streams.open(a, false));
            run(streams.open(b, false));
            run(streams.leave(b));
            expect(run(streams.end("disconnected"))).toEqual([
                {
                    kind: "stream-fail",
                    id: a,
                    failure: { kind: "terminated", sent: true, reason: "disconnected" },
                },
            ]);
            expect(streams.open(a, false)).toEqual({ accepted: false, ignored: "ended" });
            expect(
                streams.choose({ requested: true, inTransaction: false, configured: true }),
            ).toBe("buffered");
        });

        test("what is streamed is chosen as 2.x chooses it", () => {
            const streams = streamsOf(generation);
            const choose = (requested: boolean, inTransaction: boolean, configured: boolean) =>
                streams.choose({ requested, inTransaction, configured });
            expect(choose(false, false, true)).toBe("stream");
            expect(choose(false, true, true)).toBe("buffered");
            expect(choose(false, false, false)).toBe("buffered");
            expect(choose(true, true, false)).toBe("stream");
            streams.version("3.2.9");
            expect(choose(true, false, true)).toBe("buffered");
        });

        test("a version is known to come before streaming only when it is read as one", () => {
            expect(predatesStreaming("surrealdb-3.2.0")).toBe(true);
            expect(predatesStreaming("v2.2.2")).toBe(true);
            expect(predatesStreaming("3.3.0-beta.1")).toBe(false);
            expect(predatesStreaming("3.3.0")).toBe(false);
            expect(predatesStreaming("4.0")).toBe(false);
            expect(predatesStreaming("nightly")).toBe(false);
        });
    }));

describe("the property", () => {
    const rawFrame: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
        fc.record({
            stream: fc.constant("begin"),
            version: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
        }),
        fc.record({
            stream: fc.constant("rows"),
            index: fc.oneof(
                { weight: 20, arbitrary: fc.nat(3) },
                { weight: 1, arbitrary: fc.constant(-1) },
            ),
            values: fc.array(fc.nat(), { maxLength: 3 }),
        }),
        fc.record({ stream: fc.constant("value"), index: fc.nat(3), value: fc.nat() }),
        fc.record({
            stream: fc.constant("finished"),
            index: fc.nat(3),
            single: fc.boolean(),
            error: fc.option(fc.constant({ code: -32000, kind: "Query", message: "failed" }), {
                nil: undefined,
            }),
        }),
        fc.record({
            stream: fc.constant("end"),
            results: fc.option(fc.nat(4), { nil: undefined }),
            error: fc.option(fc.constant({ code: -32000, kind: "Query", message: "stopped" }), {
                nil: undefined,
            }),
        }),
        fc.record({ stream: fc.constant("novel") }),
    );
    const refusal: fc.Arbitrary<CallError> = fc.oneof(
        fc
            .constantFrom(
                { code: -32601, message: "m" },
                { code: -32000, message: "m" },
                {
                    code: -32602,
                    message: "m",
                    kind: "NotAllowed",
                    details: { kind: "Method", details: { name: "query_stream" } },
                },
            )
            .map(serverError),
        fc.constant<CallError>({ source: "protocol", reason: "unexpected-answer", cause: null }),
    );
    type Act =
        | { readonly do: "open"; readonly pick: number; readonly requested: boolean }
        | { readonly do: "frame"; readonly pick: number; readonly frame: Record<string, unknown> }
        | { readonly do: "refused"; readonly pick: number; readonly error: CallError }
        | { readonly do: "leave"; readonly pick: number }
        | { readonly do: "end" };
    const act: fc.Arbitrary<Act> = fc.oneof(
        {
            weight: 3,
            arbitrary: fc.record({
                do: fc.constant("open" as const),
                pick: fc.nat(3),
                requested: fc.boolean(),
            }),
        },
        {
            weight: 8,
            arbitrary: fc.record({
                do: fc.constant("frame" as const),
                pick: fc.nat(3),
                frame: rawFrame,
            }),
        },
        {
            weight: 1,
            arbitrary: fc.record({
                do: fc.constant("refused" as const),
                pick: fc.nat(3),
                error: refusal,
            }),
        },
        { weight: 1, arbitrary: fc.record({ do: fc.constant("leave" as const), pick: fc.nat(3) }) },
    );
    /** A socket ends at most once, after everything else. */
    const acts: fc.Arbitrary<ReadonlyArray<Act>> = fc
        .tuple(fc.array(act, { minLength: 10, maxLength: 80, size: "max" }), fc.boolean())
        .map(([some, ends]) => (ends ? [...some, { do: "end" as const }] : some));

    /**
     * Across random frames: a stream ends at most once, delivers nothing once ended or left, is
     * asked for again only when it received nothing first, is cancelled at most once and only on
     * its socket, numbers each statement's chunks from 0 with no gap, delivers nothing for a
     * statement after its last chunk, and fails as terminated when its socket ends.
     */
    test("each stream ends once, and delivers nothing it should not", () =>
        withMachine(<Owner>(machine: ConnectionMachine<Owner>) => {
            const { ids, generation } = made(machine, 4);
            let seen = 0;
            fc.assert(
                fc.property(acts, (acts) => {
                    const streams = streamsOf(generation);
                    interface Model {
                        framed: boolean;
                        over: boolean;
                        cancelled: boolean;
                        batches: Map<number, number>;
                        closed: Set<number>;
                        /** The wire has given this stream its last frame. */
                        gone: boolean;
                    }
                    const model = new Map<CallId<Owner>, Model>();
                    let ended = false;
                    for (const step of acts) {
                        const id = step.do === "end" ? undefined : ids[step.pick];
                        let result: ReturnType<Streams<Owner>["receive"]>;
                        switch (step.do) {
                            case "open":
                                if (id === undefined) return;
                                result = streams.open(id, step.requested);
                                if (result.accepted) {
                                    expect(ended).toBe(false);
                                    const before = model.get(id);
                                    expect(before === undefined || before.gone).toBe(true);
                                    model.set(id, {
                                        framed: false,
                                        over: false,
                                        cancelled: false,
                                        batches: new Map(),
                                        closed: new Set(),
                                        gone: false,
                                    });
                                }
                                break;
                            case "frame": {
                                if (id === undefined) return;
                                const last = step.frame.stream === "end";
                                result = streams.receive(
                                    id,
                                    { kind: "frame", frame: step.frame },
                                    last,
                                );
                                const stream = model.get(id);
                                if (result.accepted && stream !== undefined) {
                                    if (last) stream.gone = true;
                                }
                                if (result.accepted && stream !== undefined && !stream.over)
                                    stream.framed = true;
                                break;
                            }
                            case "refused":
                                if (id === undefined) return;
                                result = streams.receive(
                                    id,
                                    { kind: "refused", error: step.error },
                                    true,
                                );
                                if (result.accepted) {
                                    const stream = model.get(id);
                                    if (stream !== undefined) stream.gone = true;
                                }
                                break;
                            case "leave":
                                if (id === undefined) return;
                                result = streams.leave(id);
                                if (result.accepted) {
                                    const stream = model.get(id);
                                    expect(stream?.over).toBe(false);
                                    if (stream !== undefined) stream.over = true;
                                }
                                break;
                            case "end":
                                result = streams.end("disconnected");
                                if (result.accepted) {
                                    expect(ended).toBe(false);
                                    ended = true;
                                }
                                break;
                        }
                        if (!result.accepted) continue;
                        seen += result.commands.length;
                        // The fallback check reads whether a frame came before this one.
                        const framedBefore = new Map<CallId<Owner>, boolean>();
                        for (const [key, value] of model) framedBefore.set(key, value.framed);
                        for (const command of result.commands) {
                            if (command.kind === "cancel") {
                                expect(command.generation).toBe(generation);
                                const target = [...model.entries()].find(
                                    ([key]) => String(key) === command.request.params?.[0],
                                );
                                expect(target).toBeDefined();
                                if (target === undefined) continue;
                                expect(target[1].cancelled).toBe(false);
                                target[1].cancelled = true;
                                continue;
                            }
                            const stream = model.get(command.id);
                            expect(stream).toBeDefined();
                            if (stream === undefined) continue;
                            // Nothing for a stream that is over: ended, failed, asked again, or left.
                            if (step.do === "leave") throw new Error("leaving delivers nothing");
                            expect(stream.over).toBe(false);
                            switch (command.kind) {
                                case "chunk": {
                                    const { statement, batch } = command.chunk;
                                    expect(stream.closed.has(statement)).toBe(false);
                                    expect(batch).toBe(stream.batches.get(statement) ?? 0);
                                    stream.batches.set(statement, batch + 1);
                                    if (command.chunk.kind !== "rows") stream.closed.add(statement);
                                    break;
                                }
                                case "fallback":
                                    expect(step.do).toBe("refused");
                                    expect(
                                        framedBefore.get(command.id) === true &&
                                            step.do === "refused",
                                    ).toBe(false);
                                    expect(command.genuine).toBe(true);
                                    stream.over = true;
                                    break;
                                case "stream-end":
                                case "stream-fail":
                                    if (step.do === "end")
                                        expect(command).toMatchObject({
                                            failure: { kind: "terminated" },
                                        });
                                    stream.over = true;
                                    break;
                            }
                        }
                        if (step.do === "end")
                            for (const stream of model.values())
                                if (!stream.gone) {
                                    expect(stream.over).toBe(true);
                                    stream.gone = true;
                                }
                    }
                }),
                // The seed is fixed, as for every property of the connection: see `whole.test.ts`.
                { numRuns: 3000, seed: 31 },
            );
            // The sequences reach the rules: each run delivers commands, not only refusals.
            expect(seen).toBeGreaterThan(10_000);
        }));
});
