/**
 * Ported from `packages/tests/surrealdb/integration/trace.test.ts` of 2.2.2: SurrealDB 4.0's
 * `trace` option of `query`, against a real server, as `queryTraced`, over WebSocket and HTTP.
 * Gated before 4.0.0, where the server refuses the option; there `queryTraced` fails with
 * `SurrealUnsupportedFeatureError` and sends nothing (`unit/client/trace.test.ts`).
 *
 * 2.2.2's case of a trace on a stream's frames is `queryStream`'s `trace`, over WebSocket, the
 * transport that streams. Its case of a kind that does not exist is a type: `kinds` and `trace`
 * take only a `TraceKind` (`typecheck/client/answers.ts`: `badKind`, `streamBadKind`), and the
 * run-time refusal is not needed.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `SURREAL_EXECUTABLE_PATH=<a 4.0 binary> bun test ./integration/client/trace.test.ts`.
 */
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { RecordId } from "@surrealdb/sqon";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { Auth, Database, dedupeTrace, Namespace, Surreal } from "../../../../sdk/src/index.ts";
import { startHookLimit } from "../limits.ts";
import { type ServerGate, testOn } from "../server-version.ts";
import { type Server, start } from "./server.ts";

const traced: ServerGate = {
    from: "4.0.0",
    reason: "the server refuses the trace option of query",
};
const test = testOn(traced);

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = { username: "root", password: Redacted.make("root") } as const;

const SEED = `
    CREATE person:tobie SET name = "Tobie";
    CREATE tag:rust, tag:db;
    CREATE post:1 SET title = "One", author = person:tobie;
    CREATE post:2 SET title = "Two", author = person:tobie;
    RELATE post:1->tagged:a->tag:rust;
    RELATE post:1->tagged:b->tag:db;
    RELATE post:2->tagged:c->tag:rust;
`;

const QUERY = "SELECT title, author.name, ->tagged->tag AS tags FROM post ORDER BY id";

let database = 0;

/** Runs `body` on a client of a fresh database, seeded, over `transport`. */
const seeded = <A, E>(
    transport: "ws" | "http",
    body: (db: Surreal["Service"]) => Effect.Effect<A, E>,
) => {
    database += 1;
    const config = {
        namespace: Namespace("trace"),
        database: Database(`trace${database}`),
        auth: Auth.provider(Effect.succeed(root)),
    };
    const layer =
        transport === "ws"
            ? Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config)
            : Surreal.layerHttp(`http://127.0.0.1:${server.port}/rpc`, config);
    return Effect.runPromise(
        Effect.scoped(
            Effect.provide(
                Effect.flatMap(Effect.service(Surreal), (db) =>
                    Effect.andThen(
                        // A 3.x server needs the namespace and the database defined.
                        db.query(
                            `DEFINE NAMESPACE IF NOT EXISTS trace; USE NS trace; DEFINE DATABASE IF NOT EXISTS trace${database}; USE DB trace${database}; ${SEED}`,
                        ),
                        body(db),
                    ),
                ),
                layer,
            ),
        ),
    );
};

