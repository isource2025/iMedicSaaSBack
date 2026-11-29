const botAgenda = require('../services/botAgenda.service');
const botOpenai = require('../services/botOpenai.service');
const botResponder = require('../services/botResponder.service');
const botConversacion = require('../services/botConversacion.service');
const { mapBotError } = require('../utils/botErrorCodes');

function _err(res, err, fallbackCode) {
	const mapped = mapBotError(err, fallbackCode);
	return res.status(mapped.statusCode).json({
		success: false,
		code: err?.code || mapped.code,
		mensaje: mapped.mensaje,
		mensajeBot: mapped.mensajeBot,
	});
}

async function obtenerConfig(req, res) {
	try {
		const data = await botAgenda.obtenerConfigCompleta();
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

/**
 * Puerta de entrada del chatbot: solo DNI → RENAPER + paciente local.
 */
async function identificar(req, res) {
	try {
		const body = req.body || {};
		const data = await botAgenda.identificarPaciente({
			numeroDocumento: body.numeroDocumento ?? body.dni,
			sexo: body.sexo,
			telefonoWhatsApp: body.telefonoWhatsApp ?? body.telefono,
			crearSiNoExiste: body.crearSiNoExiste === true || body.crearSiNoExiste === 'true',
			idConversacion: body.idConversacion,
		});
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

/** Solo RENAPER (para proxy desde Railway u otro entorno sin acceso directo a MSAL). */
async function renaperLookup(req, res) {
	try {
		const dni = Number(String(req.params.dni || '').trim());
		if (!Number.isFinite(dni) || dni <= 0) {
			return res.status(400).json({ success: false, mensaje: 'DNI inválido' });
		}
		const renaperService = require('../services/renaper.service');
		const result = await renaperService.searchByDni(dni, { debug: false, skipProxy: true, timeoutMs: 20000 });
		if (!result.ok || !result.data) {
			return res.status(404).json({ success: false, reason: result.reason || 'not_found' });
		}
		return res.json({
			success: true,
			persona: result.data,
			sexoDetectado: result.sexoDetectado,
			meta: result.meta || null,
		});
	} catch (err) {
		_err(res, err, 'RENAPER_UNAVAILABLE');
	}
}

async function buscarPacientes(req, res) {
	try {
		const data = await botAgenda.buscarPaciente({
			dni: req.query.dni,
			telefono: req.query.telefono,
		});
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function crearPaciente(req, res) {
	try {
		const data = await botAgenda.crearPacienteBot(req.body || {});
		res.status(201).json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function actualizarCobertura(req, res) {
	try {
		const body = req.body || {};
		const idPaciente = Number(req.params.idPaciente ?? body.idPaciente);
		const obra = body.obraSocial ?? body.cobertura ?? body.obra_social ?? null;
		const nAfiliado =
			body.numeroAfiliado ?? body.nAfiliado ?? body.NumeroSSN ?? body.numero_afiliado ?? null;

		let cobertura;
		if (obra != null && String(obra).trim()) {
			cobertura = await botAgenda.resolverCoberturaDesdeTexto(String(obra).trim());
			if (!cobertura) {
				const e = new Error('Cobertura no reconocida');
				e.statusCode = 404;
				e.code = 'COBERTURA_NO_ENCONTRADA';
				throw e;
			}
		} else if (body.numeroCuenta != null || body.NumeroCuenta != null) {
			const valor = Number(body.numeroCuenta ?? body.NumeroCuenta);
			cobertura = { valor, nombre: String(valor) };
		} else {
			const e = new Error('Indicá obraSocial o numeroCuenta');
			e.statusCode = 400;
			throw e;
		}

		if (!cobertura.omitido && nAfiliado != null && String(nAfiliado).trim()) {
			cobertura.numeroAfiliado = String(nAfiliado).trim();
		}

		const data = await botAgenda.actualizarCoberturaPacienteBot(idPaciente, cobertura);
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function especialidades(req, res) {
	try {
		const data = await botAgenda.listarEspecialidadesBot();
		res.json({ success: true, data: { especialidades: data, siguientePaso: 'ELEGIR_PROFESIONAL' } });
	} catch (err) {
		_err(res, err);
	}
}

async function profesionales(req, res) {
	try {
		const data = await botAgenda.listarProfesionalesBot(
			req.query.especialidad,
			req.query.servicio,
		);
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function disponibilidad(req, res) {
	try {
		const { fecha, servicio, especialidad, matricula } = req.query;
		const esp =
			especialidad != null && especialidad !== '' ? Number(especialidad) : undefined;
		const mat =
			matricula != null && matricula !== '' ? Number(matricula) : undefined;
		const data = await botAgenda.disponibilidadBot(String(fecha || ''), {
			servicio: servicio ? String(servicio).trim() : undefined,
			especialidad: Number.isFinite(esp) ? esp : undefined,
			matricula: Number.isFinite(mat) ? mat : undefined,
		});
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function ticketTurno(req, res) {
	try {
		const data = await botAgenda.obtenerTicketTurno(req.params.idTurno);
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function reservar(req, res) {
	try {
		const codOperador = req.botContext?.codOperador ?? 0;
		const data = await botAgenda.reservarTurno(req.body || {}, codOperador);
		res.status(201).json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function turnosPaciente(req, res) {
	try {
		const proximos = req.query.proximos !== 'false' && req.query.proximos !== '0';
		const data = await botAgenda.consultarTurnosPaciente({
			idPaciente: req.query.idPaciente,
			dni: req.query.dni,
			proximos,
		});
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function cancelar(req, res) {
	try {
		const data = await botAgenda.cancelarTurnoBot(req.body || {});
		res.json({ success: true, data });
	} catch (err) {
		_err(res, err);
	}
}

async function estadoGpt(req, res) {
	res.json({
		success: true,
		data: {
			gptHabilitado: botResponder.gptHabilitado(),
			openaiConfigurado: botOpenai.isConfigured(),
			modelo: botOpenai.getModel(),
		},
	});
}

/** Prueba HTTP: simula mensaje entrante + respuesta GPT (sin Meta si no hay WA config). */
async function responderGpt(req, res) {
	try {
		const body = req.body || {};
		const telefono = body.telefono ?? body.telefonoWhatsApp;
		const mensaje = body.mensaje ?? body.contenido ?? body.text;
		if (!telefono || !mensaje) {
			return res.status(400).json({
				success: false,
				mensaje: 'telefono y mensaje son obligatorios',
			});
		}

		const entrante = await botConversacion.registrarMensajeEntrante({
			telefonoWhatsApp: telefono,
			contenido: mensaje,
			idConversacion: body.idConversacion,
			nombreContacto: body.nombreContacto,
		});

		const botReply = await botResponder.responderMensajeEntrante({
			idEmpresa: req.idEmpresa,
			telefonoWhatsApp: telefono,
			idConversacion: entrante.conversacion.idConversacion,
		});

		res.json({
			success: true,
			data: { entrante, botReply },
		});
	} catch (err) {
		_err(res, err);
	}
}

module.exports = {
	obtenerConfig,
	estadoGpt,
	responderGpt,
	identificar,
	renaperLookup,
	buscarPacientes,
	crearPaciente,
	actualizarCobertura,
	especialidades,
	profesionales,
	disponibilidad,
	reservar,
	turnosPaciente,
	cancelar,
	ticketTurno,
};
