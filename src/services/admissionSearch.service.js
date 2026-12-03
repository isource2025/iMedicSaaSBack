const { executeQuery } = require('../models/db');
const { getTenantId } = require('../context/tenantContext');
const {
	convertirFechaClarionADate,
	convertirHoraClarionAString,
} = require('../utils/dateUtils');
const auditoria = require('./auditoria.service');

/** Matrícula genérica de sistema/admin en legacy (no es médico de turno). */
const MATRICULA_SISTEMA = 999999;
const indicacionesService = require('./indicaciones.service');
const medicacionControlService = require('./medicacionControl.service');
// Usamos la versión compatible con esquema legacy/remoto (WEBDEV).
const laboratoriosService = require('./laboratorios-simple.service');
const adjuntosService = require('./adjuntos.service');
const evolucionesService = require('./evoluciones.service');
const protocolosService = require('./protocolos.service');
const { obtenerHCIngresoPorVisita } = require('./hcIngreso.service');
const estudiosService = require('./estudios.service');
const solicitudesEstudiosService = require('./solicitudesEstudios.service');
const interconsultasService = require('./interconsultas.service');
const controlesFrecuentesService = require('./controlesFrecuentes.service');
const balanceHidricoService = require('./balanceHidrico.service');
const evolucionEnfermeriaService = require('./evolucionEnfermeria.service');
const dietaControlService = require('./dietaControl.service');
const visitaMovimientosService = require('./visitaMovimientos.service');
const { jsonSafe } = require('../utils/jsonSafe');
const { applyClarionTextFromBytes } = require('../utils/clarionText');

