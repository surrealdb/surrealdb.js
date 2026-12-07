/**
 * Run-time tests of the errors. The unions, the completeness of the delivery table and the
 * honesty of the cause types are proved in `typecheck/client/errors.ts`. These tests cover what a type
 * cannot: that each class carries the tag of its own name, and what the functions return.
 */
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import * as Client from "surrealdb";
import {
    Duration,
    delivery,
    deliveryOf,
    isSurrealError,
    isTransactionConflict,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealQueryError,
    SurrealTimeoutError,
    SurrealTransactionOutcomeUnknownError,
    SurrealUsageError,
    timeoutOf,
} from "surrealdb";
import { frozen } from "../../../../../scripts/v3-parity.ts";

const conflict = new SurrealQueryError({
    code: -32000,
    message: "conflict",
    details: { kind: "TransactionConflict" },
    statement: 0,
});

describe("decision 25: errors are tagged values", () => {
    test("every error class carries the tag of its own name, and the table lists each", () => {
        const classes = Object.entries(Client).filter(
            ([name]) => name.startsWith("Surreal") && name.endsWith("Error"),
        );
        expect(classes.map(([name]) => name).sort()).toEqual(Object.keys(delivery).sort());
        for (const [name, Class] of classes) {
            if (typeof Class !== "function") throw new Error(`${name} is not a class`);
            // Each class takes its own fields. Here only the tag is read, so one empty object
            // stands for all of them, and a type assertion says so to the compiler.
            const error: unknown = Reflect.construct(Class as new (args: object) => unknown, [{}]);
            expect(error).toBeInstanceOf(Error);
            expect(error).toMatchObject({ _tag: name });
        }
    });

    test("an error keeps the fields it was built with", () => {
        const error = new SurrealCallTerminatedError({ method: "query", reason: "disconnected" });
        expect(error._tag).toBe("SurrealCallTerminatedError");
        expect(error.method).toBe("query");
        expect(error.reason).toBe("disconnected");
    });
});

describe("decision 32: delivery", () => {
    test("a timeout is decided by its sent field", () => {
        expect(deliveryOf(new SurrealTimeoutError({ sent: false }))).toBe("never-sent");
        expect(deliveryOf(new SurrealTimeoutError({ sent: true }))).toBe("outcome-unknown");
    });

    test("every other error is read from the table", () => {
        expect(deliveryOf(new SurrealUsageError({ reason: "transaction-ended" }))).toBe(
            "never-sent",
        );
        expect(
            deliveryOf(new SurrealCallTerminatedError({ method: "query", reason: "closed" })),
        ).toBe("outcome-unknown");
        expect(
            deliveryOf(
                new SurrealTransactionOutcomeUnknownError({
                    cause: new SurrealTimeoutError({ sent: true }),
                }),
            ),
        ).toBe("outcome-unknown");
        expect(deliveryOf(conflict)).toBe("answered");
    });
});

describe("a timeout's sent field cannot be rewritten (F30)", () => {
    test("a mutable view of a timeout refuses a write, and deliveryOf answers as before", () => {
        const error = new SurrealTimeoutError({ sent: true });
        const view: { sent: boolean } = error;
        expect(() => {
            view.sent = false;
        }).toThrow(TypeError);
        expect(error.sent).toBe(true);
        expect(deliveryOf(error)).toBe("outcome-unknown");
    });
});

describe("a failed call of the start is read through its cause (F32)", () => {
    test("SurrealConnectError around a written call is outcome-unknown, around a refusal answered", () => {
        const written = new SurrealConnectError({
            attempts: 1,
            cause: new SurrealCallTerminatedError({ method: "use", reason: "disconnected" }),
        });
        expect(deliveryOf(written)).toBe("outcome-unknown");
        expect(deliveryOf(new SurrealConnectError({ attempts: 1, cause: conflict }))).toBe(
            "answered",
        );
    });

    test("a dial that failed, whose cause is not the client's, is never-sent", () => {
        expect(
            deliveryOf(new SurrealConnectError({ attempts: 3, cause: new Error("refused") })),
        ).toBe("never-sent");
        expect(
            deliveryOf(
                new SurrealConnectError({ attempts: 1, cause: { _tag: "NotOurs", sent: true } }),
            ),
        ).toBe("never-sent");
    });
});

describe("decision 32: isSurrealError narrows a value to the client's errors", () => {
    /** An error of a library built on the client: its own tag, and the client's failure inside. */
    class RequestError extends Error {
        readonly _tag = "RequestError";
        constructor(override readonly cause: unknown) {
            super("the request failed");
        }
    }

    test("is true for an instance of every error class the entry exports", () => {
        const classes = Object.entries(Client).filter(
            ([name]) => name.startsWith("Surreal") && name.endsWith("Error"),
        );
        expect(classes.length).toBe(Object.keys(delivery).length);
        for (const [name, Class] of classes) {
            if (typeof Class !== "function") throw new Error(`${name} is not a class`);
            // Only the class is read here, so one empty object stands for every class's fields,
            // and a type assertion says so to the compiler.
            const error: unknown = Reflect.construct(Class as new (args: object) => unknown, [{}]);
            expect([name, isSurrealError(error)]).toEqual([name, true]);
        }
    });

    test("is false for a look-alike with a tag, another library's error and any other value", () => {
        expect(isSurrealError({ _tag: "SurrealQueryError" })).toBe(false);
        expect(isSurrealError({ _tag: "SurrealTimeoutError", sent: true })).toBe(false);
        expect(isSurrealError(new RequestError(conflict))).toBe(false);
        expect(isSurrealError(new Error("boom"))).toBe(false);
        expect(isSurrealError("SurrealQueryError")).toBe(false);
        expect(isSurrealError(undefined)).toBe(false);
        expect(isSurrealError(null)).toBe(false);
    });

    test("a failure kept as an unknown cause gives its delivery once narrowed, and none otherwise", () => {
        const deliveryIn = (error: RequestError) =>
            isSurrealError(error.cause) ? deliveryOf(error.cause) : undefined;
        expect(
            deliveryIn(new RequestError(new SurrealUsageError({ reason: "session-closed" }))),
        ).toBe("never-sent");
        expect(deliveryIn(new RequestError(new SurrealTimeoutError({ sent: false })))).toBe(
            "never-sent",
        );
        expect(deliveryIn(new RequestError(new SurrealTimeoutError({ sent: true })))).toBe(
            "outcome-unknown",
        );
        expect(
            deliveryIn(
                new RequestError(
                    new SurrealCallTerminatedError({ method: "query", reason: "disconnected" }),
                ),
            ),
        ).toBe("outcome-unknown");
        expect(deliveryIn(new RequestError(conflict))).toBe("answered");
        expect(deliveryIn(new RequestError(new Error("boom")))).toBeUndefined();
        expect(deliveryIn(new RequestError({ _tag: "SurrealQueryError" }))).toBeUndefined();
    });
});

