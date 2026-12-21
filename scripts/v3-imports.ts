/**
 * `bun run v3:imports`: the rules about importing Effect, checked against the installed package.
 *
 * 1. No import of Effect at all in `packages/sqon`, in `packages/connection`, or in anything the
 *    WASM worker script reaches.
 * 2. Everywhere else, every Effect module that is imported, every name imported from it and every
 *    member used through it carries `@stability stable` in the installed source. The tags are
 *    read from `node_modules/effect/src`. A use that cannot be read from the source is refused:
 *    a dynamic import, a computed key, the module passed around as a value.
 * 3. The 3.0 client imports each Effect module by its own path, never the `effect` barrel, and
 *    loading any of its entries but `./schema` does not load any of Effect's schema modules. One
 *    import is exempt: the core's decoder loads `effect/SchemaParser` by a dynamic import, when
 *    it is first given an Effect Schema to decode with.
 * 4. An entry of the client other than the core imports nothing of the client but its own
 *    directory and the core by the package's name, so that each class and key exists once.
 * 5. Every Effect export in use is listed in `v3/EFFECT.md`, and nothing else is: a difference
 *    fails the check. `--write` rewrites the list.
 * 6. An export that is not tagged stable is allowed only when it has a row in `v3/UNSTABLE.md`
 *    (decision 6): the behaviour relied on, a contract test under `packages/tests/surrealdb/unit` that
 *    names the export, and a fallback, and the export is named in `v3/TRACE.md`. A row for an
 *    export that is stable, or that nothing uses, is refused too, so the list stays true.
 *
 * Sources are read with the TypeScript parser, so a comment, a string, a template or a regular
 * expression is never mistaken for code. Nothing is type-checked: a name is matched by how it is
 * written. The local name of an Effect module may be written only where it is imported and where
 * a member is read from it, so a second thing with the same name in the file is refused too.
 *
 * A module must be one the package exports, and its own tag must be stable, whatever is imported
 * from it. A name or a member must carry the stable tag itself. One name is exempt, and listed in
 * `untaggedExceptions` with the reason.
 *
 * An `import()` or `require()` whose argument is not a literal cannot be read, and is refused in
 * the 3.0 directories. A member of an Effect type read with an indexed access, such as
 * `Options["field"]`, cannot be checked either, and is refused, unless the type is applied to
 * arguments and so computes over the caller's own type.
 *
 * The functions are exported so that `packages/tests/surrealdb/unit/driver/imports.test.ts` can run
 * them on small sources.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import ts from "typescript";

// ---------------------------------------------------------------------------------------------
// Reading a source file
// ---------------------------------------------------------------------------------------------

/** One import or re-export, as written. */
export interface ImportStatement {
    readonly specifier: string;
    /** True when the compiler erases it: `import type`, `export type`, or `import("x")` in a type. */
    readonly typeOnly: boolean;
    /** The local name of a namespace import, as in `import * as Name from`. */
    readonly namespace: string | undefined;
    /** The named imports: the exported name and the local name. */
    readonly names: ReadonlyArray<{ readonly imported: string; readonly local: string }>;
    /** True for `import("x")` and `require("x")` as code: loaded when the line runs. */
    readonly dynamic: boolean;
    /** True for `export * from "x"` and `export * as Name from "x"`: every export of the module. */
    readonly star: boolean;
    /** True for `export ... from "x"`: the names are passed on and are not local. */
    readonly reexport: boolean;
    /** For `import("x").A.B` in a type: the names after the import, in order. Empty for none. */
    readonly path: ReadonlyArray<string> | undefined;
    /** True for `require("x")`. */
    readonly required: boolean;
    readonly line: number;
}

const parse = (source: string, file = "source.ts"): ts.SourceFile =>
    ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx")
            ? ts.ScriptKind.TSX
            : /\.[cm]?js$/.test(file)
              ? ts.ScriptKind.JS
              : ts.ScriptKind.TS,
    );

const lineOf = (file: ts.SourceFile, node: ts.Node): number =>
    file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

/** The text of a string or of a template with no substitution, and of nothing else. */
const textOf = (node: ts.Node | undefined): string | undefined =>
    node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        ? node.text
        : undefined;

/** `require`, and `require` reached through `globalThis`, `global` or `module`. */
const isRequire = (callee: ts.Expression): boolean =>
    (ts.isParenthesizedExpression(callee) && isRequire(callee.expression)) ||
    (ts.isIdentifier(callee) && callee.text === "require") ||
    (ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "require" &&
        ts.isIdentifier(callee.expression) &&
        ["globalThis", "global", "module"].includes(callee.expression.text)) ||
    // `globalThis["require"]`, read with a literal key.
    (ts.isElementAccessExpression(callee) &&
        textOf(callee.argumentExpression) === "require" &&
        ts.isIdentifier(callee.expression) &&
        ["globalThis", "global", "module"].includes(callee.expression.text));

