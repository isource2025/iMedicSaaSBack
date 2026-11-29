/**
 * Agente conversacional de turnos — IA + function-calling.
 *
 * La IA actúa como secretaria: lee el ESTADO editable, usa herramientas (= API interna)
 * y redacta en natural. Sin clasificador ni árbol de reglas por frase.
 */
const botOpenai = require('./botOpenai.service');
const botAgenda = require('./botAgenda.service');
const botConfigService = require('./botConfig.service');
const botConversacion = require('./botConversacion.service');
const botSesionIa = require('./botSesionIa.service');
const { extraerDniDesdeTexto } = require('../utils/botDni');
const diag = require('../utils/diagLog');
const agenteTrace = require('../utils/botAgenteTrace');

const MAX_ITERACIONES_TOOLS = 10;

// ---------------------------------------------------------------------------
// Estado editable (borrador de la gestión)
// ---------------------------------------------------------------------------
function estadoInicial() {
	return {
		paciente: null,
		cobertura: null,
		especialidad: null,
		profesional: null,
		preferencia: null,
		turnoOfrecido: null,
		candidatosProfesionales: [],
		turnosConsultados: [],
		notas: null,
	};
}

function leerEstado(conv) {
	const guardado = conv?.contextoBot?.agente;
	return { ...estadoInicial(), ...(guardado && typeof guardado === 'object' ? guardado : {}) };
}

function snapshotEstado(estado) {
	return {
		paciente: estado.paciente
			? { dni: estado.paciente.dni, nombre: estado.paciente.nombre, confirmado: estado.paciente.confirmado }
			: null,
		cobertura: estado.cobertura
			? {
					nombre: estado.cobertura.nombre || null,
					nAfiliado: estado.cobertura.nAfiliado || null,
					omitido: Boolean(estado.cobertura.omitido),
				}
			: null,
		especialidad: estado.especialidad?.nombre || null,
		profesional: estado.profesional?.nombre || null,
		preferencia: estado.preferencia?.resumen || null,
		turnoOfrecido: estado.turnoOfrecido
			? `${estado.turnoOfrecido.medico} ${estado.turnoOfrecido.fechaLegible} ${estado.turnoOfrecido.hora}`
			: null,
		candidatos: estado.candidatosProfesionales?.length || 0,
		notas: estado.notas || null,
	};
}

function reiniciarEstadoAgente(estado) {
	const limpio = estadoInicial();
	for (const k of Object.keys(estado)) delete estado[k];
	Object.assign(estado, limpio);
}

async function guardarEstado(idConversacion, estado) {
	await botConversacion.guardarContextoBot(idConversacion, { agente: estado });
}

async function aplicarProfesionalElegido(estado, candidato) {
	estado.profesional = {
		matricula: candidato.matricula,
		nombre: candidato.nombre,
		especialidadNombre: candidato.especialidadNombre || null,
	};
	if (candidato.especialidadNombre) {
		const esp = await botAgenda.resolverEspecialidadDesdeTexto(candidato.especialidadNombre);
		if (esp) estado.especialidad = { valor: esp.valor, nombre: esp.nombre };
	} else if (!estado.especialidad?.valor && candidato.matricula) {
		const todos = await botAgenda.listarProfesionalesAgendaGlobal();
		const hit = todos.find((p) => Number(p.matricula) === Number(candidato.matricula));
		if (hit?.especialidad) {
			estado.especialidad = { valor: hit.especialidad, nombre: hit.especialidadNombre };
		}
	}
	estado.candidatosProfesionales = [];
}

async function resolverEspecialidadArg(args, estado) {
	const texto = String(args.especialidad || '').trim();
	if (!texto) return null;
	let esp = await botAgenda.resolverEspecialidadDesdeTexto(texto);
	if (!esp) {
		const intel = await botAgenda.resolverEspecialidadInteligente(texto);
		if (intel?.tipo === 'especialidad') esp = intel.especialidad;
	}
	if (esp) estado.especialidad = { valor: esp.valor, nombre: esp.nombre };
	return esp;
}

