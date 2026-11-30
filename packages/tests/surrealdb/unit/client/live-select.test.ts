/**
 * The `LIVE SELECT` that `live` builds from its options, as 2.2.2's `ManagedLivePromise` built it
 * with `diff`, `fields`, `value`, `where` and `fetch` (`sdk/src/query/live.ts`); and the buffer
 * the caller chose, which the transport is given too. That a selection is one of three, names at
 * least one field and that a condition is a query, never text, is proved by type in
 * `typecheck/client/live.ts`. Here: the text and the bindings, which only running can show.
 */
import { describe, expect, test } from "bun:test";
import { RecordId, Table } from "@surrealdb/sqon";
import { Effect, Exit } from "effect";
import fc from "fast-check";
import { BoundQuery, render, surql } from "../../../../sdk/src/BoundQuery.ts";
import { expr, gt } from "../../../../sdk/src/Expr.ts";
import { SurrealEncodeError } from "../../../../sdk/src/errors.ts";
import { type LiveQueryFields, liveSelect } from "../../../../sdk/src/Live.ts";
import { leadingKeywords } from "../../../../sdk/src/statements.ts";
import { closed, isLive, person, setup, thenEnd } from "./live-fakes.ts";

const person1 = new RecordId("person", 1);

/** The text and the bindings of the `LIVE SELECT` of `what` with `fields`. */
const built = (what: Table | RecordId, fields?: LiveQueryFields) =>
    Effect.runSync(Effect.flatMap(liveSelect(what, fields), (query) => render(query)));

/** What building the `LIVE SELECT` ended with: its text, or the refusal. */
const builtExit = (what: Table | RecordId, fields?: LiveQueryFields) =>
    Effect.runSyncExit(Effect.flatMap(liveSelect(what, fields), (query) => render(query)));

