/**
 * The facade's calls (decision 9): each takes its clauses in its options, as the Effect API's
 * does, and answers with a native Promise that sends the call when the call is made. 2.2.2's chain
 * methods are those options; its positional data stays its own argument.
 */
import { describe, expect, test } from "bun:test";
import * as Core from "@surrealdb/effect";
import {
    BoundQuery,
    DateTime,
    Duration,
    eq,
    RecordId,
    SurrealEncodeError,
    SurrealExpressionError,
    surql,
    Table,
} from "@surrealdb/effect";
import { Effect, Layer, Schema } from "effect";
import type * as StandardSchema from "effect/StandardSchema";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import * as TestTransport from "../../../../sdk/src/testing/index.ts";
import { fakeLayer, type Reached } from "./fake.ts";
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

/** Lets the runtime start what was called, without awaiting it. */
const started = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a call is a Promise, sent when it is made", () => {
    test("a call is sent before it is awaited", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const pending = db.select(person, { limit: 5 });
        await started();
        expect(seen(reached)).toEqual([{ name: "select", args: [person, { limit: 5 }] }]);
        await pending;
        expect(reached).toHaveLength(1);
    });

    test("a call that is never awaited is still sent", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        void db.delete(new RecordId("person", 1));
        await started();
        expect(reached.map((call) => call.name)).toEqual(["delete"]);
    });

    test("awaiting it twice, and its then, catch and finally, give its one answer", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const called = db.select(person);
        const first = await called;
        const second = await called;
        await called.catch(() => undefined);
        await called.finally(() => undefined);
        expect(second).toBe(first);
        expect(reached).toHaveLength(1);
    });

    test("it is a Promise, and what then gives is a plain one", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const called = db.select(person);
        expect(called).toBeInstanceOf(Promise);
        expect(Object.prototype.toString.call(called)).toBe("[object Promise]");
        const then = called.then((value) => value);
        expect(Object.getPrototypeOf(then)).toBe(Promise.prototype);
        expect(await Promise.resolve(called)).toEqual(await then);
        expect(await Promise.all([called])).toHaveLength(1);
    });
});

describe("the options reach the core", () => {
    test("select", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const where = surql`age > ${18}`;
        const version = new DateTime("2026-01-01T00:00:00Z");
        const serverTimeout = new Duration("5s");
        await db.select(person, {
            fields: ["name", "age"],
            where,
            start: 1,
            limit: 2,
            fetch: ["friends", "pets"],
            version,
            serverTimeout,
        });
        await db.select(person, { value: "name" });
        expect(seen(reached)).toEqual([
            {
                name: "select",
                args: [
                    person,
                    {
                        fields: ["name", "age"],
                        where,
                        start: 1,
                        limit: 2,
                        fetch: ["friends", "pets"],
                        version,
                        serverTimeout,
                    },
                ],
            },
            { name: "select", args: [person, { value: "name" }] },
        ]);
    });

    test("create, update, upsert, insert, delete and relate", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const id = new RecordId("person", 1);
        const likes = new Table("likes");
        const serverTimeout = new Duration("1s");
        const version = new DateTime("2026-01-01T00:00:00Z");
        const where = surql`active = true`;
        await db.create(person, {
            content: { name: "a" },
            output: "after",
            serverTimeout,
            version,
        });
        await db.create(person, { patch: [{ op: "add", path: "/b", value: 2 }] });
        await db.update(person, { merge: { a: 1 }, where, output: "diff" });
        await db.update(id, { replace: { b: 2 } });
        await db.update(id, { patch: [{ op: "add", path: "/c", value: 3 }] });
        await db.upsert(id, { content: { a: 1 }, where, serverTimeout });
        await db.upsert(id, { merge: { b: 2 } });
        await db.insert(person, [{ a: 1 }], { ignore: true, output: "none", version });
        await db.insert(likes, [{ in: id, out: id }], { relation: true, serverTimeout });
        await db.delete(id, { output: "before", serverTimeout });
        await db.relate(id, likes, id, { at: 1 }, { output: "after", serverTimeout });
        expect(seen(reached)).toEqual([
            {
                name: "create",
                args: [person, { content: { name: "a" }, output: "after", serverTimeout, version }],
            },
            { name: "create", args: [person, { patch: [{ op: "add", path: "/b", value: 2 }] }] },
            { name: "update", args: [person, { merge: { a: 1 }, where, output: "diff" }] },
            { name: "update", args: [id, { replace: { b: 2 } }] },
            { name: "update", args: [id, { patch: [{ op: "add", path: "/c", value: 3 }] }] },
            { name: "upsert", args: [id, { content: { a: 1 }, where, serverTimeout }] },
            { name: "upsert", args: [id, { merge: { b: 2 } }] },
            {
                name: "insert",
                args: [person, { ignore: true, output: "none", version, content: [{ a: 1 }] }],
            },
            {
                name: "insert",
                args: [likes, { relation: true, serverTimeout, content: [{ in: id, out: id }] }],
            },
            { name: "delete", args: [id, { output: "before", serverTimeout }] },
            {
                name: "relate",
                args: [id, likes, id, { output: "after", serverTimeout, content: { at: 1 } }],
            },
        ]);
    });

    test("decision 36: a decoder given by a getter reaches the core with the other options", async () => {
        class Options {
            readonly #decoder = Person;
            readonly limit = 1;
            get decoder() {
                return this.#decoder;
            }
        }
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person, new Options());
        const [getter] = reached;
        expect(Reflect.get(Object(getter?.args[1]), "decoder")).toBe(Person);
        expect(Reflect.get(Object(getter?.args[1]), "limit")).toBe(1);
    });
});

