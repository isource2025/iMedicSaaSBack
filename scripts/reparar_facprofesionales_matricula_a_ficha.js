/**
 * Repara imFacProfesionales.Matricula al contrato Clarion (FICHA = imPersonal.Valor):
 *
 * 1) Licencia profesional grabada por error → ficha (solo si el número NO es
 *    ficha de nadie; si es ficha de A y matrícula de B, no se toca).
 * 2) Matricula=0 → ficha desde imVisita (DOCTORASISTIENDO / DOCTORADMISOR).
 *
 * Uso:
 *   node scripts/reparar_facprofesionales_matricula_a_ficha.js --empresa=103
 *   node scripts/reparar_facprofesionales_matricula_a_ficha.js --empresa=103 --apply
 *   node scripts/reparar_facprofesionales_matricula_a_ficha.js --all --apply
 *
 * Auth: AUTH_DB_* / MYSQL_PUBLIC_URL / túnel Railway (127.0.0.1:3307).
 */
require('dotenv').config();
const mysql = require('mysql2/promise');
const sql = require('mssql');
const {
	normalizeEmpresaRow,
	resolvePasswordFromEmpresaRow,
	empresaRowHasSqlConnection,
} = require('../src/utils/empresaDbConnection');

const APPLY = process.argv.includes('--apply');
const ALL = process.argv.includes('--all');
const empArg = process.argv.find((a) => a.startsWith('--empresa='));
const EMPRESA = empArg ? Number(empArg.split('=')[1]) : null;