describe("what live builds", () => {
    test("every field of every record of a table, by default", () => {
        expect(built(person)).toStrictEqual({
            query: "LIVE SELECT * FROM $bind__0",
            bindings: { bind__0: person },
        });
    });

    test("one record, through its table", () => {
        expect(built(person1)).toStrictEqual({
            query: "LIVE SELECT * FROM $bind__0 WHERE id = $bind__1",
            bindings: { bind__0: new Table("person"), bind__1: person1 },
        });
    });

    test("the patches of each change, with diff", () => {
        expect(built(person, { select: "diff" }).query).toBe("LIVE SELECT DIFF FROM $bind__0");
    });

    test("the named fields, each name a binding", () => {
        expect(built(person, { select: { fields: ["name", "age"] } })).toStrictEqual({
            query: "LIVE SELECT type::fields($bind__0) FROM $bind__1",
            bindings: { bind__0: ["name", "age"], bind__1: person },
        });
    });

    test("one field's value, its name a binding", () => {
        expect(built(person, { select: { value: "name" } })).toStrictEqual({
            query: "LIVE SELECT VALUE type::field($bind__0) FROM $bind__1",
            bindings: { bind__0: "name", bind__1: person },
        });
    });

    test("a condition from expr, its values bindings", () => {
        const where = Effect.runSync(expr(gt("age", 18)));
        const { query, bindings } = built(person, { where });
        expect(query).toBe("LIVE SELECT * FROM $bind__0 WHERE (age > $bind__1)");
        expect(bindings).toStrictEqual({ bind__0: person, bind__1: 18 });
    });

    test("a condition on one record holds beside its id", () => {
        const { query } = built(person1, { where: surql`age > ${18}` });
        expect(query).toBe("LIVE SELECT * FROM $bind__0 WHERE id = $bind__1 AND (age > $bind__2)");
    });

    test("the links to fetch, each a field path written out, after the condition", () => {
        const { query, bindings } = built(person, {
            where: surql`age > ${18}`,
            fetch: ["friends", "pets.owner"],
        });
        expect(query).toBe(
            "LIVE SELECT * FROM $bind__0 WHERE (age > $bind__1) FETCH friends, pets.owner",
        );
        expect(bindings).toStrictEqual({ bind__0: person, bind__1: 18 });
    });

    test("property: whatever the names, what fetch writes is one statement, and ends it", () => {
        // Strings, comments, brackets and quotes of every kind, which text could break out with.
        const piece = fc.constantFrom(
            ";",
            "`",
            "⟨",
            "⟩",
            "\\",
            "'",
            '"',
            "--",
            "/*",
            "*/",
            "(",
            ")",
            ".",
            " ",
            "\n",
            "RETURN",
            "DELETE person",
            "a",
        );
        const name = fc
            .array(fc.oneof(piece, fc.string()), { maxLength: 6 })
            .map((parts) => parts.join(""));
        fc.assert(
            fc.property(fc.array(name, { minLength: 1, maxLength: 4 }), (names) => {
                const [first, ...rest] = names;
                if (first === undefined) return;
                const exit = builtExit(person, { fetch: [first, ...rest] });
                // A name that reads as no field path is refused, and nothing is built.
                if (Exit.isFailure(exit)) {
                    const found = Exit.findErrorOption(exit);
                    expect(found._tag === "Some" ? found.value : undefined).toBeInstanceOf(
                        SurrealEncodeError,
                    );
                    return;
                }
                const { query } = exit.value;
                expect(leadingKeywords(query)).toStrictEqual(["LIVE"]);
                expect(leadingKeywords(`${query}; RETURN 1`)).toStrictEqual(["LIVE", "RETURN"]);
            }),
            { numRuns: 2_000, seed: 8 },
        );
    });

    test("a fetched name cannot write text: each part of its path is an escaped identifier", () => {
        const { query } = built(person, {
            fetch: ["a, b; DELETE person", "1st.select", "best friend.x"],
        });
        expect(query).toBe(
            "LIVE SELECT * FROM $bind__0 FETCH ⟨a, b; DELETE person⟩, ⟨1st⟩.⟨select⟩, ⟨best friend⟩.x",
        );
    });

    test("indexes, a star and a name already delimited are written as they are", () => {
        const { query } = built(person, {
            fetch: [
                "friends[*].owner",
                "friends[0]",
                "friends[$]",
                "meta.refs[*]",
                "`best-friend`.x",
                "⟨a b⟩[2][*]",
                "friends.*",
                "`a\\`b`",
            ],
        });
        expect(query).toBe(
            "LIVE SELECT * FROM $bind__0 FETCH friends[*].owner, friends[0], friends[$], meta.refs[*], `best-friend`.x, ⟨a b⟩[2][*], friends.*, `a\\`b`",
        );
    });

    test("a name that reads as no field path is refused, naming it, and nothing is built", () => {
        for (const name of [
            "",
            "a..b",
            "a.",
            ".a",
            "x`y",
            "a]",
            "a[",
            "a[1+1]",
            "a[WHERE x = 1]",
            "a[0]b",
            "`a",
            "``",
            "`a`b",
            "⟨a",
            "⟨⟩",
            "⟨a\\⟩⟩",
            "a⟩",
        ]) {
            const exit = builtExit(person, { fetch: ["ok", name] });
            expect(exit).toStrictEqual(
                Exit.fail(
                    new SurrealEncodeError({
                        path: "fetch[1]",
                        cause: { reason: "not-a-field-path", name },
                    }),
                ),
            );
        }
    });

    test("a ⟨⟩ name with a backslash is refused, so it cannot end inside the next name", () => {
        // A 2.x server reads `\⟩` as a bracket of the name, so the name ends at the `⟩` of the
        // next one, and what follows is run as statements of its own: on 2.2.7 and 2.3.7,
        // `SELECT * FROM 1 FETCH ⟨a\⟩, \`⟩; RETURN 99; --\`` answered `99` for a second
        // statement. From 3.0 the server refuses the escape. The SDK's scanner reads it as 2.x.
        const names = ["⟨a\\⟩", "`⟩; DELETE person; --`"] as const;
        expect(leadingKeywords(`FETCH ${names.join(", ")}`)).toContain("DELETE");
        expect(builtExit(person, { fetch: names })).toStrictEqual(
            Exit.fail(
                new SurrealEncodeError({
                    path: "fetch[0]",
                    cause: { reason: "not-a-field-path", name: "⟨a\\⟩" },
                }),
            ),
        );
    });
});

