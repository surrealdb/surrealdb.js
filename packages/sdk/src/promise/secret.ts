/**
 * The facade's secrets: a password, a key or a token, held so that it never prints. `String`, a
 * template literal, `JSON.stringify` and Node's `inspect` each give `<redacted>`, and the text is
 * not a field of the object, so a log of it or of what holds it shows none. `reveal` gives the
 * text, where it must leave the program.
 *
 * The facade gives each token it returns as an `AccessToken` or a `RefreshToken`, and takes one
 * wherever it takes a token, so a Promise program never meets Effect's `Redacted`. At the edge of
 * the facade each becomes the core's token, and each token of the core's becomes one of these.
 */

import type {
    AccessToken as CoreAccessToken,
    RefreshToken as CoreRefreshToken,
} from "@surrealdb/effect";
import * as Redacted from "effect/Redacted";

/** What a secret prints as. */
const hidden = "<redacted>";

/** The text of each secret. Not a field of it, so nothing that lists its fields finds it. */
const texts = new WeakMap<Secret, string>();

/** A text that never prints: a password, a key or a token. `reveal` gives the text. */
export class Secret {
    constructor(text: string) {
        texts.set(this, text);
    }

    toString(): string {
        return hidden;
    }

    toJSON(): string {
        return hidden;
    }
}

// Node's `inspect`, which `console.log` calls, reads this key by its registered name.
Object.defineProperty(Secret.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value: () => hidden,
});

/** An access token, which authenticates a session. It never prints. */
export class AccessToken extends Secret {
    private declare readonly accessToken: never;
}

/** A refresh token, which is exchanged for new tokens. It never prints. */
export class RefreshToken extends Secret {
    private declare readonly refreshToken: never;
}

/** The tokens a session is authenticated with, as the facade gives them. */
export interface Tokens {
    readonly access: AccessToken;
    readonly refresh: RefreshToken | undefined;
}

/**
 * The text of a secret, a token or a key the client gave back, or of the core's `Redacted`. Use it
 * only where the text must leave the program.
 */
export const reveal = (secret: Secret | Redacted.Redacted<string>): string =>
    secret instanceof Secret ? (texts.get(secret) ?? "") : Redacted.value(secret);

/** The core's `Redacted` of a secret the facade holds. */
export const redactedOf = (secret: Secret): Redacted.Redacted<string> =>
    Redacted.make(reveal(secret));

/** The facade's access token for the core's. */
export const accessTokenFrom = (token: CoreAccessToken): AccessToken =>
    new AccessToken(Redacted.value(token));

/** The facade's refresh token for the core's. */
export const refreshTokenFrom = (token: CoreRefreshToken): RefreshToken =>
    new RefreshToken(Redacted.value(token));

/** The facade's tokens for the core's. */
export const tokensFrom = (tokens: {
    readonly access: CoreAccessToken;
    readonly refresh: CoreRefreshToken | undefined;
}): Tokens => ({
    access: accessTokenFrom(tokens.access),
    refresh: tokens.refresh === undefined ? undefined : refreshTokenFrom(tokens.refresh),
});
