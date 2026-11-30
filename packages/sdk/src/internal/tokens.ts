/**
 * What the transport reads of an access token: when it expires.
 *
 * Ported from 2.2.2 `packages/sdk/src/internal/tokens.ts`. The token is read only to decide
 * whether it is still worth giving the server after a reconnect (decision 24); it is never
 * trusted for anything else, and never verified: the server does that. A token whose expiry
 * cannot be read is not reused, so a misreading can only make the restore try the next way.
 *
 * The payload is not handed to `JSON.parse`, whose answer is `any`: one numeric claim at the top
 * level of the payload's object is all that is wanted, and it is read by a scanner that knows
 * strings, nesting and numbers and nothing else.
 */
import * as Redacted from "effect/Redacted";
import type { AccessToken } from "../Brand.ts";

/** The text of a JWT's payload, or nothing when the text is not a JWT. */
const payloadOf = (jwt: string): string | undefined => {
    const parts = jwt.split(".");
    if (parts.length !== 3) return undefined;
    // A JWT's payload is base64url. `atob` reads base64, so the two letters that differ are put
    // back first, and the padding the encoding leaves out is added.
    const body = (parts[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
    const padded = body.padEnd(body.length + ((4 - (body.length % 4)) % 4), "=");
    try {
        return atob(padded);
    } catch {
        return undefined;
    }
};

/** A JSON number at `at`, and where it ends. */
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * The number a top-level key of a JSON object holds, or nothing: when the text is not an object,
 * when the key is not at its top level, or when its value is not a number. A key that appears
 * inside a string or a nested value is not the key.
 */
export const topLevelNumber = (json: string, key: string): number | undefined => {
    let at = json.indexOf("{");
    if (at === -1 || json.slice(0, at).trim() !== "") return undefined;
    let depth = 0;
    /** The text of the last string read at depth 1, while it may still be a key. */
    let lastKey: string | undefined;
    while (at < json.length) {
        const char = json[at];
        if (char === '"') {
            let end = at + 1;
            let text = "";
            while (end < json.length && json[end] !== '"') {
                if (json[end] === "\\") {
                    text += json.slice(end, end + 2);
                    end += 2;
                } else {
                    text += json[end];
                    end += 1;
                }
            }
            if (end >= json.length) return undefined;
            lastKey = depth === 1 ? text : undefined;
            at = end + 1;
            continue;
        }
        if (char === "{" || char === "[") depth += 1;
        else if (char === "}" || char === "]") depth -= 1;
        else if (char === ":" && depth === 1 && lastKey === key) {
            let value = at + 1;
            while (json[value] === " " || json[value] === "\n" || json[value] === "\t") value += 1;
            NUMBER.lastIndex = value;
            const found = NUMBER.exec(json);
            return found === null ? undefined : Number(found[0]);
        }
        if (char !== " " && char !== "\n" && char !== "\t" && char !== "\r" && char !== ":") {
            if (char !== '"') lastKey = undefined;
        }
        at += 1;
    }
    return undefined;
};

/** The expiry of a JWT, in seconds since the epoch, or nothing when it has no usable `exp`. */
export const expiryOf = (access: AccessToken): number | undefined => {
    const payload = payloadOf(Redacted.value(access));
    if (payload === undefined) return undefined;
    const exp = topLevelNumber(payload, "exp");
    return exp !== undefined && Number.isFinite(exp) ? exp : undefined;
};

/** How many seconds before its expiry a token is no longer reused. 2.2.2's `expiryMargin`. */
export const EXPIRY_MARGIN = 60;

/**
 * How long, in seconds, until a credential with `remaining` seconds left should be renewed
 * (`tokens.ts` of 2.2.2): `margin` before it expires, unless it does not live much longer than
 * the margin, when the expiry itself is used.
 */
export const renewalDelay = (remaining: number, margin: number): number =>
    Math.min(remaining, Math.max(remaining - margin, margin));

/**
 * Whether a token is still worth giving the server at `nowMillis`, as 2.2.2 decides it
 * (`controller/index.ts:1210-1227`): it is a JWT with an expiry, and it does not expire within
 * its renewal margin. A token whose expiry cannot be read is not reused: the transport cannot
 * tell it is still good, and the next way of authenticating is tried instead.
 */
export const stillValid = (access: AccessToken, nowMillis: number): boolean => {
    const exp = expiryOf(access);
    if (exp === undefined) return false;
    const remaining = Math.max(exp - Math.floor(nowMillis / 1000), 0);
    return remaining > renewalDelay(remaining, EXPIRY_MARGIN);
};