const importsIn = (file: ts.SourceFile): ReadonlyArray<ImportStatement> => {
    const found: Array<ImportStatement> = [];
    const plain = {
        namespace: undefined,
        names: [],
        star: false,
        reexport: false,
        path: undefined,
        required: false,
    };

    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node)) {
            const specifier = textOf(node.moduleSpecifier);
            const clause = node.importClause;
            if (specifier !== undefined) {
                const names: Array<{ imported: string; local: string }> = [];
                let namespace: string | undefined;
                if (clause?.name !== undefined) {
                    names.push({ imported: "default", local: clause.name.text });
                }
                const bindings = clause?.namedBindings;
                if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
                    namespace = bindings.name.text;
                } else if (bindings !== undefined) {
                    for (const element of bindings.elements) {
                        names.push({
                            imported: (element.propertyName ?? element.name).text,
                            local: element.name.text,
                        });
                    }
                }
                found.push({
                    ...plain,
                    specifier,
                    typeOnly: clause?.isTypeOnly === true,
                    namespace,
                    names,
                    dynamic: false,
                    line: lineOf(file, node),
                });
            }
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
            const specifier = textOf(node.moduleSpecifier);
            if (specifier !== undefined) {
                const clause = node.exportClause;
                const names =
                    clause !== undefined && ts.isNamedExports(clause)
                        ? clause.elements.map((element) => ({
                              imported: (element.propertyName ?? element.name).text,
                              local: element.name.text,
                          }))
                        : [];
                found.push({
                    ...plain,
                    specifier,
                    typeOnly: node.isTypeOnly,
                    names,
                    dynamic: false,
                    star: clause === undefined || ts.isNamespaceExport(clause),
                    reexport: true,
                    line: lineOf(file, node),
                });
            }
        } else if (
            ts.isImportEqualsDeclaration(node) &&
            ts.isExternalModuleReference(node.moduleReference)
        ) {
            const specifier = textOf(node.moduleReference.expression);
            if (specifier !== undefined) {
                found.push({
                    ...plain,
                    specifier,
                    typeOnly: node.isTypeOnly,
                    namespace: node.name.text,
                    dynamic: false,
                    line: lineOf(file, node),
                });
            }
        } else if (ts.isImportTypeNode(node)) {
            // import("x") in a type position. It is erased, and may name a member: import("x").A
            const argument = node.argument;
            const specifier = ts.isLiteralTypeNode(argument) ? textOf(argument.literal) : undefined;
            if (specifier !== undefined) {
                const path: Array<string> = [];
                let rest: ts.EntityName | undefined = node.qualifier;
                while (rest !== undefined) {
                    path.unshift(ts.isQualifiedName(rest) ? rest.right.text : rest.text);
                    rest = ts.isQualifiedName(rest) ? rest.left : undefined;
                }
                found.push({
                    ...plain,
                    specifier,
                    typeOnly: true,
                    dynamic: false,
                    path,
                    line: lineOf(file, node),
                });
            }
        } else if (ts.isCallExpression(node)) {
            const callee = node.expression;
            const loads = callee.kind === ts.SyntaxKind.ImportKeyword || isRequire(callee);
            const specifier = loads ? textOf(node.arguments[0]) : undefined;
            if (specifier !== undefined) {
                found.push({
                    ...plain,
                    specifier,
                    typeOnly: false,
                    dynamic: true,
                    required: callee.kind !== ts.SyntaxKind.ImportKeyword,
                    line: lineOf(file, node),
                });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
};

/** Every static import, re-export, dynamic import, `require` and type import in a source file. */
export const importsOf = (source: string, file?: string): ReadonlyArray<ImportStatement> =>
    importsIn(parse(source, file));

/** True for `effect` and for any path inside it. */
export const isEffect = (specifier: string): boolean =>
    specifier === "effect" || specifier.startsWith("effect/");

// ---------------------------------------------------------------------------------------------
// Reading the stability tags of the installed package
// ---------------------------------------------------------------------------------------------

export type Stability = "stable" | "unstable" | "experimental" | "untagged";

const tagIn = (docblock: string | undefined): Stability => {
    const tag = docblock === undefined ? undefined : /@stability\s+(\w+)/.exec(docblock)?.[1];
    return tag === "stable" || tag === "unstable" || tag === "experimental" ? tag : "untagged";
};

/**
 * The tag of a name that has more than one declaration. A declaration that says `unstable` or
 * `experimental` decides, whatever the others say. Otherwise one `stable` is enough. A name with
 * no tag at all is `untagged`, and takes its module's tag where it is used.
 */
const worse = (left: Stability | undefined, right: Stability): Stability => {
    if (left === undefined) return right;
    if (left === "unstable" || left === "experimental") return left;
    if (right === "unstable" || right === "experimental") return right;
    return left === "stable" || right === "stable" ? "stable" : "untagged";
};

/** What one Effect module says about itself and its exports. */
export interface ModuleTags {
    /** The tag of the docblock at the top of the file. */
    readonly module: Stability;
    /** The tag of the docblock directly above each export. */
    readonly exports: ReadonlyMap<string, Stability>;
    /** For `export * as Name from "./File.ts"`: the file each name points to. */
    readonly reexports: ReadonlyMap<string, string>;
}

/** The docblocks among the comments in front of a position: the first and the last. */
const docblocksBefore = (text: string, position: number): ReadonlyArray<string> =>
    (ts.getLeadingCommentRanges(text, position) ?? [])
        .map((range) => text.slice(range.pos, range.end))
        .filter((comment) => comment.startsWith("/**"));

/** Reads the tags of one module's source. */
export const tagsOf = (source: string): ModuleTags => {
    const file = parse(source);
    const text = file.text;
    const exports = new Map<string, Stability>();
    const reexports = new Map<string, string>();
    const record = (name: string, tag: Stability) =>
        exports.set(name, worse(exports.get(name), tag));
    /** The docblock directly above a node: the last one in front of it. A line comment between
     * the docblock and the node, such as `// @ts-expect-error`, does not come between them. */
    const above = (node: ts.Node): string | undefined =>
        docblocksBefore(text, node.getFullStart()).at(-1);

    for (const statement of file.statements) {
        if (ts.isExportDeclaration(statement)) {
            const clause = statement.exportClause;
            if (clause !== undefined && ts.isNamespaceExport(clause)) {
                record(clause.name.text, tagIn(above(statement)));
                const target = textOf(statement.moduleSpecifier);
                if (target !== undefined) reexports.set(clause.name.text, target);
            } else if (clause !== undefined) {
                // export { /** ... */ local as name }: each entry has a docblock of its own.
                for (const element of clause.elements) {
                    record(element.name.text, tagIn(above(element) ?? above(statement)));
                }
            }
            continue;
        }
        const exported =
            ts.canHaveModifiers(statement) &&
            ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ===
                true;
        if (!exported) continue;
        const tag = tagIn(above(statement));
        if (ts.isVariableStatement(statement)) {
            for (const declaration of statement.declarationList.declarations) {
                if (ts.isIdentifier(declaration.name)) record(declaration.name.text, tag);
            }
        } else if (
            (ts.isFunctionDeclaration(statement) ||
                ts.isClassDeclaration(statement) ||
                ts.isInterfaceDeclaration(statement) ||
                ts.isTypeAliasDeclaration(statement) ||
                ts.isEnumDeclaration(statement) ||
                ts.isModuleDeclaration(statement)) &&
            statement.name !== undefined &&
            ts.isIdentifier(statement.name)
        ) {
            record(statement.name.text, tag);
        }
    }

    // The module's own docblock is the first one in the file, after any `///` directive.
    const first = file.statements[0];
    const top = docblocksBefore(text, first === undefined ? 0 : first.getFullStart())[0];
    return { module: tagIn(top), exports, reexports };
};

/**
 * Names that have no tag of their own and are allowed by their module's. Each has its reason.
 * Any other name without a tag of its own is refused.
 */
export const untaggedExceptions: Readonly<Record<string, string>> = {
    "StandardSchema.StandardSchemaV1":
        "the Standard Schema interface, copied from its specification into a stable module, carries no tag of its own",
};

/** The installed Effect package, read on demand. */
export interface EffectPackage {
    /** True when the package's export map lets Node load the specifier. */
    readonly exported: (specifier: string) => boolean;
    /** The source file of a specifier such as `effect/Data`, or `undefined` if there is none. */
    readonly fileOf: (specifier: string) => string | undefined;
    readonly tags: (file: string) => ModuleTags;
    /** The compiled file of a specifier, for following what a module loads. */
    readonly compiledOf: (specifier: string) => string | undefined;
    readonly version: string;
}

export const effectPackage = (root: string): EffectPackage => {
    const base = join(root, "node_modules", "effect");
    const cache = new Map<string, ModuleTags>();
    const pick = (directory: string, extension: string) => (specifier: string) => {
        const inner = specifier === "effect" ? "index" : specifier.slice("effect/".length);
        for (const candidate of [`${inner}${extension}`, join(inner, `index${extension}`)]) {
            const file = join(base, directory, candidate);
            if (existsSync(file)) return file;
        }
        return undefined;
    };
    const manifest: unknown = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
    const version =
        typeof manifest === "object" && manifest !== null && "version" in manifest
            ? String(manifest.version)
            : "unknown";
    const exportsMap =
        typeof manifest === "object" &&
        manifest !== null &&
        "exports" in manifest &&
        typeof manifest.exports === "object" &&
        manifest.exports !== null
            ? Object.entries(manifest.exports)
            : [];
    /** Node's rule: an exact key wins; otherwise the pattern with the longest prefix decides. */
    const exported = (specifier: string): boolean => {
        const subpath = specifier === "effect" ? "." : `.${specifier.slice("effect".length)}`;
        const exact = exportsMap.find(([key]) => key === subpath);
        if (exact !== undefined) return exact[1] !== null;
        let best: { readonly prefix: string; readonly target: unknown } | undefined;
        for (const [key, target] of exportsMap) {
            const star = key.indexOf("*");
            if (star < 0) continue;
            const prefix = key.slice(0, star);
            const suffix = key.slice(star + 1);
            if (
                subpath.length >= key.length - 1 &&
                subpath.startsWith(prefix) &&
                subpath.endsWith(suffix) &&
                (best === undefined || prefix.length > best.prefix.length)
            ) {
                best = { prefix, target };
            }
        }
        return best !== undefined && best.target !== null;
    };
    return {
        exported,
        fileOf: pick("src", ".ts"),
        compiledOf: pick("dist", ".js"),
        tags: (file) => {
            const known = cache.get(file);
            if (known !== undefined) return known;
            const read = tagsOf(readFileSync(file, "utf8"));
            cache.set(file, read);
            return read;
        },
        version,
    };
};

// ---------------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------------

export interface Violation {
    readonly file: string;
    readonly line: number;
    readonly rule:
        | "no-effect"
        | "stable-only"
        | "unstable-list"
        | "by-path"
        | "no-schema"
        | "one-copy"
        | "export-list"
        | "literal-loader";
    readonly message: string;
}

/** The modules `AGENTS.md` forbids by name, whatever their tag. */
export const forbiddenModules = [
    "effect/socket",
    "effect/http",
    "effect/rpc",
    "effect/sql",
    "effect/reactivity",
    "effect/workers",
    "effect/observability",
] as const;

/** Rule 1: a file in a zone that must stay free of Effect imports it. */
export const checkNoEffect = (file: string, source: string, zone: string): Array<Violation> =>
    importsOf(source, file)
        .filter((statement) => isEffect(statement.specifier))
        .map((statement) => ({
            file,
            line: statement.line,
            rule: "no-effect",
            message: `imports "${statement.specifier}", and ${zone} imports nothing from Effect`,
        }));

/** The names of an object pattern: `{ a, b: renamed, "c": d }` gives a, b and c. */
const patternNames = (pattern: ts.ObjectBindingPattern): ReadonlyArray<string | undefined> =>
    pattern.elements.map((element) => {
        if (element.dotDotDotToken !== undefined) return undefined;
        const key = element.propertyName ?? element.name;
        return ts.isIdentifier(key) ? key.text : textOf(key);
    });

/**
 * The tag a name counts as having. A name with no tag of its own is refused, unless it is one of
 * the listed exceptions, which take their module's tag.
 */
const tagOf = (
    label: string,
    name: string,
    own: Stability | undefined,
    module: Stability,
): Stability | undefined => {
    if (own !== "untagged") return own;
    return `${label}.${name}` in untaggedExceptions ? module : "untagged";
};

/**
 * Whether a tag is accepted for this export: stable, or on the committed list of unstable exports
 * (rule 6). `seen` records each listed export that was used, so that a row nothing uses is found.
 */
const accepted = (
    tag: Stability,
    qualified: string,
    allowed: ReadonlySet<string>,
    seen: Set<string> | undefined,
): boolean => {
    if (tag === "stable") return true;
    if (!allowed.has(qualified)) return false;
    seen?.add(qualified);
    return true;
};

/** Rule 2: everything a file takes from Effect is tagged stable. */
export const checkStable = (
    file: string,
    source: string,
    effect: EffectPackage,
    used: Set<string> = new Set(),
    allowed: ReadonlySet<string> = new Set(),
    seen?: Set<string>,
): Array<Violation> => {
    const violations: Array<Violation> = [];
    const parsed = parse(source, file);
    const fail = (line: number, message: string) =>
        violations.push({ file, line, rule: "stable-only", message });

    /** The local names that stand for an Effect module, with the module each stands for. */
    const modules = new Map<string, { readonly file: string; readonly label: string }>();
    const reported = new Set<string>();

    const checkMember = (moduleFile: string, label: string, name: string, line: number) => {
        used.add(`${label}.${name}`);
        if (reported.has(`${label}.${name}`)) return;
        const tags = effect.tags(moduleFile);
        const own = tags.exports.get(name);
        const tag = tagOf(label, name, own, tags.module);
        if (tag === undefined) {
            reported.add(`${label}.${name}`);
            fail(line, `${label}.${name} is not an export of ${label}`);
        } else if (!accepted(tag, `${label}.${name}`, allowed, seen)) {
            reported.add(`${label}.${name}`);
            fail(line, `${label}.${name} is tagged ${tag}`);
        }
    };

    /**
     * Checks a path of names read from a module, such as `Effect.map` from the barrel. A name that
     * is itself a module is followed, and a module that is taken whole must have nothing unstable.
     */
    const checkPath = (
        moduleFile: string,
        label: string,
        path: ReadonlyArray<string>,
        line: number,
    ): void => {
        const [name, ...rest] = path;
        if (name === undefined) {
            const unstable = unstableIn(moduleFile);
            if (unstable.length > 0) {
                fail(
                    line,
                    `takes all of ${label}, which has exports that are not stable: name what is used`,
                );
            }
            return;
        }
        checkMember(moduleFile, label, name, line);
        const target = effect.tags(moduleFile).reexports.get(name);
        if (target === undefined) {
            // A name inside a namespace of the module, such as `Context.Service.Shape`, has its
            // tag on a declaration the check does not read, so it is refused.
            if (rest.length > 0) {
                fail(
                    line,
                    `reads ${label}.${name}.${rest.join(".")}, a name inside ${label}.${name}, whose tag cannot be checked`,
                );
            }
            return;
        }
        const targetFile = resolve(dirname(moduleFile), target);
        if (existsSync(targetFile)) checkPath(targetFile, name, rest, line);
    };

    /**
     * Every export of a module that is not stable, for a use that takes the whole module. A
     * re-export passes every name on to whoever imports it, so a name with no tag of its own
     * counts as not stable, but for the listed exceptions. The one exempt lazy import of the
     * decoder loads the module and reads from it only what the decoder calls, so there a name
     * with no tag of its own takes its module's: `effect/SchemaParser` has such names.
     */
    const unstableIn = (moduleFile: string, strict = true): ReadonlyArray<string> => {
        const tags = effect.tags(moduleFile);
        const label = moduleFile.slice(moduleFile.lastIndexOf("/") + 1).replace(/\.ts$/, "");
        return [...tags.exports]
            .filter(
                ([name, tag]) =>
                    !accepted(
                        (strict
                            ? tagOf(label, name, tag, tags.module)
                            : tag === "untagged"
                              ? tags.module
                              : tag) ?? "untagged",
                        `${label}.${name}`,
                        allowed,
                        seen,
                    ),
            )
            .map(([name]) => name);
    };

    /** The local names of what is imported by name from Effect, for the indexed-access rule. */
    const named = new Set<string>();

    for (const statement of importsIn(parsed)) {
        if (!isEffect(statement.specifier)) continue;
        const { specifier, line } = statement;

        const forbidden = forbiddenModules.find(
            (module) => specifier === module || specifier.startsWith(`${module}/`),
        );
        if (forbidden !== undefined) {
            fail(line, `imports "${specifier}", which the rules forbid by name`);
            continue;
        }

        if (!effect.exported(specifier)) {
            fail(
                line,
                `imports "${specifier}", which the export map of effect ${effect.version} does not let Node load`,
            );
            continue;
        }

        const moduleFile = effect.fileOf(specifier);
        if (moduleFile === undefined) {
            fail(line, `imports "${specifier}", which effect ${effect.version} does not have`);
            continue;
        }
        const tags = effect.tags(moduleFile);
        const label = specifier === "effect" ? "effect" : specifier.slice("effect/".length);

        // The module's own tag decides first, whatever is imported from it.
        if (!accepted(tags.module, label, allowed, seen)) {
            fail(line, `imports "${specifier}", whose module is tagged ${tags.module}`);
            continue;
        }

        if (statement.dynamic) {
            // What is done with a module that is loaded when the line runs cannot be read from
            // the source. The one exempt import must load a module with nothing unstable in it.
            if (!isLazyDecoderImport(file, statement)) {
                fail(
                    line,
                    `loads "${specifier}" with a dynamic import: import it at the top of the file, so that what is used can be checked`,
                );
            } else {
                const unstable = unstableIn(moduleFile, false);
                if (unstable.length > 0) {
                    fail(
                        line,
                        `loads "${specifier}", which has exports that are not stable: ${unstable.join(", ")}`,
                    );
                }
            }
            continue;
        }

        if (statement.star) {
            const unstable = unstableIn(moduleFile);
            if (unstable.length > 0) {
                fail(
                    line,
                    `re-exports all of "${specifier}", which has exports that are not stable: name what is used`,
                );
            }
            continue;
        }

        // import("x").A.B in a type: every name is checked, and with no name the module is whole.
        if (statement.path !== undefined) checkPath(moduleFile, label, statement.path, line);
        if (statement.namespace !== undefined && !statement.reexport) {
            modules.set(statement.namespace, { file: moduleFile, label });
        }

        for (const { imported, local } of statement.names) {
            const own = tags.exports.get(imported);
            if (own === undefined) {
                fail(line, `imports { ${imported} } from "${specifier}", which has no such export`);
                continue;
            }
            named.add(local);
            const tag = tagOf(label, imported, own, tags.module);
            if (tag === undefined || !accepted(tag, `${label}.${imported}`, allowed, seen)) {
                fail(line, `imports { ${imported} } from "${specifier}", which is tagged ${tag}`);
                continue;
            }
            used.add(`${label}.${imported}`);
            // A name that is itself a module, such as `Effect` from the barrel, is used by member.
            const target = tags.reexports.get(imported);
            if (target === undefined) continue;
            const targetFile = resolve(dirname(moduleFile), target);
            if (!existsSync(targetFile)) continue;
            if (statement.reexport) {
                const unstable = unstableIn(targetFile);
                if (unstable.length > 0) {
                    fail(
                        line,
                        `re-exports all of "effect/${imported}", which has exports that are not stable: name what is used`,
                    );
                }
            } else {
                modules.set(local, { file: targetFile, label: imported });
            }
        }
    }

    // A member of an Effect type read by an indexed access cannot be checked: its tag is on a
    // declaration inside the type. A type applied to arguments, such as `Service.Shape<typeof X>`,
    // is a computation over the caller's own type and is allowed: what it reads is the caller's.
    const indexed = (node: ts.Node): void => {
        // `Service.Shape` where `Service` was imported by name: a name inside a namespace of the
        // module, whose tag the check does not read.
        if (
            ts.isQualifiedName(node) &&
            ts.isIdentifier(node.left) &&
            named.has(node.left.text) &&
            !modules.has(node.left.text)
        ) {
            fail(
                lineOf(parsed, node),
                `reads ${node.getText(parsed)}, a name inside ${node.left.text}, whose tag cannot be checked`,
            );
        }
        // The same in `extends` of an interface or `implements` of a class.
        if (
            ts.isExpressionWithTypeArguments(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            named.has(node.expression.expression.text) &&
            !modules.has(node.expression.expression.text) &&
            ts.isHeritageClause(node.parent) &&
            (node.parent.token === ts.SyntaxKind.ImplementsKeyword ||
                ts.isInterfaceDeclaration(node.parent.parent))
        ) {
            fail(
                lineOf(parsed, node),
                `reads ${node.expression.getText(parsed)}, a name inside ${node.expression.expression.text}, whose tag cannot be checked`,
            );
        }
        // `(X)["k"]` and `import("effect/M").X["k"]` read the same member as `X["k"]`.
        let object: ts.TypeNode | undefined = ts.isIndexedAccessTypeNode(node)
            ? node.objectType
            : undefined;
        while (object !== undefined && ts.isParenthesizedTypeNode(object)) object = object.type;
        if (
            object !== undefined &&
            ts.isImportTypeNode(object) &&
            (!object.isTypeOf || object.qualifier !== undefined) &&
            object.typeArguments === undefined &&
            isEffect(
                textOf(
                    ts.isLiteralTypeNode(object.argument) ? object.argument.literal : undefined,
                ) ?? "",
            )
        ) {
            fail(
                lineOf(parsed, node),
                `reads a member of ${object.getText(parsed)} with an indexed access, which cannot be checked`,
            );
        }
        // `(typeof Context.Service)["id"]`: a member of the type of an Effect value.
        if (
            ts.isIndexedAccessTypeNode(node) &&
            object !== undefined &&
            ts.isTypeQueryNode(object) &&
            ts.isQualifiedName(object.exprName)
        ) {
            let root: ts.EntityName = object.exprName;
            while (ts.isQualifiedName(root)) root = root.left;
            if (named.has(root.text) || modules.has(root.text)) {
                fail(
                    lineOf(parsed, node),
                    `reads a member of ${object.getText(parsed)} with an indexed access, which cannot be checked`,
                );
            }
        }
        if (
            ts.isIndexedAccessTypeNode(node) &&
            object !== undefined &&
            ts.isTypeReferenceNode(object) &&
            object.typeArguments === undefined
        ) {
            let name: ts.EntityName = object.typeName;
            while (ts.isQualifiedName(name)) name = name.left;
            if (named.has(name.text) || modules.has(name.text)) {
                fail(
                    lineOf(parsed, node),
                    `reads a member of ${object.typeName.getText(parsed)} with an indexed access, which cannot be checked`,
                );
            }
        }
        ts.forEachChild(node, indexed);
    };
    indexed(parsed);

    if (modules.size === 0) return violations;

    /**
     * Where the local name of a module may be written. Everything else is refused: a use that is
     * not one of these cannot be read from the source, whatever it is.
     */
    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
            const module = modules.get(node.text);
            if (module !== undefined) useOf(node, module);
        }
        ts.forEachChild(node, visit);
    };

    const useOf = (
        node: ts.Identifier,
        module: { readonly file: string; readonly label: string },
    ): void => {
        const parent = node.parent;
        const line = lineOf(parsed, node);

        // 1. The import that binds the name.
        if (
            ts.isNamespaceImport(parent) ||
            ts.isImportSpecifier(parent) ||
            ts.isImportClause(parent) ||
            (ts.isImportEqualsDeclaration(parent) && parent.name === node)
        ) {
            return;
        }

        // 2. A place where the word is a name of something else, and not a reference.
        if (
            (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isQualifiedName(parent) && parent.right === node) ||
            ((ts.isPropertyAssignment(parent) ||
                ts.isPropertySignature(parent) ||
                ts.isPropertyDeclaration(parent) ||
                ts.isMethodDeclaration(parent) ||
                ts.isMethodSignature(parent) ||
                ts.isGetAccessorDeclaration(parent) ||
                ts.isSetAccessorDeclaration(parent) ||
                ts.isEnumMember(parent)) &&
                parent.name === node) ||
            (ts.isBindingElement(parent) && parent.propertyName === node) ||
            (ts.isLabeledStatement(parent) && parent.label === node) ||
            ((ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) &&
                parent.label === node) ||
            // export { x } from "./y.ts": the names are the other module's.
            (ts.isExportSpecifier(parent) && parent.parent.parent.moduleSpecifier !== undefined) ||
            // export { x as Name }: the second name is what the export is called.
            (ts.isExportSpecifier(parent) &&
                parent.propertyName !== undefined &&
                parent.name === node)
        ) {
            return;
        }

        // 3. A use that names what it takes: Module.member, however long the chain.
        if (
            (ts.isPropertyAccessExpression(parent) && parent.expression === node) ||
            (ts.isQualifiedName(parent) && parent.left === node)
        ) {
            const path: Array<string> = [];
            let at: ts.Node = node;
            while (true) {
                const up: ts.Node = at.parent;
                if (ts.isPropertyAccessExpression(up) && up.expression === at) {
                    path.push(up.name.text);
                } else if (ts.isQualifiedName(up) && up.left === at) {
                    path.push(up.right.text);
                } else {
                    break;
                }
                at = up;
            }
            // Only the first name belongs to this module, unless it is a module itself. In a
            // value, what follows is a member of that value. In a type, `Module.Name.Inner` names
            // something declared inside a namespace of the module, and is checked as a path.
            const [first = "", ...rest] = path;
            const passedOn = effect.tags(module.file).reexports.has(first);
            // `extends X.Y` of an interface and `implements X.Y` of a class are types too.
            let top: ts.Node = node;
            while (ts.isPropertyAccessExpression(top.parent) && top.parent.expression === top) {
                top = top.parent;
            }
            const inType =
                ts.isQualifiedName(parent) ||
                (ts.isExpressionWithTypeArguments(top.parent) &&
                    ts.isHeritageClause(top.parent.parent) &&
                    (top.parent.parent.token === ts.SyntaxKind.ImplementsKeyword ||
                        ts.isInterfaceDeclaration(top.parent.parent.parent)));
            checkPath(
                module.file,
                module.label,
                passedOn || inType ? [first, ...rest] : [first],
                line,
            );
            return;
        }
        if (ts.isElementAccessExpression(parent) && parent.expression === node) {
            const key = textOf(parent.argumentExpression);
            if (key === undefined) {
                fail(line, `reads ${module.label} with a computed key, which cannot be checked`);
            } else {
                checkPath(module.file, module.label, [key], line);
            }
            return;
        }
        if (
            (ts.isVariableDeclaration(parent) ||
                ts.isBindingElement(parent) ||
                ts.isParameter(parent)) &&
            parent.initializer === node &&
            ts.isObjectBindingPattern(parent.name)
        ) {
            for (const name of patternNames(parent.name)) {
                if (name === undefined) {
                    fail(line, `takes the rest of ${module.label}, which cannot be checked`);
                } else {
                    checkPath(module.file, module.label, [name], line);
                }
            }
            return;
        }

        // Anything else: the module is used as a value or a type of its own.
        if (
            (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
            (ts.isImportEqualsDeclaration(parent) && parent.moduleReference === node)
        ) {
            fail(
                line,
                `gives ${module.label} another name, which hides what is used: use it by its own name`,
            );
        } else if (
            (ts.isVariableDeclaration(parent) ||
                ts.isParameter(parent) ||
                ts.isFunctionDeclaration(parent) ||
                ts.isClassDeclaration(parent) ||
                ts.isInterfaceDeclaration(parent) ||
                ts.isTypeAliasDeclaration(parent) ||
                ts.isEnumDeclaration(parent) ||
                ts.isModuleDeclaration(parent) ||
                ts.isTypeParameterDeclaration(parent) ||
                ts.isBindingElement(parent)) &&
            parent.name === node
        ) {
            fail(
                line,
                `declares something else called ${node.text}, the name of an Effect module in this file: give it another name`,
            );
        } else {
            fail(
                line,
                `uses ${module.label} whole, which hides what is used: write ${module.label}.member`,
            );
        }
    };

    visit(parsed);
    return violations;
};

/**
 * The files that may load a module that is not a literal, each with its reason. Nothing else in
 * the 3.0 directories may.
 */
export const literalLoaderExceptions: Readonly<Record<string, string>> = {
    "packages/tests/surrealdb/unit/machine/mutants.test.ts":
        "it loads changed copies of the machine from a scratch directory; the machine imports nothing from Effect",
};

/**
 * Rule 1b: in the 3.0 directories, every `import()` and `require()` names its module with a
 * literal, so that what it loads can be read. The listed exceptions aside.
 */
export const checkLiteralLoaders = (file: string, source: string): Array<Violation> => {
    if (file in literalLoaderExceptions) return [];
    const parsed = parse(source, file);
    const violations: Array<Violation> = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
            const required = isRequire(node.expression);
            if ((isImport || required) && textOf(node.arguments[0]) === undefined) {
                violations.push({
                    file,
                    line: lineOf(parsed, node),
                    rule: "literal-loader",
                    message: `${isImport ? "import()" : "require()"} is given a module that is not a literal, so what it loads cannot be checked`,
                });
            }
        }
        // `Module["createRequire"]`, read with a literal key.
        if (
            ts.isElementAccessExpression(node) &&
            textOf(node.argumentExpression) === "createRequire"
        ) {
            violations.push({
                file,
                line: lineOf(parsed, node),
                rule: "literal-loader",
                message: "createRequire makes a loader whose modules cannot be checked",
            });
        }
        // `createRequire` makes a loader that no literal names: refused wherever it is named,
        // its import under another name included.
        if (
            ts.isIdentifier(node) &&
            node.text === "createRequire" &&
            !(
                ts.isImportSpecifier(node.parent) &&
                node.parent.propertyName === undefined &&
                node.parent.name === node
            )
        ) {
            violations.push({
                file,
                line: lineOf(parsed, node),
                rule: "literal-loader",
                message: "createRequire makes a loader whose modules cannot be checked",
            });
        }
        ts.forEachChild(node, visit);
    };
    visit(parsed);
    return violations;
};

