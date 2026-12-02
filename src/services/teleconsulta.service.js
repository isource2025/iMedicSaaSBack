/**
 * Teleconsulta por turno: una sala Jitsi por imTurnos.IdTurno y su transcripción.
 *
 * Lo único que se persiste de la llamada es texto (imTeleconsultaTranscripcion).
 * El audio llega en segmentos cortos, se transcribe con Groq Whisper en memoria
 * y se descarta.
 */
const { executeQuery } = require('../models/db');
const { getTenantId } = require('../context/tenantContext');
const audioTranscripcion = require('./audioTranscripcion.service');
const jitsi = require('./teleconsultaJitsi.service');
const { STATUS_CANCELADO, STATUS_ATENDIDO } = require('../utils/agendaCatalogos');

const ROLES = new Set(['PROFESIONAL', 'PACIENTE']);
const ESTADO_FINALIZADA = 'FINALIZADA';

/** Frases que Whisper inventa sobre silencio o ruido de fondo. */
const ALUCINACIONES_WHISPER = [
	/amara\.org/i,
	/subt[ií]tulos? (realizados|hechos|creados)? ?por/i,
	/suscr[ií]bete/i,
	/gracias por ver/i,
	/^\W*(m[uú]sica|aplausos|risas)\W*$/i,
];

const tablasPorTenant = new Set();

function _err(mensaje, statusCode, code) {
	const e = new Error(mensaje);
	e.statusCode = statusCode;
	if (code) e.code = code;
	return e;
}

async function ensureTables() {
	const clave = String(getTenantId() ?? '_');
	if (tablasPorTenant.has(clave)) return;
	try {
		await executeQuery(`
IF OBJECT_ID(N'dbo.imTeleconsulta', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.imTeleconsulta (
    IdTeleconsulta INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_imTeleconsulta PRIMARY KEY,
    IdTurno        INT            NOT NULL,
    Sala           NVARCHAR(120)  NOT NULL,
    Estado         NVARCHAR(20)   NOT NULL CONSTRAINT DF_imTeleconsulta_Estado DEFAULT N'PROGRAMADA',
    Profesional    INT            NULL,
    IDPaciente     INT            NULL,
    CreadoPor      INT            NULL,
    FechaCreacion  DATETIME2      NOT NULL CONSTRAINT DF_imTeleconsulta_Creacion DEFAULT SYSUTCDATETIME(),
    FechaInicio    DATETIME2      NULL,
    FechaFin       DATETIME2      NULL
  );
  CREATE UNIQUE INDEX UX_imTeleconsulta_IdTurno ON dbo.imTeleconsulta (IdTurno);
END;
IF OBJECT_ID(N'dbo.imTeleconsultaTranscripcion', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.imTeleconsultaTranscripcion (
    IdSegmento     BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_imTeleconsultaTranscripcion PRIMARY KEY,
    IdTeleconsulta INT            NOT NULL,
    Rol            NVARCHAR(20)   NOT NULL,
    Texto          NVARCHAR(MAX)  NOT NULL,
    Inicio         DATETIME2      NOT NULL,
    DuracionMs     INT            NULL,
    FechaAlta      DATETIME2      NOT NULL CONSTRAINT DF_imTeleconsultaTranscripcion_Alta DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX IX_imTeleconsultaTranscripcion_Tc ON dbo.imTeleconsultaTranscripcion (IdTeleconsulta, Inicio);
END;`);
		tablasPorTenant.add(clave);
	} catch (e) {
		throw _err(
			`Tablas de teleconsulta no instaladas (${e.message}). Ejecutá scripts/sql/setup_teleconsulta.sql en la base del tenant.`,
			503,
			'TELECONSULTA_SCHEMA_MISSING',
		);
	}
}

async function _turno(idTurno) {
	const rows = await executeQuery(
		`SELECT TOP 1 t.IdTurno, t.Profesional, t.Status, t.HoraSalida, t.IDPaciente,
       pac.ApellidoyNombre AS PacienteNombre,
       per.ApellidoNombre AS ProfesionalNombre
     FROM dbo.imTurnos t
     LEFT JOIN dbo.imPacientes pac ON pac.IDPaciente = t.IDPaciente
     LEFT JOIN dbo.imPersonal per ON per.Matricula = t.Profesional
     WHERE t.IdTurno = @p0`,
		[{ value: idTurno, type: 'Int' }],
	);
	if (!rows.length) throw _err('Turno no encontrado', 404);
	return rows[0];
}

