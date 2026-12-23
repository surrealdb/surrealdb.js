/**
 * The seam that libraries building queries hand the SDK: a SurrealQL text with its bindings
 * (decision 11).
 *
 * A `BoundQuery` is a value. It never changes after it is made, and composing two makes a third.
 * It keeps the pieces it was made from, the text, the values interpolated by `surql` and the
 * bindings named by the caller, and gives the names of interpolated values only when it is read.
 * So the names are fixed by the whole query: the same pieces always give the same text, and a
 * query interpolated into another can never collide with it. 2.2.2 counted names in a global, so
 * a composed query depended on how many had been made before it, anywhere in the program.
 *
 * Two bindings that the caller named alike can still disagree. 2.2.2 threw. Here the query
 * records it, and an operation refuses it with `SurrealEncodeError` before anything is sent:
 * `render` is what an operation calls. Where the text and the names are literals, a binding the
 * text never mentions does not compile, which catches a misspelt name.
 */
import * as Effect from "effect/Effect";
import { SurrealEncodeError } from "./errors.ts";

/** The bindings of a query: each name, without its `$`, and its value. */
export type Bindings = { readonly [name: string]: unknown };

/** One piece of a query: some text, or a value that `surql` interpolated and will name. */
type Piece = { readonly text: string } | { readonly value: unknown };

/** A binding the caller named, in the order it was given. */
type Named = readonly [name: string, value: unknown];

/** What a query reads as: its text, its bindings, and the names given two different values. */
interface Rendered {
    readonly query: string;
    readonly bindings: Bindings;
    readonly conflicts: ReadonlyArray<string>;
}

/** The prefix of the name of an interpolated value. A name the caller chose is never reused. */
const generatedPrefix = "bind__";

/**
 * The keys of the two ways this module makes a query from pieces. They are not exported, so no
 * other module can make a query but through the constructor, `append` and `surql`.
 */
const fromPieces: unique symbol = Symbol("surrealdb/BoundQuery/fromPieces");
const fromTemplate: unique symbol = Symbol("surrealdb/BoundQuery/fromTemplate");

/**
 * The key under which Node, Bun and Deno look for a value's `util.inspect` form, and call it with
 * `(depth, options, inspect)`. It is the global registry's, so nothing is imported from `node:`.
 */
const INSPECT: unique symbol = Symbol.for("nodejs.util.inspect.custom");

/** The part of the options `util.inspect` passes that the rendering reads. */
interface InspectOptions {
    readonly colors?: boolean;
}

/** The `inspect` the runtime passes as the third argument. */
type Inspect = (value: unknown, options: InspectOptions) => string;

const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

const renderPieces = (pieces: ReadonlyArray<Piece>, named: ReadonlyArray<Named>): Rendered => {
    const bindings = new Map<string, unknown>();
    const conflicts: Array<string> = [];
    for (const [name, value] of named) {
        if (!bindings.has(name)) bindings.set(name, value);
        else if (!Object.is(bindings.get(name), value) && !conflicts.includes(name)) {
            conflicts.push(name);
        }
    }
    let next = 0;
    let query = "";
    for (const piece of pieces) {
        if ("text" in piece) {
            query += piece.text;
            continue;
        }
        let name = `${generatedPrefix}${next++}`;
        while (bindings.has(name)) name = `${generatedPrefix}${next++}`;
        bindings.set(name, piece.value);
        query += `$${name}`;
    }
    return {
        query,
        bindings: Object.freeze(Object.fromEntries(bindings)),
        conflicts: Object.freeze(conflicts),
    };
};

class BoundQueryValue {
    // Set by the constructor, or once by `fromPieces` on a query it has just made and nothing
    // else has seen. Nothing changes them after.
    #pieces: ReadonlyArray<Piece>;
    #named: ReadonlyArray<Named>;
    #rendered: Rendered | undefined;

    constructor(query: string, bindings?: Bindings) {
        this.#pieces = Object.freeze([{ text: query }]);
        this.#named = Object.freeze(Object.entries(bindings ?? {}));
    }

    static [fromPieces](
        pieces: ReadonlyArray<Piece>,
        named: ReadonlyArray<Named>,
    ): BoundQueryValue {
        const made = new BoundQueryValue("");
        made.#pieces = Object.freeze(pieces);
        made.#named = Object.freeze(named);
        return made;
    }