function getEpicrisisService() {
  return require('./epicrisis.service');
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** Evita que un throw síncrono (p. ej. require circular) tumbe Promise.all. */
function settled(factory, fallback) {
  try {
    return Promise.resolve(factory()).catch((err) => {
      console.error('[admission-search]', err?.message || err);
      return fallback;
    });
  } catch (err) {
    console.error('[admission-search sync]', err?.message || err);
    return Promise.resolve(fallback);
  }
}

function normalizeLike(value) {
  return `%${String(value || '').trim().replace(/\s+/g, '%')}%`;
}

function normalizeDigits(value) {
  return String(value || '').replace(/\D+/g, '');
}

const practicasNomencladorByTenant = new Map();
const practicasNomencladorPromiseByTenant = new Map();
/** Cache por tenant: imVisita.IdSucursal (algunas BDs legacy no lo tienen). */
const visitaIdSucursalByTenant = new Map();

async function visitaTieneIdSucursal() {
  const key = (() => {
    const id = getTenantId();
    return id != null ? String(id) : '_default';
  })();
  if (visitaIdSucursalByTenant.has(key)) return visitaIdSucursalByTenant.get(key);
  try {
    const rows = await executeQuery(`
      SELECT TOP 1 1 AS ok
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'dbo'
        AND TABLE_NAME = 'imVisita'
        AND COLUMN_NAME = 'IdSucursal'
    `);
    const ok = Array.isArray(rows) && rows.length > 0;
    visitaIdSucursalByTenant.set(key, ok);
    return ok;
  } catch (_) {
    visitaIdSucursalByTenant.set(key, false);
    return false;
  }
}

function sqlCentroSaludParts(hasIdSucursal) {
  if (hasIdSucursal) {
    return {
      select: `LTRIM(RTRIM(ISNULL(suc.Descripcion, ''))) AS CentroSalud`,
      join: `LEFT JOIN dbo.Sucursales suc ON v.IdSucursal = suc.IdSucursal`,
    };
  }
  return {
    select: `CAST('' AS VARCHAR(200)) AS CentroSalud`,
    join: '',
  };
}

async function getPracticasNomencladorResolver() {
  const key = (() => {
    const id = getTenantId();
    return id != null ? String(id) : '_default';
  })();
  if (practicasNomencladorByTenant.has(key)) return practicasNomencladorByTenant.get(key);
  if (practicasNomencladorPromiseByTenant.has(key)) {
    return practicasNomencladorPromiseByTenant.get(key);
  }

  const promise = (async () => {
    try {
      const cols = await executeQuery(
        `
          SELECT COLUMN_NAME
          FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = 'VUnionModuladasNomenclador'
        `
      );
      const set = new Set((cols || []).map((r) => String(r.COLUMN_NAME || '').trim().toLowerCase()).filter(Boolean));
      if (set.size === 0) {
        practicasNomencladorByTenant.set(key, null);
        return null;
      }

      const pick = (candidates) => candidates.find((c) => set.has(c.toLowerCase())) || null;
      const codeCol = pick(['Practica', 'CodigoPractica', 'CodPractica', 'Codigo', 'IdPractica', 'Valor']);
      const descCol = pick(['DescPractica', 'DescripcionPractica', 'Descripcion', 'Prestacion', 'Denominacion', 'Detalle']);
      const resolved = codeCol && descCol ? { codeCol, descCol } : null;
      practicasNomencladorByTenant.set(key, resolved);
      return resolved;
    } catch (_) {
      practicasNomencladorByTenant.set(key, null);
      return null;
    }
  })().finally(() => {
    practicasNomencladorPromiseByTenant.delete(key);
  });

  practicasNomencladorPromiseByTenant.set(key, promise);
  return promise;
}

const EMPTY_CLINICAL_COUNTS = Object.freeze({
  CntHistoriaClinica: 0,
  CntPracticas: 0,
  CntIndicaciones: 0,
  CntMedicacion: 0,
  CntEstudios: 0,
  CntLaboratorios: 0,
  CntProtocolos: 0,
  CntEpicrisis: 0,
  CntAdjuntos: 0,
  CntEvoluciones: 0,
});

/**
 * Conteos clínicos en lote para las visitas de la página actual.
 * Evita subqueries correlacionadas por fila en el SELECT principal.
 */
async function cargarConteosClinicosPorVisitas(numeroVisitas) {
  const ids = [
    ...new Set(
      (numeroVisitas || [])
        .map((n) => Number(n))
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    ),
  ];
  const map = new Map();
  if (!ids.length) return map;

  const labVisCol = await laboratoriosService.getLabCabeceraVisitSqlColumn().catch(() => null);
  const params = ids.map((id) => ({ value: id }));
  const inList = ids.map((_, i) => `@param${i}`).join(', ');
  const valuesList = ids.map((_, i) => `(@param${i})`).join(', ');

  const labSelect = labVisCol
    ? 'ISNULL(lab.cnt, 0) AS CntLaboratorios'
    : 'CAST(0 AS INT) AS CntLaboratorios';
  const labJoin = labVisCol
    ? `LEFT JOIN (
         SELECT lab.${labVisCol} AS NumeroVisita, COUNT_BIG(1) AS cnt
         FROM dbo.imHCExamenesLabCabecera lab
         WHERE lab.${labVisCol} IN (${inList})
         GROUP BY lab.${labVisCol}
       ) lab ON lab.NumeroVisita = ids.NumeroVisita`
    : '';

  const query = `
    SELECT
      ids.NumeroVisita,
      ISNULL(hci.cnt, 0) AS CntHistoriaClinica,
      ISNULL(fp.cnt, 0) AS CntPracticas,
      ISNULL(iim.cnt, 0) AS CntIndicaciones,
      ISNULL(mc.cnt, 0) AS CntMedicacion,
      ISNULL(pe.cnt, 0) AS CntEstudios,
      ${labSelect},
      ISNULL(hp.cnt, 0) AS CntProtocolos,
      ISNULL(ep.cnt, 0) AS CntEpicrisis,
      ISNULL(adj.cnt, 0) AS CntAdjuntos,
      ISNULL(ev.cnt, 0) AS CntEvoluciones
    FROM (VALUES ${valuesList}) AS ids(NumeroVisita)
    LEFT JOIN (
      SELECT NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imHCI
      WHERE NumeroVisita IN (${inList})
      GROUP BY NumeroVisita
    ) hci ON hci.NumeroVisita = ids.NumeroVisita
    LEFT JOIN (
      SELECT NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imFacpracticas
      WHERE NumeroVisita IN (${inList})
      GROUP BY NumeroVisita
    ) fp ON fp.NumeroVisita = ids.NumeroVisita
    LEFT JOIN (
      SELECT NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imInterIndMedicas
      WHERE NumeroVisita IN (${inList})
      GROUP BY NumeroVisita
    ) iim ON iim.NumeroVisita = ids.NumeroVisita
    LEFT JOIN (
      SELECT NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imInterCtrlMedicamento
      WHERE NumeroVisita IN (${inList})
      GROUP BY NumeroVisita
    ) mc ON mc.NumeroVisita = ids.NumeroVisita
    LEFT JOIN (
      SELECT IdVisita AS NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imPedidosEstudios
      WHERE IdVisita IN (${inList})
      GROUP BY IdVisita
    ) pe ON pe.NumeroVisita = ids.NumeroVisita
    ${labJoin}
    LEFT JOIN (
      SELECT NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.HCProtocolosPtes
      WHERE NumeroVisita IN (${inList})
      GROUP BY NumeroVisita
    ) hp ON hp.NumeroVisita = ids.NumeroVisita
    LEFT JOIN (
      SELECT IdVisita AS NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imHCEpicrisis
      WHERE IdVisita IN (${inList})
      GROUP BY IdVisita
    ) ep ON ep.NumeroVisita = ids.NumeroVisita
    LEFT JOIN (
      SELECT NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imPedidosEstudiosAdjuntos
      WHERE NumeroVisita IN (${inList})
      GROUP BY NumeroVisita
    ) adj ON adj.NumeroVisita = ids.NumeroVisita
    LEFT JOIN (
      SELECT IdVisita AS NumeroVisita, COUNT_BIG(1) AS cnt
      FROM dbo.imHCEvolucion
      WHERE IdVisita IN (${inList})
      GROUP BY IdVisita
    ) ev ON ev.NumeroVisita = ids.NumeroVisita
  `;

  const rows = await executeQuery(query, params);
  for (const row of rows || []) {
    const nv = Number(row.NumeroVisita);
    map.set(nv, {
      CntHistoriaClinica: Number(row.CntHistoriaClinica) || 0,
      CntPracticas: Number(row.CntPracticas) || 0,
      CntIndicaciones: Number(row.CntIndicaciones) || 0,
      CntMedicacion: Number(row.CntMedicacion) || 0,
      CntEstudios: Number(row.CntEstudios) || 0,
      CntLaboratorios: Number(row.CntLaboratorios) || 0,
      CntProtocolos: Number(row.CntProtocolos) || 0,
      CntEpicrisis: Number(row.CntEpicrisis) || 0,
      CntAdjuntos: Number(row.CntAdjuntos) || 0,
      CntEvoluciones: Number(row.CntEvoluciones) || 0,
    });
  }
  return map;
}

async function buscarAdmisiones({
  termino = '',
  dni = '',
  nombreApellido = '',
  fechaInicio = '',
  fechaFin = '',
  porEgreso = '',
  porIngreso = '',
  tipoAtencion = '',
  cliente = '',
  sector = '',
  page = 1,
  limit = 25,
}) {
  const whereParts = [];
  const params = [];
  let visitaExactaParam = -1;
  const flagOn = (v) => ['1', 'true', 'yes', 'si', 'sí'].includes(String(v).trim().toLowerCase());
  const filtrarPorEgreso = flagOn(porEgreso);
  const filtrarPorIngreso = flagOn(porIngreso) && !filtrarPorEgreso;
  const tipoNorm = String(tipoAtencion).trim().toUpperCase();
  const filtrarInternado = tipoNorm === 'I' || tipoNorm === 'INTERNADO';
  const filtrarAmbulatorio = tipoNorm === 'A' || tipoNorm === 'AMBULATORIO';
  const clienteVal = String(cliente).trim();
  const sectorVal = String(sector).trim();

  // Buscador unificado: un solo término que se prueba contra apellido y nombre,
  // documento y número de visita. Van con OR porque el usuario no elige el campo.
  // Los filtros sueltos de abajo siguen existiendo para los llamadores viejos.
  if (String(termino).trim()) {
    const t = String(termino).trim();
    const digits = normalizeDigits(t);
    const alternativas = [`p.ApellidoYNombre LIKE @param${params.length}`];
    params.push({ value: normalizeLike(t) });

    if (digits) {
      alternativas.push(
        `REPLACE(REPLACE(REPLACE(CAST(p.NumeroDocumento AS VARCHAR(50)), '.', ''), '-', ''), ' ', '') LIKE @param${params.length}`,
      );
      params.push({ value: `%${digits}%` });

      const nv = Number(digits);
      if (Number.isSafeInteger(nv) && nv > 0 && t === digits) {
        visitaExactaParam = params.length;
        alternativas.push(`v.NUMEROVISITA = @param${params.length}`);
        params.push({ value: nv });
      }
    }

    whereParts.push(`(${alternativas.join(' OR ')})`);
  }

  if (String(dni).trim()) {
    const digits = normalizeDigits(dni);
    if (digits) {
      whereParts.push(
        `REPLACE(REPLACE(REPLACE(CAST(p.NumeroDocumento AS VARCHAR(50)), '.', ''), '-', ''), ' ', '') LIKE @param${params.length}`
      );
      params.push({ value: `%${digits}%` });
    } else {
      whereParts.push(`CAST(p.NumeroDocumento AS VARCHAR(50)) LIKE @param${params.length}`);
      params.push({ value: normalizeLike(dni) });
    }
  }

  if (String(nombreApellido).trim()) {
    whereParts.push(`p.ApellidoYNombre LIKE @param${params.length}`);
    params.push({ value: normalizeLike(nombreApellido) });
  }

  const egresoSqlExpr = `CAST(dbo.fn_ClarionDATE2SQL(v.FechaEgreso) AS date)`;
  const egresoValidoSql = `TRY_CAST(v.FechaEgreso AS int) IS NOT NULL AND TRY_CAST(v.FechaEgreso AS int) > 0`;
  const fechaIni = String(fechaInicio).trim();
  const fechaFinVal = String(fechaFin).trim();

  if (filtrarPorEgreso) {
    // Solo visitas con egreso real; el rango (si hay) aplica a FechaEgreso.
    whereParts.push(`(${egresoValidoSql})`);
    if (fechaIni) {
      whereParts.push(`${egresoSqlExpr} >= @param${params.length}`);
      params.push({ value: fechaIni });
    }
    if (fechaFinVal) {
      whereParts.push(`${egresoSqlExpr} <= @param${params.length}`);
      params.push({ value: fechaFinVal });
    }
  } else if (fechaIni || fechaFinVal || filtrarPorIngreso) {
    // Ingreso (explícito o por defecto): el rango aplica a FECHAADMISIONS.
    if (fechaIni) {
      whereParts.push(`CAST(v.FECHAADMISIONS AS DATE) >= @param${params.length}`);
      params.push({ value: fechaIni });
    }
    if (fechaFinVal) {
      whereParts.push(`CAST(v.FECHAADMISIONS AS DATE) <= @param${params.length}`);
      params.push({ value: fechaFinVal });
    }
  }

  // Tipo de atención = ClasePaciente (I/H = internación+hospital de día, A = ambulatorio).
  if (filtrarInternado) {
    whereParts.push(`UPPER(LEFT(LTRIM(RTRIM(COALESCE(v.ClasePaciente, ''))), 1)) IN ('I', 'H')`);
  } else if (filtrarAmbulatorio) {
    whereParts.push(`UPPER(LEFT(LTRIM(RTRIM(COALESCE(v.ClasePaciente, ''))), 1)) = 'A'`);
  }

  // Cobertura = imVisita.CLIENTE (código de imClientes).
  if (clienteVal) {
    const clienteNum = Number(clienteVal);
    if (Number.isFinite(clienteNum)) {
      whereParts.push(`TRY_CAST(v.CLIENTE AS int) = @param${params.length}`);
      params.push({ value: clienteNum });
    } else {
      whereParts.push(`LTRIM(RTRIM(CAST(v.CLIENTE AS VARCHAR(50)))) = @param${params.length}`);
      params.push({ value: clienteVal });
    }
  }

  // Sector = imVisita.VALORSECTOR (código de imSectores.Valor).
  if (sectorVal && sectorVal.toLowerCase() !== 'all') {
    whereParts.push(
      `LTRIM(RTRIM(CAST(ISNULL(v.VALORSECTOR, '') AS VARCHAR(50)))) = @param${params.length}`,
    );
    params.push({ value: sectorVal });
  }

  const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(250, Math.max(1, Number(limit) || 25));
  const offset = (safePage - 1) * safeLimit;

  const hasIdSucursal = await visitaTieneIdSucursal();
  const centro = sqlCentroSaludParts(hasIdSucursal);

  const countQuery = `
    SELECT COUNT(1) AS total
    FROM imVisita v
    INNER JOIN imPacientes p ON v.IdPaciente = p.IdPaciente
    ${whereClause}
  `;

  // Listado sin counts correlacionados: primero la página, después conteos en lote.
  const listQuery = `
    SELECT
      v.NumeroVisita,
      v.IdPaciente,
      p.ApellidoYNombre,
      CONVERT(VARBINARY(500), p.ApellidoYNombre) AS ApellidoYNombreBytes,
      p.NumeroDocumento,
      p.NumeroHC,
      LTRIM(RTRIM(ISNULL(p.NumeroSSN, ''))) AS NumeroSSN,
      LTRIM(RTRIM(ISNULL(sx.Descripcion, ''))) AS SexoDescripcion,
      CASE
        WHEN p.FechaNacimiento IS NULL OR p.FechaNacimiento <= 0 OR p.FechaNacimiento > 1000000 THEN NULL
        ELSE CONVERT(varchar(10), DATEADD(day, p.FechaNacimiento, '1800-12-28'), 23)
      END AS FechaNacimiento,
      LTRIM(RTRIM(ISNULL(p.Domicilio, ''))) AS Domicilio,
      LTRIM(RTRIM(ISNULL(CAST(p.TelefonoParticular AS VARCHAR(40)), ''))) AS Telefono,
      COALESCE(
        NULLIF(LTRIM(RTRIM(ISNULL(loc.NombreLocalidad, ''))), ''),
        NULLIF(LTRIM(RTRIM(ISNULL(loc.Localidad, ''))), '')
      ) AS Localidad,
      LTRIM(RTRIM(ISNULL(v.NUMEROINTERNACION, ''))) AS NumeroInternacion,
      ${centro.select},
      LTRIM(RTRIM(ISNULL(cli.RazonSocial, ''))) AS CoberturaOS,
      LTRIM(RTRIM(ISNULL(COALESCE(bed.ValorSector, v.VALORSECTOR), ''))) AS Sector,
      LTRIM(RTRIM(ISNULL(COALESCE(bed.ValorHabitacionCama, v.VALORHABITACIONCAMA), ''))) AS Habitacion,
      CONVERT(VARCHAR(10), v.FECHAADMISIONS, 23) AS FechaAdmision,
      CONVERT(VARCHAR(5), v.FECHAADMISIONS, 108) AS HoraAdmision,
      CONVERT(VARCHAR(10), v.FECHAADMISIONS, 103) AS FechaAdmisionDMY,
      CASE
        WHEN TRY_CAST(v.FechaEgreso AS int) IS NOT NULL
             AND TRY_CAST(v.FechaEgreso AS int) > 0
             AND OBJECT_ID(N'dbo.fn_ClarionDATE2SQL', N'FN') IS NOT NULL
        THEN CONVERT(VARCHAR(10), dbo.fn_ClarionDATE2SQL(v.FechaEgreso), 23)
        ELSE NULL
      END AS FechaEgreso,
      CASE
        WHEN TRY_CAST(v.HoraEgreso AS int) IS NOT NULL
             AND TRY_CAST(v.HoraEgreso AS int) > 0
             AND OBJECT_ID(N'dbo.fn_ClarionTIME2SQL', N'FN') IS NOT NULL
        THEN CONVERT(VARCHAR(5), dbo.fn_ClarionTIME2SQL(v.HoraEgreso), 108)
        ELSE NULL
      END AS HoraEgreso,
      CASE
        WHEN TRY_CAST(v.FechaEgreso AS int) IS NOT NULL
             AND TRY_CAST(v.FechaEgreso AS int) > 0
             AND OBJECT_ID(N'dbo.fn_ClarionDATE2SQL', N'FN') IS NOT NULL
        THEN CONVERT(VARCHAR(10), dbo.fn_ClarionDATE2SQL(v.FechaEgreso), 103)
        ELSE NULL
      END AS FechaEgresoDMY,
      v.TipoPaciente,
      v.ClasePaciente,
      tp.Descripcion AS TipoPacienteDescripcion,
      v.EstadoAmbulatorio,
      ea.Descripcion AS EstadoAmbulatorioDescripcion,
      LTRIM(RTRIM(ISNULL(v.Diagnostico, ''))) AS Diagnostico,
      LTRIM(RTRIM(ISNULL(d.Descripcion, ''))) AS DiagnosticoDescripcion,
      LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) AS ServicioHospital,
      LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) AS LocalizacionEgresado,
      COALESCE(
        NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(smEgr.Descripcion, ''))), ''), '0'),
        NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(secEgr.Descripcion, ''))), ''), '0'),
        NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(sm.Descripcion, ''))), ''), '0'),
        NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(secBed.Descripcion, ''))), ''), '0'),
        NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(secTemp.Descripcion, ''))), ''), '0'),
        CASE
          WHEN LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) IN ('', '0') THEN NULL
          ELSE NULLIF(NULLIF(LTRIM(RTRIM(v.LocalizacionEgresado)), ''), '0')
        END,
        CASE
          WHEN LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) IN ('', '0') THEN NULL
          ELSE NULLIF(NULLIF(LTRIM(RTRIM(v.ServicioHospital)), ''), '0')
        END
      ) AS ServicioEgresoDescripcion,
      LTRIM(RTRIM(ISNULL(oa.RazonSocial, ''))) AS OrigenAdmisionDescripcion,
      LTRIM(RTRIM(ISNULL(de.Descripcion, ''))) AS DisposicionEgresoDescripcion,
      triage.IdClasificacionTriage AS IdClasificacionTriage,
      CASE
        WHEN UPPER(LTRIM(RTRIM(COALESCE(v.ClasePaciente, '')))) = 'A' THEN 'Ambulatorio'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(v.ClasePaciente, '')))) = 'I' THEN 'Internado'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(v.ClasePaciente, '')))) = 'H' THEN 'Hospital de día'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(tp.Descripcion, '')))) LIKE '%AMBUL%' THEN 'Ambulatorio'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(ea.Descripcion, '')))) LIKE '%AMBUL%' THEN 'Ambulatorio'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(ea.Descripcion, '')))) LIKE '%INTERN%' THEN 'Internado'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(tp.Descripcion, '')))) LIKE '%INTERN%' THEN 'Internado'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(v.TipoPaciente, '')))) IN ('A', 'AMB', 'AMBU', 'AMBULATORIO') THEN 'Ambulatorio'
        WHEN UPPER(LTRIM(RTRIM(COALESCE(v.TipoPaciente, '')))) IN ('I', 'INT', 'INTERNADO') THEN 'Internado'
        ELSE 'Sin clasificar'
      END AS TipoAtencion,
      CASE
        WHEN UPPER(LTRIM(RTRIM(COALESCE(v.ClasePaciente, '')))) IN ('I', 'H')
          OR UPPER(LTRIM(RTRIM(COALESCE(tp.Descripcion, '')))) LIKE '%INTERN%'
          OR UPPER(LTRIM(RTRIM(COALESCE(ea.Descripcion, '')))) LIKE '%INTERN%'
          OR UPPER(LTRIM(RTRIM(COALESCE(v.TipoPaciente, '')))) IN ('I', 'INT', 'INTERNADO')
        THEN
          CASE
            WHEN v.FECHAADMISIONS IS NULL THEN NULL
            ELSE DATEDIFF(
              day,
              CAST(v.FECHAADMISIONS AS date),
              COALESCE(
                CASE
                  WHEN TRY_CAST(v.FechaEgreso AS int) IS NOT NULL
                       AND TRY_CAST(v.FechaEgreso AS int) > 0
                       AND OBJECT_ID(N'dbo.fn_ClarionDATE2SQL', N'FN') IS NOT NULL
                       AND CAST(dbo.fn_ClarionDATE2SQL(v.FechaEgreso) AS date) >= CAST(v.FECHAADMISIONS AS date)
                  THEN CAST(dbo.fn_ClarionDATE2SQL(v.FechaEgreso) AS date)
                  ELSE NULL
                END,
                CAST(GETDATE() AS date)
              )
            ) + 1
          END
        ELSE NULL
      END AS DiasInternacion
    FROM imVisita v
    INNER JOIN imPacientes p ON v.IdPaciente = p.IdPaciente
    LEFT JOIN dbo.imSexo sx ON p.Sexo = sx.Valor
    LEFT JOIN dbo.imLocalidades loc ON p.ValorLocalidad = loc.Valor
    LEFT JOIN imTipoPaciente tp ON v.TipoPaciente = tp.Valor
    LEFT JOIN imEstadoAmbulatorio ea ON v.EstadoAmbulatorio = ea.Valor
    LEFT JOIN imDiagnosticos d ON LTRIM(RTRIM(ISNULL(v.Diagnostico, ''))) = LTRIM(RTRIM(ISNULL(d.CodigoOMS, '')))
    LEFT JOIN imClientes cli ON v.CLIENTE = cli.Valor
    ${centro.join}
    LEFT JOIN imServiciosMedicos sm ON LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) = LTRIM(RTRIM(ISNULL(sm.Valor, '')))
      AND LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) NOT IN ('', '0')
    LEFT JOIN imServiciosMedicos smEgr ON LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) = LTRIM(RTRIM(ISNULL(smEgr.Valor, '')))
      AND LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) NOT IN ('', '0')
    LEFT JOIN imSectores secEgr ON LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) = LTRIM(RTRIM(ISNULL(secEgr.Valor, '')))
      AND LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) NOT IN ('', '0')
    LEFT JOIN imSectores secTemp ON LTRIM(RTRIM(ISNULL(v.LocalizacionTemporal, ''))) = LTRIM(RTRIM(ISNULL(secTemp.Valor, '')))
      AND LTRIM(RTRIM(ISNULL(v.LocalizacionTemporal, ''))) NOT IN ('', '0')
    OUTER APPLY (
      SELECT TOP 1 hc.ValorSector, hc.ValorHabitacionCama
      FROM dbo.imHabitacionCamas hc
      WHERE hc.NumeroVisita = v.NumeroVisita
      ORDER BY
        CASE
          WHEN LTRIM(RTRIM(ISNULL(hc.ValorSector, ''))) = LTRIM(RTRIM(ISNULL(v.ValorSector, '')))
           AND LTRIM(RTRIM(ISNULL(hc.ValorHabitacionCama, ''))) = LTRIM(RTRIM(ISNULL(v.ValorHabitacionCama, '')))
          THEN 0 ELSE 1
        END,
        CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(hc.ValorEstadoCama, '')))) = 'O' THEN 0 ELSE 1 END
    ) bed
    LEFT JOIN imSectores secBed ON LTRIM(RTRIM(ISNULL(bed.ValorSector, ''))) = LTRIM(RTRIM(ISNULL(secBed.Valor, '')))
    LEFT JOIN dbo.imCentroAsistencial oa ON v.ORIGENADMISION = oa.Valor
    LEFT JOIN dbo.imDisposicionEgreso de ON TRY_CAST(v.DISPOSICIONEGRESO AS int) = TRY_CAST(de.Valor AS int)
    OUTER APPLY (
      SELECT TOP 1 t.IdClasificacionTriage
      FROM dbo.imTurnos t
      WHERE t.NumeroVisita = v.NumeroVisita
        AND t.IdClasificacionTriage IS NOT NULL
        AND TRY_CAST(t.IdClasificacionTriage AS int) BETWEEN 1 AND 5
      ORDER BY t.IdTurno DESC
    ) triage
    ${whereClause}
    ORDER BY ${
      visitaExactaParam >= 0
        ? `CASE WHEN v.NUMEROVISITA = @param${visitaExactaParam} THEN 0 ELSE 1 END, `
        : ''
    }v.FECHAADMISIONS DESC, v.NumeroVisita DESC
    OFFSET @param${params.length} ROWS FETCH NEXT @param${params.length + 1} ROWS ONLY
  `;

  const [countRows, listRows] = await Promise.all([
    executeQuery(countQuery, params),
    executeQuery(listQuery, [...params, { value: offset }, { value: safeLimit }]),
  ]);

  const baseRows = listRows || [];
  const countsByVisita = await cargarConteosClinicosPorVisitas(
    baseRows.map((r) => r.NumeroVisita),
  );
  const data = baseRows.map((row) => {
    applyClarionTextFromBytes(row, 'ApellidoYNombre', 'ApellidoYNombreBytes');
    const cnt = countsByVisita.get(Number(row.NumeroVisita)) || EMPTY_CLINICAL_COUNTS;
    return { ...row, ...cnt };
  });

  const total = Number(countRows?.[0]?.total || 0);
  return {
    data,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit) || 0,
    },
  };
}

