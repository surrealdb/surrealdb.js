/**
 * `resendPending`: a user call written to a ready socket that ended before its answer is written
 * again on the next ready socket, when the connection is made to resend (`MachineOptions`,
 * `ConnectionOptions.resendPending`). By default it is terminated as sent (decision 17).
 *
 * The property of the machine covers every sequence of inputs (`property.ts`, run with `resend`);
 * these tests cover what the connection adds: which requests are never written again, a streamed
 * query, a frame that cannot be made for the new socket, and the order of what is written.
 */
import { describe, expect, test } from "bun:test";
import {
    type CallId,
    type Connection,
    type Request,
    type TransactionId,
    withConnection,
} from "@surrealdb/connection";
import * as Sqon from "@surrealdb/sqon";
import { at, Driver, options, query } from "./drive.ts";

const resending =
    (body: <Owner>(driver: Driver<Owner>) => void, resendPending = true) =>
    (): void =>
        withConnection({ ...options(), resendPending }, <Owner>(connection: Connection<Owner>) => {
            const driver = new Driver(connection);
            driver.connect();
            body(driver);
        });

const terminated = (reason: "disconnected" | "closed") =>
    ({ kind: "terminated", sent: true, reason }) as const;

/** The frames sent for one call, on every socket, with the socket each went on. */
const framesOf = <Owner>(driver: Driver<Owner>, id: CallId<Owner>) =>
    driver.sent.filter((frame) => frame.id === String(id));

// type assertion: a transaction's id as the server's answer to `begin` makes one, for a frame
const transaction = "018f0b50-6a2d-7000-8000-0000000000bb" as TransactionId;

describe("resendPending: a written call is written again after the socket drops", () => {
    test(
        "it is written again on the next socket, after the handshake, and its answer there settles it",
        resending((driver) => {
            const first = driver.generation;
            const id = driver.call(query);
            driver.drop();
            expect(driver.outcomes.has(id)).toBe(false);
            const second = driver.connect();
            const frames = framesOf(driver, id);
            expect(frames.map((frame) => frame.generation)).toEqual([first, second]);
            expect(frames[1]).toMatchObject({ method: "query", params: query.params });
            // The version call of the second socket went first.
            const versions = driver.requestsFor("version").map((frame) => frame.generation);
            expect(versions).toEqual([first, second]);
            const again = frames[1];
            if (again === undefined) throw new Error("not written again");
            expect(driver.sent.indexOf(again)).toBeGreaterThan(
                driver.sent.findLastIndex((frame) => frame.method === "version"),
            );
            driver.respond({ id: String(id), result: [1] });
            expect(driver.outcomes.get(id)).toEqual({ kind: "result", sent: true, value: [1] });
        }),
    );

    test(
        "without it, the call is terminated as sent, and never written again",
        resending((driver) => {
            const id = driver.call(query);
            driver.drop();
            expect(driver.outcomes.get(id)).toEqual(terminated("disconnected"));
            driver.connect();
            expect(framesOf(driver, id)).toHaveLength(1);
        }, false),
    );

    test(
        "calls written again go first, in the order they were written, then those never sent",
        resending((driver) => {
            const one = driver.call({ method: "query", params: ["RETURN 1"] });
            const two = driver.call({ method: "query", params: ["RETURN 2"] });
            driver.drop();
            const three = driver.call({ method: "query", params: ["RETURN 3"] });
            const second = driver.connect();
            const order = driver.sent
                .filter((frame) => frame.generation === second && frame.method === "query")
                .map((frame) => frame.id);
            expect(order).toEqual([String(one), String(two), String(three)]);
        }),
    );

    test(
        "a call whose send threw is written again too: whether it went is not known",
        resending((driver) => {
            driver.throwing = true;
            const id = driver.call(query);
            driver.throwing = false;
            expect(driver.outcomes.has(id)).toBe(false);
            expect(driver.connection.state.phase).toBe("connecting");
            const second = driver.connect();
            // The driver records only the bytes a socket took, so the frame that threw is not here.
            expect(framesOf(driver, id).map((frame) => frame.generation)).toEqual([second]);
            driver.respond({ id: String(id), result: 1 });
            expect(driver.outcomes.get(id)).toEqual({ kind: "result", sent: true, value: 1 });
        }),
    );

    test(
        "a call of a transaction, of a session's life, or that authenticates, is terminated",
        resending((driver) => {
            const kinds: ReadonlyArray<Request> = [
                { method: "begin" },
                { method: "commit", params: [transaction] },
                { method: "cancel", params: [transaction] },
                { method: "query", params: ["RETURN 1"], txn: transaction },
                { method: "attach" },
                { method: "detach" },
                { method: "signin", params: [{ user: "root", pass: "root" }] },
                { method: "signup", params: [{ access: "user" }] },
                { method: "authenticate", params: ["a.token"] },
                { method: "refresh", params: [{ refresh: "a.refresh.token" }] },
                { method: "invalidate" },
                { method: "revoke", params: [{ refresh: "a.refresh.token" }] },
            ];
            const ids = kinds.map((request) => driver.call(request));
            driver.drop();
            for (const id of ids)
                expect(driver.outcomes.get(id)).toEqual(terminated("disconnected"));
            driver.connect();
            for (const id of ids) expect(framesOf(driver, id)).toHaveLength(1);
        }),
    );

    test(
        "a streamed query is terminated: its reader may hold part of its answer",
        resending((driver) => {
            const id = driver.call(query, {
                stream: { requested: true, inTransaction: false, configured: true },
            });
            expect(driver.requestsFor("query_stream")).toHaveLength(1);
            driver.drop();
            expect(driver.outcomes.get(id)).toEqual(terminated("disconnected"));
            driver.connect();
            expect(framesOf(driver, id)).toHaveLength(1);
        }),
    );

    test(
        "a call with a compensation is terminated: what it made ended with its socket",
        resending((driver) => {
            const made = driver.connection.register("user", query, {
                compensate: () => ({ method: "query", params: ["KILL $id"] }),
            });
            if (!made.accepted) throw new Error("refused");
            driver.flush();
            driver.drop();
            expect(driver.outcomes.get(made.id)).toEqual(terminated("disconnected"));
            driver.connect();
            expect(framesOf(driver, made.id)).toHaveLength(1);
        }),
    );

    test(
        "a session's selection and variables are written again, after the restore",
        resending((driver) => {
            const use = driver.call({ method: "use", params: ["app", "main"] });
            const set = driver.call({ method: "let", params: ["x", 1] });
            driver.drop();
            const second = driver.connect();
            expect(
                framesOf(driver, use)
                    .map((frame) => frame.generation)
                    .at(-1),
            ).toBe(second);
            expect(
                framesOf(driver, set)
                    .map((frame) => frame.generation)
                    .at(-1),
            ).toBe(second);
        }),
    );

    test(
        "a reply on the socket that dropped is not taken: the socket is gone",
        resending((driver) => {
            const first = driver.generation;
            const id = driver.call(query);
            driver.drop();
            driver.connect();
            expect(
                driver.connection.step({
                    kind: "frame",
                    generation: first,
                    data: driver.codec.encode({ id: String(id), result: 1 }),
                    at: at(driver.now),
                }).accepted,
            ).toBe(false);
            expect(driver.outcomes.has(id)).toBe(false);
        }),
    );
});

