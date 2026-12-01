const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);

const {
	sqlClaseConCamaIn,
	valoresClaseConCama,
	clearValoresClaseConCamaCache,
} = require(src('utils/clasePacienteUbicacion.js'));

test('sqlClaseConCamaIn arma IN con I/H y clases de hospital de día', () => {
	const sql = sqlClaseConCamaIn('v.ClasePaciente', ['I', 'H', 'X']);
	assert.match(sql, /IN \('I', 'H', 'X'\)/);
	assert.doesNotMatch(sql, /EXISTS/i);
});

test('valoresClaseConCama une imClasePaciente con I y H fijos', async () => {
	clearValoresClaseConCamaCache();
	const calls = [];
	const executeQuery = async (sql) => {
		calls.push(String(sql));
		return [{ Valor: 'hd' }];
	};
	const vals = await valoresClaseConCama(executeQuery);
	assert.deepEqual(vals.sort(), ['H', 'HD', 'I']);
	assert.equal(calls.length, 1);
	assert.match(calls[0], /imClasePaciente/i);
	// cache: segundo llamado no vuelve a consultar catálogo
	await valoresClaseConCama(executeQuery);
	assert.equal(calls.length, 1);
	clearValoresClaseConCamaCache();
});

test('contarPacientesInternadosSinCama no usa EXISTS por fila en ClasePaciente', async () => {
	clearValoresClaseConCamaCache();
	const queries = [];
	const tenantPath = require.resolve(src('context/tenantContext.js'));
	const dbPath = require.resolve(src('models/db.js'));
	const svcPath = require.resolve(src('services/visitaMovimientos.service.js'));

	const stub = (p, exports) => {
		require.cache[p] = { id: p, filename: p, loaded: true, exports };
	};
	stub(tenantPath, { getTenantId: () => 1, runWithTenant: (_, fn) => fn() });
	stub(dbPath, {
		executeQuery: async (sql) => {
			queries.push(String(sql));
			if (/imClasePaciente/i.test(sql)) return [{ Valor: 'H' }];
			return [{ total: 2 }];
		},
	});
	delete require.cache[svcPath];
	const svc = require(svcPath);

	const total = await svc.contarPacientesInternadosSinCama();
	assert.equal(total, 2);
	const countSql = queries.find((q) => /COUNT\(1\)/i.test(q));
	assert.ok(countSql, 'debería ejecutar el COUNT');
	assert.doesNotMatch(countSql, /EXISTS\s*\(\s*SELECT 1\s+FROM dbo\.imClasePaciente/i);
	assert.match(countSql, /IN \('I', 'H'\)/);

	delete require.cache[svcPath];
	delete require.cache[dbPath];
	delete require.cache[tenantPath];
	clearValoresClaseConCamaCache();
});