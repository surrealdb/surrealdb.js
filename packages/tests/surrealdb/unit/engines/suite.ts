/**
 * What every embedded engine's layer must do, against a real engine in memory. Each engine's test
 * file runs this suite on its layers. No server and no network: the engine is the database.
 */
import { describe, expect, test } from "bun:test";
import {
    Capability,
    type LiveQueryId,
    RecordId,
    SurrealTransport,
    SurrealUsageError,
    SurrealValidationError,
    type Transport,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

type EngineLayer = Transport.EngineTransportLayer;

/** Runs a program against a fresh engine, which is closed when the program ends. */
export const against = <A, E>(
    layer: EngineLayer,
    program: Effect.Effect<A, E, Layer.Success<EngineLayer>>,
): Promise<A> => Effect.runPromise(Effect.scoped(Effect.provide(program, layer)));

const useMain = Effect.flatMap(SurrealTransport, (transport) =>
    transport.request({ method: "use", params: ["main", "main"] }),
);

const query = (text: string, extra: Partial<Transport.Call> = {}) =>
    Effect.flatMap(SurrealTransport, (transport) =>
        transport.request({ method: "query", params: [text], ...extra }),
    );

/** The value of the statement at `index` of a query's answer. */
const resultOf = (answer: unknown, index: number): unknown => {
    if (!Array.isArray(answer)) return undefined;
    const statement: unknown = answer[index];
    return typeof statement === "object" && statement !== null && "result" in statement
        ? statement.result
        : undefined;
};

/**
 * The suite of one engine's layer. `withoutDefaults` is the same layer given the engine's own
 * option `defaults: false`, so the suite shows that an engine's options reach the engine.
 */
export const engineSuite = (
    name: string,
    make: () => EngineLayer,
    withoutDefaults: () => EngineLayer,
) =>
    describe(`${name}, in memory`, () => {
        test("passes the engine's own options to the engine", async () => {
            const namespacesOf = (layer: EngineLayer) =>
                against(
                    layer,
                    Effect.map(query("INFO FOR ROOT"), (answer) => {
                        const info = resultOf(answer, 0);
                        return typeof info === "object" && info !== null && "namespaces" in info
                            ? Object.keys(Object(info.namespaces))
                            : undefined;
                    }),
                );
            // By default a new store has the namespace `main`; with `defaults: false`, none.
            expect(await namespacesOf(make())).toEqual(["main"]);
            expect(await namespacesOf(withoutDefaults())).toEqual([]);
        });

        test("imports and exports through the engine's own functions, under Capability.Transfer", async () => {
            const exported = await against(
                make(),
                Effect.gen(function* () {
                    yield* useMain;
                    const transfer = yield* Capability.Transfer;
                    if (transfer.via.kind !== "engine") return "";
                    const request = { recheck: () => undefined, timeout: "10 seconds" } as const;
                    yield* transfer.via.import(
                        "OPTION IMPORT;\nCREATE moved:1 SET n = 1;",
                        request,
                    );
                    const answer = yield* query("SELECT VALUE n FROM moved");
                    expect(resultOf(answer, 0)).toEqual([1]);
                    return yield* transfer.via.export(new Uint8Array([0xa0]), request);
                }),
            );
            expect(exported).toContain("moved");
        });

        test("answers a call with the engine's value, in the core's value classes", async () => {
            const answer = await against(
                make(),
                Effect.gen(function* () {
                    yield* useMain;
                    return yield* query("CREATE ONLY t:1 SET n = 1 RETURN id");
                }),
            );
            const created = resultOf(answer, 0);
            expect(created).toMatchObject({ id: expect.any(RecordId) });
        });

        test("a refusal is the server's error, as the core's class", async () => {
            const exit = await against(
                make(),
                Effect.exit(Effect.andThen(useMain, query("SELEC 1"))),
            );
            const error = Exit.findErrorOption(exit);
            expect(error._tag === "Some" && error.value instanceof SurrealValidationError).toBe(
                true,
            );
        });

        test("the transport says it is connected, and what the engine's version allows", async () => {
            const result = await against(
                make(),
                Effect.gen(function* () {
                    const transport = yield* SurrealTransport;
                    return {
                        status: yield* transport.status.current,
                        streaming: transport.supports("query-streaming"),
                        version: yield* transport.request({ method: "version", params: [] }),
                    };
                }),
            );
            expect(result.status).toBe("connected");
            expect(result.streaming).toBe(true);
            expect(String(result.version)).toMatch(/^surrealdb-\d+\.\d+\.\d+/);
        });

        test("sessions keep their own variables", async () => {
            const result = await against(
                make(),
                Effect.gen(function* () {
                    const sessions = yield* Capability.Sessions;
                    const transport = yield* SurrealTransport;
                    const one = yield* sessions.attach;
                    const two = yield* sessions.attach;
                    for (const session of [one, two]) {
                        yield* transport.request({
                            method: "use",
                            params: ["main", "main"],
                            session,
                        });
                    }
                    yield* transport.request({
                        method: "let",
                        params: ["who", "one"],
                        session: one,
                    });
                    const seenByOne = yield* query("RETURN $who", { session: one });
                    const seenByTwo = yield* query("RETURN $who", { session: two });
                    yield* sessions.detach(two);
                    return { seenByOne: resultOf(seenByOne, 0), seenByTwo: resultOf(seenByTwo, 0) };
                }),
            );
            expect(result.seenByOne).toBe("one");
            expect(result.seenByTwo).toBeUndefined();
        });

        test("a cancelled transaction leaves nothing, a committed one stays", async () => {
            const result = await against(
                make(),
                Effect.gen(function* () {
                    const sessions = yield* Capability.Sessions;
                    const transactions = yield* Capability.Transactions;
                    const transport = yield* SurrealTransport;
                    const session = yield* sessions.attach;
                    yield* transport.request({ method: "use", params: ["main", "main"], session });
                    yield* query("DEFINE TABLE t", { session });
                    const cancelled = yield* transactions.begin(session);
                    yield* query("CREATE t:gone", { session, transaction: cancelled });
                    yield* transactions.cancel(cancelled, session);
                    const committed = yield* transactions.begin(session);
                    yield* query("CREATE t:kept", { session, transaction: committed });
                    yield* transactions.commit(committed, session);
                    return resultOf(yield* query("SELECT VALUE id FROM t", { session }), 0);
                }),
            );
            expect(result).toEqual([new RecordId("t", "kept")]);
        });

        test("a streamed query delivers its rows as chunks, then the end of its statement", async () => {
            const chunks = await against(
                make(),
                Effect.gen(function* () {
                    yield* useMain;
                    const streaming = yield* Capability.Streaming;
                    return yield* Stream.runCollect(
                        streaming.stream({ method: "query", params: ["SELECT * FROM [1, 2, 3]"] }),
                    );
                }),
            );
            const all = Array.from(chunks);
            expect(all.flatMap((chunk) => (chunk.kind === "rows" ? chunk.rows : []))).toEqual([
                1, 2, 3,
            ]);
            expect(all.at(-1)).toMatchObject({ kind: "finished", statement: 0 });
        });

        test("a streamed query abandoned after its first frame lets the engine go on", async () => {
            const after = await against(
                make(),
                Effect.gen(function* () {
                    yield* useMain;
                    const streaming = yield* Capability.Streaming;
                    const first = yield* Stream.runCollect(
                        Stream.take(
                            streaming.stream({
                                method: "query_stream",
                                params: ["SELECT * FROM array::range(0, 100000)"],
                            }),
                            1,
                        ),
                    );
                    expect(first).toHaveLength(1);
                    return resultOf(yield* query("RETURN 1"), 0);
                }),
            );
            expect(after).toBe(1);
        });

        test("a live query's notifications reach its reader", async () => {
            const notifications = await against(
                make(),
                Effect.gen(function* () {
                    yield* useMain;
                    yield* query("DEFINE TABLE person");
                    const live = yield* Capability.Live;
                    const id = resultOf(yield* query("LIVE SELECT * FROM person"), 0);
                    yield* query(
                        "CREATE person:one SET name = 'one'; UPDATE person:one SET name = 'two'",
                    );
                    // type assertion: the id is the answer of the `LIVE SELECT` above, as `liveOf` takes it.
                    const liveId = String(id) as LiveQueryId;
                    return yield* Stream.runCollect(Stream.take(live.notifications(liveId), 2));
                }),
            );
            expect(notifications.map((notification) => notification.action)).toEqual([
                "CREATE",
                "UPDATE",
            ]);
            expect(notifications[0]?.record).toEqual(new RecordId("person", "one"));
            expect(notifications[1]?.value).toMatchObject({ name: "two" });
        });

        test("each layer has its own connection, and every capability names it", async () => {
            const result = await against(
                make(),
                Effect.gen(function* () {
                    const transport = yield* SurrealTransport;
                    const granted = [
                        yield* Capability.Live,
                        yield* Capability.Sessions,
                        yield* Capability.Transactions,
                        yield* Capability.Streaming,
                    ];
                    const other = yield* Effect.provide(SurrealTransport, make());
                    return {
                        same: granted.every(
                            (capability) => capability.connection === transport.connection,
                        ),
                        names: granted.map((capability) => capability.capability),
                        distinct: other.connection !== transport.connection,
                    };
                }),
            );
            expect(result.same).toBe(true);
            expect(result.names).toEqual(["live", "sessions", "transactions", "streaming"]);
            expect(result.distinct).toBe(true);
        });

        test("what the engine answers after a call's deadline is undone, once (ruling 17)", async () => {
            const result = await against(
                make(),
                Effect.gen(function* () {
                    yield* useMain;
                    // The engine answers after the deadline: what its answer made is undone by the
                    // call the caller's own compensation gives, as a late live registration is killed.
                    const late = yield* Effect.exit(
                        query("SLEEP 300ms; CREATE late:1; RETURN 1", {
                            timeout: "30 millis",
                            compensate: () => ({
                                method: "query",
                                params: ["DELETE late:1; CREATE undone:1"],
                            }),
                        }),
                    );
                    // Waits for the undoing call to have run, however loaded the machine: it
                    // leaves `undone:1`. Without it, nothing does, and the wait gives up.
                    let undone: unknown = [];
                    for (let tries = 0; tries < 200; tries++) {
                        undone = resultOf(yield* query("SELECT VALUE id FROM undone"), 0);
                        if (Array.isArray(undone) && undone.length > 0) break;
                        yield* Effect.sleep("25 millis");
                    }
                    const stored = yield* query("SELECT VALUE id FROM late");
                    return { late, undone, stored };
                }),
            );
            expect(Exit.isFailure(result.late)).toBe(true);
            expect(result.undone).toHaveLength(1);
            expect(resultOf(result.stored, 0)).toEqual([]);
        }, 15_000);

        test("a call, a `begin` and a stream whose check refuses are not run, and store nothing", async () => {
            const refused = new SurrealUsageError({ reason: "session-closed" });
            const tagOf = (exit: Exit.Exit<unknown, unknown>) => {
                const found = Exit.findErrorOption(exit);
                return found._tag === "Some" ? found.value : undefined;
            };
            const result = await against(
                make(),
                Effect.gen(function* () {
                    yield* useMain;
                    yield* query("DEFINE TABLE checked");
                    const transport = yield* SurrealTransport;
                    const transactions = yield* Capability.Transactions;
                    const streaming = yield* Capability.Streaming;
                    const call = yield* Effect.exit(
                        transport.request({
                            method: "query",
                            params: ["CREATE checked:1"],
                            recheck: () => refused,
                        }),
                    );
                    const begun = yield* Effect.exit(
                        transactions.begin(undefined, { recheck: () => refused }),
                    );
                    const streamed = yield* Effect.exit(
                        Stream.runDrain(
                            streaming.stream({
                                method: "query",
                                params: ["CREATE checked:2"],
                                recheck: () => refused,
                            }),
                        ),
                    );
                    const stored = yield* query("SELECT VALUE id FROM checked");
                    return { call, begun, streamed, stored };
                }),
            );
            expect(tagOf(result.call)).toBe(refused);
            expect(tagOf(result.begun)).toBe(refused);
            expect(tagOf(result.streamed)).toBe(refused);
            expect(resultOf(result.stored, 0)).toEqual([]);
        });
    });
