/**
 * The facade's builders: 2.2.2's chains of a record operation, of `run` and of `query`. Each chain
 * method sets one option of the client's operation, by 2.2.2's name, so a chain and the options
 * object it stands for send the same request (decision 9, as amended for the facade).
 *
 * A builder is lazy, as 2.2.2's were: nothing is sent until it is awaited, or until its `then`,
 * `catch` or `finally` is called, and every one of those shares that one call. Each chain method
 * gives a new builder and leaves the one it was called on as it was, so one builder may start more
 * than one call, each with what its own chain added.
 *
 * A builder is a `Promise`, so `instanceof Promise` holds, but its own state is never settled:
 * `then`, `catch` and `finally` read a plain `Promise` that carries the call. A runtime whose
 * `Promise` is a JavaScript polyfill, such as React Native's, settles a subclass through
 * `new this.constructor(executor)`, which a builder cannot honour, and a builder never reaches it.
 */

import {
    BoundQuery,
    type DateTime,
    type Duration,
    type ExprLike,
    type Output,
    type Patch,
    type RequestTimeoutLimit,
} from "@surrealdb/effect";
import type * as StandardSchema from "effect/StandardSchema";

/** What a builder's chain adds to the options its operation was called with. */
export interface Chained {
    /** Options laid over the caller's. A field given as `undefined` takes the caller's away. */
    readonly options: Readonly<Record<string, unknown>>;
    /** A condition still to be written. The call writes it before it sends anything. */
    readonly expression: ExprLike;
    /** The answer is made of JSON values, with `jsonify`. */
    readonly json: boolean;
    /** Each statement's answer, failed or not, in place of the results (`queryAnswers`). */
    readonly answers: boolean;
    /** A schema of `run`'s arguments, which checks them before anything is sent. */
    readonly arguments: StandardSchema.StandardSchemaV1<unknown, unknown> | undefined;
}

/** What a builder holds before any chain method is called. */
export const unchained: Chained = Object.freeze({
    options: Object.freeze({}),
    expression: undefined,
    json: false,
    answers: false,
    arguments: undefined,
});

/** Starts the call of a builder, with what its chain added. */
export type Start = (chained: Chained) => Promise<unknown>;

/** The streams of a query, by the client's operation that gives each. */
export type StreamName = "queryStream" | "queryRows" | "queryStatements";

/** Opens a stream of a query, with the options its chain added. Nothing is sent until a loop begins. */
export type OpenStream = (name: StreamName, chained: Chained) => AsyncIterable<unknown>;

/** Satisfies the `Promise` constructor. The state it gives is never read. */
const unsettled = (): void => undefined;

/** The four ways of writing a record, of which one call takes one. */
const writings = { content: undefined, merge: undefined, replace: undefined, patch: undefined };

/** The results a statement's index picks, from an answer of `query` or `queryAnswers`. */
const picked = (answer: unknown, indexes: ReadonlyArray<number>): unknown =>
    indexes.length === 0 || !Array.isArray(answer) ? answer : indexes.map((index) => answer[index]);

/** What every builder has: the call, once started, and the call's own options. */
export abstract class Builder extends Promise<unknown> {
    readonly #start: Start;
    readonly #chained: Chained;
    #call: Promise<unknown> | undefined;

    constructor(start: Start, chained: Chained) {
        super(unsettled);
        this.#start = start;
        this.#chained = chained;
    }

    /** A builder of the same kind, for the same call, with what `chained` holds. */
    protected abstract make(start: Start, chained: Chained): Builder;

    /** What this builder's chain added. */
    protected get chain(): Chained {
        return this.#chained;
    }

