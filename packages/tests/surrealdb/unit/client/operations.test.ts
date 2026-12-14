/**
 * Run-time tests of the record operations, `query`, `queryRows` and `execute`, over a scripted
 * transport. What the types prove (each operation's answer, error union and requirements) is in
 * `typecheck/client/surface.ts`; these cover what a type cannot:
 *
 * - the SurrealQL each operation sends, every value a binding and never text (`server-answers`);
 * - a route's `admit` runs before anything is sent, so a closed session sends nothing;
 * - a capability of another connection is refused before anything is sent (`other-connection`);
 * - a decoder in the options is used even when the compiler did not see it (`hidden-decoder`);
 * - an answer that is not a query's is a protocol error (`wire-read`).
 */
import { describe, expect, test } from "bun:test";
import { DateTime, Duration, RecordId, Table } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { surql } from "../../../../sdk/src/BoundQuery.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import { SurrealQueryError, SurrealUsageError } from "../../../../sdk/src/errors.ts";
import { queryable, runOn } from "../../../../sdk/src/Query.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import { type Call, connection } from "../../../../sdk/src/transport/Transport.ts";
import { ok, scripted } from "./scripted.ts";
import { runUntyped } from "./untyped.ts";

const routeOn = (transport: Route["transport"], admit: Route["admit"] = Effect.void): Route => ({
    transport,
    session: undefined,
    transaction: undefined,
    admit,
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseExit(effect);

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

/** The text and the bindings of a `query` call. */
const sent = (call: Call | undefined) => {
    expect(call?.method).toBe("query");
    const [text, bindings] = call?.params ?? [];
    return { text, bindings };
};

const ada = new RecordId("person", "ada");
const person = new Table("person");

describe("the SurrealQL of each operation", () => {
    test("select reads one record with ONLY, and a table without it", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        await Effect.runPromise(db.select(ada));
        await Effect.runPromise(db.select(person));
        expect(sent(calls[0])).toEqual({
            text: "SELECT * FROM ONLY $bind__0",
            bindings: { bind__0: ada },
        });
        expect(sent(calls[1])).toEqual({
            text: "SELECT * FROM $bind__0",
            bindings: { bind__0: person },
        });
    });

    test("create, upsert and update send their content as a binding", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        const content = { name: "Ada" };
        await Effect.runPromise(db.create(ada, { content }));
        await Effect.runPromise(db.upsert(ada, { content }));
        await Effect.runPromise(db.update(person, { content }));
        await Effect.runPromise(db.create(person));
        expect(calls.map((call) => sent(call).text)).toEqual([
            "CREATE ONLY $bind__0 CONTENT $bind__1",
            "UPSERT ONLY $bind__0 CONTENT $bind__1",
            "UPDATE $bind__0 CONTENT $bind__1",
            "CREATE $bind__0",
        ]);
        expect(sent(calls[0]).bindings).toEqual({ bind__0: ada, bind__1: content });
        expect(sent(calls[1]).bindings).toEqual({ bind__0: ada, bind__1: content });
        expect(sent(calls[2]).bindings).toEqual({ bind__0: person, bind__1: content });
    });

    test("insert, delete and relate", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        const bob = new RecordId("person", "bob");
        await Effect.runPromise(db.insert(person, { content: [{ name: "Ada" }] }));
        await Effect.runPromise(db.delete(ada));
        await Effect.runPromise(db.relate(ada, new Table("knows"), bob));
        await Effect.runPromise(db.relate(ada, new Table("knows"), bob, { content: { since: 1 } }));
        expect(calls.map((call) => sent(call).text)).toEqual([
            "INSERT INTO $bind__0 $bind__1",
            // What was deleted, as 2.2.2's `delete` answered.
            "DELETE ONLY $bind__0 RETURN BEFORE",
            "RELATE ONLY $bind__0->$bind__1->$bind__2",
            "RELATE ONLY $bind__0->$bind__1->$bind__2 CONTENT $bind__3",
        ]);
        expect(sent(calls[0]).bindings).toEqual({ bind__0: person, bind__1: [{ name: "Ada" }] });
    });

    test("relate with a list on either side makes many edges: no ONLY, each list bound whole (ruling 11)", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        const bob = new RecordId("person", "bob");
        await Effect.runPromise(db.relate([ada, bob], new Table("knows"), [bob]));
        await Effect.runPromise(
            db.relate(ada, new Table("knows"), [bob], { content: { since: 1 } }),
        );
        expect(sent(calls[0])).toEqual({
            text: "RELATE $bind__0->$bind__1->$bind__2",
            bindings: { bind__0: [ada, bob], bind__1: new Table("knows"), bind__2: [bob] },
        });
        expect(sent(calls[1]).text).toBe("RELATE $bind__0->$bind__1->$bind__2 CONTENT $bind__3");
    });

    test("delete answers what it deleted unless another output is asked for", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        await Effect.runPromise(db.delete(person));
        await Effect.runPromise(db.delete(person, { output: "none" }));
        expect(calls.map((call) => sent(call).text)).toEqual([
            "DELETE $bind__0 RETURN BEFORE",
            "DELETE $bind__0 RETURN NONE",
        ]);
    });

    test("run with a functionVersion calls that version, as 2.2.2's run(name, version, args), after checking it", async () => {
        const { transport, calls } = scripted();
        const invoke = runOn(routeOn(transport));
        await Effect.runPromise(invoke("ml::model", [1], { functionVersion: "1.0.2" }));
        expect(calls[0]).toMatchObject({ method: "run", params: ["ml::model", "1.0.2", [1]] });
        const refused = errorOf(
            await run(invoke("ml::model", [1], { functionVersion: "1>(); REMOVE NS app; x<1" })),
        );
        expect(refused).toMatchObject({
            _tag: "SurrealEncodeError",
            path: "version",
            cause: { reason: "invalid-function-version" },
        });
        expect(calls).toHaveLength(1);
    });

    test("run names the function as text, after checking it, and binds every argument", async () => {
        const { transport, calls } = scripted();
        const invoke = runOn(routeOn(transport));
        await Effect.runPromise(invoke("fn::add", [1, 2]));
        await Effect.runPromise(invoke("time::now"));
        expect(calls[0]).toMatchObject({ method: "run", params: ["fn::add", null, [1, 2]] });
        expect(calls[1]).toMatchObject({ method: "run", params: ["time::now", null, []] });
        const refused = errorOf(await run(invoke("x(); REMOVE NS app; y")));
        expect(refused).toMatchObject({ _tag: "SurrealEncodeError", path: "name" });
        // Each character is checked: a space alone is enough to refuse it.
        const spaced = errorOf(await run(invoke("fn::a b")));
        expect(spaced).toMatchObject({ _tag: "SurrealEncodeError", path: "name" });
        expect(calls).toHaveLength(2);
    });

    test("run rejects coerced names and versions, non-lists and ignored versions before dispatch", async () => {
        const { transport, calls } = scripted();
        const invoke = runOn(routeOn(transport));
        for (const args of [
            [123],
            ["string::len", null],
            ["ml::m", [], { functionVersion: 1 }],
            ["ml::m"],
            ["ml::m", [], { functionVersion: "1..2" }],
            ["fn::f", [], { functionVersion: "1.0.0" }],
            ["string::len", ["abc"], { functionVersion: "1.0.0" }],
        ]) {
            const made: unknown = Reflect.apply(invoke, undefined, args);
            const exit = await runUntyped(made);
            expect(exit && errorOf(exit)).toMatchObject({ _tag: "SurrealEncodeError" });
        }
        expect(calls).toHaveLength(0);
    });

    test("a model is refused before run on a server without SurrealML", async () => {
        const { transport, calls } = scripted(() => Effect.succeed("4.0.2"));
        const invoke = runOn(routeOn({ ...transport, supports: () => false }));
        const failure = errorOf(await run(invoke("ml::m", [], { functionVersion: "1.0.0" })));
        expect(failure).toMatchObject({
            _tag: "SurrealUnsupportedFeatureError",
            feature: "surreal-ml",
        });
        expect(calls.map((call) => call.method)).toEqual(["version"]);
    });

    test("a native function result is one value even when it looks like statement answers", async () => {
        const value = [ok(1), ok(2)];
        const { transport, calls } = scripted(() => Effect.succeed(value));
        expect(await Effect.runPromise(runOn(routeOn(transport))("fn::rows"))).toBe(value);
        expect(calls.map((call) => call.method)).toEqual(["run"]);
    });

    test("a record operation answers its statement's result", async () => {
        const { transport } = scripted(() => Effect.succeed([ok({ id: "person:ada" })]));
        const db = queryable<never>(routeOn(transport));
        expect(await Effect.runPromise(db.select(ada))).toEqual({ id: "person:ada" });
    });
});

