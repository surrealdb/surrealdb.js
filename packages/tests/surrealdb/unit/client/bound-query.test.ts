/**
 * Run-time tests of `BoundQuery` and `surql`: the SurrealQL text the SDK builds, which a type
 * cannot prove. That a query cannot be written, that `surql` takes no answer type, and that a
 * literal binding must be mentioned are proved in `typecheck/client/bound-query.ts`.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import fc from "fast-check";
import { BoundQuery, render, surql } from "../../../../sdk/src/BoundQuery.ts";
import { SurrealEncodeError } from "../../../../sdk/src/errors.ts";

describe("decision 11: a query is a text with its bindings", () => {
    test("an empty template is an empty query", () => {
        const query = surql``;
        expect(query.query).toBe("");
        expect(query.bindings).toEqual({});
    });

    test("each value is a binding, never text", () => {
        const name = "x'; DELETE person; --";
        const query = surql`SELECT * FROM person WHERE name = ${name} LIMIT ${10}`;
        expect(query.query).toBe("SELECT * FROM person WHERE name = $bind__0 LIMIT $bind__1");
        expect(query.bindings).toEqual({ bind__0: name, bind__1: 10 });
    });

    test("the same pieces always give the same text, however many queries came before", () => {
        const make = () => surql`SELECT * FROM person WHERE age > ${18}`;
        for (let i = 0; i < 5; i++) make();
        expect(make().query).toBe(make().query);
        expect(make().query).toBe("SELECT * FROM person WHERE age > $bind__0");
    });

    test("a query spliced into another keeps its bindings and never collides", () => {
        const byName = surql`name = ${"ada"}`;
        const byAge = surql`age > ${36}`;
        const query = surql`SELECT * FROM person WHERE ${byName} AND ${byAge} LIMIT ${10}`;
        expect(query.query).toBe(
            "SELECT * FROM person WHERE name = $bind__0 AND age > $bind__1 LIMIT $bind__2",
        );
        expect(query.bindings).toEqual({ bind__0: "ada", bind__1: 36, bind__2: 10 });
        // The spliced queries are unchanged, and still read on their own.
        expect(byAge.query).toBe("age > $bind__0");
        expect(byAge.bindings).toEqual({ bind__0: 36 });
    });

    test("a name the caller chose is never given to an interpolated value", () => {
        const named = new BoundQuery("LET $bind__0 = $who;", { bind__0: "kept", who: "ada" });
        const query = surql`${named} RETURN ${1};`;
        expect(query.query).toBe("LET $bind__0 = $who; RETURN $bind__1;");
        expect(query.bindings).toEqual({ bind__0: "kept", who: "ada", bind__1: 1 });
    });

    test("append makes a new query and changes neither", () => {
        const head = new BoundQuery("SELECT * FROM person WHERE age > $min", { min: 18 });
        const tail = surql` LIMIT ${10}`;
        const whole = head.append(tail).append(" FETCH friends");
        expect(whole.query).toBe(
            "SELECT * FROM person WHERE age > $min LIMIT $bind__0 FETCH friends",
        );
        expect(whole.bindings).toEqual({ min: 18, bind__0: 10 });
        expect(head.query).toBe("SELECT * FROM person WHERE age > $min");
        expect(tail.query).toBe(" LIMIT $bind__0");
    });

    test("the bindings are frozen, and the caller's object is copied", () => {
        const given: Record<string, unknown> = { min: 18 };
        const query = new BoundQuery("SELECT * FROM person WHERE age > $min", given);
        given.min = 0;
        expect(query.bindings).toEqual({ min: 18 });
        expect(Object.isFrozen(query.bindings)).toBe(true);
    });

    test("a binding named __proto__ is an own binding, not a prototype", () => {
        const query = new BoundQuery(text("RETURN $__proto__"), JSON.parse('{"__proto__": 1}'));
        expect(Object.hasOwn(query.bindings, "__proto__")).toBe(true);
        expect(Object.getPrototypeOf(query.bindings)).toBe(Object.prototype);
    });
});

/** Widens a literal, as text read from elsewhere would be. */
const text = (value: string): string => value;

describe("render: what an operation sends", () => {
    test("a text is sent with no bindings, or with those of its options", async () => {
        expect(await Effect.runPromise(render("INFO FOR DB"))).toEqual({
            query: "INFO FOR DB",
            bindings: {},
        });
        expect(await Effect.runPromise(render(text("RETURN $x"), { x: 1 }))).toEqual({
            query: "RETURN $x",
            bindings: { x: 1 },
        });
    });

    test("the bindings of the options join those of the query", async () => {
        const query = surql`SELECT * FROM person WHERE age > ${18} AND name = $name`;
        expect(await Effect.runPromise(render(query, { name: "ada" }))).toEqual({
            query: "SELECT * FROM person WHERE age > $bind__0 AND name = $name",
            bindings: { bind__0: 18, name: "ada" },
        });
    });

    test("one name given the same value twice is sent once", async () => {
        const a = new BoundQuery("$x", { x: 1 });
        const b = new BoundQuery(" + $x", { x: 1 });
        expect(await Effect.runPromise(render(a.append(b)))).toEqual({
            query: "$x + $x",
            bindings: { x: 1 },
        });
    });

    test("one name given two values is refused before anything is sent", async () => {
        const a = new BoundQuery("RETURN $x", { x: 1 });
        const exit = await Effect.runPromiseExit(render(a, { x: 2 }));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isSuccess(exit)) return;
        const error = exit.cause.reasons[0];
        expect(error?._tag).toBe("Fail");
        if (error?._tag !== "Fail") return;
        expect(error.error).toBeInstanceOf(SurrealEncodeError);
        expect(error.error.path).toBe("bindings.x");
        expect(error.error.cause).toEqual({ reason: "binding-conflict", name: "x" });
    });
});

describe("property: composing queries never loses or confuses a value", () => {
    /** A template of `size` holes, each filled with a value or with a query made the same way. */
    const template = (strings: ReadonlyArray<string>): TemplateStringsArray =>
        Object.assign([...strings], { raw: [...strings] });

    const tree: fc.Arbitrary<{
        readonly query: BoundQuery;
        readonly values: ReadonlyArray<unknown>;
    }> = fc.letrec<{
        node: { readonly query: BoundQuery; readonly values: ReadonlyArray<unknown> };
    }>((tie) => ({
        node: fc
            .array(
                fc.oneof(
                    { depthSize: "small" },
                    fc.anything().map((value) => ({ leaf: true as const, value })),
                    tie("node").map((node) => ({ leaf: false as const, node })),
                ),
                { maxLength: 4 },
            )
            .map((holes) => {
                const strings = Array.from({ length: holes.length + 1 }, (_, i) => ` s${i} `);
                const query = surql(
                    template(strings),
                    ...holes.map((hole) => (hole.leaf ? hole.value : hole.node.query)),
                );
                const values = holes.flatMap((hole) =>
                    hole.leaf ? [hole.value] : hole.node.values,
                );
                return { query, values };
            }),
    })).node;

    test("each value is bound once, in order, under a name the text uses", () => {
        fc.assert(
            fc.property(tree, ({ query, values }) => {
                const names = [...query.query.matchAll(/\$(bind__\d+)/g)].map(
                    (match) => match[1] ?? "",
                );
                expect(new Set(names).size).toBe(names.length);
                expect(Object.keys(query.bindings).sort()).toEqual([...names].sort());
                expect(names.map((name) => query.bindings[name])).toEqual([...values]);
                expect(query.conflicts).toEqual([]);
            }),
        );
    });
});