/**
 * Rule 3a: the client imports each Effect module by its own path, and re-exports none whole: a
 * use through the re-export could not be read from the file that makes it, nor listed.
 */
export const checkByPath = (file: string, source: string): Array<Violation> =>
    importsOf(source, file).flatMap((statement): Array<Violation> => {
        if (statement.specifier === "effect") {
            return [
                {
                    file,
                    line: statement.line,
                    rule: "by-path",
                    message:
                        'imports the "effect" barrel, which loads every module: import "effect/<Module>" instead',
                },
            ];
        }
        if (statement.star && isEffect(statement.specifier)) {
            return [
                {
                    file,
                    line: statement.line,
                    rule: "by-path",
                    message: `re-exports all of "${statement.specifier}": the client re-exports no Effect module, so that every use is read where it is made`,
                },
            ];
        }
        return [];
    });

/**
 * The one import that may load Effect's schema modules outside the `./schema` entry. An Effect
 * Schema is not a Standard Schema and cannot decode by itself, so the core's decoder needs
 * `effect/SchemaParser`. It loads it by a dynamic import, the first time it is given an Effect
 * Schema: by then the application has loaded Effect's schema modules itself.
 */
export const lazyDecoderImport = {
    file: "packages/sdk/src/decoder.ts",
    specifier: "effect/SchemaParser",
} as const;

