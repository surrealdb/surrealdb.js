import { CborCodec, FlatBufferCodec, JsonCodec, ShapedCodec, type Uuid } from "@surrealdb/sqon";
import { ConnectionController } from "../controller";
import { UnavailableFeatureError, UnsupportedFeatureError } from "../errors";
import type { Feature } from "../internal/feature";
import { getIncrementalID } from "../internal/get-incremental-id";
import { parseEndpoint } from "../internal/http";
import type {
    CodecRegistry,
    ConnectionStatus,
    ConnectOptions,
    DriverOptions,
    EventPublisher,
    SqlExportOptions,
    VersionInfo,
} from "../types";
import { Publisher } from "../utils/publisher";
import { ExportModelPromise, ExportPromise } from "./export";
import { ImportPromise } from "./import";
import { type SessionEvents, SurrealSession } from "./session";

export type SurrealEvents = SessionEvents & {
    connecting: [];
    connected: [string];
    reconnecting: [];
    disconnected: [];
    error: [Error];
};

/**
 * The Surreal class provides methods to connect to a SurrealDB instance,
 * execute database queries, subscribe to events, and manage database sessions.
 *
 * Note that most methods in this class are dispatched once you subscribe to the
 * returned Promise and offer various chainable configuration methods before
 * making the actual request.
 *
 * By default the Surreal instance is scoped to a default session, however you
 * can create a new session by calling the `newSession` or `forkSession` methods.
 */
export class Surreal extends SurrealSession implements EventPublisher<SurrealEvents> {
    readonly #publisher = new Publisher<SurrealEvents>();
    readonly #connection: ConnectionController;

    override subscribe<K extends keyof SurrealEvents>(
        event: K,
        listener: (...payload: SurrealEvents[K]) => void,
    ): () => void {
        return this.#publisher.subscribe(event, listener);
    }

    /**
     * Construct a new Surreal instance with the provided options
     *
     * @param options Driver wide configuration options
     */
    constructor(options?: DriverOptions) {
        const driverOptions = options ?? {};
        const connection = new ConnectionController({
            options: driverOptions,
            uniqueId: getIncrementalID,
            codecs: Surreal.#compileCodecs(driverOptions),
        });

        super(connection, undefined);

        connection.subscribe("connecting", () => {
            this.#publisher.publish("connecting");
        });

        connection.subscribe("connected", (version) => {
            this.#publisher.publish("connected", version);
        });

        connection.subscribe("disconnected", () => {
            this.#publisher.publish("disconnected");
        });

        connection.subscribe("reconnecting", () => {
            this.#publisher.publish("reconnecting");
        });

        connection.subscribe("error", (error) => {
            this.#publisher.publish("error", error);
        });

        super.subscribe("auth", (token) => {
            this.#publisher.publish("auth", token);
        });

        super.subscribe("using", (using) => {
            this.#publisher.publish("using", using);
        });

        this.#connection = connection;
    }

    static #compileCodecs(options: DriverOptions): CodecRegistry {
        const userCodecs = options.codecs ?? {};
        const codecOptions = options.codecOptions ?? {};

        // A custom cbor codec is not bypassed for cbor.2 unless a cbor.2 codec is given too
        const cbor2 = userCodecs.cbor2
            ? userCodecs.cbor2(codecOptions)
            : userCodecs.cbor
              ? undefined
              : new CborCodec({ ...codecOptions, version: 2 });

        // `shaped` is cbor.2 plus its blocks, so it follows the same rule, and is only built at
        // all when the connection was told to ask for the format
        const shaped = userCodecs.shaped
            ? userCodecs.shaped(codecOptions)
            : options.shaped && !userCodecs.cbor
              ? new ShapedCodec(codecOptions)
              : undefined;

