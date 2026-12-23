/**
 * The runtime check of `v3/GOAL.md`, check 11: one program that needs no test runner and runs
 * the built `surrealdb` against a real server, over WebSocket and over HTTP. For each transport
 * it connects with credentials, runs a query with a decoder, a transaction, a live query where
 * the transport has them, a call that outlives its deadline, a call that is interrupted, and
 * the close. It reports one line for each, and answers whether every check passed. Then it runs
 * the same checks through the Promise facade over WebSocket and HTTP (`facade.ts`).
 *
 * It imports nothing of a runtime: no `node:`, no `Bun`, no `Deno`, no DOM. Each runtime has a
 * small entry beside it that reads the addresses, calls `runChecks` and reports the outcome in
 * that runtime's own way (`node.ts`, `bun.ts`, `deno.ts`, `browser.ts`, `workerd.ts`).
 * `scripts/v3-runtime.ts` starts the server and runs an entry under its runtime.
 */

import {
    Auth,
    type Capability,
    Database,
    type HttpUrl,
    Namespace,
    Surreal,
    SurrealTimeoutError,
    Table,
    type WebSocketUrl,
} from "@surrealdb/effect";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { facadeChecks, facadeHttpChecks } from "./facade.ts";

/** Where the server is, and the root user it was started with. */
export interface Addresses {
    readonly ws: WebSocketUrl;
    readonly http: HttpUrl;
    readonly username: string;
    readonly password: string;
}

/** One line of the report. */
export interface Line {
    readonly transport: "ws" | "http" | "ws, Promise" | "http, Promise";
    readonly check: string;
    readonly passed: boolean;
    readonly detail: string;
}

/**
 * The client's deadline, long enough for a slow machine, and the shorter one of the slow call,
 * which sleeps well past it.
 */
const clientDeadline = Duration.seconds(20);
const deadline = Duration.millis(500);

/** A check: passes with a detail, or fails with what it saw. */
type Check<R = Surreal> = Effect.Effect<string, string, R>;

const fail = (what: string) => (cause: unknown) => `${what}: ${String(cause)}`;

/** The checks every transport runs, in order. */
const common = (table: string, database: string): ReadonlyArray<readonly [string, Check]> => [
    [
        "credentials",
        // The server was started without `--unauthenticated`: it answers only a signed-in call.
        Effect.gen(function* () {
            const db = yield* Surreal;
            // A server of 3.x refuses a table in a namespace or database that is not defined.
            yield* db.query(
                `DEFINE NAMESPACE IF NOT EXISTS runtime; DEFINE DATABASE IF NOT EXISTS ${database}`,
            );
            const [answer] = yield* db.query("RETURN $session.ns");
            return `signed in as root, the session's namespace is ${String(answer)}`;
        }).pipe(Effect.mapError(fail("the signed-in query failed"))),
    ],
    [
        "query with a decoder",
        Effect.gen(function* () {
            const db = yield* Surreal;
            const [n, word] = yield* db.query("RETURN 41 + 1; RETURN 'decoded'", {
                decoder: Schema.Tuple([Schema.Number, Schema.String]),
            });
            if (n !== 42 || word !== "decoded") return yield* Effect.fail(`decoded ${n}, ${word}`);
            return `decoded [${n}, ${word}]`;
        }).pipe(
            Effect.mapError((cause) =>
                typeof cause === "string" ? cause : fail("the query failed")(cause),
            ),
        ),
    ],
    [
        "transaction",
        Effect.gen(function* () {
            const db = yield* Surreal;
            yield* db.query(`DEFINE TABLE IF NOT EXISTS ${table}`);
            const results = yield* db.transaction([
                `CREATE ${table}:1 SET n = 1`,
                `CREATE ${table}:2 SET n = 2`,
            ]);
            const [count] = yield* db.query(`RETURN count(SELECT * FROM ${table})`, {
                decoder: Schema.Tuple([Schema.Number]),
            });
            if (results.length !== 2 || count !== 2) {
                return yield* Effect.fail(`${results.length} results, ${count} stored`);
            }
            return "two statements committed together, both stored";
        }).pipe(
            Effect.mapError((cause) =>
                typeof cause === "string" ? cause : fail("the transaction failed")(cause),
            ),
        ),
    ],
    [
        "timeout",
        Effect.gen(function* () {
            const db = yield* Surreal;
            const exit = yield* Effect.exit(
                db.query("SLEEP 3s").pipe(Surreal.withRequestTimeout(deadline)),
            );
            if (Exit.isSuccess(exit)) return yield* Effect.fail("the slow call answered");
            const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
            if (!(error instanceof SurrealTimeoutError)) {
                return yield* Effect.fail(`failed with ${String(error)}, not a timeout`);
            }
            return `failed with SurrealTimeoutError after the ${Duration.toMillis(deadline)} ms deadline, sent: ${error.sent}`;
        }),
    ],
    [
        "interruption",
        Effect.gen(function* () {
            const db = yield* Surreal;
            const fiber = yield* Effect.forkChild(db.query("SLEEP 2s"));
            yield* Effect.sleep(Duration.millis(50));
            yield* Fiber.interrupt(fiber);
            const exit = yield* Fiber.await(fiber);
            if (!Exit.hasInterrupts(exit))
                return yield* Effect.fail("the call was not interrupted");
            const [after] = yield* db
                .query("RETURN 'still usable'")
                .pipe(Effect.mapError(fail("the next call failed")));
            return `the call was interrupted, and the next one answered ${String(after)}`;
        }),
    ],
];