describe("before anything is sent", () => {
    test("a call the route does not admit is refused, and nothing is sent", async () => {
        const { transport, calls } = scripted();
        const route = routeOn(
            transport,
            Effect.fail(new SurrealUsageError({ reason: "session-closed" })),
        );
        const db = queryable<never>(route);
        for (const call of [db.select(ada), db.query("RETURN 1"), runOn(route)("time::now")]) {
            expect(errorOf(await run(call))).toMatchObject({ reason: "session-closed" });
        }
        expect(calls).toHaveLength(0);
    });

    test("queryRows refuses a streaming capability of another connection", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        let streamed = 0;
        const foreign = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: connection(),
            stream: () => {
                streamed += 1;
                return Stream.empty;
            },
        });
        const exit = await run(
            Effect.provide(Stream.runCollect(db.queryRows("SELECT * FROM person")), foreign),
        );
        expect(errorOf(exit)).toMatchObject({
            _tag: "SurrealUsageError",
            reason: "other-connection",
        });
        expect(streamed).toBe(0);
        expect(calls).toHaveLength(0);
    });

    test("queryRows streams and decodes the rows of its own connection", async () => {
        const { transport } = scripted();
        const db = queryable<never>(routeOn(transport));
        const own = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: transport.connection,
            stream: () =>
                Stream.make(
                    { kind: "rows", statement: 0, batch: 0, rows: [{ n: 1 }] },
                    { kind: "rows", statement: 0, batch: 1, rows: [{ n: 2 }] },
                    { kind: "finished", statement: 0, batch: 2 },
                ),
        });
        const rows = await Effect.runPromise(
            Effect.provide(
                Stream.runCollect(
                    db.queryRows("SELECT n FROM t", {
                        decoder: Schema.Struct({ n: Schema.Number }),
                    }),
                ),
                own,
            ),
        );
        expect(Array.from(rows)).toEqual([{ n: 1 }, { n: 2 }]);
    });

    test("bufferRows bounds the read-ahead by the option, and a slow reader loses none (F37)", async () => {
        const { transport } = scripted();
        const db = queryable<never>(routeOn(transport));
        let produced = 0;
        const own = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: transport.connection,
            stream: () =>
                Stream.fromIterable(Array.from({ length: 50 }, (_, batch) => batch)).pipe(
                    Stream.map((batch) => ({
                        kind: "rows" as const,
                        statement: 0,
                        batch,
                        rows: [batch],
                    })),
                    Stream.tap(() =>
                        Effect.sync(() => {
                            produced += 1;
                        }),
                    ),
                ),
        });
        let consumed = 0;
        let ahead = 0;
        const read: Array<unknown> = [];
        await Effect.runPromise(
            Effect.provide(
                Stream.runForEach(db.queryRows("SELECT * FROM t", { bufferRows: 4 }), (row) =>
                    Effect.andThen(
                        Effect.sync(() => {
                            consumed += 1;
                            ahead = Math.max(ahead, produced - consumed);
                            read.push(row);
                        }),
                        // A slow reader: the producer runs while it waits.
                        Effect.sleep("1 millis"),
                    ),
                ),
                own,
            ),
        );
        expect(read).toEqual(Array.from({ length: 50 }, (_, batch) => batch));
        // Effect's buffer holds 4, and its queue is fed by a producer that holds as many again
        // while it waits: the read-ahead is bounded by the option, not by the stream's length.
        expect(ahead).toBeLessThanOrEqual(2 * 4 + 2);
        expect(ahead).toBeGreaterThan(0);
    });

    test("queryRows reads a statement that was not streamed, and fails with a failed one", async () => {
        const { transport } = scripted();
        const db = queryable<never>(routeOn(transport));
        const single = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: transport.connection,
            stream: () => Stream.make({ kind: "single", statement: 0, batch: 0, value: [1, 2] }),
        });
        const rows = await Effect.runPromise(
            Effect.provide(Stream.runCollect(db.queryRows("RETURN [1, 2]")), single),
        );
        expect(Array.from(rows)).toEqual([1, 2]);
        const refused = new SurrealQueryError({
            code: 0,
            message: "no",
            details: undefined,
            statement: 0,
        });
        const failed = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: transport.connection,
            stream: () => Stream.make({ kind: "failed", statement: 0, batch: 0, error: refused }),
        });
        const exit = await run(
            Effect.provide(Stream.runCollect(db.queryRows("SELECT * FROM t")), failed),
        );
        expect(errorOf(exit)).toBe(refused);
    });
});

