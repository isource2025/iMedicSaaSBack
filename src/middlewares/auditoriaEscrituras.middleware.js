/**
 * Auditoría automática de escrituras: cada POST/PUT/PATCH/DELETE autenticado
 * que termina bien queda en `imAuditoria` con quién (Valor de imPersonal +
 * nombre al momento de la acción), cuándo, desde dónde y sobre qué.
 *
 * Montar en `/api` DESPUÉS de `apiAuthUnlessPublic` (necesita `req.auth`).
 *
 * Banderas:
 *   - Con permiso (`req.permisoRequerido`, lo deja `requirePermiso`):
 *     'INTERNACION.EVOLUCIONES.CREAR' → Modulo INTERNACION, Entidad EVOLUCIONES, Accion CREAR.
 *   - Sin permiso: Modulo SISTEMA, Entidad = primer tramo de la ruta, Accion según el verbo.
 *
 * Los módulos que ya registran su propio evento con antes/después (roles,
 * convenios, rendiciones…) se siguen registrando igual: este evento es el
 * piso común, el de ellos es el detalle.
 *
 * Del body sólo se guardan los NOMBRES de los campos, nunca los valores: los
 * textos clínicos viven en la base de cada hospital, no en el MySQL central.
 */
const auditoria = require('../services/auditoria.service');
const { getClientIp } = require('../config/security');

const METODOS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const ACCION_POR_METODO = { POST: 'CREAR', PUT: 'EDITAR', PATCH: 'EDITAR', DELETE: 'ELIMINAR' };

/** Escrituras que no cambian datos del sistema o que ya se auditan por su cuenta. */
const EXCLUIDAS = [
	/^\/api\/asistente(\/|$)/, // el chat; lo que confirma vuelve a entrar por la ruta real
	/^\/api\/analytics(\/|$)/,
	/^\/api\/auth(\/|$)/,
];

/** Acciones de permiso que son lecturas aunque viajen por POST (búsquedas, exportes). */
const ACCIONES_LECTURA = new Set(['VER', 'BUSCAR', 'EXPORTAR', 'IMPRIMIR', 'LISTAR']);

const MAX_CAMPOS = 40;

function pathSinQuery(req) {
	return String(req.originalUrl || req.url || '').split('?')[0];
}

/** El bot entra con API key (`req.botContext`), sin JWT: queda con actor nulo, como su consumo de IA. */
function origen(req) {
	if (req.botContext) return 'BOT';
	return req.headers['x-imedic-asistente'] === '1' ? 'ASISTENTE' : 'WEB';
}

/** Mismo criterio que el front (`erroresRecientes.ts`): los números pasan a `:id`. */
function rutaNormalizada(path) {
	return path.replace(/\/\d+(?=\/|$)/g, '/:id');
}

function excluida(path) {
	return EXCLUIDAS.some((re) => re.test(path));
}

function banderas(req, path) {
	const codigo = String(req.permisoRequerido || '').trim();
	const partes = codigo ? codigo.split('.').filter(Boolean) : [];
	if (partes.length >= 3) {
		return {
			modulo: partes[0],
			entidad: partes.slice(1, -1).join('.'),
			accion: partes[partes.length - 1],
		};
	}
	const tramo = path.replace(/^\/api\//, '').split('/')[0] || 'API';
	return {
		modulo: partes[0] || 'SISTEMA',
		entidad: tramo.replace(/-/g, '_'),
		accion: ACCION_POR_METODO[req.method] || req.method,
	};
}

function idDe(obj) {
	if (!obj || typeof obj !== 'object') return null;
	for (const k of ['id', 'Id', 'ID', 'insertId', 'Valor', 'valor']) {
		const v = obj[k];
		if (v != null && v !== '' && (typeof v === 'number' || typeof v === 'string')) return v;
	}
	return null;
}

function idEntidad(req, cuerpoRespuesta) {
	const params = req.params && typeof req.params === 'object' ? Object.values(req.params) : [];
	const delParam = params.find((v) => v != null && v !== '');
	if (delParam != null) return delParam;
	return idDe(cuerpoRespuesta) ?? idDe(cuerpoRespuesta?.data);
}

function nombreActor(auth) {
	const u = auth?.usuario || {};
	const apellido = String(u.apellido || '').trim();
	const nombre = String(u.nombre || '').trim();
	return [apellido, nombre].filter(Boolean).join(', ') || null;
}

function camposDelBody(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
	return Object.keys(body).slice(0, MAX_CAMPOS);
}

function armarEvento(req, res, cuerpoRespuesta) {
	const path = pathSinQuery(req);
	const { modulo, entidad, accion } = banderas(req, path);
	const id = idEntidad(req, cuerpoRespuesta);
	return {
		idEmpresa: req.idEmpresa ?? 0,
		modulo,
		entidad,
		idEntidad: id,
		accion,
		actor: req.valorPersonal ?? null,
		ip: getClientIp(req) || null,
		detalle: {
			origen: origen(req),
			metodo: req.method,
			ruta: rutaNormalizada(path),
			status: res.statusCode,
			permiso: req.permisoRequerido || null,
			actorNombre: nombreActor(req.auth),
			usuario: req.auth?.usuario?.username || null,
			rol: req.rolNombre || null,
			sector: req.idSector || null,
			campos: camposDelBody(req.body),
		},
	};
}

function auditoriaEscrituras(req, res, next) {
	if (!METODOS.has(req.method) || excluida(pathSinQuery(req))) return next();

	let cuerpoRespuesta = null;
	const jsonOriginal = res.json;
	res.json = function (cuerpo) {
		cuerpoRespuesta = cuerpo;
		return jsonOriginal.call(this, cuerpo);
	};

	res.on('finish', () => {
		if (res.statusCode >= 400) return;
		if (!req.auth && !req.botContext) return;
		const accionPermiso = String(req.permisoRequerido || '').split('.').pop();
		if (ACCIONES_LECTURA.has(accionPermiso)) return;
		auditoria.registrarSeguro(armarEvento(req, res, cuerpoRespuesta));
	});

	return next();
}

module.exports = { auditoriaEscrituras, armarEvento, banderas, rutaNormalizada };