    /** A template's text, with each value interpolated and each query spliced in whole. */
    static [fromTemplate](
        strings: TemplateStringsArray,
        values: ReadonlyArray<unknown>,
    ): BoundQueryValue {
        const pieces: Array<Piece> = [];
        const named: Array<Named> = [];
        strings.forEach((text, index) => {
            pieces.push({ text });
            if (index >= values.length) return;
            const value = values[index];
            if (value instanceof BoundQueryValue) {
                pieces.push(...value.#pieces);
                named.push(...value.#named);
            } else {
                pieces.push({ value });
            }
        });
        return BoundQueryValue[fromPieces](pieces, named);
    }

    get #view(): Rendered {
        this.#rendered ??= renderPieces(this.#pieces, this.#named);
        return this.#rendered;
    }

    /** The SurrealQL text, with each interpolated value written as its binding. */
    get query(): string {
        return this.#view.query;
    }

    /** The bindings, frozen: each name the text uses, without its `$`, and its value. */
    get bindings(): Bindings {
        return this.#view.bindings;
    }

    /** The names that two bindings gave different values. A query with any is not sent. */
    get conflicts(): ReadonlyArray<string> {
        return this.#view.conflicts;
    }

    /** This query followed by another, or by more text. Neither is changed. */
    append(other: BoundQueryValue | string): BoundQueryValue {
        if (typeof other === "string") {
            return BoundQueryValue[fromPieces]([...this.#pieces, { text: other }], this.#named);
        }
        return BoundQueryValue[fromPieces](
            [...this.#pieces, ...other.#pieces],
            [...this.#named, ...other.#named],
        );
    }

    /**
     * The form `util.inspect` gives the query, as 2.2.2 rendered it: the text, then each binding
     * under `--- Variables ---`, dimmed when the options say `colors`.
     */
    [INSPECT](_depth: number, options: InspectOptions, inspect: Inspect): string {
        const dim = options.colors === true ? DIM : "";
        const reset = options.colors === true ? RESET : "";
        const lines = [this.query];
        const bindings = Object.entries(this.bindings);
        if (bindings.length > 0) lines.push(`${dim}--- Variables ---${reset}`);
        for (const [name, value] of bindings) {
            const shown = inspect(value, { ...options }).replace(/\n/g, `\n${dim}-- `);
            lines.push(`${dim}-- $${name} = ${shown}${reset}`);
        }
        return lines.join("\n");
    }
}

// ---------------------------------------------------------------------------------------------
// The constructor's check of literal bindings
// ---------------------------------------------------------------------------------------------

/** What may follow `$` in the name of a parameter. */
type NameCharacter =
    | "a"
    | "b"
    | "c"
    | "d"
    | "e"
    | "f"
    | "g"
    | "h"
    | "i"
    | "j"
    | "k"
    | "l"
    | "m"
    | "n"
    | "o"
    | "p"
    | "q"
    | "r"
    | "s"
    | "t"
    | "u"
    | "v"
    | "w"
    | "x"
    | "y"
    | "z"
    | "A"
    | "B"
    | "C"
    | "D"
    | "E"
    | "F"
    | "G"
    | "H"
    | "I"
    | "J"
    | "K"
    | "L"
    | "M"
    | "N"
    | "O"
    | "P"
    | "Q"
    | "R"
    | "S"
    | "T"
    | "U"
    | "V"
    | "W"
    | "X"
    | "Y"
    | "Z"
    | "0"
    | "1"
    | "2"
    | "3"
    | "4"
    | "5"
    | "6"
    | "7"
    | "8"
    | "9"
    | "_";

/** True when the text mentions `$Name` as a whole name, not as the start of a longer one. */
type Mentions<
    Text extends string,
    Name extends string,
> = Text extends `${string}$${Name}${infer Rest}`
    ? Rest extends `${NameCharacter}${string}`
        ? Mentions<Rest, Name>
        : true
    : false;

/** The names among `Names` that the text mentions. */
type MentionedIn<Text extends string, Names extends string> = Names extends unknown
    ? Mentions<Text, Names> extends true
        ? Names
        : never
    : never;

/**
 * Refuses a binding the text never mentions, when both the text and the names are literals: the
 * binding is given `never` as its type, so the compiler names it. With a text or bindings whose
 * names are not known, it asks nothing.
 */
export type Mentioned<Text extends string, B> = string extends Text
    ? unknown
    : string extends keyof B
      ? unknown
      : {
            readonly [Name in Exclude<
                keyof B & string,
                MentionedIn<Text, keyof B & string>
            >]: never;
        };

// ---------------------------------------------------------------------------------------------
// The public value
// ---------------------------------------------------------------------------------------------

/** A SurrealQL text with its bindings. It never changes after it is made. */
export type BoundQuery = BoundQueryValue;

export interface BoundQueryConstructor {
    /**
     * A query of one text and the bindings it names. Where the text and the names are literals,
     * each binding must be mentioned in the text as `$name`.
     */
    new <const Text extends string, const B extends Bindings = Record<never, never>>(
        query: Text,
        bindings?: B & Mentioned<Text, B>,
    ): BoundQuery;
    readonly prototype: BoundQuery;
}

export const BoundQuery: BoundQueryConstructor = BoundQueryValue;

/**
 * What a value with a `then` method in a template is checked against: a Promise, or any value
 * `await` would wait for. Nothing is of this type, so such a template does not compile: its value
 * is not known until it is awaited, and the value itself is no SurrealQL value.
 */
export interface AwaitBeforeBinding {
    readonly "a Promise is awaited before it is a binding of surql": never;
}

/** The values of a template, each value with a `then` method refused. */
export type TemplateValues<V extends ReadonlyArray<unknown>> = {
    readonly [K in keyof V]: V[K] extends { readonly then: (...args: never) => unknown }
        ? AwaitBeforeBinding
        : unknown;
};

/**
 * A query from a template. Each value is sent as a binding, never as text, so it cannot change the
 * query. A `BoundQuery` in the template is spliced in whole, with its bindings, and its names never
 * collide with the template's. A Promise is refused: await it, and put its value in the template.
 *
 * @example surql`SELECT * FROM person WHERE age > ${minimum} LIMIT ${10}`
 */
export const surql = <const V extends ReadonlyArray<unknown>>(
    strings: TemplateStringsArray,
    ...values: V & TemplateValues<V>
): BoundQuery => BoundQueryValue[fromTemplate](strings, values);

// ---------------------------------------------------------------------------------------------
// What an operation sends
// ---------------------------------------------------------------------------------------------

/** The text and the bindings of a call, ready to send. */
export interface QueryText {
    readonly query: string;
    readonly bindings: Bindings;
}

/** Why what was given as a query was refused: it is neither text nor a `BoundQuery`. */
export interface NotAQuery {
    readonly reason: "not-a-query";
}

/** Why a query was refused before it was sent. */
export interface BindingConflict {
    readonly reason: "binding-conflict";
    readonly name: string;
}

const noBindings: Bindings = Object.freeze({});

/**
 * The text and the bindings an operation sends, from a text or a query and the bindings of its
 * options. A name that two bindings give different values is refused, and nothing is sent.
 */
export const render = (
    query: string | BoundQuery,
    bindings?: Bindings,
): Effect.Effect<QueryText, SurrealEncodeError> => {
    // A caller without the types may pass what the types refuse, such as 2.2.2's list to an
    // operation that takes one query: it is refused, unsent, and nothing throws.
    if (typeof query !== "string" && !(query instanceof BoundQueryValue)) {
        const cause: NotAQuery = { reason: "not-a-query" };
        return Effect.fail(new SurrealEncodeError({ path: "query", cause }));
    }
    const whole =
        bindings === undefined
            ? query
            : typeof query === "string"
              ? new BoundQueryValue(query, bindings)
              : query.append(new BoundQueryValue("", bindings));
    if (typeof whole === "string") return Effect.succeed({ query: whole, bindings: noBindings });
    const [conflict] = whole.conflicts;
    if (conflict !== undefined) {
        const cause: BindingConflict = { reason: "binding-conflict", name: conflict };
        return Effect.fail(new SurrealEncodeError({ path: `bindings.${conflict}`, cause }));
    }
    return Effect.succeed({ query: whole.query, bindings: whole.bindings });
};
