/**
 * The integration harness: one definition of a suite, run over WebSocket, HTTP and the embedded
 * engines.
 *
 * A suite names the capabilities it needs. One table says what each target provides, and the
 * types are read from it: a test body may use only `Surreal`, a scope and the capabilities its
 * suite named, so a body that uses a capability it did not name does not compile; and the suite
 * runs on exactly the targets whose capabilities include what it named, so a live query is never
 * tried over HTTP, at run time or in the types. `typecheck/integration/harness.ts` ties the
 * table to the layer types of the transport contract, so that the two cannot drift apart.
 *
 * A target whose layer is not built yet is reported as a skipped test with its reason, never as
 * a pass. The WebSocket and HTTP targets share one server, started once a test needs it. The
 * embedded engines run in memory, with no sign-in: an engine has no users.
 */
import { beforeAll, describe, test } from "bun:test";
import {
    Auth,
    type Capability,
    Database,
    type HttpConfig,
    Namespace,
    type StartupFailure,
    Surreal,
    SurrealConnectError,
    type SurrealError,
    type SurrealLayers,
    type Transport,
} from "@surrealdb/effect";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import { committedLayers } from "../conformance/layers.ts";
import {
    type Engine,
    engines,
    inPage,
    runId,
    type Server,
    server as startServer,
    stopAfterFile,
    uploadPort,
} from "./harness-host.ts";
import { type Expected, judge } from "./judge.ts";
import { startHookLimit } from "./limits.ts";
import { gatedBy, type ServerNeed, serverFlags } from "./server-version.ts";
import { notRunnable } from "./skip.ts";

// ---------------------------------------------------------------------------------------------
// What each target provides: the one table
// ---------------------------------------------------------------------------------------------

export const targetNames = ["ws", "http", "node", "wasm"] as const;
export type TargetName = (typeof targetNames)[number];

/** The capabilities of each target, by name. The table must name every target. */
export const provided = {
    ws: ["live", "sessions", "transactions", "streaming", "endpoints", "transfer"],
    http: ["endpoints", "transfer"],
    node: ["live", "sessions", "transactions", "streaming", "transfer"],
    wasm: ["live", "sessions", "transactions", "streaming", "transfer"],
} as const satisfies { readonly [Target in TargetName]: ReadonlyArray<Capability.Name> };

/** The service of each capability name. */
interface ServiceOfName {
    readonly live: Capability.Live;
    readonly sessions: Capability.Sessions;
    readonly transactions: Capability.Transactions;
    readonly streaming: Capability.Streaming;
    readonly endpoints: Capability.Endpoints;
    readonly transfer: Capability.Transfer;
}
export type ServiceOf<Name extends Capability.Name> = ServiceOfName[Name];

/** The services a target provides beside `Surreal`. */
export type Provides<Target extends TargetName> = ServiceOf<(typeof provided)[Target][number]>;

/** The targets that provide every capability in `Needs`. */
export type TargetsFor<Needs extends Capability.Name> = {
    readonly [Target in TargetName]: [Needs] extends [(typeof provided)[Target][number]]
        ? Target
        : never;
}[TargetName];

// ---------------------------------------------------------------------------------------------
// Suites and tests
// ---------------------------------------------------------------------------------------------

/** Where a test runs: its target, its namespace and database, and the server of a remote one. */
export interface TargetInfo {
    readonly name: TargetName;
    readonly namespace: Namespace;
    readonly database: Database;
    /** The server of `ws` and `http`. An engine has none. */
    readonly server: Server | undefined;
}

/** The target a test runs on, for a test that builds a client of its own beside `Surreal`. */
export class Target extends Context.Service<Target, TargetInfo>()("surrealdb/tests/Target") {}

/** What a test body may use: the client, a scope, its target and the capabilities its suite named. */
export type Needs<Names extends Capability.Name> =
    | Surreal
    | Scope.Scope
    | Target
    | ServiceOf<Names>;

