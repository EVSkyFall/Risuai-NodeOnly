// Test-only, loaded into the server via NODE_OPTIONS=--require and spawned
// with an IPC channel. Windows has no way to send another process SIGHUP:
// child.kill('SIGHUP') ends it at once without running its listeners. A test
// there sends { signal: 'SIGHUP' } over the channel instead, and this emits it
// in the server, which runs the same listeners a real signal runs.
if (typeof process.send === 'function') {
    process.on('message', (message) => {
        if (message && typeof message.signal === 'string') process.emit(message.signal, message.signal);
    });
    // The channel must not keep the server alive by itself.
    process.channel?.unref?.();
}
