import { Duration } from "@surrealdb/sqon";
import {
    CallTerminatedError,
    type ServerError,
    StreamProtocolError,
    UnexpectedServerResponseError,
} from "../errors";
import type { QueryChunk, QueryStats, QueryTrace, QueryType } from "../types";
import { parseRpcError, type RpcErrorObject } from "./parse-error";
import { mergeTraces, parseTrace, traced } from "./trace";

/**
 * The revision of the streaming protocol this SDK implements.
 *
 * Servers carry theirs on the `begin` frame as `version`. It changes only when a change is not
 * backwards compatible, so a server speaking a higher revision than this one is answering in a
 * shape this SDK cannot be trusted to read, and the stream is failed rather than guessed at. A
 * `begin` frame with no `version` predates the field and speaks revision 1.
 *
 * Within a revision the server guarantees, and this SDK relies on, that:
 *
 * - a `stream` tag is never repurposed, so `begin`, `rows`, `value`, `finished` and `end` keep
 *   their meanings;
 * - new tags and new fields may be added, so a tag this SDK does not know and a field it does not
 *   read are ignored rather than treated as errors - that is what makes adding one compatible;
 * - every `finished` frame carries `single`, as it is all that tells a statement whose value is one
 *   bare value from one whose value is a list when it emitted no payload frame.
 */
export const QUERY_STREAM_VERSION = 1;

/**
 * The key which tags a streaming query frame, holding the frame's kind.
 *
 * Frames are only ever sent in answer to a `query_stream` request, and every
 * frame carries that request's id, so they are decoded by looking the id up in
 * the engine's own stream registry - never by inspecting the shape of an
 * arbitrary response payload, which user data could imitate.
 */
export const STREAM_FRAME_KEY = "stream";

/**
 * A single frame of a streaming query answer.
 *
 * A `query_stream` request is answered by a sequence of these instead of one
 * response: a `begin` frame, the per-statement payload and `finished` frames
 * as execution produces them, and exactly one terminal `end` frame.
 */
export type QueryStreamFrame =
    | QueryStreamBeginFrame
    | QueryStreamRowsFrame
    | QueryStreamValueFrame
    | QueryStreamFinishedFrame
    | QueryStreamEndFrame;

/**
 * The stream is open. Sent before execution begins. `statements` is an upper
 * bound on the statements which will finish, as control flow such as a `RETURN`
 * inside a `BEGIN` block can skip the tail, so results are counted by
 * `finished` frames instead.
 */
export interface QueryStreamBeginFrame {
    stream: "begin";
    statements: number;
    /** The protocol revision the server speaks. Absent on servers which predate it. */
    version?: number;
}

/**
 * Rows produced by a statement; more may follow. The statement's value is every
 * row it emitted, in order.
 */
export interface QueryStreamRowsFrame {
    stream: "rows";
    index: number;
    values?: unknown[];
    /** What the statement reported for these rows, when a trace was asked for */
    trace?: unknown;
}

/**
 * A statement produced a single value which is not a list of rows, such as
 * `SELECT ONLY`, `RETURN 1 + 2`, or a block.
 */
export interface QueryStreamValueFrame {
    stream: "value";
    index: number;
    value?: unknown;
    /** What the statement reported with its value, when a trace was asked for */
    trace?: unknown;
}

/**
 * A statement is final. Terminal for that statement: no further frame carries
 * it. An `error` means the statement failed and any rows already delivered for
 * it must be discarded, while `single` distinguishes a statement whose value is
 * one bare value from one whose value is a list.
 */
export interface QueryStreamFinishedFrame {
    stream: "finished";
    index: number;
    time?: string;
    type?: QueryType;
    single?: boolean;
    error?: RpcErrorObject;
    /** The statement-level trace, and any entries no earlier frame took */
    trace?: unknown;
}

/**
 * The stream is complete and nothing follows. An `error` means either that
 * execution stopped for a reason belonging to no single statement, retracting
 * every statement without a `finished` frame, or that something a finished
 * statement produced could not be kept after the fact.
 */
export interface QueryStreamEndFrame {
    stream: "end";
    results?: number;
    time?: string;
    error?: RpcErrorObject;
}

/**
 * The error a frame reports, as the buffered protocol would have reported it.
 *
 * A statement's failure crosses the buffered protocol inside its query result,
 * which carries no wire code, so `ServerError.code` is `0` there. A frame
 * carries the full error object, code included, and letting it through would
 * make the same failing query report a different code depending on whether the
 * answer happened to be streamed. The kind, class, message, details and cause
 * are all preserved; only the code the buffered path never had is dropped.
 */
