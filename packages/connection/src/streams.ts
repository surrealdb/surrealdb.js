/**
 * Streamed query frames: one call, many frames.
 *
 * One `Streams` is made for each socket, beside its wire (`frames.ts`), and ends with it. It takes
 * the frames the wire routed to each stream and returns commands: deliver a chunk, end the stream,
 * fail it, ask for the query again in buffered form, or write a `query_cancel`.
 *
 * The rules are those of the 2.x engine (`packages/sdk/src/engine/websocket.ts`) and of its
 * reader of frames (`packages/sdk/src/internal/query-stream.ts`), cited by line. Nothing is
 * thrown: a stream that breaks a rule is failed with `broken-stream`.
 *
 * What the types carry:
 *
 * - A stream asked for again in buffered form never ran. The command that asks for it can be made
 *   only from a stream that has received no frame (`websocket.ts:474-478`), and only by
 *   `fallback`, which takes such a stream.
 * - A stream that has been left delivers nothing: its state holds nothing to deliver from.
 * - A stream ends once: it is taken out of the one map that holds it when it ends.
 */
import { type CallError, type ProtocolFault, type StreamPayload, wireIdOf } from "./frames.ts";
import type { CallId, Generation, Request } from "./index.ts";
import {
    type DetailValues,
    METHOD_NOT_ALLOWED,
    METHOD_NOT_FOUND,
    readFrameError,
    type ServerErrorReport,
} from "./server-errors.ts";

/**
 * The revision of the streaming protocol this reader implements (`query-stream.ts:12-29`). A
 * `begin` frame of a higher revision fails the stream. One without a revision is revision 1.
 */
export const QUERY_STREAM_VERSION = 1;

/** The method a query is streamed with (`websocket.ts:1107-1108`). */
export const STREAM_METHOD = "query_stream";

/** The method that stops a streamed query on the server (`websocket.ts:655-669`). */
export const CANCEL_METHOD = "query_cancel";

/** The first release that streams queries, and that stops one with `query_cancel` (decision 20). */
export const STREAMING_SINCE = [3, 3, 0] as const;

// ---------------------------------------------------------------------------------------------
// Chunks and commands
// ---------------------------------------------------------------------------------------------

/** What a statement's frames say beside their rows. */
interface Report {
    /** The time the statement took, as the server wrote it. */
    readonly time: string | undefined;
    /** The kind of statement, as the server named it. */
    readonly type: string | undefined;
    /** What the frames of this chunk reported, when a trace was asked for, in order. */
    readonly traces: ReadonlyArray<unknown>;
}

/**
 * One piece of a streamed answer (`query-stream.ts:155-378`). The `batch` counts the chunks of
 * one statement from `0`.
 *
 * - `rows`: rows of a statement. More may follow. They are provisional until it finishes.
 * - `finished`: a statement whose value is its rows is done. Its rows came before.
 * - `single`: a statement whose value is one value is done, with that value.
 * - `failed`: a statement failed. Its rows delivered before are void.
 */
export type Chunk =
    | {
          readonly kind: "rows";
          readonly statement: number;
          readonly batch: number;
          readonly rows: ReadonlyArray<unknown>;
          readonly traces: ReadonlyArray<unknown>;
      }
    | ({ readonly kind: "finished"; readonly statement: number; readonly batch: number } & Report)
    | ({
          readonly kind: "single";
          readonly statement: number;
          readonly batch: number;
          readonly value: unknown;
      } & Report)
    | {
          readonly kind: "failed";
          readonly statement: number;
          readonly batch: number;
          readonly time: string | undefined;
          readonly error: ServerErrorReport;
      };

/** Why a stream failed. */
export type StreamFailure =
    /** The server's error: the query stopped, or it refused a stream that was asked for. */
    | { readonly kind: "server"; readonly sent: true; readonly error: ServerErrorReport }
    /** The frames could not be read, or broke the protocol's rules. */
    | {
          readonly kind: "protocol";
          readonly sent: true;
          readonly reason: ProtocolFault["reason"] | "broken-stream";
          readonly cause: unknown;
      }
    /** The socket ended before the last frame. The query may have run. */
    | {
          readonly kind: "terminated";
          readonly sent: true;
          readonly reason: "disconnected" | "closed";
      };

