/**
 * Teleconsulta — proveedor Jitsi embebido (IFrame API).
 *
 * Tres modos, según variables de entorno (de más barato a más controlado):
 *   - publico      → meet.jit.si sin token. Gratis, sin cuenta; Jitsi corta los
 *                    embebidos a los 5 minutos y pide login al moderador. Solo demo.
 *   - jaas         → 8x8 JaaS (Jitsi as a Service). Plan dev gratis (25 usuarios
 *                    activos/mes). Token RS256 firmado con la API key de JaaS.
 *   - autohospedado → Jitsi propio (docker jitsi/web + prosody + jicofo + jvb) con
 *                    AUTH_TYPE=jwt. Token HS256 con app id/secret compartidos,
 *                    mismo esquema que paho_jitsi_televisit_module.
 *
 * El enlace del paciente es un JWT propio (no de Jitsi) firmado con una clave
 * derivada de JWT_SECRET, así nunca sirve como token de sesión del personal.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/jwt');

const TTL_SALA_SEGUNDOS = 6 * 60 * 60;
const NBF_GRACIA_SEGUNDOS = 300;
const TTL_LINK_PACIENTE = process.env.TELECONSULTA_LINK_TTL || '7d';
const AUD_LINK_PACIENTE = 'imedic-teleconsulta-paciente';

function env(nombre) {
	return String(process.env[nombre] || '').trim();
}

function clavePrivadaJaas() {
	return env('TELECONSULTA_JAAS_PRIVATE_KEY').replace(/\\n/g, '\n');
}

function modo() {
	if (env('TELECONSULTA_JAAS_APP_ID') && env('TELECONSULTA_JAAS_KID') && clavePrivadaJaas()) {
		return 'jaas';
	}
	if (env('TELECONSULTA_JITSI_JWT_APP_ID') && env('TELECONSULTA_JITSI_JWT_SECRET')) {
		return 'autohospedado';
	}
	return 'publico';
}

function dominio() {
	const m = modo();
	if (m === 'jaas') return '8x8.vc';
	const d = env('TELECONSULTA_JITSI_DOMAIN') || 'meet.jit.si';
	return d.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function nuevaSala(idEmpresa, idTurno) {
	const azar = crypto.randomBytes(6).toString('hex');
	return `imedic-${Number(idEmpresa) || 0}-${Number(idTurno) || 0}-${azar}`.toLowerCase();
}

function _tokenAutohospedado({ sala, nombre, moderador }) {
	const appId = env('TELECONSULTA_JITSI_JWT_APP_ID');
	const ahora = Math.floor(Date.now() / 1000);
	return jwt.sign(
		{
			iss: appId,
			aud: appId,
			sub: env('TELECONSULTA_JITSI_XMPP_DOMAIN') || 'meet.jitsi',
			room: sala,
			iat: ahora,
			nbf: ahora - NBF_GRACIA_SEGUNDOS,
			exp: ahora + TTL_SALA_SEGUNDOS,
			context: { user: { name: nombre, moderator: Boolean(moderador) } },
		},
		env('TELECONSULTA_JITSI_JWT_SECRET'),
		{ algorithm: 'HS256', noTimestamp: true },
	);
}

function _tokenJaas({ sala, nombre, moderador, idUsuario }) {
	const appId = env('TELECONSULTA_JAAS_APP_ID');
	const ahora = Math.floor(Date.now() / 1000);
	return jwt.sign(
		{
			aud: 'jitsi',
			iss: 'chat',
			sub: appId,
			room: sala,
			nbf: ahora - NBF_GRACIA_SEGUNDOS,
			exp: ahora + TTL_SALA_SEGUNDOS,
			context: {
				user: {
					id: String(idUsuario || nombre),
					name: nombre,
					moderator: moderador ? 'true' : 'false',
				},
				features: {
					livestreaming: 'false',
					recording: 'false',
					transcription: 'false',
					'outbound-call': 'false',
				},
			},
		},
		clavePrivadaJaas(),
		{ algorithm: 'RS256', keyid: env('TELECONSULTA_JAAS_KID'), noTimestamp: true },
	);
}

/**
 * Datos que el navegador necesita para montar `new JitsiMeetExternalAPI(domain, { roomName, jwt })`.
 */
function configSala({ sala, nombre, moderador, idUsuario }) {
	const m = modo();
	const dom = dominio();
	if (m === 'jaas') {
		const appId = env('TELECONSULTA_JAAS_APP_ID');
		return {
			modo: m,
			domain: dom,
			scriptUrl: `https://${dom}/${appId}/external_api.js`,
			roomName: `${appId}/${sala}`,
			jwt: _tokenJaas({ sala, nombre, moderador, idUsuario }),
			displayName: nombre,
		};
	}
	return {
		modo: m,
		domain: dom,
		scriptUrl: `https://${dom}/external_api.js`,
		roomName: sala,
		jwt: m === 'autohospedado' ? _tokenAutohospedado({ sala, nombre, moderador }) : null,
		displayName: nombre,
	};
}

function _claveLinkPaciente() {
	return crypto.createHmac('sha256', JWT_SECRET).update('imedic-teleconsulta-link').digest();
}

function firmarLinkPaciente({ idEmpresa, idTeleconsulta }) {
	return jwt.sign(
		{ e: Number(idEmpresa) || 0, tc: Number(idTeleconsulta) },
		_claveLinkPaciente(),
		{ algorithm: 'HS256', audience: AUD_LINK_PACIENTE, expiresIn: TTL_LINK_PACIENTE },
	);
}

/** @returns {{ idEmpresa: number|null, idTeleconsulta: number } | null} */
function verificarLinkPaciente(token) {
	try {
		const d = jwt.verify(String(token || ''), _claveLinkPaciente(), {
			algorithms: ['HS256'],
			audience: AUD_LINK_PACIENTE,
		});
		const idTeleconsulta = Number(d.tc);
		if (!Number.isFinite(idTeleconsulta) || idTeleconsulta <= 0) return null;
		const idEmpresa = Number(d.e);
		return { idEmpresa: idEmpresa > 0 ? idEmpresa : null, idTeleconsulta };
	} catch {
		return null;
	}
}

module.exports = {
	modo,
	dominio,
	nuevaSala,
	configSala,
	firmarLinkPaciente,
	verificarLinkPaciente,
};
