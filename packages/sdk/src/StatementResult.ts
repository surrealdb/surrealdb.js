/**
 * The statements of a streamed query, each once it is final: 2.2.2's `Query#statements()` and
 * its `StatementStream` (ruling 6 of the second review).
 *
 * A statement is given when the server has said it is complete, with all of its rows, so what is
 * given is never retracted by the statement failing afterwards. They come in the order they
 * finish, and `index` says which each is. A statement that fails fails the stream with its error,
 * as 2.2.2's view threw it. Each statement's rows are held until it finishes, so they come no
 * sooner than from `query`; what is gained is that the statements come as each finishes.
 *
 * Internal but for its types, which the entry exports. (`statements.ts` is the scanner of a
 * batch's statements; this file is the view of a streamed one.)
 */
import * as Stream from "effect/Stream";
import { type QueryStats, statsOf } from "./answers.ts";
import type { ServerFailure } from "./errors.ts";
import { joinTraces, type QueryTrace } from "./Trace.ts";
import type { StreamChunk } from "./transport/Transport.ts";

/** What kind of statement it was, as 2.2.2's `QueryType`: a `LIVE SELECT`, a `KILL`, or another. */
export type QueryType = "live" | "kill" | "other";

/** One statement of a query, complete, as 2.2.2's `StatementResult`. */
export interface StatementResult {
    /** The statement's position in the query, from `0`. */
    readonly index: number;
    /** Its value: the list of its rows, or one value when `single` is true. */
    readonly value: unknown;
    /**
     * What the server reported of it, when the transport gives the statement's time: the
     * WebSocket transport does; an embedded engine gives none.
     */
    readonly stats: QueryStats | undefined;
    /** `live` for a `LIVE SELECT`, `kill` for a `KILL`, and `other` for the rest. */
    readonly type: QueryType;
    /** Whether `value` is one value rather than a list of rows: `RETURN 1`, `FROM ONLY`, a block. */
    readonly single: boolean;
    /**
     * What every frame of the statement reported of the graph it walked, joined in order, when
     * the stream was given `trace` and the frames reported any, as 2.2.2's `statements()` gave it.
     */
    readonly trace?: QueryTrace;
}

/** The kind the server named, as 2.2.2 read it (`query.ts`): anything else is `other`. */
const typeOf = (type: string | undefined): QueryType =>
    type === "live" ? "live" : type === "kill" ? "kill" : "other";

/** The statement a terminal chunk ends, with the rows held for it. */
const resultOf = (
    chunk: Extract<StreamChunk, { readonly kind: "single" | "finished" }>,
    value: unknown,
    traces: ReadonlyArray<QueryTrace>,
): StatementResult => {
    const trace = joinTraces(chunk.trace === undefined ? traces : [...traces, chunk.trace]);
    return Object.freeze({
        index: chunk.statement,
        value,
        stats: chunk.time === undefined ? undefined : statsOf({ time: chunk.time }).stats,
        type: typeOf(chunk.type),
        single: chunk.kind === "single",
        ...(trace === undefined ? {} : { trace }),
    });
};

/** Folds a query's chunks into its statements, each once it is final. */
export const statementsOf = <E, R>(
    chunks: Stream.Stream<StreamChunk, E, R>,
): Stream.Stream<StatementResult, E | ServerFailure, R> =>
    // The rows of each statement not yet final, for this run of the stream alone.
    Stream.suspend(() => {
        const held = new Map<number, Array<unknown>>();
        // What each statement not yet final reported, for the same run.
        const traced = new Map<number, Array<QueryTrace>>();
        const tracesOf = (statement: number): ReadonlyArray<QueryTrace> => {
            const traces = traced.get(statement) ?? [];
            traced.delete(statement);
            return traces;
        };
        return Stream.flatMap(chunks, (chunk): Stream.Stream<StatementResult, ServerFailure> => {
            switch (chunk.kind) {
                case "rows": {
                    const rows = held.get(chunk.statement) ?? [];
                    // One at a time: a statement can hold more rows than a call takes arguments.
                    for (const row of chunk.rows) rows.push(row);
                    held.set(chunk.statement, rows);
                    if (chunk.trace !== undefined) {
                        traced.set(chunk.statement, [
                            ...(traced.get(chunk.statement) ?? []),
                            chunk.trace,
                        ]);
                    }
                    return Stream.empty;
                }
                case "single":
                    held.delete(chunk.statement);
                    return Stream.make(resultOf(chunk, chunk.value, tracesOf(chunk.statement)));
                case "finished": {
                    const rows = held.get(chunk.statement) ?? [];
                    held.delete(chunk.statement);
                    return Stream.make(
                        resultOf(chunk, Object.freeze(rows), tracesOf(chunk.statement)),
                    );
                }
                case "failed":
                    traced.delete(chunk.statement);
                    return Stream.fail(chunk.error);
            }
        });
    });
