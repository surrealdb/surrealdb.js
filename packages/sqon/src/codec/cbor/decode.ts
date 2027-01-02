/**
 * The CBOR items of the protocol, read strictly. The general decoder of `@surrealdb/cbor` reads
 * any CBOR; this one refuses what the protocol does not allow, rather than reading it as some
 * other value:
 *
 * - an integer outside the signed 64-bit range, except where a u64 is allowed: the content of
 *   tag 186 and the seconds of a duration;
 * - a map key that is not text, and a key that appears twice;
 * - text that is not UTF-8, and an indefinite text whose chunk splits a code point;
 * - a tag the codec does not know, and a simple value that is not false, true, null or undefined;
 * - a float in the array of a tag that holds integers, which reads as the same number;
 * - bytes left over after the item.
 *
 * A map is read into an object whose `__proto__` key, if it has one, is a key like any other.
 */
import { CborBreak, type Major } from "@surrealdb/cbor";
import { InvalidNumberError, UnsupportedValueError } from "../../errors.ts";
import type { StrictReader } from "./reader.ts";

/** What reads a tag's content into a value */
export type TagReaders = Readonly<Record<number, (value: unknown) => unknown>>;

/** Where an integer past the signed 64-bit range may stand, as a u64 */
const Wide = {
    /** Nowhere */
    No: 0,
    /** As this item */
    Item: 1,
    /** As the first element of this array */
    First: 2,
} as const;
type Wide = (typeof Wide)[keyof typeof Wide];

/** The tags whose content holds a u64, and where in it */
const WIDE_TAGS: ReadonlyMap<number, Wide> = new Map([
    // u64
    [186, Wide.Item],
    // A duration, whose seconds are a u64
    [14, Wide.First],
]);

/**
 * The tags whose content is an array of integers, read where a float in it would read as the
 * same number: a timestamp, `[seconds, nanoseconds]`, and an interval, `[months, days,
 * microseconds]`, of cbor.2. The server refuses a float in either.
 */
const INTEGER_ARRAY_TAGS: ReadonlySet<number> = new Set([190, 191]);

// These tags hold user values. Other tag payloads (including geometry coordinates
// and the number inside F16/F32) are metadata consumed by their own strict readers.
const VALUE_TAGS: ReadonlySet<number> = new Set([8, 49, 50, 51, 56]);
type FloatReader = ((value: number) => unknown) | undefined;

const I64_MAX = 2n ** 63n - 1n;

const BREAK = 0xff;

/** Each text item or chunk is length-delimited. A leading U+FEFF is part of its value. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The one item `reader` holds, read by the protocol's rules */
export function decodeStrict(reader: StrictReader, tags: TagReaders, floats: FloatReader): unknown {
    const value = item(reader, tags, Wide.No, floats);

    if (!reader.atEnd) throw new UnsupportedValueError("CBOR bytes follow the item");

    return value;
}

