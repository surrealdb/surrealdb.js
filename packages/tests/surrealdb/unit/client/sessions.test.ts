/**
 * Run-time tests of sessions over a scripted transport: what a type cannot show.
 *
 * - The start of a session: its calls and their order, a token before the provider, and a
 *   refused token, which fails the start. A later socket's restore is the transport's
 *   (`unit/transport/restore.test.ts`).
 * - Credentials on the wire as 2.2.2 sends them, and tokens that do not print.
 * - The session's state is what its transport holds (N03): it changes only after the server has
 *   answered the call that changes it.
 */

import { describe, expect, test } from "bun:test";
import { CborCodec, RecordId } from "@surrealdb/sqon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
    AccessName,
    AccessToken,
    Database,
    Namespace,
    RefreshToken,
} from "../../../../sdk/src/Brand.ts";
import * as Capability from "../../../../sdk/src/Capability.ts";
import {
    SurrealAuthResolverError,
    SurrealNotAllowedError,
    SurrealValidationError,
} from "../../../../sdk/src/errors.ts";
import type { Route } from "../../../../sdk/src/Route.ts";
import {
    Auth,
    type RestoreCall,
    restore,
    type Session,
    type SessionOptions,
    type SessionParts,
    session,
    startOf,
    stateOf,
} from "../../../../sdk/src/Session.ts";
import {
    type Call,
    type CredentialsProvider,
    connection,
} from "../../../../sdk/src/transport/Transport.ts";
import { inspect } from "../../runtime/suites/inspect.ts";
import { scripted } from "./scripted.ts";

const wire = new CborCodec({});
const copy = (value: unknown): unknown => wire.decode<unknown>(wire.encode(value));

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const found = Cause.findErrorOption(exit.cause);
    if (found._tag === "None") throw new Error(Cause.pretty(exit.cause));
    return found.value;
};

const refusedToken = new SurrealNotAllowedError({
    code: -32002,
    message: "There was a problem with authentication",
    details: { kind: "Auth", details: { kind: "InvalidAuth" } },
    statement: undefined,
});

type Method = Parameters<RestoreCall<never>>[0];

/** A restore's calls, recorded, answered by `answer`. */
const recording = (
    answer: (method: Method) => Effect.Effect<unknown, SurrealNotAllowedError> = () =>
        Effect.succeed(null),
) => {
    const calls: Array<readonly [Method, ReadonlyArray<unknown>]> = [];
    const call: RestoreCall<SurrealNotAllowedError> = (method, params) =>
        Effect.suspend(() => {
            calls.push([method, params]);
            return answer(method);
        });
    return { calls, call };
};

const root = { username: "root", password: Redacted.make("secret") };
const token = AccessToken(Redacted.make("token-1"));

describe("the start of a session (decision 23)", () => {
    test("selects, sets and authenticates, in that order", async () => {
        const start = startOf(copy, undefined, {
            namespace: Namespace("app"),
            database: Database("main"),
            variables: { a: 1, b: 2 },
            auth: Auth.token(token),
        });
        const { calls, call } = recording();
        await Effect.runPromise(restore(start, call));
        expect(calls).toEqual([
            ["use", ["app", "main"]],
            ["let", ["a", 1]],
            ["let", ["b", 2]],
            ["authenticate", ["token-1"]],
        ]);
    });

    test("a provider signs in, asked once", async () => {
        let asked = 0;
        const start = startOf(copy, undefined, {
            auth: Auth.provider(
                Effect.sync(() => {
                    asked += 1;
                    return root;
                }),
            ),
        });
        const { calls, call } = recording((method) =>
            Effect.succeed(method === "signin" ? "token-2" : null),
        );
        await Effect.runPromise(restore(start, call));
        expect(calls).toStrictEqual([["signin", [{ user: "root", pass: "secret" }]]]);
        expect(asked).toBe(1);
    });

    test("a refused token fails the start", async () => {
        const start = startOf(copy, undefined, { auth: Auth.token(token) });
        const refusing = recording(() => Effect.fail(refusedToken));
        expect(errorOf(await Effect.runPromiseExit(restore(start, refusing.call)))).toMatchObject({
            _tag: "SurrealAuthenticationError",
            details: { kind: "InvalidAuth" },
        });
    });

    test("a provider that fails is its own error", async () => {
        const failing = new SurrealAuthResolverError({ cause: "vault sealed" });
        const start = startOf(copy, undefined, { auth: Auth.provider(Effect.fail(failing)) });
        const exit = await Effect.runPromiseExit(restore(start, recording().call));
        expect(errorOf(exit)).toBe(failing);
    });
});