async function _teleconsultaPorId(idTeleconsulta) {
	const rows = await executeQuery(
		`SELECT TOP 1 tc.IdTeleconsulta, tc.IdTurno, tc.Sala, tc.Estado, tc.Profesional, tc.IDPaciente,
       tc.FechaInicio, tc.FechaFin,
       pac.ApellidoyNombre AS PacienteNombre,
       per.ApellidoNombre AS ProfesionalNombre
     FROM dbo.imTeleconsulta tc
     LEFT JOIN dbo.imPacientes pac ON pac.IDPaciente = tc.IDPaciente
     LEFT JOIN dbo.imPersonal per ON per.Matricula = tc.Profesional
     WHERE tc.IdTeleconsulta = @p0`,
		[{ value: idTeleconsulta, type: 'Int' }],
	);
	if (!rows.length) throw _err('Teleconsulta no encontrada', 404);
	return rows[0];
}

function _nombre(valor, porDefecto) {
	const s = String(valor || '').trim();
	return s || porDefecto;
}

function _vista(row) {
	return {
		idTeleconsulta: row.IdTeleconsulta,
		idTurno: row.IdTurno,
		estado: row.Estado,
		pacienteNombre: _nombre(row.PacienteNombre, 'Paciente'),
		profesionalNombre: _nombre(row.ProfesionalNombre, `Mat. ${row.Profesional}`),
		fechaInicio: row.FechaInicio || null,
		fechaFin: row.FechaFin || null,
	};
}

/**
 * Sala del turno (la crea la primera vez). `matriculaPropia` restringe al profesional
 * del turno cuando el usuario solo ve su propia agenda.
 */
async function abrirPorTurno({ idTurno, matriculaPropia, valorPersonal, nombreUsuario }) {
	const id = Number(idTurno);
	if (!Number.isFinite(id) || id <= 0) throw _err('idTurno inválido', 400);
	await ensureTables();

	const turno = await _turno(id);
	if (!(Number(turno.IDPaciente) > 0)) throw _err('El turno no tiene paciente asignado', 409);
	if (Number(turno.Status) === STATUS_CANCELADO) throw _err('El turno está cancelado', 409);
	if (matriculaPropia != null && Number(turno.Profesional) !== Number(matriculaPropia)) {
		throw _err('El turno no pertenece a tu agenda', 403);
	}

	let existente = await executeQuery(
		`SELECT TOP 1 IdTeleconsulta FROM dbo.imTeleconsulta WHERE IdTurno = @p0`,
		[{ value: id, type: 'Int' }],
	);
	if (!existente.length) {
		const cerrado = Number(turno.Status) === STATUS_ATENDIDO || Number(turno.HoraSalida) > 0;
		if (cerrado) throw _err('El turno ya fue cerrado', 409);
		existente = await executeQuery(
			`INSERT INTO dbo.imTeleconsulta (IdTurno, Sala, Profesional, IDPaciente, CreadoPor)
       OUTPUT INSERTED.IdTeleconsulta
       VALUES (@p0, @p1, @p2, @p3, @p4)`,
			[
				{ value: id, type: 'Int' },
				{ value: jitsi.nuevaSala(getTenantId(), id), type: 'NVarChar', length: 120 },
				{ value: Number(turno.Profesional) || null, type: 'Int' },
				{ value: Number(turno.IDPaciente), type: 'Int' },
				{ value: Number(valorPersonal) || null, type: 'Int' },
			],
		);
	}

	const tc = await _teleconsultaPorId(existente[0].IdTeleconsulta);
	const vista = _vista(tc);
	return {
		...vista,
		sala: jitsi.configSala({
			sala: tc.Sala,
			nombre: _nombre(nombreUsuario, vista.profesionalNombre),
			moderador: true,
			idUsuario: valorPersonal ? `personal-${valorPersonal}` : null,
		}),
		tokenPaciente: jitsi.firmarLinkPaciente({
			idEmpresa: getTenantId(),
			idTeleconsulta: tc.IdTeleconsulta,
		}),
	};
}

/** Vista del paciente (enlace público). Solo nombres de pila: el enlace puede reenviarse. */
async function abrirParaPaciente(idTeleconsulta) {
	await ensureTables();
	const tc = await _teleconsultaPorId(idTeleconsulta);
	if (tc.Estado === ESTADO_FINALIZADA) throw _err('La teleconsulta ya finalizó', 410);
	const vista = _vista(tc);
	return {
		idTeleconsulta: vista.idTeleconsulta,
		estado: vista.estado,
		profesionalNombre: vista.profesionalNombre,
		sala: jitsi.configSala({
			sala: tc.Sala,
			nombre: vista.pacienteNombre,
			moderador: false,
			idUsuario: `paciente-${tc.IDPaciente}`,
		}),
	};
}

