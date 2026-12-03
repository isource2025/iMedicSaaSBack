/**
 * Middleware de "propiedad del registro" para las secciones de Internación.
 *
 * Uso: `router.put('/:id', requireAuth, requirePropietario(opcionesTabla), controller.actualizar)`
 *
 * Verifica que el usuario logueado sea el mismo que creó el registro.
 * Si el campo de autoría no existe (tablas legacy), deja pasar (`failSafe = true`).
 *
 * Bypass de autoría (permiso, no nombre de rol):
 *   - Gestión médica / docs: `INTERNACION.REGISTROS.EDITAR_AJENOS`
 *   - Gestión enfermería: `INTERNACION.REGISTROS_ENFERMERIA.EDITAR_AJENOS`
 *     (también acepta REGISTROS.EDITAR_AJENOS por compatibilidad admin clínico)
 */
const { executeQuery } = require('../models/db');
const { claveDe } = require('../identidad/contrato');
const {
	resolveCodOperador,
	resolveValorPersonal,
	resolveMatricula,
} = require('../utils/sessionIdentity');
const { reqTienePermiso } = require('./requirePermiso.middleware');

const PERMISO_EDITAR_AJENOS = 'INTERNACION.REGISTROS.EDITAR_AJENOS';
const PERMISO_EDITAR_AJENOS_ENFERMERIA = 'INTERNACION.REGISTROS_ENFERMERIA.EDITAR_AJENOS';

/**
 * ¿Puede editar registros ajenos con el permiso indicado?
 * Para el permiso de enfermería también acepta el de gestión médica (admin clínico).
 */
async function puedeEditarAjenos(req, permiso = PERMISO_EDITAR_AJENOS) {
	try {
		if (await reqTienePermiso(req, permiso)) return true;
		if (
			permiso === PERMISO_EDITAR_AJENOS_ENFERMERIA &&
			(await reqTienePermiso(req, PERMISO_EDITAR_AJENOS))
		) {
			return true;
		}
		return false;
	} catch (err) {
		console.warn('[propietario.middleware] puedeEditarAjenos:', err.message);
		return false;
	}
}

/** ¿Puede editar registros clínicos ajenos de gestión médica? (antes: rol ADMIN). */
async function esAdminClinico(req) {
	return puedeEditarAjenos(req, PERMISO_EDITAR_AJENOS);
}

/** ¿Puede editar registros ajenos de gestión enfermería? */
async function puedeEditarAjenosEnfermeria(req) {
	return puedeEditarAjenos(req, PERMISO_EDITAR_AJENOS_ENFERMERIA);
}

function clavesPropias(req) {
	return [resolveCodOperador(req), resolveValorPersonal(req), resolveMatricula(req)].filter(
		(n) => n != null && Number(n) > 0,
	);
}

function coincideAutor(autor, identificadorSesion, req) {
	const n = Number(autor);
	if (!Number.isFinite(n)) return false;
	if (identificadorSesion != null && n === Number(identificadorSesion)) return true;
	return clavesPropias(req).some((k) => Number(k) === n);
}

function resolverIdentificadorSesion(req, { autorEsMatricula, tabla, autorCol }) {
	try {
		const clave = claveDe(`${tabla}.${autorCol}`);
		if (clave === 'operador') return resolveCodOperador(req);
		if (clave === 'ficha') return resolveValorPersonal(req);
		if (clave === 'matricula') return resolveMatricula(req);
	} catch {
		/* columna fuera del contrato: se usa el criterio de la ruta */
	}
	if (autorEsMatricula) return resolveMatricula(req);
	return resolveCodOperador(req);
}

/**
 * Misma regla que el middleware, sin `res`: la usa también el asistente.
 * @returns {Promise<{ ok: true } | { ok: false, status: number, mensaje: string, codigoError?: string }>}
 *
 * `ajenosSoloEdicion`: el permiso de enfermería solo bypassa PUT/PATCH; en DELETE
 * hace falta `INTERNACION.REGISTROS.EDITAR_AJENOS` (admin clínico médico).
 */
async function verificarPropiedad(
	req,
	{
		tabla,
		pkCol,
		autorCol,
		failSafe = true,
		autorEsMatricula = false,
		permitirAdmin = true,
		permisoEditarAjenos = PERMISO_EDITAR_AJENOS,
		ajenosSoloEdicion = false,
	},
	pkRaw,
) {
	try {
		if (permitirAdmin) {
			const metodo = String(req.method || '').toUpperCase();
			const esBorrado = metodo === 'DELETE';
			if (ajenosSoloEdicion && esBorrado) {
				if (await puedeEditarAjenos(req, PERMISO_EDITAR_AJENOS)) return { ok: true };
			} else if (await puedeEditarAjenos(req, permisoEditarAjenos)) {
				return { ok: true };
			}
		}

		if (!pkRaw) {
			if (failSafe) return { ok: true };
			return { ok: false, status: 400, mensaje: 'ID de registro requerido' };
		}

		let identificadorSesion = resolverIdentificadorSesion(req, { autorEsMatricula, tabla, autorCol });

		if (identificadorSesion == null && autorEsMatricula && req.valorPersonal) {
			const mRows = await executeQuery(
				'SELECT Matricula FROM dbo.imPersonal WHERE Valor = @p0',
				[{ value: Number(req.valorPersonal) }],
			);
			const m = mRows[0]?.Matricula;
			const mNum = m != null && m !== '' ? Number(m) : NaN;
			if (Number.isFinite(mNum) && mNum > 0) {
				identificadorSesion = mNum;
				req.matricula = mNum;
			}
		}

		if (identificadorSesion == null) {
			if (failSafe) return { ok: true };
			return { ok: false, status: 401, mensaje: 'No autenticado' };
		}

		const rows = await executeQuery(
			`SELECT ${autorCol} AS AutorCarga FROM dbo.${tabla} WHERE ${pkCol} = @p0`,
			[{ value: Number(pkRaw) }],
		);

		if (!rows.length) {
			if (failSafe) return { ok: true };
			return { ok: false, status: 404, mensaje: 'Registro no encontrado' };
		}

		const autor = rows[0]?.AutorCarga;
		if (autor == null) {
			if (failSafe) return { ok: true };
			return { ok: false, status: 403, mensaje: 'No es posible verificar la propiedad del registro.' };
		}

		if (coincideAutor(autor, identificadorSesion, req)) return { ok: true };

		return {
			ok: false,
			status: 403,
			mensaje: 'Por restricciones legales, no puede modificar registros creados por otro profesional.',
			codigoError: 'REGISTRO_AJENO',
		};
	} catch (error) {
		console.error('[propietario.middleware]', error);
		if (failSafe) return { ok: true };
		return { ok: false, status: 500, mensaje: 'Error al verificar propiedad del registro' };
	}
}

function requirePropietario(opciones) {
	const pkParam = opciones.pkParam || 'id';
	return async (req, res, next) => {
		const r = await verificarPropiedad(req, opciones, req.params[pkParam]);
		if (r.ok) return next();
		const body = { success: false, mensaje: r.mensaje };
		if (r.codigoError) body.codigoError = r.codigoError;
		return res.status(r.status).json(body);
	};
}

module.exports = {
	requirePropietario,
	verificarPropiedad,
	esAdminClinico,
	puedeEditarAjenos,
	puedeEditarAjenosEnfermeria,
	coincideAutor,
	PERMISO_EDITAR_AJENOS,
	PERMISO_EDITAR_AJENOS_ENFERMERIA,
};
