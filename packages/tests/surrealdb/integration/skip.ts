/**
 * A test that cannot run on a target yet. It is registered as skipped, with the reason in its
 * name, so the report shows what was not run and why, and never counts it as a pass.
 */
import { test } from "bun:test";

export const notRunnable = (name: string, reason: string): void => {
    // skipped: the target's layer is not built yet; the reason is in the test's name
    test.skip([name, "(not run:", reason + ")"].join(" "), () => {});
};