function frameError(error: RpcErrorObject): ServerError {
    // Without a kind there is nothing but the code to resolve the error's class from, so it is
    // kept: a server old enough to omit the kind is not one that streams.
    if (!error.kind) {
        return parseRpcError(error);
    }

    // Zero is the code a query result error carries on the buffered protocol.
    return parseRpcError({ ...error, code: 0 });
}

/**
 * Returns whether the given response payload is a streaming query frame.
 *
 * Only ever applied to a payload which arrived under the request id of a
 * streaming query this engine started.
 */
export function isQueryStreamFrame(value: unknown): value is QueryStreamFrame {
    if (typeof value !== "object" || value === null) return false;
    return typeof (value as Record<string, unknown>)[STREAM_FRAME_KEY] === "string";
}

/**
 * Translates the frames of a streaming query answer into the query chunks the
 * rest of the SDK consumes.
 *
 * The frame contract is preserved as it is translated:
 *
 * - Rows are provisional until their statement's `finished` frame. A `finished` frame carrying an
 *   error becomes an error chunk, which is how the chunk consumers discard the rows already
 *   delivered for that statement.
 * - A statement contributes rows or one single value, never both, and only its `finished` frame
 *   says which it was. A single value is therefore held back until then, as the chunk consumers
 *   distinguish the two by the chunk kind. A `finished` frame which contradicts what was sent -
 *   a single value with no value frame, or a value frame for a list - fails the stream.
 * - An `end` frame carrying an error retracts every statement which never finished and fails the
 *   whole query, so a stream which was stopped rather than answered is never mistaken for a
 *   complete one.
 * - A clean `end` frame names how many statements it delivered, which must agree with how many
 *   `finished` frames arrived; a stream which disagrees with itself is failed, not completed.
 * - A `begin` frame announcing a protocol revision this SDK does not implement fails the stream.
 * - The stream is only complete once its `end` frame arrives. Frames running out without one means
 *   the answer was truncated, which fails the query rather than silently returning a prefix of it -
 *   unless the consumer asked to leave, in which case there is nobody the failure belongs to.
 *
 * @param frames The frames of a single streaming query answer, in the order they arrived.
 * @returns The query chunks conveyed by those frames.
 */
