/** The Linux HTTP/2 test fixture. Only the temporary Chromium profile trusts
 * its local certificate. The normal trust store and SDK options do not change. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";

function checked(command: string, args: string[]) {
    const child = spawnSync(command, args, {
        stdio: "pipe",
        timeout: 15_000,
        killSignal: "SIGKILL",
    });
    if (child.status !== 0)
        throw new Error(`${command}: ${child.error?.message ?? child.stderr.toString()}`);
}

/** A stopped browser or relay must exit before the profile can be removed. */
export async function stopChild(child: Pick<Subprocess, "kill" | "exited">) {
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    try {
        child.kill();
        await child.exited;
    } finally {
        clearTimeout(force);
    }
}

/** The relay prints one newline-terminated port. A pipe read can split it anywhere. */
async function ready(stdout: ReadableStream<Uint8Array>) {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let line = "";
    try {
        while (!line.endsWith("\n") && line.length < 6) {
            const next = await reader.read();
            if (next.done) break;
            line += decoder.decode(next.value);
        }
    } finally {
        reader.releaseLock();
    }
    const port = Number(line);
    if (!/^\d{1,5}\n$/.test(line) || port <= 0 || port > 65535)
        throw new Error("HTTP/2 fixture failed to bind");
    return port;
}

export async function uploadRelay(out: string, upstream: string, page: string) {
    const home = mkdtempSync(join(out, "tls-"));
    checked("openssl", [
        "req",
        "-newkey",
        "rsa:2048",
        "-x509",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        join(home, "key.pem"),
        "-out",
        join(home, "cert.pem"),
    ]);
    // Chromium reads NSS in the XDG data directory or its older ~/.pki location.
    const data = join(home, ".local/share");
    for (const db of [join(home, ".pki/nssdb"), join(data, "pki/nssdb")]) {
        mkdirSync(db, { recursive: true });
        checked("certutil", ["-N", "--empty-password", "-d", `sql:${db}`]);
        checked("certutil", [
            "-A",
            "-d",
            `sql:${db}`,
            "-n",
            "test-server",
            "-t",
            "C,,",
            "-i",
            join(home, "cert.pem"),
        ]);
    }
    const child = Bun.spawn(
        ["node", join(import.meta.dir, "v3-upload-relay.ts"), home, upstream, page],
        { stdout: "pipe", stderr: "inherit" },
    );
    const stop = () => stopChild(child);
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(
        () => deadline.reject(new Error("HTTP/2 fixture did not start")),
        15_000,
    );
    try {
        const port = await Promise.race([ready(child.stdout), deadline.promise]);
        return {
            port,
            stop,
            exited: child.exited,
            env: { HOME: home, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(home, ".config") },
        };
    } catch (error) {
        await stop();
        throw error;
    } finally {
        clearTimeout(timer);
    }
}