export const isLazyDecoderImport = (file: string, statement: ImportStatement): boolean =>
    statement.dynamic &&
    !statement.required &&
    file === lazyDecoderImport.file &&
    statement.specifier === lazyDecoderImport.specifier;

/** The entries of the client other than the core, each in a directory of its own. */
export const otherEntries = ["schema", "promise", "testing"] as const;
/** The name by which another entry imports the core. */
export const coreName = "@surrealdb/effect";
/** The packages that are built into the core. Another entry gets them through the core. */
const builtIntoCore = ["@surrealdb/effect", "@surrealdb/sqon", "@surrealdb/connection"];

/**
 * Rule 4: an entry other than the core imports nothing of the client but its own directory and
 * the core by the package's name. A relative import that leaves the directory, even one that
 * imports only a type, would give the entry a second copy of a class or of a private key.
 */
export const checkOneCopy = (file: string, source: string): Array<Violation> => {
    const entry = otherEntries.find((name) => file.startsWith(`packages/sdk/src/${name}/`));
    if (entry === undefined) return [];
    const own = `packages/sdk/src/${entry}/`;
    const violations: Array<Violation> = [];
    for (const statement of importsOf(source, file)) {
        const { specifier, line } = statement;
        if (specifier.startsWith(".")) {
            // `join` drops a trailing slash, so the entry's own directory is matched as well.
            const target = posix.join(posix.dirname(file), specifier);
            if (target !== own.slice(0, -1) && !target.startsWith(own)) {
                violations.push({
                    file,
                    line,
                    rule: "one-copy",
                    message: `imports "${specifier}", which is outside the ${entry} entry: import the core as "${coreName}" instead`,
                });
            }
        } else if (
            builtIntoCore.some((name) => specifier === name || specifier.startsWith(`${name}/`)) &&
            specifier !== coreName
        ) {
            violations.push({
                file,
                line,
                rule: "one-copy",
                message: `imports "${specifier}", which is built into the core: import what it exports from "${coreName}" instead`,
            });
        }
    }
    return violations;
};

