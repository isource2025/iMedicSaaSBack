/**
 * Errores que solo ve el navegador (JavaScript, pantalla rota, sin respuesta
 * del servidor). Requiere sesión: el usuario y la empresa salen del JWT, no del body.
 */
const express = require('express');
const reporteErrores = require('../services/reporteErrores.service');

const router = express.Router();

const TIPOS = new Set(['js', 'pantalla', 'red', 'ui']);
const MAX_POR_LOTE = 20;
const MAX_POR_MINUTO = 30;
const VENTANA_MS = 60 * 1000;
const MAX_RASTRO = 25;
const porUsuario = new Map();

function texto(v, max) {
	return typeof v === 'string' ? v.slice(0, max) : null;
}

/** Límite simple por usuario: un loop de errores en un navegador no inunda al bugbot. */
function cupo(clave, pedidos) {
	const ahora = Date.now();
	const r = porUsuario.get(clave);
	if (!r || ahora - r.desde > VENTANA_MS) {
		porUsuario.set(clave, { desde: ahora, n: pedidos });
		return pedidos;
	}
	const libres = Math.max(0, MAX_POR_MINUTO - r.n);
	r.n += Math.min(pedidos, libres);
	return Math.min(pedidos, libres);
}

router.post('/', (req, res) => {
	const eventos = Array.isArray(req.body?.eventos) ? req.body.eventos.slice(0, MAX_POR_LOTE) : [];
	const clave = `${req.idEmpresa || 0}:${req.valorPersonal || 0}`;
	const permitidos = cupo(clave, eventos.length);
	for (const e of eventos.slice(0, permitidos)) {
		if (!e || !TIPOS.has(e.tipo)) continue;
		reporteErrores.reportar({
			fuente: 'front',
			tipo: e.tipo,
			metodo: texto(e.metodo, 7),
			ruta: texto(e.ruta, 200),
			status: Number(e.status) || 0,
			mensaje: texto(e.mensaje, 500),
			stack: texto(e.stack, 3000),
			pantalla: texto(e.pantalla, 200),
			version: texto(e.version, 40),
			requestId: texto(e.requestId, 40),
			rastro: Array.isArray(e.rastro) ? e.rastro.slice(-MAX_RASTRO).map((l) => texto(l, 200)).filter(Boolean) : [],
			empresa: req.idEmpresa || null,
			usuario: reporteErrores.usuarioDe(req),
			rol: req.rolNombre || null,
		});
	}
	res.status(202).json({ success: true });
});

module.exports = router;
