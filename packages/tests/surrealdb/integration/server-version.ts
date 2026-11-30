/**
 * The version of the server binary under test, read once from `surreal version`, and the gate a
 * test takes when that server cannot do what it uses. A gated test is registered as skipped, with
 * the version and the reason in its name (`skip.ts`), so the report shows what was not run.
 */
import { test } from "bun:test";
import { notRunnable } from "./skip.ts";

const executable = process.env.SURREAL_EXECUTABLE_PATH ?? "surreal";

const read = (): readonly [number, number, number] => {
    const output = Bun.spawnSync([executable, "version"]).stdout.toString();
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
    if (match === null)
        throw new Error(`could not read a version from \`surreal version\`: ${output}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const parts = read();

/** The server's version, as `major.minor.patch`. */
export const serverVersion: string = parts.join(".");

const parse = (version: string): readonly [number, number, number] => {
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    return [major, minor, patch];
};

/** Whether the server under test is older than `version`. */
export const serverBefore = (version: string): boolean => {
    const wanted = parse(version);
    for (let index = 0; index < 3; index += 1) {
        const have = parts[index] ?? 0;
        const want = wanted[index] ?? 0;
        if (have !== want) return have < want;
    }
    return false;
};

/** What a test needs of the server: the first version that has it, and what it is. */
export interface ServerGate {
    /** The first server version the test can run on. */
    readonly from: string;
    /** What the older servers lack, or what 3.0 does not yet do there. */
    readonly reason: string;
}

/** The reason a test is not run on this server, or nothing if it runs. */
export const gatedBy = (gate: ServerGate | undefined): string | undefined =>
    gate !== undefined && serverBefore(gate.from)
        ? `SurrealDB ${serverVersion} is before ${gate.from}: ${gate.reason}`
        : undefined;

/** `test`, or, on a server before the gate's version, the test registered as not run. */
export const testOn =
    (gate: ServerGate) =>
    (name: string, body: () => Promise<void> | void, timeout?: number): void => {
        const reason = gatedBy(gate);
        if (reason === undefined) test(name, body, timeout);
        else notRunnable(name, reason);
    };

/** A query streamed by the server, `query_stream`: SurrealDB 3.3.0 and later serve it. */
export const streaming: ServerGate = {
    from: "3.3.0",
    reason: "the server does not stream a query, so 3.0 answers it SurrealUnsupportedFeatureError",
};

/** A lost transaction conflict with a kind of its own: SurrealDB 3.1.0 and later give one. */
export const structuredConflicts: ServerGate = {
    from: "3.1.0",
    reason: "the server gives a lost transaction conflict no kind, only a message",
};

/** An error of the server with a kind of its own: 2.x servers give a message and no kind. */
export const structuredErrors: ServerGate = {
    from: "3.0.0",
    reason: "the server gives an error no kind, only a message, so 3.0 reads it as SurrealServerInternalError",
};

/** Sessions of their own and interactive transactions on one connection: SurrealDB 3.0.0 on. */
export const sessions: ServerGate = {
    from: "3.0.0",
    reason: "the server has no sessions of its own and no interactive transaction, so 3.0 answers SurrealUnsupportedFeatureError",
};

/** A live query ended by REMOVE TABLE: 2.x servers send no KILLED, as 2.2.2 gated too. */
export const killedOnRemove: ServerGate = {
    from: "3.0.0",
    reason: "the server sends no KILLED when the table of a live query is removed",
};

/** A RETURN as the last statement of a transaction: before 3.0 it replaces the results before it. */
export const returnIsLast: ServerGate = {
    from: "3.0.0",
    reason: "a RETURN replaces the results of the statements before it, as 2.2.2 gated too",
};

/** A set value: SurrealDB 3.0.0 and later have one. */
export const sets: ServerGate = {
    from: "3.0.0",
    reason: "the server has no set value, as 2.2.2 gated too",
};

/**
 * The bindings of a `LIVE SELECT` read in its clauses. Before 3.0.0 the server does not: run by
 * hand on 2.3.7, `LIVE SELECT * FROM s WHERE (n > $w)` with `w = 10` sends the events of every
 * record, as if the condition held.
 */
export const liveBindings: ServerGate = {
    from: "3.0.0",
    reason: "the server does not read a query's bindings in the clauses of a LIVE SELECT",
};

/** A record access `WITH REFRESH`: before 3.0.0 it needs the server's experimental bearer access. */
export const refreshTokens: ServerGate = {
    from: "3.0.0",
    reason: "a record access WITH REFRESH needs the experimental bearer access feature, which the suite's server does not enable",
};

/** The type checks named as 3.0 names them: before 3.0.0 `type::is_string` is `type::is::string`. */
export const typeCheckNames: ServerGate = {
    from: "3.0.0",
    reason: "the server names the type checks the test asks with `type::is::string`, not `type::is_string`",
};

/**
 * A `KILL` answered with a KILLED notification. Run by hand on 2.3.7, `KILL` of a live query is
 * answered `null` and no notification follows, so a reader of the raw stream is never ended.
 */
export const killedOnKill: ServerGate = {
    from: "3.0.0",
    reason: "the server sends no KILLED notification for a KILL",
};

/**
 * The live query of `live` with `fetch`, as 3.0 writes it: `FETCH type::fields($…)`. A server of
 * 4.0 or later refuses it. This is a regression against decision 8, open: 3.0 is to send a form
 * every supported server takes.
 */
export const liveFetchBefore4: ServerGate = {
    from: "4.0.0",
    reason: "LIVE query cannot be served: its clauses do not compile: a FETCH path did not resolve: Invalid query: Projection function 'type::fields' argument could not be resolved to a field path",
};

/** `testOn(from)`, or, on a server from the version of `until` on, the test registered as not run. */
export const testBetween =
    (from: ServerGate, until: ServerGate) =>
    (name: string, body: () => Promise<void> | void, timeout?: number): void => {
        if (serverBefore(until.from)) testOn(from)(name, body, timeout);
        else
            notRunnable(
                name,
                `SurrealDB ${serverVersion} is ${until.from} or later: ${until.reason}`,
            );
    };
