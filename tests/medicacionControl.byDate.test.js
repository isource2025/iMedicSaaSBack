const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);

let executeQueryCalls = 0;
const dbPath = require.resolve(src('models/db.js'));
require.cache[dbPath] = {
	id: dbPath,
	filename: dbPath,
	loaded: true,
	exports: {
		executeQuery: async (consulta) => {
			executeQueryCalls += 1;
			assert.match(consulta, /imInterCtrlMedicamento/);
			assert.doesNotMatch(consulta, /TOP 10/);
			return [];
		},
		getRequestPool: async () => ({}),
		sql: {},
	},
};

const dateUtilsPath = require.resolve(src('utils/dateUtils.js'));
const realDateUtils = require(dateUtilsPath);
require.cache[dateUtilsPath] = {
	id: dateUtilsPath,
	filename: dateUtilsPath,
	loaded: true,
	exports: {
		...realDateUtils,
		filtroPeriodoClarion: () => ({ sql: '1=1', params: [] }),
	},
};

const { normalizarFilas } = require(src('utils/codigoSector.js'));
require.cache[require.resolve(src('utils/codigoSector.js'))] = {
	...require.cache[require.resolve(src('utils/codigoSector.js'))],
	exports: { normalizarFilas: (rows) => rows },
};

const svc = require(src('services/medicacionControl.service.js'));

test('obtenerMedicacionPorVisitaYFecha ejecuta una sola consulta (sin query DEBUG)', async () => {
	executeQueryCalls = 0;
	const rows = await svc.obtenerMedicacionPorVisitaYFecha(458887, '2026-12-01', undefined);
	assert.equal(executeQueryCalls, 1);
	assert.deepEqual(rows, []);
});