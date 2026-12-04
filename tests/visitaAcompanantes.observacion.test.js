/**
 * Guardar observación de visita: UPDATE sin OUTPUT (imVisita tiene triggers).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);

const consultas = [];
let visitaExiste = true;

const dbPath = require.resolve(src('models/db.js'));
const servicePath = require.resolve(src('services/visitaAcompanantes.service.js'));
delete require.cache[servicePath];

require.cache[dbPath] = {
	id: dbPath,
	filename: dbPath,
	loaded: true,
	exports: {
		executeQuery: async (sql, params = []) => {
			consultas.push({ sql: String(sql), params });
			if (/SELECT TOP 1 NUMEROVISITA FROM dbo\.imVisita/.test(sql)) {
				return visitaExiste ? [{ NUMEROVISITA: params[0].value }] : [];
			}
			return [];
		},
	},
};

const service = require(servicePath);

test.beforeEach(() => {
	consultas.length = 0;
	visitaExiste = true;
});

test('guardarObservacion no usa OUTPUT en imVisita', async () => {
	const data = await service.guardarObservacion(42, '  nota test  ');
	assert.equal(data.observaciones, 'nota test');
	const upd = consultas.find((c) => /UPDATE dbo\.imVisita SET OBSERVACIONES/.test(c.sql));
	assert.ok(upd, 'ejecuta UPDATE');
	assert.ok(!/\bOUTPUT\b/i.test(upd.sql), 'sin cláusula OUTPUT');
});

test('guardarObservacion 404 si la visita no existe', async () => {
	visitaExiste = false;
	await assert.rejects(() => service.guardarObservacion(99, 'x'), (err) => {
		assert.equal(err.statusCode, 404);
		return true;
	});
	const upd = consultas.find((c) => /UPDATE dbo\.imVisita/.test(c.sql));
	assert.equal(upd, undefined);
});