// ---------------------------------------------------------------------------------------------
// Following imports
// ---------------------------------------------------------------------------------------------

/** Where a workspace package's source starts. */
export const workspaceEntries: Readonly<Record<string, string>> = {
    "@surrealdb/effect": "packages/sdk/src/index.ts",
    "@surrealdb/effect/schema": "packages/sdk/src/schema/index.ts",
    "@surrealdb/effect/promise": "packages/sdk/src/promise/index.ts",
    "@surrealdb/effect/testing": "packages/sdk/src/testing/index.ts",
    "@surrealdb/sqon": "packages/sqon/src/index.ts",
    "@surrealdb/connection": "packages/connection/src/index.ts",
};

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

const resolveLocal = (root: string, from: string, specifier: string): string | undefined => {
    const entry = workspaceEntries[specifier];
    if (entry !== undefined) return join(root, entry);
    if (!specifier.startsWith(".")) return undefined;
    const base = resolve(dirname(from), specifier);
    // A specifier may be written with the extension of the file it becomes.
    const source = base.replace(/\.([cm]?)js$/, ".$1ts");
    return [base, source, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(isFile);
};

/**
 * Every source file reachable from an entry, and every Effect specifier those files import.
 * With `valuesOnly`, an import that the compiler erases is not followed: this is what is loaded
 * when the program runs.
 */
export const reachableFrom = (
    root: string,
    entry: string,
    valuesOnly: boolean,
    exempt?: (file: string, statement: ImportStatement) => boolean,
): { readonly files: ReadonlyArray<string>; readonly effect: ReadonlyMap<string, string> } => {
    const files = new Set<string>();
    const effect = new Map<string, string>();
    const walk = (file: string) => {
        if (files.has(file)) return;
        files.add(file);
        for (const statement of importsOf(readFileSync(file, "utf8"), file)) {
            if (valuesOnly && statement.typeOnly) continue;
            if (exempt?.(relative(root, file), statement) === true) continue;
            if (isEffect(statement.specifier)) {
                if (!effect.has(statement.specifier)) {
                    effect.set(statement.specifier, `${relative(root, file)}:${statement.line}`);
                }
                continue;
            }
            const next = resolveLocal(root, file, statement.specifier);
            if (next !== undefined) walk(next);
        }
    };
    walk(resolve(root, entry));
    return { files: [...files], effect };
};

/** The imports of a compiled file, read once. */
const compiled = new Map<string, ReadonlyArray<ImportStatement>>();
const compiledImports = (file: string): ReadonlyArray<ImportStatement> => {
    const known = compiled.get(file);
    if (known !== undefined) return known;
    const read = importsOf(readFileSync(file, "utf8"), file);
    compiled.set(file, read);
    return read;
};

/** Every compiled Effect module that loading these specifiers loads. */
export const loadedBy = (
    effect: EffectPackage,
    specifiers: Iterable<string>,
): ReadonlyArray<string> => {
    const seen = new Set<string>();
    const walk = (file: string) => {
        if (seen.has(file)) return;
        seen.add(file);
        for (const statement of compiledImports(file)) {
            if (!statement.specifier.startsWith(".")) continue;
            const next = resolve(dirname(file), statement.specifier);
            if (existsSync(next)) walk(next);
        }
    };
    for (const specifier of specifiers) {
        const file = effect.compiledOf(specifier);
        if (file !== undefined) walk(file);
    }
    return [...seen];
};

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

/** The zones that import nothing from Effect, as directories. */
const effectFreeDirectories = ["packages/sqon/", "packages/connection/"];
/** The worker scripts: nothing they reach imports Effect. */
const workerEntries = [
    "packages/wasm/src-ts/worker/worker-agent.ts",
    "packages/wasm/src-ts/worker/worker-agent.ts",
];
/** The 3.0 directories, where every module loaded at run time is named by a literal. */
const governedDirectories = [
    "packages/sqon/",
    "packages/connection/",
    "packages/sdk/src/",
    "packages/node/src-ts/",
    "packages/wasm/src-ts/",
    "packages/tests/surrealdb/",
];
/** The 3.0 client code, which imports Effect by module path only. */
const clientDirectories = ["packages/sdk/src/", "packages/node/src-ts/", "packages/wasm/src-ts/"];
/**
 * The entries whose loading must not load Effect's schema modules: every entry of the client but
 * `./schema`, which is where the schema codecs live.
 */
const schemaFreeEntries = [
    "packages/sdk/src/index.ts",
    "packages/sdk/src/promise/index.ts",
    "packages/sdk/src/testing/index.ts",
    "packages/node/src-ts/index.ts",
    "packages/wasm/src-ts/index.ts",
];

export interface Report {
    readonly violations: ReadonlyArray<Violation>;
    readonly files: number;
    readonly effectFiles: number;
    readonly used: ReadonlyArray<string>;
    readonly coreLoads: number;
    readonly version: string;
}

export const check = (
    root: string,
    files: ReadonlyArray<string>,
    rows: ReadonlyArray<UnstableRow> = [],
): Report => {
    const effect = effectPackage(root);
    const violations: Array<Violation> = [];
    const used = new Set<string>();
    const allowed = new Set(rows.map((row) => row.export));
    const seen = new Set<string>();
    let effectFiles = 0;

    const workerReach = new Set<string>();
    for (const entry of workerEntries) {
        if (!existsSync(join(root, entry))) continue;
        for (const file of reachableFrom(root, entry, false).files) {
            workerReach.add(relative(root, file));
        }
    }

    for (const file of files) {
        const source = readFileSync(join(root, file), "utf8");
        if (
            governedDirectories.some((directory) => file.startsWith(directory)) ||
            workerReach.has(file)
        ) {
            violations.push(...checkLiteralLoaders(file, source));
        }
        const zone = effectFreeDirectories.find((directory) => file.startsWith(directory));
        if (zone !== undefined) {
            violations.push(...checkNoEffect(file, source, zone.slice(0, -1)));
            continue;
        }
        if (workerReach.has(file)) {
            violations.push(...checkNoEffect(file, source, "the WASM worker script"));
            continue;
        }
        violations.push(...checkOneCopy(file, source));
        if (!importsOf(source, file).some((statement) => isEffect(statement.specifier))) continue;
        effectFiles += 1;
        violations.push(...checkStable(file, source, effect, used, allowed, seen));
        if (clientDirectories.some((directory) => file.startsWith(directory))) {
            violations.push(...checkByPath(file, source));
        }
    }

    // A file the worker reaches that is outside the listed files, such as one in another package.
    for (const file of workerReach) {
        if (files.includes(file)) continue;
        const source = readFileSync(join(root, file), "utf8");
        violations.push(...checkNoEffect(file, source, "the WASM worker script"));
    }

    let coreLoads = 0;
    const reported = new Set<string>();
    for (const entry of schemaFreeEntries) {
        if (!existsSync(join(root, entry))) continue;
        const reached = reachableFrom(root, entry, true, isLazyDecoderImport);
        if (entry === schemaFreeEntries[0]) {
            coreLoads = loadedBy(effect, reached.effect.keys()).length;
        }
        for (const [specifier, where] of reached.effect) {
            const schema = loadedBy(effect, [specifier])
                .map((file) => file.slice(file.lastIndexOf("/") + 1))
                .filter((name) => name.startsWith("Schema"));
            if (schema.length === 0 || reported.has(where)) continue;
            reported.add(where);
            const [file = entry, line = "1"] = where.split(":");
            violations.push({
                file,
                line: Number(line),
                rule: "no-schema",
                message: `imports "${specifier}" as a value, which loads ${schema.join(", ")}: only the ./schema entry may load Effect's schema modules`,
            });
        }
    }

    const read = (path: string) =>
        isFile(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
    violations.push(...checkUnstableRows(rows, effect, read, seen));

    return {
        violations,
        files: files.length,
        effectFiles,
        used: [...used].sort(),
        coreLoads,
        version: effect.version,
    };
};

// ---------------------------------------------------------------------------------------------
// The list of Effect exports in use (decision 6)
// ---------------------------------------------------------------------------------------------

/** The file that lists every Effect export the 3.0 code uses, one to a line. */
export const exportList = "v3/EFFECT.md";

/** The names a list holds: each line written `` - `Module.name` ``. */
export const listedIn = (text: string): ReadonlyArray<string> =>
    [...text.matchAll(/^- `([^`]+)`$/gm)].map((match) => match[1] ?? "");

/** What differs between the committed list and the exports in use. */
export const compareList = (
    listed: ReadonlyArray<string>,
    used: ReadonlyArray<string>,
): Array<Violation> => {
    const inList = new Set(listed);
    const inUse = new Set(used);
    const violations: Array<Violation> = [];
    for (const name of used) {
        if (inList.has(name)) continue;
        violations.push({
            file: exportList,
            line: 1,
            rule: "export-list",
            message: `${name} is used and is not in the list: add it, or run \`bun run v3:imports --write\``,
        });
    }
    for (const name of listed) {
        if (inUse.has(name)) continue;
        violations.push({
            file: exportList,
            line: 1,
            rule: "export-list",
            message: `${name} is in the list and nothing uses it: remove it, or run \`bun run v3:imports --write\``,
        });
    }
    return violations;
};

