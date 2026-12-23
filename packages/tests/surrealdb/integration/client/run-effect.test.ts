/**
 * `runEffect` of the Promise facade against a real server over WebSocket and on the Node engine:
 * a library whose core is Effect runs its programs on the client or the session its caller gave
 * it. A program given to a session reaches that session's namespace and database, one given to
 * the client reaches the client's, and each settles as the facade's own calls do: a typed
 * failure rejects with the core's instance and a `timeout` abandons it.
 *
 * Needs the `surreal` binary and the built `@surrealdb/node`. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/run-effect.test.ts`.
 */
/// <reference lib="esnext.disposable" />
import { beforeAll, describe } from "bun:test";
import type { WebSocketUrl } from "@surrealdb/effect";
import { Redacted } from "effect";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { type Server, server as start, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";
import { sessions, testOn } from "../server-version.ts";
import { exercise, prepare } from "./run-effect-cases.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
stopAfterFile();

const root = () => ({ username: "root", password: Redacted.make("root") });

describe("runEffect on a client and on a session, against SurrealDB", () => {
    // A second session over WebSocket needs the server's own sessions, from SurrealDB 3.0.0.
    testOn(sessions)(
        "on ws: each program reaches its own session, and settles as a call does",
        async () => {
            const url: WebSocketUrl = server.ws;
            await using db = await Facade.SurrealClient.connect(url, { auth: root });
            await prepare(db);
            await using session = await db.newSession({ auth: root });
            await exercise(db, session);
        },
    );
});
