/**
 * The negative cases of `packages/tests/surrealdb/typecheck/target/api-negative.ts` that `v3/TRACE.md` cites for decision 36 and
 * that no other file checks against `surrealdb`. Each is copied with its name and its
 * reason, against the real declarations. Each `@ts-expect-error` fails the build if the line
 * compiles. Nothing here runs.
 */

import type { Connection, ContentOptions, LiveQueryId, RecordId, Table } from "@surrealdb/effect";
import { Schema } from "effect";

declare const db: Connection;
declare const id: RecordId;
declare const person: Table;
declare const knows: Table;
declare const signal: AbortSignal;
declare const liveId: LiveQueryId;
const Person = Schema.Struct({ name: Schema.String });

// ---- A decoder is never dropped (decision 36).

// @ts-expect-error an option a form does not have is refused beside one it has
export const extraOption = db.query("RETURN 1", { bindings: {}, signal });

// @ts-expect-error a query attached to by its id is never restarted
const restartAttached = db.liveOf(liveId, {
    buffer: { capacity: 1, strategy: "fail" },
    restart: true,
});

declare const patterned: { readonly content: unknown } & {
    readonly [key: `dec${string}`]: unknown;
};
// @ts-expect-error a key pattern that could hide a decoder is refused
export const patternedOptions = db.create(person, patterned);

// The same, for every plain form: one real field beside one that is not.
// @ts-expect-error a misspelt option is refused beside a real one
const misspeltRows = db.queryRows("SELECT 1", { bindings: {}, bufferRow: 1 });
// @ts-expect-error a misspelt decoder is refused, not sent as content
export const misspeltDecoder = db.create(person, { content: { name: "Ada" }, decodr: Person });
// @ts-expect-error a decoder under another case is refused
export const casedDecoder = db.update(person, { content: {}, Decoder: Person });
// @ts-expect-error a misspelt buffer is refused
const misspeltBuffer = db.live(person, { restart: true, bufer: { capacity: 1 } });
// @ts-expect-error an option insert does not have is refused
export const insertExtra = db.insert(person, { content: [], onDuplicate: true });
// @ts-expect-error a field of the edge beside its content is refused
export const edgeExtra = db.relate(id, knows, id, { content: {}, since: 1952 });

declare const eitherOptions:
    | ContentOptions
    | { readonly content: unknown; readonly [key: string]: unknown };
// @ts-expect-error a union of options with one loose member is refused as a whole
export const looseUnion = db.create(person, eitherOptions);

// Three of the cases above need a capability, which a declaration cannot name from here
// (TS2883), so they are exported together with a type that leaves the capability out.
export const needsACapability: ReadonlyArray<unknown> = [
    restartAttached,
    misspeltRows,
    misspeltBuffer,
];
