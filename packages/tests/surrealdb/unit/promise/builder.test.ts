/**
 * The facade's builders (decision 9, as amended for the facade): each chain method sets one
 * option of its operation, so a chain and the options object it stands for reach the core alike.
 * A builder sends nothing until it is awaited, sends once however often it is awaited, and leaves
 * the builder it was made from as it was.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import {
    BoundQuery,
    DateTime,
    Duration,
    eq,
    jsonify,
    RecordId,
    type StatementAnswer,
    SurrealEncodeError,
    SurrealExpressionError,
    surql,
    Table,
} from "@surrealdb/effect";
import { Effect, Layer, Schema, Stream } from "effect";
import type * as StandardSchema from "effect/StandardSchema";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import * as TestTransport from "../../../../sdk/src/testing/index.ts";
import { fakeLayer, fakeLayerWithAll, type Reached } from "./fake.ts";
import { reason } from "./support.ts";

const person = new Table("person");
const Person = Schema.Struct({ name: Schema.String });

const numbers = (value: unknown): value is ReadonlyArray<number> =>
    Array.isArray(value) && value.every((each) => typeof each === "number");
const twice = (value: unknown) =>
    numbers(value)
        ? { value: value.map((each) => each * 2) }
        : { issues: [{ message: "numbers only" }] };
/** A Standard Schema that doubles a list of numbers, and refuses anything else. */
const doubled: StandardSchema.StandardSchemaV1<unknown, ReadonlyArray<number>> = {
    "~standard": { version: 1, vendor: "test", validate: twice },
};
/** The same, answering later. */
const doubledLater: StandardSchema.StandardSchemaV1<unknown, ReadonlyArray<number>> = {
    "~standard": { version: 1, vendor: "test", validate: async (value) => twice(value) },
};

/** What reached the core, as plain values a test compares. */
const seen = (reached: ReadonlyArray<Reached>) =>
    reached.map(({ name, args }) => ({
        name,
        args: args.map((arg) =>
            arg !== null &&
            typeof arg === "object" &&
            !Array.isArray(arg) &&
            !(arg instanceof Table) &&
            !(arg instanceof RecordId)
                ? Object.fromEntries(Object.entries(arg))
                : arg,
        ),
    }));

describe("a builder is lazy, as 2.2.2's were", () => {
    test("nothing is sent until it is awaited", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const built = db.select(person).limit(5);
        await Promise.resolve();
        expect(reached).toEqual([]);
        await built;
        expect(seen(reached)).toEqual([{ name: "select", args: [person, { limit: 5 }] }]);
    });

    test("awaiting it twice, and its then, catch and finally, share one call", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const built = db.select(person);
        const first = await built;
        const second = await built;
        await built.catch(() => undefined);
        await built.finally(() => undefined);
        expect(second).toBe(first);
        expect(reached).toHaveLength(1);
    });

    test("a chain method leaves the builder it was called on as it was", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const base = db.select(person);
        await base.limit(1);
        await base.start(2);
        await base;
        expect(seen(reached)).toEqual([
            { name: "select", args: [person, { limit: 1 }] },
            { name: "select", args: [person, { start: 2 }] },
            { name: "select", args: [person] },
        ]);
    });

    test("it is a Promise, and what then gives is a plain one", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const built = db.select(person);
        expect(built).toBeInstanceOf(Promise);
        expect(Object.prototype.toString.call(built)).toBe("[object Promise]");
        const then = built.then((value) => value);
        expect(Object.getPrototypeOf(then)).toBe(Promise.prototype);
        expect(await Promise.resolve(built)).toEqual(await then);
        expect(await Promise.all([built])).toHaveLength(1);
    });
});

