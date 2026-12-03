// Fixture subprocess timeout. A loaded host can make one embedded `bd` call take several seconds,
// so the default is generous; raise ORCH_TEST_TIMEOUT_MS further on a very slow machine.
export const commandTimeout = Number(process.env['ORCH_TEST_TIMEOUT_MS']) || 180_000;