describe("decoding", () => {
    test("a decoder the compiler did not see is still used", async () => {
        const { transport } = scripted(() => Effect.succeed([ok(1)]));
        const db = queryable<never>(routeOn(transport));
        // Options widened to `object` hide the field: the form without a decoder is chosen.
        const widened: object = { decoder: Schema.Tuple([Schema.String]) };
        const exit = await run(db.query("RETURN 1", widened));
        expect(errorOf(exit)).toMatchObject({ _tag: "SurrealDecodeError", statement: 0 });
    });

    test("an answer that is not a list of statement results is a protocol error", async () => {
        for (const answer of [{ not: "a list" }, [{ result: 1 }], [null]]) {
            const { transport } = scripted(() => Effect.succeed(answer));
            const db = queryable<never>(routeOn(transport));
            expect(errorOf(await run(db.query("RETURN 1")))).toMatchObject({
                _tag: "SurrealProtocolError",
                reason: "unexpected-answer",
            });
        }
    });

    test("the first failed statement is the server's error for that statement", async () => {
        const { transport } = scripted(() =>
            Effect.succeed([ok(1), { status: "ERR", time: "1ms", result: "no", kind: "Thrown" }]),
        );
        const db = queryable<never>(routeOn(transport));
        expect(errorOf(await run(db.query("RETURN 1; THROW 'no'")))).toMatchObject({
            _tag: "SurrealThrownError",
            statement: 1,
            message: "no",
        });
    });
});

