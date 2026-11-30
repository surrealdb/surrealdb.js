/**
 * Types of `@surrealdb/effect` which the tests rely on and users see. Checked by `bun run qts`;
 * nothing here runs.
 */
import { SurrealClient, type SurrealError } from "@surrealdb/effect";
import * as SurrealSchema from "@surrealdb/effect/schema";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import type { RecordId, Table as SdkTable } from "surrealdb";
import { Table } from "surrealdb";

const person = new Table("person");
const Person = Schema.Struct({ name: Schema.String });

// Without a schema, an answer is unknown
const untyped = SurrealClient.request((db) => db.select<{ name: string }>(person));
untyped satisfies Effect.Effect<unknown, SurrealError.SurrealError, SurrealClient.SurrealClient>;
// @ts-expect-error: an unknown answer has no fields to read
untyped satisfies Effect.Effect<
    { name: string }[],
    SurrealError.SurrealError,
    SurrealClient.SurrealClient
>;

// With one, it is what the schema decodes to
const typed = SurrealClient.request((db) => db.select(person), { schema: Schema.Array(Person) });
typed satisfies Effect.Effect<
    ReadonlyArray<{ readonly name: string }>,
    SurrealError.SurrealError,
    SurrealClient.SurrealClient
>;

// A live Stream holds changes, decoded when a schema is given
const changes = SurrealClient.live((db) => db.live(person), { schema: Person });
changes satisfies Stream.Stream<
    SurrealClient.LiveChange<{ readonly name: string }>,
    SurrealError.SurrealError,
    SurrealClient.SurrealClient
>;

// Only resubscribe: "mark" adds the marker to what a live Stream holds
const marked = SurrealClient.live((db) => db.live(person), { resubscribe: "mark" });
marked satisfies Stream.Stream<
    SurrealClient.LiveChange<unknown> | SurrealClient.Resubscribed,
    SurrealError.SurrealError,
    SurrealClient.SurrealClient
>;
// @ts-expect-error: without "mark" there is no marker to handle
changes satisfies Stream.Stream<
    SurrealClient.Resubscribed,
    SurrealError.SurrealError,
    SurrealClient.SurrealClient
>;

// A failure is one tagged error, retried while retryable
declare const failure: SurrealError.SurrealError;
failure._tag satisfies "SurrealError";
failure.isRetryable satisfies boolean;
failure.reason._tag satisfies
    | "ServerError"
    | "AuthenticationError"
    | "ConnectionError"
    | "TimeoutError"
    | "ProtocolError"
    | "UnsupportedError"
    | "DecodeError"
    | "ImportError"
    | "ApiError"
    | "LiveQueryError";

// The value schemas decode to the SDK's classes, a record id typed by its table
const Owned = Schema.Struct({ id: SurrealSchema.RecordIdOf("person") });
({}) as typeof Owned.Type satisfies { readonly id: RecordId<"person"> };
SurrealSchema.Table satisfies Schema.Codec<SdkTable>;
