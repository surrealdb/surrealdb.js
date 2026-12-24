/**
 * `supports(feature)` (2.2.2's `isFeatureSupported`): the version gates of 2.2.2's
 * `utils/features.ts`, as a connection reports them for the version its server announced.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { type ServerFeature, Surreal, serverFeatures } from "../../../../sdk/src/index.ts";
import { connect } from "../../../../sdk/src/transport/WebSocket.ts";
import { run } from "../transport/clock.ts";
import { fakeServer } from "../transport/fake-server.ts";

const url = "ws://127.0.0.1:8000/rpc";

/** What a connection says it supports, by feature, for a server of this version. */
const supported = (version: string) => {
    const server = fakeServer({ version });
    return run(
        Effect.gen(function* () {
            const connection = yield* connect(url, {
                dial: server.dial,
                reconnect: Schedule.recurs(0),
            });
            return Object.fromEntries(
                serverFeatures.map((feature: ServerFeature) => [
                    feature,
                    connection.supports(feature),
                ]),
            );
        }),
    );
};

describe("supports, by the version gates of 2.2.2", () => {
    test("each feature is supported from its version, and surreal-ml only before 4.0", async () => {
        // Verify the service forwards the transport's gates, including a negative answer.
        const server = fakeServer({ version: "surrealdb-3.3.0" });
        const service = await run(
            Effect.provide(
                Effect.gen(function* () {
                    const db = yield* Surreal;
                    return [db.supports("query-streaming"), db.supports("query-trace")];
                }),
                Surreal.layerWebSocket(url, {
                    transport: { dial: server.dial },
                    reconnect: Schedule.recurs(0),
                }),
            ),
        );
        expect(service).toEqual([true, false]);
        expect(await supported("surrealdb-2.3.0")).toEqual({
            sessions: false,
            api: false,
            "refresh-tokens": false,
            transactions: false,
            "surreal-ml": true,
            "query-streaming": false,
            "sql-dialects": false,
            "query-trace": false,
            "import-failures": false,
        });
        expect(await supported("surrealdb-3.2.0")).toEqual({
            sessions: true,
            api: true,
            "refresh-tokens": true,
            transactions: true,
            "surreal-ml": true,
            "query-streaming": false,
            "sql-dialects": false,
            "query-trace": false,
            "import-failures": true,
        });
        // The last version before 4.0 streams queries, and has neither dialects nor a trace.
        expect(await supported("surrealdb-3.9.9")).toEqual({
            sessions: true,
            api: true,
            "refresh-tokens": true,
            transactions: true,
            "surreal-ml": true,
            "query-streaming": true,
            "sql-dialects": false,
            "query-trace": false,
            "import-failures": true,
        });
        expect(await supported("surrealdb-3.3.0")).toEqual(await supported("surrealdb-3.9.9"));
        expect(await supported("surrealdb-4.0.0")).toEqual({
            sessions: true,
            api: true,
            "refresh-tokens": true,
            transactions: true,
            "surreal-ml": false,
            "query-streaming": true,
            "sql-dialects": true,
            "query-trace": true,
            "import-failures": true,
        });
        expect(await supported("surrealdb-3.1.0")).toMatchObject({ "import-failures": true });
        expect(await supported("surrealdb-3.0.0")).toMatchObject({ "import-failures": false });
    });
});
