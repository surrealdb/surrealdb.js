import { parse } from "semver";

/**
 * The npm dist-tag a version is published under. A release goes to `latest`, or to the channel
 * asked for. A prerelease never goes to `latest`, so that installing the package by its name keeps
 * giving the last release: it goes to the channel asked for, or else to its first prerelease
 * identifier (`3.0.0-alpha.15` to `alpha`, `3.0.0-rc.1` to `rc`). A prerelease whose first
 * identifier is a number has no such name, and needs a channel. Throws on a version that is not
 * semver, on `latest` for a prerelease, and on a numbered prerelease without a channel.
 */
export function channelOf(version: string, requested?: string): string {
    const parsed = parse(version);
    if (parsed === null) throw new Error(`${version} is not a semver version`);
    const [identifier] = parsed.prerelease;
    if (identifier === undefined) return requested ?? "latest";
    if (requested === "latest") {
        throw new Error(`${version} is a prerelease, so it is not published as latest`);
    }
    if (requested !== undefined) return requested;
    if (typeof identifier !== "string") {
        throw new Error(`${version} has no prerelease name to publish under; pass --channel`);
    }
    return identifier;
}

/** The file `bun pm pack` writes for a package: `@scope/name` becomes `scope-name`. */
export function tarballOf(name: string, version: string): string {
    return `${name.replace(/^@/, "").replaceAll("/", "-")}-${version}.tgz`;
}

/**
 * The dependency ranges of a packed manifest that still use the `workspace:` protocol, as
 * `field name range`. The registry cannot resolve one, so a package that has any is not published.
 * `bun pm pack` replaces each with the version of the workspace's package.
 */
export function workspaceRanges(manifest: Readonly<Record<string, unknown>>): string[] {
    const found: string[] = [];
    for (const field of [
        "dependencies",
        "peerDependencies",
        "optionalDependencies",
        "devDependencies",
    ]) {
        const list = manifest[field];
        if (typeof list !== "object" || list === null) continue;
        for (const [name, range] of Object.entries(list)) {
            if (typeof range === "string" && range.startsWith("workspace:")) {
                found.push(`${field} ${name} ${range}`);
            }
        }
    }
    return found;
}