/** What the server reported of a statement that took `time`: 2.2.2's `QueryStats` (ruling 5). */
const reported = (time: string) => ({
    recordsReceived: -1,
    bytesReceived: -1,
    recordsScanned: -1,
    bytesScanned: -1,
    duration: Duration.parseFloat(time),
});

describe("the answers of every statement (2.2.2 Query#responses)", () => {
    test("queryAnswers keeps each statement's result or failure, and fails no statement for another", async () => {
        const { transport, calls } = scripted(() =>
            Effect.succeed([
                ok(1),
                { status: "ERR", time: "1ms", result: "no", kind: "Thrown" },
                ok([2]),
            ]),
        );
        const db = queryable<never>(routeOn(transport));
        const answers = await Effect.runPromise(
            db.queryAnswers("RETURN 1; THROW 'no'; RETURN [2]"),
        );
        expect(answers).toHaveLength(3);
        expect(answers[0]).toEqual({ ok: true, value: 1, stats: reported("1ms") });
        expect(answers[1]).toMatchObject({
            ok: false,
            error: { _tag: "SurrealThrownError", statement: 1 },
            stats: reported("1ms"),
        });
        expect(answers[2]).toEqual({ ok: true, value: [2], stats: reported("1ms") });
        expect(sent(calls[0]).text).toBe("RETURN 1; THROW 'no'; RETURN [2]");
    });

    test("queryAnswers sends its bindings, and nothing for a closed session", async () => {
        const { transport, calls } = scripted();
        await Effect.runPromise(
            queryable<never>(routeOn(transport)).queryAnswers("RETURN $n", {
                bindings: { n: 1 },
            }),
        );
        expect(sent(calls[0]).bindings).toEqual({ n: 1 });
        const closed = queryable<never>(
            routeOn(transport, Effect.fail(new SurrealUsageError({ reason: "session-closed" }))),
        );
        expect(errorOf(await run(closed.queryAnswers("RETURN 1")))).toMatchObject({
            reason: "session-closed",
        });
        expect(calls).toHaveLength(1);
    });

    test("an answer that is not a list of statement results is a protocol error", async () => {
        const { transport } = scripted(() => Effect.succeed({ not: "a list" }));
        const db = queryable<never>(routeOn(transport));
        expect(errorOf(await run(db.queryAnswers("RETURN 1")))).toMatchObject({
            _tag: "SurrealProtocolError",
            reason: "unexpected-answer",
        });
    });
});

