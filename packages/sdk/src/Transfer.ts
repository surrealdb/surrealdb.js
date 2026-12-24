/**
 * `import`, `export` and `exportModel`: SurrealQL in and out of the database, and a SurrealML
 * model out, through the server's `/import`, `/export` and `/ml/export` endpoints, as 2.2.2's
 * `importWith`, `exportWith` and `exportMlModelWith` reach them (`engine/rpc.ts:415-532`). An
 * import and an export need `Capability.Transfer`, and a model export `Capability.Endpoints`,
 * which the WebSocket and HTTP layers grant (decision 30). Each goes
 * as the connection's own session, with its namespace, database and token, as 2.2.2 sends them
 * with the root session.
 *
 * Each is admitted as a call is, waits for a background start, and is checked again when it is
 * sent (decision 33). As in 2.2.2, the client's request timeout does not apply to them: they are
 * long running, and only `withRequestTimeout`'s limit does, one deadline over the wait and the
 * request (decision 19). Interrupting one aborts its request (decision 20); an
 * import that reached the server may have been applied, in part or whole.
 */
import { CborCodec } from "@surrealdb/sqon";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Capability from "./Capability.ts";
import {
    type ServerFailure,
    SurrealEncodeError,
    SurrealHttpError,
    SurrealImportError,
    SurrealProtocolError,
    type SurrealUnsupportedFeatureError,
    SurrealUsageError,
} from "./errors.ts";
import { readServerError } from "./internal/server-error.ts";
import { CurrentRequestTimeout } from "./RequestTimeout.ts";
import {
    admitted,
    type Route,
    requireFeature,
    type StartWaitFailure,
    sameConnection,
} from "./Route.ts";
import { operation } from "./telemetry.ts";
import type {
    EndpointAnswer,
    EndpointBody,
    EndpointFailure,
    EndpointRequest,
    EngineTransferRequest,
    ProgressCallback,
    TransferRoute,
} from "./transport/Transport.ts";

/**
 * What `export` writes out: each kind of definition, and the records. Every field is optional; the
 * server's own default applies to one left out. `tables` is every table, none, or those named.
 */
export interface SqlExportOptions {
    readonly users?: boolean;
    readonly accesses?: boolean;
    readonly params?: boolean;
    readonly functions?: boolean;
    readonly analyzers?: boolean;
    readonly apis?: boolean;
    readonly buckets?: boolean;
    readonly modules?: boolean;
    readonly configs?: boolean;
    readonly tables?: boolean | ReadonlyArray<string>;
    readonly versions?: boolean;
    readonly records?: boolean;
    readonly sequences?: boolean;
    /** Export in the form of SurrealDB 3.x. */
    readonly v3?: boolean;
}

/** The model `exportModel` writes out, by its name and version.
 * @deprecated SurrealDB 4.0 removed SurrealML. This endpoint is for compatible older servers.
 */
export interface MlExportOptions {
    readonly name: string;
    readonly version: string;
}

/** What an import uploads: SurrealQL text, its bytes, a `Blob`, or a stream of its bytes. */
export type ImportInput = EndpointBody;

/** How an import is told of its upload: 2.2.2's `ImportPromise#progress`. */
export interface ImportOptions {
    /**
     * Told how much of the import has been uploaded, against its size when that is known. An
     * embedded engine uploads nothing and reports none, as in 2.2.2.
     */
    readonly progress?: ProgressCallback;
}

/** How an export is told of its download: 2.2.2's `ExportPromise#progress`. */
export interface TransferOptions {
    /**
     * Told how much of the export has been received, against its length when the server says. An
     * embedded engine answers the whole text at once and reports none.
     */
    readonly progress?: ProgressCallback;
}

/** What `export` takes: what to write out, and its progress. */
export type ExportOptions = SqlExportOptions & TransferOptions;

/** What `exportModel` takes: the model, and its progress.
 * @deprecated SurrealDB 4.0 removed SurrealML. This endpoint is for compatible older servers.
 */
export type ModelExportOptions = MlExportOptions & TransferOptions;