describe("the delivery table cannot be changed", () => {
    test("a mutable view of it refuses a write, and deliveryOf answers as before", () => {
        const view: Record<string, string> = delivery;
        expect(() => {
            view.SurrealCallTerminatedError = "never-sent";
        }).toThrow(TypeError);
        expect(
            deliveryOf(new SurrealCallTerminatedError({ method: "query", reason: "closed" })),
        ).toBe("outcome-unknown");
    });
});

describe("timeoutOf", () => {
    const timedOut = (duration: Duration | { readonly secs: number; readonly nanos: number }) =>
        new SurrealQueryError({
            code: -32004,
            message: "Query timed out",
            details: { kind: "TimedOut", details: { duration } },
            statement: 0,
        });

    test("is a Duration, as 2.2.2's QueryError#timeout, whichever form the server sent", () => {
        const sent = new Duration("200ms");
        expect(timeoutOf(timedOut(sent))).toBe(sent);
        const plain = timeoutOf(timedOut({ secs: 1, nanos: 500_000_000 }));
        expect(plain).toBeInstanceOf(Duration);
        expect(plain?.toString()).toBe("1s500ms");
    });

    test("is undefined for another query error, another error and another value", () => {
        const conflictError = new SurrealQueryError({
            code: -32000,
            message: "conflict",
            details: { kind: "TransactionConflict" },
            statement: undefined,
        });
        for (const value of [
            conflictError,
            new SurrealUsageError({ reason: "other-connection" }),
            1,
        ]) {
            expect(timeoutOf(value)).toBeUndefined();
        }
    });
});

describe("isTransactionConflict", () => {
    test("is true for a query error whose detail is a transaction conflict", () => {
        expect(isTransactionConflict(conflict)).toBe(true);
    });

    test("is false for any other query error, any other error and any other value", () => {
        const timedOut = new SurrealQueryError({
            code: -32000,
            message: "timed out",
            details: { kind: "TimedOut", details: { duration: { secs: 1, nanos: 0 } } },
            statement: 0,
        });
        const undetailed = new SurrealQueryError({
            code: -32000,
            message: "failed",
            details: undefined,
            statement: undefined,
        });
        for (const value of [
            timedOut,
            undetailed,
            new SurrealUsageError({ reason: "transaction-ended" }),
            new Error("TransactionConflict"),
            { _tag: "SurrealQueryError", details: { kind: "TransactionConflict" } },
            "TransactionConflict",
            undefined,
        ]) {
            expect(isTransactionConflict(value)).toBe(false);
        }
    });
});

describe("the RPC methods are those 2.2.2 sends", () => {
    test("every method the 2.x engines name, and each SQL dialect, is in rpcMethods", () => {
        // The 2.x source is gone from the checkout: it is read from git, at the last commit
        // that had it.
        const root = resolve(import.meta.dir, "../../../../..");
        const read = (path: string) => {
            const shown = Bun.spawnSync(["git", "show", `${frozen}:packages/sdk/src/${path}`], {
                cwd: root,
            });
            if (shown.exitCode !== 0) throw new Error(shown.stderr.toString());
            return shown.stdout.toString();
        };
        const listed = Bun.spawnSync(
            ["git", "ls-tree", "--name-only", `${frozen}:packages/sdk/src/engine`],
            { cwd: root },
        );
        const named = new Set<string>();
        for (const file of listed.stdout.toString().split("\n").filter(Boolean)) {
            const text = read(`engine/${file}`);
            for (const match of text.matchAll(
                /method: "([a-z_]+)"|dispatchQuery<T>\("([a-z_]+)"/g,
            )) {
                named.add(match[1] ?? match[2] ?? "");
            }
        }
        const dialects = /export type SqlDialect = ([^;]+);/.exec(read("types/sql.ts"))?.[1];
        for (const dialect of dialects?.matchAll(/"([a-z]+)"/g) ?? []) named.add(dialect[1] ?? "");
        expect(named.size).toBeGreaterThan(20);
        const known: ReadonlyArray<string> = Client.rpcMethods;
        expect([...named].filter((method) => !known.includes(method))).toEqual([]);
    });
});

describe("what the core exports for an engine", () => {
    test("readServerError reads an answer's error into the core's own class", () => {
        const error = Client.readServerError({ code: -32000, message: "no", kind: "NotFound" });
        expect(error).toBeInstanceOf(Client.SurrealNotFoundError);
        expect(Client.versionSupports("surrealdb-3.3.4", "query-streaming")).toBe(true);
        expect(Client.versionSupports("3.2.0", "query-streaming")).toBe(false);
    });
});
