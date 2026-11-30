/**
 * The blocks of one decoded `shaped` answer, read as their rows (`internal/shaped.ts` of 2.2.2).
 *
 * A block names its shapes by id, in a scope. One HTTP answer is its own scope: nothing follows it
 * that could name a shape it announced, so each answer is read with a reader of its own. A block
 * reaches a value only through tag 57, which only the shaped codec decodes, so user data cannot
 * imitate one. The walk enters arrays and plain objects only, never a value class such as a
 * `RecordId`. Over WebSocket the connection's wire does the same, with a scope for each stream
 * and live query (`@surrealdb/connection`, `frames.ts`).
 *
 * Pure. It throws what the codec throws for a block it cannot read; the caller turns that into
 * its own error.
 */
import { BlockReader, ShapedBlock, type ShapedCodec } from "@surrealdb/sqon";

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype;

/** `value` with every block in it read as rows, in one scope of its own. */
export const resolveBlocks = (value: unknown, codec: ShapedCodec): unknown => {
    const reader = new BlockReader();
    const walk = (item: unknown): unknown => {
        if (item instanceof ShapedBlock) return codec.rows(item, reader);
        if (Array.isArray(item)) {
            let changed = false;
            const out = item.map((each) => {
                const resolved = walk(each);
                if (resolved !== each) changed = true;
                return resolved;
            });
            return changed ? out : item;
        }
        if (isPlain(item)) {
            let changed = false;
            const out: Record<string, unknown> = {};
            for (const [name, each] of Object.entries(item)) {
                const resolved = walk(each);
                if (resolved !== each) changed = true;
                out[name] = resolved;
            }
            return changed ? out : item;
        }
        return item;
    };
    return walk(value);
};
