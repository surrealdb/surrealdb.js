/**
 * Tests of the import check behind `bun run v3:imports` (decisions 4 and 6). A gate that cannot
 * fail proves nothing, so each rule is shown to reject a source that breaks it, and to accept one
 * that does not. The tags are read from the installed `effect` package.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    checkByPath,
    checkLiteralLoaders,
    checkNoEffect,
    checkOneCopy,
    checkStable,
    checkUnstableRows,
    compareList,
    effectPackage,
    importsOf,
    isLazyDecoderImport,
    listedIn,
    loadedBy,
    tagsOf,
    type UnstableRow,
    unstableRowsIn,
    writeList,
} from "../../../../../scripts/v3-imports.ts";

const root = resolve(import.meta.dir, "../../../../..");
const effect = effectPackage(root);
const stable = (source: string, file = "file.ts") =>
    checkStable(file, source, effect).map((violation) => violation.message);
const specifiers = (source: string) => importsOf(source).map((statement) => statement.specifier);
/** A template literal with one substitution, as source text. */
const substituted = (expression: string) => ["`$", "{", expression, "}`"].join("");

describe("reading imports", () => {
    test("finds static, type-only, namespace, re-exported, dynamic and required imports", () => {
        const found = importsOf(`
            import { Effect, type Layer as L } from "effect";
            import type * as Brand from "effect/Brand";
            import * as Data from "effect/Data";
            export * as Capability from "./Capability.ts";
            export type { Thing } from "./thing.ts";
            import "./side-effect.ts";
            const lazy = await import("effect/Stream");
            const old = require("effect/Queue");
            type Query = import("effect/Schema").Schema<string>;
        `);
        expect(found.map((statement) => statement.specifier).sort()).toEqual([
            "./Capability.ts",
            "./side-effect.ts",
            "./thing.ts",
            "effect",
            "effect/Brand",
            "effect/Data",
            "effect/Queue",
            "effect/Schema",
            "effect/Stream",
        ]);
        const by = (specifier: string) => found.find((s) => s.specifier === specifier);
        expect(by("effect")?.names).toEqual([
            { imported: "Effect", local: "Effect" },
            { imported: "Layer", local: "L" },
        ]);
        expect(by("effect/Brand")).toMatchObject({ typeOnly: true, namespace: "Brand" });
        expect(by("effect/Data")).toMatchObject({ typeOnly: false, dynamic: false });
        expect(by("./thing.ts")).toMatchObject({ typeOnly: true, reexport: true });
        expect(by("./Capability.ts")).toMatchObject({ star: true, reexport: true });
        expect(by("effect/Stream")).toMatchObject({ dynamic: true, typeOnly: false });
        expect(by("effect/Queue")).toMatchObject({ dynamic: true, required: true });
        // An import in a type position is erased, and names the member it reads.
        expect(by("effect/Schema")).toMatchObject({
            typeOnly: true,
            dynamic: false,
            path: ["Schema"],
        });
    });

    test("reads an import however it is spaced or commented", () => {
        expect(specifiers(`import{Newtype}from"effect";`)).toEqual(["effect"]);
        expect(specifiers(`import/*x*/{ Newtype } from /*y*/ "effect";`)).toEqual(["effect"]);
        expect(specifiers("const lazy = import(`effect/Queue`);")).toEqual(["effect/Queue"]);
    });

    test("does not read an import out of a comment, a string or a template", () => {
        expect(
            specifiers(
                '// import { Effect } from "effect";\n/* import "effect/Data"; */\n' +
                    'const a = \'import { Effect } from "effect"; import("effect/Stream")\';\n' +
                    'const b = `\n  import { Effect } from "effect";\n  import("effect/Stream");\n`;\n',
            ),
        ).toEqual([]);
    });

    test("reads an import inside a template's substitution, and after a regular expression", () => {
        expect(specifiers(`const s = ${substituted("await import('effect/Data')")};`)).toEqual([
            "effect/Data",
        ]);
        expect(specifiers('const r = /`/;\nimport { Effect } from "effect";')).toEqual(["effect"]);
    });

    test("says which line an import is on", () => {
        const found = importsOf(
            '\n\nimport * as Data from "effect/Data";\nconst x = import("./x.ts");',
        );
        expect(found.map((statement) => statement.line)).toEqual([3, 4]);
    });
});