/** The text of the list for the exports in use. */
export const writeList = (used: ReadonlyArray<string>, version: string): string =>
    [
        "# The Effect exports in use",
        "",
        `Every export of \`effect\` ${version} that the 3.0 code and its tests use, as \`bun run v3:imports\` reads them. Decision 6 keeps this set small and in one place, so that an export that Effect removes or retags is found here first. \`bun run v3:imports\` fails when this list and the code differ. \`bun run v3:imports --write\` rewrites it, and the change is reviewed like code.`,
        "",
        "A name written `effect.Module` is a module imported from the barrel, which only the tests and the target do.",
        "",
        ...used.map((name) => `- \`${name}\``),
        "",
    ].join("\n");

// ---------------------------------------------------------------------------------------------
// The unstable exports allowed (decision 6, rule 6)
// ---------------------------------------------------------------------------------------------

/** The file that lists every export not tagged stable that the 3.0 code may use. */
export const unstableList = "v3/UNSTABLE.md";

/** One row of the list: what is relied on, the test that would see it change, and what then. */
export interface UnstableRow {
    /** `Module.name`, as `v3/EFFECT.md` writes it, or `Module` for a whole module. */
    readonly export: string;
    readonly behaviour: string;
    /** A path under `packages/tests/surrealdb/unit`. */
    readonly contractTest: string;
    readonly fallback: string;
    readonly line: number;
}

