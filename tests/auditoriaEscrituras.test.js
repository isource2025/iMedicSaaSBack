/**
 * Middleware de auditoría de escrituras: qué se registra, con qué banderas y
 * qué no se registra nunca. App Express mínima, auditoría simulada (sin BD).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const express = require('express');

const src = (p) => path.join(__dirname, '..', 'src', p);

const eventos = [];
const auditoriaPath = require.resolve(src('services/auditoria.service.js'));
require.cache[auditoriaPath] = {
	id: auditoriaPath,
	filename: auditoriaPath,
	loaded: true,
	exports: {
		registrarSeguro: async (e) => {
			eventos.push(e);
			return true;
		},
	},
};

const { auditoriaEscrituras } = require(src('middlewares/auditoriaEscrituras.middleware.js'));
const { requirePermiso } = require(src('middlewares/requirePermiso.middleware.js'));

const USUARIO = { id: 77, nombre: 'Juan', apellido: 'Pérez', username: 'jperez' };

/** Simula `requireAuth`: JWT ya verificado, permisos ya resueltos. */
function autenticar(req, res, next) {
	if (req.headers['x-sin-auth']) return next();
	req.auth = { usuario: USUARIO };
	req.valorPersonal = 77;
	req.idEmpresa = 3;
	req.rolNombre = 'MEDICO';
	req.idSector = 'UTI';
	req.permisos = ['INTERNACION.EVOLUCIONES.CREAR', 'INTERNACION.EVOLUCIONES.EDITAR', 'ADMISION.BUSQUEDA.VER'];
	next();
}

function botFalso(req, res, next) {
	req.botContext = { idEmpresa: 5 };
	req.idEmpresa = 5;
	next();
}

function crearApp() {
	const app = express();
	app.use(express.json());
	app.use('/api', autenticar);
	app.use('/api', auditoriaEscrituras);

	const evoluciones = express.Router();
	evoluciones.post('/', requirePermiso('INTERNACION.EVOLUCIONES.CREAR'), (req, res) =>
		res.status(201).json({ success: true, id: 9001 }),
	);
	evoluciones.put('/:id', requirePermiso('INTERNACION.EVOLUCIONES.EDITAR'), (req, res) =>
		res.json({ success: true }),
	);
	evoluciones.delete('/:id', requirePermiso('INTERNACION.EVOLUCIONES.ELIMINAR'), (req, res) =>
		res.json({ success: true }),
	);
	app.use('/api/evoluciones', evoluciones);

	app.post('/api/admission-search/buscar', requirePermiso('ADMISION.BUSQUEDA.VER'), (req, res) =>
		res.json({ success: true, data: [] }),
	);
	app.post('/api/clases-paciente', (req, res) => res.json({ success: true, Valor: 'X1' }));
	app.post('/api/falla', (req, res) => res.status(500).json({ success: false }));
	app.get('/api/evoluciones/:id', (req, res) => res.json({ success: true }));
	app.post('/api/asistente/mensaje', (req, res) => res.json({ success: true }));
	app.post('/api/integrations/bot/turnos', botFalso, (req, res) => res.json({ success: true, id: 55 }));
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

async function pedir(metodo, ruta, { body, headers } = {}) {
	eventos.length = 0;
	const r = await fetch(base + ruta, {
		method: metodo,
		headers: { 'content-type': 'application/json', ...(headers || {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
	await r.text();
	// 'finish' corre después de mandar la respuesta.
	await new Promise((ok) => setImmediate(ok));
	return r.status;
}

test('un alta registra quién, qué y el id que devolvió la API', async () => {
	await pedir('POST', '/api/evoluciones', { body: { NumeroVisita: 458887, Texto: 'paciente estable' } });
	assert.equal(eventos.length, 1);
	const e = eventos[0];
	assert.equal(e.idEmpresa, 3);
	assert.equal(e.modulo, 'INTERNACION');
	assert.equal(e.entidad, 'EVOLUCIONES');
	assert.equal(e.accion, 'CREAR');
	assert.equal(e.idEntidad, 9001);
	assert.equal(e.actor, 77);
	assert.equal(e.detalle.actorNombre, 'Pérez, Juan');
	assert.equal(e.detalle.usuario, 'jperez');
	assert.equal(e.detalle.origen, 'WEB');
	assert.equal(e.detalle.ruta, '/api/evoluciones');
	assert.equal(e.detalle.status, 201);
	assert.equal(e.detalle.sector, 'UTI');
});

test('del body se guardan los nombres de los campos, nunca los valores', async () => {
	await pedir('POST', '/api/evoluciones', { body: { NumeroVisita: 458887, Texto: 'paciente estable' } });
	const detalle = JSON.stringify(eventos[0].detalle);
	assert.deepEqual(eventos[0].detalle.campos, ['NumeroVisita', 'Texto']);
	assert.ok(!detalle.includes('paciente estable'));
	assert.ok(!detalle.includes('458887'));
});

test('una edición toma el id de la ruta y la normaliza', async () => {
	await pedir('PUT', '/api/evoluciones/292501', { body: { Texto: 'x' } });
	assert.equal(eventos[0].accion, 'EDITAR');
	assert.equal(eventos[0].idEntidad, '292501');
	assert.equal(eventos[0].detalle.ruta, '/api/evoluciones/:id');
});

test('sin permiso de la matriz cae a SISTEMA + tramo de la ruta + verbo', async () => {
	await pedir('POST', '/api/clases-paciente', { body: { Descripcion: 'x' } });
	assert.equal(eventos[0].modulo, 'SISTEMA');
	assert.equal(eventos[0].entidad, 'clases_paciente');
	assert.equal(eventos[0].accion, 'CREAR');
	assert.equal(eventos[0].idEntidad, 'X1');
});

test('no se registran lecturas, errores, rechazos ni el chat', async () => {
	await pedir('GET', '/api/evoluciones/1');
	assert.equal(eventos.length, 0, 'GET');
	await pedir('POST', '/api/admission-search/buscar', { body: { q: 'x' } });
	assert.equal(eventos.length, 0, 'POST de búsqueda con permiso VER');
	await pedir('POST', '/api/falla');
	assert.equal(eventos.length, 0, '500');
	const status = await pedir('DELETE', '/api/evoluciones/1');
	assert.equal(status, 403);
	assert.equal(eventos.length, 0, '403 por permiso');
	await pedir('POST', '/api/asistente/mensaje', { body: { mensaje: 'hola' } });
	assert.equal(eventos.length, 0, 'chat del asistente');
	await pedir('POST', '/api/clases-paciente', { headers: { 'x-sin-auth': '1' } });
	assert.equal(eventos.length, 0, 'sin sesión');
});

test('lo que confirma el asistente queda con origen ASISTENTE', async () => {
	await pedir('POST', '/api/evoluciones', { body: { Texto: 'x' }, headers: { 'x-imedic-asistente': '1' } });
	assert.equal(eventos[0].detalle.origen, 'ASISTENTE');
	assert.equal(eventos[0].actor, 77);
});

test('el bot queda con origen BOT, su empresa y actor nulo', async () => {
	await pedir('POST', '/api/integrations/bot/turnos', { body: { dni: 1 }, headers: { 'x-sin-auth': '1' } });
	assert.equal(eventos.length, 1);
	assert.equal(eventos[0].detalle.origen, 'BOT');
	assert.equal(eventos[0].idEmpresa, 5);
	assert.equal(eventos[0].actor, null);
	assert.equal(eventos[0].idEntidad, 55);
});
