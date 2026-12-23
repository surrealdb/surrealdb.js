/**
 * The 2.x tests of abandoning a WebSocket call (`packages/tests/surrealdb/unit/abort/
 * websocket.test.ts`), ported onto the whole connection. Each test keeps its 2.x name.
 *
 * 3.0 has no `AbortSignal` (decision 9). A caller that stops waiting is an interrupted fiber, and
 * the transport withdraws its call with `acquireUseRelease` (decision 19), which is `cancel` here.
 * So what 2.x asked of a signal (that it rejects with its reason, and that no listener is left on
 * it) is Effect's, and what 2.x asked of the engine is the connection's, and is what these tests
 * prove: a call withdrawn before its turn is never sent; one withdrawn after is not sent again; a
 * late answer to it is ignored, and disturbs no other call; and nothing is left of it. 2.x's
 * `abandon` hook is replaced by decision 20: only a streamed query is told to stop, with one
 * `query_cancel`, which the connection writes itself and whose failure changes nothing.
 */
import { describe, expect, test } from "bun:test";
import { type Connection, withConnection } from "@surrealdb/connection";
import { Driver, options, query } from "./drive.ts";

const connected = (body: <Owner>(driver: Driver<Owner>) => void) => (): void =>
    withConnection(options(), <Owner>(connection: Connection<Owner>) => {
        const driver = new Driver(connection);
        driver.connect();
        body(driver);
    });

const stream = { requested: true, inTransaction: false, configured: true } as const;