        return {
            cbor: userCodecs.cbor?.(codecOptions) ?? new CborCodec(codecOptions),
            cbor2,
            shaped,
            flatbuffer: userCodecs.flatbuffer?.(codecOptions) ?? new FlatBufferCodec(codecOptions),
            json: userCodecs.json?.(codecOptions) ?? new JsonCodec(codecOptions),
        };
    }

    /**
     * Returns the status of the connection
     */
    get status(): ConnectionStatus {
        return this.#connection.status;
    }

    /**
     * Returns whether the connection is considered connected
     *
     * Equivalent to `this.status === "connected"`
     */
    get isConnected(): boolean {
        return this.#connection.status === "connected";
    }

    /**
     * A promise which resolves when the connection is ready, or rejects
     * if a connection error occurs.
     */
    get ready(): Promise<void> {
        return this.#connection.ready();
    }

    // =========================================================== //
    //                                                             //
    //                     Connection Methods                      //
    //                                                             //
    // =========================================================== //

    /**
     * Connect to a local or remote SurrealDB instance using the provided URL.
     *
     * Calling `connect()` will reset and dispose any existing sessions created with `newSession()`.
     *
     * @param url The endpoint to connect to
     * @param opts Options to configure the connection
     */
    async connect(url: string | URL, opts: ConnectOptions = {}): Promise<true> {
        return this.#connection.connect(parseEndpoint(url), opts);
    }

    /**
     * Disconnect from the active SurrealDB instance
     */
    async close(): Promise<true> {
        return this.#connection.disconnect();
    }

    /**
     * Check the health of the connected SurrealDB instance
     *
     * A remote instance is asked through its `/health` endpoint, and an embedded one with `ping`.
     * Resolves when the instance is healthy, and rejects when it is not, or cannot be reached.
     */
    health(): Promise<void> {
        return this.#connection.health();
    }

    /**
     * Retrieves the version of the connected SurrealDB instance
     *
     * @example { version: "surrealdb-2.1.0" }
     */
    version(): Promise<VersionInfo> {
        return this.#connection.version();
    }

    /**
     * Checks whether a feature is available in the current connection
     *
     * @param feature The feature to check
     */
    isFeatureSupported(feature: Feature): boolean {
        try {
            this.#connection.assertFeature(feature);
            return true;
        } catch (error) {
            if (
                error instanceof UnavailableFeatureError ||
                error instanceof UnsupportedFeatureError
            ) {
                return false;
            }

            throw error;
        }
    }

    // =========================================================== //
    //                                                             //
    //                  Session Management Methods                 //
    //                                                             //
    // =========================================================== //

    /**
     * Lists all sessions created on the current connection.
     *
     * @returns A list of active session IDs
     */
    sessions(): Promise<Uuid[]> {
        return this.#connection.sessions();
    }

    /**
     * Create a fresh new session on this connection and return a dedicated `Surreal` instance scoped to it.
     *
     * This session will contain its own copy of global variables, namespace, database, and authentication state.
     * Connection related functions and event subscriptions will be shared with the original session. When the
     * connection reconnects, the session will be automatically restored.
     *
     * You can invoke `reset()` on the created session to destroy it, after which it cannot be used again.
     *
     * @returns The new session
     */
    async newSession(): Promise<SurrealSession> {
        const created = await this.#connection.createSession(null);

        return SurrealSession.of(this, created);
    }

    /**
     * Stop the primary session. This is equivalent to calling `close()` on the connection.
     */
    override async closeSession(): Promise<void> {
        await this.close();
    }

    // =========================================================== //
    //                                                             //
    //                  Data Management Methods                    //
    //                                                             //
    // =========================================================== //

    /**
     * Import an existing export into the database.
     *
     * Like the other query methods, the import is only started once the returned `Promise` is
     * awaited. Chain `.signal()` to abandon it, `.requestTimeout()` to limit it, or `.progress()`
     * to follow it.
     *
     * An import is not transactional: a statement which fails does not stop the others. Over HTTP
     * and WebSocket, SurrealDB 3.1 and later say which statements failed, and the import rejects
     * with an `ImportError` listing them.
     *
     * @param input The data to import
     */
    public import(input: string | Blob | ReadableStream): ImportPromise {
        return new ImportPromise(this.#connection, input);
    }

    /**
     * Export the database as SurrealQL.
     *
     * By default, the result is returned as a string. Chain `.response()`
     * to receive the raw `Response` instead.
     *
     * @param options Optional export options
     */
    public export(options?: Partial<SqlExportOptions>): ExportPromise {
        return new ExportPromise(this.#connection, options ?? {}, false);
    }

    /**
     * Export a SurrealML model.
     *
     * By default, the result is returned as a `Uint8Array`. Chain `.response()`
     * to receive the raw `Response` instead.
     *
     * @param name The name of the ML model to export
     * @param version The version of the ML model to export
     *
     * @deprecated SurrealDB 4.0 removed SurrealML, so this method works only
     * against a server on SurrealDB 3.x or earlier. It will be removed in the
     * next major version.
     */
    public exportModel(name: string, version: string): ExportModelPromise {
        return new ExportModelPromise(this.#connection, { name, version }, false);
    }
}
