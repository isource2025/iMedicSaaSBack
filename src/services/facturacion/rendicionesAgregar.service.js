/**
 * Facturación > Rendiciones > Agregar admisiones.
 *
 * 1. buscarAdmisiones: visitas de la cobertura de la rendición (imVisita.CLIENTE)
 *    con prestaciones todavía sin facturar.
 * 2. desglose: por cada visita elegida, las líneas pendientes valorizadas con
 *    dbo.fnValorizaPractica y el convenio de la rendición:
 *      H  honorarios   imFacProfesionales (una por profesional y función)
 *      G  gastos       imFacPracticas (matrícula y función 0)
 *      M  medicamentos imInterCtrlMedicamento administrados (FechaControl), módulo VA
 * 3. confirmar: graba en imFacDetalle (IDFACTURA = IdRendicion) lo marcado con
 *    su porcentaje, marca el origen con el IDDETALLE como hace el escritorio
 *    (imFacPracticas.Factura, imFacProfesionales.Factura, imInterCtrlMedicamento.IDFactura)
 *    y recalcula los totales de la cabecera. Lo no marcado no se toca: vuelve
 *    a aparecer en la próxima búsqueda.
 *
 * Requiere dbo.fnValorizaPractica (scripts/instalar_valorizacion_practicas.js).
 */
const { executeQuery } = require('../../models/db');
const { getTenantId } = require('../../context/tenantContext');
const { convertirFechaAClarion, clarionAIsoCalendario } = require('../../utils/dateUtils');
const auditoria = require('../auditoria.service');

const MAX_ADMISIONES = 1000;
const MAX_LINEAS = 20000;
const MAX_PORCENTAJE = 999.99;

const TIPOS = { H: 'Honorarios', G: 'Gastos', M: 'Medicamentos' };
const MODULOS = { NO: 'Nomenclador', MO: 'Moduladas', VA: 'Vademécum' };
const AUTORIZACION = { 1: 'Solicitada', 2: 'Autorizada', 3: 'Rechazada' };

function errorHttp(mensaje, statusCode = 400) {
	const err = new Error(mensaje);
	err.statusCode = statusCode;
	return err;
}

function entero(v, nombre) {
	const n = Number(v);
	if (!Number.isInteger(n) || n < 0) throw errorHttp(`${nombre} inválido`);
	return n;
}

function parametros() {
	const lista = [];
	return {
		lista,
		p(value, type, length) {
			lista.push({ value, type, length });
			return `@p${lista.length - 1}`;
		},
	};
}

const escaparLike = (q) => `%${q.replace(/[[\]%_]/g, (m) => `[${m}]`)}%`;
const num = (v) => (v === null || v === undefined ? 0 : Number(v) || 0);
const texto = (v) => (v === null || v === undefined ? '' : String(v).trim());

function fechaIso(v, nombre) {
	const t = texto(v);
	if (!t) return null;
	const d = new Date(`${t}T00:00:00Z`);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== t) {
		throw errorHttp(`${nombre} inválida (usá AAAA-MM-DD)`);
	}
	return t;
}

async function rendicionAbierta(id, { exigirValorizacion = true, verbo = 'agregar admisiones' } = {}) {
	const filas = await executeQuery(
		`SELECT r.IdRendicion, r.idCliente, r.idConvenio, ISNULL(r.FechaCierre, 0) AS FechaCierre,
		        CASE WHEN OBJECT_ID('dbo.fnValorizaPractica') IS NULL THEN 0 ELSE 1 END AS HayValorizacion
		 FROM dbo.imRendiciones r WHERE r.IdRendicion = @p0`,
		[{ value: id, type: 'Int' }],
	);
	const r = filas[0];
	if (!r) throw errorHttp('La rendición no existe', 404);
	if (num(r.FechaCierre) > 0) throw errorHttp(`La rendición está cerrada: no se puede ${verbo}`, 409);
	if (exigirValorizacion && !num(r.HayValorizacion)) {
		throw errorHttp('Esta empresa no tiene instalada la valorización (dbo.fnValorizaPractica). Pedí que la instalen.', 409);
	}
	return { id, idCliente: num(r.idCliente), idConvenio: num(r.idConvenio) };
}

