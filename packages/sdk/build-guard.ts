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
 * Every class, constant, function, namespace and enum a declaration file declares at its top
 * level, whether it exports it directly, through `export { a as b }` or inside a namespace. A
 * bundle of declarations holds only what its entry's exports reach, so each of these is part of
 * what the core is.
 */
const declaredIn = (text: string, withAliases: boolean): ReadonlyArray<string> => {
    const file = ts.createSourceFile("entry.d.ts", text, ts.ScriptTarget.Latest, true);
    const names: Array<string> = [];
    const visit = (statements: ts.NodeArray<ts.Statement>): void => {
        for (const statement of statements) {
            if (
                (ts.isClassDeclaration(statement) ||
                    ts.isFunctionDeclaration(statement) ||
                    ts.isModuleDeclaration(statement) ||
                    ts.isEnumDeclaration(statement)) &&
                statement.name !== undefined &&
                ts.isIdentifier(statement.name)
            ) {
                names.push(plain(statement.name.text));
            } else if (ts.isVariableStatement(statement)) {
                for (const declaration of statement.declarationList.declarations) {
                    if (ts.isIdentifier(declaration.name)) names.push(plain(declaration.name.text));
                }
            } else if (
                withAliases &&
                ts.isExportDeclaration(statement) &&
                statement.moduleSpecifier === undefined &&
                statement.exportClause !== undefined &&
                ts.isNamedExports(statement.exportClause)
            ) {
                // `export { Internal as Name }`: the name it is exported by is the core's too.
                for (const element of statement.exportClause.elements) {
                    names.push(plain(element.name.text));
                }
            }
            // What a namespace declares inside is declared by the file as well, through each
            // level of a dotted name such as `namespace A.B`.
            if (ts.isModuleDeclaration(statement)) {
                let body = statement.body;
                while (body !== undefined && ts.isModuleDeclaration(body)) body = body.body;
                if (body !== undefined && ts.isModuleBlock(body)) visit(body.statements);
            }
        }
    };
    visit(file.statements);
    return names;
};

/** What an entry's declarations declare again of what the core's declarations declare. */
export const repeatedDeclarations = (
    coreText: string,
    entryText: string,
): ReadonlyArray<string> => {
    // The core's names include what it exports under an alias. The entry's are what it declares:
    // a name it passes on from the core is the core's own, not a second copy.
    const inCore = new Set(declaredIn(coreText, true));
    return [...new Set(declaredIn(entryText, false).filter((name) => inCore.has(name)))];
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
