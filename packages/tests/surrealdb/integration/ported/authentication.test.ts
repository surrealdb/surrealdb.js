/**
 * Ported from 2.x `integration/authentication.test.ts`, over WebSocket and HTTP: users and access
 * methods exist only on a server. Each test defines what it signs in with in its own database.
 *
 * 3.0's tokens are `Redacted` (decision 29), so a token is checked by its kind, not as text. The
 * 2.x cases ported elsewhere, and the one with no 3.0 form, are on the file's row of
 * `v3/PARITY.md`.
 */
import { expect } from "bun:test";
import { AccessName, Auth, DateTime, RecordId, Surreal } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { remoteClient, remoteTargets, run, suite, Target } from "../harness.ts";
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

/** 2.x's `session renewal` users: a root user and a record access whose tokens last 2 seconds. */
const renewalSetup = Effect.gen(function* () {
    const db = yield* Surreal;
    const record = serverBefore("3.0.0") ? "type::thing" : "type::record";
    yield* db.query(`
        DEFINE USER IF NOT EXISTS renewal_test ON ROOT PASSWORD 'test' ROLES OWNER DURATION FOR TOKEN 2s;
        DEFINE ACCESS IF NOT EXISTS renewal_user ON DATABASE TYPE RECORD
            SIGNUP ( CREATE ${record}('user', $id) )
            SIGNIN ( SELECT * FROM ${record}('user', $id) )
            DURATION FOR TOKEN 2s;
    `);
});

/** Runs `body` on a client of its own with `extra`, on a server; nothing on an engine. */
const ownClient = <A, E>(
    extra: Parameters<typeof remoteClient>[1],
    body: Effect.Effect<A, E, Surreal>,
) =>
    Effect.gen(function* () {
        const client = remoteClient(yield* Target, extra);
        if (client === undefined) return;
        yield* Effect.provide(body, client);
    });

run(
    suite({
        name: "session renewal",
        targets: remoteTargets,
        tests: [
            {
                name: "basic: a token of 2 seconds with a margin of 1 asks the provider again after 1",
                run: Effect.gen(function* () {
                    yield* renewalSetup;
                    let asked = 0;
                    const provider = Effect.sync(() => {
                        asked += 1;
                        return { username: "renewal_test", password: Redacted.make("test") };
                    });
                    yield* ownClient(
                        { auth: Auth.provider(provider), expiryMargin: "1 second" },
                        Effect.sleep("1500 millis"),
                    );
                    expect(asked).toBe(2);
                }),
            },
            {
                name: "invalidateOnExpiry: a provider session is invalidated a second before its token expires, not renewed",
                run: Effect.gen(function* () {
                    yield* renewalSetup;
                    let asked = 0;
                    const provider = Effect.sync(() => {
                        asked += 1;
                        return { username: "renewal_test", password: Redacted.make("test") };
                    });
                    yield* ownClient(
                        {
                            auth: Auth.provider(provider),
                            invalidateOnExpiry: true,
                            expiryMargin: "1 second",
                        },
                        Effect.gen(function* () {
                            const db = yield* Surreal;
                            expect(yield* db.accessToken).toBeDefined();
                            yield* Effect.sleep("1800 millis");
                            expect(yield* db.accessToken).toBeUndefined();
                        }),
                    );
                    expect(asked).toBe(1);
                }),
            },
            {
                name: "null result: a provider that gives no authentication leaves the session without a token",
                run: ownClient(
                    { auth: Auth.provider(Effect.succeed(undefined)) },
                    Effect.gen(function* () {
                        const db = yield* Surreal;
                        expect(yield* db.tokens.current).toBeUndefined();
                    }),
                ),
            },
        ],
    }),
);

run(
    suite({
        name: "refresh and revoke",
        targets: remoteTargets,
        tests: [
            {
                name: "record signup with refresh: refresh gives two new tokens",
                server: bearer,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const first = yield* db.signup(yield* record("user_with_refresh", 123));
                    const refresh = first.refresh;
                    if (refresh === undefined) return yield* Effect.die("no refresh token");
                    const second = yield* db.refresh({ access: first.access, refresh });
                    expect(Redacted.value(second.access)).not.toBe(Redacted.value(first.access));
                    const renewed = second.refresh;
                    expect(renewed === undefined ? undefined : Redacted.value(renewed)).not.toBe(
                        Redacted.value(refresh),
                    );
                }),
            },
            {
                name: "revoke a refresh token: it is refused after",
                server: bearer,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const tokens = yield* db.signup(yield* record("user_with_refresh", 124));
                    const refresh = tokens.refresh;
                    if (refresh === undefined) return yield* Effect.die("no refresh token");
                    yield* db.revoke(tokens);
                    const exit = yield* Effect.exit(db.refresh({ access: tokens.access, refresh }));
                    expect(Exit.isFailure(exit)).toBe(true);
                }),
            },
            {
                name: "revoke the refresh token of the session: the access token stays, and a second revoke sends nothing",
                server: bearer,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const tokens = yield* db.signup(yield* record("user_with_refresh", 125));
                    const refresh = tokens.refresh;
                    if (refresh === undefined) return yield* Effect.die("no refresh token");
                    yield* db.revoke();
                    const kept = yield* db.accessToken;
                    expect(kept === undefined ? undefined : Redacted.value(kept)).toBe(
                        Redacted.value(tokens.access),
                    );
                    const exit = yield* Effect.exit(db.refresh({ access: tokens.access, refresh }));
                    expect(Exit.isFailure(exit)).toBe(true);
                    // 2.2.2 threw here; 3.0 has no refresh token left to send, and sends nothing.
                    yield* db.revoke();
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "revoke and forked sessions",
        needs: ["sessions"],
        targets: ["ws"],
        tests: [
            {
                name: "a session forked from one with a refresh token holds the access token alone",
                server: bearer,
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* setup;
                    const tokens = yield* db.signup(yield* record("user_with_refresh", 126));
                    const forked = yield* db.fork;
                    const held = yield* forked.tokens.current;
                    expect(held === undefined ? undefined : Redacted.value(held.access)).toBe(
                        Redacted.value(tokens.access),
                    );
                    expect(held?.refresh).toBeUndefined();
                    yield* db.revoke();
                    // The forked session has no refresh token to revoke: nothing is sent.
                    yield* forked.revoke();
                    expect(yield* forked.accessToken).toBeDefined();
                }),
            },
        ],
    }),
);