describe.each(["ws", "http"] as const)("query trace against the server, over %s", (transport) => {
    test("a statement reports the edges and links its result read through", async () => {
        const [answer] = await seeded(transport, (db) =>
            db.queryTraced(QUERY, { kinds: ["relations", "links"] }),
        );
        expect(answer?.ok).toBe(true);
        const trace = dedupeTrace(answer?.trace ?? {});
        const relations = (trace.relations ?? [])
            .map((relation) => `${relation.in}>${relation.edge}>${relation.out}`)
            .sort();
        expect(relations).toEqual([
            "post:1>tagged:a>tag:rust",
            "post:1>tagged:b>tag:db",
            "post:2>tagged:c>tag:rust",
        ]);
        expect(
            trace.links?.map((link) => [String(link.record), link.field, String(link.target)]),
        ).toEqual(expect.arrayContaining([["post:1", "author", "person:tobie"]]));
    });

    test("a query which asks for none gets none", async () => {
        const [answer] = await seeded(transport, (db) => db.queryAnswers(QUERY));
        expect(answer?.ok).toBe(true);
        expect(answer).not.toHaveProperty("trace");
    });

    test("is sent with the call, beside the variables the session adds, and read from the answer", async () => {
        const [answer] = await seeded(transport, (db) =>
            Effect.andThen(
                db.set("title", "One"),
                db.queryTraced(
                    "SELECT title, ->tagged->tag AS tags FROM post WHERE title = $title",
                    { kinds: ["relations"] },
                ),
            ),
        );
        expect(answer?.ok).toBe(true);
        expect(answer?.ok === true && answer.value).toHaveLength(1);
        const relations = dedupeTrace(answer?.trace ?? {})
            .relations?.map((relation) => `${relation.in}>${relation.edge}>${relation.out}`)
            .sort();
        expect(relations).toEqual(["post:1>tagged:a>tag:rust", "post:1>tagged:b>tag:db"]);
    });

    test("record ids in a trace are record ids", async () => {
        const [answer] = await seeded(transport, (db) =>
            db.queryTraced(QUERY, { kinds: ["relations"] }),
        );
        expect(answer?.trace?.relations?.[0]?.edge).toBeInstanceOf(RecordId);
    });
});

describe("query trace on a stream against the server", () => {
    test("the stream carries it on its frames, and the statement's variables on done", async () => {
        database += 1;
        const config = {
            namespace: Namespace("trace"),
            database: Database(`trace${database}`),
            auth: Auth.provider(Effect.succeed(root)),
        };
        const chunks = await Effect.runPromise(
            Effect.scoped(
                Effect.provide(
                    Effect.flatMap(Effect.service(Surreal), (db) =>
                        Effect.andThen(
                            db.query(
                                `DEFINE NAMESPACE IF NOT EXISTS trace; USE NS trace; DEFINE DATABASE IF NOT EXISTS trace${database}; USE DB trace${database}; ${SEED}`,
                            ),
                            Stream.runCollect(
                                db.queryStream(`LET $x = 1; ${QUERY}`, {
                                    trace: ["relations", "variables"],
                                }),
                            ),
                        ),
                    ),
                    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config),
                ),
            ),
        );
        const seen: { relations: number; variables: unknown; rows: number } = {
            relations: 0,
            variables: undefined,
            rows: 0,
        };
        for (const chunk of chunks) {
            if (chunk.kind === "failed") continue;
            // As 2.2.2 counted its value frames: the two posts, and the `LET`'s one value.
            if (chunk.kind === "rows") seen.rows += chunk.rows.length;
            if (chunk.kind === "single") seen.rows += 1;
            seen.relations += chunk.trace?.relations?.length ?? 0;
            if (chunk.trace?.variables) seen.variables = chunk.trace.variables;
        }
        expect(seen.rows).toBe(3);
        expect(seen.relations).toBeGreaterThanOrEqual(3);
        expect(seen.variables).toEqual({ x: 1 });
    });

    test("each statement carries what its frames reported once it is final", async () => {
        database += 1;
        const config = {
            namespace: Namespace("trace"),
            database: Database(`trace${database}`),
            auth: Auth.provider(Effect.succeed(root)),
        };
        const statements = await Effect.runPromise(
            Effect.scoped(
                Effect.provide(
                    Effect.flatMap(Effect.service(Surreal), (db) =>
                        Effect.andThen(
                            db.query(
                                `DEFINE NAMESPACE IF NOT EXISTS trace; USE NS trace; DEFINE DATABASE IF NOT EXISTS trace${database}; USE DB trace${database}; ${SEED}`,
                            ),
                            Stream.runCollect(db.queryStatements(QUERY, { trace: ["relations"] })),
                        ),
                    ),
                    Surreal.layerWebSocket(`ws://127.0.0.1:${server.port}/rpc`, config),
                ),
            ),
        );
        expect(statements).toHaveLength(1);
        const relations = dedupeTrace(statements[0]?.trace ?? {})
            .relations?.map((relation) => `${relation.in}>${relation.edge}>${relation.out}`)
            .sort();
        expect(relations).toEqual([
            "post:1>tagged:a>tag:rust",
            "post:1>tagged:b>tag:db",
            "post:2>tagged:c>tag:rust",
        ]);
    });
});