/** A session over a scripted transport, as the client makes its root session. */
const client = (
    answer: Parameters<typeof scripted>[0],
    supported = true,
    provider?: CredentialsProvider,
) => {
    const script = scripted(answer);
    const state = stateOf(undefined);
    // A provider is the transport's once the client handed it over, as the start does.
    if (provider !== undefined)
        Effect.runSync(script.transport.credentials?.(undefined, provider) ?? Effect.void);
    const route: Route = {
        transport: { ...script.transport, supports: () => supported },
        session: undefined,
        transaction: undefined,
        admit: Effect.void,
    };
    // What a fork asks the connection for: the options of the new session.
    const forks: Array<SessionOptions | undefined> = [];
    const db = session(route, state, parts, (options) =>
        Effect.suspend(() => {
            forks.push(options);
            return Effect.succeed(db);
        }),
    );
    const using = <A, E>(program: (db: Session) => Effect.Effect<A, E>) =>
        Effect.runPromiseExit(program(db));
    /** What the transport holds of the session now: what the session reads (N03). */
    const held = () => Effect.runPromise(script.transport.session(undefined).current);
    return { ...script, held, forks, using };
};

/** The calls of the transaction and live-query lane are not part of these tests. */
const parts: SessionParts = {
    transaction: () => Effect.die("not under test"),
    withTransaction: () => Effect.die("not under test"),
    live: () => Effect.die("not under test"),
    liveOf: () => Effect.die("not under test"),
};

const answering = (method: string, value: unknown) => (call: Call) =>
    Effect.succeed(call.method === method ? value : null);

describe("sign-in", () => {
    test("a record sign-in sends its variables beside the access, and keeps none", async () => {
        const { calls, using } = client(answering("signin", { access: "t", refresh: "r" }));
        const exit = await using((db) =>
            db.signin({
                access: AccessName("account"),
                namespace: Namespace("app"),
                database: Database("main"),
                variables: { email: "ada@example.com" },
            }),
        );
        const tokens = Exit.isSuccess(exit) ? exit.value : undefined;
        expect(calls.at(-1)?.params).toEqual([
            { email: "ada@example.com", ac: "account", ns: "app", db: "main" },
        ]);
        expect(tokens === undefined ? undefined : Redacted.value(tokens.access)).toBe("t");
        expect(tokens?.refresh === undefined ? undefined : Redacted.value(tokens.refresh)).toBe(
            "r",
        );
    });

    test("tokens do not print, as text, as JSON or when inspected", async () => {
        const { using } = client(answering("signin", "header.payload.signature"));
        const exit = await using((db) => db.signin(root));
        const tokens = Exit.isSuccess(exit) ? exit.value : undefined;
        expect(Redacted.isRedacted(tokens?.access)).toBe(true);
        expect(`${tokens?.access}`).not.toContain("payload");
        expect(JSON.stringify(tokens)).not.toContain("payload");
        expect(inspect(tokens)).not.toContain("payload");
    });

    test("an answer with no token is a protocol error that does not hold the answer", async () => {
        const { using } = client(answering("signin", { secret: "s3cr3t" }));
        const error = errorOf(await using((db) => db.signin(root)));
        expect(error).toMatchObject({ _tag: "SurrealProtocolError", reason: "unexpected-answer" });
        expect(JSON.stringify(error)).not.toContain("s3cr3t");
    });

    test("a refused token is SurrealAuthenticationError; other refusals keep their tag", async () => {
        const refusing = client((call) =>
            call.method === "authenticate" ? Effect.fail(refusedToken) : Effect.succeed(null),
        );
        expect(errorOf(await refusing.using((db) => db.authenticate(token)))).toMatchObject({
            _tag: "SurrealAuthenticationError",
        });
        const invalid = new SurrealValidationError({
            code: -32602,
            message: "bad",
            details: undefined,
            statement: undefined,
        });
        const other = client((call) =>
            call.method === "signin" ? Effect.fail(invalid) : Effect.succeed(null),
        );
        expect(errorOf(await other.using((db) => db.signin(root)))).toBe(invalid);
    });
});

