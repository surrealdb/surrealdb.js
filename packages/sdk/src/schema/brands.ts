/**
 * Schemas of the branded names and tokens: each decodes into the core's own brand, and checks the
 * value where it enters (decision 29).
 *
 * The core's constructors, `Namespace("app")` and the rest, check nothing: a brand says what a
 * value is for, not that it is well formed. These schemas do check, so a name read from
 * configuration or from a request goes through one of them. Each is also a validating
 * constructor: `NamespaceFromString.makeEffect("app")` fails with the schema's issue instead of making a
 * brand of an empty name.
 *
 * Each brand's key is the core's, so a decoded value is the core's type exactly, and the type tests
 * assert it. Each is named for what it reads, `NamespaceFromString`, so that it never shares a name
 * with the core's brand: the build refuses an entry whose declarations repeat a name of the core. A token is read into a `Redacted` value, so it does not print, and is never encoded
 * back to text.
 */

import type * as Core from "@surrealdb/effect";
import * as Schema from "effect/Schema";

/** A name the server checks. It may hold any text but must not be empty. */
const Name = Schema.String.check(Schema.isNonEmpty());

/** A token as the server issues it: text that is not empty, held redacted from the moment it is read. */
const Token = Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty()), {
    disallowEncode: true,
});

/** The name of a namespace. Decodes into `Namespace`. */
export const NamespaceFromString: Schema.Codec<Core.Namespace, string> = Name.pipe(
    Schema.brand("surrealdb/Namespace"),
);

/** The name of a database. Decodes into `Database`. */
export const DatabaseFromString: Schema.Codec<Core.Database, string> = Name.pipe(
    Schema.brand("surrealdb/Database"),
);

/** The name of an access method. Decodes into `AccessName`. */
export const AccessNameFromString: Schema.Codec<Core.AccessName, string> = Name.pipe(
    Schema.brand("surrealdb/AccessName"),
);

/** An access token. Decodes text into a redacted `AccessToken`, and refuses to encode one. */
export const AccessTokenFromString: Schema.Codec<Core.AccessToken, string> = Token.pipe(
    Schema.brand("surrealdb/AccessToken"),
);

/** A refresh token. Decodes text into a redacted `RefreshToken`, and refuses to encode one. */
export const RefreshTokenFromString: Schema.Codec<Core.RefreshToken, string> = Token.pipe(
    Schema.brand("surrealdb/RefreshToken"),
);

/** The id of a live query, as the server writes it: a UUID. Decodes into `LiveQueryId`. */
export const LiveQueryIdFromString: Schema.Codec<Core.LiveQueryId, string> = Schema.String.check(
    Schema.isUUID(),
).pipe(Schema.brand("surrealdb/LiveQueryId"));
