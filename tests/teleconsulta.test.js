const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const VARS = [
	'TELECONSULTA_JAAS_APP_ID',
	'TELECONSULTA_JAAS_KID',
	'TELECONSULTA_JAAS_PRIVATE_KEY',
	'TELECONSULTA_JITSI_DOMAIN',
	'TELECONSULTA_JITSI_JWT_APP_ID',
	'TELECONSULTA_JITSI_JWT_SECRET',
];

function conEnv(valores, fn) {
	const previo = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
	for (const k of VARS) delete process.env[k];
	Object.assign(process.env, valores);
	try {
		return fn();
	} finally {
		for (const k of VARS) {
			if (previo[k] === undefined) delete process.env[k];
			else process.env[k] = previo[k];
		}
	}
}

const jitsi = require('../src/services/teleconsultaJitsi.service');
const { esAlucinacion } = require('../src/services/teleconsulta.service');

test('sin configuración usa meet.jit.si sin token', () => {
	conEnv({}, () => {
		const c = jitsi.configSala({ sala: 'imedic-1-2-abc', nombre: 'Dra. X', moderador: true });
		assert.equal(c.modo, 'publico');
		assert.equal(c.domain, 'meet.jit.si');
		assert.equal(c.scriptUrl, 'https://meet.jit.si/external_api.js');
		assert.equal(c.roomName, 'imedic-1-2-abc');
		assert.equal(c.jwt, null);
	});
});

test('Jitsi propio firma HS256 por sala, moderador solo para el profesional', () => {
	conEnv(
		{
			TELECONSULTA_JITSI_DOMAIN: 'https://meet.clinica.com/',
			TELECONSULTA_JITSI_JWT_APP_ID: 'imedic',
			TELECONSULTA_JITSI_JWT_SECRET: 's3cr3t',
		},
		() => {
			const prof = jitsi.configSala({ sala: 'sala-a', nombre: 'Dr', moderador: true });
			const pac = jitsi.configSala({ sala: 'sala-a', nombre: 'Juan', moderador: false });
			assert.equal(prof.domain, 'meet.clinica.com');
			const dp = jwt.verify(prof.jwt, 's3cr3t', { algorithms: ['HS256'], audience: 'imedic' });
			const dq = jwt.verify(pac.jwt, 's3cr3t', { algorithms: ['HS256'], audience: 'imedic' });
			assert.equal(dp.room, 'sala-a');
			assert.equal(dp.sub, 'meet.jitsi');
			assert.equal(dp.context.user.moderator, true);
			assert.equal(dq.context.user.moderator, false);
		},
	);
});

test('JaaS firma RS256 con kid y antepone el app id a la sala', () => {
	const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n');
	conEnv(
		{
			TELECONSULTA_JAAS_APP_ID: 'vpaas-magic-cookie-abc',
			TELECONSULTA_JAAS_KID: 'vpaas-magic-cookie-abc/k1',
			TELECONSULTA_JAAS_PRIVATE_KEY: pem,
		},
		() => {
			const c = jitsi.configSala({ sala: 'sala-b', nombre: 'Dr', moderador: false });
			assert.equal(c.modo, 'jaas');
			assert.equal(c.roomName, 'vpaas-magic-cookie-abc/sala-b');
			assert.equal(c.scriptUrl, 'https://8x8.vc/vpaas-magic-cookie-abc/external_api.js');
			const full = jwt.verify(c.jwt, publicKey, { algorithms: ['RS256'], complete: true });
			assert.equal(full.header.kid, 'vpaas-magic-cookie-abc/k1');
			assert.equal(full.payload.sub, 'vpaas-magic-cookie-abc');
			assert.equal(full.payload.room, 'sala-b');
			assert.equal(full.payload.context.user.moderator, 'false');
		},
	);
});

test('enlace del paciente: ida y vuelta, y no se acepta un token de sesión', () => {
	const t = jitsi.firmarLinkPaciente({ idEmpresa: 7, idTeleconsulta: 42 });
	assert.deepEqual(jitsi.verificarLinkPaciente(t), { idEmpresa: 7, idTeleconsulta: 42 });
	assert.equal(jitsi.verificarLinkPaciente(t + 'x'), null);
	assert.equal(jitsi.verificarLinkPaciente(''), null);

	const { JWT_SECRET } = require('../src/config/jwt');
	const sesion = jwt.sign({ e: 7, tc: 42, aud: 'imedic-teleconsulta-paciente' }, JWT_SECRET);
	assert.equal(jitsi.verificarLinkPaciente(sesion), null);
});

test('las salas son únicas y no adivinables', () => {
	const a = jitsi.nuevaSala(3, 100);
	const b = jitsi.nuevaSala(3, 100);
	assert.match(a, /^imedic-3-100-[0-9a-f]{12}$/);
	assert.notEqual(a, b);
});

test('descarta alucinaciones típicas de Whisper sobre silencio', () => {
	assert.equal(esAlucinacion(''), true);
	assert.equal(esAlucinacion('Subtítulos realizados por la comunidad de Amara.org'), true);
	assert.equal(esAlucinacion('¡Suscríbete al canal!'), true);
	assert.equal(esAlucinacion('Me duele la cabeza desde ayer.'), false);
});