describe("the session's state", () => {
    test("changes only after the server has answered", async () => {
        const { held, using } = client((call) =>
            call.method === "let" ? Effect.fail(refusedToken) : Effect.succeed("t"),
        );
        await using((db) => db.set("a", 1));
        expect((await held())?.variables).toEqual({});
        await using((db) => db.use({ namespace: Namespace("app") }));
        await using((db) => db.signin(root));
        expect((await held())?.namespace).toBe(Namespace("app"));
        const access = (await held())?.access;
        expect(access === undefined ? undefined : Redacted.value(access)).toBe("t");
        await using((db) => db.invalidate);
        expect((await held())?.access).toBeUndefined();
    });
});

/** The fork's new session is made by the stub, so the capability is never asked for. */
const noSessions = Layer.succeed(Capability.Sessions, {
    capability: "sessions",
    connection: connection(),
    attach: Effect.die("not under test"),
    detach: () => Effect.die("not under test"),
});

const answered = (method: string, value: unknown) => (call: Call) =>
    Effect.succeed(call.method === method ? value : null);

describe("what a session shows of itself", () => {
    test("a variable is the SDK's own copy, in and out, with its value classes (N16)", async () => {
        const { calls, forks, using } = client(answered("signin", "t"));
        const given = { n: 1, who: new RecordId("person", "ada") };
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.set("reading", given);
                given.n = 2;
                const first = yield* db.variables;
                const read = first.reading;
                if (typeof read === "object" && read !== null && "n" in read) {
                    Object.assign(read, { n: 3 });
                }
                const again = yield* db.variables;
                yield* Effect.scoped(db.fork);
                return { first, again };
            }).pipe(Effect.provide(noSessions)),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        const sent = calls.find((call) => call.method === "let")?.params[1];
        expect(sent).toEqual({ n: 1, who: new RecordId("person", "ada") });
        expect(sent).not.toBe(given);
        expect(exit.value.again.reading).toEqual({ n: 1, who: new RecordId("person", "ada") });
        expect(exit.value.again.reading).not.toBe(exit.value.first.reading);
        expect(forks[0]?.variables?.reading).toEqual({ n: 1, who: new RecordId("person", "ada") });
        const held = exit.value.again.reading;
        const who =
            typeof held === "object" && held !== null && "who" in held ? held.who : undefined;
        expect(who).toBeInstanceOf(RecordId);
        expect(Object.isFrozen(given)).toBe(false);
    });

    test("use sends the namespace and the database it is given, in that order", async () => {
        const { calls, using } = client(answered("signin", "t"));
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.use({ namespace: Namespace("app"), database: Database("main") });
                return [yield* db.namespace, yield* db.database];
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(calls.map((call) => [call.method, call.params])).toEqual([["use", ["app", "main"]]]);
        expect(exit.value).toEqual([Namespace("app"), Database("main")]);
    });

    test("its state is read as the server answered it, and a copy of its variables", async () => {
        const { using } = client(answered("signin", "t"));
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.use({ namespace: Namespace("app"), database: Database("main") });
                yield* db.set("who", "ada");
                const variables = yield* db.variables;
                yield* db.set("who", "bob");
                return {
                    namespace: yield* db.namespace,
                    database: yield* db.database,
                    variables,
                    now: yield* db.variables,
                    closed: yield* db.closed,
                    id: db.id,
                };
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(exit.value).toEqual({
            namespace: Namespace("app"),
            database: Database("main"),
            variables: { who: "ada" },
            now: { who: "bob" },
            closed: false,
            id: undefined,
        });
        expect(Object.isFrozen(exit.value.variables)).toBe(true);
    });
});

