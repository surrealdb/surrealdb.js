/**
 * Type tests of the ids, names and tokens (decision 29). Nothing here runs.
 */
import type {
    Branded,
    CallId,
    Generation,
    LiveQueryId as MachineLiveQueryId,
    Sealed,
} from "@surrealdb/connection";
import * as Client from "@surrealdb/effect";
import {
    AccessName,
    AccessToken,
    Database,
    LiveQueryId,
    Namespace,
    RefreshToken,
    type SessionId,
    type TransactionId,
} from "@surrealdb/effect";
import { Brand, Redacted, Schema, type Types } from "effect";

const secret = Redacted.make("secret");

// ---- What is allowed.

export const allowed = {
    namespace: Namespace("app"),
    database: Database("main"),
    access: AccessName("account"),
    accessToken: AccessToken(secret),
    refreshToken: RefreshToken(secret),
    liveQuery: LiveQueryId("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70"),
};

// ---- A brand the caller may supply is an Effect brand, though the machine imports nothing from
// ---- Effect. So an Effect Schema can decode straight into it.

export const sameType: {
    readonly brand: Types.Equals<Branded<string, "a">, Brand.Branded<string, "a">>;
    readonly liveQuery: Types.Equals<
        MachineLiveQueryId,
        Brand.Branded<string, "surrealdb/LiveQueryId">
    >;
    readonly clientLiveQuery: Types.Equals<LiveQueryId, MachineLiveQueryId>;
    readonly decodedNamespace: Types.Equals<typeof NamespaceFromString.Type, Namespace>;
} = {
    brand: true,
    liveQuery: true,
    clientLiveQuery: true,
    decodedNamespace: true,
};
const NamespaceFromString = Schema.String.pipe(Schema.brand("surrealdb/Namespace"));

// ---- One identifier is not another.

// @ts-expect-error a plain string is not a namespace
export const plainNamespace: Namespace = "app";

// @ts-expect-error a database is not a namespace
export const databaseAsNamespace: Namespace = allowed.database;

// @ts-expect-error a namespace is not a database
export const namespaceAsDatabase: Database = allowed.namespace;

// @ts-expect-error the name of an access method is not a namespace
export const accessAsNamespace: Namespace = allowed.access;

// @ts-expect-error a refresh token is not an access token
export const refreshAsAccess: AccessToken = allowed.refreshToken;

// @ts-expect-error an access token is not a refresh token
export const accessAsRefresh: RefreshToken = allowed.accessToken;

// @ts-expect-error a redacted value that is not marked is not an access token
export const unmarked: AccessToken = secret;

// @ts-expect-error an access token is built from a redacted value, never a plain string
export const exposed = AccessToken("secret");

// @ts-expect-error a plain string is not the id of a live query
export const plainLiveQuery: LiveQueryId = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70";

// @ts-expect-error a plain string is not the name of an access method
export const plainAccess: AccessName = "account";

// @ts-expect-error a namespace is not the name of an access method
export const namespaceAsAccess: AccessName = allowed.namespace;

// @ts-expect-error a refresh token is built from a redacted value, never a plain string
export const exposedRefresh = RefreshToken("secret");

// @ts-expect-error a redacted value that is not marked is not a refresh token
export const unmarkedRefresh: RefreshToken = secret;

// ---- One brand is not made out of another.

// @ts-expect-error a database cannot be turned into a namespace by its constructor
export const rebranded = Namespace(allowed.database);

// @ts-expect-error a refresh token cannot be turned into an access token by its constructor
export const laundered = AccessToken(allowed.refreshToken);

// @ts-expect-error a value that already is a namespace is not branded a second time
export const twice = Namespace(allowed.namespace);

declare const sealedSession: SessionId;
declare const sealedTransaction: TransactionId;

// @ts-expect-error a sealed id cannot be turned into a name by a constructor
export const sessionAsNamespace = Namespace(sealedSession);

// @ts-expect-error nor into the id of a live query
export const transactionAsLiveQuery2 = LiveQueryId(sealedTransaction);

// ---- Sealed ids: only the SDK and the machine make them. The client is built with the machine
// ---- inside it, so the client's sealed ids are its own: a sealed id of a separately installed
// ---- `@surrealdb/connection` is a different type, as it is a different id space.

declare const session: SessionId;
declare const transaction: TransactionId;
declare const callId: CallId;
declare const generation: Generation;

// @ts-expect-error the id of a session is not the id of a transaction
export const sessionAsTransaction: TransactionId = session;

// @ts-expect-error the id of a transaction is not the id of a live query
export const transactionAsLiveQuery: LiveQueryId = transaction;

// @ts-expect-error a call id is not a generation, though both are numbers
export const callAsGeneration: Generation = callId;

// @ts-expect-error a generation is not a call id
export const generationAsCall: CallId = generation;

// @ts-expect-error a plain number is not a call id
export const plainCallId: CallId = 1;

// @ts-expect-error a plain string is not the id of a session
export const plainSession: SessionId = "0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70";

export const hasConstructor = Client.LiveQueryId("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70");

// @ts-expect-error the id of a session has no constructor: the entry exports no such value
export const madeUpSession = Client.SessionId("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70");

// @ts-expect-error the id of a transaction has no constructor
export const madeUpTransaction = Client.TransactionId("0190c2a4-5b8e-7c3d-9f1a-2b3c4d5e6f70");

// A brand the caller may supply can be made with Effect's own constructor. That is intended.
export const viaEffect: LiveQueryId = Brand.nominal<LiveQueryId>()("0190c2a4");

// @ts-expect-error a sealed id is not an Effect brand, so Effect's constructor cannot make one
export const forgedSession = Brand.nominal<SessionId>();

// @ts-expect-error nor a call id
export const forgedCallId = Brand.nominal<CallId>();

// @ts-expect-error the key that seals an id cannot be named, so a sealed id cannot be written out
export const written: Sealed<number, "surrealdb/CallId"> = Object.assign(1, {
    sealed: "surrealdb/CallId",
});
