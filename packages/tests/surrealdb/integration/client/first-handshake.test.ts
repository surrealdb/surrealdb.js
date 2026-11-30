/**
 * The first socket's handshake is no restore (decision 24). A client that starts with nothing to
 * select or sign in starts in the same turn its transport is ready, and its reader of restore
 * reports subscribes there; the transport now tells its first readiness only after it published
 * that handshake's report, so the reader never sees it. Before, a client connected with no `auth`
 * kept that report in `restored` and logged "a session was restored unauthenticated after a
 * reconnect", with no reconnect, before a `signin` right after `connect`.
 *
 * Under the test clock and a scripted socket the reader subscribed too late to see the report
 * either way, so this runs against a real server. Needs the `surreal` binary. Run from
 * `packages/tests/surrealdb`: `bun test ./integration/client/first-handshake.test.ts`.
 */
/// <reference lib="esnext.disposable" />
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import type { WebSocketUrl } from "surrealdb";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { startHookLimit } from "../limits.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

describe("decision 24: the first handshake is no restore", () => {
    test("a client connected with no auth, then signed in, has no restore to report", async () => {
        const url: WebSocketUrl = `ws://127.0.0.1:${server.port}/rpc`;
        await using db = await Facade.SurrealClient.connect(url);
        expect(await db.restored()).toEqual([]);
        await db.signin({ username: "root", password: Redacted.make("root") });
        expect(await db.query("RETURN 1")).toEqual([1]);
        expect(await db.restored()).toEqual([]);
    });
});