/**
 * A progress callback that threw does not fail the transfer, as in 2.2.2; it was not called
 * again, and what it threw is logged, where 2.2.2 threw it again on its own.
 */
const warnOfProgress = (answer: EndpointAnswer): Effect.Effect<void> =>
    answer.progressThrew === undefined
        ? Effect.void
        : Effect.logWarning(
              "surrealdb: a progress callback threw, and was not called again",
              answer.progressThrew.error,
          );

/** What reaching an endpoint can fail with, the wait for the start and the admission included. */
type Reached = EndpointFailure | StartWaitFailure | SurrealUsageError;

/**
 * What `import` can fail with: reaching the endpoint, a status that is not success, the
 * statements the server says failed (SurrealDB 3.1 and later), or an answer of them that cannot
 * be read.
 */
export type ImportFailure = Reached | SurrealHttpError | SurrealImportError | SurrealProtocolError;

/**
 * What `export` can fail with: reaching the endpoint and a status that is not success, or, on an
 * embedded engine, the server's error the engine refused it with.
 */
export type ExportFailure = Reached | SurrealHttpError | ServerFailure;

/**
 * What `exportModel` can fail with: reaching the endpoint, a status that is not success, a server
 * without SurrealML, and a name or a version that is not one path segment, refused before
 * anything is sent.
 */
export type ModelExportFailure =
    | Reached
    | SurrealHttpError
    | SurrealUnsupportedFeatureError
    | SurrealEncodeError;

/**
 * A model's name or version as one segment of the path: encoded, and refused unsent when it is
 * empty, `.` or `..`, which a URL reads as no segment or as a step.
 */
const segmentOf = (
    field: "name" | "version",
    value: string,
): Effect.Effect<string, SurrealEncodeError> =>
    value === "" || value === "." || value === ".."
        ? Effect.fail(
              new SurrealEncodeError({
                  path: field,
                  cause: `a model's ${field} is one path segment: ${JSON.stringify(value)}`,
              }),
          )
        : Effect.succeed(encodeURIComponent(value));

/** The status from which the server says, for itself, that statements of an import failed. */
const IMPORT_FAILED = 422;

/** The most failures a `SurrealImportError` carries, beyond which they are only counted. */
const KEPT_FAILURES = 100;

const utf8 = new TextDecoder();
/** The import's answer is asked for, and read, as plain CBOR. */
const cbor = new CborCodec({});

const utf8Out = new TextEncoder();

/** An import's input as the text an engine takes, read whole, as 2.2.2 reads it for an engine. */
const textOfInput = (input: ImportInput): Effect.Effect<string, SurrealEncodeError> => {
    if (typeof input === "string") return Effect.succeed(input);
    if (input instanceof Uint8Array) return Effect.succeed(utf8.decode(input));
    return Effect.tryPromise({
        try: () => (input instanceof Blob ? input.text() : new Response(input).text()),
        catch: (cause) => new SurrealEncodeError({ path: "input", cause }),
    });
};

/** How an engine carries an import and an export. */
type EngineRoute = Extract<TransferRoute, { readonly kind: "engine" }>;

/** The answer's body as text, for an error. */
const textOf = (answer: EndpointAnswer): string => utf8.decode(answer.body);

/** An answer refused by its status, with its status text, as 2.2.2's `HttpConnectionError`. */
const refusedBy = (answer: EndpointAnswer): SurrealHttpError =>
    new SurrealHttpError({
        status: answer.status,
        ...(answer.statusText === undefined ? {} : { statusText: answer.statusText }),
        body: textOf(answer),
    });

/**
 * What `export` asks for, each option read by its name and none copied: a field left out is not
 * sent, so the server's default applies, as in 2.2.2.
 */
