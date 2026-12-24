/** An opt-in, loopback-only HTTP/2 front end for the test server's HTTP/1.1 import.
 * Run by Node from v3-runtime-chromium-suites.ts. Never follows redirects or buffers the upload. */
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createSecureServer } from "node:http2";
import { join } from "node:path";

const [folder, upstream, page] = process.argv.slice(2);
if (!folder || !upstream || !/^http:\/\/127\.0\.0\.1:\d+$/.test(upstream) || !page) {
    throw new Error("Expected a temporary certificate and two local origins");
}

const relay = createSecureServer({
    cert: readFileSync(join(folder, "cert.pem")),
    key: readFileSync(join(folder, "key.pem")),
});
relay.on("stream", (stream, headers) => {
    const method = headers[":method"];
    if (
        headers.origin !== page ||
        headers[":path"] !== "/import" ||
        (method !== "OPTIONS" && method !== "POST")
    ) {
        stream.respond({ ":status": 403 });
        stream.end();
        return;
    }
    const forwarded = Object.fromEntries(
        Object.entries(headers).filter(([key]) => !key.startsWith(":")),
    );
    const call = request(
        new URL("/import", upstream),
        { method, headers: forwarded },
        (response) => {
            if (stream.destroyed) {
                response.destroy();
                return;
            }
            const clean = Object.fromEntries(
                Object.entries(response.headers).filter(
                    ([key]) =>
                        ![
                            "connection",
                            "keep-alive",
                            "transfer-encoding",
                            "upgrade",
                            "proxy-connection",
                        ].includes(key),
                ),
            );
            stream.respond({ ...clean, ":status": response.statusCode ?? 502 });
            response.on("error", () => stream.close());
            response.pipe(stream);
        },
    );
    stream.on("aborted", () => call.destroy());
    stream.on("error", () => call.destroy());
    call.on("error", () => stream.close());
    stream.pipe(call);
});
relay.listen(0, "127.0.0.1", () => {
    const address = relay.address();
    if (!address || typeof address === "string") throw new Error("Expected loopback TCP port");
    console.log(address.port);
});
