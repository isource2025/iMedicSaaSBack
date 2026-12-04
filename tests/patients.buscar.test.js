/**
 * Búsqueda por DNI en /patients/search: sin LIKE en nombre ni EXISTS correlacionado en la primera pasada.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);
const consultas = [];

function respuesta(sql) {
	if (/sys\.indexes|INFORMATION_SCHEMA\.COLUMNS|ALTER TABLE impacientes/.test(sql)) return [];
	if (/FROM impacientes p\s+LEFT JOIN imClientes/.test(sql) && /WHERE/.test(sql)) return [];
	if (/INNER JOIN dbo\.imVisita/.test(sql)) return [{ IDPaciente: 9, NumeroDocumento: 30111222, ApellidoyNombre: 'PACIENTE TEST' }];
	return [];
}

const rutaDb = require.resolve(src('models/db.js'));
require.cache[rutaDb] = {
	id: rutaDb,
	filename: rutaDb,
	loaded: true,
	exports: {
		executeQuery: async (sql) => {
			consultas.push(String(sql));
			return respuesta(sql);
		},
	},
};
const cachePath = require.resolve(src('context/tenantCache.js'));
require.cache[cachePath] = {
	id: cachePath,
	filename: cachePath,
	loaded: true,
	exports: { createTenantOnce: (fn) => fn },
};

const { buscarPacientes } = require(src('services/patients.service.js'));

test('DNI numérico: igualdad indexada y visita solo si no hubo coincidencia', async () => {
	consultas.length = 0;
	await buscarPacientes('30111222', 'http://local');
	const principal = consultas.find(
		(s) => /FROM impacientes p/.test(s) && /WHERE/.test(s) && !/INNER JOIN dbo\.imVisita/.test(s),
	);
	assert.ok(principal, 'falta consulta principal');
	assert.doesNotMatch(principal, /ApellidoyNombre LIKE/);
	assert.doesNotMatch(principal, /EXISTS \(SELECT 1 FROM dbo\.imVisita/);
	assert.match(principal, /p\.NumeroDocumento = @p0/);
	const visita = consultas.find((s) => /INNER JOIN dbo\.imVisita/.test(s));
	assert.ok(visita, 'sin coincidencia debe buscar por número de visita');
});