/**
 * Aplica el delta SaaS y columnas faltantes (p. ej. HCProtocolosPtes.IdOperador)
 * a uno o más tenants.
 *
 * Uso:
 *   node scripts/actualizar_tenants_delta.js --empresas=100,103
 *   node scripts/actualizar_tenants_delta.js --empresas=100 --dry-run
 */
const fs = require('fs');
const path = require('path');
const { sql, cargarEntorno, obtenerEmpresas, conectar, parsearEmpresas } = require('./lib/tenantSql');

cargarEntorno();

const dryRun = process.argv.includes('--dry-run');
const ids = parsearEmpresas(process.argv);
if (ids == null) {
	console.error('Indicá --empresas=100,103 o --todas');
	process.exit(1);
}

function bloquesSql(archivo) {
	const raw = fs.readFileSync(archivo, 'utf8');
	return raw
		.split(/\r?\nGO\s*\r?\n/i)
		.map((b) => b.trim())
		.filter((b) => b && b.toUpperCase() !== 'SET NOCOUNT ON;');
}

async function asegurarIdOperador(pool, etiqueta) {
	const r = await pool.request().query(
		`SELECT CASE WHEN COL_LENGTH(N'dbo.HCProtocolosPtes', N'IdOperador') IS NULL THEN 0 ELSE 1 END AS ok`,
	);
	const ok = Number(r.recordset?.[0]?.ok) === 1;
	if (ok) {
		console.log(`  ✓ ${etiqueta}: HCProtocolosPtes.IdOperador ya existe`);
		return;
	}
	console.log(`  + ${etiqueta}: agregando HCProtocolosPtes.IdOperador INT NULL`);
	if (dryRun) return;
	await pool.request().query(
		`ALTER TABLE dbo.HCProtocolosPtes ADD IdOperador INT NULL`,
	);
}

async function aplicarDelta(pool, etiqueta) {
	const delta = path.join(__dirname, 'sql', 'setup_saas_tenant_delta.sql');
	const batches = bloquesSql(delta);
	console.log(`  → ${etiqueta}: delta SaaS (${batches.length} batches)${dryRun ? ' [dry-run]' : ''}`);
	if (dryRun) return;
	let ok = 0;
	for (let i = 0; i < batches.length; i++) {
		const bloque = batches[i];
		try {
			await pool.request().query(bloque);
			ok++;
		} catch (e) {
			const msg = String(e.message || e);
			// Idempotente: objetos que ya existen no cortan el resto.
			if (/already an object named|already exists|There is already/i.test(msg)) {
				ok++;
				continue;
			}
			console.error(`  ✗ bloque ${i + 1}: ${msg}`);
			console.error(bloque.slice(0, 180).replace(/\s+/g, ' ') + '…');
			throw e;
		}
	}
	console.log(`  ✓ ${etiqueta}: delta OK (${ok}/${batches.length})`);
}

async function main() {
	const empresas = await obtenerEmpresas(ids);
	if (!empresas.length) {
		console.error('No se encontraron empresas');
		process.exit(1);
	}
	for (const emp of empresas) {
		const etiqueta = `${emp.IDEMPRESA} ${emp.DESCRIPCION || emp.DbName}`;
		console.log(`\n== Empresa ${etiqueta} @ ${emp.DbServer}/${emp.DbName}`);
		const pool = await conectar(emp);
		try {
			await asegurarIdOperador(pool, etiqueta);
			await aplicarDelta(pool, etiqueta);
		} finally {
			await pool.close();
		}
	}
	console.log(dryRun ? '\nDry-run listo (sin cambios).' : '\nListo.');
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
