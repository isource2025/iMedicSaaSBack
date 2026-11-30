#!/usr/bin/env node
/**
 * Aplica scripts/sql/valorizacion_practicas.sql (dbo.fnValorizaPractica,
 * dbo.spValorizaPractica y sus auxiliares dbo.fnVP_*) en la BD de los tenants
 * indicados y prueba que la función responda.
 *
 * La usa Facturación > Rendiciones > Agregar admisiones para valorizar cada
 * honorario, gasto y medicamento con el convenio de la rendición.
 *
 *   node scripts/instalar_valorizacion_practicas.js --empresas=103
 *   node scripts/instalar_valorizacion_practicas.js --todas
 *   node scripts/instalar_valorizacion_practicas.js --todas --dry-run
 *
 * Volver a correrlo es seguro: reemplaza las definiciones, no toca datos.
 */
const fs = require('fs');
const path = require('path');
const { cargarEntorno, obtenerEmpresas, conectar, parsearEmpresas } = require('./lib/tenantSql');

cargarEntorno();

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const ARCHIVO_SQL = path.join(__dirname, 'sql', 'valorizacion_practicas.sql');

const lotes = () =>
	fs
		.readFileSync(ARCHIVO_SQL, 'utf8')
		.split(/^\s*GO\s*$/im)
		.map((l) => l.trim())
		.filter(Boolean);

async function procesarEmpresa(empresa) {
	console.log(`\n=== ${empresa.DESCRIPCION} (empresa ${empresa.IDEMPRESA}) / ${empresa.DbName} ===`);

	let pool;
	try {
		pool = await conectar(empresa);
	} catch (e) {
		console.log(`  ✗ sin conexión: ${e.message}`);
		return false;
	}

	try {
		const facturacion = (await pool.request().query(`SELECT OBJECT_ID('dbo.imFacDetalle', 'U') AS id`)).recordset[0].id;
		if (!facturacion) {
			console.log('  – sin dbo.imFacDetalle: la BD no factura, no aplica');
			return true;
		}

		for (const lote of lotes()) await pool.request().batch(lote);

		const prueba = (
			await pool.request().query(`
				DECLARE @conv INT = (SELECT TOP (1) Codigo FROM dbo.imClientesConvenios ORDER BY Codigo DESC);
				DECLARE @prac INT = (SELECT TOP (1) IDPractica FROM dbo.imNomenclador ORDER BY IDPractica);
				SELECT @conv AS convenio, @prac AS practica, f.Valor, f.Mensaje
				FROM dbo.fnValorizaPractica('H', 'NO', @prac, @conv, 0, 1, 1, 0, NULL) f;
			`)
		).recordset[0];
		console.log(
			`  ✓ instalada; prueba H/NO práctica ${prueba?.practica} convenio ${prueba?.convenio}: ` +
				(prueba?.Mensaje ? `mensaje "${prueba.Mensaje}"` : `valor ${prueba?.Valor}`),
		);
		return true;
	} catch (e) {
		console.log(`  ✗ ${e.message}`);
		return false;
	} finally {
		await pool.close();
	}
}

(async () => {
	const ids = parsearEmpresas(argv);
	if (ids === null) {
		console.error('Falta --todas o --empresas=1,100,101. Ver el encabezado del script.');
		process.exit(2);
	}

	if (DRY_RUN) {
		console.log(lotes().join('\nGO\n'));
		process.exit(0);
	}

	const empresas = await obtenerEmpresas(ids);
	if (empresas.length === 0) throw new Error('no encontré empresas con esos ids');

	let ok = 0;
	for (const empresa of empresas) {
		if (await procesarEmpresa(empresa)) ok++;
	}

	console.log(`\n${ok}/${empresas.length} empresa(s) OK`);
	process.exit(ok === empresas.length ? 0 : 1);
})().catch((e) => {
	console.error('✗', e.message);
	process.exit(2);
});