describe("reading stability tags", () => {
    test("reads the tag of the module and of each kind of export", () => {
        const tags = tagsOf(`/// <reference lib="esnext" />
/**
 * A module.
 * @stability stable
 */
import * as X from "./X.ts"
/**
 * @stability unstable
 */
export const risky = 1
/**
 * @stability stable
 */
export function safe() {}
/** No tag. */
export interface Plain {}
/**
 * @stability stable
 */
// @ts-expect-error a line comment between the docblock and the export
export const guarded = X
const hidden = 1
export {
  /**
   * An example with a brace: { }
   * @stability experimental
   */
  hidden as shown
}
/**
 * @stability stable
 */
export * as Other from "./Other.ts"
`);
        expect(tags.module).toBe("stable");
        expect(Object.fromEntries(tags.exports)).toEqual({
            risky: "unstable",
            safe: "stable",
            Plain: "untagged",
            guarded: "stable",
            shown: "experimental",
            Other: "stable",
        });
        expect(tags.reexports.get("Other")).toBe("./Other.ts");
    });

    test("reads only what the module itself exports, not what a namespace inside it declares", () => {
        const tags = tagsOf(
            "/**\n * @stability stable\n */\nexport declare namespace Inner {\n  /**\n   * @stability experimental\n   */\n  export type Check = 1\n}\n/**\n * @stability stable\n */\nexport type Check = 2\n",
        );
        expect(Object.fromEntries(tags.exports)).toEqual({ Inner: "stable", Check: "stable" });
    });

    test("a name declared more than once takes its least stable tag, in either order", () => {
        const first = tagsOf(
            "/** No tag. */\nexport interface Twice {}\n/**\n * @stability unstable\n */\nexport const Twice = 1\n",
        );
        const second = tagsOf(
            "/**\n * @stability experimental\n */\nexport interface Twice {}\n/** No tag. */\nexport const Twice = 1\n",
        );
        const third = tagsOf(
            "/** No tag. */\nexport interface Twice {}\n/**\n * @stability stable\n */\nexport const Twice = 1\n",
        );
        expect(first.exports.get("Twice")).toBe("unstable");
        expect(second.exports.get("Twice")).toBe("experimental");
        expect(third.exports.get("Twice")).toBe("stable");
    });

    test("the installed package has the tags this repository relies on", () => {
        // The normal workspace stays on the exact minimum. A second CI job
        // installs the explicit candidate without changing the manifest or lock.
        expect(effect.version).toBe(
            process.env.SDK_EFFECT_CANDIDATE === "4.2.1" ? "4.2.1" : "4.1.7",
        );
        const tagsFor = (specifier: string) => {
            const file = effect.fileOf(specifier);
            if (file === undefined) throw new Error(`${specifier} not found`);
            return effect.tags(file);
        };
        expect(tagsFor("effect/Data").module).toBe("stable");
        expect(tagsFor("effect/Data").exports.get("TaggedError")).toBe("stable");
        expect(tagsFor("effect/Newtype").module).toBe("unstable");
        expect(tagsFor("effect/Effect").module).toBe("stable");
        expect(tagsFor("effect/Effect").exports.get("withExecutionPlan")).toBe("unstable");
        // Stable exports that have a line comment between their docblock and their declaration.
        expect(tagsFor("effect/Option").exports.get("all")).toBe("stable");
        expect(tagsFor("effect/Result").exports.get("all")).toBe("stable");
    });

    test("every top-level module of the installed package has a tag of its own", () => {
        const names = [...new Bun.Glob("*.ts").scanSync(resolve(root, "node_modules/effect/src"))];
        expect(names.length).toBeGreaterThan(100);
        const untagged = names.filter((name) => {
            const file = effect.fileOf(`effect/${name.slice(0, -3)}`);
            return file === undefined || effect.tags(file).module === "untagged";
        });
        expect(untagged).toEqual([]);
    });
});

describe("rule 1: no Effect at all", () => {
    test("rejects a value import, a type import, a dynamic import and a type query", () => {
        const violations = checkNoEffect(
            "packages/connection/src/x.ts",
            `import * as Data from "effect/Data";\nimport type { Effect } from "effect";\nconst x = import("effect/Stream");\ntype Q = import("effect/Types").Equals<1, 1>;`,
            "packages/connection",
        );
        expect(violations.map((violation) => violation.line)).toEqual([1, 2, 3, 4]);
        expect(violations.every((violation) => violation.rule === "no-effect")).toBe(true);
    });

    test("accepts a file that imports nothing from Effect, even if it says the word", () => {
        expect(
            checkNoEffect(
                "x.ts",
                `import { effective } from "./effect.ts";\n// from "effect"\nconst s = "effect";`,
                "x",
            ),
        ).toEqual([]);
    });
});

