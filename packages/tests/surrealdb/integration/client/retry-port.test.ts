/**
 * Ported from `packages/tests/surrealdb/integration/retry.test.ts` of 2.2.2, against a real server
 * over WebSocket, each case by its 2.x name. Its cases of `query().retry()` have no 3.0 form:
 * `Query#retry` is removed, and the SDK repeats only a conflict of a unit it made atomic
 * (decision 37), which `integration/client/tx-live.test.ts` tests for `withTransaction`. What is
 * left is what a query fails with when it is not repeated: the conflict itself, not the "not
 * executed" of the statements before it, and a failure that is not a conflict as it is.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/retry-port.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { Auth, Database, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import {
    mislabelledConflicts,
    serverBefore,
    structuredConflicts,
    structuredErrors,
    testOn,
} from "../server-version.ts";
import { type Server, start } from "./server.ts";

const root = { username: "root", password: Redacted.make("root") } as const;

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

let database = 0;

/** A fresh database, defined, and a way to run a program on a client of it. */
const fresh = () => {
    database += 1;
    const name = `retry${database}`;
    const on = <A, E>(body: (db: Surreal["Service"]) => Effect.Effect<A, E>) =>
        Effect.runPromiseExit(
            Effect.scoped(
                Effect.provide(
                    Effect.flatMap(Effect.service(Surreal), body),
                    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, {
                        namespace: Namespace("retry"),
                        database: Database(name),
                        auth: Auth.provider(Effect.succeed(root)),
                    }),
                ),
            ),
        );
    const defined = on((db) =>
        db.query(
            `DEFINE NAMESPACE IF NOT EXISTS retry; USE NS retry; DEFINE DATABASE IF NOT EXISTS ${name}`,
        ),
    );
    return { on, defined };
};

/** A 2.x server gives an error no kind: there it is `SurrealServerInternalError`, by its message. */
const thrownTag = () =>
    serverBefore(structuredErrors.from) ? "SurrealServerInternalError" : "SurrealThrownError";

/** The tag and the message of a program's failure. */
const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
    const found = Exit.findErrorOption(exit);
    if (found._tag === "None") return undefined;
    return {
        tag: String(Reflect.get(Object(found.value), "_tag")),
        message: String(Reflect.get(Object(found.value), "message")),
        details: Reflect.get(Object(found.value), "details"),
    };
};

describe("retry (2.x integration/retry.test.ts)", () => {
    test("query without .retry() surfaces the conflict immediately", async () => {
        const { on, defined } = fresh();
        await defined;
        const exit = await on((db) => db.query(`THROW "read or write conflict, can be retried"`));
        expect(failureOf(exit)?.tag).toBe(thrownTag());
    });
});

describe("retry of a query which holds a transaction (2.x integration/retry.test.ts)", () => {
    const increment = "BEGIN; UPDATE counter:c SET n += 1; SLEEP 300ms; COMMIT;";

    // As in 2.x, from 3.0.0: a 2.x server reports the conflict inside a "not executed" message.
    testOn(structuredErrors, mislabelledConflicts)(
        "without retry, the conflict is what collect() throws",
        async () => {
            const { on, defined } = fresh();
            await defined;
            await on((db) => db.query("CREATE counter:c SET n = 0"));
            const settled = await Promise.all([
                on((db) => db.query(increment)),
                on((db) => db.query(increment)),
            ]);
            const losers = settled.filter((exit) => Exit.isFailure(exit));
            expect(losers).toHaveLength(1);
            const reason = failureOf(losers[0] ?? Exit.void);
            // Not the "not executed" error of the UPDATE, which the server reports first.
            expect(reason?.message).toMatch(/conflict/i);
            expect(reason?.message).not.toMatch(/not executed due to a/);
            // Before 3.1.0 a conflict is only a message; from then on it has a kind of its own.
            if (!serverBefore(structuredConflicts.from)) {
                expect(reason?.tag).toBe("SurrealQueryError");
                expect(reason?.details).toEqual({ kind: "TransactionConflict" });
            }
        },
    );

    test("a failure which is not a conflict is thrown as it is, without a retry", async () => {
        const { on, defined } = fresh();
        await defined;
        const exit = await on((db) => db.query("BEGIN; CREATE counter:x; THROW 'boom'; COMMIT;"));
        const reason = failureOf(exit);
        expect(reason?.tag).toBe(thrownTag());
        expect(reason?.message).toContain("boom");
    });
});

describe("collect() of a query which does not hold a transaction (2.x integration/retry.test.ts)", () => {
    test("throws the first error, as it always has", async () => {
        const { on, defined } = fresh();
        await defined;
        const exit = await on((db) =>
            db.query(["RETURN 1", "THROW 'first'", "RETURN 3", "THROW 'second'"]),
        );
        const reason = failureOf(exit);
        expect(reason?.tag).toBe(thrownTag());
        expect(reason?.message).toContain("first");
    });
});