/** One test. It fails with the client's own errors; an `expect` that fails is a defect. */
export interface IntegrationTest<Names extends Capability.Name> {
    readonly name: string;
    /** Requires streaming request bodies. Chromium will only send these over HTTP/2. */
    readonly uploadStream?: boolean;
    readonly run: Effect.Effect<void, SurrealError, Needs<Names>>;
    /**
     * The failure this test is known to fail with, on every target or on the targets named:
     * why, and text of the failure itself. The body must fail with it; a body that passes, or
     * fails otherwise, fails the test, so the mark has to come off once 3.0 does it (`judge.ts`).
     */
    readonly failing?: Expected | { readonly [Target in TargetName]?: Expected };
    /**
     * The first server version it can run on, or the versions it cannot, and why; those servers
     * skip it (`server-version.ts`).
     */
    readonly server?: ServerNeed;
}

export interface Suite<Names extends Capability.Name> {
    readonly name: string;
    readonly needs: ReadonlyArray<Names>;
    /** The targets it runs on, among those with its capabilities: the remote ones, for users. */
    readonly targets: ReadonlyArray<TargetName>;
    readonly tests: ReadonlyArray<IntegrationTest<Names>>;
}

/**
 * Defines a suite. `needs` is read as a tuple of literals, and each test's body is checked
 * against what it names.
 */
export const suite = <const Names extends Capability.Name = never>(definition: {
    readonly name: string;
    readonly needs?: ReadonlyArray<Names>;
    readonly targets?: ReadonlyArray<TargetName>;
    readonly tests: ReadonlyArray<IntegrationTest<NoInfer<Names>>>;
}): Suite<Names> =>
    Object.freeze({
        name: definition.name,
        needs: definition.needs ?? [],
        targets: definition.targets ?? targetNames,
        tests: definition.tests,
    });

/** The targets that have a server: users, access methods and HTTP routes exist only there. */
export const remoteTargets = ["ws", "http"] as const satisfies ReadonlyArray<TargetName>;

/** True when the target provides every capability the suite needs. */
export const runsOn = (target: TargetName, needs: ReadonlyArray<Capability.Name>): boolean =>
    needs.every((need) => provided[target].some((capability) => capability === need));

// ---------------------------------------------------------------------------------------------
// The layer of each target
// ---------------------------------------------------------------------------------------------

/** The client over one target, configured for one test's database. */
export type TargetLayer<Target extends TargetName> = Layer.Layer<
    Surreal | Provides<Target>,
    StartupFailure | SurrealConnectError
>;

/** Why a target cannot run yet, or how to make its layer. */
export type Availability<Target extends TargetName> =
    | {
          readonly _tag: "Ready";
          /** The server is there for `ws` and `http`; an engine is given none and needs none. */
          readonly layer: (
              server: Server | undefined,
              database: Database,
              stream?: boolean,
          ) => TargetLayer<Target>;
      }
    | { readonly _tag: "NotBuilt"; readonly reason: string };

export const namespace = Namespace("integration");
/** The root user of the test server, as a credentials provider. */
export const root = Auth.provider(
    Effect.succeed({ username: "root", password: Redacted.make("root") }),
);

const config = (database: Database): HttpConfig => ({ namespace, database, auth: root });

/** Only the four request-stream tests need an HTTP/2 upload in a page.
 * Keep /rpc and all other endpoint calls on the server being tested. */
const upload = (input: URL, init: RequestInit) =>
    fetch(
        input.pathname === "/import" ? new URL(`https://127.0.0.1:${uploadPort}/import`) : input,
        init,
    );

const notBuilt = (reason: string) => ({ _tag: "NotBuilt", reason }) as const;

/**
 * A client of its own for a test on `ws` or `http`: the test's server, namespace and database,
 * signed in as root, with `extra` beside them. `undefined` on an engine, which has no server.
 */
