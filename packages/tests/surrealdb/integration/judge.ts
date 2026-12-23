/**
 * How the harness judges a test's body, apart from its set-up. A test with no mark passes when
 * its body succeeds. A test marked as failing passes only when its body fails with the failure
 * the mark designates: its text must occur in the failure. A body that succeeds, or fails in
 * another way, fails the test; and a failure of the set-up, which runs outside the judged part,
 * fails it too, so a mark can never be met by a server that did not start (N19).
 */
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";

/** What a test is known to fail with, and why: what 3.0 does not do yet, and the row that owes it. */
export interface Expected {
    readonly reason: string;
    /** Text that occurs in the designated failure: the failed assertion's message, or the error's. */
    readonly fails: string;
}

export type Verdict =
    | { readonly _tag: "Passed" }
    | { readonly _tag: "Failed"; readonly message: string };

const passed: Verdict = { _tag: "Passed" };
const failed = (message: string): Verdict => ({ _tag: "Failed", message });

/** The verdict on a body's exit, given the failure it is marked with, if any. */
export const judge = (
    exit: Exit.Exit<unknown, unknown>,
    expected: Expected | undefined,
): Verdict => {
    if (Exit.isSuccess(exit)) {
        return expected === undefined
            ? passed
            : failed(`the body passes, so the mark has to come off: ${expected.reason}`);
    }
    const text = Cause.pretty(exit.cause);
    if (expected === undefined) return failed(text);
    return text.includes(expected.fails)
        ? passed
        : failed(
              `the body fails, but not with the designated failure "${expected.fails}": ${text}`,
          );
};
