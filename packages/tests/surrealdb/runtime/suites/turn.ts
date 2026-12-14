/** A new task even while a test is observing the timer APIs. */
export const nextTurn = () =>
    new Promise<void>((resolve) => {
        if (typeof setImmediate === "function") {
            setImmediate(resolve);
            return;
        }
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => {
            port1.close();
            port2.close();
            resolve();
        };
        port2.postMessage(null);
    });
