/**
 * The same inputs as the pinned runner, independent of its report. The package exports only
 * its client, so like run.ts we use the runner installed by the workspace's frozen install.
 */
import { isVersionSupported } from "@surrealdb/effect";
import {
    loadScenarios,
    type Scenario,
} from "../../../../node_modules/@surrealdb/protocol/conformance/runner/run.ts";
import { type ConformanceTransport, expectedFailures } from "./expected.ts";

export interface RequiredCase {
    readonly scenario: string;
    readonly transport: ConformanceTransport;
    readonly skip: string | undefined;
}

/** The first unsupported operation is the reason the runner stops this scenario. */
function unsupported(op: string, name: string, transport: ConformanceTransport) {
    switch (op) {
        case "raw_rpc":
            return "raw RPC call: an SDK driver goes through the public surface";
        case "raw_http":
            return "raw HTTP request: an SDK driver goes through the public surface";
        case "list_sessions":
            return "list of the sessions on a connection";
        case "use":
            return name === "query-without-database-fails"
                ? "way to clear the namespace or database"
                : undefined;
        case "new_session":
        case "fork_session":
            return transport === "http" ? "second session over HTTP" : undefined;
        case "query_stream":
            if (transport === "http") return "streamed query over HTTP";
            return name === "stream-inside-a-transaction"
                ? "streamed query in a transaction from the driver"
                : undefined;
        default:
            return undefined;
    }
}

function skipFor(scenario: Scenario, transport: ConformanceTransport, version: string) {
    if (!scenario.transports.includes(transport)) return `not applicable over ${transport}`;
    if (scenario.since && !isVersionSupported(version, scenario.since)) {
        return `needs server ${scenario.since}, have surrealdb-${version}`;
    }
    for (const step of scenario.steps) {
        if (step.transports && !step.transports.includes(transport)) continue;
        const reason = unsupported(step.op, scenario.name, transport);
        if (reason) return `adapter does not support ${step.op} (surrealdb 3.0 has no ${reason})`;
    }
    return undefined;
}

export function requiredCases(
    version: string,
    transports: readonly ConformanceTransport[],
    filter?: RegExp,
): RequiredCase[] {
    const scenarios = loadScenarios();
    for (const name of Object.keys(expectedFailures)) {
        if (!scenarios.some((scenario) => scenario.name === name)) {
            throw new Error(`Listed failure ${name} is missing from the pinned runner`);
        }
    }
    return scenarios
        .filter(({ name }) => !filter || filter.test(name))
        .flatMap((scenario) =>
            transports.map((transport) => ({
                scenario: scenario.name,
                transport,
                skip: skipFor(scenario, transport, version),
            })),
        );
}