async function obtenerResumenAdmision(numeroVisita) {
  const rows = await executeQuery(
    `
      SELECT TOP 1
        v.NumeroVisita,
        v.IdPaciente,
        p.ApellidoYNombre,
        CONVERT(VARBINARY(500), p.ApellidoYNombre) AS ApellidoYNombreBytes,
        p.NumeroDocumento,
        p.NumeroHC,
        CONVERT(VARCHAR(10), v.FECHAADMISIONS, 23) AS FechaAdmision,
        CONVERT(VARCHAR(5), v.FECHAADMISIONS, 108) AS HoraAdmision,
        LTRIM(RTRIM(ISNULL(v.Diagnostico, ''))) AS Diagnostico,
        LTRIM(RTRIM(ISNULL(d.Descripcion, ''))) AS DiagnosticoDescripcion,
        LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) AS ServicioHospital,
        LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) AS LocalizacionEgresado,
        COALESCE(
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(smEgr.Descripcion, ''))), ''), '0'),
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(secEgr.Descripcion, ''))), ''), '0'),
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(sm.Descripcion, ''))), ''), '0'),
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(secBed.Descripcion, ''))), ''), '0'),
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(secTemp.Descripcion, ''))), ''), '0'),
          CASE
            WHEN LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) IN ('', '0') THEN NULL
            ELSE NULLIF(NULLIF(LTRIM(RTRIM(v.LocalizacionEgresado)), ''), '0')
          END,
          CASE
            WHEN LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) IN ('', '0') THEN NULL
            ELSE NULLIF(NULLIF(LTRIM(RTRIM(v.ServicioHospital)), ''), '0')
          END
        ) AS ServicioEgresoDescripcion
      FROM imVisita v
      INNER JOIN imPacientes p ON v.IdPaciente = p.IdPaciente
      LEFT JOIN imDiagnosticos d ON LTRIM(RTRIM(ISNULL(v.Diagnostico, ''))) = LTRIM(RTRIM(ISNULL(d.CodigoOMS, '')))
      LEFT JOIN imServiciosMedicos sm ON LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) = LTRIM(RTRIM(ISNULL(sm.Valor, '')))
        AND LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) NOT IN ('', '0')
      LEFT JOIN imServiciosMedicos smEgr ON LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) = LTRIM(RTRIM(ISNULL(smEgr.Valor, '')))
        AND LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) NOT IN ('', '0')
      LEFT JOIN imSectores secEgr ON LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) = LTRIM(RTRIM(ISNULL(secEgr.Valor, '')))
        AND LTRIM(RTRIM(ISNULL(v.LocalizacionEgresado, ''))) NOT IN ('', '0')
      LEFT JOIN imSectores secTemp ON LTRIM(RTRIM(ISNULL(v.LocalizacionTemporal, ''))) = LTRIM(RTRIM(ISNULL(secTemp.Valor, '')))
        AND LTRIM(RTRIM(ISNULL(v.LocalizacionTemporal, ''))) NOT IN ('', '0')
      OUTER APPLY (
        SELECT TOP 1 hc.ValorSector
        FROM dbo.imHabitacionCamas hc
        WHERE hc.NumeroVisita = v.NumeroVisita
        ORDER BY
          CASE
            WHEN LTRIM(RTRIM(ISNULL(hc.ValorSector, ''))) = LTRIM(RTRIM(ISNULL(v.ValorSector, '')))
            THEN 0 ELSE 1
          END,
          CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(hc.ValorEstadoCama, '')))) = 'O' THEN 0 ELSE 1 END
      ) bed
      LEFT JOIN imSectores secBed ON LTRIM(RTRIM(ISNULL(bed.ValorSector, ''))) = LTRIM(RTRIM(ISNULL(secBed.Valor, '')))
      WHERE v.NumeroVisita = @param0
    `,
    [{ value: numeroVisita }]
  );
  const row = rows?.[0] || null;
  if (row) applyClarionTextFromBytes(row, 'ApellidoYNombre', 'ApellidoYNombreBytes');
  return row;
}

/** Números de visita de un paciente (más recientes primero). */
async function listarNumerosVisitaPaciente(idPaciente, limit = 100) {
  const id = Number(idPaciente);
  if (!Number.isFinite(id) || id <= 0) return [];
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 100));
  const rows = await executeQuery(
    `
      SELECT TOP (@p1) v.NumeroVisita
      FROM dbo.imVisita v
      WHERE v.IdPaciente = @p0
      ORDER BY v.FECHAADMISIONS DESC, v.NumeroVisita DESC
    `,
    [
      { value: id, type: 'Int' },
      { value: safeLimit, type: 'Int' },
    ],
  );
  return (rows || [])
    .map((r) => Number(r.NumeroVisita))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function _clarionFechaIso(fechaClarion) {
	const d = convertirFechaClarionADate(fechaClarion);
	return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

function _clarionHoraHm(horaClarion) {
	const s = convertirHoraClarionAString(horaClarion);
	return s ? s.slice(0, 5) : null;
}

/**
 * Descripción desde imPracticasXConvenios (códigos que no están en el nomenclador
 * unificado, p.ej. prestaciones solo cargadas por convenio). Preferir el CONTRATO
 * de la visita si coincide.
 */
function _sqlDescripcionPracticaXConvenio() {
	return `(
      SELECT TOP 1 LTRIM(RTRIM(CONVERT(VARCHAR(250), x.Descripcion)))
      FROM dbo.imPracticasXConvenios x
      WHERE LTRIM(RTRIM(CONVERT(VARCHAR(50), x.IdPractica))) =
            LTRIM(RTRIM(CONVERT(VARCHAR(50), fp.Practica)))
        AND NULLIF(LTRIM(RTRIM(CONVERT(VARCHAR(250), x.Descripcion))), '') IS NOT NULL
      ORDER BY
        CASE
          WHEN x.IdConvenio = (
            SELECT TOP 1 ISNULL(v.CONTRATO, 0)
            FROM dbo.imVisita v
            WHERE v.NUMEROVISITA = fp.NumeroVisita
          ) THEN 0
          ELSE 1
        END,
        LEN(LTRIM(RTRIM(CONVERT(VARCHAR(250), x.Descripcion)))) DESC
    )`;
}

/** Una descripción por código (evita duplicados del nomenclador). */
function _sqlDescripcionPractica(nomenclador) {
	const xConv = _sqlDescripcionPracticaXConvenio();
	// Preferir imPracticasXConvenios: muchas prestaciones (p.ej. 200150) sólo tienen
	// nombre útil ahí; el nomenclador unificado a veces viene vacío o es el código.
	if (!nomenclador) {
		return `COALESCE(
      ${xConv},
      NULLIF(LTRIM(RTRIM(CONVERT(VARCHAR(250), fp.DescPractica))), ''),
      CONVERT(VARCHAR(50), fp.Practica)
    )`;
	}
	const { codeCol, descCol } = nomenclador;
	return `COALESCE(
    ${xConv},
    NULLIF((
      SELECT TOP 1 LTRIM(RTRIM(CONVERT(VARCHAR(250), n.[${descCol}])))
      FROM dbo.VUnionModuladasNomenclador n
      WHERE LTRIM(RTRIM(CONVERT(VARCHAR(50), fp.Practica))) =
            LTRIM(RTRIM(CONVERT(VARCHAR(50), n.[${codeCol}])))
        AND NULLIF(LTRIM(RTRIM(CONVERT(VARCHAR(250), n.[${descCol}]))), '') IS NOT NULL
        AND LTRIM(RTRIM(CONVERT(VARCHAR(250), n.[${descCol}]))) <>
            LTRIM(RTRIM(CONVERT(VARCHAR(50), fp.Practica)))
      ORDER BY
        CASE WHEN UPPER(LTRIM(RTRIM(CONVERT(VARCHAR(250), n.[${descCol}])))) LIKE '%PRE ANEST%' THEN 1 ELSE 0 END,
        LEN(LTRIM(RTRIM(CONVERT(VARCHAR(250), n.[${descCol}])))) DESC
    ), ''),
    NULLIF(LTRIM(RTRIM(CONVERT(VARCHAR(250), fp.DescPractica))), ''),
    CONVERT(VARCHAR(50), fp.Practica)
  )`;
}

async function _profesionalesPorPracticas(valoresPractica) {
	const ids = [...new Set(valoresPractica.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))];
	if (!ids.length) return new Map();

	const params = ids.map((v, i) => ({ value: v, type: 'Int' }));
	const inList = ids.map((_, i) => `@p${i}`).join(', ');
	const rows = await executeQuery(
		`
      SELECT
        fprof.Valor,
        fprof.Matricula,
        fprof.Funcion,
        fn.Descripcion AS FuncionDescripcion,
        LTRIM(RTRIM(per.ApellidoNombre)) AS ProfesionalNombre,
        per.Valor AS IdPersonal,
        per.Matricula AS MatriculaPersonal
      FROM dbo.imFacProfesionales fprof
      OUTER APPLY (
        SELECT TOP 1 p.ApellidoNombre, p.Valor, p.Matricula
        FROM dbo.imPersonal p
        WHERE p.Valor = fprof.Matricula OR p.Matricula = fprof.Matricula
        ORDER BY CASE WHEN p.Valor = fprof.Matricula THEN 0 ELSE 1 END
      ) per
      LEFT JOIN dbo.imFunciones fn ON fn.Valor = fprof.Funcion
      WHERE fprof.Valor IN (${inList})
      ORDER BY fprof.Valor, fprof.Funcion, fprof.Matricula
    `,
		params,
	);

	const map = new Map();
	for (const r of rows || []) {
		const valor = Number(r.Valor);
		if (!map.has(valor)) map.set(valor, []);
		const nombre = String(r.ProfesionalNombre || '').trim() || 'Profesional sin identificar';
		const funcion = String(r.FuncionDescripcion || '').trim();
		const etiqueta = funcion ? `${nombre} (${funcion})` : nombre;
		map.get(valor).push({
			nombre,
			matricula: Number(r.Matricula) || null,
			idPersonal: Number(r.IdPersonal) || null,
			matriculaPersonal: Number(r.MatriculaPersonal) || null,
			funcion: Number(r.Funcion) || null,
			funcionDescripcion: funcion || null,
			etiqueta,
		});
	}
	return map;
}

/**
 * Solicitantes de pedidos cumplidos (estudios/IC), indexados por id de resultado
 * (imProtocolosResultados.IdProtocolo). La práctica facturable del estudio lleva ese id en
 * imFacPracticas.NroInforme — misma convención que iMedic escritorio.
 */
