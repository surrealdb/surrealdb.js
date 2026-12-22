/**
 * The checks of `program.ts` through the Promise facade, `surrealdb/promise`, over WebSocket:
 * a connection with credentials, a query with a decoder, an interactive transaction, a live
 * query, a call's own deadline, an abort and the close. Like `program.ts`, it imports nothing of
 * one runtime. `runChecks` runs it after the Effect API's checks.
 */

import {
    Database,
    Namespace,
    RecordId,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    Table,
    versionSupports,
} from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import * as Duration from "effect/Duration";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Addresses, Line } from "./program.ts";

const detail = (cause: unknown): string =>
    cause instanceof Error
        ? `${"_tag" in cause ? `${String(cause._tag)}: ` : ""}${cause.message}`
        : String(cause);

/** Runs the facade's checks, reporting each line, and answers whether all passed. */
export const facadeChecks = async (
    addresses: Addresses,
    database: string,
    report: (line: Line) => void,
): Promise<boolean> => {
    let passed = true;
    const line = (check: string, ok: boolean, text: string) => {
        passed &&= ok;
        report({ transport: "ws, Promise", check, passed: ok, detail: text });
    };
    const check = async (name: string, run: () => Promise<string>) => {
        try {
            line(name, true, await run());
        } catch (cause) {
            line(name, false, detail(cause));
        }
    };

    let db: Awaited<ReturnType<typeof connect>>;
    const connect = () =>
        SurrealClient.connect(addresses.ws, {
            namespace: Namespace("runtime"),
            database: Database(database),
            auth: () => ({
                username: addresses.username,
                password: Redacted.make(addresses.password),
            }),
            requestTimeout: Duration.seconds(20),
        });
    try {
        db = await connect();
    } catch (cause) {
        line("connect", false, detail(cause));
        return false;
    }

    await check("credentials", async () => {
        const [ns] = await db.query("RETURN $session.ns");
        return `signed in as root, the session's namespace is ${String(ns)}`;
    });
    await check("query with a decoder", async () => {
        const [n] = await db.query("RETURN 6 * 7", undefined, {
            decoder: Schema.Tuple([Schema.Number]),
        });
        if (n !== 42) throw new Error(`decoded ${n}`);
        return `decoded [${n}]`;
    });
    await check("transaction", async () => {
        await db.query("DEFINE TABLE IF NOT EXISTS promise_item");
        const version = await db.version();
        let how: string;
        try {
            how = await db.withTransaction(async (tx) => {
                await tx.create(new RecordId("promise_item", 1), { content: { n: 1 } });
                await tx.create(new RecordId("promise_item", 2), { content: { n: 2 } });
                return "withTransaction committed both records";
            });
        } catch (cause) {
            // A server before 3.0 has no interactive transaction, as 2.2.2's gate says; the
            // batch is what such a server runs.
            if (!(cause instanceof SurrealUnsupportedFeatureError)) throw cause;
            if (versionSupports(version, "transactions")) throw cause;
            await db.transaction([
                "CREATE promise_item:1 SET n = 1",
                "CREATE promise_item:2 SET n = 2",
            ]);
            how = `${version} refused withTransaction as unsupported, and a batch committed both records`;
        }
        const [count] = await db.query("RETURN count(SELECT * FROM promise_item)", undefined, {
            decoder: Schema.Tuple([Schema.Number]),
        });
        if (count !== 2) throw new Error(`${count} stored`);
        return how;
    });
    await check("live query", async () => {
        await db.query("DEFINE TABLE IF NOT EXISTS promise_watched");
        // The signal kills the subscription, and ends the loop, if no event comes.
        // Not `await using`: Node 22.19 does not parse it.
        const live = await db.live(new Table("promise_watched"), {
            signal: AbortSignal.timeout(5_000),
        });
        try {
            // A builder sends its call when it is first awaited: `then` starts it now.
            const created = db.query("CREATE promise_watched:1 SET n = 1").then((done) => done);
            for await (const event of live) {
                await created;
                if (event.action !== "CREATE") throw new Error(`saw ${event.action}`);
                return "the CREATE reached the loop, and leaving it ended the subscription";
            }
            throw new Error("the loop ended with no event");
        } finally {
            await live.kill();
        }
    });
    await check("timeout", async () => {
        try {
            // The call's own limit, in place of the client's.
            await db.query("SLEEP 3s", undefined, { requestTimeout: 500 });
        } catch (cause) {
            if (cause instanceof SurrealTimeoutError) {
                return `rejected with SurrealTimeoutError, sent: ${cause.sent}`;
            }
            throw cause;
        }
        throw new Error("the slow call answered");
    });
    await check("interruption", async () => {
        const controller = new AbortController();
        // `then` starts the call now, so the abort reaches a call in flight.
        const slow = db
            .query("SLEEP 2s", undefined, { signal: controller.signal })
            .then((done) => done);
        controller.abort(new Error("stopped by the caller"));
        try {
            await slow;
        } catch (cause) {
            if (detail(cause) !== "stopped by the caller") throw cause;
            const [after] = await db.query("RETURN 'still usable'");
            return `the abort rejected with its reason, and the next call answered ${String(after)}`;
        }
        throw new Error("the aborted call answered");
    });
    await check("close", async () => {
        await db.close();
        return "close() settled";
    });
    return passed;
};