describe("where takes an expression, as 2.2.2's did", () => {
    test("it is written before the call is sent, as expr writes it", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person, { where: eq("name", "a") });
        await db.update(person, { merge: { a: 1 }, where: eq("name", "a") });
        const written = Facade.expr(eq("name", "a"));
        for (const call of reached) {
            const where = Reflect.get(Object(call.args[1]), "where");
            expect(where).toBeInstanceOf(BoundQuery);
            expect(where.query).toBe(written.query);
            expect(Object.values(where.bindings)).toEqual(Object.values(written.bindings));
        }
        expect(reached.map((call) => call.name)).toEqual(["select", "update"]);
    });

    test("undefined, null and false are no condition", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.select(person, { where: undefined, limit: 1 });
        await db.select(person, { where: null, limit: 1 });
        await db.select(person, { where: false, limit: 1 });
        expect(seen(reached)).toEqual([
            { name: "select", args: [person, { limit: 1 }] },
            { name: "select", args: [person, { limit: 1 }] },
            { name: "select", args: [person, { limit: 1 }] },
        ]);
        for (const call of reached) {
            expect(Object.keys(Object(call.args[1]))).toEqual(["limit"]);
        }
    });

    test("an expression that cannot be written rejects with SurrealExpressionError, and nothing is sent", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const broken = {
            toSQL: () => {
                throw new Error("broken");
            },
        };
        expect(await reason(db.update(person, { where: broken }))).toBeInstanceOf(
            SurrealExpressionError,
        );
        expect(reached).toEqual([]);
    });
});

describe("signal and requestTimeout", () => {
    test("signal abandons the call with the signal's reason", async () => {
        const db = await Facade.SurrealClient.connect(
            fakeLayer([], { select: () => Effect.never }),
        );
        try {
            const abort = new AbortController();
            const pending = reason(db.select(person, { signal: abort.signal }));
            await Promise.resolve();
            abort.abort();
            const unsettled = new Promise((resolve) => setTimeout(resolve, 1000, "unsettled"));
            expect(await Promise.race([pending, unsettled])).toBe(abort.signal.reason);
        } finally {
            // A call the signal did not abandon is interrupted here, not waited for.
            await db.close({ timeout: 5 });
        }
    });

    test("requestTimeout replaces the client's limit for the call, and none lifts it", async () => {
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
        expect(await db.query("RETURN 1", undefined, { requestTimeout: "none" })).toEqual([1]);
        expect(await db.query("RETURN 1", undefined, { requestTimeout: 2000 })).toEqual([1]);
        const tag = await db.query("RETURN 1").then(
            () => "answered",
            (error: unknown) => Reflect.get(Object(error), "_tag"),
        );
        expect(tag).toBe("SurrealTimeoutError");
    });
});

describe("run", () => {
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

    test("run's encoder sends what the schema gives, and refuses before sending", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        await db.run("fn::f", [1, 2], { encoder: doubled });
        await db.run("fn::f", [3], { encoder: doubledLater });
        await db.run("ml::model", "1.0.0", [4], { encoder: doubled });
        const refused = await reason(db.run("fn::f", ["a"], { encoder: doubled }));
        expect(refused).toBeInstanceOf(SurrealEncodeError);
        expect(refused).toMatchObject({ path: "args", cause: [{ message: "numbers only" }] });
        expect(seen(reached)).toEqual([
            { name: "run", args: ["fn::f", [2, 4]] },
            { name: "run", args: ["fn::f", [6]] },
            { name: "run", args: ["ml::model", [8], { functionVersion: "1.0.0" }] },
        ]);
        for (const call of reached) {
            expect(Reflect.has(Object(call.args[2]), "encoder")).toBe(false);
        }
    });

    test("run's encoder refuses what a schema refuses later, and sends nothing when the schema throws", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(fakeLayer(reached));
        const failure = new Error("the schema failed");
        const failing = (
            validate: () => never,
        ): StandardSchema.StandardSchemaV1<unknown, ReadonlyArray<number>> => ({
            "~standard": { version: 1, vendor: "test", validate },
        });
        const later = await reason(db.run("fn::f", ["a"], { encoder: doubledLater }));
        expect(later).toBeInstanceOf(SurrealEncodeError);
        expect(later).toMatchObject({ path: "args", cause: [{ message: "numbers only" }] });
        const thrown = await reason(
            db.run("fn::f", [1], {
                encoder: failing(() => {
                    throw failure;
                }),
            }),
        );
        // A schema that throws is a defect of the schema, as a decoder's is: the call rejects with
        // what it threw.
        expect(thrown).toBe(failure);
        // type assertion: a validate whose promise rejects, which the Standard Schema type cannot name
        const rejecting = failing(() => Promise.reject(failure) as never);
        const rejected = await reason(db.run("fn::f", [1], { encoder: rejecting }));
        expect(rejected).toBe(failure);
        expect(reached).toEqual([]);
    });

    test("run's decoder takes a Standard Schema, as 2.2.2's returns did", async () => {
        const reached: Array<Reached> = [];
        await using db = await Facade.SurrealClient.connect(
            fakeLayer(reached, { run: () => Effect.succeed(1) }),
        );
        const number = Schema.toStandardSchemaV1(Schema.Number);
        expect(await db.run("fn::f", [], { decoder: number })).toBe(1);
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
        expect(seen(reached)).toEqual([
            { name: "insert", args: [{ content: { id: one, name: "a" } }] },
            { name: "insert", args: [{ ignore: true, content: [{ id: one }] }] },
        ]);
    });
});