describe("rule 2: stable only", () => {
    test("accepts stable modules, names and members", () => {
        expect(
            stable(`
                import { Context, Effect, type Types } from "effect";
                import * as Data from "effect/Data";
                import * as Option from "effect/Option";
                import type * as Brand from "effect/Brand";
                class E extends Data.TaggedError("E")<{}> {}
                class S extends Context.Service<S, {}>()("S") {}
                type B = Brand.Branded<string, "B">;
                type Q = import("effect/Types").Equals<1, 1>;
                export const program: Effect.Effect<void> = Effect.void;
                export const same: Types.Equals<1, 1> = true;
                export const all = Option.all([]);
            `),
        ).toEqual([]);
    });

    test("rejects a module tagged unstable", () => {
        expect(stable(`import * as Newtype from "effect/Newtype";`)).toEqual([
            'imports "effect/Newtype", whose module is tagged unstable',
        ]);
        expect(stable(`import { Newtype } from "effect";`)).toEqual([
            'imports { Newtype } from "effect", which is tagged unstable',
        ]);
        expect(stable(`import{Newtype}from"effect";`)).toHaveLength(1);
    });

    test("rejects a module the rules forbid by name", () => {
        for (const module of ["effect/socket", "effect/sql/SqlClient", "effect/http"]) {
            expect(stable(`import * as M from "${module}";`)).toEqual([
                `imports "${module}", which the rules forbid by name`,
            ]);
        }
    });

    test("rejects a module, a name and a member that do not exist", () => {
        expect(stable(`import * as Nope from "effect/Nope";`)).toEqual([
            `imports "effect/Nope", which effect ${effect.version} does not have`,
        ]);
        expect(stable(`import { Nope } from "effect";`)).toEqual([
            'imports { Nope } from "effect", which has no such export',
        ]);
        expect(stable(`import { Service } from "effect/Effect";`)).toEqual([
            'imports { Service } from "effect/Effect", which has no such export',
        ]);
        expect(stable(`import { Tag } from "effect/Context";`)).toEqual([
            'imports { Tag } from "effect/Context", which has no such export',
        ]);
        expect(
            stable(`import { Context, Effect } from "effect";\nContext.Tag("x");\nEffect.Service;`),
        ).toEqual([
            "Context.Tag is not an export of Context",
            "Effect.Service is not an export of Effect",
        ]);
    });

    const unstable = ["Effect.withExecutionPlan is tagged unstable"];
    const viaPath = (use: string) => stable(`import * as Effect from "effect/Effect";\n${use}`);

    test("rejects an unstable member, however it is reached", () => {
        expect(viaPath("Effect.withExecutionPlan;")).toEqual(unstable);
        expect(viaPath("Effect\n    .withExecutionPlan;")).toEqual(unstable);
        expect(viaPath("Effect?.withExecutionPlan;")).toEqual(unstable);
        expect(viaPath('Effect["withExecutionPlan"];')).toEqual(unstable);
        expect(viaPath("const { withExecutionPlan, map: rename } = Effect;")).toEqual(unstable);
        expect(viaPath("const { withExecutionPlan = undefined } = Effect;")).toEqual(unstable);
        expect(viaPath(`const text = ${substituted("Effect.withExecutionPlan")};`)).toEqual(
            unstable,
        );
        expect(viaPath("type T = typeof Effect.withExecutionPlan;")).toEqual(unstable);
        expect(stable(`import { Effect as E } from "effect";\nE.withExecutionPlan;`)).toEqual(
            unstable,
        );
        expect(stable(`type T = typeof import("effect/Effect").withExecutionPlan;`)).toEqual(
            unstable,
        );
        expect(
            stable(
                `import * as SchemaRepresentation from "effect/SchemaRepresentation";\ntype G = SchemaRepresentation.Generation;\ntype C = SchemaRepresentation.Check;`,
            ),
        ).toEqual(["SchemaRepresentation.Generation is tagged experimental"]);
    });

    test("reports a member on the line it is used", () => {
        const violations = checkStable(
            "file.ts",
            `import * as Effect from "effect/Effect";\n\nexport const text = 'Effect["Service"]';\nEffect["withExecutionPlan"];`,
            effect,
        );
        expect(violations.map((violation) => [violation.line, violation.message])).toEqual([
            [4, "Effect.withExecutionPlan is tagged unstable"],
        ]);
    });

    const whole = ["uses Effect whole, which hides what is used: write Effect.member"];
    const renamed = ["gives Effect another name, which hides what is used: use it by its own name"];

    test("refuses a use of a module that cannot be read from the source", () => {
        expect(viaPath("const E = Effect;\nE.withExecutionPlan;")).toEqual(renamed);
        expect(viaPath("import E = Effect;\nE.withExecutionPlan;")).toEqual(renamed);
        expect(viaPath("declare const key: string;\nEffect[key];")).toEqual([
            "reads Effect with a computed key, which cannot be checked",
        ]);
        expect(viaPath("const { map, ...rest } = Effect;")).toEqual([
            "takes the rest of Effect, which cannot be checked",
        ]);
        // Every other place the name is written is refused, whatever the syntax around it.
        for (const use of [
            "console.log(Effect);",
            "export const bag = { ...Effect };",
            "(Effect).withExecutionPlan;",
            "const get = () => Effect;\nget().withExecutionPlan;",
            "const E = true ? Effect : Effect;",
            "const E = Effect ?? null;",
            "class C { static E = Effect; }",
            "const E = await Effect;",
            "Effect satisfies unknown;",
            "Effect!.withExecutionPlan;",
            "type M = typeof Effect;\ntype U = M['withExecutionPlan'];",
            "type U = (typeof Effect)['withExecutionPlan'];",
            "export { Effect };",
            "export default Effect;",
            "function f() { return Effect; }",
            "const list = [Effect];",
            "const o = { Effect };",
        ]) {
            expect(viaPath(use).length).toBeGreaterThan(0);
            expect(viaPath(use).every((message) => message === whole[0])).toBe(true);
        }
    });

    test("accepts the word where it is not a reference to the module", () => {
        for (const use of [
            "const o = { Effect: 1 };\no.Effect;",
            "interface I { Effect: number }\ndeclare const i: I;\ni.Effect;",
            "class C { Effect = 1; }",
            "const x = Effect.void;\nexport { x as Effect };",
            'export type { Effect } from "./local.ts";',
            "const { Effect: renamedField } = { Effect: 1 };",
        ]) {
            expect(viaPath(use)).toEqual([]);
        }
        expect(
            stable(`import * as Data from "effect/Data";\nexport type { Data } from "./local.ts";`),
        ).toEqual([]);
    });

    test("refuses a second thing with the name of a module in the same file", () => {
        expect(viaPath("function f(Effect: number) { return Effect; }")).toEqual([
            "declares something else called Effect, the name of an Effect module in this file: give it another name",
            whole[0],
        ]);
    });

    test("follows a module that is reached through the barrel, and refuses one taken whole", () => {
        const all = [
            "takes all of Effect, which has exports that are not stable: name what is used",
        ];
        expect(
            stable(`import * as Barrel from "effect";\nBarrel.Effect.withExecutionPlan;`),
        ).toEqual(unstable);
        expect(stable(`import * as Barrel from "effect";\nBarrel.Effect.map;`)).toEqual([]);
        expect(stable(`import * as Barrel from "effect";\nconst E = Barrel.Effect;`)).toEqual(all);
        expect(stable(`type T = typeof import("effect").Effect.withExecutionPlan;`)).toEqual(
            unstable,
        );
        expect(stable(`type U = typeof import("effect/Effect")["withExecutionPlan"];`)).toEqual(
            all,
        );
        expect(stable(`type M = typeof import("effect/Effect");`)).toEqual(all);
        // A module with nothing unstable in it may be taken whole in a type.
        expect(stable(`type M = typeof import("effect/Data");`)).toEqual([]);
    });

    test("refuses a dynamic import of an Effect module", () => {
        const refused = (specifier: string) => [
            `loads "${specifier}" with a dynamic import: import it at the top of the file, so that what is used can be checked`,
        ];
        expect(stable(`const E = await import("effect/Effect");\nE.withExecutionPlan;`)).toEqual(
            refused("effect/Effect"),
        );
        expect(stable(`const { withExecutionPlan } = await import("effect/Effect");`)).toEqual(
            refused("effect/Effect"),
        );
        expect(stable(`const s = ${substituted("await import('effect/Data')")};`)).toEqual(
            refused("effect/Data"),
        );
        expect(stable(`const E = await import("effect");`)).toEqual(refused("effect"));
    });

    test("rejects a re-export of everything a module has, with or without a name", () => {
        const all = [
            're-exports all of "effect/Effect", which has exports that are not stable: name what is used',
        ];
        expect(stable(`export * from "effect/Effect";`)).toEqual(all);
        expect(stable(`export * as Effect from "effect/Effect";`)).toEqual(all);
        expect(
            stable(`export { Effect as E } from "effect";\nconst E = { foo: 1 };\nE.foo;`),
        ).toEqual(all);
        // A module with nothing unstable in it may be passed on whole.
        expect(stable(`export * as Data from "effect/Data";`)).toEqual([]);
        expect(stable(`export { TaggedError } from "effect/Data";`)).toEqual([]);
    });

    test("does not read a member out of a comment or a string", () => {
        expect(
            viaPath('// Effect.Service\nexport const text = "Effect.Tag";\nEffect.void;'),
        ).toEqual([]);
    });
});

