/**
 * Ported from 2.x `integration/query/gql.test.ts`. ISO GQL is served by the RPC method `gql` from
 * SurrealDB 3.2, over WebSocket and HTTP; the embedded engines do not have it, so the suite runs
 * on the remote targets only, as the 2.x suite did. Where 2.x skipped the suite on an older
 * server, each case here asserts that the call fails there, so no case passes by asserting
 * nothing.
 *
 * 2.x typed the rows with `gql<[{ name: string }[]]>`; 3.0 decodes them with a schema
 * (decision 10). `.responses()` of a `gql` query is `gqlAnswers`.
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Surreal } from "surrealdb";
import { remoteTargets, run, suite } from "../../harness.ts";
import { experimentalGql } from "../../server-version.ts";

const Names = Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]);

/** Whether the server serves `gql`: SurrealDB 3.2 and later. */
const servesGql = Effect.gen(function* () {
    const db = yield* Surreal;
    const [major = 0, minor = 0] = (yield* db.version)
        .replace(/^surrealdb-/, "")
        .split(".")
        .map(Number);
    return major > 3 || (major === 3 && minor >= 2);
});

const people = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query(
        "CREATE person:alice SET name = 'Alice', age = 30; CREATE person:bob SET name = 'Bob', age = 25;",
    );
});

run(
    suite({
        name: "gql()",
        targets: remoteTargets,
        tests: [
            {
                name: "match returns records",
                server: experimentalGql,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* people;
                    const call = db.gql("MATCH (p:person) RETURN p.name AS name ORDER BY name", {
                        decoder: Names,
                    });
                    if (!(yield* servesGql)) {
                        expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
                        return;
                    }
                    const [names] = yield* call;
                    expect(names).toEqual([{ name: "Alice" }, { name: "Bob" }]);
                }),
            },
            {
                name: "match with bound variable",
                server: experimentalGql,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* people;
                    const call = db.gql(
                        "MATCH (p:person) WHERE p.age > $min RETURN p.name AS name ORDER BY name",
                        { bindings: { min: 26 }, decoder: Names },
                    );
                    if (!(yield* servesGql)) {
                        expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
                        return;
                    }
                    const [names] = yield* call;
                    expect(names).toEqual([{ name: "Alice" }]);
                }),
            },
            {
                name: "responses reports success",
                server: experimentalGql,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("CREATE person:alice SET name = 'Alice';");
                    const call = db.gqlAnswers("MATCH (p:person) RETURN p.name AS name");
                    if (!(yield* servesGql)) {
                        expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
                        return;
                    }
                    const [answer] = yield* call;
                    expect(answer?.ok).toBe(true);
                }),
            },
        ],
    }),
);