const exportBody = (options: SqlExportOptions): Uint8Array => {
    const users = options.users;
    const accesses = options.accesses;
    const params = options.params;
    const functions = options.functions;
    const analyzers = options.analyzers;
    const apis = options.apis;
    const buckets = options.buckets;
    const modules = options.modules;
    const configs = options.configs;
    const tables = options.tables;
    const versions = options.versions;
    const records = options.records;
    const sequences = options.sequences;
    const v3 = options.v3;
    return cbor.encode({
        ...(users === undefined ? {} : { users }),
        ...(accesses === undefined ? {} : { accesses }),
        ...(params === undefined ? {} : { params }),
        ...(functions === undefined ? {} : { functions }),
        ...(analyzers === undefined ? {} : { analyzers }),
        ...(apis === undefined ? {} : { apis }),
        ...(buckets === undefined ? {} : { buckets }),
        ...(modules === undefined ? {} : { modules }),
        ...(configs === undefined ? {} : { configs }),
        ...(tables === undefined
            ? {}
            : { tables: typeof tables === "boolean" ? tables : [...tables] }),
        ...(versions === undefined ? {} : { versions }),
        ...(records === undefined ? {} : { records }),
        ...(sequences === undefined ? {} : { sequences }),
        ...(v3 === undefined ? {} : { v3 }),
    });
};

/**
 * The statements an import's answer says failed: the entries of its list whose status is `ERR`,
 * each read by the server's kind, never by its message. An answer that is not a list fails with
 * `SurrealProtocolError`: it cannot be told apart from a clean import.
 */
const failuresOf = (
    answer: EndpointAnswer,
): Effect.Effect<ReadonlyArray<unknown>, SurrealProtocolError> => {
    let listed: unknown;
    try {
        listed = cbor.decode<unknown>(answer.body);
    } catch (cause) {
        return Effect.fail(new SurrealProtocolError({ reason: "unexpected-answer", cause }));
    }
    if (!Array.isArray(listed)) {
        return Effect.fail(
            new SurrealProtocolError({ reason: "unexpected-answer", cause: listed }),
        );
    }
    return Effect.succeed(
        listed.filter(
            (entry: unknown) =>
                typeof entry === "object" &&
                entry !== null &&
                "status" in entry &&
                entry.status === "ERR",
        ),
    );
};