describe("rule 3: the client imports by path and loads no schema module", () => {
    test("rejects the barrel", () => {
        expect(checkByPath("x.ts", `import { Effect } from "effect";`)).toHaveLength(1);
        expect(checkByPath("x.ts", `import * as Effect from "effect/Effect";`)).toEqual([]);
    });

    const decoder = "packages/sdk/src/decoder.ts";
    const lazily = `const parser = await import("effect/SchemaParser");`;

    test("exempts one import only: the decoder's dynamic import of the schema parser", () => {
        const from = (source: string) => {
            const [statement] = importsOf(source);
            if (statement === undefined) throw new Error("no import");
            return statement;
        };
        expect(isLazyDecoderImport(decoder, from(lazily))).toBe(true);
        // Not from another file, not another module, and not when the file loads.
        expect(isLazyDecoderImport("packages/sdk/src/Query.ts", from(lazily))).toBe(false);
        expect(isLazyDecoderImport(decoder, from(`const s = await import("effect/Schema");`))).toBe(
            false,
        );
        expect(
            isLazyDecoderImport(decoder, from(`import * as Parser from "effect/SchemaParser";`)),
        ).toBe(false);
    });

    test("the exempt import passes the stability rule only where it is exempt", () => {
        // The module it loads has no export tagged unstable or experimental. Some of its names have
        // no tag of their own and take the module's; that the decoder calls only stable ones is
        // review, since what is read from a dynamic import cannot be.
        expect(stable(lazily, decoder)).toEqual([]);
        expect(stable(lazily, "packages/sdk/src/Query.ts")).toHaveLength(1);
        expect(stable(`const s = await import("effect/Schema");`, decoder)).toHaveLength(1);
        expect(stable(`const parser = require("effect/SchemaParser");`, decoder)).toHaveLength(1);
    });

    test("knows which modules load Effect's schema modules", () => {
        const schemaModules = (specifier: string) =>
            loadedBy(effect, [specifier])
                .map((file) => file.slice(file.lastIndexOf("/") + 1))
                .filter((name) => name.startsWith("Schema"));
        expect(schemaModules("effect/Data")).toEqual([]);
        expect(schemaModules("effect/Context")).toEqual([]);
        expect(schemaModules("effect/Brand")).toContain("SchemaAST.js");
        expect(schemaModules("effect/SchemaParser")).toContain("SchemaParser.js");
        expect(schemaModules("effect")).toContain("Schema.js");
    });
});

