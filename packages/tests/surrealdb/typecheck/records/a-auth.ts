/**
 * Type tests of the authentication rows of `v3/PARITY.md`: each 2.2.2 auth type and the 3.0 form
 * its row names, imported from `surrealdb` and used. Each constant is named after the 2.2.2 name.
 * Nothing runs.
 */

import {
    AccessName,
    AccessToken,
    Auth,
    type Credentials,
    Database,
    Namespace,
    RefreshToken,
    SurrealAuthResolverError,
    type Tokens,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

const password = Redacted.make("secret");

export const RootAuth: Credentials = { username: "root", password };
export const NamespaceAuth: Credentials = {
    username: "user",
    password,
    namespace: Namespace("ns"),
};
export const DatabaseAuth: Credentials = {
    username: "user",
    password,
    namespace: Namespace("ns"),
    database: Database("db"),
};
export const AccessRecordAuth: Credentials = {
    access: AccessName("account"),
    namespace: Namespace("ns"),
    database: Database("db"),
    variables: { email: "a@example.com" },
};
// @ts-expect-error a record access names its namespace and its database
export const accessWithoutSelection: Credentials = {
    access: AccessName("account"),
    variables: {},
};
// @ts-expect-error a record access names its namespace
export const accessWithoutNamespace: Credentials = {
    access: AccessName("account"),
    database: Database("db"),
    variables: {},
};
// @ts-expect-error a record access names its database
export const accessWithoutDatabase: Credentials = {
    access: AccessName("account"),
    namespace: Namespace("ns"),
    variables: {},
};
// @ts-expect-error a password is `Redacted`, never plain text
export const plainPassword: Credentials = { username: "root", password: "secret" };
// @ts-expect-error a namespace is a `Namespace`, not a string
export const plainNamespace: Credentials = { username: "u", password, namespace: "ns" };

export const SystemAuth: Credentials = { username: "root", password };

/** The system users, through an access method or not, a bearer key and the record access. */
export const AnyAuth: ReadonlyArray<Credentials> = [
    RootAuth,
    { username: "staff", password, access: AccessName("staff") },
    { access: AccessName("api"), key: Redacted.make("key") },
    AccessRecordAuth,
];

export const Token: AccessToken = AccessToken(Redacted.make("token"));
// @ts-expect-error a token is branded and `Redacted`: text is not one
export const plainToken: AccessToken = "token";

export const AuthOrToken: ReadonlyArray<Auth> = [
    Auth.token(Token),
    Auth.provider(Effect.succeed(RootAuth)),
];
// @ts-expect-error a provider's credentials fail with `SurrealAuthResolverError` only
export const wideProvider = Auth.provider(Effect.fail(new Error("no")));
export const failingProvider: Auth = Auth.provider(
    Effect.fail(new SurrealAuthResolverError({ cause: "vault down" })),
);

export const AuthResolver: Auth = Auth.provider(Effect.succeed(DatabaseAuth));
export const AuthProvider: Auth = Auth.token(Token);

export const TokensPair: Tokens = {
    access: Token,
    refresh: RefreshToken(Redacted.make("refresh")),
};
// @ts-expect-error a refresh token is not an access token
export const swapped: Tokens = { access: RefreshToken(Redacted.make("r")), refresh: undefined };
