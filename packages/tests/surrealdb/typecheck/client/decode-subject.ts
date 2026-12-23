/**
 * 2.2.2's `SchemaValidationError` in 3.0 (decisions 10, 25 and 32). Nothing here runs.
 *
 * 2.2.2 named what failed in `subject`, a sentence such as `result of fn::add`, because one error
 * class was thrown by every call. In 3.0 the failure is in the error channel of the one call that
 * decoded, so the call is the subject: `SurrealDecodeError` is in `run`'s union only when `run` is
 * given a decoder. What is left of `subject` is which answer of the call failed, `statement`, and
 * 2.2.2's `issues` is `cause`. A value that was refused before it was sent is `SurrealEncodeError`,
 * whose `path` says where.
 */

import type { Connection, SurrealDecodeError, SurrealEncodeError } from "@surrealdb/effect";
import { type Effect, Schema, type Types } from "effect";

declare const db: Connection;
declare const decodeError: SurrealDecodeError;
declare const encodeError: SurrealEncodeError;

// `statement` is the index of the answer that failed, and `cause` the schema's own issues.
export const statement: Types.Equals<typeof decodeError.statement, number> = true;
export const cause: Types.Equals<typeof decodeError.cause, unknown> = true;
// `path` says where in the value sent the encoder refused it.
export const path: Types.Equals<typeof encodeError.path, string> = true;

// The call is the subject: only `run` with a decoder can fail to decode its result.
const decoded = db.run("fn::add", [1, 2], { decoder: Schema.Number });
const plain = db.run("fn::add", [1, 2]);
export const decodedCanFail: Types.Equals<
    Extract<Effect.Error<typeof decoded>, SurrealDecodeError>,
    SurrealDecodeError
> = true;
export const plainCannot: Types.Equals<
    Extract<Effect.Error<typeof plain>, SurrealDecodeError>,
    never
> = true;

// @ts-expect-error 2.2.2's `subject` has no 3.0 form: the call that failed is the subject
void decodeError.subject;