describe("a chain reaches the core as its options do", () => {
    test("select", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const where = surql`age > ${18}`;
        const version = new DateTime("2026-01-01T00:00:00Z");
        const serverTimeout = new Duration("5s");
        await db
            .select(person)
            .fields("name", "age")
            .where(where)
            .start(1)
            .limit(2)
            .fetch("friends", "pets")
            .version(version)
            .timeout(serverTimeout);
        await db.select(person, {
            fields: ["name", "age"],
            where,
            start: 1,
            limit: 2,
            fetch: ["friends", "pets"],
            version,
            serverTimeout,
        });
        await db.select(person).value("name");
        const [chained, given, value] = seen(reached);
        expect(chained).toEqual(given);
        expect(value).toEqual({ name: "select", args: [person, { value: "name" }] });
    });

    test("create, update, upsert, insert, delete and relate", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const id = new RecordId("person", 1);
        const timeout = new Duration("1s");
        const where = surql`active = true`;
        await db.create(person).content({ name: "a" }).output("after").timeout(timeout);
        await db.create(person, {
            content: { name: "a" },
            output: "after",
            serverTimeout: timeout,
        });
        await db.update(person).merge({ a: 1 }).where(where).output("diff");
        await db.update(person, { merge: { a: 1 }, where, output: "diff" });
        await db.upsert(id).replace({ b: 2 });
        await db.upsert(id, { replace: { b: 2 } });
        await db.update(id).patch([{ op: "add", path: "/c", value: 3 }]);
        await db.update(id, { patch: [{ op: "add", path: "/c", value: 3 }] });
        await db
            .insert(person, [{ a: 1 }])
            .ignore()
            .output("none");
        await db.insert(person, [{ a: 1 }], { ignore: true, output: "none" });
        await db.insert(new Table("likes"), [{ in: id, out: id }]).relation();
        await db.insert(new Table("likes"), [{ in: id, out: id }], { relation: true });
        await db.delete(id).output("before");
        await db.delete(id, { output: "before" });
        await db.relate(id, new Table("likes"), id, { at: 1 }).timeout(timeout);
        await db.relate(id, new Table("likes"), id, { at: 1 }, { serverTimeout: timeout });
        const all = seen(reached);
        for (let at = 0; at < all.length; at += 2) {
            expect(all[at]).toEqual(all[at + 1]);
        }
        expect(all).toHaveLength(16);
    });

    test("a write's options take the record's data as its chain does", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const id = new RecordId("person", 1);
        await db.upsert(id).content({ a: 1 });
        await db.upsert(id, { content: { a: 1 } });
        await db.upsert(id).patch([{ op: "add", path: "/b", value: 2 }]);
        await db.upsert(id, { patch: [{ op: "add", path: "/b", value: 2 }] });
        await db.create(person).patch([{ op: "add", path: "/b", value: 2 }]);
        await db.create(person, { patch: [{ op: "add", path: "/b", value: 2 }] });
        await db.update(person).content({ a: 1 });
        await db.update(person, { content: { a: 1 } });
        await db.update(id).replace({ a: 1 });
        await db.update(id, { replace: { a: 1 } });
        const all = seen(reached);
        for (let at = 0; at < all.length; at += 2) {
            expect(all[at]).toEqual(all[at + 1]);
        }
        expect(all).toHaveLength(10);
    });

    test("from JavaScript, a chain's data replaces the data its options gave", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const id = new RecordId("person", 1);
        // type assertion: a JavaScript program, which no type stops from writing the record twice
        const untyped = db.update(id, { merge: { a: 1 } }) as unknown as {
            content(content: unknown): PromiseLike<unknown>;
        };
        await untyped.content({ b: 2 });
        const [written] = seen(reached);
        expect(written?.name).toBe("update");
        const options = written?.args[1];
        expect(options).toEqual({ content: { b: 2 } });
        expect(Object.entries(options ?? {}).filter(([, value]) => value !== undefined)).toEqual([
            ["content", { b: 2 }],
        ]);
    });

    test("the options a call was given stay, and a chain adds to them", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person, { limit: 3 }).start(1);
        await db.select(person, { limit: 3 }).limit(4);
        expect(seen(reached)).toEqual([
            { name: "select", args: [person, { limit: 3, start: 1 }] },
            { name: "select", args: [person, { limit: 4 }] },
        ]);
    });

    test("decision 36: a decoder given to the call reaches the core through a chain", async () => {
        class Options {
            readonly #decoder = Person;
            get decoder() {
                return this.#decoder;
            }
        }
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person, { decoder: Person }).limit(1);
        await db.select(person, new Options()).limit(1);
        const [plain, getter] = reached;
        expect(Reflect.get(Object(plain?.args[1]), "decoder")).toBe(Person);
        expect(Reflect.get(Object(plain?.args[1]), "limit")).toBe(1);
        expect(Reflect.get(Object(getter?.args[1]), "decoder")).toBe(Person);
        expect(Reflect.get(Object(getter?.args[1]), "limit")).toBe(1);
    });
});