async function ejecutarBuscarTurno(args, estado) {
	if (args.especialidad) await resolverEspecialidadArg(args, estado);

	const liberar = args.liberar_profesional === true;
	if (liberar) {
		estado.profesional = null;
		estado.turnoOfrecido = null;
	}

	let matricula = null;
	if (!liberar) {
		matricula = Number(args.profesional_matricula) || estado.profesional?.matricula || null;
	}

	let espValor = estado.especialidad?.valor || null;
	if (!espValor && matricula) {
		const todos = await botAgenda.listarProfesionalesAgendaGlobal();
		const hit = todos.find((p) => Number(p.matricula) === Number(matricula));
		if (hit?.especialidad) {
			espValor = hit.especialidad;
			estado.especialidad = { valor: hit.especialidad, nombre: hit.especialidadNombre };
		}
	}
	if (!espValor) {
		return { error: 'Falta la especialidad o el profesional para buscar turno.' };
	}

	const opciones = {};
	if (matricula) opciones.matricula = matricula;
	if (estado.preferencia?._preferir) opciones.preferir = estado.preferencia._preferir;
	if (estado.preferencia?._excluir) opciones.excluir = estado.preferencia._excluir;

	const intentos = [];
	const probar = async (opts) => {
		let turno = await botAgenda.sugerirPrimerTurnoDisponible(espValor, opts);
		turno = turno ? await botAgenda.validarSugerenciaTurno(turno, espValor) : null;
		return turno;
	};

	let turno = await probar(opciones);

	const tieneFiltroFecha =
		opciones.preferir?.fechaDesde ||
		opciones.preferir?.fechaHasta ||
		(opciones.preferir?.fechas || []).length ||
		(opciones.preferir?.diasSemana || []).length;
	if (!turno && tieneFiltroFecha) {
		const sinFecha = {
			...opciones,
			preferir: {
				franja: opciones.preferir?.franja || null,
				horaDesde: opciones.preferir?.horaDesde || null,
				horaHasta: opciones.preferir?.horaHasta || null,
				fechas: [],
				diasSemana: [],
				fechaDesde: null,
				fechaHasta: null,
			},
		};
		turno = await probar(sinFecha);
		if (turno) intentos.push({ fallback: 'sin_filtro_fecha' });
	}

	if (!turno && matricula) {
		const sinMedico = { ...opciones, matricula: undefined };
		delete sinMedico.matricula;
		turno = await probar(sinMedico);
		if (turno) intentos.push({ fallback: 'otro_profesional_misma_especialidad' });
	}

	if (!turno) {
		estado.turnoOfrecido = null;
		return { encontrado: false, preferencia: estado.preferencia?.resumen || null, intentos };
	}

	estado.turnoOfrecido = turno;
	if (turno.matricula && !estado.profesional?.matricula) {
		estado.profesional = {
			matricula: turno.matricula,
			nombre: turno.medico,
			especialidadNombre: turno.especialidadNombre || estado.especialidad?.nombre,
		};
	}

	return {
		encontrado: true,
		turno: {
			medico: turno.medico,
			especialidad: turno.especialidadNombre,
			dia: turno.diaSemana,
			fecha: turno.fechaLegible,
			hora: turno.hora,
		},
		intentos: intentos.length ? intentos : undefined,
	};
}

