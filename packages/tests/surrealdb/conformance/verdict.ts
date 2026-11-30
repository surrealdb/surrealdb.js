/**
 * The verdict of a conformance run against the list of expected failures. Pure, so that
 * `unit/conformance/verdict.test.ts` checks it without a server.
 */
import type { ConformanceTransport, ExpectedFailure } from "./expected.ts";

/** One result of the runner's report (`conformance/runner/run.ts`, `RunResult`). */
export interface ReportedResult {
    readonly scenario: string;
    readonly transport: ConformanceTransport;
    readonly outcome:
        | { readonly status: "pass" }
        | { readonly status: "fail"; readonly message: string }
        | { readonly status: "skip"; readonly reason: string };
}

/** A reason the gate fails. */
export type Problem =
    | {
          readonly _tag: "Unexpected";
          readonly scenario: string;
          readonly transport: ConformanceTransport;
          readonly message: string;
      }
    | {
          readonly _tag: "NowPasses";
          readonly scenario: string;
          readonly transport: ConformanceTransport;
      }
    | {
          readonly _tag: "NotRun";
          readonly scenario: string;
          readonly transport: ConformanceTransport;
      };

export interface Verdict {
    readonly passed: number;
    readonly failedAsExpected: number;
    readonly skipped: number;
    readonly problems: ReadonlyArray<Problem>;
}

/**
 * A failure is a problem unless it is expected on that transport, at its step, in its op and
 * with its message: a listed scenario that fails otherwise, a broken set-up among them, is one. An expected failure that
 * passes is a problem, so that the list is kept true. An expected failure that did not run at
 * all is a problem when the run was not filtered, since then its name or transport is wrong; a
 * skip is not, since the runner skips a scenario a server is too old for.
 */
export const verdictOf = (
    results: ReadonlyArray<ReportedResult>,
    expected: { readonly [name: string]: ExpectedFailure },
    options: {
        readonly complete: boolean;
        readonly transports: ReadonlyArray<ConformanceTransport>;
    },
): Verdict => {
    const listed = (scenario: string, transport: ConformanceTransport): boolean =>
        Object.hasOwn(expected, scenario) &&
        (expected[scenario]?.transports.includes(transport) ?? false);
    // A listed scenario fails as expected only at its step, in its op, with its message (N20).
    const failsAsListed = (scenario: string, message: string): boolean => {
        const failure = Object.hasOwn(expected, scenario) ? expected[scenario] : undefined;
        if (failure === undefined) return false;
        const prefix = `step ${failure.step} (${failure.op}): `;
        return message.startsWith(prefix) && message.slice(prefix.length).includes(failure.message);
    };
    const problems: Array<Problem> = [];
    let passed = 0;
    let failedAsExpected = 0;
    let skipped = 0;
    for (const result of results) {
        const { scenario, transport, outcome } = result;
        if (outcome.status === "skip") {
            skipped += 1;
        } else if (outcome.status === "pass") {
            passed += 1;
            if (listed(scenario, transport)) {
                problems.push({ _tag: "NowPasses", scenario, transport });
            }
        } else if (listed(scenario, transport) && failsAsListed(scenario, outcome.message)) {
            failedAsExpected += 1;
        } else {
            problems.push({ _tag: "Unexpected", scenario, transport, message: outcome.message });
        }
    }
    if (options.complete) {
        for (const [scenario, failure] of Object.entries(expected)) {
            for (const transport of failure.transports) {
                if (!options.transports.includes(transport)) continue;
                const ran = results.some(
                    (result) => result.scenario === scenario && result.transport === transport,
                );
                if (!ran) problems.push({ _tag: "NotRun", scenario, transport });
            }
        }
    }
    return { passed, failedAsExpected, skipped, problems };
};

/** One line for each problem, as the gate prints it. */
export const describeProblem = (problem: Problem): string => {
    switch (problem._tag) {
        case "Unexpected":
            return `FAIL ${problem.transport} ${problem.scenario}: ${problem.message}`;
        case "NowPasses":
            return `${problem.transport} ${problem.scenario} passes now: remove it from conformance/expected.ts`;
        case "NotRun":
            return `${problem.transport} ${problem.scenario} is in conformance/expected.ts but did not run: is its name or transport wrong?`;
    }
};