describe("reset and revoke", () => {
    test("reset clears the session once the server has answered", async () => {
        const { calls, held, using } = client(answered("signin", "t"));
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.use({ namespace: Namespace("app"), database: Database("main") });
                yield* db.set("who", "ada");
                yield* db.signin(root);
                yield* db.reset;
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.at(-1)?.method).toBe("reset");
        const after = await held();
        expect(after).toMatchObject({
            namespace: undefined,
            database: undefined,
            access: undefined,
            refresh: undefined,
        });
        // `toMatchObject` takes `{}` to match any object: the variables are compared whole.
        expect(after?.variables).toEqual({});
    });

    test("revoke sends the session's tokens and forgets its refresh token", async () => {
        const { calls, held, using } = client(
            answered("signin", { access: "a-1", refresh: "r-1" }),
        );
        const exit = await using((db) => Effect.andThen(db.signin(root), db.revoke()));
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.at(-1)?.method).toBe("revoke");
        expect(calls.at(-1)?.params).toStrictEqual([{ access: "a-1", refresh: "r-1" }]);
        expect((await held())?.refresh).toBeUndefined();
        expect((await held())?.access).toBeDefined();
    });

    test("revoke with tokens sends those tokens, not the session's, and keeps its own", async () => {
        const { calls, held, using } = client(
            answered("signin", { access: "a-1", refresh: "r-1" }),
        );
        const given = {
            access: AccessToken(Redacted.make("a-2")),
            refresh: RefreshToken(Redacted.make("r-2")),
        };
        const exit = await using((db) => Effect.andThen(db.signin(root), db.revoke(given)));
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.at(-1)).toMatchObject({
            method: "revoke",
            params: [{ access: "a-2", refresh: "r-2" }],
        });
        expect((await held())?.refresh).toBeDefined();
    });

    test("authenticate as another identity lets go of the previous refresh token", async () => {
        const { calls, held, using } = client(
            answered("signin", { access: "a-1", refresh: "r-1" }),
        );
        const other = AccessToken(Redacted.make("b-1"));
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.signin(root);
                yield* db.authenticate(other);
                yield* db.revoke();
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect((await held())?.refresh).toBeUndefined();
        const access = (await held())?.access;
        expect(access === undefined ? undefined : Redacted.value(access)).toBe("b-1");
        // No refresh token is held for B, so nothing is revoked, and A's grant is not spent.
        expect(calls.map((call) => call.method)).toEqual(["signin", "authenticate"]);
    });

    test("revoke sends nothing for a session with no refresh token", async () => {
        const { calls, using } = client(answered("signin", "only-access"));
        await using((db) => Effect.andThen(db.signin(root), db.revoke()));
        expect(calls.map((call) => call.method)).toEqual(["signin"]);
    });

    test("revoke on a server before 3.0 fails with its version, and revokes nothing", async () => {
        const { calls, using } = client(
            (call) =>
                Effect.succeed(
                    call.method === "version"
                        ? "surrealdb-2.3.0"
                        : { access: "a-1", refresh: "r-1" },
                ),
            false,
        );
        const exit = await using((db) => Effect.andThen(db.signin(root), db.revoke()));
        expect(errorOf(exit)).toMatchObject({
            _tag: "SurrealUnsupportedFeatureError",
            feature: "refresh-tokens",
            version: "surrealdb-2.3.0",
        });
        expect(calls.map((call) => call.method)).toEqual(["signin", "version"]);
    });
});