describe("where takes an expression, as 2.2.2's did", () => {
    test("it is written before the call is sent, as expr writes it", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person).where(eq("name", "a"));
        const written = await Facade.expr(eq("name", "a"));
        const where = Reflect.get(Object(reached[0]?.args[1]), "where");
        expect(where).toBeInstanceOf(BoundQuery);
        expect(where.query).toBe(written.query);
        expect(Object.values(where.bindings)).toEqual(Object.values(written.bindings));
    });

    test("undefined, null and false are no condition", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person).where(undefined);
        await db.select(person).where(null);
        await db.select(person).where(false);
        await db.select(person, { where: surql`a = 1` }).where(false);
        expect(seen(reached)).toEqual([
            { name: "select", args: [person] },
            { name: "select", args: [person] },
            { name: "select", args: [person] },
            { name: "select", args: [person] },
        ]);
    });

    test("an expression that cannot be written rejects with SurrealExpressionError, and nothing is sent", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const broken = {
            toSQL: () => {
                throw new Error("broken");
            },
        };
        expect(await reason(db.update(person).where(broken))).toBeInstanceOf(
            SurrealExpressionError,
        );
        expect(reached).toEqual([]);
    });
});

describe("json, signal and requestTimeout", () => {
    test("json gives the answer as jsonify does", async () => {
        const answer = { id: new RecordId("person", 1), at: new DateTime("2026-01-01T00:00:00Z") };
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayer(reached, { select: () => Effect.succeed(answer) }),
        );
        expect(await db.select(person).json()).toEqual(jsonify(answer));
        expect(await db.select(person)).toBe(answer);
    });

    test("signal abandons the call with the signal's reason", async () => {
        const db = await Facade.SurrealClient.connect(
            fakeLayer([], { select: () => Effect.never }),
        );
        try {
            const abort = new AbortController();
            const pending = reason(db.select(person).signal(abort.signal));
            await Promise.resolve();
            abort.abort();
            const unsettled = new Promise((resolve) => setTimeout(resolve, 1000, "unsettled"));
            expect(await Promise.race([pending, unsettled])).toBe(abort.signal.reason);
        } finally {
            // A call the signal did not abandon is interrupted here, not waited for.
            await db.close({ timeout: 5 });
        }
    });

    test("requestTimeout replaces the client's limit for the call, and 0 is none", async () => {
        const slow = Core.Surreal.layer({ requestTimeout: "100 millis" }).pipe(
            Layer.provide(
                TestTransport.layer({
                    script: {
                        query: () =>
                            Effect.delay(
                                Effect.succeed([{ status: "OK", time: "1ms", result: 1 }]),
                                "300 millis",
                            ),
                    },
                }),
            ),
        );
        await using db = await Facade.SurrealClient.connect(slow);
        expect(await db.query("RETURN 1").requestTimeout(0)).toEqual([1]);
        expect(await db.query("RETURN 1").requestTimeout(2000)).toEqual([1]);
        const tag = await db.query("RETURN 1").then(
            () => "answered",
            (error: unknown) => Reflect.get(Object(error), "_tag"),
        );
        expect(tag).toBe("SurrealTimeoutError");
    });
});

