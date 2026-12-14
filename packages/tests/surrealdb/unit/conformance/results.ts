import type { ReportedResult } from "../../conformance/verdict.ts";

export const required = (scenario: string, transport: "ws" | "http", skip?: string) => ({
    scenario,
    transport,
    skip,
});
export const pass = (scenario: string, transport: "ws" | "http"): ReportedResult => ({
    scenario,
    transport,
    outcome: { status: "pass" },
});

export const listed = {
    known: {
        transports: ["ws"],
        reason: "not built",
        owed: "PARITY `X`",
        step: 2,
        op: "query",
        message: "result: expected 1, got 2",
    },
} as const;
