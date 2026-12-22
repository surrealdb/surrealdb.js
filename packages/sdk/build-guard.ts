/**
 * The checks of `build.ts` that keep one copy of the 3.0 client (decision 4), as functions,
 * so that `packages/tests/surrealdb/unit/driver/build.test.ts` can show each refusing an entry that
 * breaks it.
 *
 * - An entry other than the core is bundled with the core left as an import of `./index.mjs`,
 *   and every module in its bundle must come from the entry's own directory.
 * - The declarations of such an entry must not declare again a class, constant, function,
 *   namespace or enum that the core's declarations declare, private keys included.
 */
import { resolve } from "node:path";
import { type OutputOptions, type RolldownBuild, rolldown } from "rolldown";
import ts from "typescript";

/** The name every other entry imports the core by. */
export const core = "@surrealdb/effect";
const effect = /^effect(\/|$)/;

/** The bundle of one entry, made in memory: what it holds from outside its directory, and its code. */
export const bundleEntry = async (
    input: string,
    ownDirectory: string,
    output: OutputOptions,
): Promise<{
    readonly bundle: RolldownBuild;
    readonly copied: ReadonlyArray<string>;
    readonly code: string;
}> => {
    const bundle = await rolldown({
        input,
        external: [effect],
        plugins: [
            {
                name: "core-stays-external",
                resolveId(source) {
                    return source === core ? { id: "./index.mjs", external: true } : null;
                },
            },
        ],
    });
    // The entry's own directory as an absolute path, so that a directory of the same name
    // elsewhere does not count as the entry's.
    const own = `${resolve(ownDirectory).replaceAll("\\", "/")}/`;
    const generated = await bundle.generate(output);
    const chunks = generated.output.flatMap((chunk) => (chunk.type === "chunk" ? [chunk] : []));
    const copied = chunks
        .flatMap((chunk) => chunk.moduleIds)
        .map((id) => id.replaceAll("\\", "/"))
        .filter((id) => !id.startsWith("\0") && !id.startsWith(own));
    return { bundle, copied, code: chunks.map((chunk) => chunk.code).join("\n") };
};

/** The name of a declaration as the bundler wrote it, without the `$1` it adds to tell two apart. */
const plain = (name: string): string => name.replace(/\$\d+$/, "");

/**
 * What a declaration is. A copy of one of the core's declarations is made by the same bundler from
 * the same source, so it is of the same kind: an entry's class of its own where the core has a
 * constant of the name, such as the facade's `AccessToken`, is not a copy.
 */
type Kind = "class" | "function" | "namespace" | "enum" | "constant";

/** A name a declaration file declares, and its kind: `undefined` where the file does not say. */
interface Declared {
    readonly name: string;
    readonly kind: Kind | undefined;
}

/** The kind of a top-level statement, if it declares one of these. */
const kindOf = (statement: ts.Statement): Kind | undefined => {
    if (ts.isClassDeclaration(statement)) return "class";
    if (ts.isFunctionDeclaration(statement)) return "function";
    if (ts.isModuleDeclaration(statement)) return "namespace";
    if (ts.isEnumDeclaration(statement)) return "enum";
    if (ts.isVariableStatement(statement)) return "constant";
    return undefined;
};

/** The innermost block of a namespace, through each level of a dotted name such as `A.B`. */
const blockOf = (namespace: ts.ModuleDeclaration): ts.ModuleBlock | undefined => {
    let body = namespace.body;
    while (body !== undefined && ts.isModuleDeclaration(body)) body = body.body;
    return body !== undefined && ts.isModuleBlock(body) ? body : undefined;
};

/**
 * True when a namespace holds types and nothing else: each statement in it is an interface, a
 * type alias, or an export list of names the file declares only as interfaces and type aliases.
 * Such a namespace has no value, so it is no second copy of anything. An empty one is not one.
 */
const holdsOnlyTypes = (namespace: ts.ModuleDeclaration, file: ts.SourceFile): boolean => {
    const block = blockOf(namespace);
    if (block === undefined || block.statements.length === 0) return false;
    return block.statements.every(
        (statement) =>
            isType(statement) ||
            (ts.isExportDeclaration(statement) &&
                statement.moduleSpecifier === undefined &&
                statement.exportClause !== undefined &&
                ts.isNamedExports(statement.exportClause) &&
                statement.exportClause.elements.every((element) =>
                    onlyTypes(file, (element.propertyName ?? element.name).text),
                )),
    );
};

/** True when a statement declares a type and nothing else. */
const isType = (statement: ts.Statement): boolean =>
    ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement);

/** True when the file declares `name` at its top level, and only as interfaces and type aliases. */
const onlyTypes = (file: ts.SourceFile, name: string): boolean => {
    const named = file.statements.filter(
        (statement) =>
            (isType(statement) || kindOf(statement) !== undefined) && declaresName(statement, name),
    );
    return named.length > 0 && named.every(isType);
};