describe("query's collect and responses", () => {
    test("collect picks the results by index, in the order given", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayer(reached, { query: () => Effect.succeed(["a", "b", "c"]) }),
        );
        expect(await db.query("RETURN 1").collect()).toEqual(["a", "b", "c"]);
        expect(await db.query("RETURN 1").collect(2, 0)).toEqual(["c", "a"]);
    });

    test("responses runs queryAnswers, and picks by index", async () => {
        const reached: Array<Reached> = [];
        const answers: ReadonlyArray<StatementAnswer> = [
            { ok: true, value: 1 },
            { ok: true, value: 2 },
        ];
        await using db = await Facade.SurrealClient.connect(
            fakeLayer(reached, { queryAnswers: () => Effect.succeed(answers) }),
        );
        expect(await db.query("RETURN 1", { a: 1 }).responses()).toEqual(answers);
        expect(await db.query("RETURN 1").responses(1)).toEqual([answers[1]]);
        expect(reached.map((call) => call.name)).toEqual(["queryAnswers", "queryAnswers"]);
        expect(seen(reached)[0]?.args).toEqual(["RETURN 1", { bindings: { a: 1 } }]);
    });

    test("run takes json", async () => {
        const reached: Array<Reached> = [];
        const answer = new RecordId("person", 1);
        await using db = await Facade.SurrealClient.connect(
            fakeLayer(reached, { run: () => Effect.succeed(answer) }),
        );
        expect(await db.run("fn::f", [1]).json()).toEqual(jsonify(answer));
    });

    test("run takes 2.2.2's version after the name, as the option functionVersion", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.run("ml::model", "1.0.0", [1]);
        await db.run("ml::model", "1.0.0");
        await db.run("ml::model", [1], { functionVersion: "1.0.0" });
        expect(seen(reached)).toEqual([
            { name: "run", args: ["ml::model", [1], { functionVersion: "1.0.0" }] },
            { name: "run", args: ["ml::model", [], { functionVersion: "1.0.0" }] },
            { name: "run", args: ["ml::model", [1], { functionVersion: "1.0.0" }] },
        ]);
    });

    test("run's args sends what the schema gives, and refuses before sending", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.run("fn::f", [1, 2]).args(doubled);
        await db.run("fn::f", [3]).args(doubledLater);
        const refused = await reason(db.run("fn::f", ["a"]).args(doubled));
        expect(refused).toBeInstanceOf(SurrealEncodeError);
        expect(refused).toMatchObject({ path: "args", cause: [{ message: "numbers only" }] });
        expect(seen(reached)).toEqual([
            { name: "run", args: ["fn::f", [2, 4]] },
            { name: "run", args: ["fn::f", [6]] },
        ]);
    });

    test("run's args refuses what a schema refuses later, and sends nothing when the schema throws", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const failure = new Error("the schema failed");
        const failing = (
            validate: () => never,
        ): StandardSchema.StandardSchemaV1<unknown, ReadonlyArray<number>> => ({
            "~standard": { version: 1, vendor: "test", validate },
        });
        const later = await reason(db.run("fn::f", ["a"]).args(doubledLater));
        expect(later).toBeInstanceOf(SurrealEncodeError);
        expect(later).toMatchObject({ path: "args", cause: [{ message: "numbers only" }] });
        const thrown = await reason(
            db.run("fn::f", [1]).args(
                failing(() => {
                    throw failure;
                }),
            ),
        );
        // A schema that throws is a defect of the schema, as a decoder's is: the call rejects with
        // what it threw.
        expect(thrown).toBe(failure);
        // type assertion: a validate whose promise rejects, which the Standard Schema type cannot name
        const rejecting = failing(() => Promise.reject(failure) as never);
        const rejected = await reason(db.run("fn::f", [1]).args(rejecting));
        expect(rejected).toBe(failure);
        expect(reached).toEqual([]);
    });

    test("run's returns is its decoder", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayer(reached, { run: () => Effect.succeed(1) }),
        );
        await db.run("fn::f").returns(Schema.toStandardSchemaV1(Schema.Number));
        expect(reached.map((call) => call.name)).toEqual(["run"]);
        expect(Object.keys(reached[0]?.args[2] ?? {})).toEqual(["decoder"]);
    });
});