export const remoteClient = (
    target: TargetInfo,
    extra: Omit<HttpConfig, "namespace" | "database"> = {},
): Layer.Layer<Surreal, StartupFailure> | undefined => {
    if (target.server === undefined || committedLayers === undefined) return undefined;
    const settings: HttpConfig = { ...config(target.database), ...extra };
    return target.name === "ws"
        ? committedLayers.layerWebSocket(target.server.ws, settings)
        : committedLayers.layerHttp(target.server.http, settings);
};

/**
 * A client of its own on the test's target, configured with `settings` alone: nothing is
 * selected unless `settings` selects it. On `ws` and `http` it signs in as root, since a server
 * refuses an anonymous call; an engine is opened anew, in memory.
 */
export const clientOf = (
    target: TargetInfo,
    settings: Omit<HttpConfig, "auth"> = {},
): Layer.Layer<Surreal, StartupFailure | SurrealConnectError> => {
    switch (target.name) {
        case "node":
        case "wasm": {
            const engine = engines[target.name];
            return engine._tag === "Ready"
                ? Layer.provide(Surreal.layer(settings), engine.layer())
                : noServer();
        }
        case "ws":
        case "http": {
            const running = target.server;
            if (running === undefined || committedLayers === undefined) return noServer();
            const withRoot: HttpConfig = { ...settings, auth: root };
            return target.name === "ws"
                ? committedLayers.layerWebSocket(running.ws, withRoot)
                : committedLayers.layerHttp(running.http, withRoot);
        }
    }
};

/** A layer that fails as a client with no server to reach does, for any services it names. */
const noServer = <Out>(): Layer.Layer<Out, SurrealConnectError> =>
    Layer.effectContext(Effect.fail(new SurrealConnectError({ attempts: 0, cause: "no server" })));

/** The client's layers, when the `client` lane has built them. */
const remote = (
    layers: SurrealLayers,
): {
    readonly [Target in "ws" | "http"]: Availability<Target>;
} => ({
    ws: {
        _tag: "Ready",
        layer: (server, database, stream) =>
            server === undefined
                ? noServer()
                : layers.layerWebSocket(
                      server.ws,
                      stream && uploadPort
                          ? { ...config(database), transport: { endpoints: { fetch: upload } } }
                          : config(database),
                  ),
    },
    http: {
        _tag: "Ready",
        layer: (server, database, stream) =>
            server === undefined
                ? noServer()
                : layers.layerHttp(
                      server.http,
                      stream && uploadPort
                          ? { ...config(database), transport: { fetch: upload } }
                          : config(database),
                  ),
    },
});

const remoteNotBuilt = notBuilt("Surreal.layerWebSocket and Surreal.layerHttp are not built yet");

/** An engine's target: the client over it, in memory, or why this runtime has none. */
const embedded = (engine: Engine): Availability<"node" | "wasm"> =>
    engine._tag === "NotBuilt"
        ? engine
        : {
              _tag: "Ready",
              layer: (_server, database) =>
                  Layer.provideMerge(Surreal.layer({ namespace, database }), engine.layer()),
          };

/** Each target's layer, or why it is not there. The engines are the `engines` lane's. */
export const availability: { readonly [Target in TargetName]: Availability<Target> } = {
    ws: committedLayers === undefined ? remoteNotBuilt : remote(committedLayers).ws,
    http: committedLayers === undefined ? remoteNotBuilt : remote(committedLayers).http,
    node: embedded(engines.node),
    wasm: embedded(engines.wasm),
};

// ---------------------------------------------------------------------------------------------
// The server for the remote targets: `harness-host.ts`, which a page's bundle replaces
// ---------------------------------------------------------------------------------------------

/** The suite's server, started with the flags its version needs (`serverFlags`). */
const server = (): Promise<Server> => startServer(serverFlags);

export { type Server, server, stopAfterFile };

// ---------------------------------------------------------------------------------------------
// Running a suite
// ---------------------------------------------------------------------------------------------

let databases = 0;