function authConfig() {
	if (process.env.MYSQL_PUBLIC_URL) {
		const u = new URL(process.env.MYSQL_PUBLIC_URL);
		return {
			host: u.hostname,
			port: Number(u.port) || 3306,
			user: decodeURIComponent(u.username),
			password: decodeURIComponent(u.password),
			database: u.pathname.replace(/^\//, ''),
		};
	}
	return {
		host: process.env.AUTH_DB_HOST || process.env.MYSQLHOST || '127.0.0.1',
		port: Number(process.env.AUTH_DB_PORT || process.env.MYSQLPORT || 3306),
		user: process.env.AUTH_DB_USER || process.env.MYSQLUSER || 'root',
		password: process.env.AUTH_DB_PASSWORD || process.env.MYSQLPASSWORD || '',
		database: process.env.AUTH_DB_NAME || process.env.MYSQLDATABASE || 'railway',
	};
}

const SQL_PREVIEW = `
SELECT
  fp.IDFacProfesional,
  fp.Valor AS idPractica,
  fp.Matricula AS actual,
  p.Valor AS fichaCorrecta,
  p.Matricula AS licencia,
  LTRIM(RTRIM(ISNULL(p.ApellidoNombre, ''))) AS profesional,
  fp.Funcion
FROM dbo.imFacProfesionales fp
CROSS APPLY (
  SELECT TOP 1 x.Valor, x.Matricula, x.ApellidoNombre
  FROM dbo.imPersonal x
  WHERE x.Matricula = fp.Matricula
  ORDER BY CASE WHEN x.Valor = x.Matricula THEN 0 ELSE 1 END, x.Valor
) p
WHERE NOT EXISTS (
  SELECT 1 FROM dbo.imPersonal p2 WHERE p2.Valor = fp.Matricula
)
ORDER BY fp.IDFacProfesional
`;

const SQL_APPLY_LICENCIA = `
UPDATE fp
SET fp.Matricula = p.Valor
FROM dbo.imFacProfesionales fp
CROSS APPLY (
  SELECT TOP 1 x.Valor
  FROM dbo.imPersonal x
  WHERE x.Matricula = fp.Matricula
  ORDER BY CASE WHEN x.Valor = x.Matricula THEN 0 ELSE 1 END, x.Valor
) p
WHERE NOT EXISTS (
  SELECT 1 FROM dbo.imPersonal p2 WHERE p2.Valor = fp.Matricula
)
`;

/** Matricula=0: recuperar ficha desde la visita (DOCTORASISTIENDO / DOCTORADMISOR). */
const SQL_PREVIEW_ZERO = `
SELECT TOP 40
  fp.IDFacProfesional,
  fp.Valor AS idPractica,
  fp.Matricula AS actual,
  CASE
    WHEN ISNULL(v.DOCTORASISTIENDO, 0) <> 0 THEN v.DOCTORASISTIENDO
    ELSE v.DOCTORADMISOR
  END AS fichaDesdeVisita,
  v.DOCTORADMISOR,
  v.DOCTORASISTIENDO,
  p.NumeroVisita
FROM dbo.imFacProfesionales fp
JOIN dbo.imFacPracticas p ON p.Valor = fp.Valor
JOIN dbo.imVisita v ON v.NUMEROVISITA = p.NumeroVisita
WHERE (fp.Matricula = 0 OR fp.Matricula IS NULL)
  AND (
    ISNULL(v.DOCTORASISTIENDO, 0) <> 0
    OR ISNULL(v.DOCTORADMISOR, 0) <> 0
  )
ORDER BY fp.IDFacProfesional DESC
`;

const SQL_COUNT_ZERO = `
SELECT COUNT(*) AS cnt
FROM dbo.imFacProfesionales fp
JOIN dbo.imFacPracticas p ON p.Valor = fp.Valor
JOIN dbo.imVisita v ON v.NUMEROVISITA = p.NumeroVisita
WHERE (fp.Matricula = 0 OR fp.Matricula IS NULL)
  AND (
    ISNULL(v.DOCTORASISTIENDO, 0) <> 0
    OR ISNULL(v.DOCTORADMISOR, 0) <> 0
  )
`;

const SQL_APPLY_ZERO = `
UPDATE fp
SET fp.Matricula = CASE
  WHEN ISNULL(v.DOCTORASISTIENDO, 0) <> 0 THEN v.DOCTORASISTIENDO
  ELSE v.DOCTORADMISOR
END
FROM dbo.imFacProfesionales fp
JOIN dbo.imFacPracticas p ON p.Valor = fp.Valor
JOIN dbo.imVisita v ON v.NUMEROVISITA = p.NumeroVisita
WHERE (fp.Matricula = 0 OR fp.Matricula IS NULL)
  AND (
    ISNULL(v.DOCTORASISTIENDO, 0) <> 0
    OR ISNULL(v.DOCTORADMISOR, 0) <> 0
  )
`;

const SQL_STATS = `
SELECT
  COUNT(*) AS total,
  SUM(CASE WHEN ISNULL(fp.Matricula, 0) = 0 THEN 1 ELSE 0 END) AS matriculaCero,
  SUM(CASE WHEN pFicha.Valor IS NOT NULL THEN 1 ELSE 0 END) AS comoFicha,
  SUM(CASE WHEN pFicha.Valor IS NULL AND pLic.Valor IS NOT NULL THEN 1 ELSE 0 END) AS comoLicencia,
  SUM(CASE WHEN ISNULL(fp.Matricula, 0) <> 0 AND pFicha.Valor IS NULL AND pLic.Valor IS NULL THEN 1 ELSE 0 END) AS huerfanas
FROM dbo.imFacProfesionales fp
OUTER APPLY (SELECT TOP 1 Valor FROM dbo.imPersonal WHERE Valor = fp.Matricula) pFicha
OUTER APPLY (SELECT TOP 1 Valor FROM dbo.imPersonal WHERE Matricula = fp.Matricula) pLic
`;

async function conectarTenant(empresa) {
	const password = resolvePasswordFromEmpresaRow(empresa);
	return sql.connect({
		server: String(empresa.DbServer).trim(),
		port: Number(empresa.DbPort) || 1433,
		database: String(empresa.DbName).trim(),
		user: String(empresa.DbUser).trim(),
		password,
		options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
		connectionTimeout: 30000,
		requestTimeout: 180000,
	});
}

async function procesarEmpresa(row) {
	const empresa = normalizeEmpresaRow(row);
	const id = empresa.IDEMPRESA;
	const nombre = empresa.DESCRIPCION || row.DESCRIPCION || id;
	console.log(`\n${'═'.repeat(64)}\n  Empresa ${id} — ${nombre}\n${'═'.repeat(64)}`);

	if (!empresaRowHasSqlConnection(empresa)) {
		console.log('  (sin conexión SQL — skip)');
		return { id, skip: true };
	}

	let pool;
	try {
		pool = await conectarTenant(empresa);
	} catch (e) {
		console.log('  ERROR conexión:', e.message);
		return { id, error: e.message };
	}

	try {
		const stats = await pool.request().query(SQL_STATS);
		console.log('  Stats:', stats.recordset[0]);

		const preview = await pool.request().query(SQL_PREVIEW);
		const rowsLic = preview.recordset || [];
		console.log(`  A reparar (licencia → ficha): ${rowsLic.length}`);
		if (rowsLic.length) {
			console.table(rowsLic.slice(0, 25));
			if (rowsLic.length > 25) console.log(`  … y ${rowsLic.length - 25} más`);
		}

		const zeroCnt = (await pool.request().query(SQL_COUNT_ZERO)).recordset[0]?.cnt || 0;
		console.log(`  A reparar (Matricula=0 ← visita): ${zeroCnt}`);
		if (zeroCnt) {
			const zPrev = await pool.request().query(SQL_PREVIEW_ZERO);
			console.table(zPrev.recordset);
		}

		let appliedLic = 0;
		let appliedZero = 0;
		if (APPLY) {
			if (rowsLic.length) {
				const r = await pool.request().query(SQL_APPLY_LICENCIA);
				appliedLic = r.rowsAffected?.[0] ?? 0;
				console.log(`  APPLY licencia→ficha: ${appliedLic}`);
			}
			if (zeroCnt) {
				const r = await pool.request().query(SQL_APPLY_ZERO);
				appliedZero = r.rowsAffected?.[0] ?? 0;
				console.log(`  APPLY Matricula=0←visita: ${appliedZero}`);
			}
			if (appliedLic || appliedZero) {
				const after = await pool.request().query(SQL_STATS);
				console.log('  Stats post:', after.recordset[0]);
			}
		} else if (rowsLic.length || zeroCnt) {
			console.log('  (dry-run — pasar --apply para escribir)');
		}

		return {
			id,
			repararLicencia: rowsLic.length,
			repararCero: Number(zeroCnt),
			appliedLic,
			appliedZero,
		};
	} finally {
		await pool.close().catch(() => {});
		// mssql global connect: cerrar pool global entre empresas
		await sql.close().catch(() => {});
	}
}

async function main() {
	if (!ALL && !Number.isFinite(EMPRESA)) {
		console.error('Usá --empresa=N o --all');
		process.exit(1);
	}
	console.log(APPLY ? 'MODE: APPLY' : 'MODE: DRY-RUN');

	const auth = await mysql.createConnection(authConfig());
	console.log(`Auth OK ${auth.config.host}:${auth.config.port}/${auth.config.database}`);

	let empresas;
	if (ALL) {
		const [rows] = await auth.query(
			`SELECT * FROM Empresas WHERE DbServer IS NOT NULL AND TRIM(DbServer) <> '' ORDER BY IDEMPRESA`,
		);
		empresas = rows;
	} else {
		const [rows] = await auth.query(`SELECT * FROM Empresas WHERE IDEMPRESA = ?`, [EMPRESA]);
		empresas = rows;
	}
	await auth.end();

	if (!empresas.length) {
		console.error('Empresa(s) no encontrada(s)');
		process.exit(1);
	}

	const resumen = [];
	for (const e of empresas) {
		resumen.push(await procesarEmpresa(e));
	}

	console.log('\nResumen:', resumen);
	if (!APPLY) console.log('\nSin cambios. Re-ejecutá con --apply para reparar.');
}

main().catch((e) => {
	console.error('FAIL', e.message);
	process.exit(1);
});
