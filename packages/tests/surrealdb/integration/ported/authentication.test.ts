/**
 * Ported from 2.x `integration/authentication.test.ts`, over WebSocket and HTTP: users and access
 * methods exist only on a server. Each test defines what it signs in with in its own database.
 *
 * 3.0's tokens are `Redacted` (decision 29), so a token is checked by its kind, not as text. What
 * 3.0 does not have, auth events, `auth()`, `revoke`, a bearer key sign-in and authenticating
 * with a refresh token, is recorded on the file's row of `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { AccessName, DateTime, RecordId, Surreal } from "surrealdb";
import { remoteTargets, run, suite, Target } from "../harness.ts";
import { type ServerGate, serverBefore, structuredErrors } from "../server-version.ts";

/**
 * A 2.x server has no `type::record`, no `WITH REFRESH` and no bearer access: there, as 2.2.2's
 * suite did, the record access is defined with `type::thing`, and the rest is not.
 */
const setup2x = `
    DEFINE TABLE user PERMISSIONS FOR select WHERE id = $auth;
    DEFINE USER IF NOT EXISTS test ON ROOT PASSWORD 'test' ROLES OWNER DURATION FOR TOKEN 61s;
    DEFINE ACCESS user ON DATABASE TYPE RECORD
        SIGNUP ( CREATE type::thing('user', $id) )
        SIGNIN ( SELECT * FROM type::thing('user', $id) )
        DURATION FOR TOKEN 61s;
`;

/** Bearer access and refresh tokens: SurrealDB 3.0.0 and later have them. */
const bearer: ServerGate = {
    from: "3.0.0",
    reason: "the server has no bearer access and no WITH REFRESH, as 2.2.2 gated too",
};

const setup = Effect.gen(function* () {
    const db = yield* Surreal;
    if (serverBefore("3.0.0")) {
        yield* db.query(setup2x);
        return;
    }
    yield* db.query(`
        DEFINE TABLE user PERMISSIONS FOR select WHERE id = $auth;
        DEFINE USER IF NOT EXISTS test ON ROOT PASSWORD 'test' ROLES OWNER DURATION FOR TOKEN 61s;
        DEFINE ACCESS user ON DATABASE TYPE RECORD
            SIGNUP ( CREATE type::record('user', $id) )
            SIGNIN ( SELECT * FROM type::record('user', $id) )
            DURATION FOR TOKEN 61s;
        DEFINE ACCESS user_with_refresh ON DATABASE TYPE RECORD
            SIGNUP ( CREATE type::record('user', $id) )
            SIGNIN ( SELECT * FROM type::record('user', $id) )
            WITH REFRESH
            DURATION FOR TOKEN 61s;
        DEFINE USER IF NOT EXISTS test ON DATABASE PASSWORD 'test' ROLES OWNER DURATION FOR TOKEN 61s;
        DEFINE ACCESS bearer ON DATABASE TYPE BEARER FOR USER DURATION FOR GRANT 60s FOR TOKEN 60s;
    `);
});

/** A record sign-in or sign-up of `access` in the test's database, as user `id`. */
const record = (access: string, id: number) =>
    Effect.gen(function* () {
        const target = yield* Target;
        return {
            access: AccessName(access),
            namespace: target.namespace,
            database: target.database,
            variables: { id },
        };
    });

const isToken = (value: unknown): boolean =>
    Redacted.isRedacted(value) && typeof Redacted.value(value) === "string";

run(
    suite({
        name: "system auth",
        targets: remoteTargets,
        tests: [
            {
                name: "root signin",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const tokens = yield* db.signin({
                        username: "root",
                        password: Redacted.make("root"),
                    });
                    expect(isToken(tokens.access)).toBe(true);
                }),
            },
            {
                name: "invalid credentials",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const exit = yield* Effect.exit(
                        db.signin({ username: "invalid", password: Redacted.make("invalid") }),
                    );
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" && error.value._tag).toBe(
                        "SurrealAuthenticationError",
                    );
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "record auth",
        targets: remoteTargets,
        tests: [
            {
                name: "record signup",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const tokens = yield* db.signup(yield* record("user", 123));
                    expect(isToken(tokens.access)).toBe(true);
                }),
            },
            {
                name: "record signin",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    yield* db.create(new RecordId("user", 123));
                    const tokens = yield* db.signin(yield* record("user", 123));
                    expect(isToken(tokens.access)).toBe(true);
                }),
            },
            {
                name: "info: the session is the record it signed in as",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    yield* db.create(new RecordId("user", 123));
                    yield* db.signin(yield* record("user", 123));
                    expect(yield* db.query("RETURN $auth.id")).toStrictEqual([
                        new RecordId("user", 123),
                    ]);
                }),
            },
            {
                name: "invalidate",
                server: structuredErrors,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    yield* db.create(new RecordId("user", 123));
                    yield* db.signin(yield* record("user", 123));
                    yield* db.invalidate;
                    // The session is anonymous now, and SurrealDB 3.3 refuses an anonymous query.
                    const exit = yield* Effect.exit(db.query("RETURN $auth"));
                    const error = Exit.findErrorOption(exit);
                    expect(error._tag === "Some" && error.value._tag).toBe(
                        "SurrealNotAllowedError",
                    );
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "refresh and bearer access",
        targets: remoteTargets,
        tests: [
            {
                name: "record signup with refresh gives both tokens",
                server: bearer,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const tokens = yield* db.signup(yield* record("user_with_refresh", 123));
                    expect(isToken(tokens.access)).toBe(true);
                    expect(isToken(tokens.refresh)).toBe(true);
                }),
            },
            {
                name: "system user: a bearer grant is read with its values",
                server: bearer,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const [grant] = yield* db.query("ACCESS bearer GRANT FOR USER test");
                    expect(grant).toMatchObject({
                        ac: "bearer",
                        subject: { user: "test" },
                        type: "bearer",
                    });
                    const fields =
                        typeof grant === "object" && grant !== null ? grant : { creation: 0 };
                    expect("creation" in fields && fields.creation).toBeInstanceOf(DateTime);
                    expect("expiration" in fields && fields.expiration).toBeInstanceOf(DateTime);
                }),
            },
        ],
    }),
);