describe("rule 4: one copy of the client", () => {
    const inPromise = (source: string, file = "packages/sdk/src/promise/index.ts") =>
        checkOneCopy(file, source).map((violation) => violation.message);

    test("an entry may import its own directory, the core by name, and Effect", () => {
        expect(
            inPromise(`
                import { SurrealUsageError, type SessionId } from "@surrealdb/effect";
                import * as ManagedRuntime from "effect/ManagedRuntime";
                import { helper } from "./helper.ts";
                import { deep } from "./internal/deep.ts";
            `),
        ).toEqual([]);
        const helper = "packages/sdk/src/promise/internal/helper.ts";
        expect(inPromise(`import { x } from "..";`, helper)).toEqual([]);
        expect(inPromise(`import { x } from ".";`)).toEqual([]);
    });

    test("rejects a relative import that leaves the entry, even of a type", () => {
        expect(inPromise(`import { SurrealUsageError } from "../errors.ts";`)).toEqual([
            'imports "../errors.ts", which is outside the promise entry: import the core as "@surrealdb/effect" instead',
        ]);
        expect(inPromise(`import type { SessionId } from "../Brand.ts";`)).toHaveLength(1);
        expect(inPromise(`export type { Transaction } from "../Transaction.ts";`)).toHaveLength(1);
        expect(inPromise(`const lazy = import("../index.ts");`)).toHaveLength(1);
        expect(inPromise(`const s = ${substituted("await import('../errors.ts')")};`)).toHaveLength(
            1,
        );
        expect(inPromise(`type T = import("../Brand.ts").SessionId;`)).toHaveLength(1);
        expect(inPromise(`import { x } from "./internal/../../Brand.ts";`)).toHaveLength(1);
        expect(inPromise(`import { x } from "..";`)).toHaveLength(1);
    });

    test("rejects a package that is built into the core", () => {
        expect(inPromise(`import { RecordId } from "@surrealdb/sqon";`)).toEqual([
            'imports "@surrealdb/sqon", which is built into the core: import what it exports from "@surrealdb/effect" instead',
        ]);
        expect(inPromise(`import type { CallId } from "@surrealdb/connection";`)).toHaveLength(1);
        expect(inPromise(`import { Surreal } from "@surrealdb/effect";`)).toEqual([]);
        expect(inPromise(`import { SessionId } from "@surrealdb/effect/schema";`)).toHaveLength(1);
    });

    test("does not apply to the core or to code outside the client", () => {
        const core = `import { SurrealUsageError } from "./errors.ts";\nimport type { CallId } from "@surrealdb/connection";`;
        expect(checkOneCopy("packages/sdk/src/index.ts", core)).toEqual([]);
        expect(checkOneCopy("packages/sdk/src/Brand.ts", core)).toEqual([]);
        expect(checkOneCopy("packages/tests/surrealdb/unit/client/errors.test.ts", core)).toEqual(
            [],
        );
    });
});

