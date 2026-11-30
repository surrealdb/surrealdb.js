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
import { afterAll, describe, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeEngine } from "@surrealdb/node";
import { WasmEngine } from "@surrealdb/wasm";
import type { Subprocess } from "bun";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import getPort from "get-port";
import {
    Auth,
    type Capability,
    Database,
    type HttpConfig,
    type HttpUrl,
    Namespace,
    type StartupFailure,
    Surreal,
    SurrealConnectError,
    type SurrealError,
    type SurrealLayers,
    type Transport,
    type WebSocketUrl,
} from "surrealdb";
import { committedLayers } from "../conformance/layers.ts";
import { type Expected, judge } from "./judge.ts";
import { gatedBy, type ServerNeed } from "./server-version.ts";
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
          readonly layer: (server: Server | undefined, database: Database) => TargetLayer<Target>;
      }
    | { readonly _tag: "NotBuilt"; readonly reason: string };

export const namespace = Namespace("integration");
/** The root user of the test server, as a credentials provider. */
export const root = Auth.provider(
    Effect.succeed({ username: "root", password: Redacted.make("root") }),
);

const config = (database: Database): HttpConfig => ({ namespace, database, auth: root });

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
            return Layer.provide(Surreal.layer(settings), NodeEngine.layer({ storage: "memory" }));
        case "wasm":
            return Layer.provide(
                Surreal.layer(settings),
                WasmEngine.layerLocal({ storage: "memory" }),
            );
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
        layer: (server, database) =>
            server === undefined ? noServer() : layers.layerWebSocket(server.ws, config(database)),
    },
    http: {
        _tag: "Ready",
        layer: (server, database) =>
            server === undefined ? noServer() : layers.layerHttp(server.http, config(database)),
    },
});

const remoteNotBuilt = notBuilt("Surreal.layerWebSocket and Surreal.layerHttp are not built yet");

/** Each target's layer, or why it is not there. The engines are the `engines` lane's. */
export const availability: { readonly [Target in TargetName]: Availability<Target> } = {
    ws: committedLayers === undefined ? remoteNotBuilt : remote(committedLayers).ws,
    http: committedLayers === undefined ? remoteNotBuilt : remote(committedLayers).http,
    node: {
        _tag: "Ready",
        layer: (_server, database) =>
            Layer.provideMerge(
                Surreal.layer({ namespace, database }),
                NodeEngine.layer({ storage: "memory" }),
            ),
    },
    wasm: {
        _tag: "Ready",
        layer: (_server, database) =>
            Layer.provideMerge(
                Surreal.layer({ namespace, database }),
                WasmEngine.layerLocal({ storage: "memory" }),
            ),
    },
};

// ---------------------------------------------------------------------------------------------
// The server for the remote targets
// ---------------------------------------------------------------------------------------------

export interface Server {
    readonly ws: WebSocketUrl;
    readonly http: HttpUrl;
    readonly version: string;
    /** The process id of the server, for the test that no server outlives its run. */
    readonly pid: number;
}

/**
 * The one server of this process. Bun runs every test file of a run in one process, loads this
 * module once, and fires neither `exit` nor `beforeExit` there; so a hook this module registers
 * as it loads belongs to the first file alone, and the server a later file started was left
 * running. Each file that uses the server registers the stop itself, through `stopAfterFile`.
 */
let running:
    | { readonly process: Subprocess; readonly folder: string; readonly server: Server }
    | undefined;

/** Stops the server, if one runs. Synchronous, so that a signal's handler can run it. */
const stop = (): void => {
    const current = running;
    running = undefined;
    if (current === undefined) return;
    current.process.kill("SIGKILL");
    rmSync(current.folder, { recursive: true, force: true });
};

/**
 * The finalizer of the server, for the file being loaded: it runs once the file's tests end,
 * whether they passed or failed, and a signal that interrupts the run stops the server before
 * the signal's own ending is restored. Call it as the file loads, never inside a test.
 */
export const stopAfterFile = (): void => {
    afterAll(stop);
    if (interruptible) return;
    interruptible = true;
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.once(signal, () => {
            stop();
            process.kill(process.pid, signal);
        });
    }
};
let interruptible = false;

/** Starts `surreal` on a free port, in memory, once for the process, and waits for it to answer. */
export const server = async (): Promise<Server> => {
    if (running !== undefined) return running.server;
    const port = await getPort();
    const folder = mkdtempSync(join(tmpdir(), "surreal-next-"));
    const executable = process.env.SURREAL_EXECUTABLE_PATH ?? "surreal";
    const child = Bun.spawn(
        [
            executable,
            "start",
            "--user",
            "root",
            "--pass",
            "root",
            "--bind",
            `127.0.0.1:${port}`,
            "memory",
        ],
        { cwd: folder, stdout: "ignore", stderr: "ignore" },
    );
    const ws: WebSocketUrl = `ws://127.0.0.1:${port}/rpc`;
    const http: HttpUrl = `http://127.0.0.1:${port}/rpc`;
    // Held at once, so that an interruption while it starts stops it too.
    running = { process: child, folder, server: { ws, http, version: "", pid: child.pid } };
    // 30 s: on a loaded machine the server can take more than 10 s to answer.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        const answer = await fetch(`http://127.0.0.1:${port}/version`).catch(() => undefined);
        if (answer?.ok) {
            const server: Server = { ws, http, version: await answer.text(), pid: child.pid };
            running = { process: child, folder, server };
            return server;
        }
        await Bun.sleep(100);
    }
    stop();
    throw new Error(`surreal did not answer on port ${port}`);
};

// ---------------------------------------------------------------------------------------------
// Running a suite
// ---------------------------------------------------------------------------------------------

let databases = 0;

/** A database of its own for each test, so that no test sees another's records. */
const freshDatabase = (): Database => {
    databases += 1;
    return Database(`test_${process.pid}_${databases}`);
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
            for (const each of definition.tests) {
                if (available._tag === "NotBuilt") {
                    notRunnable(each.name, available.reason);
                    continue;
                }
                // A mark names the failure it expects; see `IntegrationTest` and `judge.ts`.
                const gated =
                    target === "ws" || target === "http" ? gatedBy(each.server) : undefined;
                if (gated !== undefined) {
                    notRunnable(each.name, gated);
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
                    const remote = target === "ws" || target === "http";
                    // An embedded engine needs no server, so none is started for it.
                    const running = remote ? await server() : undefined;
                    const layer: Layer.Layer<Surreal, StartupFailure | SurrealConnectError> =
                        available.layer(running, database);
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
