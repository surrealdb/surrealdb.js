import { describe, expect, test } from "bun:test";
import {
    CallTerminatedError,
    ConnectionUnavailableError,
    isServerError,
    isSurrealError,
    NotFoundError,
    ReconnectExhaustionError,
    ServerError,
    SurrealError,
    UnexpectedConnectionError,
} from "surrealdb";

describe("isSurrealError and isServerError", () => {
    test("recognise the errors of this SDK", () => {
        const surreal = new ConnectionUnavailableError();
        const server = new NotFoundError({ message: "missing", kind: "NotFound" });

        expect(isSurrealError(surreal)).toBe(true);
        expect(isServerError(surreal)).toBe(false);
        expect(isSurrealError(server)).toBe(true);
        expect(isServerError(server)).toBe(true);
    });

    test("recognise errors made by another copy of the SDK", () => {
        // What another copy's error looks like to this one: not an instance of these classes,
        // but carrying the same marks, which are registered symbols.
        const foreign = Object.assign(new Error("missing"), {
            name: "ServerError [NotFound]",
            kind: "NotFound",
            [Symbol.for("surrealdb.SurrealError")]: true,
            [Symbol.for("surrealdb.ServerError")]: true,
        });

        expect(foreign instanceof SurrealError).toBe(false);
        expect(foreign instanceof ServerError).toBe(false);
        expect(isSurrealError(foreign)).toBe(true);
        expect(isServerError(foreign)).toBe(true);
    });

    test("refuse anything else", () => {
        for (const value of [new Error("x"), "x", undefined, null, 1, {}]) {
            expect(isSurrealError(value)).toBe(false);
            expect(isServerError(value)).toBe(false);
        }
    });
});

describe("sent", () => {
    test("a terminated call carries whether it was written", () => {
        expect(new CallTerminatedError({ sent: true }).sent).toBe(true);
        expect(new CallTerminatedError({ sent: false }).sent).toBe(false);
        expect(new CallTerminatedError().sent).toBeUndefined();
    });

    test("a refusal for want of a connection was never sent", () => {
        expect(new ConnectionUnavailableError().sent).toBe(false);
        expect(new ReconnectExhaustionError().sent).toBe(false);
        expect(new UnexpectedConnectionError(new Error("socket")).sent).toBe(false);
    });
});