export async function* queryStreamChunks<T>(
    frames: AsyncIterable<QueryStreamFrame>,
    abandonment: Abandonment = {},
): AsyncGenerator<QueryChunk<T>> {
    const batches = new Map<number, number>();
    const singles = new Map<number, unknown>();
    const valueTraces = new Map<number, QueryTrace>();
    const unfinished = new Set<number>();
    const finished = new Set<number>();
    let ended = false;

    for await (const frame of frames) {
        // A statement's terminal frame is terminal: an outcome already delivered is never taken
        // back, so nothing which arrives for that statement afterwards is acted on.
        if (
            (frame.stream === "rows" || frame.stream === "value" || frame.stream === "finished") &&
            finished.has(frameIndex(frame.index))
        ) {
            continue;
        }

        switch (frame.stream) {
            case "begin": {
                // Read off the frame rather than trusted to be an integer: a revision this SDK
                // cannot read is the one thing a `begin` frame can say which stops the stream.
                const { version } = frame;

                if (
                    typeof version === "number" &&
                    Number.isInteger(version) &&
                    version > QUERY_STREAM_VERSION
                ) {
                    throw new StreamProtocolError(
                        `The server speaks revision ${version} of the streaming query protocol, ` +
                            `and this SDK implements revision ${QUERY_STREAM_VERSION}. A higher ` +
                            "revision is not backwards compatible: upgrade the SDK, or set " +
                            "`streaming: false` to receive buffered responses instead.",
                    );
                }

                break;
            }

            case "rows": {
                const index = frameIndex(frame.index);

                unfinished.add(index);

                yield {
                    query: index,
                    batch: nextBatch(batches, index),
                    kind: "batched",
                    // A rows frame carries a list, as the buffered path also insists.
                    result: (Array.isArray(frame.values) ? frame.values : []) as T[],
                    ...traced(parseTrace(frame.trace)),
                };

                break;
            }

            case "value": {
                const index = frameIndex(frame.index);

                unfinished.add(index);
                singles.set(index, frame.value);

                // Held with the value it came with, which is only delivered once the statement
                // finishes: it is that chunk which carries it.
                const trace = parseTrace(frame.trace);

                if (trace) valueTraces.set(index, trace);

                break;
            }

            case "finished": {
                const index = frameIndex(frame.index);
                const stats = frameStats(frame.time);
                const sentValue = singles.has(index);
                const single = sentValue ? [singles.get(index) as T] : undefined;

                const valueTrace = valueTraces.get(index);

                unfinished.delete(index);
                singles.delete(index);
                valueTraces.delete(index);
                finished.add(index);

                if (frame.error) {
                    yield {
                        query: index,
                        batch: nextBatch(batches, index),
                        kind: "batched-final",
                        stats,
                        error: frameError(frame.error),
                    };

                    break;
                }

                // A statement which is one bare value sends it, `NONE` included: the server emits
                // a `value` frame for every result which is not a list. So a `single` statement
                // with none has lost its value, and reading that as `NONE` would hand over a wrong
                // answer silently. The converse is as loud, and for the same reason: taking
                // `single` at its word would throw the value which was sent away.
                if (frame.single && !sentValue) {
                    throw new StreamProtocolError(
                        `Statement ${index} finished as a single value, but no value was sent for it.`,
                    );
                }

                if (!frame.single && sentValue) {
                    throw new StreamProtocolError(
                        `Statement ${index} sent a single value, but finished as a list of rows.`,
                    );
                }

                yield {
                    query: index,
                    batch: nextBatch(batches, index),
                    kind: frame.single ? "single" : "batched-final",
                    stats,
                    // Carried exactly as the buffered path carries it, which leaves it unset for
                    // an ordinary statement: the consumers of a chunk are what settle on a
                    // default, and a streamed chunk must not differ from a buffered one.
                    type: frame.type,
                    // A statement which streamed rows has already delivered them.
                    result: single ?? [],
                    // The frames of a single value are one chunk, so what the value frame and
                    // the finished frame reported ride on it together.
                    ...traced(mergeTraces(valueTrace, parseTrace(frame.trace))),
                };

                break;
            }

            case "end": {
                ended = true;

                if (frame.error) {
                    const error = frameError(frame.error);
                    const stats = frameStats(frame.time);
                    const retracted = [...unfinished].sort((a, b) => a - b);

                    unfinished.clear();

                    for (const index of retracted) {
                        yield {
                            query: index,
                            batch: nextBatch(batches, index),
                            kind: "batched-final",
                            stats,
                            error,
                        };
                    }

                    throw error;
                }

                // The only integrity check the protocol offers: the server states how many
                // statements it delivered a `finished` frame for, which has to agree with what
                // was received. A mismatch means frames were lost or misrouted, and an answer
                // which reads as complete would be missing a statement. Only a clean `end` is
                // held to it, as an errored one is already failing the query.
                if (typeof frame.results === "number" && frame.results !== finished.size) {
                    throw new StreamProtocolError(
                        `The stream ended reporting ${frame.results} statements, but ` +
                            `${finished.size} were delivered. The answer is incomplete.`,
                    );
                }

                return;
            }

            default: {
                // An unrecognised frame kind belongs to a newer protocol than this SDK knows. The
                // terminal frame still bounds the stream, so it is skipped rather than fatal.
                break;
            }
        }
    }

    // Frames stopping short of the terminal one means the answer was truncated, which fails the
    // query rather than returning a prefix of it. Unless the consumer is the reason they stopped:
    // it has left, and there is no one to tell.
    if (!ended && !abandonment.requested) {
        // A stream is only opened on an open socket, so the query was written, and may have run
        throw new CallTerminatedError({ sent: true });
    }
}

/**
 * Whether the consumer of a chunk stream has asked to leave it.
 */
export interface Abandonment {
    requested?: boolean;
}

/**
 * The batch number of the next chunk for a statement.
 */
function nextBatch(batches: Map<number, number>, index: number): number {
    const batch = batches.get(index) ?? 0;
    batches.set(index, batch + 1);
    return batch;
}

/**
 * The statement a frame belongs to, which crosses the wire as an integer of a
 * width the codec is free to widen.
 *
 * An index this SDK cannot represent fails the stream rather than defaulting:
 * attributing a frame to the wrong statement would silently corrupt an answer.
 */
function frameIndex(index: number): number {
    const value = Number(index);

    if (!Number.isSafeInteger(value) || value < 0) {
        throw new UnexpectedServerResponseError(index);
    }

    return value;
}

/**
 * The statistics conveyed by a frame. Only the duration is reported over the
 * streaming protocol, matching the buffered protocol.
 */
function frameStats(time: string | undefined): QueryStats | undefined {
    if (typeof time !== "string") return undefined;

    try {
        return {
            bytesReceived: -1,
            bytesScanned: -1,
            recordsReceived: -1,
            recordsScanned: -1,
            duration: Duration.parseFloat(time),
        };
    } catch {
        // A duration this SDK cannot parse is not worth failing a query over.
        return undefined;
    }
}
