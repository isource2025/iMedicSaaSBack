const { getTenantId } = require('../context/tenantContext');

const CACHE_MS = 10 * 60 * 1000;
/** @type {Map<string|number, { valores: string[], at: number }>} */
const cacheValoresClaseConCama = new Map();

function escapeSqlLiteral(valor) {
	return String(valor || '').replace(/'/g, "''");
}

/**
 * Clases de paciente que usan cama / flujo de internación en el mapa.
 * I = Internado, H = Hospital de día (Vidal y tenants Clarion típicos).
 *
 * @param {string} [colExpr='v.ClasePaciente'] expresión SQL de la columna
 */
function sqlClaseConCama(colExpr = 'v.ClasePaciente') {
	return `(
		UPPER(LTRIM(RTRIM(COALESCE(${colExpr}, '')))) IN ('I', 'H')
		OR EXISTS (
			SELECT 1
			FROM dbo.imClasePaciente cp
			WHERE LTRIM(RTRIM(CAST(cp.Valor AS VARCHAR(10)))) = LTRIM(RTRIM(CAST(${colExpr} AS VARCHAR(10))))
			  AND UPPER(REPLACE(REPLACE(LTRIM(RTRIM(ISNULL(cp.Descripcion, ''))), N'Í', N'I'), N'Á', N'A'))
			      LIKE N'%HOSPITAL%DE%DIA%'
		)
	)`;
}

function claseRequiereUbicacion(valor) {
	const v = String(valor || '').trim().toUpperCase();
	return v === 'I' || v === 'H';
}

/**
 * Misma semántica que {@link sqlClaseConCama}, pero con lista fija (evita EXISTS por fila en COUNT).
 * @param {string} colExpr
 * @param {string[]} valores mayúsculas, sin comillas
 */
function sqlClaseConCamaIn(colExpr, valores) {
	const list = (valores || []).map((v) => `'${escapeSqlLiteral(v)}'`).join(', ');
	return `UPPER(LTRIM(RTRIM(COALESCE(${colExpr}, '')))) IN (${list || "'I', 'H'"})`;
}

/**
 * Resuelve una vez por tenant las clases con cama (I, H y hospital de día en imClasePaciente).
 * @param {typeof import('../models/db').executeQuery} executeQuery
 */
async function valoresClaseConCama(executeQuery) {
	const tenantKey = getTenantId() ?? 'default';
	const cached = cacheValoresClaseConCama.get(tenantKey);
	if (cached && Date.now() - cached.at < CACHE_MS) return cached.valores;

	let rows = [];
	try {
		rows = await executeQuery(
			`
			SELECT LTRIM(RTRIM(CAST(Valor AS VARCHAR(10)))) AS Valor
			FROM dbo.imClasePaciente WITH (NOLOCK)
			WHERE UPPER(REPLACE(REPLACE(LTRIM(RTRIM(ISNULL(Descripcion, ''))), N'Í', N'I'), N'Á', N'A'))
				LIKE N'%HOSPITAL%DIA%'
		`,
			[],
		);
	} catch {
		rows = [];
	}

	const set = new Set(['I', 'H']);
	for (const r of rows || []) {
		const v = String(r.Valor || '').trim().toUpperCase();
		if (v) set.add(v);
	}
	const valores = [...set];
	cacheValoresClaseConCama.set(tenantKey, { valores, at: Date.now() });
	return valores;
}

function clearValoresClaseConCamaCache() {
	cacheValoresClaseConCama.clear();
}

module.exports = {
	sqlClaseConCama,
	sqlClaseConCamaIn,
	valoresClaseConCama,
	clearValoresClaseConCamaCache,
	claseRequiereUbicacion,
};