describe("resendPending: a call held to be written again was sent", () => {
    test(
        "withdrawn while it waits, it was written, on the socket that carried it last",
        resending((driver) => {
            const first = driver.generation;
            const id = driver.call(query);
            driver.drop();
            expect(driver.connection.cancel(id)).toEqual({
                was: "written",
                sent: true,
                generation: first,
            });
            driver.connect();
            expect(framesOf(driver, id)).toHaveLength(1);
        }),
    );

    test(
        "closing ends it as terminated, by the close",
        resending((driver) => {
            const id = driver.call(query);
            driver.drop();
            driver.take({ kind: "shutdown", reason: "closed" });
            expect(driver.outcomes.get(id)).toEqual(terminated("closed"));
        }),
    );

    test(
        "when reconnecting gives up, it is terminated by the socket that carried it",
        resending((driver) => {
            const id = driver.call(query);
            driver.drop();
            const waiting = driver.connection.register("user", query);
            if (!waiting.accepted) throw new Error("refused");
            driver.take({ kind: "shutdown", reason: "reconnect-exhausted" });
            expect(driver.outcomes.get(id)).toEqual(terminated("disconnected"));
            expect(driver.outcomes.get(waiting.id)).toEqual({
                kind: "unavailable",
                sent: false,
                reason: "reconnect-exhausted",
            });
        }),
    );

    test("a frame that cannot be made for the new socket gives it back abandoned, not unsent", () =>
        withConnection(
            { ...options(), resendPending: true },
            <Owner>(connection: Connection<Owner>) => {
                const driver = new Driver(connection);
                // A pattern is a value of `cbor.2`, and not of `cbor`.
                driver.connect("cbor.2");
                const id = driver.call({
                    method: "query",
                    params: ["RETURN $p", { p: new Sqon.Regex("a+") }],
                });
                expect(framesOf(driver, id)).toHaveLength(1);
                driver.drop();
                driver.connect("cbor");
                expect(driver.abandoned.has(id)).toBe(true);
                expect(driver.unwritable.has(id)).toBe(false);
                expect(driver.connection.cancel(id)).toEqual({ was: "settled" });
            },
        ));
});
