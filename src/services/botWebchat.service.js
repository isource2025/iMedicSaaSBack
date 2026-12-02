/**
 * Canal web público del bot de turnos (link compartible, sin IDs de prueba Meta).
 * Token por empresa en imBotConfig + índice MySQL central (como el turnero).
 */
const crypto = require('crypto');
const { isAuthCentralEnabled, getAuthCentralPool } = require('../config/authCentralDb');
const { runWithTenant } = require('../context/tenantContext');
const botConfig = require('./botConfig.service');
const botConversacion = require('./botConversacion.service');
const botResponder = require('./botResponder.service');

const CLAVE_TOKEN = 'webchat_public_token';
const CLAVE_ACTIVO = 'webchat_publico_activo';

let tableReady = false;

function newToken() {
	return crypto.randomBytes(24).toString('hex');
}

function normalizarSessionId(sessionId) {
	const s = String(sessionId || '')
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]/g, '');
	if (s.length < 8 || s.length > 80) return null;
	return s;
}

/** Teléfono sintético numérico estable por token+sesión (no es WhatsApp real). */
function telefonoDesdeSesion(publicToken, sessionId) {
	const digest = crypto
		.createHash('sha256')
		.update(`${publicToken}:${sessionId}`)
		.digest('hex')
		.replace(/\D/g, '');
	const digits = (digest + '00000000').slice(0, 8);
	return `54900${digits}`;
}