    /** This builder with `change` made to what its chain added. */
    protected derive(change: Partial<Chained>): Builder {
        return this.make(this.#start, { ...this.#chained, ...change });
    }

    /** This builder with `options` laid over the options its chain added. */
    protected set(options: Readonly<Record<string, unknown>>): Builder {
        return this.derive({ options: { ...this.#chained.options, ...options } });
    }

    /** The condition of a `WHERE` clause: a query, an expression, or nothing. */
    protected condition(condition: BoundQuery | ExprLike): Builder {
        return condition instanceof BoundQuery
            ? this.derive({
                  options: { ...this.#chained.options, where: condition },
                  expression: undefined,
              })
            : this.derive({
                  options: { ...this.#chained.options, where: undefined },
                  expression: condition,
              });
    }

    /** What the record is written with: one of `content`, `merge`, `replace` and `patch`. */
    protected writing(how: keyof typeof writings, value: unknown): Builder {
        return this.set({ ...writings, [how]: value });
    }

    /** The answer of each statement in place of the results, picked by index. */
    protected answering(indexes: ReadonlyArray<number>): Promise<unknown> {
        return this.derive({ answers: true }).then((answer) => picked(answer, indexes));
    }

    /** The results, picked by index. */
    protected collecting(indexes: ReadonlyArray<number>): Promise<unknown> {
        return this.then((answer) => picked(answer, indexes));
    }

    /** The call, started the first time it is asked for. */
    #run(): Promise<unknown> {
        this.#call ??= this.#start(this.#chained);
        return this.#call;
    }

    // biome-ignore lint/suspicious/noThenProperty: a builder is a Promise whose call starts here
    override then<TResult1 = unknown, TResult2 = never>(
        onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.#run().then(onfulfilled, onrejected);
    }

    override catch<TResult = never>(
        onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
    ): Promise<unknown> {
        return this.#run().catch(onrejected);
    }

    override finally(onfinally?: (() => void) | null): Promise<unknown> {
        return this.#run().finally(onfinally);
    }

    /** A promise derived from a builder is a plain one. */
    static override get [Symbol.species](): PromiseConstructor {
        return Promise;
    }

    /** Abandons the call when aborted: the option `signal`. */
    signal(signal: AbortSignal | undefined): Builder {
        return this.set({ signal });
    }

    /** The call's own request timeout, in milliseconds, or `0` for none, as 2.2.2's was. */
    requestTimeout(limit: number | RequestTimeoutLimit): Builder {
        return this.set({ requestTimeout: limit === 0 ? "none" : limit });
    }

    /** The answer as JSON values, with `jsonify`. */
    json(): Builder {
        return this.derive({ json: true });
    }
}

/** `select`'s chain. */
export class SelectBuilder extends Builder {
    protected make(start: Start, chained: Chained): SelectBuilder {
        return new SelectBuilder(start, chained);
    }
    fields(...fields: ReadonlyArray<string>): Builder {
        return this.set({ fields, value: undefined });
    }
    value(field: string): Builder {
        return this.set({ value: field, fields: undefined });
    }
    where(condition: BoundQuery | ExprLike): Builder {
        return this.condition(condition);
    }
    start(start: number): Builder {
        return this.set({ start });
    }
    limit(limit: number): Builder {
        return this.set({ limit });
    }
    fetch(...fields: ReadonlyArray<string>): Builder {
        return this.set({ fetch: fields });
    }
    version(version: DateTime): Builder {
        return this.set({ version });
    }
    timeout(timeout: Duration): Builder {
        return this.set({ serverTimeout: timeout });
    }
}

/** `create`'s chain. */
export class CreateBuilder extends Builder {
    protected make(start: Start, chained: Chained): CreateBuilder {
        return new CreateBuilder(start, chained);
    }
    content(content: unknown): Builder {
        return this.writing("content", content);
    }
    patch(patch: ReadonlyArray<Patch>): Builder {
        return this.writing("patch", patch);
    }
    output(output: Output): Builder {
        return this.set({ output });
    }
    timeout(timeout: Duration): Builder {
        return this.set({ serverTimeout: timeout });
    }
    version(version: DateTime): Builder {
        return this.set({ version });
    }
}

/** The chain of `update` and of `upsert`. */
export class UpdateBuilder extends Builder {
    protected make(start: Start, chained: Chained): UpdateBuilder {
        return new UpdateBuilder(start, chained);
    }
    content(content: unknown): Builder {
        return this.writing("content", content);
    }
    merge(merge: unknown): Builder {
        return this.writing("merge", merge);
    }
    replace(replace: unknown): Builder {
        return this.writing("replace", replace);
    }
    patch(patch: ReadonlyArray<Patch>): Builder {
        return this.writing("patch", patch);
    }
    where(condition: BoundQuery | ExprLike): Builder {
        return this.condition(condition);
    }
    output(output: Output): Builder {
        return this.set({ output });
    }
    timeout(timeout: Duration): Builder {
        return this.set({ serverTimeout: timeout });
    }
}

/** `insert`'s chain. */
export class InsertBuilder extends Builder {
    protected make(start: Start, chained: Chained): InsertBuilder {
        return new InsertBuilder(start, chained);
    }
    relation(): Builder {
        return this.set({ relation: true });
    }
    ignore(): Builder {
        return this.set({ ignore: true });
    }
    output(output: Output): Builder {
        return this.set({ output });
    }
    timeout(timeout: Duration): Builder {
        return this.set({ serverTimeout: timeout });
    }
    version(version: DateTime): Builder {
        return this.set({ version });
    }
}

/** The chain of `delete` and of `relate`. */
export class WriteBuilder extends Builder {
    protected make(start: Start, chained: Chained): WriteBuilder {
        return new WriteBuilder(start, chained);
    }
    output(output: Output): Builder {
        return this.set({ output });
    }
    timeout(timeout: Duration): Builder {
        return this.set({ serverTimeout: timeout });
    }
}

/** `run`'s chain: the call's own options, `json`, and checks of its answer and its arguments. */
export class RunBuilder extends Builder {
    protected make(start: Start, chained: Chained): RunBuilder {
        return new RunBuilder(start, chained);
    }
    /** A Standard Schema of the answer: the option `decoder`. */
    returns(schema: StandardSchema.StandardSchemaV1<unknown, unknown>): Builder {
        return this.set({ decoder: schema });
    }
    /** A Standard Schema of the arguments, which the call checks before it sends them. */
    args(schema: StandardSchema.StandardSchemaV1<unknown, unknown>): Builder {
        return this.derive({ arguments: schema });
    }
}

/** `query`'s chain, and its streams, each a call of its own. */
export class QueryBuilder extends Builder {
    readonly #open: OpenStream;

    constructor(start: Start, chained: Chained, open: OpenStream) {
        super(start, chained);
        this.#open = open;
    }

    protected make(start: Start, chained: Chained): QueryBuilder {
        return new QueryBuilder(start, chained, this.#open);
    }
    /** Every statement's chunks, as the server sends them: the client's `queryStream`. */
    stream(): AsyncIterable<unknown> {
        return this.#open("queryStream", this.chain);
    }
    /** The rows of one statement, as the server sends them: the client's `queryRows`. */
    rows(): AsyncIterable<unknown> {
        return this.#open("queryRows", this.chain);
    }
    /** Each statement once it is final, with all of its rows: the client's `queryStatements`. */
    statements(): AsyncIterable<unknown> {
        return this.#open("queryStatements", this.chain);
    }
    /** The results, or those of the statements at `indexes`, in their order. */
    collect(...indexes: ReadonlyArray<number>): Promise<unknown> {
        return this.collecting(indexes);
    }
    /** Each statement's answer, failed or not, or those at `indexes`, as `queryAnswers` gives. */
    responses(...indexes: ReadonlyArray<number>): Promise<unknown> {
        return this.answering(indexes);
    }
}