async function _solicitantesPedidosPorVisita(numeroVisita) {
	const rows = await executeQuery(
		`
      SELECT
        pe.IdPedido,
        pe.IdProtocolo,
        pe.ValorProfesional AS Matricula,
        LTRIM(RTRIM(ISNULL(per.ApellidoNombre, ''))) AS Nombre
      FROM dbo.imPedidosEstudios pe
      OUTER APPLY (
        SELECT TOP 1 LTRIM(RTRIM(ISNULL(p.ApellidoNombre, ''))) AS ApellidoNombre
        FROM dbo.imPersonal p
        WHERE ISNULL(pe.ValorProfesional, 0) <> 0
          AND (p.Valor = pe.ValorProfesional OR p.Matricula = pe.ValorProfesional)
        ORDER BY
          CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(p.ApellidoNombre, ''))), '') IS NOT NULL THEN 0 ELSE 1 END,
          CASE WHEN p.Matricula = pe.ValorProfesional THEN 0 ELSE 1 END
      ) per
      WHERE pe.IdVisita = @p0 AND pe.IdProtocolo IS NOT NULL AND pe.IdProtocolo > 0
    `,
		[{ value: numeroVisita, type: 'Int' }],
	).catch(() => []);

	const byResultado = new Map();
	for (const r of rows || []) {
		const idProt = Number(r.IdProtocolo) || 0;
		const nombre = String(r.Nombre || '').trim();
		const matricula = Number(r.Matricula) || 0;
		if (idProt <= 0 || !nombre) continue;
		if (!byResultado.has(idProt)) {
			byResultado.set(idProt, {
				nombre,
				matricula: matricula > 0 ? matricula : null,
				idPedido: Number(r.IdPedido) || null,
			});
		}
	}
	return byResultado;
}

async function _medicoDelTurnoPorVisita(numeroVisita) {
	const turno = await executeQuery(
		`SELECT TOP 1 t.Profesional, t.HoraSalida, t.FechaAsignada
		 FROM dbo.imTurnos t
		 WHERE t.NumeroVisita = @p0
		 ORDER BY t.IdTurno DESC`,
		[{ value: numeroVisita, type: 'Int' }],
	);
	if (!turno.length) return null;
	const matricula = Number(turno[0].Profesional) || 0;
	if (matricula <= 0 || matricula === MATRICULA_SISTEMA) return null;
	const pers = await executeQuery(
		`SELECT TOP 1 LTRIM(RTRIM(ApellidoNombre)) AS Nombre, Matricula
		 FROM dbo.imPersonal WHERE Matricula = @p0`,
		[{ value: matricula, type: 'Int' }],
	);
	const nombre = String(pers[0]?.Nombre || '').trim();
	return {
		matricula,
		nombre: nombre || `Mat. ${matricula}`,
		horaSalida: _clarionHoraHm(turno[0].HoraSalida),
	};
}

/**
 * Prácticas agrupadas por código (una fila por práctica distinta, con veces, cantidad y rango de fechas).
 * Liviana a propósito: la descripción se resuelve UNA vez por código y no por cada fila facturada
 * (en internaciones largas hay cientos de filas y las subconsultas por fila no terminan a tiempo).
 * Para consumidores que solo necesitan "qué prácticas hubo" (epicrisis con IA).
 */
async function obtenerPracticasResumenPorVisita(numeroVisita) {
	// Búsqueda directa por IDPractica (igual que protocolos.service): usa índice. El resolver
	// completo (_sqlDescripcionPractica) convierte/recorta ambos lados y escanea catálogos enteros.
	const rows = await executeQuery(
		`
      SELECT
        fp.Practica,
        fp.NumeroVisita,
        fp.DescPractica,
        LTRIM(RTRIM(ISNULL(COALESCE(mo.Descripcion, no.Descripcion), ''))) AS PracticaDescripcion,
        fp.Veces,
        fp.Cantidad,
        fp.PrimeraFecha,
        fp.UltimaFecha
      FROM (
        SELECT g.Practica, g.NumeroVisita,
               MAX(g.DescPractica) AS DescPractica,
               COUNT(*) AS Veces,
               SUM(ISNULL(g.CantidadPractica, 1)) AS Cantidad,
               MIN(g.FechaPractica) AS PrimeraFecha,
               MAX(g.FechaPractica) AS UltimaFecha
        FROM dbo.imFacPracticas g
        WHERE g.NumeroVisita = @p0
        GROUP BY g.Practica, g.NumeroVisita
      ) fp
      OUTER APPLY (
        SELECT TOP 1 Descripcion FROM dbo.imModuladas WHERE IDPractica = fp.Practica
      ) mo
      OUTER APPLY (
        SELECT TOP 1 Descripcion FROM dbo.imNomenclador WHERE IDPractica = fp.Practica
      ) no
      ORDER BY fp.PrimeraFecha, fp.Practica
    `,
		[{ value: numeroVisita, type: 'Int' }],
	);
	return (rows || []).map((r) => ({
		Practica: r.Practica,
		PracticaDescripcion: String(r.PracticaDescripcion || r.DescPractica || r.Practica || '').trim(),
		CantidadPractica: Number(r.Cantidad) || 1,
		Veces: Number(r.Veces) || 1,
		FechaPractica: _clarionFechaIso(r.PrimeraFecha),
		FechaUltimaPractica: _clarionFechaIso(r.UltimaFecha),
	}));
}

async function obtenerPracticasPorVisita(numeroVisita) {
	const nomenclador = await getPracticasNomencladorResolver();
	const descSql = _sqlDescripcionPractica(nomenclador);
	const medicoTurno = await _medicoDelTurnoPorVisita(numeroVisita);
	const solicitantes = await _solicitantesPedidosPorVisita(numeroVisita);

	const hasIdProtCol = await executeQuery(
		`SELECT CASE WHEN COL_LENGTH('dbo.imFacPracticas', 'IdProtocolo') IS NULL THEN 0 ELSE 1 END AS ok`,
	)
		.then((r) => Number(r?.[0]?.ok) === 1)
		.catch(() => false);

	const idProtSelect = hasIdProtCol ? 'fp.IdProtocolo,' : 'CAST(NULL AS INT) AS IdProtocolo,';

	const rows = await executeQuery(
		`
      SELECT
        fp.Valor,
        fp.NumeroVisita,
        fp.Practica,
        ${descSql} AS PracticaDescripcion,
        fp.TipoPractica,
        fp.CantidadPractica,
        fp.FechaPractica,
        fp.HoraPracticaInicio,
        fp.HoraPracticaFin,
        LTRIM(RTRIM(fp.ValorSector)) AS ValorSector,
        NULLIF(LTRIM(RTRIM(ISNULL(sec.Descripcion, ''))), '') AS SectorDescripcion,
        fp.Estado,
        fp.Factura,
        fp.Autorizada,
        fp.CodOperador,
        fp.NroInforme,
        fp.NroAutorizacion,
        ${idProtSelect}
        fp.Valor AS ValorFac
      FROM dbo.imFacPracticas fp
      LEFT JOIN dbo.imSectores sec ON LTRIM(RTRIM(sec.Valor)) = LTRIM(RTRIM(fp.ValorSector))
      WHERE fp.NumeroVisita = @p0
      ORDER BY fp.FechaPractica DESC, fp.HoraPracticaInicio DESC, fp.Valor DESC
    `,
		[{ value: numeroVisita, type: 'Int' }],
	);

	const profMap = await _profesionalesPorPracticas((rows || []).map((r) => r.Valor));

	return (rows || []).map((r) => {
		const valor = Number(r.Valor);
		const idProt = Number(r.IdProtocolo) || 0;
		const profFact = profMap.get(valor) || [];
		const horaPractica =
			_clarionHoraHm(r.HoraPracticaInicio) || medicoTurno?.horaSalida || null;

		// NroInforme > 0 ⇒ práctica de un estudio/IC: el solicitante es el del pedido.
		// IdProtocolo (cabecera quirúrgica) no identifica pedidos.
		const nroInforme = Number(r.NroInforme) || 0;
		const solicitante = (nroInforme > 0 && solicitantes.get(nroInforme)) || null;

		const realizadoresNombres = profFact.map((p) => p.etiqueta);
		const firmantes = profFact
			.filter((p) => p.idPersonal)
			.map((p) => ({ nombre: p.nombre, matricula: p.matriculaPersonal, valor: p.idPersonal }));
		// Fallback: médico del turno solo si no hay profesionales en la práctica
		if (!realizadoresNombres.length && medicoTurno?.nombre) {
			const solMat = solicitante?.matricula != null ? Number(solicitante.matricula) : null;
			const mismoQueSolicita =
				solMat != null && Number(medicoTurno.matricula) === solMat;
			if (!solicitante || !mismoQueSolicita) {
				realizadoresNombres.push(medicoTurno.nombre);
				firmantes.push({ nombre: medicoTurno.nombre, matricula: medicoTurno.matricula });
			}
		}

		const partes = [];
		if (solicitante?.nombre) partes.push(`Solicita: ${solicitante.nombre}`);
		if (realizadoresNombres.length) {
			partes.push(
				`${solicitante?.nombre ? 'Realizó' : 'Prof.'}: ${realizadoresNombres.join(', ')}`,
			);
		}

		return {
			Valor: valor,
			NumeroVisita: Number(r.NumeroVisita),
			Practica: r.Practica,
			PracticaDescripcion: String(r.PracticaDescripcion || r.Practica || '').trim(),
			TipoPractica: r.TipoPractica != null ? String(r.TipoPractica).trim() : '',
			CantidadPractica: r.CantidadPractica,
			FechaPractica: _clarionFechaIso(r.FechaPractica),
			HoraPracticaInicio: horaPractica,
			HoraPracticaFin: _clarionHoraHm(r.HoraPracticaFin),
			ValorSector: r.ValorSector,
			SectorDescripcion: r.SectorDescripcion || null,
			Estado: r.Estado,
			Factura: r.Factura,
			Autorizada: r.Autorizada,
			CodOperador: r.CodOperador,
			NroInforme: r.NroInforme,
			NroAutorizacion: r.NroAutorizacion,
			IdProtocolo: idProt > 0 ? idProt : null,
			MatriculaMedicoTurno: medicoTurno?.matricula ?? null,
			SolicitanteNombre: solicitante?.nombre || null,
			Realizadores: realizadoresNombres,
			Firmantes: firmantes,
			Profesionales: partes.join(' · '),
			ProfesionalesLista: partes,
		};
	});
}

/** Todas las secciones de la historia de una visita (detalle y export usan la misma lista). */
const VISITA_SECCIONES = [
  'admision',
  'hcIngreso',
  'indicaciones',
  'estudios',
  'interconsultas',
  'protocolos',
  'practicas',
  'evoluciones',
  'epicrisis',
  'laboratorios',
  'controles',
  'medicamentos',
  'evolucionEnfermeria',
  'balanceHidrico',
  'dietas',
  'insumos',
  'movimientos',
  'adjuntos',
];

/** Admisión con cobertura, médicos, ubicación y egreso (misma consulta que datos principales). */
async function obtenerAdmisionDetallada(numeroVisita) {
  const [resumen, completa] = await Promise.all([
    obtenerResumenAdmision(numeroVisita),
    settled(() => _consultarVisitaCompleta(numeroVisita), null),
  ]);
  if (!resumen) return null;
  const out = { ...(completa || {}), ...resumen };
  const ingreso = toYmd(out.FechaAdmision);
  if (ingreso) {
    const fin = toYmd(out.FechaEgreso) || new Date().toISOString().slice(0, 10);
    const dias = Math.round((Date.parse(fin) - Date.parse(ingreso)) / 86400000);
    out.DiasEstadia = Number.isFinite(dias) && dias >= 0 ? dias : null;
  }
  out.Egresada = Boolean(toYmd(out.FechaEgreso));
  return out;
}

/**
 * Carga cruda de cada bloque clínico de la visita. Una sola fuente para el detalle
 * de admisión y para el PDF, así ambos muestran exactamente lo mismo.
 * @param {number} numeroVisita
 * @param {Set<string>} need secciones a cargar (claves de VISITA_SECCIONES)
 */