// ---------------------------------------------------------------------------
// Catálogo de herramientas
// ---------------------------------------------------------------------------
const TOOLS = [
	{
		type: 'function',
		function: {
			name: 'listar_especialidades',
			description: 'Lista especialidades con agenda. Efecto: ninguno en estado.',
			parameters: { type: 'object', properties: {} },
		},
	},
	{
		type: 'function',
		function: {
			name: 'buscar_profesional',
			description:
				'Busca médicos por apellido/nombre. Efecto: puede setear profesional (único) o candidatosProfesionales (varios).',
			parameters: {
				type: 'object',
				properties: {
					texto: { type: 'string', description: 'Apellido o nombre del médico.' },
				},
				required: ['texto'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'confirmar_profesional_elegido',
			description:
				'Confirma elección desde candidatosProfesionales (indice o matricula). Efecto: fija profesional y limpia candidatos.',
			parameters: {
				type: 'object',
				properties: {
					indice: { type: 'integer' },
					matricula: { type: 'integer' },
				},
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'listar_profesionales_de_especialidad',
			description:
				'Lista profesionales con agenda en una especialidad. Efecto: setea especialidad y candidatosProfesionales.',
			parameters: {
				type: 'object',
				properties: {
					especialidad: { type: 'string', description: 'Ej: cardiología, clínica, odontología.' },
				},
				required: ['especialidad'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'registrar_preferencia_horario',
			description:
				'Interpreta y guarda preferencia de fecha/hora/urgencia ("martes", "lo antes posible", "para antes no hay"). Efecto: setea preferencia.',
			parameters: {
				type: 'object',
				properties: {
					texto: { type: 'string' },
				},
				required: ['texto'],
			},
		},
	},
		{
			type: 'function',
			function: {
				name: 'buscar_turno',
				description:
					'Consulta la agenda real y devuelve el turno libre más cercano. OBLIGATORIO antes de decir al paciente que hay o no hay cupo, o de mencionar fecha/hora concreta. Si el paciente dice "cualquiera", "da igual", "el primero", "con quien sea", "no me importa el médico" → llamá con liberar_profesional=true (no hace falta confirmar uno de candidatosProfesionales). Si rechaza el turno ofrecido o pide "antes"/"más cercano" → registrar_preferencia_horario y volver a llamar (liberar_profesional si pide otro médico). Efecto: setea turnoOfrecido.',
				parameters: {
					type: 'object',
					properties: {
						especialidad: { type: 'string', description: 'Solo si especialidad aún no está en ESTADO.' },
						profesional_matricula: { type: 'number', description: 'Solo si el paciente eligió un médico concreto.' },
						liberar_profesional: {
							type: 'boolean',
							description:
								'true = buscar el turno más cercano en la especialidad sin filtrar por médico (usar cuando dice cualquiera/da igual/el primero o cuando un médico elegido no tiene cupo).',
						},
					},
				},
			},
		},
	{
		type: 'function',
		function: {
			name: 'identificar_paciente',
			description: 'Valida DNI en RENAPER/ficha. Efecto: setea paciente (confirmado=false).',
			parameters: {
				type: 'object',
				properties: { dni: { type: 'string' } },
				required: ['dni'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'confirmar_paciente',
			description: 'Confirma o rechaza identidad mostrada. Efecto: paciente.confirmado.',
			parameters: {
				type: 'object',
				properties: { confirmado: { type: 'boolean' } },
				required: ['confirmado'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'registrar_cobertura_paciente',
			description:
				'Guarda en ficha la obra social y el número de afiliado de la credencial del paciente confirmado. Efecto: setea cobertura y persiste NumeroCuenta + NumeroSSN. NUNCA uses el DNI como numero_afiliado salvo que el paciente diga explícitamente que su nº de afiliado es el DNI. Si es Particular, obra_social="Particular" y omití numero_afiliado.',
			parameters: {
				type: 'object',
				properties: {
					obra_social: {
						type: 'string',
						description: 'Nombre o código de la obra social (ej. InSSSeP, OSDE) o "Particular".',
					},
					numero_afiliado: {
						type: 'string',
						description:
							'Número de afiliado tal como figura en la credencial (no el DNI, salvo indicación explícita del paciente).',
					},
				},
				required: ['obra_social'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'reservar_turno',
			description:
				'Reserva turnoOfrecido para paciente confirmado. Tras el comprobante el sistema limpia el estado para la próxima gestión.',
			parameters: { type: 'object', properties: {} },
		},
	},
	{
		type: 'function',
		function: {
			name: 'consultar_turnos_paciente',
			description: 'Lista turnos vigentes del paciente identificado.',
			parameters: { type: 'object', properties: {} },
		},
	},
	{
		type: 'function',
		function: {
			name: 'cancelar_turno',
			description: 'Cancela un turno listado previamente.',
			parameters: {
				type: 'object',
				properties: { idTurno: { type: 'number' } },
				required: ['idTurno'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'actualizar_notas',
			description: 'Guarda contexto libre en estado.notas (síntomas, urgencia, aclaraciones).',
			parameters: {
				type: 'object',
				properties: { texto: { type: 'string' } },
				required: ['texto'],
			},
		},
	},
];

// ---------------------------------------------------------------------------
// Ejecución de herramientas
// ---------------------------------------------------------------------------
async function ejecutarHerramienta(nombre, args, ctx) {
	const { estado, telefonoWhatsApp, idConversacion } = ctx;
	const t0 = Date.now();
	const estadoAntes = snapshotEstado(estado);

	let resultado;
	switch (nombre) {
		case 'listar_especialidades': {
			const lista = await botAgenda.listarEspecialidadesBot();
			resultado = { especialidades: lista.map((e) => e.nombre) };
			break;
		}

		case 'actualizar_notas': {
			estado.notas = String(args.texto || '').trim() || null;
			resultado = { ok: true, notas: estado.notas };
			break;
		}

		case 'buscar_profesional': {
			const texto = String(args.texto || '').trim();
			if (!texto) {
				resultado = { error: 'Falta el nombre a buscar.' };
				break;
			}
			if (estado.candidatosProfesionales?.length && !estado.profesional?.matricula) {
				resultado = {
					error: 'Hay candidatos pendientes. Usá confirmar_profesional_elegido.',
					candidatos: estado.candidatosProfesionales.map((c, i) => ({
						indice: i + 1,
						matricula: c.matricula,
						nombre: c.nombre,
					})),
				};
				break;
			}
			const analisis = await botAgenda.analizarPedidoTurnoConProfesional(texto, {
				especialidadValor: estado.especialidad?.valor ?? null,
			});
			if (analisis.tipo === 'unico') {
				await aplicarProfesionalElegido(estado, {
					matricula: analisis.profesional.matricula,
					nombre: analisis.profesional.nombre,
					especialidadNombre: analisis.especialidad?.nombre || null,
				});
				resultado = { encontrado: 'unico', profesional: estado.profesional };
				break;
			}
			if (analisis.tipo === 'multiples') {
				estado.candidatosProfesionales = analisis.matches.slice(0, 8).map((m) => ({
						matricula: m.matricula,
						nombre: m.nombre,
						especialidadNombre: m.especialidadNombre || null,
					}));
				resultado = { encontrado: 'multiples', coincidencias: estado.candidatosProfesionales };
				break;
			}
			resultado = { encontrado: 'ninguno', busqueda: analisis.busqueda || texto };
			break;
		}

		case 'confirmar_profesional_elegido': {
			if (!estado.candidatosProfesionales?.length) {
				resultado = { error: 'No hay candidatos pendientes.' };
				break;
			}
			let elegido = null;
			if (args.matricula != null) {
				elegido = estado.candidatosProfesionales.find(
					(c) => Number(c.matricula) === Number(args.matricula),
				);
			}
			if (!elegido && args.indice != null) {
				const idx = Number(args.indice) - 1;
				if (idx >= 0 && idx < estado.candidatosProfesionales.length) elegido = estado.candidatosProfesionales[idx];
			}
			if (!elegido) {
				resultado = {
					error: 'Indice o matricula inválidos.',
					candidatos: estado.candidatosProfesionales.map((c, i) => ({
						indice: i + 1,
						matricula: c.matricula,
						nombre: c.nombre,
					})),
				};
				break;
			}
			await aplicarProfesionalElegido(estado, elegido);
			resultado = { confirmado: true, profesional: estado.profesional };
			break;
		}

		case 'listar_profesionales_de_especialidad': {
			const esp = await resolverEspecialidadArg(args, estado);
			if (!esp) {
				resultado = { error: 'No reconocí esa especialidad.' };
				break;
			}
			const { profesionales } = await botAgenda.listarProfesionalesBot(esp.valor);
			estado.candidatosProfesionales = profesionales.slice(0, 12).map((p) => ({
					matricula: p.matricula,
					nombre: p.nombre,
					especialidadNombre: esp.nombre,
				}));
			resultado = {
				especialidad: esp.nombre,
				profesionales: estado.candidatosProfesionales.map((p) => p.nombre),
			};
			break;
		}

		case 'registrar_preferencia_horario': {
			const texto = String(args.texto || '').trim();
			const sugerencia = estado.turnoOfrecido || null;
			const pref = await botAgenda.interpretarAjusteTurnoInteligente(texto, sugerencia);
			const p = pref?.preferir || {};
			estado.preferencia = {
				resumen: pref?.resumen || null,
				fechaDesde: p.fechaDesde || (p.fechas?.[0] ?? null),
				fechaHasta: p.fechaHasta || null,
				franja: p.franja || null,
				diasSemana: p.diasSemana || [],
				_excluir: pref?.excluir || null,
				_preferir: p,
			};
			if (/urgent|antes|lo antes|apenas|dolor|fiebre/i.test(texto)) {
				estado.notas = [estado.notas, texto].filter(Boolean).join(' | ');
			}
			resultado = {
				registrada: true,
				resumen: estado.preferencia.resumen,
				fechaDesde: estado.preferencia.fechaDesde,
			};
			break;
		}

		case 'buscar_turno':
			resultado = await ejecutarBuscarTurno(args, estado);
			break;

		case 'identificar_paciente': {
			const dni = extraerDniDesdeTexto(String(args.dni || '')) || String(args.dni || '').replace(/\D/g, '');
			if (!dni) {
				resultado = { error: 'El DNI no es válido.' };
				break;
			}
			try {
				const r = await botAgenda.identificarPaciente({
					numeroDocumento: dni,
					telefonoWhatsApp,
					idConversacion,
					crearSiNoExiste: true,
					omitirAvancePaso: true,
				});
				const nombre =
					r.pacienteLocal?.existe ? r.pacienteLocal.nombre : r.renaper?.nombreCompleto || null;
				estado.paciente = {
					dni,
					idPaciente: r.idPaciente || null,
					nombre: nombre || null,
					fechaNacimiento: r.renaper?.fechaNacimiento || r.pacienteLocal?.fechaNacimiento || null,
					sexo: r.renaper?.sexo || r.pacienteLocal?.sexo || null,
					confirmado: false,
				};
				await botConversacion.actualizarContextoPaciente(idConversacion, { dniPaciente: dni });
				resultado = {
					encontrado: Boolean(nombre),
					nombre,
					fechaNacimiento: estado.paciente.fechaNacimiento,
				};
			} catch (err) {
				resultado = { error: botAgenda.mensajeErrorIdentificacion(err) };
			}
			break;
		}

		case 'confirmar_paciente': {
			if (!estado.paciente) {
				resultado = { error: 'No hay identidad para confirmar.' };
				break;
			}
			if (args.confirmado === false) {
				estado.paciente = null;
				estado.cobertura = null;
				await botConversacion.actualizarContextoPaciente(idConversacion, {
					dniPaciente: null,
					idPaciente: null,
				});
				resultado = { confirmado: false };
				break;
			}
			estado.paciente.confirmado = true;
			if (estado.paciente.idPaciente) {
				await botConversacion.actualizarContextoPaciente(idConversacion, {
					idPaciente: estado.paciente.idPaciente,
					dniPaciente: estado.paciente.dni,
				});
			}
			resultado = { confirmado: true, nombre: estado.paciente.nombre };
			break;
		}

		case 'registrar_cobertura_paciente': {
			if (!estado.paciente?.confirmado || !estado.paciente?.idPaciente) {
				resultado = { error: 'Primero identificá y confirmá al paciente.' };
				break;
			}
			const obra = String(args.obra_social || '').trim();
			if (!obra) {
				resultado = { error: 'Falta la obra social.' };
				break;
			}
			const nAfiliadoArg =
				args.numero_afiliado != null ? String(args.numero_afiliado).trim() : '';
			try {
				const resuelta = await botAgenda.resolverCoberturaDesdeTexto(obra);
				if (!resuelta) {
					resultado = {
						error: 'No reconocí esa cobertura. Pedile el nombre tal como figura en la credencial o "Particular".',
					};
					break;
				}
				if (resuelta.omitido) {
					estado.cobertura = { nombre: 'Particular', omitido: true, nAfiliado: null };
					resultado = await botAgenda.actualizarCoberturaPacienteBot(estado.paciente.idPaciente, {
						omitido: true,
					});
					break;
				}
				if (!nAfiliadoArg) {
					resultado = {
						error: 'Falta el número de afiliado de la credencial.',
						faltaAfiliado: true,
						coberturaDetectada: resuelta.nombre,
						hint: 'Pedí el nº de afiliado tal como figura en la credencial. No uses el DNI salvo que el paciente diga que es el mismo.',
					};
					break;
				}
				const guardado = await botAgenda.actualizarCoberturaPacienteBot(estado.paciente.idPaciente, {
					valor: resuelta.valor,
					nombre: resuelta.nombre,
					numeroAfiliado: nAfiliadoArg,
				});
				estado.cobertura = {
					valor: guardado.cobertura,
					nombre: guardado.nombre,
					nAfiliado: guardado.nAfiliado,
					omitido: false,
				};
				resultado = {
					ok: true,
					cobertura: guardado.nombre,
					nAfiliado: guardado.nAfiliado,
					persistido: true,
				};
			} catch (err) {
				resultado = { error: err.message || 'No pude guardar la cobertura.' };
			}
			break;
		}

		case 'reservar_turno': {
			if (!estado.paciente?.confirmado || !estado.paciente?.idPaciente) {
				resultado = { error: 'Falta identificar y confirmar al paciente.' };
				break;
			}
			if (!estado.turnoOfrecido?.matricula) {
				resultado = { error: 'No hay turno ofrecido. Usá buscar_turno primero.' };
				break;
			}
			const configBot = await botConfigService.getBotConfig();
			const pideCobertura = configBot?.reglas?.preguntarCobertura === true;
			if (
				pideCobertura &&
				!(estado.cobertura?.omitido || (estado.cobertura?.valor && estado.cobertura?.nAfiliado))
			) {
				resultado = {
					error: 'Falta registrar cobertura y número de afiliado antes de reservar.',
					faltaCobertura: true,
					hint: 'Usá registrar_cobertura_paciente con obra_social y numero_afiliado (o Particular).',
				};
				break;
			}
			try {
				const t = estado.turnoOfrecido;
				const nombrePaciente = estado.paciente.nombre;
				const reserva = await botAgenda.reservarTurno({
					matricula: t.matricula,
					idPaciente: estado.paciente.idPaciente,
					fecha: t.fecha,
					hora: t.hora,
					sector: t.sector || '',
					especialidad: estado.especialidad?.valor ?? t.especialidad,
					telefonoWhatsApp,
					idConversacion,
				});
				ctx.ticket = reserva?.ticket?.mensajeWhatsApp || null;
				ctx.reservaOk = true;
				reiniciarEstadoAgente(estado);
				await botConversacion.actualizarContextoPaciente(idConversacion, {
					idPaciente: null,
					dniPaciente: null,
				});
				resultado = {
					reservado: true,
					comprobante: reserva?.ticket?.codigo || null,
					paciente: reserva?.paciente?.nombre || nombrePaciente,
				};
			} catch (err) {
				diag.warn('agente', 'reservar_turno falló', { error: err.message });
				resultado = { error: err.message || 'No se pudo reservar.' };
			}
			break;
		}

		case 'consultar_turnos_paciente': {
			if (!estado.paciente?.idPaciente) {
				resultado = { requiere_identidad: true };
				break;
			}
			try {
				const { turnos } = await botAgenda.consultarTurnosPaciente({
					idPaciente: estado.paciente.idPaciente,
					proximos: true,
				});
				estado.turnosConsultados = turnos.map((t) => ({
					idTurno: t.idTurno,
					matricula: t.matricula,
					medico: t.medico,
					fecha: t.fecha,
					hora: t.hora,
					estado: t.estado,
				}));
				resultado = { cantidad: turnos.length, turnos: estado.turnosConsultados };
			} catch (err) {
				resultado = { error: err.message };
			}
			break;
		}

		case 'cancelar_turno': {
			if (!estado.paciente?.idPaciente) {
				resultado = { requiere_identidad: true };
				break;
			}
			const idTurno = Number(args.idTurno);
			const hit = (estado.turnosConsultados || []).find((t) => Number(t.idTurno) === idTurno);
			if (!hit?.matricula) {
				resultado = { error: 'Turno no encontrado entre los consultados.' };
				break;
			}
			try {
				await botAgenda.cancelarTurnoBot({
					idTurno,
					matricula: Number(hit.matricula),
					idPaciente: estado.paciente.idPaciente,
					telefonoWhatsApp,
					idConversacion,
				});
				estado.turnosConsultados = estado.turnosConsultados.filter(
					(t) => Number(t.idTurno) !== idTurno,
				);
				resultado = { cancelado: true, idTurno };
			} catch (err) {
				resultado = { error: err.message };
			}
			break;
		}

		default:
			resultado = { error: `Herramienta desconocida: ${nombre}` };
	}

	agenteTrace.logToolResult({
		nombre,
		args,
		resultado,
		ms: Date.now() - t0,
		estadoAntes,
		estadoSnapshot: snapshotEstado(estado),
	});

	return resultado;
}

// ---------------------------------------------------------------------------
// Prompt — manual del secretario + catálogo + estado editable
// ---------------------------------------------------------------------------
function catalogoToolsParaPrompt() {
	return TOOLS.map((t) => {
		const f = t.function;
		return `- **${f.name}**: ${f.description}`;
	}).join('\n');
}

function construirSystemPrompt({ config, conv, estado }) {
	const saludo = botSesionIa.contextoSaludo(conv);
	const hoy = botSesionIa.fechaArgentinaHoy();
	const nombreContacto = conv?.nombreContacto ? String(conv.nombreContacto).trim() : null;

	const tieneCandidatosPendientes = Boolean(
		estado.candidatosProfesionales?.length && !estado.profesional?.matricula,
	);

	const estadoCompleto = {
		paciente: estado.paciente,
		cobertura: estado.cobertura,
		especialidad: estado.especialidad,
		profesional: estado.profesional,
		preferencia: estado.preferencia,
		turnoOfrecido: estado.turnoOfrecido,
		candidatosProfesionales: estado.candidatosProfesionales,
		turnosConsultados: estado.turnosConsultados,
		notas: estado.notas,
	};

	const pideCobertura = config?.reglas?.preguntarCobertura === true;
	const faltaCobertura =
		pideCobertura &&
		!(estado.cobertura?.omitido || (estado.cobertura?.valor && estado.cobertura?.nAfiliado));

	return [
		`Sos la secretaria de turnos de *${config.nombreInstitucion}* por WhatsApp. Hoy: ${hoy} (Argentina).`,
		'',
		'Tu trabajo: ayudar a sacar, consultar o cancelar turnos. Hablá natural, breve y empática.',
		'',
		'ESTADO (borrador editable — las herramientas lo modifican; el paciente puede corregir cualquier dato en cualquier momento):',
		'```json',
		JSON.stringify(estadoCompleto, null, 2),
		'```',
		'',
		'INFRAESTRUCTURA (usala como una recepcionista usa el sistema — no inventes turnos ni identidad):',
		catalogoToolsParaPrompt(),
		'',
		'INTEGRIDAD — esto no es negociable:',
		'- NUNCA digas "hay turno", "no hay turno", "no hay disponibilidad", ni menciones fecha/hora de un turno sin haber llamado buscar_turno en ESTE mismo intercambio y recibido su resultado.',
		'- Si buscar_turno devuelve encontrado:false, recién ahí podés decir que no hay (y ofrecé alternativas: otro médico con liberar_profesional, otra fecha).',
		'- Antes de reservar, llamá reservar_turno (paciente confirmado + turnoOfrecido en ESTADO).',
		'- No afirmes identidad ni comprobante sin la herramienta correspondiente.',
		'',
		'COBERTURA Y AFILIADO:',
		pideCobertura
			? '- Después de confirmar identidad, pedí obra social y el *número de afiliado de la credencial*, y llamá registrar_cobertura_paciente antes de reservar.'
			: '- Si el paciente menciona obra social o afiliado, registralo con registrar_cobertura_paciente.',
		'- El número de afiliado es el de la credencial. NUNCA uses el DNI como afiliado salvo que el paciente diga explícitamente que es el mismo.',
		'- Si no tiene cobertura, obra_social="Particular" (sin numero_afiliado).',
		faltaCobertura
			? '⚠️ CONTEXTO AHORA: Falta registrar cobertura/afiliado. Pedilos y llamá registrar_cobertura_paciente antes de reservar_turno.'
			: '',
		'',
		'DELEGACIÓN DE ELECCIÓN (muy frecuente por audio):',
		'- Si listaste candidatosProfesionales y el paciente dice "cualquiera", "da igual", "el primero", "con quien sea", "está bien así", "no me importa" → NO vuelvas a pedir que elija: llamá buscar_turno con liberar_profesional=true.',
		'- No hace falta confirmar_profesional_elegido cuando delega la elección a vos.',
		'- Si ya hay especialidad en ESTADO y delega, buscá directo; no repreguntes por el médico.',
		'',
		'COMPORTAMIENTO natural:',
		'- Si habla en primera persona de síntomas ("me duele la cabeza"), asumí que el turno es para quien escribe.',
		'- Si el turno es para otra persona (tía, mamá, hijo, etc.), pedí el DNI de quien se atiende e identificá con identificar_paciente + confirmar_paciente.',
		'- Tras cada comprobante enviado, el sistema reinicia identidad y estado: un turno nuevo requiere identificar de nuevo.',
		'- Si rechaza un turno o pide "antes"/"más cercano"/"otro día": registrar_preferencia_horario y buscar_turno de nuevo (liberar_profesional=true si hace falta otro médico de la misma especialidad).',
		'- Podés sobreescribir especialidad, profesional o preferencia cuando el paciente corrige.',
		tieneCandidatosPendientes
			? '⚠️ CONTEXTO AHORA: Hay candidatosProfesionales sin confirmar. Si el último mensaje delega elección ("cualquiera", etc.) → buscar_turno(liberar_profesional=true). Si nombra uno → confirmar_profesional_elegido.'
			: '',
		nombreContacto ? `- Quien escribe se llama ${nombreContacto} (WhatsApp); eso no es identidad clínica.` : '',
		saludo.pautaInstruccion ? `Saludo: ${saludo.pautaInstruccion}` : '',
	]
		.filter(Boolean)
		.join('\n');
}

// ---------------------------------------------------------------------------
// Bucle principal
// ---------------------------------------------------------------------------
function gptHabilitado() {
	return botOpenai.isConfigured();
}

async function _responderCore({ idConversacion, conv, telefonoWhatsApp, historial, textoEntrada }) {
	if (!gptHabilitado()) {
		return { respondido: false, motivo: 'GPT deshabilitado o sin OPENAI_API_KEY' };
	}

	const config = await botConfigService.getBotConfig();
	const estado = leerEstado(conv);
	const texto = String(textoEntrada || '').trim();

	const ctx = {
		estado,
		conv,
		idConversacion,
		telefonoWhatsApp,
		ticket: null,
		reservaOk: false,
		toolsInvocadas: [],
	};

	const previos = botSesionIa.mensajesParaOpenAi(historial || []);
	const messages = [
		{ role: 'system', content: construirSystemPrompt({ config, conv, estado }) },
		...previos,
	];
	if (!previos.length || previos[previos.length - 1].role !== 'user') {
		messages.push({ role: 'user', content: texto });
	}

	agenteTrace.logSystemPrompt(messages[0].content);
	agenteTrace.logHistorialMensajes(messages.slice(1));

	let textoFinal = null;

	for (let i = 0; i < MAX_ITERACIONES_TOOLS; i++) {
		agenteTrace.logIteracion(i + 1, MAX_ITERACIONES_TOOLS);
		let salida;
		try {
			salida = await botOpenai.chatConHerramientas({ messages, tools: TOOLS });
		} catch (err) {
			diag.warn('agente', 'OpenAI falló', { error: err.message, iter: i });
			return { respondido: false, motivo: `openai: ${err.message}` };
		}

		if (salida.toolCalls.length) {
			messages.push({
				role: 'assistant',
				content: salida.content || null,
				tool_calls: salida.toolCalls,
			});
			for (const call of salida.toolCalls) {
				const nombre = call.function?.name;
				let args = {};
				try {
					args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
				} catch {
					args = {};
				}
				ctx.toolsInvocadas.push(nombre);
				let resultado;
				try {
					resultado = await ejecutarHerramienta(nombre, args, ctx);
				} catch (err) {
					resultado = { error: err.message };
				}
				messages.push({
					role: 'tool',
					tool_call_id: call.id,
					content: JSON.stringify(resultado ?? {}),
				});
			}
			messages[0] = {
				role: 'system',
				content: construirSystemPrompt({ config, conv, estado }),
			};
			agenteTrace.logNota('System prompt actualizado tras tools');
			continue;
		}

		textoFinal = salida.content;
		break;
	}

	if (!textoFinal) {
		agenteTrace.logNota('Sin texto tras iteraciones — cierre forzado sin tools');
		try {
			const cierre = await botOpenai.chatConHerramientas({
				messages: [
					...messages,
					{
						role: 'system',
						content: 'Respondé al paciente con la info disponible. No llames más herramientas.',
					},
				],
				tools: TOOLS,
				toolChoice: 'none',
			});
			textoFinal = cierre.content;
		} catch (err) {
			diag.warn('agente', 'cierre forzado falló', { error: err.message });
		}
	}

	await guardarEstado(idConversacion, estado);

	if (!textoFinal) {
		textoFinal =
			'Disculpá, no pude completar eso ahora. ¿Me lo repetís o probamos de nuevo en unos segundos?';
	}

	return {
		respondido: true,
		texto: textoFinal,
		ticket: ctx.ticket || null,
		finalizar: Boolean(ctx.reservaOk),
		marcarSaludo: botSesionIa.contextoSaludo(conv).debeSaludar,
		_tools: ctx.toolsInvocadas,
		estadoFinal: snapshotEstado(estado),
	};
}

async function responder(opts) {
	const { idConversacion, conv, textoEntrada } = opts;
	const estado = leerEstado(conv);

	return agenteTrace.runTurn(
		{
			idConversacion,
			telefonoWhatsApp: opts.telefonoWhatsApp,
			textoEntrada,
			estadoInicial: snapshotEstado(estado),
			historialCount: (opts.historial || []).length,
			merged: Boolean(opts._merged),
			mergeCount: opts._mergeCount || 1,
			textosMerged: opts._textos || null,
		},
		() => _responderCore(opts),
	);
}

module.exports = {
	gptHabilitado,
	responder,
	estadoInicial,
	reiniciarEstadoAgente,
	leerEstado,
	snapshotEstado,
};
