/**
 * The readable form `util.inspect` gives a value, as 2.2.2 rendered it.
 *
 * Node, Bun and Deno look up a method under the registered symbol
 * `nodejs.util.inspect.custom` and call it with `(depth, options, inspect)`.
 * The symbol comes from the global registry, so this module imports nothing:
 * a browser or worker never loads `node:util`, and no export condition is
 * needed.
 */
export const INSPECT: unique symbol = Symbol.for("nodejs.util.inspect.custom");

/**
 * The part of the options `util.inspect` passes that the rendering reads.
 */
export interface InspectOptions {
    readonly colors?: boolean;
    readonly depth?: number | null;
    readonly compact?: boolean | number;
    readonly breakLength?: number;
    readonly maxArrayLength?: number | null;
}

/**
 * The `inspect` function the runtime passes as the third argument.
 */
export type Inspect = (value: unknown, options: InspectOptions) => string;

/**
 * The ANSI colours 2.2.2 gave each value class.
 */
export const Colour = {
    blue: "\x1b[94m",
    cyan: "\x1b[96m",
    green: "\x1b[92m",
    purple: "\x1b[95m",
    yellow: "\x1b[93m",
} as const;

const RESET = "\x1b[0m";

/**
 * Wrap `text` in `colour` when the options ask for colours.
 */
export function paint(
    text: string,
    colour: (typeof Colour)[keyof typeof Colour],
    options: InspectOptions | undefined,
): string {
    return options?.colors ? `${colour}${text}${RESET}` : text;
}

/**
 * `count word`, or `count plural` when there is not exactly one.
 */
export function plural(count: number, word: string, many?: string): string {
    return `${count} ${count === 1 ? word : (many ?? `${word}s`)}`;
}

interface Chunks<T> {
    chunks: T[][];
    chunk: T[];
}

/**
 * The layout 2.2.2 gave the members of a geometry.
 */
export interface ArrayLayout<T> {
    readonly items: readonly T[];
    readonly formatter: (item: T) => string;
    readonly chunking?: (acc: Chunks<T>, item: T) => Chunks<T>;
    readonly prefix: string;
    readonly separator: string;
    readonly suffix: string;
    /** At or under this many items, one line. Default 3. */
    readonly inline?: number;
}

/**
 * Lay out the members of a geometry on one line or several, as 2.2.2 did.
 */
export function formatArray<T>(options: InspectOptions, layout: ArrayLayout<T>): string {
    const { items, formatter, prefix, separator, suffix } = layout;
    const maxLen = options.maxArrayLength ?? 100;
    const inline = layout.inline ?? 3;

    if (items.length === 0) return `${prefix}${suffix}`;

    const limited = maxLen >= 0 && items.length > maxLen;
    const visible = limited ? items.slice(0, maxLen) : items;
    const remaining = items.length - visible.length;

    let formatted: string[];
    const chunking = layout.chunking;
    if (chunking) {
        const acc = visible.reduce<Chunks<T>>((a, item) => chunking(a, item), {
            chunks: [],
            chunk: [],
        });
        if (acc.chunk.length > 0) acc.chunks.push(acc.chunk);
        formatted = acc.chunks.map((chunk) => chunk.map(formatter).join(separator));
    } else {
        formatted = visible.map(formatter);
    }

    if (items.length <= inline) {
        return `${prefix}${formatted.join(separator)}${
            limited ? `${separator}... ${remaining} more` : ""
        }${suffix}`;
    }

    const indent = "  ";
    const lines = formatted.map((f) => indent + f.replace(/\n/g, `\n${indent}`));
    if (limited) lines.push(`${indent}... ${remaining} more`);
    return `${prefix}\n${lines.join(`${separator}\n`)}\n${suffix}`;
}

/**
 * Group points four to a line, as 2.2.2 did in compact mode.
 */
export function chunkFour<T>(acc: Chunks<T>, item: T): Chunks<T> {
    if (acc.chunk.length < 4) {
        acc.chunk.push(item);
    } else {
        acc.chunks.push(acc.chunk);
        acc.chunk = [item];
    }
    return acc;
}