/**
 * The rows of the list's table. A row is a line that begins `` | `Module.name` | ``; the header,
 * the rule under it and any other line are not rows.
 */
export const unstableRowsIn = (text: string): ReadonlyArray<UnstableRow> =>
    text.split("\n").flatMap((raw, index) => {
        const match = /^\|\s*`([^`]+)`\s*\|(.*)\|\s*$/.exec(raw.trim());
        if (match === null) return [];
        const cells = (match[2] ?? "").split("|").map((cell) => cell.trim());
        const [behaviour = "", test = "", fallback = ""] = cells;
        return [
            {
                export: match[1] ?? "",
                behaviour,
                contractTest: test.replace(/^`|`$/g, ""),
                fallback,
                line: index + 1,
            },
        ];
    });

/**
 * Rule 6: each row is complete and true. Its contract test exists under
 * `packages/tests/surrealdb/unit` and names the export; `v3/TRACE.md` names the export; the export is
 * one Effect has and is not tagged stable; and something uses it.
 */
export const checkUnstableRows = (
    rows: ReadonlyArray<UnstableRow>,
    effect: EffectPackage,
    read: (path: string) => string | undefined,
    seen: ReadonlySet<string>,
): Array<Violation> => {
    const violations: Array<Violation> = [];
    const fail = (row: UnstableRow, message: string) =>
        violations.push({
            file: unstableList,
            line: row.line,
            rule: "unstable-list",
            message: `${row.export}: ${message}`,
        });
    const trace = read("v3/TRACE.md") ?? "";
    for (const row of rows) {
        if (row.behaviour === "") fail(row, "the row does not say what behaviour is relied on");
        if (row.fallback === "") fail(row, "the row does not say what to do if Effect changes it");
        if (!row.contractTest.startsWith("packages/tests/surrealdb/unit/")) {
            fail(row, "its contract test must be under packages/tests/surrealdb/unit");
        } else {
            const test = read(row.contractTest);
            if (test === undefined)
                fail(row, `its contract test ${row.contractTest} does not exist`);
            else if (!test.includes(row.export)) {
                fail(row, `its contract test ${row.contractTest} does not name it`);
            }
        }
        if (!trace.includes(`\`${row.export}\``)) fail(row, "v3/TRACE.md has no row that names it");

        const [module = "", ...rest] = row.export.split(".");
        const file = effect.fileOf(`effect/${module}`);
        if (file === undefined) {
            fail(row, `effect ${effect.version} has no module ${module}`);
            continue;
        }
        const tags = effect.tags(file);
        const name = rest.join(".");
        const tag = name === "" ? tags.module : tags.exports.get(name);
        if (tag === undefined) fail(row, `effect/${module} has no export ${name}`);
        else if ((tag === "untagged" && name !== "" ? tags.module : tag) === "stable") {
            fail(row, "it is tagged stable, so it needs no row: remove it");
        } else if (!seen.has(row.export)) {
            fail(row, "nothing uses it: remove the row");
        }
    }
    return violations;
};

