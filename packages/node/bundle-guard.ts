/**
 * The check of `build.ts`, here and in `packages/wasm`, that keeps one copy of the value classes
 * and the codec at run time (decision 4): an engine's bundle holds no module of
 * `@surrealdb/sqon`. The engines take the codec from `surrealdb`, which builds sqon in and stays
 * external, so a value an engine decodes is an instance of the class `surrealdb` exports, with
 * its prototype, and not of a copy that answers `instanceof` only by the brand every copy carries.
 *
 * A function, so that `packages/tests/surrealdb/unit/engines/bundle-guard.test.ts` can show it
 * refusing a bundle that copies sqon. The bundle is made in memory and checked before anything
 * is written.
 */
import { type InputOptions, type OutputOptions, type RolldownBuild, rolldown } from "rolldown";

/** Whether a module of a bundle is a module of `@surrealdb/sqon`, its source or its build. */
export const isSqonModule = (id: string): boolean => {
    const path = id.replaceAll("\\", "/");
    return path.includes("/packages/sqon/") || path.includes("/node_modules/@surrealdb/sqon/");
};

/** The bundle of one engine entry, made in memory, and the modules of sqon it holds. */
export const engineBundle = async (
    input: string,
    external: NonNullable<InputOptions["external"]>,
    output: OutputOptions,
): Promise<{ readonly bundle: RolldownBuild; readonly copied: ReadonlyArray<string> }> => {
    const bundle = await rolldown({ input, external });
    const generated = await bundle.generate(output);
    const copied = generated.output
        .flatMap((chunk) => (chunk.type === "chunk" ? chunk.moduleIds : []))
        .filter(isSqonModule);
    return { bundle, copied };
};

/** Writes the bundle of one engine entry, or ends the build if it holds a module of sqon. */
export const writeEngineBundle = async (
    input: string,
    external: NonNullable<InputOptions["external"]>,
    output: OutputOptions,
): Promise<void> => {
    const { bundle, copied } = await engineBundle(input, external, output);
    if (copied.length > 0) {
        console.error(
            `The bundle of ${input} copies @surrealdb/sqon. Import it from "@surrealdb/effect" instead:\n  ${copied.join("\n  ")}`,
        );
        process.exit(1);
    }
    await bundle.write(output);
};
