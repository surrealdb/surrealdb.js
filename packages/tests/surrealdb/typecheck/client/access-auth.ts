/**
 * 2.2.2's `AccessSystemAuth` and `AccessBearerAuth` as `Credentials`, against the real
 * declarations. Nothing runs.
 *
 * - A system user may sign in through an access method; a bearer access method takes a key.
 * - The key, like a password, is `Redacted`, and the access method an `AccessName` (decision 29).
 * - 2.2.2's `authenticate(tokens)`, which exchanged a refresh token, is `refresh`.
 */

import {
    AccessName,
    AccessToken,
    Auth,
    type Connection,
    type Credentials,
    Database,
    Namespace,
    RefreshToken,
    type SignInFailure,
    type SurrealUnsupportedFeatureError,
    type Tokens,
} from "@surrealdb/effect";
import { Effect, Redacted, type Types } from "effect";

const password = Redacted.make("secret");
const key = Redacted.make("surreal-bearer-id-secret");

export const AccessSystemAuth: Credentials = {
    username: "user",
    password,
    access: AccessName("staff"),
    namespace: Namespace("ns"),
    database: Database("db"),
};
export const AccessBearerAuth: Credentials = {
    access: AccessName("api"),
    key,
    namespace: Namespace("ns"),
    database: Database("db"),
};
export const bearerAtRoot: Credentials = { access: AccessName("api"), key };

// @ts-expect-error a bearer key is `Redacted`, never plain text
export const plainKey: Credentials = { access: AccessName("api"), key: "surreal-bearer-id-secret" };
// @ts-expect-error an access method is an `AccessName`, not a string
export const plainAccess: Credentials = { username: "u", password, access: "staff" };

// 2.2.2's `authenticate(tokens)` is `refresh`: its exact channels (decision 32).
declare const db: Connection;
const exchanged = db.refresh({
    access: AccessToken(Redacted.make("a")),
    refresh: RefreshToken(Redacted.make("r")),
});
export const refreshChannels: [
    Types.Equals<Effect.Success<typeof exchanged>, Tokens>,
    Types.Equals<Effect.Error<typeof exchanged>, SignInFailure | SurrealUnsupportedFeatureError>,
    Types.Equals<Effect.Services<typeof exchanged>, never>,
] = [true, true, true];
// @ts-expect-error a refresh needs the refresh token: an access token alone is `authenticate`
export const noRefreshToken = db.refresh({ access: AccessToken(Redacted.make("a")) });

// 2.2.2's provider "returning something unusable" failed the connection at run time; here it
// does not compile. A provider gives credentials, an `AccessToken` or `undefined`.
export const tokenProvided = Auth.provider(Effect.succeed(AccessToken(Redacted.make("t"))));
export const nothingProvided = Auth.provider(Effect.succeed(undefined));
// @ts-expect-error a provider gives an `AccessToken`, not text that could be anything
export const textProvided = Auth.provider(Effect.succeed("token"));
