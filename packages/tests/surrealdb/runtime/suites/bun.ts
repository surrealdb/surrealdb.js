/**
 * The part of Bun's own API that the test harness takes, written on Node's, so that the suites run
 * under Node 22.19 unchanged (`bun run v3:runtime:node:suites`): starting and stopping a process,
 * waiting, showing a value, finding an executable and reading a file. The config aliases the
 * module `bun` to this one, and `setup.ts` sets it as the global `Bun`. What it does not give, a
 * test file that needs it is left out of the Node run by name, with its reason, in `config.ts`.
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { accessSync, constants, existsSync, globSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Readable } from "node:stream";
import { inspect as nodeInspect } from "node:util";
import { parse as parseYaml } from "yaml";

type Io = "ignore" | "pipe" | "inherit";

interface SpawnOptions {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly stdin?: Io | Uint8Array;
    readonly stdout?: Io;
    readonly stderr?: Io;
}

/** A started process, with the members of Bun's `Subprocess` that the suites read. */
export interface Subprocess {
    readonly pid: number;
    readonly exited: Promise<number>;
    readonly exitCode: number | null;
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
    kill(signal?: NodeJS.Signals | number): void;
}

const ioOf = (io: Io | Uint8Array | undefined): Io =>
    io === undefined || io instanceof Uint8Array ? "ignore" : io;

const empty = (): ReadableStream<Uint8Array> =>
    new ReadableStream({ start: (controller) => controller.close() });

// type assertion: Node types `Readable.toWeb` as its own stream of `any`; a child's pipe gives
// bytes, read by the suites as the web's `ReadableStream`, as Bun types its `Subprocess`.
const toWeb = (stream: Readable | null): ReadableStream<Uint8Array> =>
    stream === null ? empty() : (Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>);

const commandOf = (command: ReadonlyArray<string> | { readonly cmd: ReadonlyArray<string> }) =>
    "cmd" in command ? command.cmd : command;

export const spawn = (
    command: ReadonlyArray<string> | ({ readonly cmd: ReadonlyArray<string> } & SpawnOptions),
    options: SpawnOptions = "cmd" in command ? command : {},
): Subprocess => {
    const [file = "", ...args] = commandOf(command);
    const child = nodeSpawn(file, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: [ioOf(options.stdin), options.stdout ?? "pipe", options.stderr ?? "inherit"],
    });
    let exitCode: number | null = null;
    const exited = new Promise<number>((resolve) => {
        child.once("exit", (code, signal) => {
            exitCode = code ?? (signal === null ? 1 : 128);
            resolve(exitCode);
        });
        child.once("error", () => {
            exitCode = 1;
            resolve(1);
        });
    });
    return {
        pid: child.pid ?? -1,
        exited,
        get exitCode() {
            return exitCode;
        },
        stdout: toWeb(child.stdout),
        stderr: toWeb(child.stderr),
        kill: (signal) => {
            child.kill(signal);
        },
    };
};

export const spawnSync = (
    command: ReadonlyArray<string> | ({ readonly cmd: ReadonlyArray<string> } & SpawnOptions),
    options: SpawnOptions = "cmd" in command ? command : {},
) => {
    const [file = "", ...args] = commandOf(command);
    const run = nodeSpawnSync(file, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        // Bytes given as `stdin` are written to the process's input, as Bun writes them.
        ...(options.stdin instanceof Uint8Array ? { input: options.stdin } : {}),
        stdio: [options.stdin instanceof Uint8Array ? "pipe" : ioOf(options.stdin), "pipe", "pipe"],
        maxBuffer: 1 << 28,
    });
    const exitCode = run.status ?? 1;
    return {
        stdout: run.stdout ?? Buffer.alloc(0),
        stderr: run.stderr ?? Buffer.alloc(0),
        exitCode,
        success: exitCode === 0,
    };
};

export const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

export const inspect = (value: unknown): string => nodeInspect(value, { depth: 8 });

export const which = (name: string): string | null => {
    for (const folder of (process.env.PATH ?? "").split(delimiter)) {
        const candidate = join(folder, name);
        try {
            accessSync(candidate, constants.X_OK);
            if (statSync(candidate).isFile()) return candidate;
        } catch {
            // Not in this folder.
        }
    }
    return null;
};

export const file = (path: string) => ({
    exists: async () => existsSync(path),
    text: async () => readFileSync(path, "utf8"),
    json: async (): Promise<unknown> => JSON.parse(readFileSync(path, "utf8")),
    arrayBuffer: async () => {
        const bytes = readFileSync(path);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    get size() {
        return statSync(path).size;
    },
});

/** Bun's `Glob`, for its `scanSync`: the files a pattern matches, relative to a folder. */
export class Glob {
    readonly #pattern: string;
    constructor(pattern: string) {
        this.#pattern = pattern;
    }
    scanSync(options: string | { readonly cwd?: string } = {}): IterableIterator<string> {
        const cwd = typeof options === "string" ? options : (options.cwd ?? process.cwd());
        return globSync(this.#pattern, { cwd }).values();
    }
}

/** A value written into a command of `$`, quoted for `sh` as one word. */
const quoted = (value: unknown): string => `'${String(value).replaceAll("'", "'\\''")}'`;

/**
 * Bun's shell, `$`, as far as the suites use it: a command, its values each quoted as one word,
 * run by `sh`, awaited, with `quiet` and `nothrow`. Output is not shown, and the exit code is
 * given; unlike Bun's, a failing command never rejects, so `nothrow` changes nothing.
 */
/** What `$` gives: the run, awaited for its exit code, and the two options the suites use. */
export interface Shell extends Promise<{ readonly exitCode: number }> {
    quiet(): Shell;
    nothrow(): Shell;
}

export const $ = (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>): Shell => {
    const command = strings.reduce(
        (text, part, index) => text + part + (index < values.length ? quoted(values[index]) : ""),
        "",
    );
    const ran = new Promise<{ readonly exitCode: number }>((resolve) => {
        const child = nodeSpawn("sh", ["-c", command], { stdio: "ignore" });
        child.once("exit", (code) => resolve({ exitCode: code ?? 1 }));
        child.once("error", () => resolve({ exitCode: 1 }));
    });
    const shell: Shell = Object.assign(ran, { quiet: () => shell, nothrow: () => shell });
    return shell;
};

/** Bun's `YAML`, for its `parse`, by the `yaml` package the tests already depend on. */
export const YAML = { parse: (text: string): unknown => parseYaml(text) };

export const env = process.env;
export const argv = process.argv;

export default { spawn, spawnSync, sleep, inspect, which, file, Glob, YAML, $, env, argv };