async function cargarDatosClinicosVisita(numeroVisita, need) {
  const today = new Date().toISOString().slice(0, 10);
  const skip = Promise.resolve([]);
  const FALLO = Symbol('fallo');
  const seccionesConError = [];
  const load = (key, factory) =>
    need.has(key)
      ? settled(factory, FALLO).then((v) => {
          if (v !== FALLO) return v;
          seccionesConError.push(key);
          return [];
        })
      : skip;

  const [
    historiaClinica,
    indicaciones,
    practicas,
    medicamentos,
    evolucionesMedicas,
    adjuntos,
    estudios,
    protocolos,
    epicrisis,
    interconsultas,
    controles,
    balanceHidrico,
    evolucionesEnfermeria,
    insumos,
    dietas,
    movimientos,
    laboratorios,
  ] = await Promise.all([
    load('hcIngreso', () => obtenerHCIngresoPorVisita(numeroVisita)),
    // En la historia clínica también van las suspendidas (quedan marcadas como tales).
    // Sin TOP: el corte es por fila (padres + hijas) y en internaciones largas perdía días.
    load('indicaciones', () =>
      indicacionesService.getIndicacionesByVisita(numeroVisita, { incluirSuspendidas: true }),
    ),
    load('practicas', () => obtenerPracticasPorVisita(numeroVisita)),
    load('medicamentos', () => medicacionControlService.obtenerMedicacionPorVisita(numeroVisita)),
    load('evoluciones', () => evolucionesService.obtenerEvolucionesPorVisitaYFecha(numeroVisita, today, null)),
    load('adjuntos', () => adjuntosService.getAdjuntosPorVisita(numeroVisita)),
    load('estudios', () => obtenerEstudiosPorVisitaAd(numeroVisita)),
    load('protocolos', () => protocolosService.listarPorVisita(numeroVisita)),
    load('epicrisis', () => getEpicrisisService().listarPorVisita(numeroVisita)),
    load('interconsultas', () => interconsultasService.listarPorVisita(numeroVisita)),
    load('controles', () => controlesFrecuentesService.obtenerControlesPorVisitaYFecha(numeroVisita, today, 'all')),
    load('balanceHidrico', () => balanceHidricoService.obtenerPorVisita(numeroVisita)),
    load('evolucionEnfermeria', () =>
      evolucionEnfermeriaService.obtenerEvolucionesPorVisitaYFecha(numeroVisita, today, null),
    ),
    load('insumos', () => indicacionesService.getInsumosByVisitaAndDate(numeroVisita, today, { days: 'all' })),
    load('dietas', () => dietaControlService.obtenerPorVisitaYFecha(numeroVisita, today, 'all')),
    load('movimientos', () => visitaMovimientosService.obtenerMovimientosVisita(numeroVisita)),
    load('laboratorios', () => laboratoriosService.obtenerExamenesPorVisita(numeroVisita)),
  ]);

  return {
    historiaClinica: asArray(historiaClinica),
    // Incluye las de control (C/A): carga clínica las lista en la hoja de indicaciones.
    indicaciones: asArray(indicaciones),
    practicas: asArray(practicas),
    medicamentos: asArray(medicamentos),
    evolucionesMedicas: asArray(evolucionesMedicas),
    adjuntos: asArray(adjuntos),
    // Las interconsultas son pedidos tipo 33 pero tienen su propio bloque.
    estudios: asArray(estudios).filter((e) => e.idTipoPedido !== interconsultasService.ID_TIPO_INTERCONSULTA),
    protocolos: asArray(protocolos),
    epicrisis: asArray(epicrisis),
    interconsultas: asArray(interconsultas),
    controles: asArray(controles),
    balanceHidrico: asArray(balanceHidrico),
    evolucionesEnfermeria: asArray(evolucionesEnfermeria),
    insumos: asArray(insumos),
    dietas: asArray(dietas),
    movimientos: asArray(movimientos),
    laboratorios: asArray(laboratorios),
    seccionesConError,
  };
}

/** Payload con admisión y bloques clínicos vacíos (apertura rápida del detalle). */
function payloadDetalleShell(visita) {
  return {
    generadoEn: new Date().toISOString(),
    admision: visita,
    historialClinico: [],
    practicasPaciente: [],
    practicas: {
      laboratorios: [],
      adjuntos: [],
    },
    medicamentos: [],
    indicaciones: [],
    evolucionesMedicas: [],
    estudios: [],
    interconsultas: [],
    protocolos: [],
    epicrisis: [],
    controles: [],
    balanceHidrico: [],
    evolucionesEnfermeria: [],
    dietas: [],
    insumos: [],
    movimientos: [],
    clinicoCompleto: false,
  };
}

/** Mapea el resultado de `cargarDatosClinicosVisita` al shape del detalle/export. */
function clinicoAPayloadParcial(d, need) {
  const out = {};
  if (need.has('hcIngreso')) out.historialClinico = d.historiaClinica;
  if (need.has('practicas')) out.practicasPaciente = d.practicas;
  if (need.has('medicamentos')) out.medicamentos = d.medicamentos;
  if (need.has('indicaciones')) out.indicaciones = d.indicaciones;
  if (need.has('evoluciones')) out.evolucionesMedicas = d.evolucionesMedicas;
  if (need.has('estudios')) out.estudios = d.estudios;
  if (need.has('interconsultas')) out.interconsultas = d.interconsultas;
  if (need.has('protocolos')) out.protocolos = d.protocolos;
  if (need.has('epicrisis')) out.epicrisis = d.epicrisis;
  if (need.has('controles')) out.controles = d.controles;
  if (need.has('balanceHidrico')) out.balanceHidrico = d.balanceHidrico;
  if (need.has('evolucionEnfermeria')) out.evolucionesEnfermeria = d.evolucionesEnfermeria;
  if (need.has('dietas')) out.dietas = d.dietas;
  if (need.has('insumos')) out.insumos = d.insumos;
  if (need.has('movimientos')) out.movimientos = d.movimientos;

  const practicas = {};
  if (need.has('laboratorios')) practicas.laboratorios = d.laboratorios;
  if (need.has('adjuntos')) practicas.adjuntos = d.adjuntos;
  if (Object.keys(practicas).length) out.practicas = practicas;
  if (d.seccionesConError?.length) out.seccionesConError = d.seccionesConError;
  return out;
}

/** Solo datos de admisión: abre el modal sin esperar toda la HC (internados largos). */
async function exportarAdmisionShell(numeroVisita) {
  const visita = await obtenerAdmisionDetallada(numeroVisita);
  if (!visita) return null;
  return jsonSafe(payloadDetalleShell(visita));
}

/**
 * Carga un subconjunto de bloques clínicos (misma forma parcial que el detalle completo).
 * @param {number} numeroVisita
 * @param {string[]} sections claves de VISITA_SECCIONES (excepto admision)
 */
async function exportarSeccionesClinicas(numeroVisita, sections) {
  const need = new Set(
    (Array.isArray(sections) ? sections : [])
      .map(String)
      .filter((s) => VISITA_SECCIONES.includes(s) && s !== 'admision'),
  );
  if (need.size === 0) return {};
  const d = await cargarDatosClinicosVisita(numeroVisita, need);
  return jsonSafe(clinicoAPayloadParcial(d, need));
}

async function exportarAdmisionCompleta(numeroVisita) {
  const visita = await obtenerAdmisionDetallada(numeroVisita);
  if (!visita) return null;

  const need = new Set(VISITA_SECCIONES);
  const d = await cargarDatosClinicosVisita(numeroVisita, need);

  return jsonSafe({
    ...payloadDetalleShell(visita),
    ...clinicoAPayloadParcial(d, need),
    clinicoCompleto: true,
  });
}

/** YYYY-MM-DD o null si no se puede inferir */
function toYmd(val) {
  if (val == null || val === '') return null;
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return null;
}

function inDateRange(ymd, fechaInicio, fechaFin, exportAll) {
  if (exportAll) return true;
  const ini = String(fechaInicio || '').trim();
  const fin = String(fechaFin || '').trim();
  if (!ini && !fin) return true;
  if (!ymd) return true;
  if (ini && ymd < ini) return false;
  if (fin && ymd > fin) return false;
  return true;
}

function filterHc(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => {
    const ymd = toYmd(r.FechaFormateada) || toYmd(r.Fecha);
    return inDateRange(ymd, fechaInicio, fechaFin, exportAll);
  });
}

/** Día de la hoja (copia diaria del reindicar), no el origen de la cadena (`vigenteDesde`). */
function indicacionYmd(row) {
  return (
    toYmd(row.fechaCarga) ||
    toYmd(row.vigenteDesde) ||
    toYmd(row.FechaCargaISO) ||
    toYmd(row.proximo) ||
    (row.proximaAplicacion ? toYmd(String(row.proximaAplicacion).replace(/\//g, '-')) : null) ||
    (row.ultimaAplicacion ? toYmd(String(row.ultimaAplicacion).replace(/\//g, '-')) : null)
  );
}

/** Carga clínica muestra las sin efecto el día en que expiraron: entran si cualquiera de los dos días cae en el rango. */
function filterIndicaciones(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter(
    (r) =>
      inDateRange(indicacionYmd(r), fechaInicio, fechaFin, exportAll) ||
      (r.suspendida && toYmd(r.fechaExpiro) && inDateRange(toYmd(r.fechaExpiro), fechaInicio, fechaFin, exportAll)),
  );
}

function filterPracticasPaciente(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => inDateRange(toYmd(r.FechaPractica), fechaInicio, fechaFin, exportAll));
}

function filterMedicamentos(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => inDateRange(toYmd(r.FechaControl), fechaInicio, fechaFin, exportAll));
}

function filterEvoluciones(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => inDateRange(toYmd(r.FechaEv), fechaInicio, fechaFin, exportAll));
}

function getEvolucionServicioKey(row) {
  return String(
    row?.EspecialidadDescripcion ||
      row?.SectorDescripcion ||
      (row?.IdSector != null && String(row.IdSector).trim() !== '' ? `SERVICIO_${String(row.IdSector).trim()}` : '')
  )
    .trim()
    .toLowerCase();
}

function filterLabs(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => inDateRange(toYmd(r.FechaExamen), fechaInicio, fechaFin, exportAll));
}

/**
 * Paridad iMedicAD: pedidos de estudios por visita (imPedidosEstudios.IdVisita = NumeroVisita)
 * + resultados (imProtocolosResultados) + adjuntos de la visita.
 */
async function obtenerEstudiosPorVisitaAd(numeroVisita) {
  const nv = Number(numeroVisita);
  if (!Number.isFinite(nv) || nv <= 0) return [];

  const [pedidos, adjuntos] = await Promise.all([
    executeQuery(
      `
        SELECT
          pe.IdPedido,
          CONVERT(varchar(16), pe.FechaPedido, 120) AS FechaPedido,
          pe.NotasObservacion AS PedidoEstudio,
          pe.IdProtocolo,
          pe.EstadoUrgencia,
          pe.IdTipoPedido,
          pe.IdPractica,
          pe.ValorProfesional AS MatriculaSolicitante,
          LTRIM(RTRIM(ISNULL(sol.ApellidoNombre, ''))) AS MedicoSolicitanteNombre,
          LTRIM(RTRIM(ISNULL(
            NULLIF(LTRIM(RTRIM(ISNULL(tp.DescPractica, ''))), ''),
            nom.Descripcion
          ))) AS PracticaDescripcion,
          pr.IdProtocolo AS ProtocoloResultadoId,
          CONVERT(varchar(16), pr.FechaResultado, 120) AS FechaResultado,
          CONVERT(varchar(16), pr.FechaCarga, 120) AS FechaCarga,
          pr.TextoProtocolo AS ResultadoEstudio,
          pr.NroProtocolo,
          pr.Estado AS EstadoResultado,
          pr.CodOperador AS CodOperadorResultado,
          LTRIM(RTRIM(ISNULL(opRes.ApellidoNombre, ''))) AS OperadorResultadoNombre,
          realz.Matricula AS MatriculaRealizador,
          LTRIM(RTRIM(ISNULL(realz.RealizadorNombre, ''))) AS RealizadorNombre,
          CAST(NULL AS INT) AS MatriculaToma,
          CAST(NULL AS VARCHAR(200)) AS NombreToma
        FROM dbo.imPedidosEstudios pe
        LEFT JOIN dbo.imProtocolosResultados pr ON pe.IdProtocolo = pr.IdProtocolo AND pe.IdProtocolo > 0
        LEFT JOIN dbo.imPassword pwRes ON pwRes.CodOperador = pr.CodOperador
        LEFT JOIN dbo.imPersonal opRes ON opRes.Valor = pwRes.ValorPersonal
        OUTER APPLY (
          SELECT TOP 1 LTRIM(RTRIM(ISNULL(p.ApellidoNombre, ''))) AS ApellidoNombre
          FROM dbo.imPersonal p
          WHERE ISNULL(pe.ValorProfesional, 0) <> 0
            AND (p.Valor = pe.ValorProfesional OR p.Matricula = pe.ValorProfesional)
          ORDER BY
            CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(p.ApellidoNombre, ''))), '') IS NOT NULL THEN 0 ELSE 1 END,
            CASE WHEN p.Matricula = pe.ValorProfesional THEN 0 ELSE 1 END
        ) sol
        OUTER APPLY (
          SELECT TOP 1 LTRIM(RTRIM(ISNULL(t.DescPractica, ''))) AS DescPractica
          FROM dbo.imTiposPedidosEstudios t
          WHERE (ISNULL(pe.IdPractica, 0) > 0 AND t.IdPractica = pe.IdPractica)
             OR (ISNULL(pe.IdTipoPedido, 0) > 0 AND t.IdTipoPedido = pe.IdTipoPedido)
          ORDER BY
            CASE WHEN ISNULL(pe.IdPractica, 0) > 0 AND t.IdPractica = pe.IdPractica THEN 0 ELSE 1 END,
            CASE WHEN ISNULL(pe.IdTipoPedido, 0) > 0 AND t.IdTipoPedido = pe.IdTipoPedido THEN 0 ELSE 1 END
        ) tp
        OUTER APPLY (
          SELECT TOP 1 Descripcion FROM dbo.imNomenclador WHERE IDPractica = pe.IdPractica
        ) nom
        OUTER APPLY (
          SELECT TOP 1 fprof.Matricula, LTRIM(RTRIM(ISNULL(realiz.ApellidoNombre, ''))) AS RealizadorNombre
          FROM dbo.imFacPracticas fac
          INNER JOIN dbo.imFacProfesionales fprof ON fprof.Valor = fac.Valor AND fprof.Funcion = 1
          LEFT JOIN dbo.imPersonal realiz ON realiz.Valor = fprof.Matricula
          -- Realizador = profesional de la práctica facturable del estudio. Vínculo igual
          -- al de iMedic escritorio: imFacPracticas.NroInforme = id del resultado.
          WHERE pe.IdProtocolo > 0
            AND fac.NroInforme = pe.IdProtocolo
            AND fac.NumeroVisita = pe.IdVisita
          ORDER BY fprof.IDFacProfesional
        ) realz
        WHERE pe.IdVisita = @param0
        ORDER BY pe.FechaPedido DESC, pe.IdPedido DESC
      `,
      [{ value: nv }],
    ).catch(() => []),
    executeQuery(
      `
        SELECT
          IdAdjunto,
          NumeroVisita,
          IdProtocolo,
          Patch,
          PatchServidor,
          Descripcion,
          Fecha
        FROM dbo.imPedidosEstudiosAdjuntos
        WHERE NumeroVisita = @param0
      `,
      [{ value: nv }],
    ).catch(() => []),
  ]);

  const adjList = adjuntos || [];
  return (pedidos || []).map((e) => {
    const idProt = e.IdProtocolo != null ? Number(e.IdProtocolo) : 0;
    const adjuntosDelEstudio = adjList.filter((adj) => {
      if (idProt > 0) return Number(adj.IdProtocolo) === idProt;
      return !adj.IdProtocolo || Number(adj.IdProtocolo) === 0;
    });
    const fechaPedido = e.FechaPedido ? String(e.FechaPedido) : null;
    const matriculaSol =
      e.MatriculaSolicitante != null && Number(e.MatriculaSolicitante) > 0
        ? Number(e.MatriculaSolicitante)
        : null;
    const matriculaReal =
      e.MatriculaRealizador != null && Number(e.MatriculaRealizador) > 0
        ? Number(e.MatriculaRealizador)
        : e.MatriculaToma != null && Number(e.MatriculaToma) > 0
          ? Number(e.MatriculaToma)
          : null;
    const quienHizo =
      String(e.RealizadorNombre || '').trim() ||
      String(e.NombreToma || '').trim() ||
      String(e.OperadorResultadoNombre || '').trim() ||
      '';
    const resultadoPlain = (() => {
      try {
        return estudiosService.rtfToPlain(e.ResultadoEstudio || '');
      } catch {
        return '';
      }
    })();
    return {
      id: e.IdPedido,
      IdPedido: e.IdPedido,
      fechaPedido,
      FechaPedido: fechaPedido,
      pedidoEstudio: e.PedidoEstudio || '',
      PedidoEstudio: e.PedidoEstudio || '',
      practicaDescripcion: e.PracticaDescripcion || '',
      PracticaDescripcion: e.PracticaDescripcion || '',
      idProtocolo: idProt > 0 ? idProt : null,
      IdProtocolo: idProt > 0 ? idProt : null,
      estadoUrgencia: e.EstadoUrgencia ? String(e.EstadoUrgencia).trim() : '',
      EstadoUrgencia: e.EstadoUrgencia ? String(e.EstadoUrgencia).trim() : '',
      idTipoPedido: e.IdTipoPedido != null ? Number(e.IdTipoPedido) : null,
      /* Profesionales Clarion: sin columnas nuevas */
      matriculaSolicitante: matriculaSol,
      MatriculaSolicitante: matriculaSol,
      medicoSolicitanteNombre: e.MedicoSolicitanteNombre || '',
      MedicoSolicitanteNombre: e.MedicoSolicitanteNombre || '',
      matriculaRealizador: matriculaReal,
      MatriculaRealizador: matriculaReal,
      realizadorNombre: quienHizo,
      RealizadorNombre: quienHizo,
      operadorResultadoNombre: e.OperadorResultadoNombre || '',
      resultadoEstudio: resultadoPlain,
      ResultadoEstudio: resultadoPlain,
      nroProtocolo: e.NroProtocolo != null ? String(e.NroProtocolo) : '',
      NroProtocolo: e.NroProtocolo != null ? String(e.NroProtocolo) : '',
      estadoResultado: e.EstadoResultado != null ? String(e.EstadoResultado) : '',
      fechaResultado: e.FechaResultado || null,
      FechaResultado: e.FechaResultado || null,
      adjuntos: adjuntosDelEstudio,
      cantidadAdjuntos: adjuntosDelEstudio.length,
    };
  });
}

function filterEstudiosAd(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => {
    const ymd = toYmd(r.fechaPedido) || toYmd(r.FechaPedido) || toYmd(r.FechaResultado);
    return inDateRange(ymd, fechaInicio, fechaFin, exportAll);
  });
}

function filterProtocolosClinicos(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => {
    const ymd = toYmd(r.Fecha) || toYmd(r.fecha);
    return inDateRange(ymd, fechaInicio, fechaFin, exportAll);
  });
}

