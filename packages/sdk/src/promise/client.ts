/**
 * `SurrealClient`: the client of the core, run by one `ManagedRuntime` (decision 14). There is no
 * second implementation: each method runs the core's own operation and settles a Promise from its
 * exit (`run.ts`), and each stream is an async iterable (`iterate.ts`).
 *
 * The client's layer is built in a scope of the facade's own, on that runtime, and not as the
 * runtime's layer. Closing then goes in the order decision 22 needs: first new calls are refused,
 * then the client's scope closes, so the connection settles every call in flight with its own
 * error and every session, stream and live query ends, then those calls are awaited, and only
 * then is the runtime disposed. A runtime made from the layer would interrupt the calls in flight
 * before the connection could tell them what happened to them.
 */

import {
    Auth,
    type BoundQuery,
    type Capability,
    type Connection,
    type Tokens as CoreTokens,
    type Transport as CoreTransport,
    type Database,
    type ExportOptions,
    type HttpConfig,
    type HttpUrl,
    type ImportInput,
    type ImportOptions,
    jsonify,
    type LayerConfig,
    type LiveHandle,
    type MlExportOptions,
    type ModelExportOptions,
    type Namespace,
    type ServerFeature,
    type Session,
    type SqlExportOptions,
    type StartupFailure,
    Surreal,
    SurrealAuthResolverError,
    type SurrealConfig,
    SurrealEncodeError,
    type SurrealError,
    type SurrealTransport,
    Table,
    type TransactionHandle,
    type TransactionOptions,
    type WebSocketConfig,
    type WebSocketUrl,
    expr as written,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import type * as StandardSchema from "effect/StandardSchema";
import * as Stream from "effect/Stream";
import {
    type Builder,
    type Chained,
    CreateBuilder,
    InsertBuilder,
    QueryBuilder,
    RunBuilder,
    SelectBuilder,
    type Start,
    UpdateBuilder,
    unchained,
    WriteBuilder,
} from "./builder.ts";
import { ended, iterate, Loop, type SurrealIterable } from "./iterate.ts";
import {
    type AccessTokenInput,
    accessTokenOf,
    type CredentialsInput,
    credentialsOf,
    isCoreAuth,
    isToken,
    type NameInput,
    type PromiseTransactionOptions,
    providedAuthOf,
    type ReconnectInput,
    type RefreshableTokensInput,
    reconnectOf,
    refreshableTokensOf,
    resendPendingOf,
    retryConflictsOf,
    type TokensInput,
    tokensOf,
} from "./plain.ts";
import {
    type CallOptions,
    provided,
    providedStream,
    Runner,
    Shared,
    type SurrealPromise,
    settle,
    Thrown,
} from "./run.ts";
import { accessTokenFrom, refreshTokenFrom, type Tokens, tokensFrom } from "./secret.ts";
import type * as Transport from "./transport.ts";
import type {
    LiveSubscription,
    MissingService,
    PromiseAuth,
    PromiseClient,
    PromiseQueryable,
    PromiseSessionHandle,
} from "./types.ts";

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

/** A method's options, parted into the facade's own and the operation's. */
interface Parted {
    readonly call: CallOptions;
    /** What the operation takes, or nothing when only `signal` and `timeout` were given. */
    readonly rest: object | undefined;
}

/** `F`, with a field given as `undefined` absent. */
type Overlaid<O, F> = Omit<O, keyof F> & { readonly [K in keyof F]?: Exclude<F[K], undefined> };

/** True when an object is a plain one, whose options are all its own fields. */
const isPlain = (value: object): boolean => {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

/**
 * `options` with `fields` in place of its own, and a field given as `undefined` left out.
 *
 * Never a copy: a copy holds only the fields it can list, so it would lose a decoder that is a
 * getter of a class, one inherited, or an own field that is not enumerable, and a getter that
 * reads a private field fails on a copy (review findings F09 and N07). The core reads each option
 * by its name, so it is given a view of the caller's own object, with `fields` in front.
 *
 * The view is a proxy with a target of its own, an empty object that is never frozen, and every
 * trap reads the caller's object or `fields` by name. A proxy over the caller's object would be
 * bound by its invariants: of a frozen object it could neither hide `signal` nor give another
 * `auth`, and each read of such a field would throw a `TypeError` (finding A-R12). So every field
 * the view lists is configurable, which an extensible target allows.
 */
/**
 * The fields of an options object: its own, then those of its prototypes up to a plain object's,
 * each once. The prototype of a class lists its methods and `constructor`, which are no options:
 * only its getters are taken from it.
 */
const listed = (options: object): ReadonlyArray<string | symbol> => {
    const keys = new Set<string | symbol>(Reflect.ownKeys(options));
    for (
        let prototype: object | null = Reflect.getPrototypeOf(options);
        prototype !== null && prototype !== Object.prototype;
        prototype = Reflect.getPrototypeOf(prototype)
    ) {
        for (const key of Reflect.ownKeys(prototype)) {
            const descriptor = Reflect.getOwnPropertyDescriptor(prototype, key);
            if (
                descriptor !== undefined &&
                (descriptor.get !== undefined || typeof descriptor.value !== "function")
            ) {
                keys.add(key);
            }
        }
    }
    return [...keys];
};

const overlay = <O extends object, F extends object>(options: O, fields: F): Overlaid<O, F> => {
    const own = (key: PropertyKey): key is string =>
        typeof key === "string" && Object.hasOwn(fields, key);
    const given = (key: string): boolean => Reflect.get(fields, key) !== undefined;
    return new Proxy(Object.create(null), {
        get: (_view, key) =>
            own(key) ? Reflect.get(fields, key) : Reflect.get(options, key, options),
        has: (_view, key) => (own(key) ? given(key) : Reflect.has(options, key)),
        // The caller's fields, its own and those it inherits, but those `fields` hides, then
        // each field of `fields` given. An inherited field, such as a getter of a class, is
        // listed as the view's own, so that a reader that lists the options finds it too.
        ownKeys: () => [
            ...listed(options).filter((key) => !own(key)),
            ...Reflect.ownKeys(fields).filter((key) => own(key) && given(key)),
        ],
        getOwnPropertyDescriptor: (_view, key) => {
            if (own(key) ? !given(key) : !listed(options).includes(key)) return undefined;
            const descriptor = own(key)
                ? undefined
                : Reflect.getOwnPropertyDescriptor(options, key);
            return {
                value: own(key) ? Reflect.get(fields, key) : Reflect.get(options, key, options),
                writable: false,
                // An own field keeps whether it is listed; an inherited one is listed.
                enumerable: descriptor?.enumerable ?? true,
                configurable: true,
            };
        },
        getPrototypeOf: () => Reflect.getPrototypeOf(options),
        // The view is read, never written.
        set: () => false,
        defineProperty: () => false,
        deleteProperty: () => false,
    }) as Overlaid<O, F>; // type assertion: the view has every field of `options` but those of `fields`, which it reads from `fields`
};

/** The facade's own options, which the core is not given. */
const callFields = { signal: undefined, timeout: undefined } as const;

/** A transaction's options, with `retryConflicts` as the core takes it. */
const retrying = <O extends PromiseTransactionOptions & CallOptions>(options: O) =>
    overlay(options, { retryConflicts: retryConflictsOf(options.retryConflicts) });

/** The same, with the call's own `requestTimeout`: those of an operation. */
const operationFields = {
    signal: undefined,
    timeout: undefined,
    requestTimeout: undefined,
} as const;

const part = (options: (CallOptions & object) | undefined): Parted => {
    if (options === undefined) return { call: {}, rest: undefined };
    const call = {
        signal: options.signal,
        timeout: options.timeout,
        requestTimeout: options.requestTimeout,
    };
    // A plain object that holds only the call's own fields, enumerable or not, is no options.
    const onlyCall =
        isPlain(options) &&
        Reflect.ownKeys(options).every((key) => Object.hasOwn(operationFields, key));
    return { call, rest: onlyCall ? undefined : overlay(options, operationFields) };
};

/**
 * A core operation as it is at run time: one function, whichever of its forms the caller's type
 * chose. The facade's own forms give each caller its exact type, and the type tests compare each
 * with the core's.
 *
 * Not checked here (decision 32, finding F05): the facade calls the core by name, so the compiler
 * does not read the core's body through this function or through the casts to the public types
 * below. Those casts state the facade's types; what holds them to the core's are the equality
 * tests of `typecheck/promise/surface.ts`, which compare each form's success and error union with
 * the core's declared ones, and the core's own check of each body against what it declares.
 */
type Operation<A> = (this: unknown, ...args: ReadonlyArray<unknown>) => A;

const operation = <A>(target: object, name: string): Operation<A> =>
    Reflect.get(target, name) as Operation<A>; // type assertion: every name passed is an operation of the core's `Queryable` or `Session`, whose overloads are one function at run time; the body behind the name is not checked here (see above)

/** Calls an operation with its positional arguments, and the options when there are any. */
const call = <A>(target: object, name: string, positional: ReadonlyArray<unknown>, rest?: object) =>
    operation<A>(target, name).apply(
        target,
        rest === undefined ? [...positional] : [...positional, rest],
    );

/**
 * The core's `Auth` for what the facade takes. A function becomes a credentials provider, asked
 * each time the core asks it, and a throw or a rejection becomes `SurrealAuthResolverError`. A
 * token, as a string or the core's, is authenticated with as it is. Credentials become a provider
 * that always gives them, so the session signs in with them again whenever it must, as 2.2.2's
 * `authentication` did. The core's own `Auth` passes through.
 */
const authOf = (auth: PromiseAuth): Auth => {
    if (typeof auth === "function") {
        return Auth.provider(
            Effect.tryPromise({
                try: () => Promise.resolve(auth()).then(providedAuthOf),
                catch: (cause) => new SurrealAuthResolverError({ cause }),
            }),
        );
    }
    // A `Redacted` given as `auth` is an access token, as the type says.
    if (isToken(auth)) return Auth.token(accessTokenOf(auth));
    if (isCoreAuth(auth)) return auth;
    const provided = providedAuthOf(auth);
    return Auth.provider(Effect.succeed(provided));
};

/** Options whose `auth` the facade takes, with the core's `Auth` in its place. */
const withAuth = <O extends { readonly auth?: PromiseAuth | undefined }>(
    options: O,
): Overlaid<O, { readonly auth: Auth | undefined }> =>
    overlay(options, { auth: options.auth === undefined ? undefined : authOf(options.auth) });

type AnyEffect = Effect.Effect<unknown, SurrealError>;

// ---------------------------------------------------------------------------------------------
// 2.2.2's positional data
// ---------------------------------------------------------------------------------------------

/**
 * The options of a call that takes 2.2.2's data as its own argument, with the data as the option
 * `field`. The data is always the data, whatever keys it has, and the options come after it.
 */
const withData = (
    options: (CallOptions & object) | undefined,
    field: string,
    data: unknown,
): (CallOptions & object) | undefined =>
    data === undefined ? options : overlay(options ?? {}, { [field]: data });

/** Options given as a value of no known type: an object, or none. */
const optionsOf = (value: unknown): (CallOptions & object) | undefined =>
    typeof value === "object" && value !== null ? value : undefined;

/**
 * `run`'s arguments checked by the schema its chain gave, before anything is sent: what the
 * schema gives is what is sent, and arguments it refuses fail the call with `SurrealEncodeError`.
 * A schema whose validation throws is a defect of the schema, as a decoder's is.
 */
const checkedArguments = (
    schema: StandardSchema.StandardSchemaV1<unknown, unknown> | undefined,
    args: unknown,
): Effect.Effect<unknown, SurrealEncodeError> =>
    schema === undefined
        ? Effect.succeed(args)
        : Effect.flatMap(
              Effect.sync(() => schema["~standard"].validate(args ?? [])),
              (pending) =>
                  Effect.flatMap(
                      "value" in pending || "issues" in pending
                          ? Effect.succeed(pending)
                          : Effect.promise(() => pending),
                      (result) =>
                          result.issues === undefined
                              ? Effect.succeed(result.value)
                              : Effect.fail(
                                    new SurrealEncodeError({ path: "args", cause: result.issues }),
                                ),
                  ),
          );

/** The options a builder's chain laid over those its call was given. */
const withChain = (
    options: (CallOptions & object) | undefined,
    chained: Chained,
): (CallOptions & object) | undefined =>
    Reflect.ownKeys(chained.options).length === 0
        ? options
        : overlay(options ?? {}, chained.options);

/** The facade's tokens for what a sign-in or a refresh answered: the core's tokens. */
const givenTokens = (tokens: unknown): Tokens => tokensFrom(tokens as CoreTokens); // type assertion: `signin`, `signup` and `refresh` answer with the core's `Tokens`

/** The facade's tokens for the core's, or none. */
const maybeTokens = (tokens: CoreTokens | undefined): Tokens | undefined =>
    tokens === undefined ? undefined : tokensFrom(tokens);

/** A restore's report, with the facade's tokens for the core's. */
const restoredFrom = (report: CoreTransport.Restored): Transport.Restored => {
    const { access, refresh, ...rest } = report;
    if (access === undefined && refresh === undefined) return rest;
    return {
        ...rest,
        ...(access === undefined ? {} : { access: accessTokenFrom(access) }),
        ...("refresh" in report
            ? { refresh: refresh === undefined ? undefined : refreshTokenFrom(refresh) }
            : {}),
    };
};

/** The reports of each session's last restore, with the facade's tokens. */
const restoredOf = (
    reports: ReadonlyArray<CoreTransport.Restored>,
): ReadonlyArray<Transport.Restored> => reports.map(restoredFrom);
type AnyStream = Stream.Stream<unknown, SurrealError>;

// ---------------------------------------------------------------------------------------------
// The calls a session and a transaction share
// ---------------------------------------------------------------------------------------------

class QueryableFacade {
    constructor(
        protected readonly target: object,
        protected readonly runner: Runner,
    ) {}

    /** Runs one operation that answers with an Effect, its answer given as `answer` makes it. */
    protected one(
        name: string,
        positional: ReadonlyArray<unknown>,
        options?: CallOptions & object,
        answer: (value: unknown) => unknown = (value) => value,
    ): SurrealPromise<unknown, SurrealError> {
        const { call: own, rest } = part(options);
        const target = this.target;
        return this.runner.run(
            provided(
                Effect.map(
                    Effect.suspend(() => call<AnyEffect>(target, name, positional, rest)),
                    answer,
                ),
            ),
            own,
        );
    }

    /**
     * Starts one operation with what a builder's chain added: its options laid over the caller's,
     * a condition written from its expression before anything is sent, and the answer made of
     * JSON values when it asked for them.
     */
    protected chained(
        name: string,
        positional: ReadonlyArray<unknown>,
        options?: CallOptions & object,
    ): Start {
        const target = this.target;
        return this.chainedBy((rest) => call<AnyEffect>(target, name, positional, rest), options);
    }

    /** As `chained`, with the call made by `send` from the options and what the chain added. */
    protected chainedBy(
        send: (rest: object | undefined, chained: Chained) => AnyEffect,
        options?: CallOptions & object,
    ): Start {
        const runner = this.runner;
        return (chained: Chained) => {
            const { call: own, rest } = part(withChain(options, chained));
            const sent = (where?: BoundQuery) =>
                send(where === undefined ? rest : overlay(rest ?? {}, { where }), chained);
            const answered = chained.expression
                ? Effect.flatMap(written(chained.expression), sent)
                : Effect.suspend(() => sent());
            return runner.run(
                provided(chained.json ? Effect.map(answered, jsonify) : answered),
                own,
            );
        };
    }

    /** Opens one operation that answers with a Stream. */
    protected many(
        name: string,
        positional: ReadonlyArray<unknown>,
        options?: CallOptions & object,
    ): SurrealIterable<unknown, SurrealError> {
        const { call: own, rest } = part(options);
        const target = this.target;
        return iterate(
            this.runner,
            providedStream(Stream.suspend(() => call<AnyStream>(target, name, positional, rest))),
            own,
        );
    }

    readonly execute = (
        statement: object,
        args: ReadonlyArray<unknown>,
        options?: CallOptions,
    ): SurrealPromise<unknown, SurrealError> => this.one("execute", [statement, ...args], options);

    readonly query = (
        query: unknown,
        bindings?: unknown,
        third?: CallOptions & object,
    ): Builder => {
        const options = withData(third, "bindings", bindings);
        const results = this.chained("query", [query], options);
        const answers = this.chained("queryAnswers", [query], options);
        return new QueryBuilder(
            (chained) => (chained.answers ? answers(chained) : results(chained)),
            unchained,
            (name, chained) => this.many(name, [query], withChain(options, chained)),
        );
    };
    readonly queryRows = (query: unknown, options?: CallOptions & object) =>
        this.many("queryRows", [query], options);
    readonly gql = (query: unknown, bindings?: unknown, third?: CallOptions & object) =>
        this.one("gql", [query], withData(third, "bindings", bindings));
    readonly queryAnswers = (query: unknown, options?: CallOptions & object) =>
        this.one("queryAnswers", [query], options);
    readonly gqlAnswers = (query: unknown, options?: CallOptions & object) =>
        this.one("gqlAnswers", [query], options);
    readonly queryTraced = (query: unknown, options?: CallOptions & object) =>
        this.one("queryTraced", [query], options);
    readonly queryStream = (query: unknown, options?: CallOptions & object) =>
        this.many("queryStream", [query], options);

    readonly queryStatements = (query: unknown, options?: CallOptions & object) =>
        this.many("queryStatements", [query], options);
    readonly auth = (options?: CallOptions & object) => this.one("auth", [], options);
    readonly select = (what: unknown, options?: CallOptions & object): Builder =>
        new SelectBuilder(this.chained("select", [what], options), unchained);
    readonly create = (what: unknown, options?: CallOptions & object): Builder =>
        new CreateBuilder(this.chained("create", [what], options), unchained);
    readonly upsert = (what: unknown, options?: CallOptions & object): Builder =>
        new UpdateBuilder(this.chained("upsert", [what], options), unchained);
    readonly update = (what: unknown, options?: CallOptions & object): Builder =>
        new UpdateBuilder(this.chained("update", [what], options), unchained);
    /** `insert(table, data, options)`, or `insert(data, options)` without a table. */
    readonly insert = (first: unknown, second?: unknown, third?: CallOptions & object): Builder =>
        new InsertBuilder(
            first instanceof Table
                ? this.chained("insert", [first], overlay(third ?? {}, { content: second ?? [] }))
                : this.chained("insert", [], overlay(optionsOf(second) ?? {}, { content: first })),
            unchained,
        );
    readonly delete = (what: unknown, options?: CallOptions & object): Builder =>
        new WriteBuilder(this.chained("delete", [what], options), unchained);
    readonly relate = (
        from: unknown,
        edge: unknown,
        to: unknown,
        fourth?: unknown,
        fifth?: CallOptions & object,
    ): Builder =>
        new WriteBuilder(
            this.chained("relate", [from, edge, to], withData(fifth, "content", fourth)),
            unchained,
        );
    /**
     * `run(name, args, options)`, or 2.2.2's `run(name, version, args, options)`, whose version is
     * the option `functionVersion`. A session's core sends the server's `run`, a transaction's a
     * statement. The arguments are checked by the chain's schema first, when it gave one.
     */
    readonly run = (name: string, second?: unknown, third?: unknown, fourth?: unknown): Builder => {
        const versioned = typeof second === "string";
        const args = versioned ? third : second;
        const given = optionsOf(versioned ? fourth : third);
        const options = versioned ? overlay(given ?? {}, { functionVersion: second }) : given;
        const target = this.target;
        return new RunBuilder(
            this.chainedBy(
                (rest, chained) =>
                    Effect.flatMap(checkedArguments(chained.arguments, args), (checked) =>
                        call<AnyEffect>(
                            target,
                            "run",
                            rest === undefined && checked === undefined
                                ? [name]
                                : [name, checked === undefined ? [] : checked],
                            rest,
                        ),
                    ),
                options,
            ),
            unchained,
        );
    };
    readonly api = (options?: object) =>
        new ApiFacade(
            operation<object>(this.target, "api").call(this.target, options),
            this.runner,
        );
}

/**
 * The facade of one API value: each call runs the core's call of the same name, and `header`
 * gives the facade of the new value the core's `header` gives.
 */
class ApiFacade {
    constructor(
        private readonly target: object,
        private readonly runner: Runner,
    ) {}

    private one(
        name: string,
        positional: ReadonlyArray<unknown>,
        options?: CallOptions & object,
    ): SurrealPromise<unknown, SurrealError> {
        const { call: own, rest } = part(options);
        const target = this.target;
        return this.runner.run(
            provided(Effect.suspend(() => call<AnyEffect>(target, name, positional, rest))),
            own,
        );
    }

    readonly header = (name: string, value: string | null) =>
        new ApiFacade(
            operation<object>(this.target, "header").call(this.target, name, value),
            this.runner,
        );
    readonly invoke = (path: string, request?: CallOptions & object) =>
        this.one("invoke", [path], request);
    readonly get = (path: string, options?: CallOptions & object) =>
        this.one("get", [path], options);
    readonly post = (path: string, options?: CallOptions & object) =>
        this.one("post", [path], options);
    readonly put = (path: string, options?: CallOptions & object) =>
        this.one("put", [path], options);
    readonly delete = (path: string, options?: CallOptions & object) =>
        this.one("delete", [path], options);
    readonly patch = (path: string, options?: CallOptions & object) =>
        this.one("patch", [path], options);
    readonly trace = (path: string, options?: CallOptions & object) =>
        this.one("trace", [path], options);
}

/** The facade of a queryable, under its public type. */
const queryable = <S>(facade: QueryableFacade): PromiseQueryable<S> =>
    facade as unknown as PromiseQueryable<S>; // type assertion: the facade's methods take every form of `PromiseQueryable` and run the core's operation of the same name, which the type tests and the unit tests compare; the core's body is not checked here (see `Operation`)

// ---------------------------------------------------------------------------------------------
// Live queries
// ---------------------------------------------------------------------------------------------

class Subscription {
    #killed: Promise<void> | undefined;

    constructor(
        private readonly handle: LiveHandle<unknown, SurrealError>,
        private readonly runner: Runner,
        private readonly scope: Scope.Closeable,
        private readonly signal: AbortSignal | undefined,
    ) {}

    readonly id = (options?: CallOptions): SurrealPromise<unknown, never> =>
        this.runner.run(this.handle.id.current, options);

    readonly ids = (options?: CallOptions): SurrealIterable<unknown, never> =>
        iterate(this.runner, this.handle.id.changes, options);

    [Symbol.asyncIterator](): AsyncIterator<unknown> {
        if (this.#killed !== undefined) return ended();
        return new Loop(this.runner, this.handle.events, { signal: this.signal }, this.kill);
    }

    /** Closes the query's scope, which kills it. It never rejects, and runs once. */
    readonly kill = (): Promise<void> => {
        if (this.#killed === undefined) {
            this.#killed = this.runner.release(this.scope);
        }
        return this.#killed;
    };

    [Symbol.asyncDispose](): Promise<void> {
        return this.kill();
    }
}

const subscription = <A, E>(facade: Subscription): LiveSubscription<A, E> =>
    facade as unknown as LiveSubscription<A, E>; // type assertion: the decoder's type of the events, which run time does not carry; the operation decoded them with it

/** Opens a scope under `runner`'s, and an Effect that needs one in it, closing it if that fails. */
const scoped = <A>(
    runner: Runner,
    open: Effect.Effect<A, SurrealError, Scope.Scope>,
): Effect.Effect<{ readonly scope: Scope.Closeable; readonly value: A }, SurrealError> =>
    Effect.gen(function* () {
        const scope = yield* Scope.fork(runner.scope, "sequential");
        const value = yield* open.pipe(
            Scope.provide(scope),
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        return { scope, value };
    });

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

class SessionFacade extends QueryableFacade {
    constructor(
        protected readonly session: Session,
        runner: Runner,
    ) {
        super(session, runner);
    }

    readonly use = (target: object, options?: CallOptions) => this.one("use", [target], options);
    readonly set = (name: string, value: unknown, options?: CallOptions) =>
        this.one("set", [name, value], options);
    readonly unset = (name: string, options?: CallOptions) => this.one("unset", [name], options);
    readonly signin = (credentials: CredentialsInput, options?: CallOptions) =>
        this.one("signin", [credentialsOf(credentials)], options, givenTokens);
    readonly signup = (credentials: CredentialsInput, options?: CallOptions) =>
        this.one("signup", [credentialsOf(credentials)], options, givenTokens);
    readonly authenticate = (token: AccessTokenInput, options?: CallOptions) =>
        this.one("authenticate", [accessTokenOf(token)], options);
    readonly refresh = (tokens: RefreshableTokensInput, options?: CallOptions) =>
        this.one("refresh", [refreshableTokensOf(tokens)], options, givenTokens);
    readonly invalidate = (options?: CallOptions) =>
        this.runner.run(this.session.invalidate, options);
    readonly reset = (options?: CallOptions) => this.runner.run(this.session.reset, options);
    readonly revoke = (tokens?: TokensInput, options?: CallOptions) =>
        this.one("revoke", tokens === undefined ? [] : [tokensOf(tokens)], options);
    readonly pgsql = (statements: unknown, options?: CallOptions & object) =>
        this.one("pgsql", [statements], options);
    readonly mysql = (statements: unknown, options?: CallOptions & object) =>
        this.one("mysql", [statements], options);

    /** The session on the server, read from the core's session each time. */
    get id(): unknown {
        return this.session.id;
    }
    readonly namespace = (options?: CallOptions) =>
        this.runner.run(this.session.namespace, options);
    readonly database = (options?: CallOptions) => this.runner.run(this.session.database, options);
    readonly variables = (options?: CallOptions) =>
        this.runner.run(this.session.variables, options);
    readonly accessToken = (options?: CallOptions) =>
        this.runner.run(
            Effect.map(this.session.accessToken, (token) =>
                token === undefined ? undefined : accessTokenFrom(token),
            ),
            options,
        );
    readonly tokens = (options?: CallOptions) =>
        this.runner.run(Effect.map(this.session.tokens.current, maybeTokens), options);
    readonly tokensChanges = (options?: CallOptions) =>
        iterate(this.runner, Stream.map(this.session.tokens.changes, maybeTokens), options);
    readonly using = (options?: CallOptions) =>
        this.runner.run(this.session.using.current, options);
    readonly usingChanges = (options?: CallOptions) =>
        iterate(this.runner, this.session.using.changes, options);
    readonly closed = (options?: CallOptions) => this.runner.run(this.session.closed, options);

    /** A copy of this session in a scope of its own, which `close` on the handle closes. */
    readonly fork = (options?: CallOptions) => {
        const runner = this.runner;
        const session = this.session;
        return runner
            .run(scoped(runner, provided(Effect.suspend(() => session.fork))), options)
            .then(
                ({ scope, value }): PromiseSessionHandle<never> =>
                    sessionHandle(new SessionHandleFacade(value, runner.within(scope), scope)),
            );
    };
    readonly transaction = (
        queries: ReadonlyArray<unknown>,
        options?: PromiseTransactionOptions & CallOptions,
    ) => this.one("transaction", [queries], options === undefined ? undefined : retrying(options));

    readonly withTransaction = <A>(
        body: (tx: PromiseQueryable<never>, signal: AbortSignal) => PromiseLike<A>,
        options?: PromiseTransactionOptions & CallOptions,
    ) => {
        // Read by name, as `part` does: `retryConflicts` may be a getter of a class.
        const own: CallOptions = {
            signal: options?.signal,
            timeout: options?.timeout,
            requestTimeout: options?.requestTimeout,
        };
        const rest: TransactionOptions =
            options === undefined
                ? {}
                : overlay(options, {
                      ...operationFields,
                      retryConflicts: retryConflictsOf(options.retryConflicts),
                  });
        const runner = this.runner;
        const session = this.session;
        const inBody = <Region>(tx: TransactionHandle<Region>) =>
            Effect.flatMap(Effect.context<never>(), (context) =>
                Effect.tryPromise({
                    try: (signal) =>
                        Promise.resolve(
                            body(queryable(new QueryableFacade(tx, runner.with(context))), signal),
                        ),
                    // An object the body rejected with is the body's failure as it is, the same
                    // value: the core knows a failure of a call on `tx` by its identity, and
                    // repeats a conflict behind one (decision 37). Any other value is carried.
                    catch: (thrown): object | Thrown =>
                        typeof thrown === "object" && thrown !== null ? thrown : new Thrown(thrown),
                }),
            );
        return runner.run(
            provided(Effect.suspend(() => session.withTransaction((tx) => inBody(tx), rest))),
            own,
        );
    };

    /**
     * Runs a program with the client's services and this session as `Surreal`, by the core's
     * `Surreal.withSession`: each call of the program's goes to this session, and what only the
     * connection has (`newSession`, `status`, `version`, the transfers) is the connection's. It
     * runs as every call of the facade does, with the call's `signal`, `timeout` and
     * `requestTimeout`, and settles the same way.
     */
    readonly runEffect = <A, E, R>(program: Effect.Effect<A, E, R>, options?: CallOptions) => {
        return this.runner.run(provided(Surreal.withSession(this.session)(program)), options);
    };

    readonly live = (what: unknown, options?: CallOptions & object) =>
        this.#live("live", what, options);
    readonly liveOf = (id: unknown, options?: CallOptions & object) =>
        this.#live("liveOf", id, options);

    #live(name: "live" | "liveOf", what: unknown, options?: CallOptions & object) {
        const { call: own, rest } = part(options);
        const runner = this.runner;
        const session = this.session;
        const signal = own.signal;
        // The subscription the caller's signal kills, once there is one.
        let opened: Subscription | undefined;
        const abort = (): void => {
            void opened?.kill();
        };
        // The listener belongs to the query's scope: whoever closes it, `kill()`, the session or
        // the client, removes it (review finding N22).
        const listening: Effect.Effect<void, never, Scope.Scope> =
            signal === undefined
                ? Effect.void
                : Effect.acquireRelease(
                      Effect.sync(() => signal.addEventListener("abort", abort, { once: true })),
                      () => Effect.sync(() => signal.removeEventListener("abort", abort)),
                  );
        return runner
            .run(
                scoped(
                    runner,
                    Effect.andThen(
                        listening,
                        provided(
                            Effect.suspend(() =>
                                call<
                                    Effect.Effect<
                                        LiveHandle<unknown, SurrealError>,
                                        SurrealError,
                                        Scope.Scope
                                    >
                                >(session, name, [what], rest),
                            ),
                        ),
                    ),
                ),
                own,
            )
            .then(({ scope, value }) => {
                opened = new Subscription(value, runner.within(scope), scope, signal);
                if (signal?.aborted === true) void opened.kill();
                return subscription(opened);
            });
    }
}

class SessionHandleFacade extends SessionFacade {
    #closed: Promise<void> | undefined;

    constructor(
        session: Session,
        runner: Runner,
        private readonly scope: Scope.Closeable,
    ) {
        super(session, runner);
    }

    readonly close = (): Promise<void> => {
        this.#closed ??= this.runner.release(this.scope);
        return this.#closed;
    };

    [Symbol.asyncDispose](): Promise<void> {
        return this.close();
    }
}

// ---------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------

class ClientFacade extends SessionFacade {
    #closed: Promise<void> | undefined;

    constructor(
        private readonly connection: Connection,
        runner: Runner,
        private readonly clientScope: Scope.Closeable,
    ) {
        super(connection, runner);
    }

    readonly newSession = (options?: CallOptions & object) => {
        const { call: own, rest } = part(options);
        const runner = this.runner;
        const connection = this.connection;
        return runner
            .run(
                scoped(
                    runner,
                    provided(
                        Effect.suspend(() =>
                            call<Effect.Effect<Session, SurrealError, Scope.Scope>>(
                                connection,
                                "newSession",
                                [],
                                rest === undefined ? undefined : withAuth(rest),
                            ),
                        ),
                    ),
                ),
                own,
            )
            .then(
                ({ scope, value }): PromiseSessionHandle<never> =>
                    sessionHandle(new SessionHandleFacade(value, runner.within(scope), scope)),
            );
    };

    readonly status = (options?: CallOptions) =>
        this.runner.run(this.connection.status.current, options);
    readonly statusChanges = (options?: CallOptions) =>
        iterate(this.runner, this.connection.status.changes, options);
    readonly restored = (options?: CallOptions) =>
        this.runner.run(Effect.map(this.connection.status.restored.current, restoredOf), options);
    readonly restoredChanges = (options?: CallOptions) =>
        iterate(
            this.runner,
            Stream.map(this.connection.status.restored.changes, restoredOf),
            options,
        );
    readonly failure = (options?: CallOptions) =>
        this.runner.run(this.connection.status.failure.current, options);
    readonly failureChanges = (options?: CallOptions) =>
        iterate(this.runner, this.connection.status.failure.changes, options);
    readonly renewal = (options?: CallOptions) =>
        this.runner.run(this.connection.status.renewal.current, options);
    readonly renewalChanges = (options?: CallOptions) =>
        iterate(this.runner, this.connection.status.renewal.changes, options);
    readonly version = (options?: CallOptions) => this.runner.run(this.connection.version, options);
    readonly health = (options?: CallOptions) => this.runner.run(this.connection.health, options);
    readonly import = (input: ImportInput, options?: ImportOptions & CallOptions) => {
        const progress = options?.progress;
        return this.runner.run(
            provided(this.connection.import(input, progress === undefined ? {} : { progress })),
            part(options).call,
        );
    };
    // The core reads each of the export's options by its name, and the call's own by theirs:
    // neither is copied, so one object holds both.
    readonly export = (options?: ExportOptions & CallOptions) =>
        this.runner.run(provided(this.connection.export(options)), part(options).call);
    readonly exportStream = (options?: SqlExportOptions & CallOptions) =>
        iterate(
            this.runner,
            providedStream(Stream.suspend(() => this.connection.exportStream(options))),
            part(options).call,
        );
    readonly exportModelStream = (options: MlExportOptions & CallOptions) => {
        const name = options.name;
        const version = options.version;
        return iterate(
            this.runner,
            providedStream(
                Stream.suspend(() => this.connection.exportModelStream({ name, version })),
            ),
            part(options).call,
        );
    };
    readonly exportModel = (options: ModelExportOptions & CallOptions) => {
        const name = options.name;
        const version = options.version;
        const progress = options.progress;
        return this.runner.run(
            provided(
                this.connection.exportModel(
                    progress === undefined ? { name, version } : { name, version, progress },
                ),
            ),
            part(options).call,
        );
    };
    readonly supports = (feature: ServerFeature): boolean => this.connection.supports(feature);
    readonly startup = (options?: CallOptions) => this.runner.run(this.connection.startup, options);

    /** The client's session is the connection's own, which is `Surreal` already. */
    override readonly runEffect = <A, E, R>(
        program: Effect.Effect<A, E, R>,
        options?: CallOptions,
    ) => this.runner.run(provided(program), options);

    readonly close = (options?: CallOptions): Promise<void> => {
        if (this.#closed !== undefined) return this.#closed;
        const shared = this.runner.shared;
        shared.close();
        const quiet = (): undefined => undefined;
        this.#closed = settle(shared, Scope.close(this.clientScope, Exit.void))
            .then(() => settle(shared, Fiber.awaitAll([...shared.inflight]), options))
            .then(quiet, quiet)
            .then(() => shared.runtime.dispose());
        return this.#closed;
    };

    [Symbol.asyncDispose](): Promise<void> {
        return this.close();
    }
}

const sessionHandle = <S>(facade: SessionHandleFacade): PromiseSessionHandle<S> =>
    facade as unknown as PromiseSessionHandle<S>; // type assertion: as for `queryable`, for the methods of a session and its `close`; the core's body is not checked here (see `Operation`)

const client = <S>(facade: ClientFacade): SurrealClient<S> => facade as unknown as SurrealClient<S>; // type assertion: as for `queryable`, for the methods of the client; the core's body is not checked here (see `Operation`)

/** What `connect` takes: a layer that provides `Surreal`, and needs nothing. */
export type ClientLayer<ROut, E> = Layer.Layer<ROut, E> &
    ([Surreal] extends [ROut] ? unknown : MissingService<Surreal>);

/** The fields of the client's configuration the facade takes as plain values. */
type PlainFields = "auth" | "namespace" | "database" | "reconnect";

/** Those fields, as the facade takes them: each name a string, and `auth` as the facade takes it. */
interface PlainConfig {
    readonly namespace?: NameInput<Namespace> | undefined;
    readonly database?: NameInput<Database> | undefined;
    readonly auth?: PromiseAuth | undefined;
}

/**
 * What the URL form of `connect` takes over WebSocket: the client's configuration, with each name a
 * string, `auth` as the facade takes it and `reconnect` as 2.2.2's options, and the call's.
 */
export interface WebSocketConnectOptions
    extends Omit<WebSocketConfig, PlainFields>,
        PlainConfig,
        Omit<CallOptions, "requestTimeout"> {
    /**
     * How the WebSocket reconnects: `true` (the default) for 2.2.2's policy, `false` for never,
     * 2.2.2's `ReconnectOptions`, or an Effect `Schedule`.
     */
    readonly reconnect?: ReconnectInput | undefined;
}

/** What the URL form of `connect` takes over HTTP, which has no reconnect schedule (decision 34). */
export interface HttpConnectOptions
    extends Omit<HttpConfig, PlainFields>,
        PlainConfig,
        Omit<CallOptions, "requestTimeout"> {
    readonly reconnect?: never;
}

/** A layer that provides a transport: an embedded engine's, or another the caller made. */
export type EngineLayer<ROut, E> = Layer.Layer<ROut, E> &
    ([SurrealTransport] extends [ROut] ? unknown : MissingService<SurrealTransport>);

/**
 * What the engine form of `connect` takes: the transport's layer as `engine`, such as
 * `NodeEngine.layer({ storage: "memory" })` of `@surrealdb/node`, and the client's configuration,
 * as the URL forms take it. The engine reconnects as it does; there is no schedule to give.
 */
export interface EngineConnectOptions<ROut, E>
    extends Omit<LayerConfig, PlainFields>,
        PlainConfig,
        Omit<CallOptions, "requestTimeout"> {
    readonly engine: EngineLayer<ROut, E>;
    readonly reconnect?: never;
}

/** True when `connect` was given the engine form's options, and not a layer. */
const isEngineForm = (
    target:
        | Layer.Layer<Surreal, StartupFailure>
        | EngineConnectOptions<SurrealTransport, StartupFailure>,
): target is EngineConnectOptions<SurrealTransport, StartupFailure> => "engine" in target;

/** True when the address is a WebSocket one. The type of each form has checked the scheme already. */
const overWebSocket = (url: WebSocketUrl | HttpUrl): url is WebSocketUrl =>
    url.startsWith("ws://") || url.startsWith("wss://");

/**
 * Parts the options of the URL and engine forms into the call's and the client's, with `auth` and
 * `reconnect` as the core takes them. Each name is already the brand's value, so the client's
 * configuration is the core's at run time.
 */
const configOf = (
    options:
        | WebSocketConnectOptions
        | HttpConnectOptions
        | EngineConnectOptions<unknown, unknown>
        | undefined,
): { readonly call: CallOptions; readonly config: WebSocketConfig } => {
    if (options === undefined) return { call: {}, config: {} };
    const call = { signal: options.signal, timeout: options.timeout };
    const given: ReconnectInput | undefined = options.reconnect;
    const reconnect = given === undefined ? undefined : reconnectOf(given);
    const resendPending = resendPendingOf(given);
    const own = "transport" in options ? options.transport : undefined;
    const transport = resendPending === undefined ? own : overlay(own ?? {}, { resendPending });
    const config = withAuth(
        overlay(options, { ...callFields, engine: undefined, reconnect, transport }),
    );
    return { call, config: config as WebSocketConfig }; // type assertion: a name the facade takes as a string is the brand's value at run time, and `auth` and `reconnect` are the core's
};

/** HTTP takes no reconnect schedule; the form for an HTTP address gives none. */
const httpConfigOf = (config: SurrealConfig): HttpConfig =>
    overlay(config, { reconnect: undefined });

/**
 * Builds the client from its layer, on a runtime of its own, and resolves when it is ready. With
 * the default `startup` that is when the first connection is ready, so a failed dial, an
 * unsupported server or a rejected sign-in rejects here, with the error instance the layer failed
 * with.
 */
const connectLayer = <ROut, E>(
    layer: Layer.Layer<ROut, E>,
    options?: CallOptions,
): SurrealPromise<SurrealClient<Exclude<ROut, Surreal>>, E> => {
    const shared = new Shared(ManagedRuntime.make(Layer.empty));
    const build = Effect.gen(function* () {
        const scope = yield* Scope.make("sequential");
        const context = yield* Layer.buildWithScope(layer, scope).pipe(
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        // Each form of `connect` admits only a layer that provides `Surreal`.
        const connection = yield* Effect.provideContext(provided(Effect.service(Surreal)), context);
        return { scope, context, connection };
    });
    return settle(shared, build, options).then(
        ({ scope, context, connection }) =>
            client(new ClientFacade(connection, new Runner(shared, context, scope), scope)),
        (reason: unknown) => shared.runtime.dispose().then(() => Promise.reject(reason)),
    );
};

/**
 * The forms of `connect`.
 *
 * - With a `ws://` or `wss://` address it builds `Surreal.layerWebSocket`, and the client has every
 *   capability.
 * - With an `http://` or `https://` address it builds `Surreal.layerHttp`, and the client has none,
 *   so `live`, `queryRows`, `withTransaction` and `newSession` are not callable, and a
 *   `reconnect` schedule does not compile.
 * - With options that hold an `engine`, a transport's layer such as an embedded engine's, it
 *   builds `Surreal.layer` over it, and the client has what the engine provided.
 * - With a layer it builds that layer, and the client has what the layer provided beside
 *   `Surreal`.
 *
 * An address is typed by its scheme (decision 34): a plain `string` does not compile, and goes
 * through `isWebSocketUrl` or `isHttpUrl` first. In each form `signal` and `timeout` bound the
 * start, and the client's own options go to its layer. Each name may be a string, a password, a
 * key or a token a string, and `reconnect` 2.2.2's options, so a caller never imports `effect`.
 */
export function connect(
    url: WebSocketUrl,
    options?: WebSocketConnectOptions,
): SurrealPromise<SurrealClient<Capability.All>, StartupFailure>;
export function connect(
    url: HttpUrl,
    options?: HttpConnectOptions,
): SurrealPromise<SurrealClient<Capability.Endpoints | Capability.Transfer>, StartupFailure>;
export function connect<ROut, E>(
    options: EngineConnectOptions<ROut, E>,
): SurrealPromise<SurrealClient<Exclude<ROut, Surreal>>, E | StartupFailure>;
export function connect<ROut, E>(
    layer: ClientLayer<ROut, E>,
    options?: Omit<CallOptions, "requestTimeout">,
): SurrealPromise<SurrealClient<Exclude<ROut, Surreal>>, E>;
export function connect(
    target:
        | WebSocketUrl
        | HttpUrl
        | Layer.Layer<Surreal, StartupFailure>
        | EngineConnectOptions<SurrealTransport, StartupFailure>,
    options?: WebSocketConnectOptions | HttpConnectOptions,
): SurrealPromise<
    | SurrealClient<Capability.All>
    | SurrealClient<Capability.Endpoints | Capability.Transfer>
    | SurrealClient<SurrealTransport>
    | SurrealClient<never>,
    unknown
> {
    if (typeof target !== "string") {
        if (!isEngineForm(target)) return connectLayer(target, options);
        const engine = configOf(target);
        return connectLayer(
            // type assertion: the engine form's options hold no reconnect schedule and no transport options
            Layer.provideMerge(Surreal.layer(engine.config as LayerConfig), target.engine),
            engine.call,
        );
    }
    const { call, config } = configOf(options);
    return connectLayer(
        overWebSocket(target)
            ? Surreal.layerWebSocket(target, config)
            : Surreal.layerHttp(target, httpConfigOf(config)),
        call,
    );
}

/**
 * The client, as Promises. `S` is what its layer provided beside `Surreal`. It is declared here,
 * beside `SurrealClient.connect`, so that the type `connect` gives has the name this entry
 * exports, and a caller's own declarations can name it.
 */
export interface SurrealClient<S> extends PromiseClient<S> {}

/** The facade of the client. */
export const SurrealClient: { readonly connect: typeof connect } = Object.freeze({ connect });