/** Recalcula los totales de la cabecera desde imFacDetalle. */
const sqlRecalcCabecera = (aliasId = '@id') => `
	UPDATE r SET
		Honorarios = t.H, Gastos = t.G, Medicamentos = t.M, OtrosServicios = t.O, Visitas = t.V
	 FROM dbo.imRendiciones r
	 CROSS APPLY (
		SELECT ISNULL(SUM(CASE WHEN TIPOPRESTACION = 'H' THEN IMPORTE_FINAL END), 0) AS H,
		       ISNULL(SUM(CASE WHEN TIPOPRESTACION = 'G' THEN IMPORTE_FINAL END), 0) AS G,
		       ISNULL(SUM(CASE WHEN TIPOPRESTACION = 'M' THEN IMPORTE_FINAL END), 0) AS M,
		       ISNULL(SUM(CASE WHEN TIPOPRESTACION NOT IN ('H', 'G', 'M') THEN IMPORTE_FINAL END), 0) AS O,
		       COUNT(DISTINCT NUMEROVISITA) AS V
		FROM dbo.imFacDetalle WHERE IDFACTURA = r.IdRendicion
	 ) t
	 WHERE r.IdRendicion = ${aliasId}`;

/** Libera las marcas de origen apuntadas a esos IDDETALLE (vuelven a ser facturables). */
const sqlLiberarOrigen = (tablaDel = '@del') => `
	UPDATE p SET Factura = 0, Status = 0
	 FROM dbo.imFacPracticas p WHERE p.Factura IN (SELECT IdDetalle FROM ${tablaDel});
	 UPDATE fp SET Factura = 0, Status = 0
	 FROM dbo.imFacProfesionales fp WHERE fp.Factura IN (SELECT IdDetalle FROM ${tablaDel});
	 UPDATE m SET IDFactura = 0
	 FROM dbo.imInterCtrlMedicamento m WHERE m.IDFactura IN (SELECT IdDetalle FROM ${tablaDel})`;

// ─── Pendientes por visita ─────────────────────────────────────────────────

/** Condiciones de "todavía no facturado" por tipo; las comparten búsqueda, desglose y confirmación. */
const PEND_G = `ISNULL(p.Factura, 0) = 0 AND RTRIM(p.TipoPractica) IN ('NO', 'MO')`;
const PEND_H = `ISNULL(fp.Factura, 0) = 0 AND RTRIM(p.TipoPractica) IN ('NO', 'MO')`;
const PEND_M = `ISNULL(m.IDFactura, 0) = 0 AND ISNULL(m.FechaControl, 0) > 0 AND ISNULL(m.Troquel, 0) > 0`;

/**
 * Visitas de la cobertura de la rendición. Filtros: visita, paciente,
 * documento, nombre, legajo ART, clase, rangos de ingreso / egreso.
 */