/**
 * The facade's checks over HTTP, where the client has no live query and no interactive
 * transaction: those do not compile on its type (decision 30), so the transaction is the batch.
 */
export const facadeHttpChecks = async (
    addresses: Addresses,
    database: string,
    report: (line: Line) => void,
): Promise<boolean> => {
    let passed = true;
    const line = (check: string, ok: boolean, text: string) => {
        passed &&= ok;
        report({ transport: "http, Promise", check, passed: ok, detail: text });
    };
    const check = async (name: string, run: () => Promise<string>) => {
        try {
            line(name, true, await run());
        } catch (cause) {
            line(name, false, detail(cause));
        }
    };

    let db: Awaited<ReturnType<typeof connect>>;
    const connect = () =>
        SurrealClient.connect(addresses.http, {
            namespace: Namespace("runtime"),
            database: Database(database),
            auth: () => ({
                username: addresses.username,
                password: Redacted.make(addresses.password),
            }),
            requestTimeout: Duration.seconds(20),
        });
    try {
        db = await connect();
    } catch (cause) {
        line("connect", false, detail(cause));
        return false;
    }

    await check("credentials", async () => {
        const [ns] = await db.query("RETURN $session.ns");
        return `signed in as root, the session's namespace is ${String(ns)}`;
    });
    await check("query with a decoder", async () => {
        const [n] = await db.query("RETURN 6 * 7", undefined, {
            decoder: Schema.Tuple([Schema.Number]),
        });
        if (n !== 42) throw new Error(`decoded ${n}`);
        return `decoded [${n}]`;
    });
    await check("transaction", async () => {
        await db.query("DEFINE TABLE IF NOT EXISTS promise_http_item");
        const results = await db.transaction([
            "CREATE promise_http_item:1 SET n = 1",
            "CREATE promise_http_item:2 SET n = 2",
        ]);
        const [count] = await db.query("RETURN count(SELECT * FROM promise_http_item)", undefined, {
            decoder: Schema.Tuple([Schema.Number]),
        });
        if (results.length !== 2 || count !== 2) {
            throw new Error(`${results.length} results, ${count} stored`);
        }
        return "a batch committed both records";
    });
    await check("timeout", async () => {
        try {
            // The call's own limit, in place of the client's.
            await db.query("SLEEP 3s", undefined, { requestTimeout: 500 });
        } catch (cause) {
            if (cause instanceof SurrealTimeoutError) {
                return `rejected with SurrealTimeoutError, sent: ${cause.sent}`;
            }
            throw cause;
        }
        throw new Error("the slow call answered");
    });
    await check("interruption", async () => {
        const controller = new AbortController();
        // `then` starts the call now, so the abort reaches a call in flight.
        const slow = db
            .query("SLEEP 2s", undefined, { signal: controller.signal })
            .then((done) => done);
        controller.abort(new Error("stopped by the caller"));
        try {
            await slow;
        } catch (cause) {
            if (detail(cause) !== "stopped by the caller") throw cause;
            const [after] = await db.query("RETURN 'still usable'");
            return `the abort rejected with its reason, and the next call answered ${String(after)}`;
        }
        throw new Error("the aborted call answered");
    });
    await check("close", async () => {
        await db.close();
        return "close() settled";
    });
    return passed;
};
