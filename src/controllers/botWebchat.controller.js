const botWebchat = require('../services/botWebchat.service');
const { statusDeError } = require('../utils/httpError');

function _err(res, err) {
	const status = err.statusCode || statusDeError(err) || 500;
	return res.status(status).json({
		success: false,
		code: err.code || undefined,
		mensaje: err.message || 'Error interno',
	});
}

async function infoPublica(req, res) {
	try {
		const data = await botWebchat.obtenerInfoPublica(req.params.token);
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function mensajePublico(req, res) {
	try {
		const body = req.body || {};
		const data = await botWebchat.enviarMensaje({
			publicToken: req.params.token,
			sessionId: body.sessionId,
			mensaje: body.mensaje ?? body.contenido ?? body.text,
			nombreContacto: body.nombreContacto,
		});
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function estadoAdmin(req, res) {
	try {
		if (req.idEmpresa == null) {
			return res.status(400).json({ success: false, mensaje: 'Empresa no identificada' });
		}
		const data = await botWebchat.obtenerEstadoAdmin(req.idEmpresa);
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function regenerarAdmin(req, res) {
	try {
		if (req.idEmpresa == null) {
			return res.status(400).json({ success: false, mensaje: 'Empresa no identificada' });
		}
		const data = await botWebchat.regenerarToken(req.idEmpresa);
		res.json({ success: true, data, mensaje: 'Link regenerado' });
	} catch (err) {
		_err(res, err);
	}
}

async function setActivoAdmin(req, res) {
	try {
		if (req.idEmpresa == null) {
			return res.status(400).json({ success: false, mensaje: 'Empresa no identificada' });
		}
		const activo = req.body?.activo !== false && req.body?.activo !== 0 && req.body?.activo !== '0';
		const data = await botWebchat.setActivo(req.idEmpresa, activo);
		res.json({
			success: true,
			data,
			mensaje: activo ? 'Link público activado' : 'Link público desactivado',
		});
	} catch (err) {
		_err(res, err);
	}
}

module.exports = {
	infoPublica,
	mensajePublico,
	estadoAdmin,
	regenerarAdmin,
	setActivoAdmin,
};
