/**
 * Run-time tests of `execute`, the typed statement seam (decision 11), over a scripted transport.
 * The types of a statement, its arguments, its answer, its errors and its services, are proved
 * in `typecheck/client/statement.ts`; these cover what the body does: it binds, sends once,
 * hands every statement's result to `decode`, and gives `classify` the server's failures and
 * never the transport's.
 */
import { describe, expect, test } from "bun:test";
import { RecordId } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { SurrealCallTerminatedError, SurrealValidationError } from "../../../../sdk/src/errors.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { err, executeOn, ok as okWork, statement } from "../../../../sdk/src/Statement.ts";
import { ok, scripted } from "./scripted.ts";

const routeOn = (transport: Route["transport"]): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit: Effect.void,
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseExit(effect);

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

const ada = new RecordId("person", "ada");

describe("execute", () => {
    class Denied {
        readonly _tag = "Denied";
    }
    class Bad {
        readonly _tag = "Bad";
    }
    const byId = statement({
        text: "SELECT * FROM ONLY $id; RETURN 2",
        bind: (id: RecordId) => okWork({ id }),
        decode: (results) => okWork(results),
        classify: () => new Denied(),
    });

    test("binds, sends once, and hands every result to decode", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok({ a: 1 }), ok(2)]));
        const execute = executeOn<never>(routeOn(transport));
        const answer = await Effect.runPromise(execute(byId, ada));
        expect(answer).toEqual([{ a: 1 }, 2]);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.method).toBe("query");
        expect(calls[0]?.params).toEqual([byId.text, { id: ada }]);
    });

    test("a binding that fails sends nothing", async () => {
        const { transport, calls } = scripted();
        const execute = executeOn<never>(routeOn(transport));
        const refusing = statement({
            text: "RETURN 1",
            bind: () => err(new Bad()),
            decode: () => okWork(1),
            classify: false,
        });
        expect(errorOf(await run(execute(refusing)))).toBeInstanceOf(Bad);
        expect(calls).toHaveLength(0);
    });

    test("classify replaces a server failure, and never a transport failure", async () => {
        const server = scripted(() =>
            Effect.fail(
                new SurrealValidationError({
                    code: -32602,
                    message: "bad",
                    details: undefined,
                    statement: undefined,
                }),
            ),
        );
        const lost = scripted(() =>
            Effect.fail(
                new SurrealCallTerminatedError({ method: "query", reason: "disconnected" }),
            ),
        );
        const fromServer = errorOf(
            await run(executeOn<never>(routeOn(server.transport))(byId, ada)),
        );
        const fromTransport = errorOf(
            await run(executeOn<never>(routeOn(lost.transport))(byId, ada)),
        );
        expect(fromServer).toBeInstanceOf(Denied);
        expect(fromTransport).toBeInstanceOf(SurrealCallTerminatedError);
    });

    test("a failed statement in the answer is classified too", async () => {
        const { transport } = scripted(() =>
            Effect.succeed([{ status: "ERR", time: "1ms", result: "no", kind: "NotAllowed" }]),
        );
        const execute = executeOn<never>(routeOn(transport));
        expect(errorOf(await run(execute(byId, ada)))).toBeInstanceOf(Denied);
    });

    test("a hook may answer with an Effect, whose failure is the statement's", async () => {
        const { transport } = scripted(() => Effect.succeed([ok("x")]));
        const execute = executeOn<never>(routeOn(transport));
        const decoding = statement({
            text: "RETURN 'x'",
            bind: () => Effect.succeed({}),
            decode: (results) =>
                typeof results[0] === "number"
                    ? Effect.succeed(results[0])
                    : Effect.fail(new Bad()),
            classify: false,
        });
        expect(errorOf(await run(execute(decoding)))).toBeInstanceOf(Bad);
    });
});
