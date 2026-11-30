/**
 * The 2.x tests of the frames of a streamed query (`packages/tests/surrealdb/unit/streaming/
 * frames.test.ts`), ported onto the whole connection. Each test keeps its 2.x name.
 *
 * 2.x fed a script of decoded frames to its reader of frames. Here each frame goes through the
 * socket as bytes, is routed by its call's id, and comes out as the connection's commands: a
 * `chunk` for each piece of the answer and one `settle` that ends the call. What 2.x threw is the
 * settle's error: the server's error by kind, or a protocol fault, `broken-stream` for frames
 * that break the protocol's rules. 2.x's chunk kinds map as `batched` to `rows`, `batched-final`
 * to `finished`, `single` to `single`, and a chunk with an `error` to `failed`. 2.x read a
 * statement's time into a duration; the connection gives the server's text, and the client reads
 * it, so the 2.x test of an unreadable duration is the client's.
 */
import { describe, expect, test } from "bun:test";
import {
    type Chunk,
    type Connection,
    type Outcome,
    QUERY_STREAM_VERSION,
    withConnection,
} from "@surrealdb/connection";
import { Driver, options, query } from "./drive.ts";

const asked = { requested: true, inTransaction: false, configured: true } as const;

/** The chunks a script of frames gives, and how the call ended. */
interface Answer {
    readonly chunks: ReadonlyArray<Chunk>;
    readonly outcome: Outcome<unknown> | undefined;
}

/** Sends one streamed query and answers it with `frames`, then ends the socket if `drop`. */
const answer = (frames: ReadonlyArray<Readonly<Record<string, unknown>>>, drop = false): Answer =>
    withConnection(options(), <Owner>(connection: Connection<Owner>) => {
        const driver = new Driver(connection);
        driver.connect();
        const id = driver.call(query, { stream: asked });
        const sent = driver.frameOf(id);
        expect(sent.method).toBe("query_stream");
        for (const frame of frames) driver.respond({ id: sent.id, result: frame });
        if (drop) driver.drop();
        const chunks: Array<Chunk> = [];
        for (const command of driver.commands)
            if (command.kind === "chunk" && command.id === id) chunks.push(command.chunk);
        return { chunks, outcome: driver.outcomes.get(id) };
    });

const ended = { kind: "result", sent: true, value: undefined } as const;

/** The outcome of a stream that broke the protocol's rules. */
const broken = (message: string) =>
    ({
        kind: "server-error",
        sent: true,
        error: {
            source: "protocol",
            reason: "broken-stream",
            cause: expect.stringContaining(message),
        },
    }) as const;

const stopped = { code: -32000, message: "stopped", kind: "Internal" } as const;

