/**
 * Generación de epicrisis IA en segundo plano.
 *
 * Una internación larga tarda cerca de un minuto: si la generación viaja en una sola petición,
 * cualquier corte (redeploy, red móvil, pestaña en segundo plano) la pierde. El cliente inicia un
 * trabajo, recibe su id y consulta el progreso; el resultado queda disponible un rato para que el
 * profesional lo abra cuando quiera.
 *
 * El registro vive en memoria del proceso: si el servidor se reinicia el trabajo se pierde y el
 * cliente recibe 404 al consultar (y puede volver a iniciarlo).
 */
const crypto = require('crypto');
const epicrisisIaService = require('./epicrisisIa.service');
const asistenteAuditoria = require('../asistente/auditoria');
const { ensureTenantFromReq } = require('../context/tenantContext');

/** Tiempo que se conserva un trabajo terminado para poder abrir su resultado. */
const TTL_TERMINADO_MS = 2 * 60 * 60 * 1000;
/** Un trabajo que no termina en este tiempo se da por fallido (no debería pasar: cada llamada tiene timeout). */
const MAX_DURACION_MS = 15 * 60 * 1000;

const trabajos = new Map();

function duenoDe(req) {
	const persona = req.valorPersonal ?? req.auth?.sessionId ?? 'anon';
	return `${req.idEmpresa ?? 0}:${persona}`;
}

function limpiarVencidos() {
	const ahora = Date.now();
	for (const [id, t] of trabajos) {
		if (t.estado === 'procesando' && ahora - t.creado > MAX_DURACION_MS) {
			t.estado = 'error';
			t.error = 'La generación excedió el tiempo máximo';
			t.actualizado = ahora;
		}
		if (t.estado !== 'procesando' && ahora - t.actualizado > TTL_TERMINADO_MS) trabajos.delete(id);
	}
}

setInterval(limpiarVencidos, 60 * 1000).unref();

/** Vista pública del trabajo (sin datos internos de autoría). */
function vista(t) {
	return {
		id: t.id,
		idVisita: t.idVisita,
		estado: t.estado,
		progreso: t.progreso,
		etapa: t.etapa,
		detalle: t.detalle || null,
		creado: new Date(t.creado).toISOString(),
		actualizado: new Date(t.actualizado).toISOString(),
		resultado: t.estado === 'listo' ? t.resultado : null,
		error: t.estado === 'error' ? t.error : null,
	};
}

async function correr(t, req) {
	try {
		const draft = await epicrisisIaService.generarBorrador(t.idVisita, {
			onProgreso: ({ progreso, etapa, detalle }) => {
				// El progreso nunca retrocede (la redacción puede estimar distinto que la etapa anterior).
				t.progreso = Math.max(t.progreso, Math.min(99, progreso));
				t.etapa = etapa;
				t.detalle = detalle || null;
				t.actualizado = Date.now();
			},
		});
		if (draft.uso) {
			await asistenteAuditoria
				.registrarConsumoIa({
					req,
					accion: 'EPICRISIS_IA',
					idEntidad: t.idVisita,
					modelo: draft.uso.modelo,
					usage: draft.uso.usage,
					extra: { fuente: draft.fuente, contextoChars: draft.contextoChars, segundoPlano: true },
				})
				.catch(() => {});
		}
		t.resultado = draft;
		t.estado = 'listo';
		t.progreso = 100;
		t.etapa = 'Epicrisis lista';
		t.detalle = null;
	} catch (err) {
		console.error('[Epicrisis] IA (segundo plano):', err);
		t.estado = 'error';
		t.error = err?.message || 'Error al generar epicrisis con IA';
	}
	t.actualizado = Date.now();
}

/**
 * Inicia (o reutiliza, si ya hay uno en curso del mismo usuario para la visita) un trabajo.
 * @returns {{ trabajo: object, reutilizado: boolean }}
 */
function iniciar(req, idVisita) {
	limpiarVencidos();
	const dueno = duenoDe(req);
	for (const t of trabajos.values()) {
		if (t.dueno === dueno && t.idVisita === idVisita && t.estado === 'procesando') {
			return { trabajo: vista(t), reutilizado: true };
		}
	}
	const ahora = Date.now();
	const t = {
		id: crypto.randomUUID(),
		idVisita,
		dueno,
		estado: 'procesando',
		progreso: 1,
		etapa: 'Iniciando',
		detalle: null,
		creado: ahora,
		actualizado: ahora,
		resultado: null,
		error: null,
	};
	trabajos.set(t.id, t);
	// El trabajo sigue después de responder: se ancla al tenant del request para las consultas SQL.
	ensureTenantFromReq(req, () => correr(t, req)).catch(() => {});
	return { trabajo: vista(t), reutilizado: false };
}

/** Trabajo del usuario o null (no existe, venció, o es de otra persona). */
function obtener(req, id) {
	const t = trabajos.get(String(id || ''));
	if (!t || t.dueno !== duenoDe(req)) return null;
	return vista(t);
}

module.exports = {
	iniciar,
	obtener,
	// tests
	_trabajos: trabajos,
};