describe("pgsql and mysql", () => {
    const answer = {
        statements: [
            { status: "OK", columns: [], rows: [{ n: 1 }] },
            {
                status: "ERR",
                error: {
                    message: "no",
                    severity: "ERROR",
                    sqlstate: "42P01",
                    errno: null,
                },
            },
        ],
        transaction: { status: "idle" },
    };

    test("sends the text, the variables and the options as 2.2.2 does", async () => {
        const { calls, using } = client(() => Effect.succeed(answer));
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.pgsql("SELECT 1");
                yield* db.pgsql("SELECT $1", { variables: { _1: 1 } });
                yield* db.pgsql("SELECT 1", { rowMode: "array", valueMode: "text" });
                yield* db.mysql("SELECT 1", {
                    atomic: true,
                    isolation: "serializable",
                    readOnly: true,
                });
                return yield* db.mysql(["SELECT 1", { text: "SELECT ?", vars: { _1: 2 } }], {
                    atomic: true,
                });
            }),
        );
        if (!Exit.isSuccess(exit)) throw new Error(Cause.pretty(exit.cause));
        expect(calls.map((call) => [call.method, call.params])).toEqual([
            ["pgsql", ["SELECT 1"]],
            ["pgsql", ["SELECT $1", { _1: 1 }]],
            ["pgsql", ["SELECT 1", null, { rowMode: "array", valueMode: "text" }]],
            [
                "mysql",
                ["SELECT 1", null, { atomic: true, isolation: "serializable", readOnly: true }],
            ],
            [
                "mysql",
                [["SELECT 1", { text: "SELECT ?", vars: { _1: 2 } }], null, { atomic: true }],
            ],
        ]);
        // A failed statement is an entry of the answer: the call succeeded.
        expect(exit.value.statements[1]).toMatchObject({
            status: "ERR",
            error: { sqlstate: "42P01" },
        });
    });

    test("an answer without its statements is a protocol error", async () => {
        for (const bad of [null, { statements: [{ status: "WHAT" }] }, { statements: [] }]) {
            const { using } = client(() => Effect.succeed(bad));
            expect(errorOf(await using((db) => db.pgsql("SELECT 1")))).toMatchObject({
                _tag: "SurrealProtocolError",
                reason: "unexpected-answer",
            });
        }
    });

    // N15: every field with a concrete type is checked, not asserted.
    test("an answer with any typed field malformed is a protocol error", async () => {
        const ok = { status: "OK", columns: [], rows: [] };
        const column = {
            name: "n",
            type: { name: "int4" },
            nullable: null,
            table: null,
            column: null,
        };
        const error = { message: "no", severity: "ERROR", sqlstate: "42P01", errno: null };
        const command = { tag: "SELECT 1", rows_affected: 1, last_insert_id: null, warnings: 0 };
        const of = (entry: unknown, extra: object = {}) => ({
            statements: [entry],
            transaction: { status: "idle" },
            ...extra,
        });
        const good = [
            of({ ...ok, columns: [column], command, time: "1ms", rolled_back: false }),
            of({ status: "ERR", error: { ...error, position: 3 } }),
            of(ok, { params: [{ type: { name: "int4", oid: 23 } }] }),
        ];
        for (const answer of good) {
            const { using } = client(() => Effect.succeed(answer));
            expect(Exit.isSuccess(await using((db) => db.pgsql("SELECT 1")))).toBe(true);
        }
        const bad = [
            of({ status: "ERR", error: { ...error, severity: 27 } }),
            of({ status: "ERR", error: { ...error, errno: "1" } }),
            of({ status: "ERR", error: { ...error, position: "3" } }),
            of({ ...ok, columns: [7, null] }),
            of({ ...ok, columns: [{ ...column, type: { name: 1 } }] }),
            of({ ...ok, columns: [{ ...column, nullable: "no" }] }),
            of({ ...ok, command: "SELECT 1" }),
            of({ ...ok, command: { ...command, rows_affected: "1" } }),
            of({ ...ok, rows: "rows" }),
            of({ ...ok, time: 1 }),
            of({ ...ok, rolled_back: "yes" }),
            of(ok, { params: [{ type: 23 }] }),
            { statements: [ok], transaction: { status: "idle", committed: "yes" } },
        ];
        for (const answer of bad) {
            const { using } = client(() => Effect.succeed(answer));
            expect(errorOf(await using((db) => db.pgsql("SELECT 1")))).toMatchObject({
                _tag: "SurrealProtocolError",
                reason: "unexpected-answer",
            });
        }
    });

    test("a server before 4.0 fails with SurrealUnsupportedFeatureError, and sends no text", async () => {
        const { calls, using } = client(() => Effect.succeed("surrealdb-3.3.4"), false);
        expect(errorOf(await using((db) => db.mysql("SELECT 1")))).toMatchObject({
            feature: "sql-dialects",
        });
        expect(calls.map((call) => call.method)).toEqual(["version"]);
    });
});

