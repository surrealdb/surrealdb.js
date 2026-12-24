/**
 * Bytes as a socket's `send` and a `fetch` body take them: an `ArrayBuffer` of their own.
 *
 * Written so that it means the same under every compiler the declarations are built with: no
 * typed array whose type depends on the version of TypeScript's library appears here.
 */

/**
 * The bytes as an `ArrayBuffer` of their own: the buffer itself when the view covers all of it,
 * and a copy of the viewed part otherwise, a shared buffer's included.
 */
export const exactBuffer = (bytes: Uint8Array): ArrayBuffer => {
    const buffer = bytes.buffer;
    if (
        buffer instanceof ArrayBuffer &&
        bytes.byteOffset === 0 &&
        bytes.byteLength === buffer.byteLength
    ) {
        return buffer;
    }
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    return copy;
};