/** A database of its own for each test, so that no test sees another's records. */
const freshDatabase = (): Database => {
    databases += 1;
    return Database(`test_${runId}_${databases}`);
};

/**
 * Defines the test's namespace and database. SurrealDB 3.3.4 refuses a call on a namespace that
 * does not exist, and over HTTP selecting one does not define it, as a `use` over WebSocket does.
 */
const defined = (database: Database) =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        yield* db.query(
            `DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database}`,
        );
    });

/** What running a test can fail with: its own errors, and building the client. */
type Failure = SurrealError | StartupFailure | SurrealConnectError;

/** Registers the suite's tests once for each target it runs on. */
export const run = <Names extends Capability.Name>(definition: Suite<Names>): void => {
    stopAfterFile();
    for (const target of targetNames) {
        if (!runsOn(target, definition.needs)) continue;
        if (!definition.targets.includes(target)) continue;
        const available = availability[target];
        describe(`${definition.name} over ${target}`, () => {
            const remote = target === "ws" || target === "http";
            // The server starts in a hook given its whole limit, not in a test's first five seconds.
            if (remote && definition.tests.some((each) => gatedBy(each.server) === undefined)) {
                beforeAll(async () => {
                    await server();
                }, startHookLimit);
            }
            for (const each of definition.tests) {
                if (available._tag === "NotBuilt") {
                    notRunnable(each.name, available.reason);
                    continue;
                }
                // A mark names the failure it expects; see `IntegrationTest` and `judge.ts`.
                const gated = remote ? gatedBy(each.server) : undefined;
                if (gated !== undefined) {
                    notRunnable(each.name, gated);
                    continue;
                }
                if (inPage && each.uploadStream && !uploadPort) {
                    notRunnable(
                        each.name,
                        "Chromium request streams require SURREAL_CHROMIUM_HTTP2=1",
                    );
                    continue;
                }
                const mark = each.failing;
                const expected: Expected | undefined =
                    mark === undefined || "reason" in mark ? mark : mark[target];
                const title =
                    expected === undefined
                        ? each.name
                        : `${each.name} (known to fail: ${expected.reason})`;
                test(title, async () => {
                    const database = freshDatabase();
                    // An embedded engine needs no server, so none is started for it.
                    const running = remote ? await server() : undefined;
                    const layer: Layer.Layer<Surreal, StartupFailure | SurrealConnectError> =
                        available.layer(running, database, each.uploadStream);
                    const info: TargetInfo = {
                        name: target,
                        namespace,
                        database,
                        server: running,
                    };
                    // The set-up, the client's layer and the test's database, runs outside the
                    // judged part: a failure there fails the test whatever its mark says.
                    const program = Effect.scoped(
                        Effect.provide(
                            Effect.andThen(
                                defined(database),
                                Effect.exit(Effect.provideService(Target)(info)(each.run)),
                            ),
                            layer,
                        ),
                    );
                    // type assertion: `runsOn` checked that this target provides every capability
                    // the suite names, and the compiler cannot follow that check to `Names`
                    const runnable = program as Effect.Effect<
                        Exit.Exit<void, SurrealError>,
                        Failure
                    >;
                    const verdict = judge(await Effect.runPromise(runnable), expected);
                    if (verdict._tag === "Failed") throw new Error(verdict.message);
                });
            }
        });
    }
};

/** For the type tests: the layer types a target's capabilities must match. */
export type ContractCapabilities = {
    readonly ws: Exclude<
        Layer.Success<Transport.WebSocketTransportLayer>,
        Transport.SurrealTransport
    >;
    readonly http: Exclude<Layer.Success<Transport.HttpTransportLayer>, Transport.SurrealTransport>;
    readonly node: Exclude<
        Layer.Success<Transport.EngineTransportLayer>,
        Transport.SurrealTransport
    >;
    readonly wasm: Exclude<
        Layer.Success<Transport.EngineTransportLayer>,
        Transport.SurrealTransport
    >;
};
