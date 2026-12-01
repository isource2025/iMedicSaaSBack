/**
 * Detector de bugs: toda respuesta 5xx, 400 o 422 de la API se reporta al
 * bugbot. Montar en `/api` ANTES de las rutas (incluida `/api/auth`).
 *
 * Del request solo viaja el patrón de la ruta y el mensaje de error; nunca el
 * body. El bugbot vuelve a limpiar números largos, mails y tokens.
 */
const reporteErrores = require('../services/reporteErrores.service');
const timing = require('../context/requestTiming');

const STATUS_REPORTADOS = (s) => s >= 500 || s === 400 || s === 422;
const EXCLUIDAS = [/^\/api\/errores-cliente(\/|$)/, /^\/api\/health(\/|$)/];

function pathSinQuery(req) {
	return String(req.originalUrl || req.url || '').split('?')[0];
}

/** Patrón Express (`/api/evoluciones/:id`) si la ruta matcheó; si no, el path con ids. */
function patronRuta(req) {
	if (req.route?.path && typeof req.route.path === 'string') return `${req.baseUrl || ''}${req.route.path}`;
	return pathSinQuery(req).replace(/\/\d+(?=\/|$)/g, '/:id');
}

function mensajeDe(cuerpo) {
	if (!cuerpo || typeof cuerpo !== 'object') return typeof cuerpo === 'string' ? cuerpo : '';
	const m = cuerpo.mensaje ?? cuerpo.message ?? cuerpo.error ?? cuerpo.detalle;
	return typeof m === 'string' ? m : m ? JSON.stringify(m) : '';
}

/** Usuario de red; si el JWT no lo trae, el Valor de imPersonal. */
function usuarioDe(req) {
	if (req.botContext) return 'bot';
	const u = req.auth?.usuario;
	if (u?.username) return u.username;
	return req.valorPersonal ? `personal ${req.valorPersonal}` : null;
}

function reporteErroresHttp(req, res, next) {
	if (EXCLUIDAS.some((re) => re.test(pathSinQuery(req)))) return next();

	const contexto = timing.store();
	let cuerpo = null;
	const jsonOriginal = res.json;
	res.json = function (c) {
		cuerpo = c;
		return jsonOriginal.call(this, c);
	};

	res.on('finish', () => {
		if (!STATUS_REPORTADOS(res.statusCode)) return;
		const err = res.locals.errorParaReporte;
		const r = timing.resumen(contexto) || {};
		reporteErrores.reportar({
			metodo: req.method,
			ruta: patronRuta(req),
			status: res.statusCode,
			mensaje: mensajeDe(cuerpo) || err?.message || `HTTP ${res.statusCode}`,
			stack: err?.stack || null,
			pantalla: req.headers['x-imedic-pantalla'] || null,
			empresa: req.idEmpresa || null,
			usuario: usuarioDe(req),
			rol: req.rolNombre || null,
			requestId: r.requestId || req.requestId || null,
			duracionMs: r.duracionMs ?? null,
			consultas: r.consultas || null,
			rastro: r.rastro || [],
		});
	});

	return next();
}

module.exports = { reporteErroresHttp, patronRuta, mensajeDe };
