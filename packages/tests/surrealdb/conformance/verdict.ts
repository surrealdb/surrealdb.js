/**
 * The verdict of a conformance run against the list of expected failures. Pure, so that
 * `unit/conformance/verdict.test.ts` checks it without a server.
 */
import type { RequiredCase } from "./coverage.ts";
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

/** Every selected scenario and transport must appear once with the exact expected outcome. */
export const verdictOf = (
    results: ReadonlyArray<ReportedResult>,
    expected: { readonly [name: string]: ExpectedFailure },
    cases: ReadonlyArray<RequiredCase>,
): Verdict => {
    const key = ({ scenario, transport }: Pick<RequiredCase, "scenario" | "transport">) =>
        `${transport}:${scenario}`;
    const remaining = new Map(cases.map((entry) => [key(entry), entry]));
    const problems: Array<Problem> = [];
    let passed = 0;
    let failedAsExpected = 0;
    let skipped = 0;
    for (const result of results) {
        const { scenario, transport, outcome } = result;
        const unexpected = (message: string) =>
            problems.push({ _tag: "Unexpected", scenario, transport, message });
        const entry = remaining.get(key(result));
        if (!entry) {
            unexpected("duplicate or unrequested result");
            continue;
        }
        remaining.delete(key(result));
        const failure = Object.hasOwn(expected, scenario) ? expected[scenario] : undefined;
        const listed = failure?.transports.includes(transport);
        if (outcome.status === "skip") {
            if (listed || entry.skip === undefined || outcome.reason !== entry.skip) {
                unexpected(
                    `skipped: ${outcome.reason}; expected ${listed ? "a failure" : (entry.skip ?? "a pass")}`,
                );
            }
            skipped += 1;
        } else if (outcome.status === "pass") {
            passed += 1;
            if (listed) problems.push({ _tag: "NowPasses", scenario, transport });
            else if (entry.skip !== undefined)
                unexpected(`passed but expected skip: ${entry.skip}`);
        } else if (
            outcome.status === "fail" &&
            failure &&
            listed &&
            outcome.message === `step ${failure.step} (${failure.op}): ${failure.message}`
        ) {
            failedAsExpected += 1;
        } else {
            unexpected(outcome.message);
        }
    }
    for (const { scenario, transport } of remaining.values()) {
        problems.push({ _tag: "NotRun", scenario, transport });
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
            return `${problem.transport} ${problem.scenario} did not run`;
    }
};
