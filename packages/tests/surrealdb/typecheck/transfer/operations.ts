/**
 * Type tests of `import`, `export` and `exportModel` (decision 32): the exact success, error and
 * requirements of each, in the core and in the Promise facade, and what does not compile.
 */

import type {
    Capability,
    Connection,
    ProgressCallback,
    ServerFailure,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    SurrealHttpError,
    SurrealImportError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    SurrealUsageError,
    TransferProgress,
} from "@surrealdb/effect";
import type { SurrealClient } from "@surrealdb/effect/promise";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

declare const db: Connection;

const imported = db.import("OPTION IMPORT; CREATE a;");
const exported = db.export({ records: false, tables: ["a"] });
const model = db.exportModel({ name: "m", version: "1" });

type Reached =
    | SurrealConnectionUnavailableError
    | SurrealEncodeError
    | SurrealEndpointTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealUsageError;

export const exactImport: {
    readonly success: Types.Equals<Effect.Success<typeof imported>, void>;
    readonly error: Types.Equals<
        Effect.Error<typeof imported>,
        Reached | SurrealHttpError | SurrealImportError | SurrealProtocolError
    >;
    readonly services: Types.Equals<Effect.Services<typeof imported>, Capability.Transfer>;
} = { success: true, error: true, services: true };

export const exactExport: {
    readonly success: Types.Equals<Effect.Success<typeof exported>, string>;
    readonly error: Types.Equals<
        Effect.Error<typeof exported>,
        Reached | SurrealHttpError | ServerFailure
    >;
    readonly services: Types.Equals<Effect.Services<typeof exported>, Capability.Transfer>;
} = { success: true, error: true, services: true };

export const exactModel: {
    readonly success: Types.Equals<Effect.Success<typeof model>, Uint8Array>;
    readonly error: Types.Equals<
        Effect.Error<typeof model>,
        Reached | SurrealHttpError | SurrealUnsupportedFeatureError | SurrealEncodeError
    >;
    readonly services: Types.Equals<Effect.Services<typeof model>, Capability.Endpoints>;
} = { success: true, error: true, services: true };

export const importErrorFields: {
    readonly failures: Types.Equals<SurrealImportError["failures"], ReadonlyArray<ServerFailure>>;
    readonly failed: Types.Equals<SurrealImportError["failed"], number>;
} = { failures: true, failed: true };

// ---- The facade has them over a transport that reaches endpoints, and not over an engine.

declare const overHttp: SurrealClient<Capability.Endpoints | Capability.Transfer>;
declare const overEngine: SurrealClient<
    | Capability.Live
    | Capability.Sessions
    | Capability.Transactions
    | Capability.Streaming
    | Capability.Transfer
>;

export const facadeImport = overHttp.import("OPTION IMPORT;", { timeout: 1000 });
export const facadeExport = overHttp.export({ users: true, signal: AbortSignal.abort() });
export const facadeModel = overHttp.exportModel({ name: "m", version: "1", requestTimeout: 5 });

// An embedded engine carries an import and an export through its own functions.
export const engineImport = overEngine.import("OPTION IMPORT;");
export const engineExport = overEngine.export({ tables: true });

// A layer that grants the transfer alone has an import, and no model export, which needs the
// endpoints themselves.
declare const transferOnly: SurrealClient<Capability.Transfer>;
export const transferImport = transferOnly.import("OPTION IMPORT;");
// @ts-expect-error a model export needs `Capability.Endpoints`, which the transfer alone is not
export const transferModel = transferOnly.exportModel({ name: "m", version: "1" });

// @ts-expect-error an embedded engine has no endpoints: its client has no model export
export const engineModel = overEngine.exportModel({ name: "m", version: "1" });

// @ts-expect-error a model is named by its name and its version: one alone does not compile
export const halfModel = db.exportModel({ name: "m" });

// @ts-expect-error `tables` is every table, none, or the names of some
export const tableNumbers = db.export({ tables: [1] });

// @ts-expect-error an option `export` does not have is refused
export const unknownOption = db.export({ everything: true });

// ---- Progress: a callback told a `TransferProgress`, on each of the three.

declare const told: (progress: TransferProgress) => void;
export const progressed = [
    db.import("OPTION IMPORT;", { progress: told }),
    db.export({ tables: true, progress: told }),
    db.exportModel({ name: "m", version: "1", progress: told }),
    overHttp.import("OPTION IMPORT;", { progress: told, signal: AbortSignal.abort() }),
] as const;

export const progressShape: {
    readonly fields: Types.Equals<
        TransferProgress,
        { readonly loaded: number; readonly total?: number }
    >;
    readonly callback: Types.Equals<ProgressCallback, (progress: TransferProgress) => void>;
} = { fields: true, callback: true };

// @ts-expect-error a progress callback is told how far the transfer got, not its bytes
export const toldBytes = db.import("OPTION IMPORT;", { progress: (bytes: Uint8Array) => bytes });

// ---- The streamed forms: bytes, with the exact failures of the export they stream.

const streamedExport = db.exportStream({ tables: ["a"] });
const streamedModel = db.exportModelStream({ name: "m", version: "1" });

export const exactStreams: {
    readonly export: Types.Equals<
        [Stream.Success<typeof streamedExport>, Stream.Error<typeof streamedExport>],
        [Uint8Array, Reached | SurrealHttpError | ServerFailure]
    >;
    readonly exportNeeds: Types.Equals<Stream.Services<typeof streamedExport>, Capability.Transfer>;
    readonly model: Types.Equals<
        Stream.Error<typeof streamedModel>,
        Reached | SurrealHttpError | SurrealUnsupportedFeatureError | SurrealEncodeError
    >;
} = { export: true, exportNeeds: true, model: true };

export const facadeStream = overHttp.exportStream({ tables: true, signal: AbortSignal.abort() });

export const engineStream = overEngine.exportStream();

// @ts-expect-error an embedded engine has no endpoints: its client has no streamed model export
export const engineModelStream = overEngine.exportModelStream({ name: "m", version: "1" });