async function ensureIndexTable() {
	if (!isAuthCentralEnabled()) return false;
	if (tableReady) return true;
	try {
		const pool = await getAuthCentralPool();
		await pool.query(`
      CREATE TABLE IF NOT EXISTS imBotWebchatTokens (
        PublicToken VARCHAR(64) NOT NULL PRIMARY KEY,
        IdEmpresa INT NOT NULL,
        Activo TINYINT(1) NOT NULL DEFAULT 1,
        FechaModificacion DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX IX_imBotWebchatTokens_Empresa (IdEmpresa)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
		tableReady = true;
		return true;
	} catch (e) {
		console.warn('[bot-webchat] No se pudo crear imBotWebchatTokens:', e.message);
		return false;
	}
}

async function upsertTokenIndex(publicToken, idEmpresa, activo = true) {
	const token = String(publicToken || '').trim();
	const id = Number(idEmpresa);
	if (!token || !Number.isFinite(id) || id <= 0) return;
	const ok = await ensureIndexTable();
	if (!ok) return;
	try {
		const pool = await getAuthCentralPool();
		await pool.query(
			`INSERT INTO imBotWebchatTokens (PublicToken, IdEmpresa, Activo)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE IdEmpresa = VALUES(IdEmpresa), Activo = VALUES(Activo),
         FechaModificacion = CURRENT_TIMESTAMP`,
			[token, id, activo ? 1 : 0],
		);
	} catch (e) {
		console.warn('[bot-webchat] upsertTokenIndex:', e.message);
	}
}

async function removeTokenIndex(publicToken) {
	const token = String(publicToken || '').trim();
	if (!token) return;
	const ok = await ensureIndexTable();
	if (!ok) return;
	try {
		const pool = await getAuthCentralPool();
		await pool.query(`DELETE FROM imBotWebchatTokens WHERE PublicToken = ?`, [token]);
	} catch {
		/* ignore */
	}
}

async function resolveEmpresaByToken(publicToken) {
	const token = String(publicToken || '').trim();
	if (!token) return null;

	const ok = await ensureIndexTable();
	if (ok) {
		try {
			const pool = await getAuthCentralPool();
			const [rows] = await pool.query(
				`SELECT IdEmpresa, Activo FROM imBotWebchatTokens WHERE PublicToken = ? LIMIT 1`,
				[token],
			);
			if (rows?.length) {
				if (!rows[0].Activo) return null;
				const id = Number(rows[0].IdEmpresa);
				if (Number.isFinite(id) && id > 0) return id;
			}
		} catch {
			/* fallback below */
		}
	}

	const fallbackEmpresa = Number(process.env.BOT_EMPRESA_ID || 0);
	if (Number.isFinite(fallbackEmpresa) && fallbackEmpresa > 0) {
		const found = await runWithTenant(fallbackEmpresa, async () => {
			const map = await botConfig.getDbConfigMap();
			const t = String(map[CLAVE_TOKEN] || '').trim();
			const activo = map[CLAVE_ACTIVO];
			const enabled = activo === true || activo === 1 || activo === '1' || activo === 'true' || activo == null;
			return t && t === token && enabled;
		});
		if (found) return fallbackEmpresa;
	}

	return null;
}

async function obtenerEstadoAdmin(idEmpresa) {
	const id = Number(idEmpresa);
	if (!Number.isFinite(id) || id <= 0) {
		const err = new Error('Empresa inválida');
		err.statusCode = 400;
		throw err;
	}

	return runWithTenant(id, async () => {
		const map = await botConfig.getDbConfigMap();
		let token = String(map[CLAVE_TOKEN] || '').trim();
		let activo = map[CLAVE_ACTIVO];
		if (activo == null) activo = true;
		else activo = activo === true || activo === 1 || activo === '1' || activo === 'true';

		if (!token) {
			token = newToken();
			await botConfig.upsertConfigClave(CLAVE_TOKEN, token, 'string');
			await botConfig.upsertConfigClave(CLAVE_ACTIVO, 'true', 'bool');
			activo = true;
		}

		await upsertTokenIndex(token, id, activo);

		const cfg = await botConfig.getBotConfig();
		return {
			activo,
			publicToken: token,
			nombreInstitucion: cfg.nombreInstitucion || 'iMedic',
			path: `/bot/${token}`,
		};
	});
}

async function regenerarToken(idEmpresa) {
	const id = Number(idEmpresa);
	if (!Number.isFinite(id) || id <= 0) {
		const err = new Error('Empresa inválida');
		err.statusCode = 400;
		throw err;
	}

	return runWithTenant(id, async () => {
		const map = await botConfig.getDbConfigMap();
		const old = String(map[CLAVE_TOKEN] || '').trim();
		const token = newToken();
		await botConfig.upsertConfigClave(CLAVE_TOKEN, token, 'string');
		await botConfig.upsertConfigClave(CLAVE_ACTIVO, 'true', 'bool');
		if (old) await removeTokenIndex(old);
		await upsertTokenIndex(token, id, true);

		const cfg = await botConfig.getBotConfig();
		return {
			activo: true,
			publicToken: token,
			nombreInstitucion: cfg.nombreInstitucion || 'iMedic',
			path: `/bot/${token}`,
		};
	});
}

async function setActivo(idEmpresa, activo) {
	const id = Number(idEmpresa);
	const on = Boolean(activo);
	return runWithTenant(id, async () => {
		const map = await botConfig.getDbConfigMap();
		let token = String(map[CLAVE_TOKEN] || '').trim();
		if (!token) {
			token = newToken();
			await botConfig.upsertConfigClave(CLAVE_TOKEN, token, 'string');
		}
		await botConfig.upsertConfigClave(CLAVE_ACTIVO, on ? 'true' : 'false', 'bool');
		await upsertTokenIndex(token, id, on);
		return obtenerEstadoAdmin(id);
	});
}

async function obtenerInfoPublica(publicToken) {
	const idEmpresa = await resolveEmpresaByToken(publicToken);
	if (!idEmpresa) {
		const err = new Error('Link del bot no encontrado o desactivado');
		err.statusCode = 404;
		err.code = 'BOT_WEBCHAT_NOT_FOUND';
		throw err;
	}

	return runWithTenant(idEmpresa, async () => {
		const cfg = await botConfig.getBotConfig();
		return {
			nombreInstitucion: cfg.nombreInstitucion || 'iMedic',
			mensajeBienvenida:
				cfg.mensajes?.bienvenida ||
				'Hola, soy el asistente de turnos. Escribime para empezar.',
			gptHabilitado: botResponder.gptHabilitado(),
		};
	});
}

async function enviarMensaje({ publicToken, sessionId, mensaje, nombreContacto }) {
	const idEmpresa = await resolveEmpresaByToken(publicToken);
	if (!idEmpresa) {
		const err = new Error('Link del bot no encontrado o desactivado');
		err.statusCode = 404;
		err.code = 'BOT_WEBCHAT_NOT_FOUND';
		throw err;
	}

	const sid = normalizarSessionId(sessionId);
	if (!sid) {
		const err = new Error('sessionId inválido');
		err.statusCode = 400;
		throw err;
	}

	const texto = String(mensaje || '').trim();
	if (!texto) {
		const err = new Error('El mensaje no puede estar vacío');
		err.statusCode = 400;
		throw err;
	}
	if (texto.length > 2000) {
		const err = new Error('Mensaje demasiado largo');
		err.statusCode = 400;
		throw err;
	}

	const telefono = telefonoDesdeSesion(publicToken, sid);

	return runWithTenant(idEmpresa, async () => {
		const entrante = await botConversacion.registrarMensajeEntrante({
			telefonoWhatsApp: telefono,
			contenido: texto,
			nombreContacto: nombreContacto || 'Web',
		});

		// Sin cola de WhatsApp (debounce 6s): el chat web espera respuesta inmediata.
		const botReply = await botResponder.procesarMensajeEntrante({
			idEmpresa,
			telefonoWhatsApp: telefono,
			idConversacion: entrante.conversacion.idConversacion,
			idMensajePaciente: entrante.mensaje?.idMensaje || null,
			textoEntrada: texto,
			omitirWhatsapp: true,
		});

		return {
			sessionId: sid,
			idConversacion: entrante.conversacion.idConversacion,
			respuesta: botReply?.texto || null,
			respondido: Boolean(botReply?.respondido),
			motivo: botReply?.motivo || null,
		};
	});
}

module.exports = {
	newToken,
	obtenerEstadoAdmin,
	regenerarToken,
	setActivo,
	obtenerInfoPublica,
	enviarMensaje,
	resolveEmpresaByToken,
};