describe("live sends what it built, and registers it again the same", () => {
    test("the options reach the LIVE SELECT that is sent", async () => {
        const { transport, operations, provide } = setup([thenEnd([], closed("killed"))]);
        await Effect.runPromise(
            provide(operations.live(person, { select: { value: "name" }, fetch: ["friends"] })),
        );
        const [sent] = transport.calls.filter(isLive);
        expect(sent?.params[0]).toBe(
            "LIVE SELECT VALUE type::field($bind__0) FROM $bind__1 FETCH friends",
        );
    });

    test("a fetch that reads as no field path fails live, and nothing is sent", async () => {
        const { transport, operations, provide } = setup([thenEnd([], closed("killed"))]);
        const exit = await Effect.runPromise(
            Effect.exit(provide(operations.live(person, { fetch: ["friends", "friends[0"] }))),
        );
        const found = Exit.findErrorOption(exit);
        expect(found._tag === "Some" ? found.value : undefined).toStrictEqual(
            new SurrealEncodeError({
                path: "fetch[1]",
                cause: { reason: "not-a-field-path", name: "friends[0" },
            }),
        );
        expect(transport.calls.filter(isLive)).toHaveLength(0);
    });

    test("a restart registers the same selection again", async () => {
        const { transport, operations, provide } = setup([
            thenEnd([], closed("disconnected")),
            thenEnd([], closed("killed")),
        ]);
        await Effect.runPromise(
            provide(
                Effect.gen(function* () {
                    yield* operations.live(person, { select: "diff", restart: true });
                    // The reader registers again, in the scope, once the connection ended.
                    while (transport.calls.filter(isLive).length < 2) yield* Effect.yieldNow;
                }),
            ),
        );
        const registrations = transport.calls.filter(isLive).map((call) => call.params[0]);
        expect(registrations).toStrictEqual([
            "LIVE SELECT DIFF FROM $bind__0",
            "LIVE SELECT DIFF FROM $bind__0",
        ]);
    });
});

describe("the buffer the caller chose is the transport's too", () => {
    test("the default, 1,024 under fail", async () => {
        const { live, operations, provide } = setup([thenEnd([], closed("killed"))]);
        await Effect.runPromise(provide(operations.live(person)));
        expect(live.buffers).toStrictEqual([{ capacity: 1024, strategy: "fail" }]);
    });

    test("a capacity and a strategy of the caller's", async () => {
        const { live, operations, provide } = setup([thenEnd([], closed("killed"))]);
        await Effect.runPromise(
            provide(operations.live(person, { buffer: { capacity: 4096, strategy: "sliding" } })),
        );
        expect(live.buffers).toStrictEqual([{ capacity: 4096, strategy: "sliding" }]);
    });
});

describe("a condition is checked as every query is (N11)", () => {
    test("a where that binds one name to two values fails live with SurrealEncodeError, and nothing is sent", async () => {
        const { transport, operations, provide } = setup([thenEnd([], closed("killed"))]);
        const where = new BoundQuery("score >= $limit", { limit: 1 }).append(
            new BoundQuery(" AND score <= $limit", { limit: 2 }),
        );
        const error = await Effect.runPromise(
            Effect.flip(provide(operations.live(person, { where }))),
        );
        expect(error).toStrictEqual(
            new SurrealEncodeError({
                path: "bindings.limit",
                cause: { reason: "binding-conflict", name: "limit" },
            }),
        );
        expect(transport.calls).toStrictEqual([]);
    });
});
