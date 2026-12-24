/**
 * The conformance scenarios the 3.0 driver is known to fail, each with its reason and the row
 * that owes the fix. `run.ts` reads this list: a failure that is not here fails the gate, and so
 * does a scenario here that passes, so the list says what is true and nothing stays on it after
 * its feature is built.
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

/** All applicable scenarios must pass. Keep the typed ledger for any reviewed exceptions. */
export const expectedFailures = {} as const satisfies { readonly [name: string]: ExpectedFailure };

export type ExpectedScenario = keyof typeof expectedFailures;
