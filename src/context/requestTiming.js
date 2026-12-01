/**
 * Medición por request: cuánto se fue en MySQL (auth/plataforma), cuánto en
 * SQL Server (tenant) y cuánto en total. Se expone como header `Server-Timing`
 * para verlo en DevTools (pestaña Network → Timing) sin tocar el front.
 *
 * Usa un AsyncLocalStorage propio para que db.js y authCentralDb puedan sumar
 * tiempos sin recibir `req` por parámetro.
 */
const { AsyncLocalStorage } = require('async_hooks');
const { randomUUID } = require('crypto');

const storage = new AsyncLocalStorage();

/** Líneas que se guardan por request; si termina en error, viajan al detector de bugs. */
const MAX_RASTRO = 40;
const CONSULTA_LENTA_MS = 500;
const REQUEST_ID_VALIDO = /^[\w-]{6,40}$/;

function nuevoStore(requestId) {
	return {
		t0: process.hrtime.bigint(),
		requestId: requestId || randomUUID().slice(0, 8),
		rastro: [],
		mysqlMs: 0,
		mysqlN: 0,
		sqlMs: 0,
		sqlN: 0,
		cacheHits: 0,
	};
}

function store() {
	return storage.getStore() || null;
}

function msDesde(hr) {
	return Number(process.hrtime.bigint() - hr) / 1e6;
}

/** Suma una query MySQL al request actual (si lo hay). */
function sumarMysql(ms) {
	const s = store();
	if (!s) return;
	s.mysqlMs += ms;
	s.mysqlN += 1;
}

/** Suma una query SQL Server al request actual (si lo hay). */
function sumarSql(ms) {
	const s = store();
	if (!s) return;
	s.sqlMs += ms;
	s.sqlN += 1;
}

function sumarCacheHit() {
	const s = store();
	if (s) s.cacheHits += 1;
}

/** Agrega una línea al rastro del request actual (si lo hay), con los ms desde que empezó. */
function anotar(texto) {
	const s = store();
	if (!s) return;
	s.rastro.push(`+${Math.round(msDesde(s.t0))}ms ${String(texto).slice(0, 300)}`);
	if (s.rastro.length > MAX_RASTRO) s.rastro.shift();
}

/** Tablas de FROM/JOIN de un SQL ("imFacPracticas+imSectores"): dice qué consulta fue, sin valores. */
function tablasDe(sql) {
	const nombres = [];
	for (const m of String(sql || '').matchAll(/\b(?:FROM|JOIN)\s+((?:\[?\w+\]?\.)*\[?#?\w+\]?)/gi)) {
		const n = m[1].replace(/[[\]]/g, '').split('.').pop();
		if (!nombres.includes(n)) nombres.push(n);
	}
	return nombres.slice(0, 6).join('+');
}

/**
 * Mide una promesa y la acumula en la categoría indicada. Errores y consultas lentas van al rastro.
 * `etiqueta` dice qué consulta fue (tablas o nombre del procedimiento).
 */
async function medir(categoria, fn, etiqueta = '') {
	const t = process.hrtime.bigint();
	const cual = etiqueta ? ` ${etiqueta}` : '';
	try {
		return await fn();
	} catch (e) {
		anotar(`[${categoria}${cual}] error en ${Math.round(msDesde(t))}ms: ${e?.message || e}`);
		throw e;
	} finally {
		const ms = msDesde(t);
		if (categoria === 'mysql') sumarMysql(ms);
		else if (categoria === 'sql') sumarSql(ms);
		if (ms >= CONSULTA_LENTA_MS) anotar(`[${categoria}${cual}] consulta lenta ${Math.round(ms)}ms`);
	}
}

/**
 * Resumen para el detector de bugs. Pasar el store tomado al entrar al request:
 * el evento `finish` no siempre corre dentro del contexto.
 */
function resumen(s = store()) {
	if (!s) return null;
	return {
		requestId: s.requestId,
		duracionMs: Math.round(msDesde(s.t0)),
		consultas: { mysql: s.mysqlN, sqlserver: s.sqlN },
		rastro: s.rastro.slice(),
	};
}

let consolaInstalada = false;

/** console.warn/error dentro de un request también quedan en su rastro (además de salir por stdout). */
function instalarRastroConsola() {
	if (consolaInstalada) return;
	consolaInstalada = true;
	const util = require('util');
	for (const nivel of ['warn', 'error']) {
		const original = console[nivel].bind(console);
		console[nivel] = (...args) => {
			original(...args);
			try {
				anotar(`${nivel}: ${util.format(...args).replace(/\s+/g, ' ')}`);
			} catch {
				/* el rastro nunca rompe un log */
			}
		};
	}
}

function headerServerTiming(s) {
	const total = msDesde(s.t0);
	const partes = [
		`mysql;dur=${s.mysqlMs.toFixed(1)};desc="MySQL x${s.mysqlN}"`,
		`sqlserver;dur=${s.sqlMs.toFixed(1)};desc="SQL Server x${s.sqlN}"`,
		`cache;desc="hits ${s.cacheHits}"`,
		`total;dur=${total.toFixed(1)}`,
	];
	return partes.join(', ');
}

/**
 * Middleware Express: abre el contexto de medición y agrega Server-Timing
 * justo antes de escribir los headers (sirve también para SSE y streams).
 */
function requestTimingMiddleware(req, res, next) {
	const entrante = String(req.headers['x-request-id'] || '');
	const s = nuevoStore(REQUEST_ID_VALIDO.test(entrante) ? entrante : null);
	req.requestId = s.requestId;
	res.setHeader('X-Request-Id', s.requestId);
	const writeHead = res.writeHead;
	res.writeHead = function patchedWriteHead(...args) {
		if (!res.headersSent) {
			try {
				res.setHeader('Server-Timing', headerServerTiming(s));
				if (!res.getHeader('Timing-Allow-Origin')) {
					res.setHeader('Timing-Allow-Origin', '*');
				}
			} catch {
				/* headers ya enviados o no modificables */
			}
		}
		return writeHead.apply(this, args);
	};
	return storage.run(s, () => next());
}

module.exports = {
	requestTimingMiddleware,
	medir,
	tablasDe,
	anotar,
	resumen,
	instalarRastroConsola,
	sumarMysql,
	sumarSql,
	sumarCacheHit,
	store,
};