function filterEpicrisis(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => {
    const ymd = toYmd(r.Fecha) || toYmd(r.fecha);
    return inDateRange(ymd, fechaInicio, fechaFin, exportAll);
  });
}

function filterPorFecha(rows, getFecha, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => inDateRange(toYmd(getFecha(r)), fechaInicio, fechaFin, exportAll));
}

function filterAdjuntosMeta(rows, fechaInicio, fechaFin, exportAll) {
  return (rows || []).filter((r) => {
    const ymd = toYmd(r.FechaCarga) || toYmd(r.Fecha);
    return inDateRange(ymd, fechaInicio, fechaFin, exportAll);
  });
}

function slimLabRow(ex) {
  const { detalles, totalParametros, parametrosFueraDeRango, ...rest } = ex;
  return rest;
}

/**
 * Export JSON parcial según secciones y rango de fechas (o todo).
 * @param {number} numeroVisita
 * @param {Object} opts
 * @param {string[]} opts.sections - claves: admision, hcIngreso, practicas, indicaciones, medicamentos, evoluciones, estudios, protocolos, epicrisis, adjuntos
 * @param {boolean} opts.exportAll
 * @param {string} [opts.fechaInicio] YYYY-MM-DD
 * @param {string} [opts.fechaFin] YYYY-MM-DD
 * @param {string[]} [opts.evolucionSectorIds] Compat legacy: IdSector a incluir (vacío = todos)
 * @param {string[]} [opts.evolucionServicioIds] Servicio a incluir (preferido; vacío = todos)
 */
async function exportarAdmisionSelectivo(numeroVisita, opts = {}) {
  const visita = await obtenerAdmisionDetallada(numeroVisita);
  if (!visita) return null;

  const sections = Array.isArray(opts.sections) ? opts.sections.map(String) : [];
  const exportAll = Boolean(opts.exportAll);
  const fechaInicio = String(opts.fechaInicio || '').trim();
  const fechaFin = String(opts.fechaFin || '').trim();
  const evolucionSectorIds = Array.isArray(opts.evolucionSectorIds)
    ? [...new Set(opts.evolucionSectorIds.map((x) => String(x).trim()))]
    : [];
  const evolucionServicioIds = Array.isArray(opts.evolucionServicioIds)
    ? [...new Set(opts.evolucionServicioIds.map((x) => String(x).trim().toLowerCase()).filter(Boolean))]
    : [];

  if (sections.length === 0) {
    const err = new Error('Debe seleccionar al menos un bloque para exportar');
    err.code = 'NO_SECTIONS';
    throw err;
  }

  const has = (s) => sections.includes(s);
  // Para el PDF los estudios salen de las solicitudes agrupadas, igual que en la sección.
  const paraPdf = Boolean(opts.paraPdf);
  let solicitudesFallaron = false;
  const [d, solicitudes] = await Promise.all([
    cargarDatosClinicosVisita(
      numeroVisita,
      new Set(paraPdf ? sections.filter((s) => s !== 'estudios') : sections),
    ),
    paraPdf && has('estudios')
      ? solicitudesEstudiosService.listarPorVisita(numeroVisita).catch((err) => {
          console.warn('[export] solicitudes de estudios no disponibles:', err?.message || err);
          solicitudesFallaron = true;
          return [];
        })
      : null,
  ]);
  const seccionesConError = [...d.seccionesConError, ...(solicitudesFallaron ? ['estudios'] : [])];
  const porFecha = (rows, getFecha) => filterPorFecha(rows, getFecha, fechaInicio, fechaFin, exportAll);

  const out = {
    generadoEn: new Date().toISOString(),
    numeroVisita,
    /** Encabezado del PDF: siempre presente, aunque no se marque "Datos de admisión". */
    paciente: visita,
    criterios: {
      exportAll,
      fechaInicio: exportAll ? null : fechaInicio || null,
      fechaFin: exportAll ? null : fechaFin || null,
      sections,
      evolucionServicioIds: evolucionServicioIds.length ? evolucionServicioIds : null,
      evolucionSectorIds: evolucionSectorIds.length ? evolucionSectorIds : null,
    },
    ...(seccionesConError.length ? { seccionesConError } : {}),
  };

  if (has('admision')) {
    // Copia: jsonSafe anula objetos repetidos y `paciente` es la misma fila.
    out.admision = { ...visita };
  }

  if (has('hcIngreso')) {
    out.historialClinico = filterHc(d.historiaClinica, fechaInicio, fechaFin, exportAll);
  }

  if (has('practicas')) {
    out.practicasPaciente = filterPracticasPaciente(d.practicas, fechaInicio, fechaFin, exportAll);
  }

  if (has('indicaciones')) {
    out.indicaciones = filterIndicaciones(d.indicaciones, fechaInicio, fechaFin, exportAll);
  }

  if (has('medicamentos')) {
    out.medicamentos = filterMedicamentos(d.medicamentos, fechaInicio, fechaFin, exportAll);
  }

  if (has('evoluciones')) {
    let ev = d.evolucionesMedicas;
    if (evolucionServicioIds.length > 0) {
      const servicioSet = new Set(evolucionServicioIds);
      ev = ev.filter((r) => servicioSet.has(getEvolucionServicioKey(r)));
    } else if (evolucionSectorIds.length > 0) {
      const sectorSet = new Set(evolucionSectorIds.map((s) => String(s)));
      ev = ev.filter((r) => sectorSet.has(String(r.IdSector ?? '').trim()));
    }
    out.evolucionesMedicas = filterEvoluciones(ev, fechaInicio, fechaFin, exportAll);
  }

  if (has('estudios')) {
    out.estudios = paraPdf
      ? porFecha(solicitudes, (s) => s.FechaPedidoISO)
      : filterEstudiosAd(d.estudios, fechaInicio, fechaFin, exportAll);
  }

  if (has('protocolos')) {
    out.protocolos = filterProtocolosClinicos(d.protocolos, fechaInicio, fechaFin, exportAll);
  }

  if (has('epicrisis')) {
    out.epicrisis = filterEpicrisis(d.epicrisis, fechaInicio, fechaFin, exportAll);
  }

  if (has('interconsultas')) {
    out.interconsultas = porFecha(d.interconsultas, (r) => r.FechaSolicitud);
  }

  if (has('laboratorios')) {
    out.practicas = { laboratorios: filterLabs(d.laboratorios, fechaInicio, fechaFin, exportAll) };
  }

  if (has('controles')) {
    out.controles = porFecha(d.controles, (r) => r.FechaControl);
  }

  if (has('dietas')) {
    out.dietas = porFecha(d.dietas, (r) => r.FechaDieta || r.FechaCarga);
  }

  if (has('balanceHidrico')) {
    out.balanceHidrico = porFecha(d.balanceHidrico, (r) => r.Fecha);
  }

  if (has('evolucionEnfermeria')) {
    out.evolucionesEnfermeria = porFecha(d.evolucionesEnfermeria, (r) => r.FechaControl);
  }

  if (has('insumos')) {
    out.insumos = porFecha(d.insumos, (r) => r.vigenteDesde);
  }

  if (has('movimientos')) {
    // Un movimiento entra si su estadía [ingreso, egreso] se cruza con el rango.
    out.movimientos = d.movimientos.filter((m) => {
      if (exportAll || (!fechaInicio && !fechaFin)) return true;
      const ini = toYmd(m.FechaAdmisionISO);
      const fin = toYmd(m.FechaEgresoISO);
      if (fechaFin && ini && ini > fechaFin) return false;
      if (fechaInicio && fin && fin < fechaInicio) return false;
      return true;
    });
  }

  if (has('adjuntos')) {
    const meta = filterAdjuntosMeta(d.adjuntos, fechaInicio, fechaFin, exportAll);
    out.adjuntos = meta.map((a) => ({
      IdAdjunto: a.IdAdjunto,
      NumeroVisita: a.NumeroVisita,
      NombreArchivo: a.NombreArchivo,
      TipoArchivo: a.TipoArchivo,
      FechaCarga: a.FechaCarga,
      TipoImagen: a.TipoImagen,
      TipoImagenNombre: a.TipoImagenNombre,
      RutaArchivo: a.RutaArchivo,
      NombreUsuario: a.NombreUsuario,
    }));
  }

  return jsonSafe(out);
}

function _trimStr(v, maxLen) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return maxLen ? s.slice(0, maxLen) : s;
}

function _toIntOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function _toIntOrZero(v) {
  const n = _toIntOrNull(v);
  return n == null ? 0 : n;
}