describe("websocket engine signals", () => {
    test(
        "a request which is not aborted is answered as before",
        connected((driver) => {
            const id = driver.call({ method: "version" });
            driver.respond({ id: driver.frameOf(id).id, result: "surrealdb-3.3.4" });
            expect(driver.outcomes.get(id)).toEqual({
                kind: "result",
                sent: true,
                value: "surrealdb-3.3.4",
            });
        }),
    );

    test(
        "a signal which has aborted already rejects with the reason and sends nothing",
        connected((driver) => {
            // Withdrawn before its turn to be sent: no socket is open, so it waits.
            driver.drop();
            const made = driver.connection.register("user", { method: "version" });
            if (!made.accepted) throw new Error("refused");
            expect(driver.connection.cancel(made.id)).toEqual({ was: "waiting", sent: false });
            driver.connect();
            expect(driver.requestsFor("version")).toHaveLength(2);
            expect(driver.sent.some((frame) => frame.id === String(made.id))).toBe(false);
        }),
    );

    test(
        "a query which has aborted already is not sent either",
        connected((driver) => {
            const made = driver.connection.register("user", query);
            if (!made.accepted) throw new Error("refused");
            // Offered, and withdrawn before the driver hands it to `send`.
            expect(driver.connection.next()).toMatchObject({ kind: "write", id: made.id });
            expect(driver.connection.cancel(made.id)).toEqual({ was: "waiting", sent: false });
            expect(driver.connection.next()).toBeUndefined();
            driver.flush();
            expect(driver.requestsFor("query")).toEqual([]);
        }),
    );

    test(
        "aborting mid flight rejects with the reason, whatever it is",
        connected((driver) => {
            const id = driver.call({ method: "version" });
            // Withdrawn once written: the answer is that it was sent, on this socket.
            expect(driver.connection.cancel(id)).toEqual({
                was: "written",
                sent: true,
                generation: driver.generation,
            });
            expect(driver.outcomes.has(id)).toBe(false);
        }),
    );

    test(
        "a read of a query in flight ends with the reason",
        connected((driver) => {
            const id = driver.call(query, { stream });
            const sent = driver.frameOf(id);
            driver.respond({ id: sent.id, result: { stream: "begin" } });
            driver.respond({ id: sent.id, result: { stream: "rows", index: 0, values: [1] } });
            expect(driver.connection.cancel(id)).toMatchObject({ was: "written", sent: true });
            driver.flush();
            // The stream is told to stop, once, and the frames still in flight are discarded.
            expect(driver.requestsFor("query_cancel")).toEqual([
                expect.objectContaining({ params: [sent.id] }),
            ]);
            const before = driver.commands.length;
            driver.respond({ id: sent.id, result: { stream: "rows", index: 0, values: [2] } });
            driver.respond({ id: sent.id, result: { stream: "end" } });
            expect(driver.commands.slice(before)).toEqual([]);
        }),
    );

    test(
        "an aborted call is forgotten: nothing is left pending to be sent again",
        connected((driver) => {
            const kept = driver.call({ method: "version" });
            const abandoned = driver.call({ method: "health" });
            expect(driver.requestsFor("health")).toHaveLength(1);
            driver.connection.cancel(abandoned);
            // 2.x sent what was pending again on `ready()`. Here nothing written is written
            // again: the socket ends, the call that was kept is terminated, not repeated, and
            // the one that was withdrawn is gone.
            driver.drop();
            driver.connect();
            expect(driver.requestsFor("health")).toHaveLength(1);
            expect(
                driver.requestsFor("version").filter((frame) => frame.id === String(kept)),
            ).toHaveLength(1);
            expect(driver.outcomes.get(kept)).toEqual({
                kind: "terminated",
                sent: true,
                reason: "disconnected",
            });
            expect(driver.outcomes.has(abandoned)).toBe(false);
        }),
    );

    test(
        "a response arriving after the abort is ignored",
        connected((driver) => {
            const id = driver.call({ method: "version" });
            const sent = driver.frameOf(id);
            driver.connection.cancel(id);
            expect(driver.respond({ id: sent.id, result: "surrealdb-3.0.0" })).toEqual({
                accepted: false,
                ignored: "unknown-call",
            });
            expect(
                driver.respond({ id: sent.id, error: { code: -32000, message: "late" } }),
            ).toEqual({ accepted: false, ignored: "unknown-call" });
            expect(driver.commands.some((command) => command.kind === "frame-fault")).toBe(false);
            // And the connection is as good as it was.
            const next = driver.call({ method: "health" });
            driver.respond({ id: driver.frameOf(next).id, result: "still working" });
            expect(driver.outcomes.get(next)).toMatchObject({ value: "still working" });
        }),
    );

    test(
        "a late response does not disturb the call which came after it",
        connected((driver) => {
            const first = driver.call({ method: "version" });
            driver.connection.cancel(first);
            const second = driver.call({ method: "health" });
            driver.respond({ id: driver.frameOf(first).id, result: "meant for the first" });
            driver.respond({ id: driver.frameOf(second).id, result: "meant for the second" });
            expect(driver.outcomes.get(second)).toMatchObject({ value: "meant for the second" });
            expect(driver.outcomes.has(first)).toBe(false);
        }),
    );

    test(
        "signals are not held on to once a call has ended, however it ended",
        connected((driver) => {
            // Answered, failed and abandoned: once it ended, nothing of the call is held, so
            // withdrawing it again finds nothing.
            const answered = driver.call({ method: "version" });
            driver.respond({ id: driver.frameOf(answered).id, result: "ok" });
            const failed = driver.call({ method: "health" });
            driver.respond({
                id: driver.frameOf(failed).id,
                error: { code: -32000, message: "failed" },
            });
            const abandoned = driver.call({ method: "ping" });
            driver.connection.cancel(abandoned);
            for (const id of [answered, failed, abandoned])
                expect(driver.connection.cancel(id)).toEqual({ was: "settled" });
        }),
    );

    test(
        "signals are released when the connection takes the call down",
        connected((driver) => {
            const id = driver.call({ method: "version" });
            driver.drop();
            expect(driver.outcomes.get(id)).toEqual({
                kind: "terminated",
                sent: true,
                reason: "disconnected",
            });
            expect(driver.connection.cancel(id)).toEqual({ was: "settled" });
        }),
    );

    test(
        "a request which could not be written leaves nothing registered",
        connected((driver) => {
            const circular: Record<string, unknown> = {};
            circular.self = circular;
            const made = driver.connection.register("user", {
                method: "query",
                params: [circular],
            });
            if (!made.accepted) throw new Error("refused");
            driver.flush();
            expect(driver.unwritable.has(made.id)).toBe(true);
            expect(driver.connection.cancel(made.id)).toEqual({ was: "settled" });
            expect(driver.requestsFor("query")).toEqual([]);
            expect(driver.connection.next()).toBeUndefined();
        }),
    );

    test(
        "an abandoned call is announced to the hook for engines which can cancel",
        connected((driver) => {
            // A buffered call is not announced: the server carries on (decision 20).
            const buffered = driver.call({ method: "version" });
            driver.connection.cancel(buffered);
            driver.flush();
            expect(driver.requestsFor("query_cancel")).toEqual([]);
            // A stream is, once, with the id it was sent under.
            const streamed = driver.call(query, { stream });
            driver.connection.cancel(streamed);
            driver.flush();
            expect(driver.requestsFor("query_cancel")).toEqual([
                expect.objectContaining({ params: [driver.frameOf(streamed).id] }),
            ]);
        }),
    );

    test(
        "an abandon hook which throws does not leave the caller waiting",
        connected((driver) => {
            // The cancel is the connection's own call: its failure, or a send of it that
            // threw, reaches no caller, and the withdrawn call stays withdrawn.
            const streamed = driver.call(query, { stream });
            expect(driver.connection.cancel(streamed)).toMatchObject({ was: "written" });
            driver.throwing = true;
            driver.flush();
            driver.throwing = false;
            expect(driver.closed.map((each) => each.reason)).toEqual(["send-failed"]);
            expect(driver.outcomes.has(streamed)).toBe(false);
            expect(driver.connection.cancel(streamed)).toEqual({ was: "settled" });
        }),
    );
});
