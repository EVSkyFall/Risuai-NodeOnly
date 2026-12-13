// Test-only clock control, loaded into the server via NODE_OPTIONS=--require.
// Stops the server's clock at boot, so snapshots taken one after another
// always fall in the same 100 ms key step, as two snapshots inside one fast
// backup import do.
const frozen = Date.now();
Date.now = () => frozen;
