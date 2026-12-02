const multer = require('multer');
const teleconsultaService = require('../services/teleconsulta.service');
const jitsi = require('../services/teleconsultaJitsi.service');
const { runWithTenant } = require('../context/tenantContext');
const { reqTienePermiso } = require('../middlewares/requirePermiso.middleware');
const { resolverMatriculaTenant } = require('../utils/matriculaTenant');

const MAX_BYTES_SEGMENTO = Number(process.env.TELECONSULTA_MAX_AUDIO_BYTES) || 4 * 1024 * 1024;

const uploadAudio = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: MAX_BYTES_SEGMENTO, files: 1 },
	fileFilter: (req, file, cb) => {
		if (/^(audio|video)\/(webm|ogg|mp4|mpeg|wav|x-wav|aac|m4a|x-m4a)/i.test(file.mimetype || '')) {
			return cb(null, true);
		}
		const e = new Error('Formato de audio no soportado');
		e.statusCode = 400;
		return cb(e);
	},
}).single('audio');

function _err(res, e) {
	const status = e.statusCode || (e.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
	res.status(status).json({ success: false, mensaje: e.message || 'Error interno', code: e.code });
}

/** Matrícula propia si el usuario solo puede operar su agenda; null si gestiona todas. */
async function _matriculaPropia(req) {
	const solo = await reqTienePermiso(req, 'TURNOS.AGENDA.SOLO_PROPIA');
	const gestiona = await reqTienePermiso(req, 'TURNOS.AGENDA.GESTIONAR');
	if (!solo || gestiona) return null;
	const deTenant = req.valorPersonal != null ? await resolverMatriculaTenant(req.valorPersonal) : null;
	return deTenant || Number(req.matricula) || -1;
}

async function _verificarAlcance(req, idTeleconsulta) {
	const propia = await _matriculaPropia(req);
	if (propia == null) return;
	const prof = await teleconsultaService.profesionalDe(idTeleconsulta);
	if (prof !== propia) {
		const e = new Error('La teleconsulta no pertenece a tu agenda');
		e.statusCode = 403;
		throw e;
	}
}

function _subirAudio(req, res) {
	return new Promise((resolve, reject) => {
		uploadAudio(req, res, (err) => (err ? reject(err) : resolve()));
	});
}

async function abrirPorTurno(req, res) {
	try {
		const data = await teleconsultaService.abrirPorTurno({
			idTurno: Number(req.params.idTurno),
			matriculaPropia: await _matriculaPropia(req),
			valorPersonal: req.valorPersonal,
			nombreUsuario: String(req.body?.nombre || '').trim().slice(0, 80),
		});
		res.json({ success: true, data });
	} catch (e) {
		_err(res, e);
	}
}

async function subirAudioProfesional(req, res) {
	const idEmpresa = req.idEmpresa;
	try {
		await _subirAudio(req, res);
		await runWithTenant(idEmpresa, async () => {
			const idTeleconsulta = Number(req.params.idTeleconsulta);
			await _verificarAlcance(req, idTeleconsulta);
			const data = await teleconsultaService.agregarSegmentoAudio({
				idTeleconsulta,
				rol: 'PROFESIONAL',
				buffer: req.file?.buffer,
				mimeType: req.file?.mimetype,
				duracionMs: req.body?.duracionMs,
			});
			res.json({ success: true, data });
		});
	} catch (e) {
		_err(res, e);
	}
}

async function obtenerTranscripcion(req, res) {
	try {
		const idTeleconsulta = Number(req.params.idTeleconsulta);
		await _verificarAlcance(req, idTeleconsulta);
		const data = await teleconsultaService.obtenerTranscripcion(idTeleconsulta);
		res.json({ success: true, data });
	} catch (e) {
		_err(res, e);
	}
}

async function finalizar(req, res) {
	try {
		const idTeleconsulta = Number(req.params.idTeleconsulta);
		await _verificarAlcance(req, idTeleconsulta);
		const data = await teleconsultaService.finalizar(idTeleconsulta);
		res.json({ success: true, data });
	} catch (e) {
		_err(res, e);
	}
}

function _linkPaciente(req, res) {
	const link = jitsi.verificarLinkPaciente(req.params.token);
	if (!link || !link.idEmpresa) {
		res.status(404).json({ success: false, mensaje: 'Enlace de teleconsulta inválido o vencido' });
		return null;
	}
	return link;
}

async function abrirPaciente(req, res) {
	const link = _linkPaciente(req, res);
	if (!link) return;
	try {
		const data = await runWithTenant(link.idEmpresa, () =>
			teleconsultaService.abrirParaPaciente(link.idTeleconsulta),
		);
		res.json({ success: true, data });
	} catch (e) {
		_err(res, e);
	}
}

async function subirAudioPaciente(req, res) {
	const link = _linkPaciente(req, res);
	if (!link) return;
	try {
		await _subirAudio(req, res);
		const data = await runWithTenant(link.idEmpresa, () =>
			teleconsultaService.agregarSegmentoAudio({
				idTeleconsulta: link.idTeleconsulta,
				rol: 'PACIENTE',
				buffer: req.file?.buffer,
				mimeType: req.file?.mimetype,
				duracionMs: req.body?.duracionMs,
			}),
		);
		res.json({ success: true, data });
	} catch (e) {
		_err(res, e);
	}
}

module.exports = {
	abrirPorTurno,
	subirAudioProfesional,
	obtenerTranscripcion,
	finalizar,
	abrirPaciente,
	subirAudioPaciente,
};