/** Ask for this query again as a buffered `query`. Made only by `fallback`. */
class FallbackRecord<Owner = unknown> {
    readonly #made = true;
    readonly kind = "fallback";
    readonly id: CallId<Owner>;

    constructor(id: CallId<Owner>) {
        this.id = id;
        Object.freeze(this);
    }

    /** True for every command `fallback` made. It reads a private field. */
    get genuine(): boolean {
        return this.#made;
    }
}
export type FallbackCommand<Owner = unknown> = FallbackRecord<Owner>;

/** What the driver does for a stream, in order, in the same turn. */
export type StreamCommand<Owner = unknown> =
    | { readonly kind: "chunk"; readonly id: CallId<Owner>; readonly chunk: Chunk }
    | { readonly kind: "stream-end"; readonly id: CallId<Owner> }
    | { readonly kind: "stream-fail"; readonly id: CallId<Owner>; readonly failure: StreamFailure }
    | FallbackCommand<Owner>
    /**
     * Write this `query_cancel` to the socket of `generation`, and to no other: it names a stream
     * that exists only there. It is tried once; its answer changes nothing (`websocket.ts:665-668`).
     */
    | {
          readonly kind: "cancel";
          readonly generation: Generation<Owner>;
          readonly request: Request;
      };

// ---------------------------------------------------------------------------------------------
// The state of a stream
// ---------------------------------------------------------------------------------------------

/** A stream that has received no frame. Only this one can be asked for again. */
export interface PendingStream<Owner = unknown> {
    readonly phase: "pending";
    readonly id: CallId<Owner>;
    /** The caller asked for a stream, rather than one being chosen for it. */
    readonly requested: boolean;
}

/** A stream that has received a frame. Its query has begun. */
export interface RunningStream<Owner = unknown> {
    readonly phase: "running";
    readonly id: CallId<Owner>;
    readonly batches: Map<number, number>;
    readonly singles: Map<number, unknown>;
    readonly valueTraces: Map<number, unknown>;
    readonly unfinished: Set<number>;
    readonly finished: Set<number>;
}

/** A stream whose reader left. Its frames are discarded until its last one. */
export interface LeftStream<Owner = unknown> {
    readonly phase: "left";
    readonly id: CallId<Owner>;
}

export type StreamState<Owner = unknown> =
    | PendingStream<Owner>
    | RunningStream<Owner>
    | LeftStream<Owner>;

/** The only source of a fallback: a stream that has received nothing. */
export const fallback = <Owner>(stream: PendingStream<Owner>): FallbackCommand<Owner> =>
    new FallbackRecord<Owner>(stream.id);

// ---------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------

/** Why an input changed nothing. */
export type StreamIgnored =
    /** The socket of these streams ended. */
    | "ended"
    /** No stream of this id is open: it ended, it was left, or it never existed. */
    | "unknown-stream"
    /** A stream of this id is open already. */
    | "open";

export type StreamStep<Owner = unknown> =
    | { readonly accepted: true; readonly commands: ReadonlyArray<StreamCommand<Owner>> }
    | { readonly accepted: false; readonly ignored: StreamIgnored };

/**
 * Whether a query is streamed, from what is asked and what is known (`websocket.ts:388-416`). A
 * query in a transaction is not streamed unless the caller asked, because a `commit` could land
 * between its frames; nor is one the client was configured not to stream; nor one on a server
 * that cannot stream, even when asked.
 */
export interface StreamChoice {
    readonly requested: boolean;
    readonly inTransaction: boolean;
    readonly configured: boolean;
}

export interface Streams<Owner = unknown> {
    /** Whether this socket's server is still taken to stream. */
    readonly streaming: boolean;
    /** Whether to stream a query on this socket. */
    choose(choice: StreamChoice): "stream" | "buffered";
    /**
     * The server's version, once known. A version known to come before streaming means no query
     * is streamed on this socket (`websocket.ts:287-295`). One that is not understood changes
     * nothing: asking is what decides.
     */
    version(version: string): void;
    /** A `query_stream` call was written. */
    open(id: CallId<Owner>, requested: boolean): StreamStep<Owner>;
    /** A frame the wire routed to a stream. `last` is the wire's word that nothing follows. */
    receive(id: CallId<Owner>, payload: StreamPayload, last: boolean): StreamStep<Owner>;
    /** The reader left. A stream still running is cancelled on the server. */
    leave(id: CallId<Owner>): StreamStep<Owner>;
    /** The socket ended. Every stream still read fails as terminated. Nothing is accepted after. */
    end(reason: "disconnected" | "closed"): StreamStep<Owner>;
}