/** The TypeScript sources of the repository: tracked files and new files that are not ignored. */
const sourceFiles = (root: string): Array<string> => {
    const listed = Bun.spawnSync(
        [
            "git",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            "*.ts",
            "*.tsx",
            "*.mts",
        ],
        { cwd: root },
    );
    if (listed.exitCode !== 0) throw new Error(listed.stderr.toString());
    return listed.stdout
        .toString()
        .split("\n")
        .filter(
            (file) => file.length > 0 && !file.endsWith(".d.ts") && existsSync(join(root, file)),
        );
};

if (import.meta.main) {
    const root = resolve(import.meta.dir, "..");
    const unstablePath = join(root, unstableList);
    const rows = existsSync(unstablePath) ? unstableRowsIn(readFileSync(unstablePath, "utf8")) : [];
    const checked = check(root, sourceFiles(root), rows);
    const listPath = join(root, exportList);
    if (process.argv.includes("--write")) {
        writeFileSync(listPath, writeList(checked.used, checked.version));
    }
    const listed = existsSync(listPath) ? listedIn(readFileSync(listPath, "utf8")) : [];
    const report = {
        ...checked,
        violations: [...checked.violations, ...compareList(listed, checked.used)],
    };
    for (const violation of report.violations) {
        console.error(
            `${violation.file}:${violation.line}  [${violation.rule}]  ${violation.message}`,
        );
    }
    if (process.argv.includes("--list")) {
        console.log(`Effect exports in use (${report.used.length}):`);
        for (const name of report.used) console.log(`  ${name}`);
    }
    console.log(
        `v3:imports  effect ${report.version}  ${report.files} files, ${report.effectFiles} import Effect, ${report.used.length} exports in use, the core entry loads ${report.coreLoads} Effect modules and none of the schema modules`,
    );
    if (report.violations.length > 0) {
        console.error(`v3:imports  ${report.violations.length} violation(s)`);
        process.exit(1);
    }
}