describe("rule 5: the list of exports in use", () => {
    const used = ["Data.TaggedError", "Effect.map"];

    test("a list that matches the exports in use passes, and reads back what was written", () => {
        const text = writeList(used, "4.1.7");
        expect(listedIn(text)).toEqual(used);
        expect(compareList(listedIn(text), used)).toEqual([]);
    });

    test("an export in use that the list lacks fails", () => {
        const messages = compareList(["Data.TaggedError"], used).map((v) => v.message);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toStartWith("Effect.map is used and is not in the list");
    });

    test("a listed export that nothing uses fails", () => {
        const messages = compareList([...used, "Effect.forkScoped"], used).map((v) => v.message);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toStartWith("Effect.forkScoped is in the list and nothing uses it");
    });

    test("the committed list is read as a list", () => {
        const text = readFileSync(resolve(root, "v3/EFFECT.md"), "utf8");
        expect(listedIn(text).length).toBeGreaterThan(10);
    });
});

describe("rule 2: the module's tag, the export map, untagged names and indexed access", () => {
    test("a name imported from a module whose own tag is not stable is refused", () => {
        expect(stable(`import { TestClock } from "effect/testing";\nTestClock.make;`)).toEqual([
            'imports "effect/testing", whose module is tagged unstable',
        ]);
        // The direct path to the same module is stable, and is the way to import it.
        expect(
            stable(`import * as TestClock from "effect/testing/TestClock";\nTestClock.make;`),
        ).toEqual([]);
    });

    test("a module the package's export map does not let Node load is refused", () => {
        expect(stable(`import { Effect } from "effect/index";\nEffect.map;`)).toEqual([
            `imports "effect/index", which the export map of effect ${effect.version} does not let Node load`,
        ]);
        expect(stable(`import * as Data from "effect/Data";\nData.TaggedError;`)).toEqual([]);
    });

    test("a member of an Effect type read by an indexed access is refused", () => {
        expect(
            stable(
                `import type { FromJsonSchemaOptions } from "effect/SchemaRepresentation";\ntype X = FromJsonSchemaOptions["closeObjects"];`,
            ),
        ).toEqual([
            "reads a member of FromJsonSchemaOptions with an indexed access, which cannot be checked",
        ]);
        // A type applied to the caller's own type computes over that type, and is allowed.
        expect(
            stable(
                `import type * as Effect from "effect/Effect";\ntype S = Effect.Success<typeof Live>["capability"];`,
            ),
        ).toEqual([]);
    });

    test("a name with no tag of its own is refused, but for the listed exception", () => {
        // `Array.isOutOfBounds` has no tag of its own, in a module that is tagged stable.
        expect(effect.tags(effect.fileOf("effect/Array") ?? "").exports.get("isOutOfBounds")).toBe(
            "untagged",
        );
        expect(stable(`import { isOutOfBounds } from "effect/Array";`)).toEqual([
            'imports { isOutOfBounds } from "effect/Array", which is tagged untagged',
        ]);
        expect(stable(`import * as Arr from "effect/Array";\nArr.isOutOfBounds;`)).toEqual([
            "Array.isOutOfBounds is tagged untagged",
        ]);
        expect(
            stable(
                `import type { StandardSchemaV1 } from "effect/StandardSchema";\ntype S = StandardSchemaV1<string>;`,
            ),
        ).toEqual([]);
    });
});

