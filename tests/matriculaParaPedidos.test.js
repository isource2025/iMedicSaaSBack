const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);

let personalRow = { Matricula: 0, Valor: 8844 };

function loadMatriculaTenant() {
	const dbPath = require.resolve(src('models/db.js'));
	require.cache[dbPath] = {
		id: dbPath,
		filename: dbPath,
		loaded: true,
		exports: {
			executeQuery: async () => (personalRow ? [{ ...personalRow }] : []),
		},
	};

	const permisoPath = require.resolve(src('middlewares/requirePermiso.middleware.js'));
	require.cache[permisoPath] = {
		id: permisoPath,
		filename: permisoPath,
		loaded: true,
		exports: { reqTienePermiso: async () => false },
	};

	const tenantPath = require.resolve(src('context/tenantContext.js'));
	require.cache[tenantPath] = {
		id: tenantPath,
		filename: tenantPath,
		loaded: true,
		exports: { getTenantId: () => 103 },
	};

	const modPath = require.resolve(src('utils/matriculaTenant.js'));
	delete require.cache[modPath];
	return require(modPath);
}

test('resolverMatriculaTenant devuelve null si Matricula es 0', async () => {
	personalRow = { Matricula: 0, Valor: 8844 };
	const { resolverMatriculaTenant } = loadMatriculaTenant();
	assert.equal(await resolverMatriculaTenant(8844), null);
});

test('matriculaParaPedidos usa Valor de ficha cuando no hay Matricula', async () => {
	personalRow = { Matricula: 0, Valor: 8844 };
	const { matriculaParaPedidos } = loadMatriculaTenant();
	assert.equal(await matriculaParaPedidos(8844), 8844);
});

test('matriculaParaPedidos prioriza Matricula cargada en personal', async () => {
	personalRow = { Matricula: 12001, Valor: 8844 };
	const { matriculaParaPedidos } = loadMatriculaTenant();
	assert.equal(await matriculaParaPedidos(8844), 12001);
});