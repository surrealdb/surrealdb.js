/**
 * Ported from 2.x `integration/structured-errors.test.ts`. Each of the server's error kinds is a
 * tagged error of its own (decision 25), read from the kind the server sends and never from its
 * message; the server's code, message and details are kept on it, and `statement` says which
 * statement of a query failed. A query fails as a whole on its first failed statement, so 2.x's
 * `responses()` of a failed statement is read here as the query's failure. The answer of each
 * statement of a query that failed is recorded on the file's row of `v3/PARITY.md`.
 *
 * A refused sign-in is `SurrealAuthenticationError`, which keeps the server's detail; it runs
 * over WebSocket and HTTP, as an engine has no users. The rest run on every target.
 */
import { expect } from "bun:test";
import { Surreal, type SurrealError } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { remoteTargets, run, suite } from "../harness.ts";
import { streaming, structuredErrors } from "../server-version.ts";

/** The failure of a call, which must have failed. */
const failureOf = <A, R>(effect: Effect.Effect<A, SurrealError, R>) =>
    Effect.gen(function* () {
        const exit = yield* Effect.exit(effect);
        const error = Exit.findErrorOption(exit);
        if (error._tag === "None") return yield* Effect.die("expected a failure");
        return error.value;
    });

run(
    suite({
        name: "structured server errors on a server",
        targets: remoteTargets,
        tests: [
            {
                name: "invalid credentials",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(
                        db.signin({ username: "invalid", password: Redacted.make("invalid") }),
                    );
                    expect(error._tag).toBe("SurrealAuthenticationError");
                    expect(error).toMatchObject({
                        message: "There was a problem with authentication",
                        details: { kind: "InvalidAuth" },
                    });
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "structured server errors",
        tests: [
            {
                name: "invalid syntax",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(db.query("SEL ECT * FORM person"));
                    expect(error._tag).toBe("SurrealValidationError");
                    expect(error).toMatchObject({
                        code: -32000,
                        message:
                            "Parse error: Unexpected token `an identifier`, expected Eof\n" +
                            " --> [1:5]\n" +
                            "  |\n" +
                            "1 | SEL ECT * FORM person\n" +
                            "  |     ^^^\n",
                    });
                }),
            },
            {
                name: "schema violation",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE FIELD age ON person TYPE int");
                    const error = yield* failureOf(
                        db.query(`CREATE person:1 SET age = "not a number"`),
                    );
                    // 4.0 reclassified a field that fails to coerce as the caller's mistake.
                    const major = Number(
                        (yield* db.version).replace(/^surrealdb-/, "").split(".")[0],
                    );
                    expect(error._tag).toBe(
                        major >= 4 ? "SurrealValidationError" : "SurrealServerInternalError",
                    );
                    expect(error).toMatchObject({
                        code: 0,
                        statement: 0,
                        message:
                            "Couldn't coerce value for field `age` of `person:1`: Expected `int` but found `'not a number'`",
                    });
                }),
            },
            {
                name: "non-existent function",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(db.query("RETURN fn::does_not_exist()"));
                    expect(error._tag).toBe("SurrealServerInternalError");
                    expect(error).toMatchObject({
                        code: 0,
                        message:
                            "Function 'fn::does_not_exist' not found: The function 'fn::does_not_exist' does not exist",
                    });
                }),
            },
            {
                name: "user throw",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(db.query(`THROW "custom user error"`));
                    expect(error._tag).toBe("SurrealThrownError");
                    expect(error).toMatchObject({
                        code: 0,
                        message: "An error occurred: custom user error",
                        details: undefined,
                    });
                }),
            },
            {
                name: "duplicate record",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(`CREATE person:dup SET name = "first"`);
                    const error = yield* failureOf(
                        db.query(`CREATE person:dup SET name = "second"`),
                    );
                    expect(error._tag).toBe("SurrealAlreadyExistsError");
                    expect(error).toMatchObject({
                        code: 0,
                        message: "Database record `person:dup` already exists",
                        details: { kind: "Record", details: { id: "person:dup" } },
                    });
                }),
            },
            {
                name: "a failed statement of several names its place",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(db.query(`RETURN 1; THROW "fail"; RETURN 3`));
                    expect(error._tag).toBe("SurrealThrownError");
                    expect(error).toMatchObject({
                        statement: 1,
                        message: "An error occurred: fail",
                    });
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "structured server errors of a stream",
        needs: ["streaming"],
        tests: [
            {
                name: "a stream fails with the statement's error",
                server: streaming,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(
                        Stream.runDrain(db.queryRows(`THROW "stream error"`)),
                    );
                    expect(error._tag).toBe("SurrealThrownError");
                    expect(error).toMatchObject({ message: "An error occurred: stream error" });
                }),
            },
        ],
    }),
);
