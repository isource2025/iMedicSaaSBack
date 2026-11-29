const epicrisisService = require('../services/epicrisis.service');
const epicrisisIaService = require('../services/epicrisisIa.service');
const epicrisisIaJobs = require('../services/epicrisisIaJobs.service');
const asistenteAuditoria = require('../asistente/auditoria');
const { requireProfesional, quitarAutorDelBody } = require('../utils/sessionIdentity');
const { statusDeError, mensajeDeError } = require('../utils/httpError');

const listarPorVisita = async (req, res) => {
	try {
		const idVisita = Number(req.params.idVisita);
		if (!Number.isFinite(idVisita) || idVisita <= 0) {
			return res.status(400).json({ success: false, mensaje: 'idVisita inválido' });
		}
		const rows = await epicrisisService.listarPorVisita(idVisita);
		return res.json({ success: true, data: rows || [] });
	} catch (err) {
		console.error('[Epicrisis] listar:', err);
		return res.status(statusDeError(err)).json({
			success: false,
			mensaje: mensajeDeError(err, 'Error al listar epicrisis'),
			error: err.message,
		});
	}
};

const obtenerPorId = async (req, res) => {
	try {
		const id = Number(req.params.id);
		if (!Number.isFinite(id) || id <= 0) {
			return res.status(400).json({ success: false, mensaje: 'ID inválido' });
		}
		const row = await epicrisisService.obtenerPorId(id);
		if (!row) {
			return res.status(404).json({ success: false, mensaje: 'Epicrisis no encontrada' });
		}
		return res.json({ success: true, data: row });
	} catch (err) {
		console.error('[Epicrisis] obtener:', err);
		return res.status(statusDeError(err)).json({
			success: false,
			mensaje: mensajeDeError(err, 'Error al obtener epicrisis'),
			error: err.message,
		});
	}
};

const crear = async (req, res) => {
	try {
		const data = req.body || {};
		quitarAutorDelBody(data);
		const Profecional = requireProfesional(req, res);
		if (Profecional == null) return;
		data.Profecional = Profecional;
		if (!data.IdVisita) {
			return res.status(400).json({ success: false, mensaje: 'IdVisita es requerido' });
		}
		if (!data.Fecha) {
			return res.status(400).json({ success: false, mensaje: 'Fecha es requerida' });
		}
		if (!data.Hora) {
			return res.status(400).json({ success: false, mensaje: 'Hora es requerida' });
		}
		if (!data.IdSector) {
			return res.status(400).json({ success: false, mensaje: 'IdSector es requerido' });
		}
		if (!data.Epicrisis || !String(data.Epicrisis).trim()) {
			return res.status(400).json({ success: false, mensaje: 'Epicrisis es requerida' });
		}
		if (!data.NumeroDocumento) {
			return res.status(400).json({ success: false, mensaje: 'NumeroDocumento es requerido' });
		}

		const { firmarORechazar } = require('../identidad/contrato');
		const firma = firmarORechazar(req, res);
		if (!firma) return;
		data.Profecional = firma.para('imHCEpicrisis.Profecional');

		const resultado = await epicrisisService.crear(data);
		return res.status(201).json({
			success: true,
			data: resultado,
			mensaje: 'Epicrisis creada correctamente',
		});
	} catch (err) {
		console.error('[Epicrisis] crear:', err);
		return res.status(statusDeError(err)).json({
			success: false,
			mensaje: mensajeDeError(err, 'Error al crear epicrisis'),
			error: err.message,
		});
	}
};

const actualizar = async (req, res) => {
	try {
		const id = Number(req.params.id);
		if (!Number.isFinite(id) || id <= 0) {
			return res.status(400).json({ success: false, mensaje: 'ID inválido' });
		}
		const data = req.body || {};
		quitarAutorDelBody(data);
		if (!data.Epicrisis || !String(data.Epicrisis).trim()) {
			return res.status(400).json({ success: false, mensaje: 'Epicrisis es requerida' });
		}
		await epicrisisService.actualizar(id, data);
		return res.json({ success: true, mensaje: 'Epicrisis actualizada correctamente' });
	} catch (err) {
		console.error('[Epicrisis] actualizar:', err);
		return res.status(statusDeError(err)).json({
			success: false,
			mensaje: mensajeDeError(err, 'Error al actualizar epicrisis'),
			error: err.message,
		});
	}
};

const eliminar = async (req, res) => {
	try {
		const id = Number(req.params.id);
		if (!Number.isFinite(id) || id <= 0) {
			return res.status(400).json({ success: false, mensaje: 'ID inválido' });
		}
		await epicrisisService.eliminar(id);
		return res.json({ success: true, mensaje: 'Epicrisis eliminada correctamente' });
	} catch (err) {
		console.error('[Epicrisis] eliminar:', err);
		return res.status(statusDeError(err)).json({
			success: false,
			mensaje: mensajeDeError(err, 'Error al eliminar epicrisis'),
			error: err.message,
		});
	}
};

const generarConIA = async (req, res) => {
	try {
		const idVisita = Number(req.params.idVisita || req.body?.IdVisita);
		if (!Number.isFinite(idVisita) || idVisita <= 0) {
			return res.status(400).json({ success: false, mensaje: 'idVisita inválido' });
		}
		const draft = await epicrisisIaService.generarBorrador(idVisita);
		if (draft.uso) {
			await asistenteAuditoria.registrarConsumoIa({
				req,
				accion: 'EPICRISIS_IA',
				idEntidad: idVisita,
				modelo: draft.uso.modelo,
				usage: draft.uso.usage,
				extra: { fuente: draft.fuente, contextoChars: draft.contextoChars },
			});
		}
		return res.json({
			success: true,
			data: draft,
			mensaje:
				draft.fuente === 'openai'
					? 'Borrador generado con IA — revise antes de guardar'
					: draft.aviso || 'Borrador plantilla generado',
		});
	} catch (err) {
		console.error('[Epicrisis] IA:', err);
		const status = err.statusCode || 500;
		return res.status(status).json({
			success: false,
			mensaje: err.message || 'Error al generar epicrisis con IA',
		});
	}
};

const iniciarGeneracionIA = async (req, res) => {
	try {
		const idVisita = Number(req.params.idVisita || req.body?.IdVisita);
		if (!Number.isFinite(idVisita) || idVisita <= 0) {
			return res.status(400).json({ success: false, mensaje: 'idVisita inválido' });
		}
		const { trabajo, reutilizado } = epicrisisIaJobs.iniciar(req, idVisita);
		return res.status(202).json({ success: true, data: trabajo, reutilizado });
	} catch (err) {
		console.error('[Epicrisis] IA iniciar:', err);
		return res.status(err.statusCode || 500).json({
			success: false,
			mensaje: err.message || 'No se pudo iniciar la generación con IA',
		});
	}
};

const estadoGeneracionIA = async (req, res) => {
	const trabajo = epicrisisIaJobs.obtener(req, req.params.idTrabajo);
	if (!trabajo) {
		return res.status(404).json({
			success: false,
			mensaje: 'La generación ya no está disponible (venció o se reinició el servidor)',
		});
	}
	return res.json({ success: true, data: trabajo });
};

module.exports = {
	listarPorVisita,
	obtenerPorId,
	crear,
	actualizar,
	eliminar,
	generarConIA,
	iniciarGeneracionIA,
	estadoGeneracionIA,
};