describe("query stream frames", () => {
    test("rows are chunked as they arrive and closed by their finished frame", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "rows", index: 0, values: [1, 2] },
            { stream: "rows", index: 0, values: [3] },
            { stream: "finished", index: 0, time: "1.5ms", type: "other", single: false },
            { stream: "end", results: 1, time: "2ms" },
        ]);
        expect(chunks).toEqual([
            { kind: "rows", statement: 0, batch: 0, rows: [1, 2], traces: [] },
            { kind: "rows", statement: 0, batch: 1, rows: [3], traces: [] },
            {
                kind: "finished",
                statement: 0,
                batch: 2,
                time: "1.5ms",
                type: "other",
                traces: [],
            },
        ]);
        expect(outcome).toEqual(ended);
    });

    test("a single value is held back until its finished frame names it as one", () => {
        const { chunks } = answer([
            { stream: "begin", statements: 1 },
            { stream: "value", index: 0, value: 42 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: true },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks).toEqual([
            {
                kind: "single",
                statement: 0,
                batch: 0,
                value: 42,
                time: "1ms",
                type: "other",
                traces: [],
            },
        ]);
    });

    test("a value which is NONE is still sent, and still a value", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "value", index: 0, value: undefined },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: true },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toMatchObject({ kind: "single", value: undefined });
        expect(chunks[0] !== undefined && "value" in chunks[0]).toBe(true);
        expect(outcome).toEqual(ended);
    });

    test("a single statement which sent no value has lost it, and fails the query", () => {
        const { outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: true },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(outcome).toEqual(broken("none was sent"));
    });

    test("a value frame for a statement which finishes as a list fails the query", () => {
        const { outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "value", index: 0, value: 42 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(outcome).toEqual(broken("finished as a list"));
    });

    test("statements keep their own batch numbering while interleaved", () => {
        const { chunks } = answer([
            { stream: "begin", statements: 2 },
            { stream: "rows", index: 0, values: ["a"] },
            { stream: "rows", index: 1, values: ["b"] },
            { stream: "rows", index: 0, values: ["c"] },
            { stream: "finished", index: 1, time: "1ms", type: "other", single: false },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", results: 2, time: "1ms" },
        ]);
        expect(chunks.map((chunk) => [chunk.statement, chunk.batch])).toEqual([
            [0, 0],
            [1, 0],
            [0, 1],
            [1, 1],
            [0, 2],
        ]);
    });

    test("a failed statement is reported as an error rather than a result", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "rows", index: 0, values: [1] },
            {
                stream: "finished",
                index: 0,
                time: "1ms",
                error: { code: -32000, message: "it broke", kind: "Internal" },
            },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toMatchObject({ kind: "rows", statement: 0, rows: [1] });
        expect(chunks[1]).toMatchObject({
            kind: "failed",
            statement: 0,
            error: { message: "it broke" },
        });
        expect(chunks[1] !== undefined && "rows" in chunks[1]).toBe(false);
        // A statement that failed does not fail the query.
        expect(outcome).toEqual(ended);
    });

    test("a statement's failure is reported as the buffered protocol reports it", () => {
        const { chunks } = answer([
            { stream: "begin", statements: 1 },
            {
                stream: "finished",
                index: 0,
                time: "1ms",
                error: {
                    code: -32006,
                    message: "An error occurred: nope",
                    kind: "Thrown",
                    details: null,
                },
            },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        // A statement's failure has no wire code on the buffered protocol, so none here either.
        expect(chunks[0]).toMatchObject({
            kind: "failed",
            error: {
                source: "server",
                kind: "Thrown",
                message: "An error occurred: nope",
                code: 0,
            },
        });
    });

    test("a failed stream retracts every statement which never finished, then throws", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 2 },
            { stream: "rows", index: 0, values: [1] },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "rows", index: 1, values: [2] },
            { stream: "end", results: 1, time: "1ms", error: stopped },
        ]);
        // The statement which finished stands; the one which did not is retracted.
        expect(
            chunks.filter((chunk) => chunk.kind === "failed").map((chunk) => chunk.statement),
        ).toEqual([1]);
        expect(outcome).toMatchObject({
            kind: "server-error",
            sent: true,
            error: { source: "server", message: "stopped" },
        });
    });

    test("a failed stream also retracts a statement which had sent a single value", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "value", index: 0, value: "d5b7c0ee" },
            { stream: "end", results: 0, time: "1ms", error: stopped },
        ]);
        // The value was never final, so it is retracted rather than delivered.
        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toMatchObject({
            kind: "failed",
            statement: 0,
            error: { message: "stopped" },
        });
        expect(outcome).toMatchObject({ kind: "server-error", error: { message: "stopped" } });
    });

    test("the statement count on the begin frame is only an upper bound", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 3 },
            { stream: "value", index: 0, value: 1 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: true },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks.map((chunk) => chunk.statement)).toEqual([0]);
        expect(outcome).toEqual(ended);
    });

    test("a statement index this SDK cannot represent fails the query", () => {
        const { outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "rows", index: -1, values: [1] },
        ]);
        expect(outcome).toEqual({
            kind: "server-error",
            sent: true,
            error: { source: "protocol", reason: "unexpected-answer", cause: -1 },
        });
    });

    test("a clean end which disagrees about how many statements finished fails the query", () => {
        const { outcome } = answer([
            { stream: "begin", statements: 2 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", results: 2, time: "1ms" },
        ]);
        expect(outcome).toEqual(broken("ended with 2 statements, and 1 finished"));
    });

    test("a clean end which counts more finished statements than it delivered is also refused", () => {
        const { outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "finished", index: 1, time: "1ms", type: "other", single: false },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(outcome).toEqual(broken("ended with 1 statements, and 2 finished"));
    });

    test("an errored end is held to the failure it names, not to its count", () => {
        const { outcome } = answer([
            { stream: "begin", statements: 3 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", results: 99, time: "1ms", error: stopped },
        ]);
        expect(outcome).toMatchObject({
            kind: "server-error",
            error: { source: "server", message: "stopped" },
        });
    });

    test("an end which names no count is not held to one", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", time: "1ms" },
        ]);
        expect(chunks).toHaveLength(1);
        expect(outcome).toEqual(ended);
    });

    test("a statement which finishes twice is counted once", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks).toHaveLength(1);
        expect(outcome).toEqual(ended);
    });

    test("a protocol revision from the future fails the stream", () => {
        const { outcome } = answer([
            { stream: "begin", statements: 1, version: QUERY_STREAM_VERSION + 1 },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(outcome).toEqual(broken(`revision ${QUERY_STREAM_VERSION + 1}`));
    });

    test("the revision this SDK implements, or none at all, is read as usual", () => {
        for (const begin of [
            { stream: "begin", statements: 1, version: QUERY_STREAM_VERSION },
            // A server which predates the field speaks revision 1.
            { stream: "begin", statements: 1 },
            // Not an integer: nothing to compare, so nothing to act on.
            { stream: "begin", statements: 1, version: "next" },
        ]) {
            const { chunks, outcome } = answer([
                begin,
                { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
                { stream: "end", results: 1, time: "1ms" },
            ]);
            expect(chunks).toHaveLength(1);
            expect(outcome).toEqual(ended);
        }
    });

    test("a field this SDK does not read, and a tag it does not know, change nothing", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1, flavour: "new" },
            { stream: "progress", done: 0.5 },
            {
                stream: "finished",
                index: 0,
                time: "1ms",
                type: "other",
                single: false,
                cost: 3,
            },
            { stream: "end", results: 1, time: "1ms", extra: true },
        ]);
        expect(chunks).toHaveLength(1);
        expect(outcome).toEqual(ended);
    });

    test("frames running out without a terminal frame fails the query", () => {
        // In 2.x the frames ran out when the socket went; here the socket ends.
        const { outcome } = answer(
            [
                { stream: "begin", statements: 1 },
                { stream: "rows", index: 0, values: [1] },
            ],
            true,
        );
        expect(outcome).toEqual({ kind: "terminated", sent: true, reason: "disconnected" });
    });

    test("nothing which arrives after a statement finished is acted on", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "rows", index: 0, values: [1] },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "rows", index: 0, values: [2] },
            {
                stream: "finished",
                index: 0,
                time: "1ms",
                error: { code: -32000, message: "too late", kind: "Internal" },
            },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks.map((chunk) => chunk.kind)).toEqual(["rows", "finished"]);
        expect(chunks[0]).toMatchObject({ rows: [1] });
        expect(outcome).toEqual(ended);
    });

    test("an unrecognised frame kind is skipped rather than fatal", () => {
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "hypothetical" },
            { stream: "finished", index: 0, time: "1ms", type: "other", single: false },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks.map((chunk) => chunk.kind)).toEqual(["finished"]);
        expect(outcome).toEqual(ended);
    });

    test("an unreadable duration leaves the statistics out instead of failing", () => {
        // The connection keeps the server's text, whatever it is, and fails nothing for it.
        const { chunks, outcome } = answer([
            { stream: "begin", statements: 1 },
            { stream: "finished", index: 0, time: "later", type: "other", single: false },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks[0]).toMatchObject({ kind: "finished", time: "later" });
        expect(outcome).toEqual(ended);
    });

    test("a statement with no type of its own leaves the chunk's type unset", () => {
        const { chunks } = answer([
            { stream: "begin", statements: 1 },
            { stream: "finished", index: 0, time: "1ms", single: false },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks[0]).toMatchObject({ kind: "finished", type: undefined });
    });

    test("the live query type of a statement is carried through", () => {
        const { chunks } = answer([
            { stream: "begin", statements: 1 },
            { stream: "value", index: 0, value: "d5b7c0ee" },
            { stream: "finished", index: 0, time: "1ms", type: "live", single: true },
            { stream: "end", results: 1, time: "1ms" },
        ]);
        expect(chunks[0]).toMatchObject({ kind: "single", type: "live" });
    });
});