describe("fork", () => {
    test("asks for a session with this one's selection, variables and token, as they are now", async () => {
        const { forks, using } = client(answered("signin", "t-1"));
        await using((db) =>
            Effect.gen(function* () {
                yield* db.use({ namespace: Namespace("app"), database: Database("main") });
                yield* db.set("who", "ada");
                yield* db.signin(root);
                yield* Effect.scoped(db.fork);
            }).pipe(Effect.provide(noSessions)),
        );
        expect(forks).toHaveLength(1);
        const options = forks[0];
        expect(options?.namespace).toBe(Namespace("app"));
        expect(options?.database).toBe(Database("main"));
        expect(options?.variables).toEqual({ who: "ada" });
        expect(options?.auth?._tag).toBe("Token");
    });

    // The defect the fourth integration found: the caller signed in as someone else, then
    // invalidated, and the fork was signed in as the provider.
    test("after the caller's own sign-in, a fork is never the provider's, invalidated or not", async () => {
        const provided = Effect.succeed(root);
        for (const after of ["signin", "invalidate", "reset"] as const) {
            const { forks, using } = client(answered("signin", "t-own"), true, provided);
            await using((db) =>
                Effect.gen(function* () {
                    yield* db.signin({ ...root, username: "someone-else" });
                    if (after === "invalidate") yield* db.invalidate;
                    if (after === "reset") yield* db.reset;
                    yield* Effect.scoped(db.fork);
                }).pipe(Effect.provide(noSessions)),
            );
            const auth = forks[0]?.auth;
            expect(auth?._tag === "Provider").toBe(false);
            expect(auth?._tag).toBe(after === "signin" ? "Token" : undefined);
        }
    });

    test("a session the caller never signed in keeps its provider in a fork", async () => {
        const provided = Effect.succeed(root);
        const { forks, using } = client(answered("signin", "t-own"), true, provided);
        await using((db) => Effect.scoped(db.fork).pipe(Effect.provide(noSessions)));
        expect(forks[0]?.auth?._tag).toBe("Provider");
    });
});

describe("invalidate", () => {
    test("writes invalidate, not reset: the selection and the variables survive it", async () => {
        const { calls, held, using } = client(answered("signin", "t"));
        const exit = await using((db) =>
            Effect.gen(function* () {
                yield* db.use({ namespace: Namespace("app"), database: Database("main") });
                yield* db.set("who", "ada");
                yield* db.signin(root);
                yield* db.invalidate;
            }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.at(-1)?.method).toBe("invalidate");
        expect(calls.map((call) => call.method)).not.toContain("reset");
        expect(await held()).toMatchObject({
            namespace: Namespace("app"),
            database: Database("main"),
            variables: { who: "ada" },
            access: undefined,
        });
    });
});

describe("authenticate given what is not an AccessToken", () => {
    test("by a caller without types fails with SurrealEncodeError, and nothing is sent", async () => {
        const { calls, using } = client(answered("signin", "t"));
        for (const given of ["plain-text", { access: "a", refresh: "r" }]) {
            // type assertion: a caller without types, which the signature cannot stop.
            const token = given as unknown as AccessToken;
            const error = errorOf(await using((db) => db.authenticate(token)));
            expect(error).toMatchObject({ _tag: "SurrealEncodeError", path: "token" });
        }
        expect(calls.map((call) => call.method)).not.toContain("authenticate");
    });
});

describe("a sign-in that names a database without its namespace", () => {
    test("is refused before anything is sent, as 2.2.2's MissingNamespaceDatabaseError was", async () => {
        const { calls, using } = client(answered("signin", "t"));
        const given: ReadonlyArray<Parameters<Session["signin"]>[0]> = [
            { ...root, database: Database("main") },
            { access: AccessName("api"), key: Redacted.make("k"), database: Database("main") },
        ];
        for (const credentials of given) {
            const error = errorOf(await using((db) => db.signin(credentials)));
            expect(error).toMatchObject({ _tag: "SurrealEncodeError", path: "namespace" });
        }
        expect(calls.map((call) => call.method)).not.toContain("signin");
    });
});
