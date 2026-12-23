/**
 * Tests of the pure parts of `scripts/publish.ts`: the dist-tag a version is published under, the
 * file `bun pm pack` writes, and the refusal of a packed manifest that still names `workspace:`.
 * The release itself packs and publishes, which needs the registry.
 */
import { describe, expect, test } from "bun:test";
import { channelOf, tarballOf, workspaceRanges } from "../../../../../scripts/utils/publish.ts";

describe("the dist-tag of a version", () => {
    test("a release goes to latest, or to the channel asked for", () => {
        expect(channelOf("3.0.0")).toBe("latest");
        expect(channelOf("3.0.0", "next")).toBe("next");
    });

    test("a prerelease goes to its first identifier, never to latest", () => {
        expect(channelOf("3.0.0-alpha.15")).toBe("alpha");
        expect(channelOf("3.0.0-beta.2")).toBe("beta");
        expect(channelOf("3.0.0-rc.1")).toBe("rc");
        expect(channelOf("3.0.0-next.1")).toBe("next");
        expect(channelOf("3.0.0-rc.1", "next")).toBe("next");
        expect(() => channelOf("3.0.0-rc.1", "latest")).toThrow("is not published as latest");
    });

    test("a numbered prerelease needs a channel, and a version must be semver", () => {
        expect(() => channelOf("3.0.0-0")).toThrow("pass --channel");
        expect(channelOf("3.0.0-0", "canary")).toBe("canary");
        expect(() => channelOf("3.0")).toThrow("is not a semver version");
    });
});

describe("the packed file", () => {
    test("is named as bun pm pack names it, without the scope's @", () => {
        expect(tarballOf("@surrealdb/effect", "3.0.0-alpha.15")).toBe(
            "surrealdb-effect-3.0.0-alpha.15.tgz",
        );
        expect(tarballOf("surrealdb", "3.0.0-alpha.15")).toBe("surrealdb-3.0.0-alpha.15.tgz");
    });

    test("is refused while any of its ranges uses the workspace protocol", () => {
        expect(
            workspaceRanges({
                dependencies: { "@surrealdb/effect": "^3.0.0-alpha.15", effect: "^4.1.7" },
                devDependencies: { "@types/bun": "^1.2.21" },
            }),
        ).toEqual([]);
        expect(
            workspaceRanges({
                dependencies: { "@surrealdb/effect": "workspace:^" },
                peerDependencies: { "@surrealdb/sqon": "workspace:*" },
                devDependencies: { "@surrealdb/connection": "workspace:^" },
            }),
        ).toEqual([
            "dependencies @surrealdb/effect workspace:^",
            "peerDependencies @surrealdb/sqon workspace:*",
            "devDependencies @surrealdb/connection workspace:^",
        ]);
    });
});
