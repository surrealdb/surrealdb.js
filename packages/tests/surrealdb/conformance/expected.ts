/**
 * The conformance scenarios the 3.0 driver is known to fail, each with its reason and the row
 * that owes the fix. `run.ts` reads this list: a failure that is not here fails the gate, and so
 * does a scenario here that passes, so the list says what is true and nothing stays on it after
 * its feature is built.
 *
 * Checked against `@surrealdb/protocol` 0.15.0 on SurrealDB 3.3.4 and 3.3.5, the line CI runs
 * it on: no result changed from 0.14.0. What 0.15.0 changed of the scenarios is a wire format a
 * scenario may pin on `connect`, which the driver reads; the one scenario that pins it, plain
 * `cbor` for the sized numbers, runs only from SurrealDB 4.0.0.
 */

export type ConformanceTransport = "ws" | "http";

export interface ExpectedFailure {
    /** The transports it fails on, at least one. A transport the scenario does not run on is not named. */
    readonly transports: readonly [ConformanceTransport, ...ReadonlyArray<ConformanceTransport>];
    /** Why it fails. */
    readonly reason: string;
    /** Where the fix is owed: a row of `v3/PARITY.md` or `v3/TRACE.md`, or the 2.x job's list. */
    readonly owed: string;
    /** The step that fails, counted from 1 as the runner counts it, and the op it runs. */
    readonly step: number;
    readonly op: string;
    /** Text of the runner's message after `step N (op): `: a failure that says otherwise is a problem. */
    readonly message: string;
}

const both = ["ws", "http"] as const;

/** The scenarios the 3.0 driver is known to fail, by name. */
export const expectedFailures = {
    // The two limits the 2.x conformance job leaves out too (`.github/workflows/check.yml`).
    "deny-rpc-run-is-not-bypassed": {
        transports: both,
        reason: "run() is sent as a query of the function, not as the run method",
        owed: "the 2.x conformance job's list",
        step: 1,
        op: "run",
        message: "expected an error, got 3",
    },
    "query-values-survive-the-full-stack": {
        transports: both,
        reason: "an integral float reads back as an integer",
        owed: "the 2.x conformance job's list",
        step: 1,
        op: "query",
        message: 'integral_float: expected {"$float":2}, got 2',
    },
} as const satisfies { readonly [name: string]: ExpectedFailure };

export type ExpectedScenario = keyof typeof expectedFailures;
