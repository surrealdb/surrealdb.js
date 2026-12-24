/**
 * Type tests of the session ledger of a transport (decision 24). Nothing here runs.
 *
 * A refresh token is sent only once: the `refresh` call of a restore needs a `Spent` record, which
 * only the ledger's `spend` makes, and which it makes by taking the token out.
 */
import * as Redacted from "effect/Redacted";
import type * as Types from "effect/Types";
import { AccessToken, RefreshToken } from "../../../../sdk/src/Brand.ts";
import {
    type AuthLadder,
    type Ledger,
    refreshParams,
    type Spent,
} from "../../../../sdk/src/internal/sessions.ts";

declare const ledger: Ledger;

const access = AccessToken(Redacted.make("a"));
const refresh = RefreshToken(Redacted.make("r"));

/** `spend` is the one source of a `Spent`, and it may have none to give. */
export const spendGives: Types.Equals<ReturnType<Ledger["spend"]>, Spent | undefined> = true;

// @ts-expect-error a refresh is sent only with what `spend` took out, never a pair made up here
export const madeUp = refreshParams({ access, refresh });

// @ts-expect-error nor with a copy of one: the copy has not the record's private field
export const copied = (spent: Spent) => refreshParams({ ...spent });

// @ts-expect-error a token is redacted and branded: a plain string is not one
export const plainToken: AuthLadder = { token: "secret", credentials: undefined, refresh: false };

/** The ladder holds each way at most once, in the order its fields are read. */
export const ladderKeys: Types.Equals<keyof AuthLadder, "token" | "credentials" | "refresh"> = true;