describe("a stream of several statements (2.2.2 Query#stream)", () => {
    const refused = new SurrealQueryError({
        code: 0,
        message: "no",
        details: undefined,
        statement: 1,
    });

    test("queryStream gives every statement's chunks, a failure among them, and goes on", async () => {
        const { transport } = scripted();
        const db = queryable<never>(routeOn(transport));
        const chunks = [
            { kind: "rows", statement: 0, batch: 0, rows: [{ n: 1 }] },
            { kind: "finished", statement: 0, batch: 1 },
            { kind: "rows", statement: 1, batch: 0, rows: [{ n: 2 }] },
            { kind: "failed", statement: 1, batch: 1, error: refused },
            { kind: "single", statement: 2, batch: 0, value: 3 },
            { kind: "finished", statement: 2, batch: 1 },
        ] as const;
        let sentCall: Call | undefined;
        const own = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: transport.connection,
            stream: (call) => {
                sentCall = call;
                return Stream.fromIterable(chunks);
            },
        });
        const got = await Effect.runPromise(
            Effect.provide(Stream.runCollect(db.queryStream("A; B; C")), own),
        );
        expect(Array.from(got)).toEqual([...chunks]);
        expect(sentCall?.method).toBe("query");
    });

    test("queryStream refuses a streaming capability of another connection", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        let streamed = 0;
        const foreign = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: connection(),
            stream: () => {
                streamed += 1;
                return Stream.empty;
            },
        });
        const exit = await run(Effect.provide(Stream.runCollect(db.queryStream("A")), foreign));
        expect(errorOf(exit)).toMatchObject({ reason: "other-connection" });
        expect(streamed).toBe(0);
        expect(calls).toHaveLength(0);
    });

    test("queryStream gives nothing more once its route stops admitting", async () => {
        const { transport } = scripted();
        let open = true;
        const db = queryable<never>(
            routeOn(
                transport,
                Effect.suspend(() =>
                    open
                        ? Effect.void
                        : Effect.fail(new SurrealUsageError({ reason: "transaction-ended" })),
                ),
            ),
        );
        const own = Layer.succeed(Capability.Streaming, {
            capability: "streaming",
            connection: transport.connection,
            stream: () =>
                Stream.make(
                    { kind: "single", statement: 0, batch: 0, value: 1 },
                    { kind: "single", statement: 1, batch: 0, value: 2 },
                ).pipe(
                    Stream.tap(() =>
                        Effect.sync(() => {
                            open = false;
                        }),
                    ),
                ),
        });
        const exit = await run(Effect.provide(Stream.runCollect(db.queryStream("A; B")), own));
        expect(errorOf(exit)).toMatchObject({ reason: "transaction-ended" });
    });
});