/**
 * Datos principales de admisión (captura legacy) + catálogos para el modal.
 */
async function obtenerDatosPrincipales(numeroVisita) {
  const visita = await _consultarVisitaCompleta(numeroVisita);
  if (!visita) return null;

  const catalogos = await obtenerCatalogosAdmision(visita.Cliente);

  return { visita, catalogos };
}

async function _consultarVisitaCompleta(numeroVisita) {
  const nv = Number(numeroVisita);
  if (!Number.isFinite(nv) || nv <= 0) return null;

  const hasIdSucursal = await visitaTieneIdSucursal();
  const centro = sqlCentroSaludParts(hasIdSucursal);

  const rows = await executeQuery(
    `
      SELECT TOP 1
        v.NUMEROVISITA AS NumeroVisita,
        v.IDPACIENTE AS IdPaciente,
        p.ApellidoYNombre,
        CONVERT(VARBINARY(500), p.ApellidoYNombre) AS ApellidoYNombreBytes,
        p.NumeroDocumento,
        p.NumeroHC,
        LTRIM(RTRIM(ISNULL(p.NumeroSSN, ''))) AS NumeroSSN,
        LTRIM(RTRIM(ISNULL(sx.Descripcion, ''))) AS SexoDescripcion,
        CONVERT(VARCHAR(10), v.FECHAADMISIONS, 23) AS FechaAdmision,
        CONVERT(VARCHAR(5), v.FECHAADMISIONS, 108) AS HoraAdmision,
        CONVERT(VARCHAR(10), v.FECHAADMISIONS, 103) AS FechaAdmisionDMY,
        LTRIM(RTRIM(ISNULL(v.CLASEPACIENTE, ''))) AS ClasePaciente,
        cp.Descripcion AS ClasePacienteDescripcion,
        LTRIM(RTRIM(ISNULL(v.NUMEROINTERNACION, ''))) AS NumeroInternacion,
        LTRIM(RTRIM(ISNULL(v.TIPOADMISION, ''))) AS TipoAdmision,
        ta.Descripcion AS TipoAdmisionDescripcion,
        v.IdLugarEpisodio,
        le.Descripcion AS LugarEpisodioDescripcion,
        v.ORIGENADMISION AS OrigenAdmision,
        oa.RazonSocial AS OrigenAdmisionDescripcion,
        LTRIM(RTRIM(ISNULL(v.DIAGNOSTICO, ''))) AS Diagnostico,
        LTRIM(RTRIM(ISNULL(d.Descripcion, ''))) AS DiagnosticoDescripcion,
        LTRIM(RTRIM(ISNULL(v.ESTADOAMBULATORIO, ''))) AS EstadoAmbulatorio,
        ea.Descripcion AS EstadoAmbulatorioDescripcion,
        v.DOCTORADMISOR AS DoctorAdmisor,
        LTRIM(RTRIM(ISNULL(docAdm.ApellidoNombre, ''))) AS DoctorAdmisorNombre,
        CASE
          WHEN docAdm.Matricula IS NOT NULL AND docAdm.Matricula > 0 THEN docAdm.Matricula
          ELSE NULL
        END AS DoctorAdmisorMatricula,
        v.CLIENTE AS Cliente,
        LTRIM(RTRIM(ISNULL(cli.RazonSocial, ''))) AS CoberturaOS,
        LTRIM(RTRIM(ISNULL(cli.Domicilio, ''))) AS CoberturaDomicilio,
        LTRIM(RTRIM(ISNULL(cli.Telefono1, ''))) AS CoberturaTelefono,
        LTRIM(RTRIM(ISNULL(cli.email, ''))) AS CoberturaEmail,
        cli.Provincia AS CoberturaProvinciaCodigo,
        LTRIM(RTRIM(ISNULL(provCli.Descripcion, ''))) AS CoberturaProvincia,
        LTRIM(RTRIM(ISNULL(cli.ProveeMedicamentos, ''))) AS CoberturaProveeMedicamentos,
        v.CONTRATO AS Contrato,
        LTRIM(RTRIM(ISNULL(conv.Descripcion, ''))) AS ContratoDescripcion,
        CASE
          WHEN ISNULL(conv.VigenciaDesde, 0) > 0
               AND OBJECT_ID(N'dbo.fn_ClarionDATE2SQL', N'FN') IS NOT NULL
          THEN CONVERT(VARCHAR(10), dbo.fn_ClarionDATE2SQL(conv.VigenciaDesde), 23)
          WHEN ISNULL(conv.VigenciaDesde, 0) > 0
          THEN CONVERT(VARCHAR(10), DATEADD(day, conv.VigenciaDesde, '1800-12-28'), 23)
          ELSE NULL
        END AS ConvenioVigenciaDesde,
        CASE
          WHEN ISNULL(conv.VigenciaHasta, 0) > 0
               AND OBJECT_ID(N'dbo.fn_ClarionDATE2SQL', N'FN') IS NOT NULL
          THEN CONVERT(VARCHAR(10), dbo.fn_ClarionDATE2SQL(conv.VigenciaHasta), 23)
          WHEN ISNULL(conv.VigenciaHasta, 0) > 0
          THEN CONVERT(VARCHAR(10), DATEADD(day, conv.VigenciaHasta, '1800-12-28'), 23)
          ELSE NULL
        END AS ConvenioVigenciaHasta,
        v.DOCTORASISTIENDO AS DoctorAsistiendo,
        LTRIM(RTRIM(ISNULL(docAsis.ApellidoNombre, ''))) AS DoctorAsistiendoNombre,
        CASE
          WHEN docAsis.Matricula IS NOT NULL AND docAsis.Matricula > 0 THEN docAsis.Matricula
          ELSE NULL
        END AS DoctorAsistiendoMatricula,
        LTRIM(RTRIM(ISNULL(v.TIPOPACIENTE, ''))) AS TipoPaciente,
        tp.Descripcion AS TipoPacienteDescripcion,
        v.DOCTORCONSULTOR AS DoctorCabecera,
        LTRIM(RTRIM(ISNULL(docCab.ApellidoNombre, ''))) AS DoctorCabeceraNombre,
        CASE
          WHEN docCab.Matricula IS NOT NULL AND docCab.Matricula > 0 THEN docCab.Matricula
          ELSE NULL
        END AS DoctorCabeceraMatricula,
        LTRIM(RTRIM(ISNULL(COALESCE(bed.ValorSector, v.VALORSECTOR), ''))) AS Sector,
        LTRIM(RTRIM(ISNULL(COALESCE(bed.ValorHabitacionCama, v.VALORHABITACIONCAMA), ''))) AS Habitacion,
        LTRIM(RTRIM(ISNULL(sec.Descripcion, ''))) AS SectorDescripcion,
        LTRIM(RTRIM(ISNULL(v.SERVICIOHOSPITAL, ''))) AS ServicioHospital,
        LTRIM(RTRIM(ISNULL(sm.Descripcion, ''))) AS ServicioHospitalDescripcion,
        v.FECHAEGRESO AS FechaEgresoClarion,
        v.HORAEGRESO AS HoraEgresoClarion,
        CASE
          WHEN TRY_CAST(v.FechaEgreso AS int) IS NOT NULL AND TRY_CAST(v.FechaEgreso AS int) > 0
               AND OBJECT_ID(N'dbo.fn_ClarionDATE2SQL', N'FN') IS NOT NULL
          THEN CONVERT(VARCHAR(10), dbo.fn_ClarionDATE2SQL(v.FechaEgreso), 23)
          ELSE NULL
        END AS FechaEgreso,
        CASE
          WHEN TRY_CAST(v.HoraEgreso AS int) IS NOT NULL AND TRY_CAST(v.HoraEgreso AS int) > 0
               AND OBJECT_ID(N'dbo.fn_ClarionTIME2SQL', N'FN') IS NOT NULL
          THEN CONVERT(VARCHAR(5), dbo.fn_ClarionTIME2SQL(v.HoraEgreso), 108)
          ELSE NULL
        END AS HoraEgreso,
        v.DISPOSICIONEGRESO AS DisposicionEgreso,
        LTRIM(RTRIM(ISNULL(de.Descripcion, ''))) AS DisposicionEgresoDescripcion,
        LTRIM(RTRIM(ISNULL(v.DIAGNOSTICOEGRESO, ''))) AS DiagnosticoEgreso,
        LTRIM(RTRIM(ISNULL(dEgr.Descripcion, ''))) AS DiagnosticoEgresoDescripcion,
        v.OperadorEgreso,
        CASE
          WHEN v.OperadorEgreso IS NULL OR TRY_CAST(v.OperadorEgreso AS int) IS NULL OR TRY_CAST(v.OperadorEgreso AS int) <= 0
          THEN ''
          ELSE LTRIM(RTRIM(
            CONCAT(
              NULLIF(LTRIM(RTRIM(ISNULL(pwEgr.Apellido, ''))), ''),
              CASE
                WHEN NULLIF(LTRIM(RTRIM(ISNULL(pwEgr.Apellido, ''))), '') IS NOT NULL
                     AND NULLIF(LTRIM(RTRIM(ISNULL(pwEgr.Nombres, ''))), '') IS NOT NULL
                THEN ', '
                ELSE ''
              END,
              NULLIF(LTRIM(RTRIM(ISNULL(pwEgr.Nombres, ''))), '')
            )
          ))
        END AS OperadorEgresoNombre,
        ${centro.select}
      FROM dbo.imVisita v
      INNER JOIN dbo.imPacientes p ON v.IDPACIENTE = p.IdPaciente
      LEFT JOIN dbo.imSexo sx ON p.Sexo = sx.Valor
      LEFT JOIN dbo.imClasePaciente cp ON LTRIM(RTRIM(ISNULL(v.CLASEPACIENTE, ''))) = LTRIM(RTRIM(ISNULL(cp.Valor, '')))
      LEFT JOIN dbo.imTipoAdmision ta ON LTRIM(RTRIM(ISNULL(v.TIPOADMISION, ''))) = LTRIM(RTRIM(ISNULL(ta.Valor, '')))
      LEFT JOIN dbo.imLugarEpisodio le ON v.IdLugarEpisodio = le.IdLugarEpisodio
      LEFT JOIN dbo.imCentroAsistencial oa ON v.ORIGENADMISION = oa.Valor
      LEFT JOIN dbo.imDiagnosticos d ON LTRIM(RTRIM(ISNULL(v.DIAGNOSTICO, ''))) = LTRIM(RTRIM(ISNULL(d.CodigoOMS, '')))
      LEFT JOIN dbo.imDiagnosticos dEgr ON LTRIM(RTRIM(ISNULL(v.DIAGNOSTICOEGRESO, ''))) = LTRIM(RTRIM(ISNULL(dEgr.CodigoOMS, '')))
      LEFT JOIN dbo.imDisposicionEgreso de ON TRY_CAST(v.DISPOSICIONEGRESO AS int) = TRY_CAST(de.Valor AS int)
      LEFT JOIN dbo.imEstadoAmbulatorio ea ON LTRIM(RTRIM(ISNULL(v.ESTADOAMBULATORIO, ''))) = LTRIM(RTRIM(ISNULL(ea.Valor, '')))
      OUTER APPLY (
        SELECT TOP 1 p.ApellidoNombre, p.Matricula
        FROM dbo.imPersonal p
        WHERE v.DOCTORADMISOR IS NOT NULL AND v.DOCTORADMISOR > 0
          AND (p.Valor = v.DOCTORADMISOR OR p.Matricula = v.DOCTORADMISOR)
        ORDER BY CASE WHEN p.Valor = v.DOCTORADMISOR THEN 0 ELSE 1 END
      ) docAdm
      OUTER APPLY (
        SELECT TOP 1 p.ApellidoNombre, p.Matricula
        FROM dbo.imPersonal p
        WHERE v.DOCTORASISTIENDO IS NOT NULL AND v.DOCTORASISTIENDO > 0
          AND (p.Valor = v.DOCTORASISTIENDO OR p.Matricula = v.DOCTORASISTIENDO)
        ORDER BY CASE WHEN p.Valor = v.DOCTORASISTIENDO THEN 0 ELSE 1 END
      ) docAsis
      OUTER APPLY (
        SELECT TOP 1 p.ApellidoNombre, p.Matricula
        FROM dbo.imPersonal p
        WHERE v.DOCTORCONSULTOR IS NOT NULL AND v.DOCTORCONSULTOR > 0
          AND (p.Valor = v.DOCTORCONSULTOR OR p.Matricula = v.DOCTORCONSULTOR)
        ORDER BY CASE WHEN p.Valor = v.DOCTORCONSULTOR THEN 0 ELSE 1 END
      ) docCab
      LEFT JOIN dbo.imClientes cli ON v.CLIENTE = cli.Valor
      LEFT JOIN dbo.imProvincia provCli ON TRY_CAST(cli.Provincia AS int) = TRY_CAST(provCli.Valor AS int)
      LEFT JOIN dbo.imClientesConvenios conv
        ON conv.Valor = v.CLIENTE AND conv.Codigo = v.CONTRATO
      LEFT JOIN dbo.imTipoPaciente tp ON LTRIM(RTRIM(ISNULL(v.TIPOPACIENTE, ''))) = LTRIM(RTRIM(ISNULL(tp.Valor, '')))
      LEFT JOIN dbo.imServiciosMedicos sm ON LTRIM(RTRIM(ISNULL(v.SERVICIOHOSPITAL, ''))) = LTRIM(RTRIM(ISNULL(sm.Valor, '')))
      LEFT JOIN dbo.imPassword pwEgr ON pwEgr.CodOperador = TRY_CAST(v.OperadorEgreso AS int)
      ${centro.join}
      OUTER APPLY (
        SELECT TOP 1 hc.ValorSector, hc.ValorHabitacionCama
        FROM dbo.imHabitacionCamas hc
        WHERE hc.NumeroVisita = v.NUMEROVISITA
        ORDER BY
          CASE
            WHEN LTRIM(RTRIM(ISNULL(hc.ValorSector, ''))) = LTRIM(RTRIM(ISNULL(v.VALORSECTOR, '')))
             AND LTRIM(RTRIM(ISNULL(hc.ValorHabitacionCama, ''))) = LTRIM(RTRIM(ISNULL(v.VALORHABITACIONCAMA, '')))
            THEN 0 ELSE 1
          END,
          CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(hc.ValorEstadoCama, '')))) = 'O' THEN 0 ELSE 1 END
      ) bed
      LEFT JOIN dbo.imSectores sec ON LTRIM(RTRIM(ISNULL(COALESCE(bed.ValorSector, v.VALORSECTOR), ''))) = LTRIM(RTRIM(ISNULL(sec.Valor, '')))
      WHERE v.NUMEROVISITA = @param0
    `,
    [{ value: nv }],
  );

  const row = rows?.[0] || null;
  if (row) applyClarionTextFromBytes(row, 'ApellidoYNombre', 'ApellidoYNombreBytes');
  return row;
}