export interface StreamsOptions<Owner = unknown> {
    readonly generation: Generation<Owner>;
    readonly values: DetailValues;
}

/** The release of a version, or nothing when it does not begin with one (`websocket.ts:1100-1105`). */
const releaseOf = (version: string): readonly [number, number, number] | undefined => {
    const match = /^(?:surrealdb-)?v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
    return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
};

/**
 * Whether a version is known to come before streaming (`websocket.ts:1074-1098`). A prerelease
 * is compared by the release it leads to.
 */
export const predatesStreaming = (version: string): boolean => {
    const have = releaseOf(version);
    if (have === undefined) return false;
    for (let at = 0; at < 3; at++) {
        const a = have[at] ?? 0;
        const b = STREAMING_SINCE[at] ?? 0;
        if (a !== b) return a < b;
    }
    return false;
};

/** The statement a frame names, or nothing when it is not one (`query-stream.ts:385-400`). */
const indexOf = (value: unknown): number | undefined => {
    const index =
        typeof value === "number" || typeof value === "bigint" ? Number(value) : Number.NaN;
    return Number.isSafeInteger(index) && index >= 0 ? index : undefined;
};

const textOf = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;

/** Makes the streams of one socket. */
export const openStreams = <Owner = unknown>({
    generation,
    values,
}: StreamsOptions<Owner>): Streams<Owner> => {
    const streams = new Map<CallId<Owner>, StreamState<Owner>>();
    let streaming = true;
    let ended = false;

    const ignored = (why: StreamIgnored): StreamStep<Owner> => ({ accepted: false, ignored: why });
    const accepted = (commands: ReadonlyArray<StreamCommand<Owner>>): StreamStep<Owner> => ({
        accepted: true,
        commands,
    });

    const nextBatch = (stream: RunningStream<Owner>, index: number): number => {
        const batch = stream.batches.get(index) ?? 0;
        stream.batches.set(index, batch + 1);
        return batch;
    };

    const fail = (id: CallId<Owner>, failure: StreamFailure): StreamCommand<Owner> => ({
        kind: "stream-fail",
        id,
        failure,
    });

    const broken = (id: CallId<Owner>, cause: string): StreamCommand<Owner> =>
        fail(id, { kind: "protocol", sent: true, reason: "broken-stream", cause });

    const failureOf = (error: CallError): StreamFailure =>
        error.source === "server"
            ? { kind: "server", sent: true, error }
            : { kind: "protocol", sent: true, reason: error.reason, cause: error.cause };

    /**
     * A stream refused before its first frame (`websocket.ts:473-510`). Only the server's refusal
     * leaves the query unrun and the socket whole, so only it is asked for again. When the refusal
     * is that this server cannot stream, no query is streamed on the socket again. A caller who
     * asked for a stream is told of any other refusal instead of being given a buffered answer.
     */
    const refusedBeforeFrame = (
        stream: PendingStream<Owner>,
        error: CallError,
    ): StreamCommand<Owner> => {
        if (error.source !== "server") return fail(stream.id, failureOf(error));
        const cannotStream =
            error.code === METHOD_NOT_FOUND ||
            (error.code === METHOD_NOT_ALLOWED &&
                error.kind === "NotAllowed" &&
                error.details?.kind === "Method" &&
                error.details.details.name === STREAM_METHOD);
        if (cannotStream) streaming = false;
        if (stream.requested && !cannotStream)
            return fail(stream.id, { kind: "server", sent: true, error });
        return fallback(stream);
    };

    /**
     * One frame of a running stream (`query-stream.ts:173-358`). Returns the commands, and whether
     * the stream ended.
     */
    const onFrame = (
        stream: RunningStream<Owner>,
        frame: Readonly<Record<string, unknown>>,
        out: Array<StreamCommand<Owner>>,
    ): boolean => {
        const id = stream.id;
        const kind = frame.stream;
        if (kind === "rows" || kind === "value" || kind === "finished") {
            const index = indexOf(frame.index);
            if (index === undefined) {
                out.push(
                    fail(id, {
                        kind: "protocol",
                        sent: true,
                        reason: "unexpected-answer",
                        cause: frame.index,
                    }),
                );
                return true;
            }
            // A statement's last frame is final: what comes for it after is not acted on.
            if (stream.finished.has(index)) return false;
            if (kind === "rows") {
                stream.unfinished.add(index);
                out.push({
                    kind: "chunk",
                    id,
                    chunk: {
                        kind: "rows",
                        statement: index,
                        batch: nextBatch(stream, index),
                        // A rows frame carries a list.
                        rows: Array.isArray(frame.values) ? frame.values : [],
                        traces: frame.trace === undefined ? [] : [frame.trace],
                    },
                });
                return false;
            }
            if (kind === "value") {
                // Held until the statement finishes: only then is it known to be one value.
                stream.unfinished.add(index);
                stream.singles.set(index, frame.value);
                if (frame.trace !== undefined) stream.valueTraces.set(index, frame.trace);
                return false;
            }
            const sentValue = stream.singles.has(index);
            const value = stream.singles.get(index);
            const valueTrace = stream.valueTraces.get(index);
            stream.unfinished.delete(index);
            stream.singles.delete(index);
            stream.valueTraces.delete(index);
            stream.finished.add(index);
            const time = textOf(frame.time);
            if (frame.error !== undefined && frame.error !== null) {
                const error = readFrameError(values, frame.error);
                if (error === undefined) {
                    out.push(
                        fail(id, {
                            kind: "protocol",
                            sent: true,
                            reason: "unexpected-answer",
                            cause: frame.error,
                        }),
                    );
                    return true;
                }
                out.push({
                    kind: "chunk",
                    id,
                    chunk: {
                        kind: "failed",
                        statement: index,
                        batch: nextBatch(stream, index),
                        time,
                        error,
                    },
                });
                return false;
            }
            const single = frame.single === true;
            // A single value is always sent, `NONE` included, and a list never is.
            if (single && !sentValue) {
                out.push(broken(id, `statement ${index} finished as one value, and none was sent`));
                return true;
            }
            if (!single && sentValue) {
                out.push(broken(id, `statement ${index} sent one value, and finished as a list`));
                return true;
            }
            const traces = [valueTrace, frame.trace].filter((trace) => trace !== undefined);
            const report = { time, type: textOf(frame.type), traces };
            out.push({
                kind: "chunk",
                id,
                chunk: single
                    ? {
                          kind: "single",
                          statement: index,
                          batch: nextBatch(stream, index),
                          value,
                          ...report,
                      }
                    : {
                          kind: "finished",
                          statement: index,
                          batch: nextBatch(stream, index),
                          ...report,
                      },
            });
            return false;
        }
        if (kind === "begin") {
            const version = frame.version;
            if (
                typeof version === "number" &&
                Number.isInteger(version) &&
                version > QUERY_STREAM_VERSION
            ) {
                out.push(
                    broken(
                        id,
                        `the server streams revision ${version}, and this reader revision ${QUERY_STREAM_VERSION}`,
                    ),
                );
                return true;
            }
            return false;
        }
        if (kind === "end") {
            if (frame.error !== undefined && frame.error !== null) {
                const error = readFrameError(values, frame.error);
                if (error === undefined) {
                    out.push(
                        fail(id, {
                            kind: "protocol",
                            sent: true,
                            reason: "unexpected-answer",
                            cause: frame.error,
                        }),
                    );
                    return true;
                }
                // Every statement that did not finish is withdrawn, in order, and the query fails.
                const time = textOf(frame.time);
                for (const index of [...stream.unfinished].sort((a, b) => a - b))
                    out.push({
                        kind: "chunk",
                        id,
                        chunk: {
                            kind: "failed",
                            statement: index,
                            batch: nextBatch(stream, index),
                            time,
                            error,
                        },
                    });
                stream.unfinished.clear();
                out.push(fail(id, { kind: "server", sent: true, error }));
                return true;
            }
            // The one check of integrity the protocol has: the count of finished statements.
            if (typeof frame.results === "number" && frame.results !== stream.finished.size) {
                out.push(
                    broken(
                        id,
                        `the stream ended with ${frame.results} statements, and ${stream.finished.size} finished`,
                    ),
                );
                return true;
            }
            out.push({ kind: "stream-end", id });
            return true;
        }
        // A kind this reader does not know is from a newer revision, and is skipped.
        return false;
    };

    const cancelOf = (id: CallId<Owner>): StreamCommand<Owner> => ({
        kind: "cancel",
        generation,
        request: { method: CANCEL_METHOD, params: [wireIdOf(id)] },
    });

    const open = (id: CallId<Owner>, requested: boolean): StreamStep<Owner> => {
        if (ended) return ignored("ended");
        if (streams.has(id)) return ignored("open");
        streams.set(id, { phase: "pending", id, requested });
        return accepted([]);
    };

    const receive = (
        id: CallId<Owner>,
        payload: StreamPayload,
        last: boolean,
    ): StreamStep<Owner> => {
        if (ended) return ignored("ended");
        const stream = streams.get(id);
        if (stream === undefined) return ignored("unknown-stream");
        const out: Array<StreamCommand<Owner>> = [];
        let done: boolean;
        switch (stream.phase) {
            case "left":
                // Its frames are discarded, and it is forgotten with its last one.
                done = last;
                break;
            case "pending":
                if (payload.kind === "refused") {
                    out.push(refusedBeforeFrame(stream, payload.error));
                    done = true;
                    break;
                }
                {
                    const running: RunningStream<Owner> = {
                        phase: "running",
                        id,
                        batches: new Map(),
                        singles: new Map(),
                        valueTraces: new Map(),
                        unfinished: new Set(),
                        finished: new Set(),
                    };
                    streams.set(id, running);
                    done = onFrame(running, payload.frame, out);
                }
                break;
            case "running":
                if (payload.kind === "refused") {
                    out.push(fail(id, failureOf(payload.error)));
                    done = true;
                    break;
                }
                done = onFrame(stream, payload.frame, out);
                break;
        }
        // The wire says nothing follows, and the rules did not end the stream: it is broken.
        if (last && !done && stream.phase !== "left") {
            out.push(broken(id, "the last frame did not end the stream"));
            done = true;
        }
        if (last) streams.delete(id);
        else if (done) {
            // The rules ended a stream the server is still answering. Its query is cancelled, and
            // it is kept until its last frame so that what follows is discarded, as when its
            // reader leaves (`websocket.ts:608-634`).
            streams.set(id, { phase: "left", id });
            out.push(cancelOf(id));
        }
        return accepted(out);
    };

    const leave = (id: CallId<Owner>): StreamStep<Owner> => {
        if (ended) return ignored("ended");
        const stream = streams.get(id);
        if (stream === undefined || stream.phase === "left") return ignored("unknown-stream");
        // Kept until its last frame, so that frames already in flight are discarded rather than
        // read as another's (`websocket.ts:636-653`).
        streams.set(id, { phase: "left", id });
        return accepted([cancelOf(id)]);
    };

    const end = (reason: "disconnected" | "closed"): StreamStep<Owner> => {
        if (ended) return ignored("ended");
        ended = true;
        const out: Array<StreamCommand<Owner>> = [];
        // A stream dies with its socket and is never sent again (`websocket.ts:211-216`).
        for (const stream of streams.values())
            if (stream.phase !== "left")
                out.push(fail(stream.id, { kind: "terminated", sent: true, reason }));
        streams.clear();
        return accepted(out);
    };

    const choose = ({
        requested,
        inTransaction,
        configured,
    }: StreamChoice): "stream" | "buffered" =>
        !streaming || ended || (!requested && (inTransaction || !configured))
            ? "buffered"
            : "stream";

    const version = (text: string): void => {
        if (predatesStreaming(text)) streaming = false;
    };

    return {
        get streaming() {
            return streaming && !ended;
        },
        choose,
        version,
        open,
        receive,
        leave,
        end,
    };
};