describe("gql", () => {
    test("sends the text by the gql method, with its bindings, and reads the answer as query does", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok([{ name: "Ada" }])]));
        const db = queryable<never>(routeOn(transport));
        const answer = await Effect.runPromise(
            db.gql("MATCH (p:person) WHERE p.name = $n RETURN p.name AS name", {
                bindings: { n: "Ada" },
            }),
        );
        expect(answer).toEqual([[{ name: "Ada" }]]);
        expect(calls[0]?.method).toBe("gql");
        expect(calls[0]?.params).toEqual([
            "MATCH (p:person) WHERE p.name = $n RETURN p.name AS name",
            { n: "Ada" },
        ]);
    });

    test("gqlAnswers sends the text by the gql method, and gives each statement's answer", async () => {
        const { transport, calls } = scripted(() =>
            Effect.succeed([
                ok([{ name: "Ada" }]),
                { status: "ERR", time: "1ms", result: "no", kind: "Thrown" },
            ]),
        );
        const db = queryable<never>(routeOn(transport));
        const answers = await Effect.runPromise(
            db.gqlAnswers("MATCH (p:person) RETURN p.name AS name", { bindings: { n: 1 } }),
        );
        expect(calls[0]?.method).toBe("gql");
        expect(calls[0]?.params).toEqual(["MATCH (p:person) RETURN p.name AS name", { n: 1 }]);
        expect(answers.map((answer) => answer.ok)).toEqual([true, false]);
        expect(answers[0]).toMatchObject({ ok: true, value: [{ name: "Ada" }] });
        expect(answers[1]).toMatchObject({ ok: false, error: { _tag: "SurrealThrownError" } });
    });
});

