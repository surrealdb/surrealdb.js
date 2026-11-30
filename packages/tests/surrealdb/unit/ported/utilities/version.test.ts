/**
 * Ported from `packages/tests/surrealdb/unit/utilities/version.test.ts` of 2.2.2. The supported
 * range does not change in the port (decision 8): from 2.1.0, up to but not including 5.0.0. In
 * 3.0 the check is the transport's, `internal/version.ts`, and also reads a version as the server
 * reports it, with its `surrealdb-` prefix.
 */
import { describe, expect, test } from "bun:test";
import { isVersionSupported } from "../../../../../sdk/src/internal/version.ts";

describe("isVersionSupported()", () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
        ["1.0.0", false],
        ["1.5.6", false],
        ["2.0.0", false],
        ["2.1.0", true],
        ["3.0.0", true],
        ["3.99.99", true],
        ["4.0.0", true],
        ["4.0.0-alpha.1", true],
        ["4.1.0", true],
        ["4.99.99", true],
        ["5.0.0", false],
    ];
    for (const [version, supported] of cases) {
        test(`${version} should be ${supported ? "supported" : "unsupported"}`, () => {
            expect(isVersionSupported(version)).toBe(supported);
            expect(isVersionSupported(`surrealdb-${version}`)).toBe(supported);
        });
    }
});
