/**
 * The conformance scenarios the 3.0 driver is known to fail, each with its reason and the row
 * that owes the fix. `run.ts` reads this list: a failure that is not here fails the gate, and so
 * does a scenario here that passes, so the list says what is true and nothing stays on it after
 * its feature is built.
 *
 * The protocol pin d9cd1f1 keeps the 0.15.0 scenarios, including the plain CBOR check for
 * sized numbers on 4.x. Only the server launcher changed. The same two failures apply over
 * WebSocket and HTTP on 3.3.5, 4.0.2 and the nightly build.
 */

export type ConformanceTransport = "ws" | "http";

export interface ExpectedFailure {
    /** The transports it fails on, at least one. A transport the scenario does not run on is not named. */
    readonly transports: readonly [ConformanceTransport, ...ReadonlyArray<ConformanceTransport>];
    /** Why it fails. */
    readonly reason: string;
    /** Where the fix is owed: a row of `v3/PARITY.md` or `v3/TRACE.md`, or the 2.x job's list. */
    readonly owed: string;
    /** The scenario step in the message, counted from 1 without setup, and the op it runs. */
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
        message: 'result[0].result.integral_float: expected {"$float":2}, got 2',
    },
} as const satisfies { readonly [name: string]: ExpectedFailure };

export type ExpectedScenario = keyof typeof expectedFailures;
