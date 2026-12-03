/**
 * Detector de bugs: qué errores se reportan al bugbot y qué no viaja nunca.
 * App Express mínima; el envío HTTP se simula.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const express = require('express');

const src = (p) => path.join(__dirname, '..', 'src', p);

process.env.BUGBOT_URL = 'http://bugbot.test';
process.env.BUGBOT_SECRET = 's3cr3t';

const servicio = require(src('services/reporteErrores.service.js'));
const { reporteErroresHttp } = require(src('middlewares/reporteErrores.middleware.js'));
const erroresCliente = require(src('routes/erroresCliente.routes.js'));
const timing = require(src('context/requestTiming.js'));

timing.instalarRastroConsola();

function crearApp() {
	const app = express();
	app.use(timing.requestTimingMiddleware);
	app.use(express.json());
	app.use('/api', reporteErroresHttp);
	app.use('/api', (req, res, next) => {
		req.auth = { usuario: { username: '30111222', nombre: 'Juan', apellido: 'Pérez' } };
		req.idEmpresa = 3;
		req.valorPersonal = 77;
		req.rolNombre = 'MEDICO';
		next();
	});
	app.get('/api/con-rastro', async (req, res) => {
		await timing.medir('sql', async () => {
			throw new Error('Timeout: Request failed to complete in 15000ms');
		}).catch(() => {});
		console.error('[beds] no se pudo listar el sector');
		res.status(500).json({ success: false, mensaje: 'Error al listar camas' });
	});
	const r = express.Router();
	r.post('/:id', (req, res) => res.status(500).json({ success: false, mensaje: 'Cannot read properties of undefined' }));
	r.put('/:id', (req, res) => res.status(422).json({ success: false, mensaje: 'Falta el motivo de egreso' }));
	r.get('/:id', (req, res) => res.json({ success: true }));
	r.delete('/:id', (req, res) => res.status(403).json({ success: false, mensaje: 'Permiso requerido: X' }));
	r.patch('/:id', () => {
		throw new Error('explotó el service');
	});
	app.use('/api/evoluciones', r);
	app.use('/api/errores-cliente', erroresCliente);
	app.use((err, req, res, next) => {
		res.locals.errorParaReporte = err;
		res.status(500).json({ success: false, mensaje: err.message });
	});
	return app;
}

let servidor;
let base;

test.before(async () => {
	servidor = http.createServer(crearApp());
	await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
	base = `http://127.0.0.1:${servidor.address().port}`;
});

test.after(() => servidor.close());

async function pedir(metodo, ruta, body, headers = {}) {
	servicio._cola().length = 0;
	const r = await fetch(base + ruta, {
		method: metodo,
		headers: { 'content-type': 'application/json', ...headers },
		body: body ? JSON.stringify(body) : undefined,
	});
	await r.text();
	await new Promise((ok) => setImmediate(ok));
	return servicio._cola().slice();
}

test('un 500 se reporta con el patrón de la ruta, el mensaje, la pantalla y quién', async () => {
	const [e, ...resto] = await pedir('POST', '/api/evoluciones/458887', { Texto: 'paciente estable' }, { 'x-imedic-pantalla': '/dashboard/visita/:id' });
	assert.equal(resto.length, 0);
	assert.equal(e.fuente, 'back');
	assert.equal(e.metodo, 'POST');
	assert.equal(e.ruta, '/api/evoluciones/:id');
	assert.equal(e.status, 500);
	assert.equal(e.mensaje, 'Cannot read properties of undefined');
	assert.equal(e.pantalla, '/dashboard/visita/:id');
	assert.equal(e.empresa, 3);
	assert.equal(e.usuario, 'Pérez, Juan');
	assert.ok(!JSON.stringify(e).includes('paciente estable'), 'el body no viaja');
});

test('el reporte trae rol, id del pedido (el que manda el front), duración y el rastro de SQL y console.error', async () => {
	const [e] = await pedir('GET', '/api/con-rastro', null, { 'x-request-id': 'front-abc123' });
	assert.equal(e.rol, 'MEDICO');
	assert.equal(e.requestId, 'front-abc123');
	assert.equal(e.consultas.sqlserver, 1);
	assert.ok(e.duracionMs >= 0);
	assert.ok(e.rastro.some((l) => /\[sql\] error .*Timeout/.test(l)), e.rastro.join('\n'));
	assert.ok(e.rastro.some((l) => /error: \[beds\] no se pudo listar el sector/.test(l)), e.rastro.join('\n'));
});

test('el rastro dice qué tablas tocaba la consulta, sin valores', () => {
	const sql = `SELECT fp.Valor FROM dbo.imFacPracticas fp
		LEFT JOIN [dbo].[imSectores] sec ON sec.Valor = fp.ValorSector
		WHERE fp.NumeroVisita = 493261 AND EXISTS (SELECT 1 FROM imPersonal p JOIN imFacPracticas x ON 1=1)`;
	assert.equal(timing.tablasDe(sql), 'imFacPracticas+imSectores+imPersonal');
	assert.equal(timing.tablasDe('EXEC sp_x'), '');
});

test('un 422 (formulario rechazado) se reporta', async () => {
	const [e] = await pedir('PUT', '/api/evoluciones/1', { x: 1 });
	assert.equal(e.status, 422);
	assert.equal(e.mensaje, 'Falta el motivo de egreso');
});

test('el error que llega al manejador global trae el stack', async () => {
	const [e] = await pedir('PATCH', '/api/evoluciones/1', {});
	assert.equal(e.status, 500);
	assert.match(e.stack, /explotó el service/);
});

test('2xx y 403 no se reportan', async () => {
	assert.equal((await pedir('GET', '/api/evoluciones/1')).length, 0);
	assert.equal((await pedir('DELETE', '/api/evoluciones/1')).length, 0);
});

test('errores del navegador: solo tipos conocidos, usuario y empresa del JWT', async () => {
	const cola = await pedir('POST', '/api/errores-cliente', {
		eventos: [
			{ tipo: 'js', mensaje: 'x is not a function', stack: 'TypeError…', pantalla: '/dashboard/beds', usuario: 'impostor', empresa: 99 },
			{ tipo: 'ui', mensaje: 'No se pudo armar el Excel', pantalla: '/dashboard/almacen/remitos' },
			{ tipo: 'inventado', mensaje: 'no' },
		],
	});
	assert.equal(cola.length, 2);
	assert.equal(cola[0].fuente, 'front');
	assert.equal(cola[0].tipo, 'js');
	assert.equal(cola[0].usuario, 'Pérez, Juan');
	assert.equal(cola[0].empresa, 3);
	assert.equal(cola[1].tipo, 'ui');
	assert.equal(cola[1].mensaje, 'No se pudo armar el Excel');
});

test('errores del navegador: tope por usuario y por minuto', async () => {
	const eventos = Array.from({ length: 20 }, (_, i) => ({ tipo: 'js', mensaje: `e${i}` }));
	let total = 0;
	for (let i = 0; i < 3; i++) total += (await pedir('POST', '/api/errores-cliente', { eventos })).length;
	assert.ok(total <= 30, `pasaron ${total}`);
});

test('el servicio manda el lote con el secreto y reencola si el bugbot no responde', async () => {
	servicio._cola().length = 0;
	servicio.reportar({ ruta: '/api/x', status: 500, mensaje: 'a' });
	const llamadas = [];
	await servicio.vaciar(async (url, opts) => {
		llamadas.push({ url, opts });
		return { ok: true, status: 202 };
	});
	assert.equal(llamadas[0].url, 'http://bugbot.test/reportes');
	assert.equal(llamadas[0].opts.headers['x-bugbot-secret'], 's3cr3t');
	assert.equal(JSON.parse(llamadas[0].opts.body).eventos.length, 1);
	assert.equal(servicio._cola().length, 0);

	servicio.reportar({ ruta: '/api/x', status: 500, mensaje: 'b' });
	await servicio.vaciar(async () => {
		throw new Error('ECONNREFUSED');
	});
	assert.equal(servicio._cola().length, 1);
	servicio._cola().length = 0;
});

test('el lote lleva el nombre de la empresa y lo busca una sola vez', async () => {
	const ruta = require.resolve(src('services/authCentral.service.js'));
	const previo = require.cache[ruta];
	let consultas = 0;
	require.cache[ruta] = { id: ruta, filename: ruta, loaded: true, exports: { obtenerEmpresaPorId: async () => (consultas++, { DESCRIPCION: ' Sanatorio Vidal ' }) } };
	try {
		servicio._cola().length = 0;
		servicio.reportar({ ruta: '/api/x', status: 500, mensaje: 'a', empresa: 41 });
		servicio.reportar({ ruta: '/api/y', status: 500, mensaje: 'b', empresa: 41 });
		let cuerpo;
		await servicio.vaciar(async (url, opts) => {
			cuerpo = JSON.parse(opts.body);
			return { ok: true, status: 202 };
		});
		assert.deepEqual(cuerpo.eventos.map((e) => e.empresaNombre), ['Sanatorio Vidal', 'Sanatorio Vidal']);
		assert.equal(consultas, 1);
	} finally {
		if (previo) require.cache[ruta] = previo;
		else delete require.cache[ruta];
	}
});

test('usuario: nombre y apellido; sin nombre, el usuario de red; el bot es bot', () => {
	assert.equal(servicio.usuarioDe({ auth: { usuario: { username: 'ana', nombre: 'Ana', apellido: 'Gómez' } } }), 'Gómez, Ana');
	assert.equal(servicio.usuarioDe({ auth: { usuario: { username: 'superadmin' } } }), 'superadmin');
	assert.equal(servicio.usuarioDe({ botContext: {} }), 'bot');
});