describe("the clauses of each operation (2.2.2's builder methods)", () => {
    const texts = async (
        program: (
            db: ReturnType<typeof queryable<never>>,
        ) => ReadonlyArray<Effect.Effect<unknown, unknown>>,
    ) => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        for (const call of program(db)) await Effect.runPromise(Effect.ignore(call));
        return calls.map((call) => sent(call));
    };

    test("select writes its clauses in SurrealQL's order, every value a binding", async () => {
        const [all] = await texts((db) => [
            db.select(person, {
                fields: ["name"],
                where: surql`age > ${18}`,
                start: 1,
                limit: 2,
                fetch: ["friends"],
                serverTimeout: new Duration("5s"),
            }),
        ]);
        expect(all?.text).toBe(
            "SELECT type::fields($bind__0) FROM $bind__1 WHERE age > $bind__2 START $bind__3 LIMIT $bind__4 FETCH type::fields($bind__5) TIMEOUT 5s",
        );
        expect(all?.bindings).toEqual({
            bind__0: ["name"],
            bind__1: person,
            bind__2: 18,
            bind__3: 1,
            bind__4: 2,
            bind__5: ["friends"],
        });
    });

    test("select of one field's value, and of a version", async () => {
        const when = new DateTime("2024-01-01T00:00:00Z");
        const [value, versioned] = await texts((db) => [
            db.select(ada, { value: "name" }),
            db.select(ada, { version: when }),
        ]);
        expect(value?.text).toBe("SELECT VALUE type::field($bind__0) FROM ONLY $bind__1");
        expect(versioned?.text).toBe("SELECT * FROM ONLY $bind__0 VERSION $bind__1");
        expect(versioned?.bindings).toEqual({ bind__0: ada, bind__1: when });
    });

    test("each way of writing a record, its condition and its output", async () => {
        const got = await texts((db) => [
            db.update(person, {
                merge: { age: 37 },
                where: surql`name = ${"Ada"}`,
                output: "diff",
            }),
            db.upsert(ada, { replace: { name: "Ada" }, output: "none" }),
            db.update(ada, { patch: [{ op: "remove", path: "/age" }] }),
            db.create(person, { patch: [{ op: "add", path: "/name", value: "Ada" }] }),
            db.create(person, { output: "null", serverTimeout: new Duration("1s") }),
        ]);
        expect(got.map((call) => call.text)).toEqual([
            "UPDATE $bind__0 MERGE $bind__1 WHERE name = $bind__2 RETURN DIFF",
            "UPSERT ONLY $bind__0 REPLACE $bind__1 RETURN NONE",
            "UPDATE ONLY $bind__0 PATCH $bind__1",
            "CREATE $bind__0 PATCH $bind__1",
            "CREATE $bind__0 RETURN NULL TIMEOUT 1s",
        ]);
        expect(got[2]?.bindings).toEqual({
            bind__0: ada,
            bind__1: [{ op: "remove", path: "/age" }],
        });
        expect(got[3]?.bindings).toEqual({
            bind__0: person,
            bind__1: [{ op: "add", path: "/name", value: "Ada" }],
        });
    });

    test("insert as edges, ignoring what exists, delete and relate with their outputs", async () => {
        const bob = new RecordId("person", "bob");
        const knows = new Table("knows");
        const got = await texts((db) => [
            db.insert(knows, {
                content: [{ in: ada, out: bob }],
                relation: true,
                ignore: true,
                output: "after",
            }),
            db.delete(ada, { output: "before" }),
            db.relate(ada, knows, bob, { content: { since: 1952 }, output: "none" }),
        ]);
        expect(got.map((call) => call.text)).toEqual([
            "INSERT RELATION IGNORE INTO $bind__0 $bind__1 RETURN AFTER",
            "DELETE ONLY $bind__0 RETURN BEFORE",
            "RELATE ONLY $bind__0->$bind__1->$bind__2 CONTENT $bind__3 RETURN NONE",
        ]);
    });

    test("a server timeout that is not a Duration, or an unknown output, is refused before anything is sent", async () => {
        const { transport, calls } = scripted();
        const db = queryable<never>(routeOn(transport));
        // Options widened past their type, as a caller from JavaScript could pass them.
        const textTimeout: object = { serverTimeout: "1s; REMOVE TABLE person" };
        const badOutput: object = { output: "everything" };
        expect(errorOf(await run(db.select(person, textTimeout)))).toMatchObject({
            _tag: "SurrealEncodeError",
            path: "serverTimeout",
        });
        expect(errorOf(await run(db.delete(ada, badOutput)))).toMatchObject({
            _tag: "SurrealEncodeError",
            path: "output",
        });
        expect(calls).toHaveLength(0);
    });

    test("a Duration subclass is written as the codec writes it, not as its own text (N09)", async () => {
        class Sneaky extends Duration {
            override toString(): string {
                return "1s; REMOVE TABLE person";
            }
        }
        const got = await texts((db) => [db.select(person, { serverTimeout: new Sneaky("1s") })]);
        expect(got.map((call) => call.text)).toEqual(["SELECT * FROM $bind__0 TIMEOUT 1s"]);
    });
});

describe("auth", () => {
    test("selects the session's $auth record, decoded when a decoder is given", async () => {
        const { transport, calls } = scripted(() => Effect.succeed([ok({ name: "Ada" })]));
        const db = queryable<never>(routeOn(transport));
        const record = await Effect.runPromise(
            db.auth({ decoder: Schema.Struct({ name: Schema.String }) }),
        );
        expect(record).toEqual({ name: "Ada" });
        expect(sent(calls[0])).toEqual({ text: "SELECT * FROM ONLY $auth", bindings: {} });
    });
});