/** True when a top-level statement declares `name`. */
const declaresName = (statement: ts.Statement, name: string): boolean => {
    if (ts.isVariableStatement(statement)) {
        return statement.declarationList.declarations.some(
            (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
        );
    }
    const named = statement as ts.Statement & { readonly name?: ts.Node }; // type assertion: every declaration but a variable statement has an optional `name`
    return named.name !== undefined && ts.isIdentifier(named.name) && named.name.text === name;
};

/**
 * Every class, constant, function, namespace and enum a declaration file declares at its top
 * level, whether it exports it directly, through `export { a as b }` or inside a namespace, with
 * its kind. A bundle of declarations holds only what its entry's exports reach, so each of these
 * is part of what the core is. A namespace of types alone is left out: it has no value.
 */
const declaredIn = (text: string, withAliases: boolean): ReadonlyArray<Declared> => {
    const file = ts.createSourceFile("entry.d.ts", text, ts.ScriptTarget.Latest, true);
    const declared: Array<Declared> = [];
    /** The kind of the top-level declaration an export list names, if the file has it. */
    const kindByName = (name: string): Kind | undefined => {
        const statement = file.statements.find(
            (candidate) => kindOf(candidate) !== undefined && declaresName(candidate, name),
        );
        return statement === undefined ? undefined : kindOf(statement);
    };
    const visit = (statements: ts.NodeArray<ts.Statement>): void => {
        for (const statement of statements) {
            if (ts.isModuleDeclaration(statement) && holdsOnlyTypes(statement, file)) continue;
            if (
                (ts.isClassDeclaration(statement) ||
                    ts.isFunctionDeclaration(statement) ||
                    ts.isModuleDeclaration(statement) ||
                    ts.isEnumDeclaration(statement)) &&
                statement.name !== undefined &&
                ts.isIdentifier(statement.name)
            ) {
                declared.push({ name: plain(statement.name.text), kind: kindOf(statement) });
            } else if (ts.isVariableStatement(statement)) {
                for (const declaration of statement.declarationList.declarations) {
                    if (ts.isIdentifier(declaration.name)) {
                        declared.push({ name: plain(declaration.name.text), kind: "constant" });
                    }
                }
            } else if (
                withAliases &&
                ts.isExportDeclaration(statement) &&
                statement.moduleSpecifier === undefined &&
                statement.exportClause !== undefined &&
                ts.isNamedExports(statement.exportClause)
            ) {
                // `export { Internal as Name }`: the name it is exported by is the core's too, of
                // the kind `Internal` is, or of any kind where the file does not declare it. A
                // type has no value, and is left out.
                for (const element of statement.exportClause.elements) {
                    const local = (element.propertyName ?? element.name).text;
                    if (onlyTypes(file, local)) continue;
                    declared.push({ name: plain(element.name.text), kind: kindByName(local) });
                }
            }
            // What a namespace declares inside is declared by the file as well, through each
            // level of a dotted name such as `namespace A.B`.
            if (ts.isModuleDeclaration(statement)) {
                const block = blockOf(statement);
                if (block !== undefined) visit(block.statements);
            }
        }
    };
    visit(file.statements);
    return declared;
};

/** What an entry's declarations declare again of what the core's declarations declare. */
export const repeatedDeclarations = (
    coreText: string,
    entryText: string,
): ReadonlyArray<string> => {
    // The core's names include what it exports under an alias. The entry's are what it declares:
    // a name it passes on from the core is the core's own, not a second copy. A copy is of the
    // kind the core's declaration is.
    const inCore = declaredIn(coreText, true);
    const repeats = (entry: Declared) =>
        inCore.some(
            (core) =>
                core.name === entry.name && (core.kind === undefined || core.kind === entry.kind),
        );
    return [
        ...new Set(
            declaredIn(entryText, false)
                .filter(repeats)
                .map((entry) => entry.name),
        ),
    ];
};

/** Compare the JavaScript entry names with the values consumers see in the
 * bundled declarations. Interfaces and type-only re-exports have no JS slot. */
export const exportDifferences = (
    entries: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<string> => {
    const program = ts.createProgram([...entries.keys()], {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        target: ts.ScriptTarget.ESNext,
        types: [],
    });
    const checker = program.getTypeChecker();
    const differences: string[] = [];
    for (const [path, names] of entries) {
        const file = program.getSourceFile(path);
        const module = file && checker.getSymbolAtLocation(file);
        if (!module) {
            differences.push(`${path}: missing declaration module`);
            continue;
        }
        const declared = new Set<string>();
        for (const symbol of checker.getExportsOfModule(module)) {
            if (symbol.declarations?.some(ts.isTypeOnlyExportDeclaration)) continue;
            const target =
                symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
            if (target.flags & ts.SymbolFlags.Value) declared.add(symbol.name);
        }
        const built = new Set(names);
        for (const name of declared) {
            if (!built.has(name)) differences.push(`${path}: no runtime export for ${name}`);
        }
        for (const name of built) {
            if (!declared.has(name)) differences.push(`${path}: no declaration for ${name}`);
        }
    }
    return differences.sort();
};
