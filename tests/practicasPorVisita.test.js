/**
 * Procedimientos de una visita: la descripción de catálogo se resuelve una vez por
 * código distinto, no por fila facturada (con cientos de filas pasaba los 120 s).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);
const consultas = [];

function respuesta(sql) {
	if (/INFORMATION_SCHEMA\.COLUMNS/.test(sql)) return [{ COLUMN_NAME: 'Practica' }, { COLUMN_NAME: 'Descripcion' }];
	if (/FROM dbo\.imTurnos/.test(sql)) return [];
	if (/FROM dbo\.imPedidosEstudios/.test(sql)) return [];
	if (/COL_LENGTH/.test(sql)) return [{ ok: 0 }];
	if (/SELECT DISTINCT g\.Practica/.test(sql)) return [{ Practica: '420101 ', Descripcion: 'ECOGRAFIA ABDOMINAL' }, { Practica: '999', Descripcion: null }];
	if (/FROM dbo\.imFacPracticas fp/.test(sql)) {
		const fila = (valor, practica, desc) => ({ Valor: valor, NumeroVisita: 3771, Practica: practica, DescPractica: desc, FechaPractica: null });
		return [fila(1, '420101', null), fila(2, '420101', 'otro texto'), fila(3, '999', ' Curación '), fila(4, '777', '')];
	}
	if (/FROM dbo\.imFacProfesionales/.test(sql)) return [];
	return [];
}

const rutaDb = require.resolve(src('models/db.js'));
require.cache[rutaDb] = {
	id: rutaDb,
	filename: rutaDb,
	loaded: true,
	exports: {
		executeQuery: async (sql) => {
			consultas.push(sql);
			return respuesta(sql);
		},
	},
};

const { obtenerPracticasPorVisita } = require(src('services/admissionSearch.service.js'));

test('una sola resolución por código y la misma prioridad: catálogo, texto de la fila, código', async () => {
	const filas = await obtenerPracticasPorVisita(3771);
	assert.deepEqual(
		filas.map((f) => f.PracticaDescripcion),
		['ECOGRAFIA ABDOMINAL', 'ECOGRAFIA ABDOMINAL', 'Curación', '777'],
	);
	const principal = consultas.find((s) => /FROM dbo\.imFacPracticas fp\s/.test(s) && !/DISTINCT/.test(s));
	assert.ok(principal, 'falta la consulta de filas');
	assert.doesNotMatch(principal, /imPracticasXConvenios|VUnionModuladasNomenclador/);
	const catalogo = consultas.filter((s) => /VUnionModuladasNomenclador n/.test(s));
	assert.equal(catalogo.length, 1);
	assert.match(catalogo[0], /SELECT DISTINCT g\.Practica, g\.NumeroVisita/);
});
