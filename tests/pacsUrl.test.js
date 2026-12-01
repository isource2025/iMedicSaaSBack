/**
 * Una clínica sin PACS es falta de configuración, no una caída: 404 con código,
 * para que el front muestre "no tiene PACS" y el detector de bugs no lo cuente como 502.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

test('sin PacsUrl ni PACS_BRIDGE_URL: error 404 con código PACS_URL_MISSING', async () => {
	const previo = process.env.PACS_BRIDGE_URL;
	delete process.env.PACS_BRIDGE_URL;
	try {
		const { resolvePacsUrl } = require(path.join(__dirname, '..', 'src', 'utils', 'pacsUrl.js'));
		await assert.rejects(resolvePacsUrl(0), (e) => e.code === 'PACS_URL_MISSING' && e.status === 404);
	} finally {
		if (previo !== undefined) process.env.PACS_BRIDGE_URL = previo;
	}
});