async function obtenerCatalogosAdmision(clienteId) {
  const cli = _toIntOrNull(clienteId);
  const [
    clasesPaciente,
    tiposAdmision,
    tiposPaciente,
    estadosAmbulatorios,
    lugaresEpisodio,
    origenesAdmision,
    convenios,
  ] = await Promise.all([
    executeQuery(`SELECT Valor, Descripcion FROM dbo.imClasePaciente ORDER BY Descripcion`).catch(() => []),
    executeQuery(`SELECT Valor, Descripcion FROM dbo.imTipoAdmision ORDER BY Descripcion`).catch(() => []),
    executeQuery(`SELECT Valor, Descripcion FROM dbo.imTipoPaciente ORDER BY Descripcion`).catch(() => []),
    executeQuery(`SELECT Valor, Descripcion FROM dbo.imEstadoAmbulatorio ORDER BY Descripcion`).catch(() => []),
    executeQuery(`SELECT IdLugarEpisodio AS Valor, Descripcion FROM dbo.imLugarEpisodio ORDER BY Descripcion`).catch(() => []),
    // imVisita.ORIGENADMISION referencia imCentroAsistencial (el centro derivante),
    // no imOrigenAdmision: en la base hay miles de visitas con valores fuera del
    // rango de ese catálogo que coinciden con los hospitales y CAPS de la lista.
    executeQuery(
      `SELECT Valor, RazonSocial AS Descripcion FROM dbo.imCentroAsistencial ORDER BY RazonSocial`,
    ).catch(() => []),
    cli != null && cli > 0
      ? executeQuery(
          `
            SELECT Codigo AS Valor, Descripcion
            FROM dbo.imClientesConvenios
            WHERE Valor = @param0
            ORDER BY Codigo
          `,
          [{ value: cli }],
        ).catch(() => [])
      : Promise.resolve([]),
  ]);

  return {
    clasesPaciente: clasesPaciente || [],
    tiposAdmision: tiposAdmision || [],
    tiposPaciente: tiposPaciente || [],
    estadosAmbulatorios: estadosAmbulatorios || [],
    lugaresEpisodio: lugaresEpisodio || [],
    origenesAdmision: origenesAdmision || [],
    convenios: convenios || [],
  };
}

/** Clases Clarion con cama / internación: Internado (I) y Hospital de día (H). */
function _esClaseInternacion(clase) {
  const v = String(clase || '').trim().toUpperCase();
  return v === 'I' || v === 'H';
}

/**
 * Actualiza campos de "Datos Principales" en imVisita.
 * Opcional: `body.idPaciente` reasigna la visita (solo internación I/H, con permiso en el controller).
 *
 * @param {number} numeroVisita
 * @param {object} body
 * @param {{ permitirCambioPaciente?: boolean, actor?: number|null, ip?: string|null }} [opts]
 */
async function actualizarDatosPrincipales(numeroVisita, body = {}, opts = {}) {
  const nv = Number(numeroVisita);
  if (!Number.isFinite(nv) || nv <= 0) {
    const err = new Error('numeroVisita inválido');
    err.statusCode = 400;
    throw err;
  }

  const existing = await executeQuery(
    `
      SELECT TOP 1
        v.NUMEROVISITA,
        v.FECHAADMISIONS,
        v.IDPACIENTE,
        LTRIM(RTRIM(ISNULL(v.CLASEPACIENTE, ''))) AS CLASEPACIENTE,
        LTRIM(RTRIM(ISNULL(pAntes.ApellidoyNombre, ''))) AS PacienteAntesNombre
      FROM dbo.imVisita v
      LEFT JOIN dbo.imPacientes pAntes ON pAntes.IdPaciente = v.IDPACIENTE
      WHERE v.NUMEROVISITA = @param0
    `,
    [{ value: nv }],
  );
  if (!existing?.length) {
    const err = new Error('Admisión no encontrada');
    err.statusCode = 404;
    throw err;
  }

  const row = existing[0];
  const idPacienteActual = Number(row.IDPACIENTE) || 0;
  const idPacienteBody =
    body.idPaciente != null && body.idPaciente !== ''
      ? _toIntOrNull(body.idPaciente)
      : null;
  const cambiaPaciente =
    idPacienteBody != null && idPacienteBody > 0 && idPacienteBody !== idPacienteActual;

  if (cambiaPaciente) {
    if (!opts.permitirCambioPaciente) {
      const err = new Error(
        'No tenés permiso para cambiar el paciente de una admisión de internación',
      );
      err.statusCode = 403;
      throw err;
    }
    if (!_esClaseInternacion(row.CLASEPACIENTE)) {
      const err = new Error(
        'Solo se puede cambiar el paciente en admisiones de internación (clase I o H)',
      );
      err.statusCode = 400;
      throw err;
    }
    const pacOk = await executeQuery(
      `SELECT TOP 1 IdPaciente, LTRIM(RTRIM(ISNULL(ApellidoyNombre, ''))) AS Nombre
       FROM dbo.imPacientes WHERE IdPaciente = @param0`,
      [{ value: idPacienteBody, type: 'Int' }],
    );
    if (!pacOk?.length) {
      const err = new Error('El paciente indicado no existe');
      err.statusCode = 400;
      throw err;
    }

    await executeQuery(
      `UPDATE dbo.imVisita SET IDPACIENTE = @param1 WHERE NUMEROVISITA = @param0`,
      [
        { value: nv, type: 'Int' },
        { value: idPacienteBody, type: 'Int' },
      ],
    );
    // Alinear requisitos de la visita (Clarion a veces deja IdPaciente vacío o desfasado).
    try {
      await executeQuery(
        `UPDATE dbo.imVisitaRequisitos SET IdPaciente = @param1 WHERE NumeroVisita = @param0`,
        [
          { value: nv, type: 'Int' },
          { value: idPacienteBody, type: 'Int' },
        ],
      );
    } catch (e) {
      console.warn('[actualizarDatosPrincipales] imVisitaRequisitos:', e.message);
    }

    await auditoria.registrarSeguro({
      idEmpresa: Number(getTenantId()) || 0,
      modulo: 'ADMISION',
      entidad: 'VISITA',
      idEntidad: String(nv),
      accion: 'CAMBIAR_PACIENTE',
      actor: opts.actor != null ? Number(opts.actor) : null,
      ip: opts.ip || null,
      detalle: {
        idPacienteAntes: idPacienteActual || null,
        idPacienteDespues: idPacienteBody,
        nombreAntes: String(row.PacienteAntesNombre || '').trim() || null,
        nombreDespues: String(pacOk[0].Nombre || '').trim() || null,
      },
    });
  }

  let fechaAdmision = row.FECHAADMISIONS;
  const fechaStr = _trimStr(body.fechaAdmision);
  const horaStr = _trimStr(body.horaAdmision);
  if (fechaStr) {
    const hm = horaStr && /^\d{1,2}:\d{2}/.test(horaStr) ? horaStr.slice(0, 5) : '00:00';
    const parsed = new Date(`${fechaStr}T${hm}:00`);
    if (!Number.isNaN(parsed.getTime())) {
      fechaAdmision = parsed;
    }
  }

  const clasePaciente = _trimStr(body.clasePaciente, 1) || ' ';
  const tipoAdmision = _trimStr(body.tipoAdmision, 1) || ' ';
  const tipoPaciente = _trimStr(body.tipoPaciente, 1) || null;
  const numeroInternacion = _trimStr(body.numeroInternacion, 40);
  const diagnostico = _trimStr(body.diagnostico, 8) || '';
  const estadoAmbulatorio = _trimStr(body.estadoAmbulatorio, 2) || '';
  const idLugarEpisodio = _toIntOrNull(body.idLugarEpisodio);
  const origenAdmision = _toIntOrZero(body.origenAdmision);
  const doctorAdmisor = _toIntOrZero(body.doctorAdmisor);
  const doctorAsistiendo = _toIntOrZero(body.doctorAsistiendo);
  const doctorCabecera = _toIntOrNull(body.doctorCabecera);
  const cliente = _toIntOrZero(body.cliente);
  const contrato = _toIntOrZero(body.contrato);

  await executeQuery(
    `
      UPDATE dbo.imVisita
      SET
        FECHAADMISIONS = @param1,
        CLASEPACIENTE = @param2,
        TIPOADMISION = @param3,
        TIPOPACIENTE = @param4,
        NUMEROINTERNACION = @param5,
        DIAGNOSTICO = @param6,
        ESTADOAMBULATORIO = @param7,
        IdLugarEpisodio = @param8,
        ORIGENADMISION = @param9,
        DOCTORADMISOR = @param10,
        DOCTORASISTIENDO = @param11,
        DOCTORCONSULTOR = @param12,
        CLIENTE = @param13,
        CONTRATO = @param14
      WHERE NUMEROVISITA = @param0
    `,
    [
      { value: nv, type: 'Int' },
      { value: fechaAdmision, type: 'DateTime' },
      { value: clasePaciente, type: 'VarChar' },
      { value: tipoAdmision, type: 'VarChar' },
      { value: tipoPaciente, type: 'VarChar' },
      { value: numeroInternacion, type: 'VarChar' },
      { value: diagnostico.padEnd(8, ' ').slice(0, 8), type: 'VarChar' },
      { value: estadoAmbulatorio, type: 'VarChar' },
      { value: idLugarEpisodio, type: 'Int' },
      { value: origenAdmision, type: 'Int' },
      { value: doctorAdmisor, type: 'Int' },
      { value: doctorAsistiendo, type: 'Int' },
      { value: doctorCabecera, type: 'Int' },
      { value: cliente, type: 'Int' },
      { value: contrato, type: 'Int' },
    ],
  );

  return obtenerDatosPrincipales(nv);
}

/** Catálogo de coberturas (imClientes) para el filtro de búsqueda. */
async function listarCoberturas() {
  const rows = await executeQuery(`
    SELECT
      c.Valor,
      LTRIM(RTRIM(ISNULL(c.RazonSocial, ''))) AS Descripcion
    FROM dbo.imClientes c
    ORDER BY c.RazonSocial
  `);
  return (rows || []).map((r) => ({
    Valor: Number(r.Valor),
    Descripcion: String(r.Descripcion || '').trim() || String(r.Valor),
  }));
}

/** Catálogo de sectores ambulatorios (imSectores.AmbInt = 'A') para el filtro de búsqueda. */
async function listarSectores() {
  const rows = await executeQuery(`
    SELECT
      LTRIM(RTRIM(CAST(s.Valor AS VARCHAR(50)))) AS Valor,
      LTRIM(RTRIM(ISNULL(s.Descripcion, ''))) AS Descripcion
    FROM dbo.imSectores s WITH (NOLOCK)
    WHERE LTRIM(RTRIM(ISNULL(s.Valor, ''))) <> ''
      AND UPPER(LEFT(LTRIM(RTRIM(ISNULL(s.AmbInt, ''))), 1)) = 'A'
    ORDER BY s.Descripcion
  `);
  return (rows || []).map((r) => ({
    Valor: String(r.Valor || '').trim(),
    Descripcion: String(r.Descripcion || '').trim() || String(r.Valor || '').trim(),
  }));
}

module.exports = {
  VISITA_SECCIONES,
  buscarAdmisiones,
  listarCoberturas,
  listarSectores,
  obtenerPracticasPorVisita,
  obtenerPracticasResumenPorVisita,
  exportarAdmisionShell,
  exportarSeccionesClinicas,
  exportarAdmisionCompleta,
  exportarAdmisionSelectivo,
  listarNumerosVisitaPaciente,
  obtenerDatosPrincipales,
  actualizarDatosPrincipales,
  obtenerCatalogosAdmision,
};
