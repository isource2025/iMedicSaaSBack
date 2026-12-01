/**
 * Conteo de internados sin cama: consulta y cache en memoria por tenant.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);

let consultas = 0;

const dbPath = require.resolve(src('models/db.js'));
require.cache[dbPath] = {
	id: dbPath,
	filename: dbPath,
	loaded: true,
	exports: {
		executeQuery: async (sql) => {
			consultas += 1;
			assert.match(String(sql), /visitas_con_cama/i, 'usa CTE de camas ocupadas');
			assert.match(String(sql), /ISNULL\(TRY_CAST\(v\.FECHAEGRESO AS int\), 0\) = 0/);
			return [{ total: 3 }];
		},
		getRequestPool: async () => {
			throw new Error('no debería usarse');
		},
		sql: {},
	},
};

const tenantPath = require.resolve(src('context/tenantCache.js'));
require.cache[tenantPath] = {
	id: tenantPath,
	filename: tenantPath,
	loaded: true,
	exports: { tenantCacheKey: () => '42' },
};

const svc = require(src('services/visitaMovimientos.service.js'));

test.beforeEach(() => {
	consultas = 0;
	svc.invalidarConteoInternadosSinCama?.();
});

test('contarPacientesInternadosSinCama devuelve el total de SQL', async () => {
	const n = await svc.contarPacientesInternadosSinCama();
	assert.equal(n, 3);
	assert.equal(consultas, 1);
});

test('segunda llamada usa cache sin volver a ejecutar SQL', async () => {
	await svc.contarPacientesInternadosSinCama();
	await svc.contarPacientesInternadosSinCama();
	assert.equal(consultas, 1);
});

test('invalidarConteoInternadosSinCama fuerza nueva consulta', async () => {
	await svc.contarPacientesInternadosSinCama();
	svc.invalidarConteoInternadosSinCama();
	await svc.contarPacientesInternadosSinCama();
	assert.equal(consultas, 2);
});