/** Import, export and model export on the connection's own route. */
export const transferOn = (route: Route) => {
    /**
     * One request to an endpoint on the route, once it is admitted, under one deadline with the
     * wait for the start, as `send` puts a call under it.
     */
    const within = <A, E>(
        owner: Capability.Granted<Capability.Name>,
        send: (timeout: Duration.Input) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E | StartWaitFailure | SurrealUsageError> =>
        Effect.gen(function* () {
            if (!sameConnection(route, owner)) {
                return yield* new SurrealUsageError({ reason: "other-connection" });
            }
            // An import or an export is long running: as in 2.2.2, the client's request timeout
            // does not apply to it, and only a limit of `withRequestTimeout` does, over the wait
            // for the start and the request alike (decision 19).
            const limit = yield* Effect.service(CurrentRequestTimeout);
            if (limit === undefined) {
                yield* admitted(route);
                return yield* send(Duration.infinity);
            }
            if (route.started === undefined) {
                yield* admitted(route);
                return yield* send(limit);
            }
            const began = yield* Clock.currentTimeMillis;
            yield* admitted(route);
            const waited = (yield* Clock.currentTimeMillis) - began;
            return yield* send(Duration.millis(Math.max(0, Duration.toMillis(limit) - waited)));
        });

    const ask = (
        owner: Capability.Granted<Capability.Name>,
        granted: Capability.EndpointsShape,
        made: Omit<EndpointRequest, "recheck" | "timeout" | "session">,
    ): Effect.Effect<EndpointAnswer, Reached> =>
        within(owner, (timeout) =>
            granted.request({
                ...made,
                ...(route.session === undefined ? {} : { session: route.session }),
                recheck: route.recheck ?? (() => undefined),
                timeout,
            }),
        ).pipe(Effect.tap(warnOfProgress));

    /** The check an engine's transfer carries, and its deadline. */
    const engineRequest = (timeout: Duration.Input): EngineTransferRequest => ({
        recheck: route.recheck ?? (() => undefined),
        timeout,
    });

    /** An import handed to an engine: a statement the engine refused is a failed import. */
    const importOnEngine = (
        owner: Capability.TransferShape,
        via: EngineRoute,
        input: ImportInput,
    ): Effect.Effect<void, ImportFailure> =>
        Effect.flatMap(textOfInput(input), (text) =>
            within(owner, (timeout) =>
                Effect.mapError(via.import(text, engineRequest(timeout)), (failure) =>
                    failure._tag === "SurrealConnectionUnavailableError" ||
                    failure._tag === "SurrealTimeoutError" ||
                    failure._tag === "SurrealUsageError"
                        ? failure
                        : new SurrealImportError({
                              failures: Object.freeze([failure]),
                              failed: 1,
                          }),
                ),
            ),
        );

    /** An export handed to an engine. */
    const exportOnEngine = (
        owner: Capability.TransferShape,
        via: EngineRoute,
        options: SqlExportOptions,
    ): Effect.Effect<string, ExportFailure> =>
        within(owner, (timeout) => via.export(exportBody(options), engineRequest(timeout)));

    const importing = operation("import")(function* (input: ImportInput, options?: ImportOptions) {
        const progress = options?.progress;
        const transfer = yield* Capability.Transfer;
        // An engine is handed the text itself, as 2.2.2 hands it, and reports no progress.
        if (transfer.via.kind === "engine") {
            return yield* importOnEngine(transfer, transfer.via, input);
        }
        const answer = yield* ask(transfer, transfer.via.endpoints, {
            method: "POST",
            path: "/import",
            headers: { Accept: "application/cbor" },
            body: input,
            ...(progress === undefined ? {} : { uploadProgress: progress }),
        });
        // A server before 3.1 answers with the result of every statement, which is left unread,
        // as 2.2.2 leaves it. From 3.1 it lists the statements that failed, and only those: with
        // 200 on 3.1 and 3.2, with 422 from 3.3. The version is known once the call was admitted.
        const reports = route.transport.supports("import-failures");
        const answered = answer.status === 200 || (reports && answer.status === IMPORT_FAILED);
        if (!answered) {
            return yield* refusedBy(answer);
        }
        if (!reports) return;
        const failed = yield* failuresOf(answer);
        if (failed.length > 0) {
            const failures: ReadonlyArray<ServerFailure> = Object.freeze(
                failed.slice(0, KEPT_FAILURES).map((entry) => readServerError(entry)),
            );
            return yield* new SurrealImportError({ failures, failed: failed.length });
        }
        if (answer.status !== 200) {
            return yield* refusedBy(answer);
        }
    });

    const exporting = operation("export")(function* (options?: ExportOptions) {
        const progress = options?.progress;
        const transfer = yield* Capability.Transfer;
        if (transfer.via.kind === "engine") {
            return yield* exportOnEngine(transfer, transfer.via, options ?? {});
        }
        const answer = yield* ask(transfer, transfer.via.endpoints, {
            method: "POST",
            path: "/export",
            headers: { "Content-Type": "application/cbor", Accept: "plain/text" },
            body: exportBody(options ?? {}),
            ...(progress === undefined ? {} : { downloadProgress: progress }),
        });
        if (answer.status !== 200) {
            return yield* refusedBy(answer);
        }
        return textOf(answer);
    });

    const exportingModel = operation("exportModel")(function* (options: ModelExportOptions) {
        const name = yield* segmentOf("name", options.name);
        const version = yield* segmentOf("version", options.version);
        const progress = options.progress;
        // SurrealML is refused before anything is sent where the server's version lacks it, as
        // 2.2.2's `assertFeature(Features.SurrealML)` refuses it.
        yield* requireFeature(route, "surreal-ml");
        const endpoints = yield* Capability.Endpoints;
        const answer = yield* ask(endpoints, endpoints, {
            method: "GET",
            path: `/ml/export/${name}/${version}`,
            ...(progress === undefined ? {} : { downloadProgress: progress }),
        });
        if (answer.status !== 200) {
            return yield* refusedBy(answer);
        }
        return answer.body;
    });

    /**
     * A request whose answer's body is streamed, admitted as `ask` admits one. Only a limit of
     * `withRequestTimeout` bounds it, and only up to the answer's head: the body is read for as
     * long as the reader pulls, as 2.2.2 reads a raw export's.
     */
    const streamed = (
        owner: Capability.Granted<Capability.Name>,
        granted: Capability.EndpointsShape,
        made: Omit<EndpointRequest, "recheck" | "timeout" | "session">,
    ): Stream.Stream<Uint8Array, Reached | SurrealHttpError> =>
        Stream.unwrap(
            Effect.gen(function* () {
                if (!sameConnection(route, owner)) {
                    return yield* new SurrealUsageError({ reason: "other-connection" });
                }
                const limit = yield* Effect.service(CurrentRequestTimeout);
                yield* admitted(route);
                return granted.stream({
                    ...made,
                    ...(route.session === undefined ? {} : { session: route.session }),
                    recheck: route.recheck ?? (() => undefined),
                    timeout: limit ?? Duration.infinity,
                });
            }),
        );

    const transfer: Transfer = {
        import: importing,
        export: exporting,
        exportModel: exportingModel,
        exportStream: (options?: SqlExportOptions) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const transfer = yield* Capability.Transfer;
                    // An engine answers the whole text: the stream is its bytes, in one chunk.
                    if (transfer.via.kind === "engine") {
                        const via = transfer.via;
                        return Stream.fromEffect(
                            Effect.map(exportOnEngine(transfer, via, options ?? {}), (text) =>
                                utf8Out.encode(text),
                            ),
                        );
                    }
                    return streamed(transfer, transfer.via.endpoints, {
                        method: "POST",
                        path: "/export",
                        headers: { "Content-Type": "application/cbor", Accept: "plain/text" },
                        body: exportBody(options ?? {}),
                    });
                }),
            ),
        exportModelStream: (options: MlExportOptions) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const name = yield* segmentOf("name", options.name);
                    const version = yield* segmentOf("version", options.version);
                    yield* requireFeature(route, "surreal-ml");
                    const endpoints = yield* Capability.Endpoints;
                    return streamed(endpoints, endpoints, {
                        method: "GET",
                        path: `/ml/export/${name}/${version}`,
                    });
                }),
            ),
    };
    return transfer;
};

