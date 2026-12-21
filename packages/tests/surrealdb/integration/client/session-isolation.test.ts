/// <reference lib="esnext.disposable" />
import { expect } from "bun:test";
import { Auth, Database, Namespace, Surreal } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { Effect, Redacted, Schedule } from "effect";
import { runId, server, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";
import { sessions, testOn } from "../server-version.ts";

stopAfterFile();

testOn(sessions)(
    "the default service and two sessions keep the same id separate across reconnect and close",
    async () => {
        const { ws } = await server();
        const root = () => ({ username: "root", password: Redacted.make("root") });
        const namespace = Namespace(`separate_${runId}`);
        const sockets: WebSocket[] = [];
        await using db = await SurrealClient.connect(ws, {
            auth: root,
            reconnect: Schedule.spaced("50 millis"),
            transport: {
                dial: (url, offer) => {
                    const socket = new WebSocket(url, [...offer]);
                    sockets.push(socket);
                    return socket;
                },
            },
        });
        await db.query(
            `DEFINE NAMESPACE ${namespace}; USE NS ${namespace}; DEFINE DATABASE one; DEFINE DATABASE two; DEFINE DATABASE three`,
        );
        for (const name of ["one", "two", "three"]) {
            await db.use({ namespace, database: Database(name) });
            await db.query(
                "DEFINE TABLE marker SCHEMALESS; CREATE marker:one SET name = session::db()",
            );
        }
        await db.use({ namespace, database: Database("one") });
        await using other = await db.newSession({
            namespace,
            database: Database("two"),
            auth: root,
        });
        const read = "SELECT VALUE name FROM marker:one";
        const program = Effect.flatMap(Surreal, (service) => service.query(read));
        const check = async (name: string) => {
            expect(
                await Promise.all([
                    db.query(read),
                    other.runEffect(program),
                    db.runEffect(program),
                    other.query(read),
                ]),
            ).toEqual([[["one"]], [[name]], [["one"]], [[name]]]);
        };
        await check("two");
        await other.use({ database: Database("three") });
        await check("three");
        for await (const status of db.statusChanges({ timeout: 10000 })) {
            if (status !== "connected") continue;
            if (sockets.length > 1) break;
            sockets[0]?.close();
        }
        expect(sockets.length).toBeGreaterThan(1);
        await check("three");
        const controller = new AbortController();
        const reason = new Error("stop");
        let calls = 0;
        const done = Promise.withResolvers<void>();
        const stopped = other.withTransaction(
            async (tx, signal) => {
                calls++;
                await tx.query("UPDATE marker:one SET name = 'interrupted'");
                signal.addEventListener("abort", () => done.resolve(), { once: true });
                controller.abort(reason);
                await done.promise;
            },
            { signal: controller.signal, retryConflicts: Schedule.recurs(1) },
        );
        await expect(stopped).rejects.toBe(reason);
        await done.promise;
        expect(calls).toBe(1);
        await check("three");
        const inner = await db.runEffect(
            Effect.scoped(
                Effect.gen(function* () {
                    const service = yield* Surreal;
                    const scoped = yield* service.newSession({
                        namespace,
                        database: Database("two"),
                        auth: Auth.provider(Effect.succeed(root())),
                    });
                    const rows = yield* Effect.all(
                        [program, program.pipe(Surreal.withSession(scoped)), program],
                        { concurrency: "unbounded" },
                    );
                    return { rows, closed: scoped.closed };
                }),
            ),
        );
        expect(await db.runEffect(inner.closed)).toBe(true);
        expect(inner.rows).toEqual([[["one"]], [["two"]], [["one"]]]);
        await other.close();
        await expect(other.runEffect(program)).rejects.toMatchObject({
            _tag: "SurrealUsageError",
            reason: "session-closed",
        });
        expect(await db.query(read)).toEqual([["one"]]);
    },
    startHookLimit + 15_000,
);