/** The live query: WebSocket only, since the HTTP layer does not grant the capability. */
const live = (table: string): readonly [string, Check<Surreal | Capability.Live>] => [
    "live query",
    Effect.gen(function* () {
        const db = yield* Surreal;
        yield* db.query(`DEFINE TABLE IF NOT EXISTS ${table}`);
        const query = yield* db.live(new Table(table));
        const events = yield* Effect.forkChild(Stream.runCollect(Stream.take(query.events, 1)));
        yield* db.query(`CREATE ${table}:3 SET n = 3`);
        const [event] = yield* Fiber.join(events).pipe(
            Effect.timeoutOrElse({
                duration: Duration.seconds(5),
                orElse: () => Effect.fail("no event within five seconds"),
            }),
        );
        if (event?.action !== "CREATE") return yield* Effect.fail(`saw ${String(event?.action)}`);
        return `the CREATE of ${String(event.id)} reached the stream`;
    }).pipe(
        Effect.scoped,
        Effect.mapError((cause) =>
            typeof cause === "string" ? cause : fail("the live query failed")(cause),
        ),
    ),
];

/** Runs one transport's checks on a client of its own, then closes it and checks the close. */
const transport = <R>(
    name: "ws" | "http",
    layer: Layer.Layer<R, unknown>,
    checks: ReadonlyArray<readonly [string, Check<R>]>,
    report: (line: Line) => void,
) =>
    Effect.gen(function* () {
        let passed = true;
        const line = (check: string, ok: boolean, detail: string) => {
            passed &&= ok;
            report({ transport: name, check, passed: ok, detail });
        };
        const scope = yield* Scope.make();
        const built = yield* Effect.exit(Layer.buildWithScope(layer, scope));
        if (Exit.isFailure(built)) {
            line("connect", false, `the layer failed: ${String(built.cause)}`);
            return false;
        }
        for (const [check, run] of checks) {
            const exit = yield* Effect.exit(Effect.provideContext(run, built.value));
            if (Exit.isSuccess(exit)) line(check, true, exit.value);
            else {
                const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
                line(check, false, error ?? String(exit.cause));
            }
        }
        const closed = yield* Effect.exit(
            Scope.close(scope, Exit.void).pipe(Effect.timeout(Duration.seconds(5))),
        );
        line(
            "close",
            Exit.isSuccess(closed),
            Exit.isSuccess(closed) ? "the client closed within five seconds" : String(closed.cause),
        );
        return passed;
    });

/**
 * Runs every check over both transports, reporting each line as it is made, and answers whether
 * all passed. The tables have a name of their own for each run, so that runs do not meet.
 */
export const runChecks = async (
    addresses: Addresses,
    report: (line: Line) => void,
): Promise<boolean> => {
    const auth = Auth.provider(
        Effect.succeed({
            username: addresses.username,
            password: Redacted.make(addresses.password),
        }),
    );
    const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    const config = {
        namespace: Namespace("runtime"),
        database: Database(`run_${run}`),
        auth,
        requestTimeout: clientDeadline,
    };
    const program = Effect.gen(function* () {
        const ws = yield* transport(
            "ws",
            Surreal.layerWebSocket(addresses.ws, config),
            [...common("ws_item", config.database), live("ws_watched")],
            report,
        );
        const http = yield* transport(
            "http",
            Surreal.layerHttp(addresses.http, config),
            common("http_item", config.database),
            report,
        );
        return ws && http;
    });
    const effect = await Effect.runPromise(program);
    const promise = await facadeChecks(addresses, config.database, report);
    const promiseHttp = await facadeHttpChecks(addresses, config.database, report);
    return effect && promise && promiseHttp;
};

/** A line as text: `pass  ws    credentials: signed in as root`. */
export const format = (line: Line): string =>
    `${line.passed ? "pass" : "FAIL"}  ${line.transport.padEnd(13)}  ${line.check}: ${line.detail}`;
