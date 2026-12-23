/**
 * The harness's judge of a test body (N19): a mark is met only by the failure it designates.
 * A failure of the set-up never reaches the judge: the harness runs it outside the judged part,
 * so it fails the test whatever the mark says.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { type Expected, judge } from "../../integration/judge.ts";

const expected: Expected = {
    reason: "3.0 does not do it yet",
    fails: "Expected: true\nReceived: false",
};

/** The exit of a body run as the harness runs it. */
const exitOf = (body: () => void) => Effect.runSync(Effect.exit(Effect.sync(body)));

describe("judge", () => {
    test("a body with no mark passes when it succeeds", () => {
        expect(judge(Exit.void, undefined)._tag).toBe("Passed");
    });

    test("a body with no mark fails when it fails, with its failure", () => {
        const verdict = judge(
            exitOf(() => expect(false).toBe(true)),
            undefined,
        );
        expect(verdict._tag).toBe("Failed");
        expect(verdict._tag === "Failed" && verdict.message).toContain("Received: false");
    });

    test("a marked body passes when it fails with the designated failure", () => {
        expect(
            judge(
                exitOf(() => expect(false).toBe(true)),
                expected,
            )._tag,
        ).toBe("Passed");
    });

    test("a marked body fails when it fails otherwise", () => {
        expect(
            judge(
                exitOf(() => expect(1).toBe(2)),
                expected,
            )._tag,
        ).toBe("Failed");
        expect(judge(Exit.fail("an error of the client"), expected)._tag).toBe("Failed");
        expect(
            judge(
                exitOf(() => {
                    throw new Error("ENOENT: no such file or directory, posix_spawn 'surreal'");
                }),
                expected,
            )._tag,
        ).toBe("Failed");
    });

    test("a marked body fails when it passes, so the mark has to come off", () => {
        const verdict = judge(Exit.void, expected);
        expect(verdict._tag).toBe("Failed");
        expect(verdict._tag === "Failed" && verdict.message).toContain(expected.reason);
    });
});