async function buscarAdmisiones(idCrudo, query = {}) {
	const r = await rendicionAbierta(entero(idCrudo, 'Rendición'));
	const prm = parametros();
	const filtros = [`v.CLIENTE = ${prm.p(r.idCliente, 'Int')}`];

	const porVisita = texto(query.visita) !== '';
	if (porVisita) filtros.push(`v.NUMEROVISITA = ${prm.p(entero(query.visita, 'N° de admisión'), 'Int')}`);
	if (texto(query.paciente)) filtros.push(`v.IDPACIENTE = ${prm.p(entero(query.paciente, 'ID de paciente'), 'Int')}`);
	if (texto(query.documento)) {
		filtros.push(`pac.NumeroDocumento = ${prm.p(entero(query.documento, 'Documento'), 'Int')}`);
	}
	if (texto(query.nombre)) filtros.push(`pac.ApellidoyNombre LIKE ${prm.p(escaparLike(texto(query.nombre)), 'VarChar', 200)}`);
	if (texto(query.legajoArt)) {
		filtros.push(
			`EXISTS (SELECT 1 FROM dbo.imArtAccidente art WHERE art.NumeroVisita = v.NUMEROVISITA AND RTRIM(art.NroLegajo) = ${prm.p(texto(query.legajoArt).slice(0, 80), 'VarChar', 80)})`,
		);
	}
	if (texto(query.clase)) filtros.push(`RTRIM(v.CLASEPACIENTE) = ${prm.p(texto(query.clase).slice(0, 1), 'Char', 1)}`);

	// Si buscan un N° de admisión concreto, no aplicar rangos de fecha: la admisión
	// puede ser de otro mes que el período de la rendición (caso típico al re-agregar).
	if (!porVisita) {
		const ingresoDesde = fechaIso(query.ingresoDesde, 'Fecha de ingreso desde');
		const ingresoHasta = fechaIso(query.ingresoHasta, 'Fecha de ingreso hasta');
		if (ingresoDesde) filtros.push(`v.FECHAADMISIONS >= ${prm.p(ingresoDesde, 'VarChar', 10)}`);
		if (ingresoHasta) filtros.push(`v.FECHAADMISIONS < DATEADD(DAY, 1, CONVERT(DATE, ${prm.p(ingresoHasta, 'VarChar', 10)}))`);
		const egresoDesde = fechaIso(query.egresoDesde, 'Fecha de egreso desde');
		const egresoHasta = fechaIso(query.egresoHasta, 'Fecha de egreso hasta');
		if (egresoDesde) filtros.push(`ISNULL(v.FECHAEGRESO, 0) >= ${prm.p(convertirFechaAClarion(egresoDesde), 'Int')}`);
		if (egresoHasta) filtros.push(`ISNULL(v.FECHAEGRESO, 0) BETWEEN 1 AND ${prm.p(convertirFechaAClarion(egresoHasta), 'Int')}`);
	}

	// Solo pendientes: lo ya valorizado en alguna rendición no vuelve a aparecer.
	const filas = await executeQuery(
		`SELECT TOP ${MAX_ADMISIONES + 1} v.NUMEROVISITA, v.IDPACIENTE, RTRIM(pac.ApellidoyNombre) AS Paciente,
		        pac.NumeroDocumento, RTRIM(ISNULL(pac.TipoDocumento, '')) AS TipoDocumento,
		        RTRIM(v.CLASEPACIENTE) AS Clase, RTRIM(cp.Descripcion) AS ClaseDescripcion,
		        CONVERT(VARCHAR(10), v.FECHAADMISIONS, 23) AS Ingreso, v.FECHAEGRESO,
		        g.n AS Gastos, h.n AS Honorarios, m.n AS Medicamentos
		 FROM dbo.imVisita v
		 LEFT JOIN dbo.imPacientes pac ON pac.IdPaciente = v.IDPACIENTE
		 LEFT JOIN dbo.imClasePaciente cp ON cp.Valor = v.CLASEPACIENTE
		 OUTER APPLY (SELECT COUNT(*) AS n FROM dbo.imFacPracticas p WHERE p.NumeroVisita = v.NUMEROVISITA AND ${PEND_G}) g
		 OUTER APPLY (SELECT COUNT(*) AS n FROM dbo.imFacPracticas p JOIN dbo.imFacProfesionales fp ON fp.Valor = p.Valor
		              WHERE p.NumeroVisita = v.NUMEROVISITA AND ${PEND_H}) h
		 OUTER APPLY (SELECT COUNT(*) AS n FROM dbo.imInterCtrlMedicamento m WHERE m.NumeroVisita = v.NUMEROVISITA AND ${PEND_M}) m
		 WHERE ${filtros.join(' AND ')}
		   AND (g.n + h.n + m.n) > 0
		 ORDER BY v.FECHAADMISIONS, v.NUMEROVISITA`,
		prm.lista,
	);

	return {
		filas: filas.slice(0, MAX_ADMISIONES).map((f) => ({
			numeroVisita: num(f.NUMEROVISITA),
			paciente: {
				id: num(f.IDPACIENTE),
				nombre: texto(f.Paciente) || null,
				documento:
					f.NumeroDocumento != null && String(f.NumeroDocumento).trim() !== ''
						? { tipo: texto(f.TipoDocumento) || null, numero: num(f.NumeroDocumento) }
						: null,
			},
			clase: f.Clase ? { valor: texto(f.Clase), descripcion: texto(f.ClaseDescripcion) || texto(f.Clase) } : null,
			ingreso: texto(f.Ingreso) || null,
			egreso: clarionAIsoCalendario(f.FECHAEGRESO),
			pendientes: { honorarios: num(f.Honorarios), gastos: num(f.Gastos), medicamentos: num(f.Medicamentos) },
		})),
		recortado: filas.length > MAX_ADMISIONES,
		max: MAX_ADMISIONES,
	};
}

// ─── Desglose valorizado ───────────────────────────────────────────────────

const xmlVisitas = (visitas) => `<r>${visitas.map((n) => `<v n="${n}"/>`).join('')}</r>`;