describe("2.2.2's positional data", () => {
    const one = new RecordId("person", 1);
    const likes = new Table("likes");

    test("the data is always its own argument, whatever its keys, and the options follow it", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.insert(person, { name: "a" });
        await db.insert(person, [{ name: "a" }], { output: "after" });
        await db.insert(person, { content: 1, ignore: true });
        await db.relate(one, likes, one, { since: 1 });
        await db.relate(one, likes, one, { output: "after" }, { output: "none" });
        await db.relate(one, likes, one, undefined, { output: "after" });
        await db.query("RETURN $a", { a: 1 });
        await db.query("RETURN $timeout", { timeout: 1 });
        await db.query("RETURN 1", undefined, { timeout: 1000 });
        await db.gql("MATCH (n) RETURN n", { a: 1 });
        expect(seen(reached)).toEqual([
            { name: "insert", args: [person, { content: { name: "a" } }] },
            { name: "insert", args: [person, { output: "after", content: [{ name: "a" }] }] },
            { name: "insert", args: [person, { content: { content: 1, ignore: true } }] },
            { name: "relate", args: [one, likes, one, { content: { since: 1 } }] },
            {
                name: "relate",
                args: [one, likes, one, { output: "none", content: { output: "after" } }],
            },
            { name: "relate", args: [one, likes, one, { output: "after" }] },
            { name: "query", args: ["RETURN $a", { bindings: { a: 1 } }] },
            { name: "query", args: ["RETURN $timeout", { bindings: { timeout: 1 } }] },
            { name: "query", args: ["RETURN 1"] },
            { name: "gql", args: ["MATCH (n) RETURN n", { bindings: { a: 1 } }] },
        ]);
    });

    test("insert without a table takes records that name their own ids", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.insert({ id: one, name: "a" });
        await db.insert([{ id: one }], { ignore: true });
        await db.insert([{ id: one }]).ignore();
        expect(seen(reached)).toEqual([
            { name: "insert", args: [{ content: { id: one, name: "a" } }] },
            { name: "insert", args: [{ ignore: true, content: [{ id: one }] }] },
            { name: "insert", args: [{ content: [{ id: one }], ignore: true }] },
        ]);
    });

    test("a builder made with positional data chains as one made with options", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.insert(person, [{ name: "a" }]).ignore();
        await db.query("RETURN $a", { a: 1 }).collect(0);
        expect(seen(reached)).toEqual([
            { name: "insert", args: [person, { content: [{ name: "a" }], ignore: true }] },
            { name: "query", args: ["RETURN $a", { bindings: { a: 1 } }] },
        ]);
    });
});

describe("a query's streams, as 2.2.2's stream, rows and statements", () => {
    const collect = async (iterable: AsyncIterable<unknown>) => {
        const items: Array<unknown> = [];
        for await (const item of iterable) items.push(item);
        return items;
    };

    test("each opens the client's own stream, with the query's text, bindings and chain", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll(reached, {
                queryRows: () => Stream.make(1, 2),
                queryStream: () => Stream.make("chunk"),
                queryStatements: () => Stream.make("statement"),
            }),
        );
        expect(await collect(db.query("SELECT * FROM t WHERE a = $a", { a: 1 }).rows())).toEqual([
            1, 2,
        ]);
        expect(await collect(db.query("RETURN 1; RETURN 2").stream())).toEqual(["chunk"]);
        expect(await collect(db.query("RETURN 1").statements())).toEqual(["statement"]);
        expect(seen(reached)).toEqual([
            { name: "queryRows", args: ["SELECT * FROM t WHERE a = $a", { bindings: { a: 1 } }] },
            { name: "queryStream", args: ["RETURN 1; RETURN 2"] },
            { name: "queryStatements", args: ["RETURN 1"] },
        ]);
    });

    test("nothing is sent until a loop begins, and awaiting the query is a call of its own", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll(reached, { queryRows: () => Stream.make(1) }),
        );
        const query = db.query("RETURN 1");
        const rows = query.rows();
        await Promise.resolve();
        expect(reached).toEqual([]);
        expect(await collect(rows)).toEqual([1]);
        await query;
        expect(reached.map((call) => call.name)).toEqual(["queryRows", "query"]);
    });

    test("a chain's signal ends the stream with the signal's reason", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayerWithAll(reached, { queryRows: () => Stream.never }),
        );
        const stopped = new Error("stopped");
        const rows = db.query("SELECT * FROM t").signal(AbortSignal.abort(stopped)).rows();
        expect(await reason(collect(rows))).toBe(stopped);
    });
});
