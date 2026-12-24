import type { Types } from "effect";
import type { QueryType, StatementResult } from "surrealdb";

export const queryKinds: Types.Equals<QueryType, "live" | "kill" | "other"> = true;
export const reportedKind: Types.Equals<StatementResult["type"], QueryType> = true;

// @ts-expect-error unknown statements have the kind "other"
export const unknownKind: QueryType = "unknown";
