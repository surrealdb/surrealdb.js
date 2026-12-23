/**
 * The version of the server binary under test, read once from `surreal version`, and the gate a
 * test takes when that server cannot do what it uses. A gated test is registered as skipped, with
 * the version and the reason in its name (`skip.ts`), so the report shows what was not run.
 */
import { test } from "bun:test";
import { versionText } from "./harness-host.ts";
import { notRunnable } from "./skip.ts";

const read = (): readonly [number, number, number] => {
    const output = versionText();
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

/**
 * What a test cannot do on certain server versions only, each of them run and seen to lack it:
 * those versions, exactly, and what they lack. A version not listed runs the test.
 */
export interface ServerDefect {
    /** The server versions seen to lack it, as `major.minor.patch`. */
    readonly versions: ReadonlyArray<string>;
    /** What those versions lack. */
    readonly reason: string;
}

/** A gate by the first version that can, or by the versions that cannot. */
export type ServerNeed = ServerGate | ServerDefect;

const gatedByOne = (gate: ServerNeed): string | undefined => {
    if ("versions" in gate)
        return gate.versions.includes(serverVersion)
            ? `SurrealDB ${serverVersion} is one of ${gate.versions.join(", ")}: ${gate.reason}`
            : undefined;
    return serverBefore(gate.from)
        ? `SurrealDB ${serverVersion} is before ${gate.from}: ${gate.reason}`
        : undefined;
};

/** The reason a test is not run on this server, the first of its gates', or nothing if it runs. */
export const gatedBy = (...gates: ReadonlyArray<ServerNeed | undefined>): string | undefined => {
    for (const gate of gates) {
        const reason = gate === undefined ? undefined : gatedByOne(gate);
        if (reason !== undefined) return reason;
    }
    return undefined;
};

/** `test`, or, on a server one of the gates keeps it from, the test registered as not run. */
export const testOn =
    (...gates: ReadonlyArray<ServerNeed>) =>
    (name: string, body: () => Promise<void> | void, timeout?: number): void => {
        const reason = gatedBy(...gates);
        if (reason === undefined) test(name, body, timeout);
        else notRunnable(name, reason);
    };

/** A query streamed by the server, `query_stream`: SurrealDB 3.3.0 and later serve it. */
export const streaming: ServerGate = {
    from: "3.3.0",
    reason: "the server does not stream a query, so 3.0 answers it SurrealUnsupportedFeatureError",
};

/**
 * A lost transaction conflict with a kind of its own: SurrealDB 3.1.0 and later give one, except
 * the versions of `mislabelledConflicts`.
 */
export const structuredConflicts: ServerGate = {
    from: "3.1.0",
    reason: "the server gives a lost transaction conflict no kind, only a message",
};

/**
 * Run on 3.1.0 and 3.2.0, two transactions on one record over two connections: the loser's
 * answer reports its `COMMIT` as `{ kind: "Query", details: { kind: "NotExecuted" } }`, with the
 * message "Cannot COMMIT: Transaction conflict: Write conflict, retry the transaction", the kind
 * of a statement that did not run. 2.2.2 read it by that kind too (`isSecondaryError`,
 * `isTransactionConflict`), so it found the first statement's "not executed" as the cause and
 * retried nothing. An interactive transaction's `commit` that loses a conflict there fails with
 * the kind `Internal` and no details, so `withTransaction` retries nothing either. 3.3.4 gives
 * both the kind `TransactionConflict`.
 */
export const mislabelledConflicts: ServerDefect = {
    versions: ["3.1.0", "3.2.0"],
    reason: "the server gives a lost transaction conflict no TransactionConflict kind: a batch's COMMIT has the kind NotExecuted, as if it had not run, and an interactive commit the kind Internal, so neither 3.0 nor 2.2.2 can tell the conflict",
};

/**
 * Two transactions on two connections that update one record at once: SurrealDB 2.2.7 answers
 * both as committed, most of the time, yet keeps only one of the two updates, and reports no
 * conflict. 2.3.7 is the first version seen to report the conflict every time; 2.2.2's own test
 * of this ran only from 3.0.
 */
export const conflictsReported: ServerGate = {
    from: "2.3.7",
    reason: "the server acknowledges both of two overlapping transactions on one record but keeps only one's update, and reports no conflict, most of the time",
};

/**
 * The flags the suite's server is started with on this version. SurrealDB 3.2.0 serves the RPC
 * method `gql` only as an experimental capability: without `--allow-experimental=gql` every call
 * is answered "Experimental capability `gql` is not enabled", a SurrealNotAllowedError, and
 * 2.2.2's suite enabled it with `SURREAL_CAPS_ALLOW_EXPERIMENTAL=*`. 3.3.4 serves `gql` without
 * the flag and still takes it. 2.2.7, 2.3.7, 2.7.0, 3.0.0, 3.1.0 and 4.0.0 refuse to start with it,
 * "invalid experimental target name", so it is given from 3.2.0 and before 4.0.0 only.
 */
export const serverFlags: ReadonlyArray<string> =
    !serverBefore("3.2.0") && serverBefore("4.0.0") ? ["--allow-experimental=gql"] : [];

/** The RPC method `gql`, served from SurrealDB 3.2.0 with the flags of `serverFlags`. */
export const gqlMethod: ServerGate = {
    from: "3.2.0",
    reason: 'the server has no RPC method `gql`, and answers "Method not found"',
};

/**
 * `RELATE ONLY` with `RETURN NONE`, which `relate` of one edge sends for `output: "none"`. 2.2.7,
 * 2.3.7, 2.7.0 and 3.0.0 refuse it, "Expected a single result output when using the ONLY
 * keyword"; 3.3.4, 3.3.5, 4.0.0 and 4.0.1 answer nothing.
 */
export const relateReturnsNone: ServerDefect = {
    versions: ["2.2.7", "2.3.7", "2.7.0", "3.0.0"],
    reason: 'the server refuses RELATE ONLY with RETURN NONE, "Expected a single result output when using the ONLY keyword"',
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

/** A RETURN at the top level of a transaction is a value, and the statements after it run. */
export const returnIsAValue: ServerGate = {
    from: "3.4.0",
    reason: "a RETURN at the top level of a transaction ends it early, and the statements after it do not run",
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

/** The `cbor.2` protocol: before 4.0.0 a server speaks plain `cbor` only. */
export const cbor2Protocol: ServerGate = {
    from: "4.0.0",
    reason: "the server does not speak the cbor.2 protocol, so sized numbers are widened",
};

/** The types SurrealDB 4.0 shares with SQL, and its `pgsql` and `mysql` methods. */
export const types40: ServerGate = {
    from: "4.0.0",
    reason: "the server has no dates, times, timestamps, intervals, big decimals or regexes of SQL, and no pgsql or mysql method",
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
