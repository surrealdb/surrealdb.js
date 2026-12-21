/**
 * What the session's rows of `v3/PARITY.md` say of their answers and arguments, against the real
 * declarations of `surrealdb`. Nothing here runs.
 *
 * - `use` answers nothing, and takes no `null`: 2.2.2 answered what was selected and took `null`
 *   to clear a selection.
 * - `authenticate` takes an `AccessToken` and answers nothing.
 * - `signin` and `signup` answer `Tokens` whose access token is `Redacted`.
 */

import {
    type AccessToken,
    type Connection,
    Database,
    Namespace,
    type Tokens,
} from "@surrealdb/effect";
import type { Effect, Redacted, Types } from "effect";

declare const db: Connection;
declare const token: AccessToken;

export const useAnswersNothing: Types.Equals<
    Effect.Success<ReturnType<typeof db.use>>,
    void
> = true;
export const selected = db.use({ namespace: Namespace("app"), database: Database("main") });
// @ts-expect-error a selection cannot be cleared with null: 3.0 cannot send it
export const cleared = db.use({ namespace: null });

export const authenticateAnswersNothing: Types.Equals<
    Effect.Success<ReturnType<typeof db.authenticate>>,
    void
> = true;
// @ts-expect-error authenticate takes an AccessToken, not a plain string
export const plainToken = db.authenticate("token");
export const marked = db.authenticate(token);

export const signinAnswersTokens: Types.Equals<
    Effect.Success<ReturnType<typeof db.signin>>,
    Tokens
> = true;
export const accessIsRedacted: Types.Equals<
    Tokens["access"] extends Redacted.Redacted<string> ? true : false,
    true
> = true;
