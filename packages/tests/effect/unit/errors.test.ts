import { describe, expect, test } from "bun:test";
import { SurrealError } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
    AuthenticationError,
    AuthResolverError,
    CallTerminatedError,
    ConnectionUnavailableError,
    ExpressionError,
    Features,
    ImportError,
    LiveOverflowError,
    LiveSubscriptionError,
    NotAllowedError,
    QueryError,
    ReconnectExhaustionError,
    SchemaValidationError,
    StreamProtocolError,
    ThrownError,
    UnsupportedFeatureError,
} from "surrealdb";

const reasonOf = (error: unknown, context?: SurrealError.FromSdkOptions) =>
    SurrealError.fromSdkError(error, context)?.reason;

describe("fromSdkError", () => {
    test("a server error keeps its kind, and the 2.x error as cause", () => {
        const cause = new ThrownError({ message: "nope", kind: "Thrown" });
        const reason = reasonOf(cause);

        expect(reason?._tag).toBe("ServerError");
        expect(reason?._tag === "ServerError" && reason.kind).toBe("Thrown");
        expect(reason?.cause).toBe(cause);
    });

    test("a transaction conflict is retryable, and nothing else from the server is", () => {
        const conflict = new QueryError({
            message: "conflict",
            kind: "Query",
            details: { kind: "TransactionConflict" },
        });
        const other = new QueryError({ message: "bad", kind: "Query" });

        expect(SurrealError.fromSdkError(conflict)?.isRetryable).toBe(true);
        expect(SurrealError.fromSdkError(other)?.isRetryable).toBe(false);
    });

    test("a refused credential is an AuthenticationError only for a sign-in call", () => {
        const refused = new NotAllowedError({
            message: "There was a problem with authentication",
            kind: "NotAllowed",
            details: { kind: "Auth", details: { kind: "InvalidAuth" } },
        });

        expect(reasonOf(refused, { auth: true })?._tag).toBe("AuthenticationError");
        expect(reasonOf(refused)?._tag).toBe("ServerError");
    });

    test("credentials which could not be worked out, or renewed, are AuthenticationErrors", () => {
        const resolver = reasonOf(new AuthResolverError(new Error("vault unavailable")));
        const renewal = reasonOf(new AuthenticationError("renewal failed"));

        expect(resolver?._tag === "AuthenticationError" && resolver.stage).toBe("resolver");
        expect(renewal?._tag === "AuthenticationError" && renewal.stage).toBe("renewal");
    });

    test("delivery follows whether the request was sent", () => {
        const unavailable = SurrealError.fromSdkError(new ConnectionUnavailableError());
        const written = SurrealError.fromSdkError(new CallTerminatedError({ sent: true }));
        const unwritten = SurrealError.fromSdkError(new CallTerminatedError({ sent: false }));
        const unknown = SurrealError.fromSdkError(new CallTerminatedError());
        // A call waiting for a connection which never came back was never written
        const exhausted = SurrealError.fromSdkError(new ReconnectExhaustionError());

        expect(unavailable?.reason._tag === "ConnectionError" && unavailable.reason.delivery).toBe(
            "never-sent",
        );
        expect(written?.reason._tag === "ConnectionError" && written.reason.delivery).toBe(
            "outcome-unknown",
        );
        expect(unwritten?.reason._tag === "ConnectionError" && unwritten.reason.delivery).toBe(
            "never-sent",
        );
        expect(unknown?.reason._tag === "ConnectionError" && unknown.reason.delivery).toBe(
            "outcome-unknown",
        );
        expect(exhausted?.reason._tag === "ConnectionError" && exhausted.reason.delivery).toBe(
            "never-sent",
        );

        expect(unavailable?.isRetryable).toBe(true);
        expect(unwritten?.isRetryable).toBe(true);
        expect(written?.isRetryable).toBe(false);
    });

    test("the other 2.x errors have a reason each", () => {
        expect(reasonOf(new StreamProtocolError("x"))?._tag).toBe("ProtocolError");
        expect(reasonOf(new UnsupportedFeatureError(Features.Transactions))?._tag).toBe(
            "UnsupportedError",
        );
        expect(reasonOf(new SchemaValidationError("result", []))?._tag).toBe("DecodeError");
        expect(reasonOf(new ImportError([], 0))?._tag).toBe("ImportError");
        expect(reasonOf(new LiveSubscriptionError("x"))?._tag).toBe("LiveQueryError");

        const overflow = reasonOf(new LiveOverflowError(8));
        expect(overflow?._tag === "LiveQueryError" && overflow.capacity).toBe(8);
    });

    test("an HTTP endpoint which refused a request answered it", () => {
        const refused = Object.assign(new Error("HTTP connection failed"), {
            name: "HttpConnectionError",
            status: 400,
            [Symbol.for("surrealdb.SurrealError")]: true,
        });
        const unavailable = Object.assign(new Error("HTTP connection failed"), {
            name: "HttpConnectionError",
            status: 503,
            [Symbol.for("surrealdb.SurrealError")]: true,
        });

        const answered = reasonOf(refused);
        expect(answered?._tag === "ServerError" && answered.kind).toBe("HTTP 400");
        expect(reasonOf(unavailable)?._tag).toBe("ConnectionError");
    });

    test("a timeout of a request is a TimeoutError, never sent when 2.x says so", () => {
        const timeout = new DOMException("The operation timed out.", "TimeoutError");
        const waiting = Object.assign(
            new DOMException("The operation timed out.", "TimeoutError"),
            {
                sent: false,
            },
        );

        const reason = reasonOf(timeout);
        expect(reason?._tag).toBe("TimeoutError");
        expect(reason?._tag === "TimeoutError" && reason.delivery).toBe("outcome-unknown");
        const unsent = reasonOf(waiting);
        expect(unsent?._tag === "TimeoutError" && unsent.delivery).toBe("never-sent");
        expect(SurrealError.fromSdkError(waiting)?.isRetryable).toBe(true);
    });

    test("errors from another copy of the SDK are recognised by their marks and names", () => {
        const foreign = Object.assign(new Error("terminated"), {
            name: "CallTerminatedError",
            sent: false,
            [Symbol.for("surrealdb.SurrealError")]: true,
        });
        const failure = SurrealError.fromSdkError(foreign);

        expect(failure?.reason._tag).toBe("ConnectionError");
        expect(failure?.isRetryable).toBe(true);
    });

    test("programming errors, and anything which is not a SurrealDB error, become defects", async () => {
        for (const error of [new ExpressionError("bad"), new TypeError("x"), "x"]) {
            expect(SurrealError.fromSdkError(error)).toBeUndefined();

            const exit = await Effect.runPromiseExit(SurrealError.fromSdk()(error));
            expect(Exit.isFailure(exit) && exit.cause.reasons[0]?._tag).toBe("Die");
        }
    });

    test("a SurrealError is recognised, and matched by its tag", async () => {
        const failure = SurrealError.fromSdkError(new ConnectionUnavailableError());

        expect(SurrealError.isSurrealError(failure)).toBe(true);
        expect(SurrealError.isSurrealError(new Error("x"))).toBe(false);

        const caught = await Effect.runPromise(
            Effect.fail(failure as SurrealError.SurrealError).pipe(
                Effect.catchTag("SurrealError", (error) => Effect.succeed(error.reason._tag)),
            ),
        );
        expect(caught).toBe("ConnectionError");
    });
});
