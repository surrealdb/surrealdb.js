/**
 * The strict wire check (decision 26). Before a value is written, what the wire cannot carry is
 * refused: a `Map`, an instance of a class that is not a SurrealDB value, a symbol, a function,
 * an object with a symbol key, a cycle, and text with a lone surrogate.
 *
 * The check costs nothing the encoder did not already do on a value that passes. Each node is
 * classified where the CBOR replacer would have handed it on unchanged, which is after every
 * SurrealDB value has been turned into its tag; a cycle is left to overflow the stack. Only once
 * something has failed is the value walked a second time, to find the path to what failed.
 */
import { Encoded, Tagged } from "@surrealdb/cbor";
import { type WirePath, WireValueError } from "../errors.ts";

/** A lone surrogate: a high one not followed by a low one, or a low one not after a high one */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Whether `text` can be written as UTF-8. `isWellFormed` answers at once for a string that holds
 * only Latin-1, which is most of them; an engine without it uses the pattern.
 */
/** Text with ES2024's `isWellFormed`, which an older library does not declare */
type WellFormedText = string & { isWellFormed(): boolean };

export const isWellFormed: (text: string) => boolean =
    typeof (String.prototype as Partial<WellFormedText>).isWellFormed === "function"
        ? // A type assertion at a boundary: the engine was just found to have the method, which
          // an older library does not declare; it is called directly, as it is on a hot path
          (text) => (text as WellFormedText).isWellFormed()
        : (text) => !LONE_SURROGATE.test(text);

/** Whether `value` is an object the encoder writes as a map of its own string keys */
function isPlain(value: object): boolean {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** The name of the class `value` is an instance of, for the message */
function classOf(value: object): string {
    // A type assertion at a boundary: any object may have a constructor, and its name is read
    // only to be checked
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === "string" && name !== "" ? name : "an anonymous class";
}

/**
 * `value` itself, when the wire can carry it as the encoder will write it, or a refusal. It is
 * given only what the replacer passes on unchanged: primitives, arrays, plain objects, bytes,
 * the encoder's own tags and pre-encoded items, and whatever else the caller handed in.
 */
export function strict(value: unknown): unknown {
    switch (typeof value) {
        case "string":
            if (isWellFormed(value)) return value;
            throw new WireValueError("lone-surrogate", []);
        case "object": {
            if (value === null || Array.isArray(value)) return value;
            if (isPlain(value)) {
                const symbols = Object.getOwnPropertySymbols(value);
                if (symbols.length === 0) return value;
                throw new WireValueError("symbol-key", [], String(symbols[0]));
            }
            if (
                value instanceof Uint8Array ||
                value instanceof ArrayBuffer ||
                value instanceof Tagged ||
                value instanceof Encoded
            ) {
                return value;
            }
            if (value instanceof Map) throw new WireValueError("map", []);
            throw new WireValueError("instance", [], classOf(value));
        }
        case "symbol":
            throw new WireValueError("symbol", [], String(value));
        case "function":
            throw new WireValueError("function", [], value.name || undefined);
        default:
            // A number, a boolean, a bigint or undefined, which the replacer has already shaped
            return value;
    }
}

/**
 * A path as a chain from the last step back to the root, so that taking a step costs one link
 * and not a copy: a value nested a hundred thousand deep is walked in linear time
 */
type Trail = { readonly step: string | number; readonly up: Trail } | undefined;

/** The steps of `trail` from the root */
function pathOf(trail: Trail): WirePath {
    const path: (string | number)[] = [];
    for (let at = trail; at !== undefined; at = at.up) path.push(at.step);
    return path.reverse();
}

/** A step of the walk: a node to visit, or an ancestor to leave */
type Step =
    | { readonly node: unknown; readonly trail: Trail; readonly key: boolean }
    | { readonly leave: object };

/**
 * Where in `root` the strict check fails, as the encoder would meet it, or `undefined` when it
 * does not. Run only after an encode has failed, so its cost is never paid by a value that is
 * sent. The walk keeps its own stack, so a value deep enough to overflow the encoder's does
 * not overflow this one, and it tracks the nodes above the current one to find a cycle.
 *
 * @param root The value given to the codec
 * @param replace The codec's replacer, which shapes each node as the encoder will see it
 */
export function locate(
    root: unknown,
    replace: (value: unknown) => unknown,
): WireValueError | undefined {
    const above = new Map<object, Trail>();
    const steps: Step[] = [{ node: root, trail: undefined, key: false }];

    for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
        if ("leave" in step) {
            above.delete(step.leave);
            continue;
        }

        const { node, trail, key } = step;

        if (typeof node === "object" && node !== null && above.has(node)) {
            return new WireValueError(
                "cycle",
                pathOf(trail),
                `it is the value at ${new WireValueError("cycle", pathOf(above.get(node))).at}`,
            );
        }

        let shaped: unknown;
        try {
            // As the encoder reads it: the replacer's answer, or the node when it gives none
            shaped = replace(node) ?? node;
        } catch (error) {
            if (!(error instanceof WireValueError)) return undefined;
            const detail = key
                ? `in a key${error.detail ? `: ${error.detail}` : ""}`
                : error.detail;
            return new WireValueError(error.reason, pathOf(trail), detail);
        }

        if (typeof node === "object" && node !== null) {
            above.set(node, trail);
            steps.push({ leave: node });
        }

        // The children, pushed last first so that they are visited in the encoder's order
        if (Array.isArray(shaped)) {
            for (let i = shaped.length - 1; i >= 0; i--) {
                steps.push({ node: shaped[i], trail: { step: i, up: trail }, key: false });
            }
        } else if (shaped instanceof Tagged) {
            // A tag is how a SurrealDB value is written, not a step the caller wrote
            steps.push({ node: shaped.value, trail, key: false });
        } else if (typeof shaped === "object" && shaped !== null && isPlain(shaped)) {
            const entries = Object.entries(shaped);
            for (let i = entries.length - 1; i >= 0; i--) {
                const [name, value] = entries[i] as [string, unknown];
                const next = { step: name, up: trail };
                steps.push({ node: value, trail: next, key: false });
                steps.push({ node: name, trail: next, key: true });
            }
        }
    }

    return undefined;
}

/**
 * The result of `run`, which encodes `root`; or, when it fails on the strict check or overflows
 * the stack, the strict check's error with the path to the value that failed. Any other error,
 * and a failure the walk cannot place, is thrown as it was.
 */
export function guarded<A>(root: unknown, replace: (value: unknown) => unknown, run: () => A): A {
    try {
        return run();
    } catch (error) {
        if (!(error instanceof WireValueError) && !(error instanceof RangeError)) throw error;
        throw locate(root, replace) ?? error;
    }
}
