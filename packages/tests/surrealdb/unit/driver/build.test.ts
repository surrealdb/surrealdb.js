/**
 * Tests of the build's single-copy guard (decision 4), in `packages/sdk/build-guard.ts`. Each
 * fixture is an entry written to a directory of its own and bundled the way `build.ts` bundles
 * `./schema`, `./promise` and `./testing`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    bundleEntry,
    exportDifferences,
    repeatedDeclarations,
} from "../../../../sdk/build-guard.ts";

const root = resolve(import.meta.dir, "../../../../..");
// Under the workspace's node_modules, so that the packages of the workspace resolve as they do
// for an entry of the SDK, and git and the checks ignore it.
const fixtures = join(root, "node_modules", ".v3-build-fixtures");

const entry = (name: string, source: string): { input: string; own: string } => {
    mkdirSync(join(fixtures, name), { recursive: true });
    const input = join(fixtures, name, "index.ts");
    writeFileSync(input, source);
    return { input, own: join(fixtures, name) };
};

afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

describe("decision 4: an entry's bundle holds nothing of the core", () => {
    test("an entry that imports the core by the package's name keeps it as an import", async () => {
        const { input, own } = entry(
            "by-name",
            'import { SurrealUsageError } from "@surrealdb/effect";\nexport const made = () => new SurrealUsageError({ reason: "session-closed" });\n',
        );
        const { copied, code } = await bundleEntry(input, own, { format: "esm" });
        expect(copied).toEqual([]);
        expect(code).toContain('from "./index.mjs"');
    });

    test("an entry that imports a core module by its path is refused", async () => {
        const { input, own } = entry(
            "by-path",
            'import { SurrealUsageError } from "../../../packages/sdk/src/errors.ts";\nexport const made = () => new SurrealUsageError({ reason: "session-closed" });\n',
        );
        const { copied } = await bundleEntry(input, own, { format: "esm" });
        expect(copied.some((id) => id.endsWith("packages/sdk/src/errors.ts"))).toBe(true);
    });

    test("an entry that imports a package built into the core is refused", async () => {
        const { input, own } = entry(
            "built-in",
            'import { withMachine } from "@surrealdb/connection";\nexport const machine = withMachine;\n',
        );
        const { copied } = await bundleEntry(input, own, { format: "esm" });
        expect(copied.some((id) => id.includes("/connection/"))).toBe(true);
    });

    test("an entry's own modules and Effect are allowed", async () => {
        entry("own", "export const one = 1;\n");
        const { input, own } = entry(
            "own-and-effect",
            'import { one } from "../own/index.ts";\nimport * as Data from "effect/Data";\nexport class E extends Data.TaggedError("E")<{ readonly n: number }> {}\nexport const two = one + 1;\n',
        );
        const { copied } = await bundleEntry(input, fixtures, { format: "esm" });
        expect(copied).toEqual([]);
        // The same entry, judged by its own directory alone, holds a module from a sibling.
        expect((await bundleEntry(input, own, { format: "esm" })).copied).toHaveLength(1);
    });

    test("a directory of the same name elsewhere is not the entry's own", async () => {
        entry("elsewhere/schema", "export class Duplicate {}\n");
        const { input } = entry(
            "schema",
            'export { Duplicate } from "../elsewhere/schema/index.ts";\n',
        );
        const { copied } = await bundleEntry(input, join(fixtures, "schema"), { format: "esm" });
        expect(copied.some((id) => id.includes("/elsewhere/schema/"))).toBe(true);
    });
});

describe("decision 4: an entry's declarations declare nothing of the core again", () => {
    const coreText = [
        "declare const sealed: unique symbol;",
        "export declare class SurrealUsageError {}",
        "export declare const Namespace: (name: string) => Namespace;",
        "declare class Hidden {}",
    ].join("\n");

    test("a class or a constant the core exports, declared again, is found", () => {
        expect(
            repeatedDeclarations(coreText, "export declare class SurrealUsageError {}\n"),
        ).toEqual(["SurrealUsageError"]);
        expect(repeatedDeclarations(coreText, "declare const Namespace: 1;\n")).toEqual([
            "Namespace",
        ]);
    });

    test("a private key the core declares, declared again, is found", () => {
        expect(repeatedDeclarations(coreText, "declare const sealed: unique symbol;\n")).toEqual([
            "sealed",
        ]);
    });

    test("a class the core passes on through a namespace or an export list is found", () => {
        const core = [
            "declare class Live {}",
            "declare namespace Capability { export { Live }; }",
            "declare const LiveQueryId$1: (id: string) => string;",
            "export { Capability, LiveQueryId$1 as LiveQueryId };",
        ].join("\n");
        expect(
            repeatedDeclarations(core, "declare class Live {}\ndeclare namespace Capability {}\n"),
        ).toEqual(["Live", "Capability"]);
        expect(repeatedDeclarations(core, "declare const LiveQueryId: 1;\n")).toEqual([
            "LiveQueryId",
        ]);
    });

    test("a class inside a namespace of the core, or a name it exports under an alias, is found", () => {
        expect(
            repeatedDeclarations(
                "declare namespace Capability { class Live {} }",
                "declare class Live {}\n",
            ),
        ).toEqual(["Live"]);
        expect(
            repeatedDeclarations(
                "declare class Internal {}\nexport { Internal as SurrealUsageError };",
                "declare class SurrealUsageError {}\n",
            ),
        ).toEqual(["SurrealUsageError"]);
    });

    test("a class inside a dotted namespace is found; a name passed on from the core is not a copy", () => {
        expect(
            repeatedDeclarations(
                "declare namespace A.B { class Inner {} }",
                "declare class Inner {}\n",
            ),
        ).toEqual(["Inner"]);
        expect(
            repeatedDeclarations(
                coreText,
                'export { SurrealUsageError } from "@surrealdb/effect";\n',
            ),
        ).toEqual([]);
    });

    test("an entry's class where the core has a constant of the name is its own, not a copy", () => {
        const core = "export declare const AccessToken: (token: string) => AccessToken;\n";
        expect(repeatedDeclarations(core, "export declare class AccessToken {}\n")).toEqual([]);
        expect(repeatedDeclarations(core, "export declare const AccessToken: 1;\n")).toEqual([
            "AccessToken",
        ]);
    });

    test("a namespace of the entry's own types is not a copy; one that holds a value is", () => {
        const core = [
            "declare class SurrealTransport {}",
            "interface Restored {}",
            "declare namespace Transport { export { SurrealTransport, Restored }; }",
            "export { Transport };",
        ].join("\n");
        const ofTypes = [
            "type Restored = { readonly session: string };",
            "interface ReadyFailure {}",
            "declare namespace Transport$1 { export { Restored, ReadyFailure }; }",
            "export { Transport$1 as Transport };",
        ].join("\n");
        expect(repeatedDeclarations(core, ofTypes)).toEqual([]);
        const ofValues = [
            "declare class Restored {}",
            "declare namespace Transport$1 { export { Restored }; }",
            "export { Transport$1 as Transport };",
        ].join("\n");
        expect(repeatedDeclarations(core, ofValues)).toEqual(["Transport"]);
        expect(repeatedDeclarations(core, "declare namespace Transport {}\n")).toEqual([
            "Transport",
        ]);
    });

    test("declarations that only import the core's are clean", () => {
        expect(
            repeatedDeclarations(
                coreText,
                'import { SurrealUsageError } from "@surrealdb/effect";\nexport declare const client: SurrealUsageError;\n',
            ),
        ).toEqual([]);
    });
});

describe("public JavaScript and declaration exports", () => {
    test("checks both directions and distinguishes type-only aliases from values", () => {
        const { own } = entry("exports", "");
        const file = join(own, "index.d.ts");
        writeFileSync(
            file,
            `
            declare const privateName: string;
            export { privateName as renamed };
            export type { privateName as typeOnly };
            export interface Options { value: string }
            export declare const live: number;
            export declare class RecordKey {}
        `,
        );
        expect(exportDifferences(new Map([[file, ["renamed", "live", "RecordKey"]]]))).toEqual([]);
        expect(exportDifferences(new Map([[file, ["renamed", "missing", "RecordKey"]]]))).toEqual([
            `${file}: no declaration for missing`,
            `${file}: no runtime export for live`,
        ]);
    });
});
