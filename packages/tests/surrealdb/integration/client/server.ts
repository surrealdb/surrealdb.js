/**
 * A SurrealDB server for the client's integration tests: the local `surreal` binary, in memory,
 * on a free port, with a root user. The tests that need it are under `integration/`, which
 * `bun run v3:unit`, which needs no server, does not run, and `bun run v3:integration` does.
 */
import { type Subprocess, sleep, spawn } from "bun";
import getPort from "get-port";
import { serverStartLimit } from "../limits.ts";

export interface Server {
    readonly port: number;
    readonly version: string;
    readonly stop: () => Promise<void>;
    /** Stops the server's process answering, as a server that hangs, until `resume`. */
    readonly pause: () => void;
    readonly resume: () => void;
}

const executable = import.meta.env.SURREAL_EXECUTABLE_PATH ?? "surreal";

/** Starts a server, with `args` added to its command, and waits until its health endpoint answers. */
export const start = async (args: ReadonlyArray<string> = []): Promise<Server> => {
    const port = await getPort();
    const versionText = await new Response(spawn([executable, "version"]).stdout).text();
    const process: Subprocess = spawn(
        [
            executable,
            "start",
            "memory",
            "--bind",
            `127.0.0.1:${port}`,
            "--user",
            "root",
            "--pass",
            "root",
            ...args,
        ],
        { stdout: "ignore", stderr: "ignore" },
    );
    const started = Date.now();
    for (;;) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/health`);
            if (response.ok) break;
        } catch {
            // Not listening yet.
        }
        if (Date.now() - started > serverStartLimit) {
            process.kill();
            throw new Error(
                `the server did not answer its health check within ${serverStartLimit / 1000} seconds`,
            );
        }
        await sleep(100);
    }
    return {
        port,
        version: versionText.trim(),
        stop: async () => {
            // A paused process ends only once it runs again.
            process.kill("SIGCONT");
            process.kill();
            await process.exited;
        },
        pause: () => process.kill("SIGSTOP"),
        resume: () => process.kill("SIGCONT"),
    };
};