function item(
    r: StrictReader,
    tags: TagReaders,
    wide: Wide,
    floats: FloatReader,
    parentTag?: number,
): unknown {
    const [major, info] = r.readMajor();

    switch (major) {
        case 0: {
            const value = r.readMajorLength(info);
            if (typeof value === "bigint" && value > I64_MAX && wide !== Wide.Item) {
                throw new InvalidNumberError(
                    `The integer ${value} is outside the signed 64-bit range, and is not a u64`,
                );
            }
            return value;
        }
        case 1: {
            const length = r.readMajorLength(info);
            if (typeof length === "bigint") {
                if (length > I64_MAX) {
                    throw new InvalidNumberError(
                        `The integer ${-(length + 1n)} is outside the signed 64-bit range`,
                    );
                }
                return -(length + 1n);
            }
            // CBOR stores -1 - n. Convert before adding one so adjacent large negatives
            // stay distinct and every result below MIN_SAFE_INTEGER is a bigint.
            return length >= Number.MAX_SAFE_INTEGER ? -(BigInt(length) + 1n) : -(length + 1);
        }
        case 2: {
            const bytes = info === 31 ? chunks(r, 2) : r.readBytes(Number(r.readMajorLength(info)));
            return new Uint8Array(bytes).buffer;
        }
        case 3:
            return info === 31 ? text(r) : decodeText(r.readBytes(Number(r.readMajorLength(info))));
        case 4: {
            const out: unknown[] = [];
            const integers = parentTag !== undefined && INTEGER_ARRAY_TAGS.has(parentTag);
            const element = () => {
                // A visitor must never turn an invalid direct record key into a valid one.
                if (parentTag === 8 && out.length === 1) {
                    const head = r.peekUint8();
                    if (head >= 0xf9 && head <= 0xfb) {
                        throw new InvalidNumberError("A record id key cannot be a float");
                    }
                }
                const value = item(
                    r,
                    tags,
                    out.length === 0 && wide === Wide.First ? Wide.Item : Wide.No,
                    floats,
                );
                if (integers && r.isFloat) {
                    throw new InvalidNumberError("A float where the CBOR tag holds integers");
                }
                out.push(value);
            };
            if (info === 31) {
                while (r.peekUint8() !== BREAK) element();
                r.skip();
                return out;
            }
            const length = Number(r.readMajorLength(info));
            for (let i = 0; i < length; i++) element();
            return out;
        }
        case 5: {
            const out: Record<string, unknown> = {};
            if (info === 31) {
                while (r.peekUint8() !== BREAK) entry(r, tags, out, floats);
                r.skip();
                return out;
            }
            const length = Number(r.readMajorLength(info));
            for (let i = 0; i < length; i++) entry(r, tags, out, floats);
            return out;
        }
        case 6: {
            const tag = Number(r.readMajorLength(info));
            const read = tags[tag];
            if (read === undefined) {
                throw new UnsupportedValueError(`CBOR tag ${tag} is not a tag of the protocol`);
            }
            return read(
                item(
                    r,
                    tags,
                    WIDE_TAGS.get(tag) ?? Wide.No,
                    floats && VALUE_TAGS.has(tag) ? floats : undefined,
                    tag,
                ),
            );
        }
        case 7: {
            const value = simple(r, info);
            return floats && typeof value === "number" ? floats(value) : value;
        }
    }

    return major satisfies never;
}

/** One key and its value, into `out` */
function entry(
    r: StrictReader,
    tags: TagReaders,
    out: Record<string, unknown>,
    floats: FloatReader,
): void {
    // A key is text: its head is read here, so that a key of another kind is never read
    const [major, info] = r.readMajor();
    if (major !== 3) {
        throw new UnsupportedValueError(`A CBOR map key must be text, not major type ${major}`);
    }
    const key = info === 31 ? text(r) : decodeText(r.readBytes(Number(r.readMajorLength(info))));

    if (Object.hasOwn(out, key)) {
        throw new UnsupportedValueError(`The CBOR map repeats the key ${JSON.stringify(key)}`);
    }

    const value = item(r, tags, Wide.No, floats);
    if (key === "__proto__") {
        // An assignment would set the object's prototype instead of a key
        Object.defineProperty(out, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    } else {
        out[key] = value;
    }
}

/** A simple value or a float */
function simple(r: StrictReader, info: number): unknown {
    switch (info) {
        case 20:
            return false;
        case 21:
            return true;
        case 22:
            return null;
        case 23:
            return undefined;
        case 25:
            return r.readFloat16();
        case 26:
            return r.readFloat32();
        case 27:
            return r.readFloat64();
        case 31:
            throw new CborBreak();
    }
    throw new UnsupportedValueError(`CBOR simple value ${info} is not a value of the protocol`);
}

function decodeText(bytes: Uint8Array): string {
    try {
        return UTF8.decode(bytes);
    } catch {
        throw new UnsupportedValueError("CBOR text that is not UTF-8");
    }
}

/** An indefinite text, each of whose chunks must be UTF-8 on its own */
function text(r: StrictReader): string {
    return definite(r, 3).map(decodeText).join("");
}

/** An indefinite byte string, joined */
function chunks(r: StrictReader, major: Major): Uint8Array {
    const parts = definite(r, major);
    const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

/** The definite chunks of an indefinite string of `major`, up to its break */
function definite(r: StrictReader, major: Major): Uint8Array[] {
    const parts: Uint8Array[] = [];
    for (;;) {
        const [chunkMajor, info] = r.readMajor();
        if (chunkMajor === 7 && info === 31) return parts;
        if (chunkMajor !== major || info === 31) {
            throw new UnsupportedValueError(
                "An indefinite CBOR string holds a chunk of another kind",
            );
        }
        parts.push(r.readBytes(Number(r.readMajorLength(info))));
    }
}
