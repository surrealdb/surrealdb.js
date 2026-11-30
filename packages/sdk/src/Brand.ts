/**
 * The branded ids, names and tokens.
 *
 * Each is its own type, so one cannot be passed for another and a plain string cannot be passed
 * for any of them. A constructor exists only for a value the caller supplies. An id that only the
 * SDK makes is sealed: it has no constructor, and Effect's brand constructors cannot make one.
 */
import type {
    LiveQueryId as ConnectionLiveQueryId,
    SessionId as ConnectionSessionId,
    TransactionId as ConnectionTransactionId,
    Unbranded,
} from "@surrealdb/connection";
import type * as Brand from "effect/Brand";
import type * as Redacted from "effect/Redacted";

/**
 * A value that is neither branded nor sealed. A constructor takes this, so a brand is not made
 * out of another brand or out of a sealed id: `Namespace(Database("main"))` does not compile.
 */
export type { Unbranded } from "@surrealdb/connection";

/**
 * Makes the constructor of a brand. A brand is a type only, so making one is a type assertion,
 * and this is the one place in the client where a brand is made.
 *
 * `Brand.nominal` in Effect does the same. It is not used because importing `effect/Brand` as a
 * value loads Effect's schema modules, which the core entry must not load.
 */
const brand =
    <A, Key extends string>() =>
    (value: Unbranded<A>): Brand.Branded<A, Key> =>
        value as A as Brand.Branded<A, Key>;

/** The name of a namespace. */
export type Namespace = Brand.Branded<string, "surrealdb/Namespace">;
export const Namespace: (name: Unbranded<string>) => Namespace = brand<
    string,
    "surrealdb/Namespace"
>();

/** The name of a database. */
export type Database = Brand.Branded<string, "surrealdb/Database">;
export const Database: (name: Unbranded<string>) => Database = brand<
    string,
    "surrealdb/Database"
>();

/** The name of an access method defined in the database. */
export type AccessName = Brand.Branded<string, "surrealdb/AccessName">;
export const AccessName: (name: Unbranded<string>) => AccessName = brand<
    string,
    "surrealdb/AccessName"
>();

/** A token that authenticates a session. Built from a redacted value, never a plain string. */
export type AccessToken = Brand.Branded<Redacted.Redacted<string>, "surrealdb/AccessToken">;
export const AccessToken: (token: Unbranded<Redacted.Redacted<string>>) => AccessToken = brand<
    Redacted.Redacted<string>,
    "surrealdb/AccessToken"
>();

/** A token that is exchanged for a new access token. It may be usable once only. */
export type RefreshToken = Brand.Branded<Redacted.Redacted<string>, "surrealdb/RefreshToken">;
export const RefreshToken: (token: Unbranded<Redacted.Redacted<string>>) => RefreshToken = brand<
    Redacted.Redacted<string>,
    "surrealdb/RefreshToken"
>();

/**
 * The id of a live query. The caller supplies one to `liveOf`, from the answer of a `LIVE SELECT`
 * it ran itself, so it has a constructor. It is the connection machine's type.
 */
export type LiveQueryId = ConnectionLiveQueryId;
export const LiveQueryId: (id: Unbranded<string>) => LiveQueryId = brand<
    string,
    "surrealdb/LiveQueryId"
>();

/** The id of a session. Sealed: only the SDK makes one. */
export type SessionId = ConnectionSessionId;

/** The server's id for an interactive transaction. Sealed: only the SDK makes one. */
export type TransactionId = ConnectionTransactionId;
