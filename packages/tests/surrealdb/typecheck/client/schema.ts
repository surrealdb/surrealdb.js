/**
 * Type tests of the `surrealdb/schema` entry. Nothing here runs.
 *
 * Each schema of a name or a token decodes into the core's own brand, exactly, so a decoded value
 * passes wherever the core wants one, and a plain string does not. `NoneAsAbsent` makes a field
 * optional in the application's type, never `undefined`.
 *
 * The entry is not wired into the package's exports yet, so this file imports it by its path.
 */

import type {
    AccessName,
    AccessToken,
    Database,
    LiveQueryId,
    Namespace,
    RefreshToken,
} from "@surrealdb/effect";
import { type Effect, Schema, type Types } from "effect";
import * as SurrealSchema from "../../../../sdk/src/schema/index.ts";

const namespace: Types.Equals<typeof SurrealSchema.NamespaceFromString.Type, Namespace> = true;
const database: Types.Equals<typeof SurrealSchema.DatabaseFromString.Type, Database> = true;
const accessName: Types.Equals<typeof SurrealSchema.AccessNameFromString.Type, AccessName> = true;
const accessToken: Types.Equals<typeof SurrealSchema.AccessTokenFromString.Type, AccessToken> =
    true;
const refreshToken: Types.Equals<typeof SurrealSchema.RefreshTokenFromString.Type, RefreshToken> =
    true;
const liveQueryId: Types.Equals<typeof SurrealSchema.LiveQueryIdFromString.Type, LiveQueryId> =
    true;
// Each is read from text.
const fromText: Types.Equals<typeof SurrealSchema.AccessTokenFromString.Encoded, string> = true;

// The validating constructor gives the core's brand, or the schema's issue.
const made = SurrealSchema.NamespaceFromString.makeEffect("app");
const madeA: Types.Equals<Effect.Success<typeof made>, Namespace> = true;

declare const decodedDatabase: typeof SurrealSchema.DatabaseFromString.Type;
// @ts-expect-error a database decoded by its schema is not a namespace
const crossed: Namespace = decodedDatabase;
// @ts-expect-error the schema of a namespace does not decode into a plain string's brand-free type
const plain: Types.Equals<typeof SurrealSchema.NamespaceFromString.Type, string> = true;

// NoneAsAbsent: optional in the application, never `undefined`; NONE or a value on the wire.
const Person = Schema.Struct({
    name: Schema.String,
    nickname: SurrealSchema.NoneAsAbsent(Schema.String),
});
const personType: Types.Equals<
    typeof Person.Type,
    { readonly name: string; readonly nickname?: string }
> = true;
const personWire: Types.Equals<
    typeof Person.Encoded,
    { readonly name: string; readonly nickname?: string | undefined }
> = true;
// That the field is then absent, and not present as `undefined`, the compiler shows only under
// `exactOptionalPropertyTypes`; the unit test shows that the key is absent.

export const proofs = [
    namespace,
    database,
    accessName,
    accessToken,
    refreshToken,
    liveQueryId,
    fromText,
    madeA,
    crossed,
    plain,
    personType,
    personWire,
];