/** The three operations, as `Surreal` has them. */
export interface Transfer {
    /**
     * Runs SurrealQL text as an import, on the connection's own session. An import is not
     * transactional: a statement that fails does not stop the others. SurrealDB 3.1 and later
     * say which failed, and the import fails with `SurrealImportError`; every statement it does
     * not name was applied. SurrealDB 3.3 and later refuse an import whose first statement is
     * not `OPTION IMPORT;`, with `SurrealHttpError` of status 400.
     */
    readonly import: (
        input: ImportInput,
        options?: ImportOptions,
    ) => Effect.Effect<void, ImportFailure, Capability.Transfer>;
    /** The database as SurrealQL text, with what `options` asks for. */
    readonly export: (
        options?: ExportOptions,
    ) => Effect.Effect<string, ExportFailure, Capability.Transfer>;
    /**
     * The database as SurrealQL, its bytes streamed as the server sends them, for an export too
     * large to hold: 2.2.2's `export().raw()`. Ending the stream aborts the request.
     */
    readonly exportStream: (
        options?: SqlExportOptions,
    ) => Stream.Stream<Uint8Array, ExportFailure, Capability.Transfer>;
    /** A SurrealML model's bytes, streamed: 2.2.2's `exportModel().raw()`.
     * @deprecated SurrealDB 4.0 removed SurrealML. This endpoint is for compatible older servers.
     */
    readonly exportModelStream: (
        options: MlExportOptions,
    ) => Stream.Stream<Uint8Array, ModelExportFailure, Capability.Endpoints>;
    /** A SurrealML model's bytes.
     * @deprecated SurrealDB 4.0 removed SurrealML. This endpoint is for compatible older servers.
     */
    readonly exportModel: (
        options: ModelExportOptions,
    ) => Effect.Effect<Uint8Array, ModelExportFailure, Capability.Endpoints>;
}