function visitasDe(body) {
	const lista = Array.isArray(body?.visitas) ? body.visitas : [];
	const visitas = [...new Set(lista.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
	if (!visitas.length) throw errorHttp('Elegí al menos una admisión');
	if (visitas.length > MAX_ADMISIONES) throw errorHttp(`Se pueden agregar hasta ${MAX_ADMISIONES} admisiones por vez`);
	return visitas;
}

/**
 * Declara @vis (visitas de @xv) y #lin con las líneas pendientes valorizadas.
 * `bloquear` toma UPDLOCK sobre el origen (dentro de la transacción de confirmar).
 */
function sqlLineasPendientes(bloquear = false) {
	const lock = bloquear ? 'WITH (UPDLOCK, HOLDLOCK)' : '';
	return `
		IF OBJECT_ID('tempdb..#lin') IS NOT NULL DROP TABLE #lin;
		DECLARE @vis TABLE (NumeroVisita INT PRIMARY KEY);
		INSERT @vis SELECT DISTINCT x.value('@n', 'int') FROM @xv.nodes('/r/v') n(x)
		WHERE EXISTS (SELECT 1 FROM dbo.imVisita vv WHERE vv.NUMEROVISITA = x.value('@n', 'int') AND vv.CLIENTE = @cli);

		SELECT b.*, f.Valor, f.Mensaje
		INTO #lin
		FROM (
			SELECT 'G' AS Tipo, p.Valor AS IdOrigen, p.Valor AS IdPrestacion, p.NumeroVisita, RTRIM(p.TipoPractica) AS Modulo,
			       p.Practica AS IdPractica, 0 AS Matricula, CAST(0 AS TINYINT) AS Funcion,
			       CAST(ISNULL(NULLIF(p.CantidadPractica, 0), 1) AS DECIMAL(18, 4)) AS Cantidad,
			       ISNULL(p.FechaPractica, 0) AS Fecha, p.Autorizada
			FROM dbo.imFacPracticas p ${lock} JOIN @vis v ON v.NumeroVisita = p.NumeroVisita
			WHERE ${PEND_G}
			UNION ALL
			SELECT 'H', fp.IDFacProfesional, p.Valor, p.NumeroVisita, RTRIM(p.TipoPractica),
			       p.Practica, ISNULL(fp.Matricula, 0), ISNULL(fp.Funcion, 0),
			       CAST(ISNULL(NULLIF(p.CantidadPractica, 0), 1) AS DECIMAL(18, 4)),
			       ISNULL(p.FechaPractica, 0), p.Autorizada
			FROM dbo.imFacProfesionales fp ${lock} JOIN dbo.imFacPracticas p ON p.Valor = fp.Valor
			JOIN @vis v ON v.NumeroVisita = p.NumeroVisita
			WHERE ${PEND_H}
			UNION ALL
			SELECT 'M', m.IDCtrlMedica, m.IDCtrlMedica, m.NumeroVisita, 'VA',
			       m.Troquel, 0, CAST(0 AS TINYINT),
			       CAST(ISNULL(NULLIF(m.Cantidad, 0), 1) AS DECIMAL(18, 4)),
			       m.FechaControl, NULL
			FROM dbo.imInterCtrlMedicamento m ${lock} JOIN @vis v ON v.NumeroVisita = m.NumeroVisita
			WHERE ${PEND_M}
		) b
		JOIN dbo.imVisita vi ON vi.NUMEROVISITA = b.NumeroVisita
		CROSS APPLY dbo.fnValorizaPractica(b.Tipo, b.Modulo, b.IdPractica, @conv, b.Matricula, b.Funcion,
		            CASE WHEN vi.CLASEPACIENTE = 'I' THEN 0 ELSE 1 END,
		            CASE WHEN vi.CLASEPACIENTE = 'I' THEN 1 ELSE 0 END, NULL) f;`;
}

async function desglose(idCrudo, body = {}) {
	const r = await rendicionAbierta(entero(idCrudo, 'Rendición'));
	const visitas = visitasDe(body);
	const filas = await executeQuery(
		`DECLARE @xv XML = @p0, @conv INT = @p1, @cli INT = @p2;
		 ${sqlLineasPendientes()}
		 SELECT TOP ${MAX_LINEAS + 1} l.*, RTRIM(pac.ApellidoyNombre) AS Paciente,
		        COALESCE(RTRIM(nom.Descripcion), RTRIM(mo.Descripcion),
		                 RTRIM(CASE WHEN ISNULL(va.Alias, '') = '' THEN va.Nombre ELSE va.Alias END)) AS Practica,
		        RTRIM(prof.ApellidoNombre) AS Profesional, RTRIM(fn.Descripcion) AS FuncionDescripcion
		 FROM #lin l
		 LEFT JOIN dbo.imVisita v ON v.NUMEROVISITA = l.NumeroVisita
		 LEFT JOIN dbo.imPacientes pac ON pac.IdPaciente = v.IDPACIENTE
		 LEFT JOIN dbo.imNomenclador nom ON l.Modulo = 'NO' AND nom.IDPractica = l.IdPractica
		 LEFT JOIN dbo.imModuladas mo ON l.Modulo = 'MO' AND mo.IDPractica = l.IdPractica
		 LEFT JOIN dbo.imVademecum va ON l.Modulo = 'VA' AND va.Troquel = l.IdPractica
		 LEFT JOIN dbo.imFunciones fn ON fn.Valor = l.Funcion AND l.Tipo = 'H'
		 OUTER APPLY (SELECT TOP 1 pe.ApellidoNombre FROM dbo.imPersonal pe WHERE pe.Matricula = l.Matricula AND l.Matricula > 0) prof
		 ORDER BY l.NumeroVisita, l.Fecha, l.Tipo, l.IdPrestacion, l.IdOrigen;
		 DROP TABLE #lin;`,
		[
			{ value: xmlVisitas(visitas), type: 'NVarChar' },
			{ value: r.idConvenio, type: 'Int' },
			{ value: r.idCliente, type: 'Int' },
		],
	);
	if (filas.length > MAX_LINEAS) {
		throw errorHttp(`Las admisiones elegidas tienen más de ${MAX_LINEAS.toLocaleString('es-AR')} prestaciones: elegí menos.`);
	}

	return {
		convenio: r.idConvenio,
		lineas: filas.map((f) => {
			const tipo = texto(f.Tipo);
			const modulo = texto(f.Modulo);
			const error = texto(f.Mensaje) || null;
			const autorizada = f.Autorizada === null || f.Autorizada === undefined ? null : num(f.Autorizada);
			return {
				clave: `${tipo}-${num(f.IdOrigen)}`,
				tipo: { valor: tipo, descripcion: TIPOS[tipo] },
				idOrigen: num(f.IdOrigen),
				idPrestacion: num(f.IdPrestacion),
				numeroVisita: num(f.NumeroVisita),
				paciente: texto(f.Paciente) || null,
				modulo: { valor: modulo, descripcion: MODULOS[modulo] || modulo },
				practica: { codigo: num(f.IdPractica), descripcion: texto(f.Practica) || null },
				profesional: num(f.Matricula) > 0 ? { matricula: num(f.Matricula), nombre: texto(f.Profesional) || null } : null,
				funcion: tipo === 'H' ? { valor: num(f.Funcion), descripcion: texto(f.FuncionDescripcion) || null } : null,
				fecha: clarionAIsoCalendario(f.Fecha),
				cantidad: num(f.Cantidad),
				valorUnitario: error ? null : num(f.Valor),
				error,
				autorizacion: autorizada === null ? null : { valor: autorizada, descripcion: AUTORIZACION[autorizada] || String(autorizada) },
			};
		}),
	};
}

// ─── Confirmación ──────────────────────────────────────────────────────────

const xmlLineas = (lineas) =>
	`<r>${lineas.map((l) => `<l t="${l.tipo}" o="${l.idOrigen}" p="${l.porcentaje}"/>`).join('')}</r>`;

function lineasDe(body) {
	const lista = Array.isArray(body?.lineas) ? body.lineas : [];
	const vistas = new Set();
	const lineas = [];
	for (const l of lista) {
		const tipo = texto(l?.tipo).toUpperCase();
		const idOrigen = Number(l?.idOrigen);
		const porcentaje = Math.round(Number(l?.porcentaje) * 100) / 100;
		if (!TIPOS[tipo] || !Number.isInteger(idOrigen) || idOrigen <= 0) throw errorHttp('Hay una línea inválida en la selección');
		if (!Number.isFinite(porcentaje) || porcentaje <= 0 || porcentaje > MAX_PORCENTAJE) {
			throw errorHttp(`El porcentaje a facturar tiene que ser mayor a 0 y hasta ${MAX_PORCENTAJE}`);
		}
		const clave = `${tipo}-${idOrigen}`;
		if (vistas.has(clave)) continue;
		vistas.add(clave);
		lineas.push({ tipo, idOrigen, porcentaje });
	}
	if (!lineas.length) throw errorHttp('Marcá al menos una prestación para facturar');
	if (lineas.length > MAX_LINEAS) throw errorHttp(`Se pueden grabar hasta ${MAX_LINEAS.toLocaleString('es-AR')} prestaciones por vez`);
	return lineas;
}

/**
 * Graba lo marcado. Vuelve a valorizar en el servidor (no confía en el importe
 * del cliente) y solo graba lo que sigue pendiente y valorizó sin error.
 */
async function confirmar(idCrudo, body = {}, ctx = {}) {
	const r = await rendicionAbierta(entero(idCrudo, 'Rendición'));
	const visitas = visitasDe(body);
	const lineas = lineasDe(body);

	const res = await executeQuery(
		`SET XACT_ABORT ON;
		 DECLARE @xv XML = @p0, @conv INT = @p1, @cli INT = @p2, @xl XML = @p3, @id INT = @p4, @oper INT = @p5;
		 BEGIN TRAN;

		 IF NOT EXISTS (SELECT 1 FROM dbo.imRendiciones WITH (UPDLOCK) WHERE IdRendicion = @id AND ISNULL(FechaCierre, 0) = 0)
		 BEGIN
			ROLLBACK;
			SELECT CAST(1 AS BIT) AS Cerrada, 0 AS Grabadas, 0 AS Honorarios, 0 AS Gastos, 0 AS Medicamentos;
			RETURN;
		 END

		 ${sqlLineasPendientes(true)}

		 DECLARE @sel TABLE (Tipo CHAR(1), IdOrigen INT, Porcentaje DECIMAL(9, 2), PRIMARY KEY (Tipo, IdOrigen));
		 INSERT @sel SELECT DISTINCT x.value('@t', 'char(1)'), x.value('@o', 'int'), x.value('@p', 'decimal(9,2)')
		 FROM @xl.nodes('/r/l') n(x);

		 DECLARE @ins TABLE (IdDetalle INT, Tipo CHAR(1), IdOrigen INT);

		 MERGE dbo.imFacDetalle AS d
		 USING (
			SELECT l.*, s.Porcentaje FROM #lin l
			JOIN @sel s ON s.Tipo = l.Tipo AND s.IdOrigen = l.IdOrigen
			WHERE l.Mensaje IS NULL
		 ) AS src ON 1 = 0
		 WHEN NOT MATCHED THEN INSERT
			(IDFACTURA, IDRESUMEN, NUMEROVISITA, TIPOPRESTACION, IDPRESTACION, IDMODULO, IDPRACTICA, MATRICULA, FUNCION,
			 PORCENTAJE, CANTIDAD, FECHA, IMPORTE_UNITARIO, IMPORTE_FINAL, FORMACALCULO, DESCRIPCION, FACTURA, IDCONVENIO,
			 IMPORTEBONIFICACION, PORCENTAJEBONIFICACION, IDCONCEPTO, CODOPERADOR, FECHAGRABA, PorcentajeNorma)
		 VALUES
			(@id, 0, src.NumeroVisita, src.Tipo, src.IdPrestacion, src.Modulo, src.IdPractica, src.Matricula, src.Funcion,
			 src.Porcentaje, src.Cantidad, src.Fecha, src.Valor, src.Valor * src.Cantidad * src.Porcentaje / 100, '', '', 0, @conv,
			 0, 0, '', @oper, GETDATE(), NULL)
		 OUTPUT inserted.IDDETALLE, src.Tipo, src.IdOrigen INTO @ins;

		 UPDATE p SET Factura = i.IdDetalle, Status = 100
		 FROM dbo.imFacPracticas p JOIN @ins i ON i.Tipo = 'G' AND i.IdOrigen = p.Valor;

		 UPDATE fp SET Factura = i.IdDetalle, Status = 100
		 FROM dbo.imFacProfesionales fp JOIN @ins i ON i.Tipo = 'H' AND i.IdOrigen = fp.IDFacProfesional;

		 UPDATE m SET IDFactura = i.IdDetalle
		 FROM dbo.imInterCtrlMedicamento m JOIN @ins i ON i.Tipo = 'M' AND i.IdOrigen = m.IDCtrlMedica;

		 ${sqlRecalcCabecera('@id')};

		 COMMIT;

		 SELECT CAST(0 AS BIT) AS Cerrada, COUNT(*) AS Grabadas,
		        ISNULL(SUM(CASE WHEN d.TIPOPRESTACION = 'H' THEN d.IMPORTE_FINAL END), 0) AS Honorarios,
		        ISNULL(SUM(CASE WHEN d.TIPOPRESTACION = 'G' THEN d.IMPORTE_FINAL END), 0) AS Gastos,
		        ISNULL(SUM(CASE WHEN d.TIPOPRESTACION = 'M' THEN d.IMPORTE_FINAL END), 0) AS Medicamentos
		 FROM @ins i JOIN dbo.imFacDetalle d ON d.IDDETALLE = i.IdDetalle;
		 DROP TABLE #lin;`,
		[
			{ value: xmlVisitas(visitas), type: 'NVarChar' },
			{ value: r.idConvenio, type: 'Int' },
			{ value: r.idCliente, type: 'Int' },
			{ value: xmlLineas(lineas), type: 'NVarChar' },
			{ value: r.id, type: 'Int' },
			{ value: Number(ctx?.actor) || 0, type: 'Int' },
		],
	);

	const fila = res[res.length - 1] || {};
	if (fila.Cerrada) throw errorHttp('La rendición se cerró mientras tanto: no se grabó nada', 409);
	const grabadas = num(fila.Grabadas);
	const resultado = {
		grabadas,
		omitidas: lineas.length - grabadas,
		importes: { honorarios: num(fila.Honorarios), gastos: num(fila.Gastos), medicamentos: num(fila.Medicamentos) },
	};
	await auditoria.registrarSeguro({
		idEmpresa: Number(getTenantId()) || 0,
		modulo: 'FACTURACION',
		entidad: 'RENDICION',
		idEntidad: r.id,
		accion: 'AGREGAR_ADMISIONES',
		actor: ctx?.actor,
		ip: ctx?.ip,
		detalle: { visitas: visitas.length, ...resultado },
	});
	return resultado;
}

/**
 * Quita de la rendición todas las prestaciones de una admisión y libera las
 * marcas de origen (vuelven a aparecer al agregar). Solo rendiciones abiertas
 * sin facturas ni liquidaciones.
 */
async function quitarAdmision(idCrudo, visitaCruda, ctx = {}) {
	const r = await rendicionAbierta(entero(idCrudo, 'Rendición'), {
		exigirValorizacion: false,
		verbo: 'quitar admisiones',
	});
	const visita = entero(visitaCruda, 'N° de admisión');
	if (visita <= 0) throw errorHttp('N° de admisión inválido');

	const res = await executeQuery(
		`SET XACT_ABORT ON;
		 DECLARE @id INT = @p0, @visita INT = @p1;
		 BEGIN TRAN;

		 IF NOT EXISTS (SELECT 1 FROM dbo.imRendiciones WITH (UPDLOCK) WHERE IdRendicion = @id AND ISNULL(FechaCierre, 0) = 0)
		 BEGIN
			ROLLBACK;
			SELECT CAST(1 AS BIT) AS Cerrada, CAST(0 AS BIT) AS Bloqueada, 0 AS Borradas;
			RETURN;
		 END
		 IF EXISTS (SELECT 1 FROM dbo.imFacturas WHERE IdRendicion = @id)
		    OR EXISTS (SELECT 1 FROM dbo.FacturacionProfDetalle WHERE IdRendicion = @id)
		 BEGIN
			ROLLBACK;
			SELECT CAST(0 AS BIT) AS Cerrada, CAST(1 AS BIT) AS Bloqueada, 0 AS Borradas;
			RETURN;
		 END

		 DECLARE @del TABLE (IdDetalle INT PRIMARY KEY);
		 INSERT @del SELECT d.IDDETALLE
		 FROM dbo.imFacDetalle d WITH (UPDLOCK, HOLDLOCK)
		 WHERE d.IDFACTURA = @id AND d.NUMEROVISITA = @visita;

		 ${sqlLiberarOrigen('@del')}

		 DELETE d FROM dbo.imFacDetalle d WHERE d.IDDETALLE IN (SELECT IdDetalle FROM @del);

		 ${sqlRecalcCabecera('@id')};

		 COMMIT;
		 SELECT CAST(0 AS BIT) AS Cerrada, CAST(0 AS BIT) AS Bloqueada, COUNT(*) AS Borradas FROM @del;`,
		[
			{ value: r.id, type: 'Int' },
			{ value: visita, type: 'Int' },
		],
	);

	const fila = res[res.length - 1] || {};
	if (fila.Cerrada) throw errorHttp('La rendición está cerrada: no se puede quitar la admisión', 409);
	if (fila.Bloqueada) {
		throw errorHttp('No se puede quitar: la rendición ya tiene facturas emitidas o liquidaciones', 409);
	}
	const borradas = num(fila.Borradas);
	if (!borradas) throw errorHttp('Esa admisión no tiene prestaciones en esta rendición', 404);

	await auditoria.registrarSeguro({
		idEmpresa: Number(getTenantId()) || 0,
		modulo: 'FACTURACION',
		entidad: 'RENDICION',
		idEntidad: r.id,
		accion: 'QUITAR_ADMISION',
		actor: ctx?.actor,
		ip: ctx?.ip,
		detalle: { visita, borradas },
	});
	return { visita, borradas };
}

/**
 * Quita una prestación puntual y libera su marca de origen.
 */
async function quitarLinea(idCrudo, idDetalleCrudo, ctx = {}) {
	const r = await rendicionAbierta(entero(idCrudo, 'Rendición'), {
		exigirValorizacion: false,
		verbo: 'quitar prestaciones',
	});
	const idDetalle = entero(idDetalleCrudo, 'Prestación');
	if (idDetalle <= 0) throw errorHttp('Prestación inválida');

	const res = await executeQuery(
		`SET XACT_ABORT ON;
		 DECLARE @id INT = @p0, @det INT = @p1;
		 BEGIN TRAN;

		 IF NOT EXISTS (SELECT 1 FROM dbo.imRendiciones WITH (UPDLOCK) WHERE IdRendicion = @id AND ISNULL(FechaCierre, 0) = 0)
		 BEGIN
			ROLLBACK;
			SELECT CAST(1 AS BIT) AS Cerrada, CAST(0 AS BIT) AS Bloqueada, 0 AS Borradas, 0 AS NumeroVisita;
			RETURN;
		 END
		 IF EXISTS (SELECT 1 FROM dbo.imFacturas WHERE IdRendicion = @id)
		    OR EXISTS (SELECT 1 FROM dbo.FacturacionProfDetalle WHERE IdRendicion = @id)
		 BEGIN
			ROLLBACK;
			SELECT CAST(0 AS BIT) AS Cerrada, CAST(1 AS BIT) AS Bloqueada, 0 AS Borradas, 0 AS NumeroVisita;
			RETURN;
		 END

		 DECLARE @del TABLE (IdDetalle INT PRIMARY KEY, NumeroVisita INT);
		 INSERT @del SELECT d.IDDETALLE, d.NUMEROVISITA
		 FROM dbo.imFacDetalle d WITH (UPDLOCK, HOLDLOCK)
		 WHERE d.IDFACTURA = @id AND d.IDDETALLE = @det;

		 ${sqlLiberarOrigen('@del')}

		 DELETE d FROM dbo.imFacDetalle d WHERE d.IDDETALLE IN (SELECT IdDetalle FROM @del);

		 ${sqlRecalcCabecera('@id')};

		 COMMIT;
		 SELECT CAST(0 AS BIT) AS Cerrada, CAST(0 AS BIT) AS Bloqueada,
		        COUNT(*) AS Borradas, ISNULL(MAX(NumeroVisita), 0) AS NumeroVisita FROM @del;`,
		[
			{ value: r.id, type: 'Int' },
			{ value: idDetalle, type: 'Int' },
		],
	);

	const fila = res[res.length - 1] || {};
	if (fila.Cerrada) throw errorHttp('La rendición está cerrada: no se puede quitar la prestación', 409);
	if (fila.Bloqueada) {
		throw errorHttp('No se puede quitar: la rendición ya tiene facturas emitidas o liquidaciones', 409);
	}
	if (!num(fila.Borradas)) throw errorHttp('La prestación no está en esta rendición', 404);

	await auditoria.registrarSeguro({
		idEmpresa: Number(getTenantId()) || 0,
		modulo: 'FACTURACION',
		entidad: 'RENDICION',
		idEntidad: r.id,
		accion: 'QUITAR_LINEA',
		actor: ctx?.actor,
		ip: ctx?.ip,
		detalle: { idDetalle, visita: num(fila.NumeroVisita) },
	});
	return { idDetalle, visita: num(fila.NumeroVisita), borradas: 1 };
}

module.exports = { buscarAdmisiones, desglose, confirmar, quitarAdmision, quitarLinea };