describe("rule 2: names inside a namespace, whole-module re-exports, indexed access through an import", () => {
    test("a name inside a namespace of a module, in a type, is refused", () => {
        expect(
            stable(
                `import type * as Context from "effect/Context";\ntype S = Context.Service.Shape<typeof Live>;`,
            ),
        ).toEqual([
            "reads Context.Service.Shape, a name inside Context.Service, whose tag cannot be checked",
        ]);
        // In a value, what follows a member is a member of that value, and is allowed.
        expect(
            stable(
                `import * as Schema from "effect/Schema";\nexport const s = Schema.String.pipe;`,
            ),
        ).toEqual([]);
    });

    test("a name inside a namespace in an extends or implements clause is refused", () => {
        for (const use of [
            "interface S extends Context.Service.Shape<typeof Live> {}",
            "class K implements Context.Service.Shape<typeof Live> {}",
        ]) {
            expect(stable(`import type * as Context from "effect/Context";\n${use}`)).toEqual([
                "reads Context.Service.Shape, a name inside Context.Service, whose tag cannot be checked",
            ]);
        }
        // A class extends a value: the member read from the module is a value, and is allowed.
        expect(
            stable(
                `import * as Data from "effect/Data";\nclass E extends Data.TaggedError("E")<{}> {}`,
            ),
        ).toEqual([]);
    });

    test("the same in extends, a member of a value's type by indexed access, and loaders read by key", () => {
        expect(
            stable(
                `import type { Service } from "effect/Context";\ninterface S extends Service.Shape<typeof key> {}`,
            ),
        ).toHaveLength(1);
        expect(stable(`type A = (typeof import("effect/Schema").String)["ast"];`)).toHaveLength(1);
        expect(
            stable(
                `import type * as Context from "effect/Context";\ntype X = (typeof Context.Service)["id"];`,
            ),
        ).toHaveLength(1);
        expect(
            checkNoEffect(
                "packages/connection/src/x.ts",
                'const m = (globalThis.require)("effect/Schema");',
                "x",
            ),
        ).toHaveLength(1);
        expect(
            checkNoEffect(
                "packages/connection/src/x.ts",
                'const m = globalThis["require"]("effect/Schema");',
                "x",
            ),
        ).toHaveLength(1);
        expect(
            checkLiteralLoaders(
                "packages/connection/src/x.ts",
                'const load = Module["createRequire"](import.meta.url);',
            ),
        ).toHaveLength(1);
    });

    test("a name inside a namespace imported by name is refused too", () => {
        expect(
            stable(
                `import type { Service } from "effect/Context";\ntype S = Service.Shape<never>;`,
            ),
        ).toEqual(["reads Service.Shape, a name inside Service, whose tag cannot be checked"]);
    });

    test("a literal require through globalThis is an import like any other", () => {
        expect(
            checkNoEffect(
                "packages/connection/src/x.ts",
                'const m = globalThis.require("effect/Schema");',
                "x",
            ),
        ).toHaveLength(1);
    });

    test("a whole-module re-export of a module with an untagged name is refused", () => {
        expect(stable(`export * from "effect/Array";`)).toHaveLength(1);
    });

    test("an indexed access through an inline import or parentheses is refused", () => {
        const refused = [
            'reads a member of import("effect/SchemaRepresentation").FromJsonSchemaOptions with an indexed access, which cannot be checked',
        ];
        expect(
            stable(
                `type X = import("effect/SchemaRepresentation").FromJsonSchemaOptions["closeObjects"];`,
            ),
        ).toEqual(refused);
        expect(
            stable(
                `import type { FromJsonSchemaOptions } from "effect/SchemaRepresentation";\ntype X = (FromJsonSchemaOptions)["closeObjects"];`,
            ),
        ).toEqual([
            "reads a member of FromJsonSchemaOptions with an indexed access, which cannot be checked",
        ]);
    });
});

describe("rule 3a: the client re-exports no Effect module whole", () => {
    test("export * and export * as of an Effect module are refused in the client", () => {
        for (const source of [
            'export * as Layer from "effect/Layer";',
            'export type * as StandardSchema from "effect/StandardSchema";',
            'export * from "effect/Data";',
        ]) {
            expect(checkByPath("packages/sdk/src/x.ts", source)).toHaveLength(1);
        }
        expect(
            checkByPath("packages/sdk/src/x.ts", 'export * as Capability from "./Capability.ts";'),
        ).toEqual([]);
    });
});

describe("rule 1b: a loader names its module with a literal", () => {
    const loaders = (source: string) =>
        checkLiteralLoaders("packages/connection/src/x.ts", source).map((v) => v.message);

    test("an import() or a require() of a module held in a variable is refused", () => {
        expect(loaders(`const mod = "effect/Effect";\nconst m = await import(mod);`)).toEqual([
            "import() is given a module that is not a literal, so what it loads cannot be checked",
        ]);
        expect(loaders(`const m = require(["effect", "Effect"].join("/"));`)).toEqual([
            "require() is given a module that is not a literal, so what it loads cannot be checked",
        ]);
    });

    test("a loader reached through globalThis, or made with createRequire, is refused", () => {
        expect(loaders("const m = globalThis.require(name);")).toHaveLength(1);
        expect(
            loaders(
                'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);',
            ),
        ).toHaveLength(1);
        expect(
            loaders(
                'import { createRequire as loadFrom } from "node:module";\nloadFrom(import.meta.url);',
            ),
        ).toHaveLength(1);
    });

    test("only the listed file may load a module held in a variable", () => {
        const source = "const m = await import(path);";
        expect(
            checkLiteralLoaders("packages/tests/surrealdb/unit/machine/mutants.test.ts", source),
        ).toEqual([]);
        expect(
            checkLiteralLoaders("packages/tests/surrealdb/unit/machine/other.test.ts", source),
        ).toHaveLength(1);
    });

    test("a literal is read, and the other rules then apply to it", () => {
        expect(loaders(`const m = await import("./local.ts");`)).toEqual([]);
        expect(
            checkNoEffect(
                "packages/connection/src/x.ts",
                `const m = await import("effect/Effect");`,
                "x",
            ),
        ).toHaveLength(1);
    });
});