function esAlucinacion(texto) {
	const s = String(texto || '').trim();
	if (!s) return true;
	return ALUCINACIONES_WHISPER.some((re) => re.test(s));
}

/**
 * Transcribe un segmento de audio y guarda solo el texto.
 * @returns {Promise<{ guardado: boolean, texto: string }>}
 */
async function agregarSegmentoAudio({ idTeleconsulta, rol, buffer, mimeType, duracionMs }) {
	if (!ROLES.has(rol)) throw _err('Rol inválido', 400);
	if (!buffer || !buffer.length) throw _err('Audio vacío', 400);
	await ensureTables();
	const tc = await _teleconsultaPorId(idTeleconsulta);
	if (tc.Estado === ESTADO_FINALIZADA) throw _err('La teleconsulta ya finalizó', 410);

	const dur = Math.max(0, Math.min(Number(duracionMs) || 0, 10 * 60 * 1000));
	const inicio = new Date(Date.now() - dur);

	if (tc.Estado !== 'EN_CURSO') {
		await executeQuery(
			`UPDATE dbo.imTeleconsulta
       SET Estado = N'EN_CURSO', FechaInicio = COALESCE(FechaInicio, SYSUTCDATETIME())
       WHERE IdTeleconsulta = @p0 AND Estado <> N'${ESTADO_FINALIZADA}'`,
			[{ value: tc.IdTeleconsulta, type: 'Int' }],
		);
	}

	let texto;
	try {
		texto = await audioTranscripcion.transcribirBuffer({ buffer, mimeType });
	} catch (e) {
		if (e.code === 'AUDIO_SIN_API_KEY') {
			throw _err('Transcripción no configurada (falta GROQ_API_KEY en el servidor)', 503, e.code);
		}
		throw _err(`No se pudo transcribir el audio: ${e.message}`, 502, 'TRANSCRIPCION_FALLO');
	}
	if (esAlucinacion(texto)) return { guardado: false, texto: '' };

	await executeQuery(
		`INSERT INTO dbo.imTeleconsultaTranscripcion (IdTeleconsulta, Rol, Texto, Inicio, DuracionMs)
     VALUES (@p0, @p1, @p2, @p3, @p4)`,
		[
			{ value: tc.IdTeleconsulta, type: 'Int' },
			{ value: rol, type: 'NVarChar', length: 20 },
			{ value: texto, type: 'NVarChar' },
			{ value: inicio, type: 'DateTime2' },
			{ value: dur || null, type: 'Int' },
		],
	);
	return { guardado: true, texto };
}

async function obtenerTranscripcion(idTeleconsulta) {
	await ensureTables();
	const tc = await _teleconsultaPorId(idTeleconsulta);
	const segmentos = await executeQuery(
		`SELECT IdSegmento, Rol, Texto, Inicio, DuracionMs
     FROM dbo.imTeleconsultaTranscripcion
     WHERE IdTeleconsulta = @p0
     ORDER BY Inicio, IdSegmento`,
		[{ value: tc.IdTeleconsulta, type: 'Int' }],
	);
	return {
		..._vista(tc),
		segmentos: segmentos.map((s) => ({
			id: Number(s.IdSegmento),
			rol: s.Rol,
			texto: s.Texto,
			inicio: s.Inicio,
			duracionMs: s.DuracionMs,
		})),
	};
}

async function finalizar(idTeleconsulta) {
	await ensureTables();
	const tc = await _teleconsultaPorId(idTeleconsulta);
	if (tc.Estado !== ESTADO_FINALIZADA) {
		await executeQuery(
			`UPDATE dbo.imTeleconsulta
       SET Estado = N'${ESTADO_FINALIZADA}', FechaFin = SYSUTCDATETIME(),
           FechaInicio = COALESCE(FechaInicio, SYSUTCDATETIME())
       WHERE IdTeleconsulta = @p0`,
			[{ value: tc.IdTeleconsulta, type: 'Int' }],
		);
	}
	return obtenerTranscripcion(idTeleconsulta);
}

/** Profesional dueño de la teleconsulta (para restringir agenda propia). */
async function profesionalDe(idTeleconsulta) {
	await ensureTables();
	const tc = await _teleconsultaPorId(idTeleconsulta);
	return Number(tc.Profesional) || null;
}

module.exports = {
	abrirPorTurno,
	abrirParaPaciente,
	agregarSegmentoAudio,
	obtenerTranscripcion,
	finalizar,
	profesionalDe,
	esAlucinacion,
};
