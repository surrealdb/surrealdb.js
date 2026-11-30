/**
 * A namespace and database given to `connect` are selected before the client signs in, as 2.2.2
 * selected them (`#restoreSession`: `use`, then the variables, then authentication). Whether the
 * server then creates them is the server's: SurrealDB 2.2.7 and 3.0.0 do, and from 3.1.0 a
 * session that selected them unauthenticated finds the namespace missing. 2.2.2's own source,
 * run against SurrealDB 2.2.7, 3.0.0, 3.1.0, 3.2.0, 3.3.4, 4.0.0 and the nightly build, behaved
 * as 3.0 does on each. Decision 8: server support does not change in the port, so 3.0 keeps the
 * order. An explicit `use()` once signed in creates them, on every server.
 *
 * Needs the `surreal` binary. Run from `packages/tests/surrealdb`:
 * `bun test ./integration/client/connect-selection.test.ts`.
 */
/// <reference lib="esnext.disposable" />
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import { Database, Namespace, SurrealNotFoundError, type WebSocketUrl } from "surrealdb";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { reason } from "../../unit/promise/support.ts";
import { startHookLimit } from "../limits.ts";
import { serverBefore } from "../server-version.ts";
import { type Server, start } from "./server.ts";

let server: Server;
beforeAll(async () => {
    server = await start();
}, startHookLimit);
afterAll(async () => {
    await server.stop();
});

const root = () => ({ username: "root", password: Redacted.make("root") });
/** A write, which needs the namespace and database to exist, then where it was made. */
const statement = "CREATE thing:1 RETURN NONE; RETURN [session::ns(), session::db()];";

describe("a namespace and database given to connect, as 2.2.2 selected them", () => {
    test("before 3.1.0 the server creates them; from 3.1.0 they must exist, as with 2.2.2", async () => {
        const url: WebSocketUrl = `ws://127.0.0.1:${server.port}/rpc`;
        await using db = await Facade.SurrealClient.connect(url, {
            namespace: Namespace("selectedonconnect"),
            database: Database("fresh"),
            auth: root,
        });
        if (serverBefore("3.1.0")) {
            expect(await db.query(statement)).toEqual([[], ["selectedonconnect", "fresh"]]);
        } else {
            const refused = await reason(db.query(statement));
            expect(refused).toBeInstanceOf(SurrealNotFoundError);
        }
    });

    test("an explicit use() once signed in creates them", async () => {
        const url: WebSocketUrl = `ws://127.0.0.1:${server.port}/rpc`;
        await using db = await Facade.SurrealClient.connect(url, { auth: root });
        await db.use({ namespace: Namespace("selectedbyuse"), database: Database("fresh") });
        expect(await db.query(statement)).toEqual([[], ["selectedbyuse", "fresh"]]);
    });
});