describe("rule 6: an unstable export only from the committed list", () => {
    const row: UnstableRow = {
        export: "Newtype",
        behaviour: "a module the test relies on",
        contractTest: "packages/tests/surrealdb/unit/driver/contract.test.ts",
        fallback: "a local type",
        line: 3,
    };
    const contract = "test('Newtype keeps its shape', () => {})";
    const trace = "| 6 | ... | `Newtype` | proved |";
    const files = (extra: Readonly<Record<string, string>> = {}) => {
        const all: Record<string, string> = {
            "v3/TRACE.md": trace,
            [row.contractTest]: contract,
            ...extra,
        };
        return (path: string) => all[path];
    };
    const allowedUse = (allowed: ReadonlyArray<string>) => {
        const seen = new Set<string>();
        const violations = checkStable(
            "file.ts",
            `import * as Newtype from "effect/Newtype"; export type N = Newtype.Newtype<"N", string>;`,
            effect,
            new Set(),
            new Set(allowed),
            seen,
        );
        return { violations, seen };
    };

    test("an unstable module is refused without a row, and accepted with one", () => {
        expect(allowedUse([]).violations).toHaveLength(1);
        // A row for the module does not cover its members: each export used has its own.
        expect(allowedUse(["Newtype"]).violations.map((violation) => violation.message)).toEqual([
            "Newtype.Newtype is tagged unstable",
        ]);
        const { violations, seen } = allowedUse(["Newtype", "Newtype.Newtype"]);
        expect(violations).toEqual([]);
        expect([...seen].sort()).toEqual(["Newtype", "Newtype.Newtype"]);
    });

    test("a complete row for an export in use passes", () => {
        expect(checkUnstableRows([row], effect, files(), new Set(["Newtype"]))).toEqual([]);
    });

    test("a row must say what is relied on and what to do if it changes", () => {
        const messages = checkUnstableRows(
            [{ ...row, behaviour: "", fallback: "" }],
            effect,
            files(),
            new Set(["Newtype"]),
        ).map((violation) => violation.message);
        expect(messages).toEqual([
            "Newtype: the row does not say what behaviour is relied on",
            "Newtype: the row does not say what to do if Effect changes it",
        ]);
    });

    test("its contract test must exist under the unit tests and name the export", () => {
        const outside = checkUnstableRows(
            [{ ...row, contractTest: "scripts/x.ts" }],
            effect,
            files(),
            new Set(["Newtype"]),
        );
        expect(outside.map((violation) => violation.message)).toEqual([
            "Newtype: its contract test must be under packages/tests/surrealdb/unit",
        ]);
        const missing = checkUnstableRows(
            [row],
            effect,
            (path) => (path === "v3/TRACE.md" ? trace : undefined),
            new Set(["Newtype"]),
        );
        expect(missing).toHaveLength(1);
        const silent = checkUnstableRows(
            [row],
            effect,
            files({ [row.contractTest]: "test('nothing', () => {})" }),
            new Set(["Newtype"]),
        );
        expect(silent.map((violation) => violation.message)).toEqual([
            `Newtype: its contract test ${row.contractTest} does not name it`,
        ]);
    });

    test("the export must have a row in TRACE", () => {
        const messages = checkUnstableRows(
            [row],
            effect,
            files({ "v3/TRACE.md": "nothing" }),
            new Set(["Newtype"]),
        ).map((violation) => violation.message);
        expect(messages).toEqual(["Newtype: v3/TRACE.md has no row that names it"]);
    });

    test("a row for a stable export, a missing export or one nothing uses is refused", () => {
        const stableRow = { ...row, export: "Effect.map" };
        const stableMessages = checkUnstableRows(
            [stableRow],
            effect,
            files({
                "v3/TRACE.md": "`Effect.map`",
                [row.contractTest]: "Effect.map",
            }),
            new Set(["Effect.map"]),
        ).map((violation) => violation.message);
        expect(stableMessages).toEqual([
            "Effect.map: it is tagged stable, so it needs no row: remove it",
        ]);
        const unused = checkUnstableRows([row], effect, files(), new Set());
        expect(unused.map((violation) => violation.message)).toEqual([
            "Newtype: nothing uses it: remove the row",
        ]);
        const absent = checkUnstableRows(
            [{ ...row, export: "Effect.noSuchThing" }],
            effect,
            files({
                "v3/TRACE.md": "`Effect.noSuchThing`",
                [row.contractTest]: "Effect.noSuchThing",
            }),
            new Set(),
        );
        expect(absent.map((violation) => violation.message)).toEqual([
            "Effect.noSuchThing: effect/Effect has no export noSuchThing",
        ]);
    });

    test("the rows are read from the list's table, and the committed list is well formed", () => {
        const rows = unstableRowsIn(
            [
                "| Export | Behaviour | Contract test | Fallback |",
                "| --- | --- | --- | --- |",
                "| `Newtype` | a | `packages/tests/surrealdb/unit/x.test.ts` | b |",
            ].join("\n"),
        );
        expect(rows).toEqual([
            {
                export: "Newtype",
                behaviour: "a",
                contractTest: "packages/tests/surrealdb/unit/x.test.ts",
                fallback: "b",
                line: 3,
            },
        ]);
        const committed = unstableRowsIn(readFileSync(resolve(root, "v3/UNSTABLE.md"), "utf8"));
        for (const listed of committed) expect(listed.export).not.toBe("Export");
    });
});
