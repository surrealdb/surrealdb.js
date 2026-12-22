/// <reference lib="esnext.disposable" />
import { expect } from "bun:test";
import { Database, Namespace, RecordId, Table } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { Redacted, Schedule, Schema } from "effect";
import { runId, server, stopAfterFile } from "../harness-host.ts";
import { startHookLimit } from "../limits.ts";
import { liveBindings, testOn } from "../server-version.ts";

stopAfterFile();

const catalog = Schema.Tuple([
    Schema.Struct({ lives: Schema.Record(Schema.String, Schema.String) }),
]);

testOn(liveBindings)(
    "scalar and fetched live registrations recover on a quiet table before its next write",
    async () => {
        const { ws } = await server();
        const sockets: WebSocket[] = [];
        const namespace = Namespace(`resumed_${runId}`);
        const auth = () => ({ username: "root", password: Redacted.make("root") });
        await using writer = await SurrealClient.connect(ws, { auth });
        await writer.query(
            `DEFINE NAMESPACE ${namespace}; USE NS ${namespace}; DEFINE DATABASE changes`,
        );
        const selection = { namespace, database: Database("changes") };
        await writer.use(selection);
        await writer.query(
            "DEFINE TABLE item SCHEMALESS; DEFINE TABLE link SCHEMALESS; CREATE link:one SET n = 1",
        );
        await using reader = await SurrealClient.connect(ws, {
            auth,
            ...selection,
            reconnect: Schedule.spaced("50 millis"),
            transport: {
                dial: (url, offer) => {
                    const socket = new WebSocket(url, [...offer]);
                    sockets.push(socket);
                    return socket;
                },
            },
        });
        const table = new Table("item");
        const ids = async () => {
            const [info] = await writer.query("INFO FOR TABLE item", undefined, {
                decoder: catalog,
            });
            return Object.keys(info.lives).sort();
        };
        const signal = AbortSignal.timeout(12000);
        await using scalar = await reader.live(table, {
            restart: true,
            select: { value: "n" },
            signal,
        });
        await using fetched = await reader.live(table, { restart: true, fetch: ["ref"], signal });
        const current = async () => (await Promise.all([scalar.id(), fetched.id()])).sort();
        const first = await current();
        expect(await ids()).toEqual(first);
        const values = scalar[Symbol.asyncIterator]();
        const links = fetched[Symbol.asyncIterator]();
        const check = async (n: number) => {
            const [plain, joined] = await Promise.all([values.next(), links.next()]);
            const action = n === 1 ? "CREATE" : "UPDATE";
            const id = new RecordId("item", "one");
            expect(plain).toMatchObject({ done: false, value: { action, id, value: n } });
            expect(joined).toMatchObject({
                done: false,
                value: { action, id, value: { ref: { id: new RecordId("link", "one"), n } } },
            });
        };
        // Write before either reader starts consuming its stream.
        await writer.query("CREATE item:one SET n = 1, ref = link:one");
        await check(1);
        const gaps = Promise.all([values.next(), links.next()]);
        sockets[0]?.close();
        expect(await gaps).toEqual([
            { done: false, value: { action: "GAP" } },
            { done: false, value: { action: "GAP" } },
        ]);
        const next = await current();
        expect(next.some((id) => first.includes(id))).toBe(false);
        expect(await ids()).toEqual(next);
        await writer.query("UPDATE link:one SET n = 2; UPDATE item:one SET n = 2");
        await check(2);
        await scalar.kill();
        expect(await ids()).toEqual([await fetched.id()]);
        await fetched.kill();
        expect(await ids()).toEqual([]);
        expect(sockets).toHaveLength(2);
    },
    startHookLimit + 15000,
);
