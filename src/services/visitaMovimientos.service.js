/**
 * Servicio para gestión de movimientos de visitas
 * @module services/visitaMovimientos.service
 */
const { executeQuery, getRequestPool, sql } = require('../models/db');
const {
  convertirFechaAClarion,
  convertirHoraAClarion,
  convertirFechaClarionADate,
  convertirHoraClarionAString,
  clarionAIsoCalendario,
  fechaClarionHoyArgentina,
} = require('../utils/dateUtils');
const { normalizarFilas } = require('../utils/codigoSector');
const { sqlClaseConCama } = require('../utils/clasePacienteUbicacion');
const { tenantCacheKey } = require('../context/tenantCache');
const { TtlCache } = require('../utils/ttlCache');

/** Badge de campanita: el front refresca cada ~15s; evita repetir el COUNT en SQL. */
const CONTEO_SIN_CAMA_CACHE_MS = 20_000;
const conteoSinCamaCache = new TtlCache({
  ttlMs: CONTEO_SIN_CAMA_CACHE_MS,
  max: 200,
  nombre: 'conteoSinCama',
});

function invalidarConteoInternadosSinCama() {
  const key = tenantCacheKey();
  if (key === 'platform') conteoSinCamaCache.clear();
  else conteoSinCamaCache.delete(`${key}|total`);
}

function clarionInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function visitaYaEgresada(fechaEgreso) {
  return clarionInt(fechaEgreso) > 0;
}

/**
 * Los ingresos importados de otros sistemas traen fechas fuera de rango Clarion
 * (por ejemplo AAAAMMDD). Sin este tope, DATEADD desborda y cae toda la consulta.
 */
const CLARION_EPOCH = "'1800-12-28'";
const CLARION_FECHA_MAX = 400000;
const CLARION_HORA_MAX = 8640000;

function esFechaClarionValida(valor) {
  const n = clarionInt(valor);
  return n > 0 && n <= CLARION_FECHA_MAX;
}

function esHoraClarionValida(valor) {
  const n = clarionInt(valor);
  return n > 0 && n <= CLARION_HORA_MAX;
}

function sqlFechaClarionISO(columna) {
  return `CASE WHEN TRY_CAST(${columna} AS int) BETWEEN 1 AND ${CLARION_FECHA_MAX}
        THEN CONVERT(varchar(10), DATEADD(day, TRY_CAST(${columna} AS int), ${CLARION_EPOCH}), 23) END`;
}

function sqlHoraClarionISO(columna) {
  return `CASE WHEN TRY_CAST(${columna} AS int) BETWEEN 1 AND ${CLARION_HORA_MAX}
        THEN CONVERT(varchar(5), DATEADD(ms, (TRY_CAST(${columna} AS int) - 1) * 10, 0), 108) END`;
}

/** Error de regla de negocio: el controller lo devuelve como 409 con su mensaje. */
function errorNegocio(mensaje, statusCode = 409) {
  const e = new Error(mensaje);
  e.statusCode = statusCode;
  return e;
}

/** Si llega "SECTOR-CAMA", devuelve solo el código de cama. */
function codigoCama(bedId, sector, fallback) {
  const raw = String(bedId || '').trim();
  const sec = String(sector || '').trim();
  const fb = String(fallback || '').trim();
  if (!raw) return fb;
  if (sec) {
    const prefix = `${sec}-`;
    if (raw.length > prefix.length && raw.slice(0, prefix.length).toUpperCase() === prefix.toUpperCase()) {
      return raw.slice(prefix.length);
    }
  }
  return raw;
}

async function obtenerCabeceraVisita(numeroVisita) {
  const rows = await executeQuery(
    `
      SELECT
        IDPaciente,
        FechaAdmisionS,
        LTRIM(RTRIM(ISNULL(ServicioHospital, ''))) AS ServicioHospital,
        LTRIM(RTRIM(ISNULL(Diagnostico, ''))) AS Diagnostico,
        LTRIM(RTRIM(ISNULL(EstadoAmbulatorio, ''))) AS EstadoAmbulatorio,
        ISNULL(TRY_CAST(FECHAEGRESO AS int), 0) AS FechaEgreso
      FROM dbo.imVisita
      WHERE NumeroVisita = @p0
    `,
    [{ value: numeroVisita }],
  );
  return rows[0] || null;
}

const SQL_SELECT_MOVIMIENTO = `
      NumeroVisita, FechaAdmision, HoraAdmision,
      FechaEgreso, HoraEgreso, DisposicionEgreso, Diagnostico,
      LTRIM(RTRIM(ISNULL(ValorHabitacionCama, ''))) AS ValorHabitacionCama,
      LTRIM(RTRIM(ISNULL(ValorSector, ''))) AS ValorSector,
      LTRIM(RTRIM(ISNULL(ValorHabitacionCama, ''))) AS bedId,
      LTRIM(RTRIM(ISNULL(EstadoAmbulatorio, ''))) AS EstadoAmbulatorio,
      LTRIM(RTRIM(ISNULL(ServicioHospital, ''))) AS ServicioHospital
`;

/**
 * Obtiene el último movimiento de una visita
 */
async function obtenerUltimoMovimientoVisita(numeroVisita) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) throw new Error(`Visita inválida: ${numeroVisita}`);

  const sql = `
    SELECT TOP 1
      ${SQL_SELECT_MOVIMIENTO}
    FROM imVisitaMovimiento
    WHERE NumeroVisita = @p0
    ORDER BY FechaAdmision DESC, HoraAdmision DESC
  `;
  const rows = await executeQuery(sql, [{ value: num }]);
  return rows[0] || null;
}

/** Tramo vigente: FechaEgreso = 0 (sin cerrar). */
async function obtenerMovimientoAbierto(numeroVisita) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) throw new Error(`Visita inválida: ${numeroVisita}`);

  const rows = await executeQuery(
    `
      SELECT TOP 1
        ${SQL_SELECT_MOVIMIENTO}
      FROM imVisitaMovimiento
      WHERE NumeroVisita = @p0
        AND ISNULL(TRY_CAST(FechaEgreso AS int), 0) = 0
      ORDER BY FechaAdmision DESC, HoraAdmision DESC
    `,
    [{ value: num }],
  );
  return rows[0] || null;
}

function mismaUbicacionMovimiento(mov, cama, sector) {
  const movCama = String(mov?.ValorHabitacionCama || mov?.bedId || '')
    .trim()
    .toUpperCase();
  const movSector = String(mov?.ValorSector || '')
    .trim()
    .toUpperCase();
  const camaN = String(cama || '')
    .trim()
    .toUpperCase();
  const sectorN = String(sector || '')
    .trim()
    .toUpperCase();
  if (!camaN || movCama !== camaN) return false;
  if (sectorN && movSector && movSector !== sectorN) return false;
  return true;
}

/** True si (f1,h1) es estrictamente anterior a (f2,h2) en Clarion. */
function clarionAntes(f1, h1, f2, h2) {
  const fa = clarionInt(f1);
  const fb = clarionInt(f2);
  if (fa !== fb) return fa < fb;
  return clarionInt(h1) < clarionInt(h2);
}

/**
 * Si no hay tramo abierto pero el paciente sigue en cama (sin egreso hospitalario):
 * - Si el último cerrado es de LA MISMA cama → reabrirlo.
 * - Si es de OTRA cama (p.ej. quirófano ya cerrado) → abrir un tramo nuevo en la
 *   cama actual, sin pisar el historial (evitar 411B con fechas del quirófano).
 */
async function asegurarTramoAbiertoParaTraslado(numeroVisita, ultimo) {
  const num = parseInt(numeroVisita, 10);
  if (!ultimo) return null;

  const abierto = await obtenerMovimientoAbierto(num);
  if (abierto) return abierto;
  if (!visitaYaEgresada(ultimo.FechaEgreso)) return ultimo;

  const cabecera = await obtenerCabeceraVisita(num);
  if (cabecera && visitaYaEgresada(cabecera.FechaEgreso)) {
    throw errorNegocio(`La visita ${num} ya tiene egreso hospitalario; no se puede trasladar`);
  }

  const camas = await camasOcupadasPorVisita(num);
  if (!camas?.length) {
    throw errorNegocio(`La visita ${num} ya tiene egreso; no se puede trasladar`);
  }

  const cama = String(camas[0].ValorHabitacionCama || '').trim();
  const sector = String(camas[0].ValorSector || '').trim();

  if (mismaUbicacionMovimiento(ultimo, cama, sector)) {
    await executeQuery(
      `
        UPDATE dbo.imVisitaMovimiento
        SET
          FechaEgreso = 0,
          HoraEgreso = 0,
          EstadoCama = 'O'
        WHERE NumeroVisita = @p0
          AND FechaAdmision = @p1
          AND HoraAdmision = @p2
      `,
      [
        { value: num },
        { value: ultimo.FechaAdmision },
        { value: ultimo.HoraAdmision },
      ],
    );
    console.log(
      `[movimientos] visita ${num}: se reabrió el tramo de ${sector}-${cama} (misma cama, sin egreso hospitalario)`,
    );
    return (
      (await obtenerMovimientoAbierto(num)) || (await obtenerUltimoMovimientoVisita(num))
    );
  }

  // Nuevo tramo en la cama actual, justo después del egreso del último cerrado.
  let fecha = clarionInt(ultimo.FechaEgreso) || clarionInt(ultimo.FechaAdmision);
  let hora = clarionInt(ultimo.HoraEgreso) || clarionInt(ultimo.HoraAdmision) || 1;
  if (!esFechaClarionValida(fecha)) {
    throw errorNegocio(
      `La visita ${num} tiene historial inconsistente; no se puede armar el tramo actual para trasladar.`,
    );
  }
  // Contiguo al egreso previo (mismo instante alcanza: el cierre del anterior ya ocurrió).
  if (!esHoraClarionValida(hora)) hora = 1;

  await executeQuery(
    `
      IF NOT EXISTS (
        SELECT 1 FROM dbo.imVisitaMovimiento
        WHERE NumeroVisita = @p0
          AND ISNULL(TRY_CAST(FechaEgreso AS int), 0) = 0
      )
      BEGIN
        INSERT INTO dbo.imVisitaMovimiento (
          NumeroVisita, FechaAdmision, HoraAdmision,
          FechaEgreso, HoraEgreso,
          EstadoAmbulatorio, Diagnostico, Operador,
          FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
          ServicioHospital, [Status]
        )
        VALUES (
          @p0, @p1, @p2,
          0, 0,
          @p3, @p4, @p5,
          @p1, @p2, @p6, @p7, 'O',
          @p8, 0
        );
      END
    `,
    [
      { value: num },
      { value: fecha },
      { value: hora },
      {
        value:
          String(ultimo.EstadoAmbulatorio || cabecera?.EstadoAmbulatorio || '')
            .trim() || ' ',
      },
      {
        value: String(ultimo.Diagnostico || cabecera?.Diagnostico || '').trim() || null,
      },
      { value: '0' },
      { value: sector || null },
      { value: cama || null },
      {
        value: String(ultimo.ServicioHospital || cabecera?.ServicioHospital || '').trim() || null,
      },
    ],
  );

  console.log(
    `[movimientos] visita ${num}: se abrió tramo nuevo en ${sector}-${cama} sin tocar el historial cerrado`,
  );

  return (
    (await obtenerMovimientoAbierto(num)) || (await obtenerUltimoMovimientoVisita(num))
  );
}

/**
 * Los ingresos que entran automáticamente desde otro sistema quedan en imVisita y
 * en imHabitacionCamas pero sin ninguna fila en imVisitaMovimiento, así que no se
 * pueden trasladar ni egresar. Reconstruye ese movimiento de ingreso con la cama
 * que ya ocupa el paciente para que enfermería pueda operar la visita.
 *
 * @param {number} numeroVisita
 * @param {{fecha: number, hora: number}|null} limite - El ingreso reconstruido
 *   queda siempre antes de este momento (fecha/hora Clarion del traslado o egreso).
 */
async function asegurarMovimientoDeIngreso(numeroVisita, limite = null) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) throw new Error(`Visita inválida: ${numeroVisita}`);

  const existente = await obtenerUltimoMovimientoVisita(num);
  if (existente) return existente;

  const rows = await executeQuery(
    `
      SELECT TOP 1
        CASE
          WHEN v.FECHAADMISIONS IS NULL THEN 0
          ELSE DATEDIFF(day, ${CLARION_EPOCH}, CAST(v.FECHAADMISIONS AS date))
        END AS FechaAdmision,
        CASE
          WHEN v.FECHAADMISIONS IS NULL THEN 1
          ELSE (DATEDIFF(millisecond, CAST(CAST(v.FECHAADMISIONS AS date) AS datetime), v.FECHAADMISIONS) / 10) + 1
        END AS HoraAdmision,
        LTRIM(RTRIM(ISNULL(v.EstadoAmbulatorio, ''))) AS EstadoAmbulatorio,
        LTRIM(RTRIM(ISNULL(v.Diagnostico, ''))) AS Diagnostico,
        LTRIM(RTRIM(ISNULL(v.ServicioHospital, ''))) AS ServicioHospital,
        NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(CAST(v.OPERADOR AS varchar(40)), ''))), ''), '0') AS Operador,
        LTRIM(RTRIM(COALESCE(hc.ValorSector, v.VALORSECTOR, ''))) AS ValorSector,
        LTRIM(RTRIM(COALESCE(hc.ValorHabitacionCama, v.VALORHABITACIONCAMA, ''))) AS ValorHabitacionCama,
        ISNULL(TRY_CAST(hc.FechaIngreso AS int), 0) AS FechaIngreso
      FROM dbo.imVisita v
      OUTER APPLY (
        SELECT TOP 1 ValorSector, ValorHabitacionCama, FechaIngreso
        FROM dbo.imHabitacionCamas
        WHERE NumeroVisita = v.NumeroVisita AND ISNULL(NumeroVisita, 0) <> 0
      ) hc
      WHERE v.NumeroVisita = @p0
    `,
    [{ value: num }],
  );

  const base = rows?.[0];
  if (!base) return null;

  const sector = String(base.ValorSector || '').trim();
  const cama = String(base.ValorHabitacionCama || '').trim();
  if (!sector && !cama) return null;

  let fecha = esFechaClarionValida(base.FechaAdmision)
    ? clarionInt(base.FechaAdmision)
    : clarionInt(base.FechaIngreso);
  if (!esFechaClarionValida(fecha)) return null;
  let hora = esHoraClarionValida(base.HoraAdmision) ? clarionInt(base.HoraAdmision) : 1;

  if (limite && esFechaClarionValida(limite.fecha)) {
    const fueraDeOrden =
      fecha > limite.fecha || (fecha === limite.fecha && hora >= clarionInt(limite.hora));
    if (fueraDeOrden) {
      fecha = clarionInt(limite.fecha);
      hora = Math.max(clarionInt(limite.hora) - 1, 1);
    }
  }

  await executeQuery(
    `
      IF NOT EXISTS (SELECT 1 FROM dbo.imVisitaMovimiento WHERE NumeroVisita = @p0)
      BEGIN
        INSERT INTO dbo.imVisitaMovimiento (
          NumeroVisita, FechaAdmision, HoraAdmision,
          FechaEgreso, HoraEgreso,
          EstadoAmbulatorio, Diagnostico, Operador,
          FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
          ServicioHospital, [Status]
        )
        VALUES (
          @p0, @p1, @p2,
          0, 0,
          @p3, @p4, @p5,
          DATEDIFF(day, ${CLARION_EPOCH}, CAST(GETDATE() AS date)),
          (DATEDIFF(millisecond, CAST(CAST(GETDATE() AS date) AS datetime), GETDATE()) / 10) + 1,
          @p6, @p7, 'O',
          @p8, 0
        );
      END
    `,
    [
      { value: num },
      { value: fecha },
      { value: hora },
      { value: String(base.EstadoAmbulatorio || '').trim() || ' ' },
      { value: String(base.Diagnostico || '').trim() || null },
      { value: String(base.Operador || '').trim() || '0' },
      { value: sector || null },
      { value: cama || null },
      { value: String(base.ServicioHospital || '').trim() || null },
    ],
  );

  console.log(
    `[movimientos] visita ${num}: se reconstruyó el movimiento de ingreso en ${sector}-${cama}`,
  );
  return obtenerUltimoMovimientoVisita(num);
}

/**
 * Actualiza el último movimiento (egreso + disposición + diagnóstico)
 * y libera la cama asociada (bedId)
 */
/**
 * Actualiza el último movimiento de una visita y libera la cama asociada.
 * @param {string|number} numeroVisita - ID de la visita
 * @param {Object} datosEgreso - { fechaEgreso, horaEgreso, disposicionEgreso, diagnostico, bedId }
 * @returns {Promise<Object>} - Resultado con datos actualizados
 */

function _hhmmClarion(horaClarion) {
  if (!esHoraClarionValida(horaClarion)) return null;
  const s = convertirHoraClarionAString(horaClarion);
  return s ? s.slice(0, 5) : null;
}

function _fechaIsoClarion(fechaClarion) {
  if (!esFechaClarionValida(fechaClarion)) return null;
  return clarionAIsoCalendario(fechaClarion) || null;
}

function _mapMovimientoIso(row) {
  if (!row) return row;
  return {
    ...row,
    FechaAdmisionISO: _fechaIsoClarion(row.FechaAdmision),
    FechaEgresoISO: _fechaIsoClarion(row.FechaEgreso),
    FechaCargaISO: _fechaIsoClarion(row.FechaCarga),
    HoraAdmisionISO: _hhmmClarion(row.HoraAdmision),
    HoraEgresoISO: _hhmmClarion(row.HoraEgreso),
    HoraCargaISO: _hhmmClarion(row.HoraCarga),
  };
}

const SQL_MOVIMIENTO_SELECT = `
      m.NumeroVisita,
      m.FechaAdmision,
      m.HoraAdmision,
      m.FechaEgreso,
      m.HoraEgreso,
      m.DisposicionEgreso,
      m.Diagnostico,
      m.ValorHabitacionCama,
      m.ValorSector,
      m.ServicioHospital,
      LTRIM(RTRIM(ISNULL(m.Operador, ''))) AS Operador,
      NULLIF(LTRIM(RTRIM(ISNULL(op.OperadorNombre, ''))), '') AS OperadorNombre,
      m.FechaCarga,
      m.HoraCarga,
      LTRIM(RTRIM(ISNULL(sm.Descripcion, m.ServicioHospital))) AS NombreServicio,
      LTRIM(RTRIM(ISNULL(m.ValorHabitacionCama, ''))) AS NombreCama,
      LTRIM(RTRIM(ISNULL(s.Descripcion, m.ValorSector))) AS NombreSector,
      NULLIF(LTRIM(RTRIM(ISNULL(d.Descripcion, ''))), '') AS DiagnosticoDescripcion,
      NULLIF(LTRIM(RTRIM(ISNULL(disp.Descripcion, ''))), '') AS DisposicionEgresoDescripcion,
      ${sqlFechaClarionISO('m.FechaAdmision')} AS FechaAdmisionISO,
      ${sqlHoraClarionISO('m.HoraAdmision')} AS HoraAdmisionISO,
      ${sqlFechaClarionISO('m.FechaEgreso')} AS FechaEgresoISO,
      ${sqlHoraClarionISO('m.HoraEgreso')} AS HoraEgresoISO,
      ${sqlFechaClarionISO('m.FechaCarga')} AS FechaCargaISO,
      ${sqlHoraClarionISO('m.HoraCarga')} AS HoraCargaISO
`;

const SQL_MOVIMIENTO_JOINS = `
    LEFT JOIN dbo.imSectores s ON s.Valor = LTRIM(RTRIM(m.ValorSector))
    LEFT JOIN dbo.imServiciosMedicos sm ON LTRIM(RTRIM(ISNULL(m.ServicioHospital, ''))) = LTRIM(RTRIM(ISNULL(sm.Valor, '')))
    OUTER APPLY (
      SELECT TOP 1 LTRIM(RTRIM(dx.Descripcion)) AS Descripcion
      FROM dbo.imDiagnosticos dx
      WHERE LTRIM(RTRIM(ISNULL(dx.CodigoOMS, ''))) = LTRIM(RTRIM(ISNULL(m.Diagnostico, '')))
      ORDER BY dx.Valor
    ) d
    OUTER APPLY (
      SELECT TOP 1 LTRIM(RTRIM(de.Descripcion)) AS Descripcion
      FROM dbo.imDisposicionEgreso de
      WHERE TRY_CAST(de.Valor AS int) > 0
        AND TRY_CAST(de.Valor AS int) = TRY_CAST(m.DisposicionEgreso AS int)
    ) disp
    OUTER APPLY (
      SELECT TOP 1 nom.OperadorNombre
      FROM (
        SELECT COALESCE(
          NULLIF(LTRIM(RTRIM(ISNULL(per.ApellidoNombre, ''))), ''),
          NULLIF(LTRIM(RTRIM(
            CONCAT(
              NULLIF(LTRIM(RTRIM(ISNULL(pw.Apellido, ''))), ''),
              CASE
                WHEN NULLIF(LTRIM(RTRIM(ISNULL(pw.Apellido, ''))), '') IS NOT NULL
                     AND NULLIF(LTRIM(RTRIM(ISNULL(pw.Nombres, ''))), '') IS NOT NULL
                THEN ', '
                ELSE ''
              END,
              NULLIF(LTRIM(RTRIM(ISNULL(pw.Nombres, ''))), '')
            )
          )), '')
        ) AS OperadorNombre,
        CASE
          WHEN LTRIM(RTRIM(CAST(pw.CodOperador AS varchar(40)))) = LTRIM(RTRIM(m.Operador))
            OR (
              TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int) IS NOT NULL
              AND TRY_CAST(CAST(pw.CodOperador AS varchar(40)) AS int) = TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int)
            )
          THEN 0
          ELSE 2
        END AS prio
        FROM dbo.imPassword pw
        LEFT JOIN dbo.imPersonal per ON per.Valor = pw.ValorPersonal
        WHERE LTRIM(RTRIM(ISNULL(m.Operador, ''))) <> ''
          AND LTRIM(RTRIM(ISNULL(m.Operador, ''))) <> '0'
          AND (
            LTRIM(RTRIM(CAST(pw.CodOperador AS varchar(40)))) = LTRIM(RTRIM(m.Operador))
            OR CAST(pw.ValorPersonal AS varchar(40)) = LTRIM(RTRIM(m.Operador))
            OR (
              TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int) IS NOT NULL
              AND (
                pw.ValorPersonal = TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int)
                OR TRY_CAST(CAST(pw.CodOperador AS varchar(40)) AS int) = TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int)
              )
            )
            OR LOWER(LTRIM(RTRIM(ISNULL(pw.NombreRed, '')))) = LOWER(LTRIM(RTRIM(m.Operador)))
          )
        UNION ALL
        SELECT LTRIM(RTRIM(per2.ApellidoNombre)) AS OperadorNombre, 3 AS prio
        FROM dbo.imPersonal per2
        WHERE LTRIM(RTRIM(ISNULL(m.Operador, ''))) <> ''
          AND LTRIM(RTRIM(ISNULL(m.Operador, ''))) <> '0'
          AND NULLIF(LTRIM(RTRIM(ISNULL(per2.ApellidoNombre, ''))), '') IS NOT NULL
          AND (
            CAST(per2.Valor AS varchar(40)) = LTRIM(RTRIM(m.Operador))
            OR CAST(ISNULL(per2.Matricula, 0) AS varchar(40)) = LTRIM(RTRIM(m.Operador))
            OR (
              TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int) IS NOT NULL
              AND (
                per2.Valor = TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int)
                OR per2.Matricula = TRY_CAST(LTRIM(RTRIM(m.Operador)) AS int)
              )
            )
          )
      ) nom
      WHERE NULLIF(LTRIM(RTRIM(ISNULL(nom.OperadorNombre, ''))), '') IS NOT NULL
      ORDER BY nom.prio
    ) op
`;

async function queryMovimientosPorNumero(num) {
  const rows = await executeQuery(
    `
    SELECT ${SQL_MOVIMIENTO_SELECT}
    FROM (
      SELECT
        m.NumeroVisita,
        m.FechaAdmision,
        m.HoraAdmision,
        m.FechaEgreso,
        m.HoraEgreso,
        COALESCE(
          NULLIF(TRY_CAST(m.DisposicionEgreso AS int), 0),
          CASE
            WHEN ROW_NUMBER() OVER (ORDER BY m.FechaAdmision DESC, m.HoraAdmision DESC) = 1
            THEN NULLIF(TRY_CAST(v.DisposicionEgreso AS int), 0)
            ELSE NULL
          END,
          0
        ) AS DisposicionEgreso,
        CASE
          WHEN NULLIF(LTRIM(RTRIM(ISNULL(m.Diagnostico, ''))), '') IS NOT NULL
          THEN LTRIM(RTRIM(m.Diagnostico))
          WHEN ROW_NUMBER() OVER (ORDER BY m.FechaAdmision DESC, m.HoraAdmision DESC) = 1
          THEN COALESCE(
            NULLIF(LTRIM(RTRIM(ISNULL(v.DiagnosticoEgreso, ''))), ''),
            LTRIM(RTRIM(ISNULL(v.Diagnostico, '')))
          )
          ELSE ''
        END AS Diagnostico,
        m.ValorHabitacionCama,
        m.ValorSector,
        m.ServicioHospital,
        COALESCE(
          CASE
            WHEN ISNULL(TRY_CAST(m.FechaEgreso AS int), 0) > 0
              OR (
                ROW_NUMBER() OVER (ORDER BY m.FechaAdmision DESC, m.HoraAdmision DESC) = 1
                AND ISNULL(TRY_CAST(v.FechaEgreso AS int), 0) > 0
              )
            THEN NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(CAST(v.OperadorEgreso AS varchar(40)), ''))), ''), '0')
            ELSE NULL
          END,
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(CAST(m.Operador AS varchar(40)), ''))), ''), '0'),
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(CAST(v.OPERADOR AS varchar(40)), ''))), ''), '0'),
          ''
        ) AS Operador,
        m.FechaCarga,
        m.HoraCarga
      FROM dbo.imVisitaMovimiento m
      LEFT JOIN dbo.imVisita v ON v.NumeroVisita = m.NumeroVisita
      WHERE m.NumeroVisita = @p0
    ) m
    ${SQL_MOVIMIENTO_JOINS}
    ORDER BY m.FechaAdmision DESC, m.HoraAdmision DESC
    `,
    [{ value: num }],
  );
  return normalizarFilas(rows || []);
}

/** Alta inicial en imVisita (cama/sector) cuando no hubo insert en imVisitaMovimiento. */
async function queryMovimientoInicialDesdeCabecera(num) {
  const rows = await executeQuery(
    `
    SELECT ${SQL_MOVIMIENTO_SELECT}
    FROM (
      SELECT
        v.NumeroVisita,
        CASE
          WHEN v.FECHAADMISIONS IS NULL THEN 0
          ELSE DATEDIFF(day, '1800-12-28', CAST(v.FECHAADMISIONS AS date))
        END AS FechaAdmision,
        CASE
          WHEN v.FECHAADMISIONS IS NULL THEN 0
          ELSE (DATEDIFF(millisecond, CAST(CAST(v.FECHAADMISIONS AS date) AS datetime), v.FECHAADMISIONS) / 10) + 1
        END AS HoraAdmision,
        ISNULL(TRY_CAST(v.FechaEgreso AS int), 0) AS FechaEgreso,
        ISNULL(TRY_CAST(v.HoraEgreso AS int), 0) AS HoraEgreso,
        v.DisposicionEgreso,
        COALESCE(
          NULLIF(LTRIM(RTRIM(ISNULL(v.DiagnosticoEgreso, ''))), ''),
          LTRIM(RTRIM(ISNULL(v.Diagnostico, '')))
        ) AS Diagnostico,
        LTRIM(RTRIM(ISNULL(v.VALORHABITACIONCAMA, ''))) AS ValorHabitacionCama,
        LTRIM(RTRIM(ISNULL(v.VALORSECTOR, ''))) AS ValorSector,
        v.ServicioHospital,
        COALESCE(
          CASE
            WHEN ISNULL(TRY_CAST(v.FechaEgreso AS int), 0) > 0
            THEN NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(CAST(v.OperadorEgreso AS varchar(40)), ''))), ''), '0')
            ELSE NULL
          END,
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(CAST(v.OPERADOR AS varchar(40)), ''))), ''), '0'),
          NULLIF(NULLIF(LTRIM(RTRIM(ISNULL(CAST(v.OperadorEgreso AS varchar(40)), ''))), ''), '0'),
          ''
        ) AS Operador,
        ISNULL(TRY_CAST(v.FechaCarga AS int), 0) AS FechaCarga,
        ISNULL(TRY_CAST(v.HoraCarga AS int), 0) AS HoraCarga
      FROM dbo.imVisita v
      WHERE v.NumeroVisita = @p0
        AND (
          LTRIM(RTRIM(ISNULL(v.VALORHABITACIONCAMA, ''))) <> ''
          OR LTRIM(RTRIM(ISNULL(v.VALORSECTOR, ''))) <> ''
        )
    ) m
    ${SQL_MOVIMIENTO_JOINS}
    `,
    [{ value: num }],
  );
  return normalizarFilas(rows || []);
}

function _codigoOperadorRow(row) {
  const raw = String(row?.Operador ?? row?.operador ?? '').trim();
  if (!raw || raw === '0') return '';
  return raw;
}

function _nombreVisibleOperador(row) {
  const personal = String(row.PersonalNombre || row.ApellidoNombre || '').trim();
  if (personal) return personal;
  const ap = String(row.Apellido || '').trim();
  const no = String(row.Nombres || '').trim();
  if (ap && no) return `${ap}, ${no}`;
  if (ap || no) return ap || no;
  const red = String(row.NombreRed || '').trim();
  if (red && !/^\d+$/.test(red)) return red;
  return '';
}

/** Sarmiento/Clarion: CodOperador es texto; el nombre suele estar en imPersonal. */
async function completarNombresOperador(rows) {
  if (!rows?.length) return rows;
  const pendientes = rows.filter((r) => !String(r.OperadorNombre || r.operadorNombre || '').trim());
  if (!pendientes.length) return rows;

  const raws = [...new Set(pendientes.map((r) => _codigoOperadorRow(r)).filter(Boolean))];
  if (!raws.length) return rows;

  const params = [];
  const ph = (value, type) => {
    params.push({ value, type });
    return `@p${params.length - 1}`;
  };
  const strPh = raws.map((v) => ph(v, 'VarChar'));
  const nums = [...new Set(raws.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n !== 0))];
  const numPh = nums.map((n) => ph(n, 'Int'));

  let where = `LTRIM(RTRIM(CAST(pw.CodOperador AS varchar(40)))) IN (${strPh.join(',')})
    OR LOWER(LTRIM(RTRIM(ISNULL(pw.NombreRed, '')))) IN (${strPh.map((p) => `LOWER(${p})`).join(',')})`;
  if (numPh.length) {
    where += ` OR pw.ValorPersonal IN (${numPh.join(',')})
      OR TRY_CAST(LTRIM(RTRIM(CAST(pw.CodOperador AS varchar(40)))) AS int) IN (${numPh.join(',')})`;
  }

  let found = [];
  try {
    found = await executeQuery(
      `
      SELECT
        LTRIM(RTRIM(CAST(pw.CodOperador AS varchar(40)))) AS CodOperador,
        pw.ValorPersonal,
        LTRIM(RTRIM(ISNULL(pw.NombreRed, ''))) AS NombreRed,
        LTRIM(RTRIM(ISNULL(pw.Apellido, ''))) AS Apellido,
        LTRIM(RTRIM(ISNULL(pw.Nombres, ''))) AS Nombres,
        LTRIM(RTRIM(ISNULL(per.ApellidoNombre, ''))) AS PersonalNombre
      FROM dbo.imPassword pw
      LEFT JOIN dbo.imPersonal per ON per.Valor = pw.ValorPersonal
      WHERE ${where}
      `,
      params,
    );
  } catch (err) {
    console.warn('[movimientos] nombres operador (password):', err.message);
  }

  let personal = [];
  try {
    const pParams = [];
    const pPh = (value, type) => {
      pParams.push({ value, type });
      return `@p${pParams.length - 1}`;
    };
    const strIn = raws.map((v) => pPh(v, 'VarChar'));
    const numIn = nums.map((n) => pPh(n, 'Int'));
    let whereP = `CAST(Valor AS varchar(40)) IN (${strIn.join(',')})
      OR CAST(ISNULL(Matricula, 0) AS varchar(40)) IN (${strIn.join(',')})`;
    if (numIn.length) {
      whereP += ` OR Valor IN (${numIn.join(',')}) OR Matricula IN (${numIn.join(',')})`;
    }
    personal = await executeQuery(
      `
      SELECT Valor, Matricula, LTRIM(RTRIM(ISNULL(ApellidoNombre, ''))) AS ApellidoNombre
      FROM dbo.imPersonal
      WHERE ${whereP}
      `,
      pParams,
    );
  } catch (err) {
    console.warn('[movimientos] nombres operador (personal):', err.message);
  }

  const byKey = new Map();
  const put = (key, nombre) => {
    const k = String(key ?? '').trim().toLowerCase();
    if (!k || !nombre || byKey.has(k)) return;
    byKey.set(k, nombre);
  };
  for (const r of found || []) {
    const nom = _nombreVisibleOperador(r);
    if (!nom) continue;
    put(r.CodOperador, nom);
    const nCod = Number(r.CodOperador);
    if (Number.isFinite(nCod)) put(String(nCod), nom);
  }
  for (const r of found || []) {
    const nom = _nombreVisibleOperador(r);
    if (!nom) continue;
    put(r.ValorPersonal, nom);
    put(r.NombreRed, nom);
    const nVp = Number(r.ValorPersonal);
    if (Number.isFinite(nVp)) put(String(nVp), nom);
  }
  for (const r of personal || []) {
    const nom = String(r.ApellidoNombre || '').trim();
    if (!nom) continue;
    put(r.Valor, nom);
    put(r.Matricula, nom);
  }

  return rows.map((r) => {
    if (String(r.OperadorNombre || r.operadorNombre || '').trim()) return r;
    const op = _codigoOperadorRow(r);
    if (!op) return r;
    const nom =
      byKey.get(op.toLowerCase()) ||
      (Number.isFinite(Number(op)) ? byKey.get(String(Number(op))) : '') ||
      '';
    return nom ? { ...r, OperadorNombre: nom } : r;
  });
}

async function completarDescripcionesDisposicion(rows) {
  if (!rows?.length) return rows;
  const codeOf = (r) => Number(r.DisposicionEgreso ?? r.disposicionEgreso);
  const pendientes = rows.filter(
    (r) =>
      Number.isFinite(codeOf(r)) &&
      codeOf(r) > 0 &&
      !String(r.DisposicionEgresoDescripcion || r.disposicionEgresoDescripcion || '').trim(),
  );
  if (!pendientes.length) return rows;

  let cat = [];
  try {
    cat = await executeQuery(
      `SELECT Valor, LTRIM(RTRIM(ISNULL(Descripcion, ''))) AS Descripcion FROM dbo.imDisposicionEgreso`,
    );
  } catch (err) {
    console.warn('[movimientos] disposiciones:', err.message);
    cat = [
      { Valor: 1, Descripcion: 'ALTA MEDICA' },
      { Valor: 2, Descripcion: 'DERIVADO' },
      { Valor: 3, Descripcion: 'DEFUNCION' },
      { Valor: 4, Descripcion: 'ALTA VOLUNTARIA' },
    ];
  }
  const byCode = new Map();
  for (const c of cat || []) {
    const desc = String(c.Descripcion ?? c.descripcion ?? '').trim();
    if (!desc) continue;
    const valor = c.Valor ?? c.valor;
    byCode.set(String(Number(valor)), desc);
    byCode.set(String(valor ?? '').trim().toLowerCase(), desc);
  }
  return rows.map((r) => {
    if (String(r.DisposicionEgresoDescripcion || r.disposicionEgresoDescripcion || '').trim()) {
      return r;
    }
    const n = codeOf(r);
    if (!Number.isFinite(n) || n <= 0) return r;
    const desc = byCode.get(String(n)) || '';
    return desc ? { ...r, DisposicionEgresoDescripcion: desc } : r;
  });
}

async function idsAlternativosMovimiento(num) {
  const rows = await executeQuery(
    `
      SELECT TRY_CAST(NULLIF(LTRIM(RTRIM(ISNULL(NUMEROINTERNACION, ''))), '') AS int) AS ni
      FROM dbo.imVisita
      WHERE NumeroVisita = @p0
    `,
    [{ value: num }],
  );
  const ni = Number(rows?.[0]?.ni);
  if (!Number.isFinite(ni) || ni <= 0 || ni === num) return [];
  const otraVisita = await executeQuery(
    `SELECT TOP 1 NumeroVisita FROM dbo.imVisita WHERE NumeroVisita = @p0`,
    [{ value: ni }],
  );
  if (otraVisita?.length) return [];
  return [ni];
}

/**
 * Obtiene todos los movimientos de una visita.
 * Si no hay pases en imVisitaMovimiento, muestra el alta inicial de imVisita.
 */
async function obtenerMovimientosVisita(numeroVisita) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) throw new Error(`Visita inválida: ${numeroVisita}`);

  let rows = await queryMovimientosPorNumero(num);
  if (!rows.length) {
    const alts = await idsAlternativosMovimiento(num);
    for (const alt of alts) {
      rows = await queryMovimientosPorNumero(alt);
      if (rows.length) break;
    }
  }
  if (!rows.length) {
    rows = await queryMovimientoInicialDesdeCabecera(num);
  }
  return completarDescripcionesDisposicion(
    await completarNombresOperador(rows.map(_mapMovimientoIso)),
  );
}

async function camasOcupadasPorVisita(numeroVisita) {
  return executeQuery(
    `
      SELECT
        LTRIM(RTRIM(ISNULL(ValorHabitacionCama, ''))) AS ValorHabitacionCama,
        LTRIM(RTRIM(ISNULL(ValorSector, ''))) AS ValorSector
      FROM dbo.imHabitacionCamas
      WHERE NumeroVisita = @p0 AND ISNULL(NumeroVisita, 0) <> 0
    `,
    [{ value: numeroVisita }],
  );
}

async function actualizarUltimoMovimientoVisita(numeroVisita, datosEgreso) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) throw new Error('Visita inválida');

  const { fechaEgreso, horaEgreso, disposicionEgreso, diagnostico, bedId } = datosEgreso;

  if (!fechaEgreso || !horaEgreso) {
    throw new Error('Faltan datos obligatorios: fecha y hora de egreso');
  }

  const codOpRaw = datosEgreso.codOperador;
  const codOperador = Number(codOpRaw);
  if (!Number.isFinite(codOperador) || codOperador <= 0) {
    throw new Error('Falta CodOperador de sesión para registrar el egreso');
  }

  const cDate = convertirFechaAClarion(fechaEgreso);
  const cTime = convertirHoraAClarion(horaEgreso);
  if (cDate == null || cTime == null) {
    throw new Error('Fecha u hora de egreso inválida');
  }
  const disposicion = Number.isFinite(Number(disposicionEgreso)) ? Number(disposicionEgreso) : 0;
  const diagRaw = String(diagnostico || '').trim().slice(0, 8);

  const ultimo = await asegurarMovimientoDeIngreso(num, { fecha: cDate, hora: cTime });
  if (!ultimo) {
    throw errorNegocio(
      `La visita ${num} no tiene movimiento de internación ni cama registrada; no se puede egresar.`,
    );
  }
  const cabecera = await obtenerCabeceraVisita(num);
  if (!cabecera) {
    throw errorNegocio(`No se encontró la visita ${num}`, 404);
  }

  const sectorActual = String(ultimo.ValorSector || '').trim();
  const camaActual = codigoCama(bedId, sectorActual, ultimo.ValorHabitacionCama || ultimo.bedId);

  const pool = await getRequestPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    // Solo el movimiento ACTUAL (último ingreso). Los pases de cama ya cerraron el anterior.
    const reqMov = new sql.Request(tx);
    reqMov.input('nv', sql.Int, num);
    reqMov.input('feg', sql.Int, cDate);
    reqMov.input('heg', sql.Int, cTime);
    reqMov.input('disp', sql.Int, disposicion);
    reqMov.input('diag', sql.VarChar(8), diagRaw);
    reqMov.input('op', sql.VarChar(20), String(codOperador));
    const movRes = await reqMov.query(`
      ;WITH actual AS (
        SELECT TOP 1 NumeroVisita, FechaAdmision, HoraAdmision
        FROM dbo.imVisitaMovimiento
        WHERE NumeroVisita = @nv
        ORDER BY FechaAdmision DESC, HoraAdmision DESC
      )
      UPDATE m
      SET
        FechaEgreso = @feg,
        HoraEgreso = @heg,
        DisposicionEgreso = CASE WHEN @disp = 0 THEN m.DisposicionEgreso ELSE @disp END,
        Diagnostico = CASE WHEN LTRIM(RTRIM(@diag)) = '' THEN m.Diagnostico ELSE @diag END,
        Operador = @op
      FROM dbo.imVisitaMovimiento m
      INNER JOIN actual a
        ON m.NumeroVisita = a.NumeroVisita
       AND m.FechaAdmision = a.FechaAdmision
       AND m.HoraAdmision = a.HoraAdmision
    `);
    if (!movRes?.rowsAffected?.[0]) {
      throw new Error('No se pudo actualizar el movimiento actual de cama');
    }

    // Libera solo la cama de la ubicación actual (la que todavía tiene esta visita)
    const reqCama = new sql.Request(tx);
    reqCama.input('nv', sql.Int, num);
    reqCama.input('feg', sql.Int, cDate);
    reqCama.input('cama', sql.VarChar(20), camaActual || '');
    reqCama.input('sec', sql.VarChar(20), sectorActual || '');
    await reqCama.query(`
      UPDATE dbo.imHabitacionCamas
      SET
        FechaIngreso = 0,
        FechaEgreso = @feg,
        ValorEstadoCama = 'U',
        NumeroVisita = 0,
        Observaciones = 'Egreso'
      WHERE TRY_CAST(NumeroVisita AS int) = @nv
        AND (
          LTRIM(RTRIM(@cama)) = ''
          OR LTRIM(RTRIM(@sec)) = ''
          OR (
            LTRIM(RTRIM(ValorHabitacionCama)) = LTRIM(RTRIM(@cama))
            AND LTRIM(RTRIM(ValorSector)) = LTRIM(RTRIM(@sec))
          )
        )
    `);

    const reqVis = new sql.Request(tx);
    reqVis.input('nv', sql.Int, num);
    reqVis.input('feg', sql.Int, cDate);
    reqVis.input('heg', sql.Int, cTime);
    reqVis.input('disp', sql.Int, disposicion);
    reqVis.input('diag', sql.VarChar(8), diagRaw);
    reqVis.input('op', sql.VarChar(20), String(codOperador));
    await reqVis.query(`
      UPDATE dbo.imVisita
      SET
        FechaEgreso = @feg,
        HoraEgreso = @heg,
        DisposicionEgreso = CASE WHEN @disp = 0 THEN DisposicionEgreso ELSE @disp END,
        DiagnosticoEgreso = CASE
          WHEN LTRIM(RTRIM(@diag)) = '' THEN DiagnosticoEgreso
          ELSE @diag
        END,
        OperadorEgreso = @op
      WHERE NumeroVisita = @nv
    `);

    const chk = new sql.Request(tx);
    chk.input('nv', sql.Int, num);
    const chkRes = await chk.query(`
      SELECT
        (SELECT COUNT(*) FROM dbo.imHabitacionCamas WHERE TRY_CAST(NumeroVisita AS int) = @nv) AS Camas,
        (
          SELECT TOP 1 ISNULL(TRY_CAST(FechaEgreso AS int), 0)
          FROM dbo.imVisitaMovimiento
          WHERE NumeroVisita = @nv
          ORDER BY FechaAdmision DESC, HoraAdmision DESC
        ) AS FechaEgresoActual
    `);
    const leftover = chkRes.recordset?.[0] || {};
    if (Number(leftover.Camas) > 0) {
      throw new Error(`No se pudo liberar la cama actual de la visita ${num}`);
    }
    if (clarionInt(leftover.FechaEgresoActual) <= 0) {
      throw new Error('El movimiento actual de cama sigue abierto después del egreso');
    }

    await tx.commit();

    const ultimoTras = await obtenerUltimoMovimientoVisita(num);
    return {
      success: true,
      message: 'Egreso registrado',
      data: ultimoTras,
    };
  } catch (err) {
    try {
      await tx.rollback();
    } catch (_) {
      /* transacción ya abortada */
    }
    console.error('Error en transacción de egreso:', err);
    const detail = err && (err.originalError?.info?.message || err.message);
    throw new Error(detail || 'Error al actualizar el último movimiento de la visita');
  }
}

/**
 * Contexto de reversión: intenta la misma cama; si no existe o no está
 * disponible, permite anular el egreso dejando al paciente sin ubicación
 * para asignarla después en movimientos.
 */
async function resolverContextoRevertirEgreso(numeroVisita) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) {
    const err = new Error('Visita inválida');
    err.statusCode = 400;
    throw err;
  }

  const visRows = await executeQuery(
    `
      SELECT
        ISNULL(TRY_CAST(v.FECHAEGRESO AS int), 0) AS FechaEgreso,
        ISNULL(TRY_CAST(v.HORAEGRESO AS int), 0) AS HoraEgreso,
        LTRIM(RTRIM(ISNULL(v.DIAGNOSTICO, ''))) AS Diagnostico,
        LTRIM(RTRIM(ISNULL(v.DIAGNOSTICOEGRESO, ''))) AS DiagnosticoEgreso,
        LTRIM(RTRIM(ISNULL(v.VALORHABITACIONCAMA, ''))) AS ValorHabitacionCama,
        LTRIM(RTRIM(ISNULL(v.VALORSECTOR, ''))) AS ValorSector,
        ISNULL(TRY_CAST(v.IDPACIENTE AS int), 0) AS IdPaciente,
        LTRIM(RTRIM(ISNULL(p.ApellidoYNombre, ''))) AS PacienteNombre
      FROM dbo.imVisita v
      LEFT JOIN dbo.imPacientes p ON p.IdPaciente = v.IDPACIENTE
      WHERE v.NumeroVisita = @p0
    `,
    [{ value: num }],
  );
  const visita = visRows?.[0];
  if (!visita) {
    const err = new Error('No se encontró la internación');
    err.statusCode = 404;
    throw err;
  }
  if (!visitaYaEgresada(visita.FechaEgreso)) {
    const err = new Error('Esta internación no tiene egreso para anular');
    err.statusCode = 409;
    throw err;
  }

  const ultimo = await obtenerUltimoMovimientoVisita(num);
  const sector = String(ultimo?.ValorSector || visita.ValorSector || '').trim();
  const cama = codigoCama(
    ultimo?.ValorHabitacionCama || ultimo?.bedId || visita.ValorHabitacionCama,
    sector,
    visita.ValorHabitacionCama,
  );

  let sectorDescripcion = sector;
  if (sector) {
    try {
      const secRows = await executeQuery(
        `
          SELECT TOP 1 LTRIM(RTRIM(ISNULL(Descripcion, Valor))) AS Descripcion
          FROM dbo.imSectores
          WHERE LTRIM(RTRIM(Valor)) = LTRIM(RTRIM(@p0))
        `,
        [{ value: sector }],
      );
      sectorDescripcion = String(secRows?.[0]?.Descripcion || sector).trim() || sector;
    } catch (_) {
      /* catálogo opcional */
    }
  }

  const etiquetaUbicacion = cama
    ? sectorDescripcion
      ? `cama ${cama} (${sectorDescripcion})`
      : `cama ${cama}`
    : '';

  const ctx = {
    numeroVisita: num,
    idPaciente: Number(visita.IdPaciente) || 0,
    pacienteNombre: String(visita.PacienteNombre || 'el paciente').trim() || 'el paciente',
    cama,
    sector,
    sectorDescripcion,
    etiquetaUbicacion,
    camaEstado: cama ? 'inexistente' : 'sin_cama',
    estadoCamaDescripcion: '',
    ocupanteNombre: '',
    ultimo,
    fechaIngresoMov: clarionInt(ultimo?.FechaAdmision),
    // Momento del egreso: el del movimiento (es el que cerró la cama); si falta, el de la internación
    fechaEgreso: clarionInt(ultimo?.FechaEgreso) > 0 ? clarionInt(ultimo.FechaEgreso) : clarionInt(visita.FechaEgreso),
    horaEgreso: clarionInt(ultimo?.FechaEgreso) > 0 ? clarionInt(ultimo.HoraEgreso) : clarionInt(visita.HoraEgreso),
    diagnosticoVisita: String(visita.Diagnostico || '').trim(),
    diagnosticoEgreso: String(visita.DiagnosticoEgreso || '').trim(),
    conflictos: [],
    avisos: [],
  };

  const camaVisita = String(visita.ValorHabitacionCama || '').trim();
  const camaMov = String(ultimo?.ValorHabitacionCama || ultimo?.bedId || '').trim();
  if (camaVisita && camaMov && codigoCama(camaVisita, sector) !== codigoCama(camaMov, sector)) {
    ctx.avisos.push({
      codigo: 'desalineado',
      mensaje: `La internación y el último movimiento no coinciden en la cama. Se usará la del último movimiento (${etiquetaUbicacion || camaMov}).`,
    });
  }

  if (ctx.idPaciente > 0) {
    try {
      const otras = await executeQuery(
        `
          SELECT TOP 1 NumeroVisita
          FROM dbo.imVisita
          WHERE TRY_CAST(IDPACIENTE AS int) = @p0
            AND NumeroVisita <> @p1
            AND ${sqlClaseConCama('ClasePaciente')}
            AND (
              FECHAEGRESO IS NULL
              OR TRY_CAST(FECHAEGRESO AS int) IS NULL
              OR TRY_CAST(FECHAEGRESO AS int) = 0
            )
        `,
        [{ value: ctx.idPaciente }, { value: num }],
      );
      if (otras?.[0]) {
        ctx.avisos.push({
          codigo: 'otra_internacion',
          mensaje: `${ctx.pacienteNombre} ya tiene otra internación en curso. Si anulás este egreso, quedarán dos internaciones abiertas a la vez.`,
        });
      }
    } catch (_) {
      /* ClasePaciente puede no existir en algún tenant */
    }
  }

  try {
    const epi = await executeQuery(
      `SELECT COUNT(1) AS n FROM dbo.imHCEpicrisis WHERE IdVisita = @p0`,
      [{ value: num }],
    );
    if (Number(epi?.[0]?.n) > 0) {
      ctx.avisos.push({
        codigo: 'epicrisis',
        mensaje: 'Esta internación ya tiene epicrisis cargada. Al anular el egreso, esa epicrisis sigue en la historia.',
      });
    }
  } catch (_) {
    /* tabla opcional */
  }

  if (!cama || !sector) {
    ctx.camaEstado = 'sin_cama';
    return finalizarContextoRevertir(ctx);
  }

  const bedRows = await executeQuery(
    `
      SELECT TOP 1
        LTRIM(RTRIM(ISNULL(hc.ValorHabitacionCama, ''))) AS ValorHabitacionCama,
        LTRIM(RTRIM(ISNULL(hc.ValorEstadoCama, ''))) AS ValorEstadoCama,
        ISNULL(TRY_CAST(hc.NumeroVisita AS int), 0) AS NumeroVisita,
        LTRIM(RTRIM(ISNULL(ec.Descripcion, hc.ValorEstadoCama))) AS EstadoDescripcion
      FROM dbo.imHabitacionCamas hc
      LEFT JOIN dbo.imEstadoCama ec ON LTRIM(RTRIM(ec.Valor)) = LTRIM(RTRIM(hc.ValorEstadoCama))
      WHERE LTRIM(RTRIM(hc.ValorHabitacionCama)) = LTRIM(RTRIM(@p0))
        AND LTRIM(RTRIM(hc.ValorSector)) = LTRIM(RTRIM(@p1))
    `,
    [{ value: cama }, { value: sector }],
  );
  const bed = bedRows?.[0];
  if (!bed) {
    ctx.camaEstado = 'inexistente';
    return finalizarContextoRevertir(ctx);
  }

  const ocupante = Number(bed.NumeroVisita) || 0;
  const estado = String(bed.ValorEstadoCama || '').trim().toUpperCase();
  ctx.estadoCamaDescripcion = String(bed.EstadoDescripcion || estado).trim();

  if (ocupante === num) {
    ctx.camaEstado = 'propia';
    ctx.avisos.push({
      codigo: 'cama_propia',
      mensaje: `La ${etiquetaUbicacion} sigue figurando con ${ctx.pacienteNombre}. Se anula el egreso y se deja esa misma ubicación.`,
    });
    return finalizarContextoRevertir(ctx);
  }

  if (ocupante > 0) {
    ctx.camaEstado = 'ocupada';
    try {
      const occNom = await executeQuery(
        `
          SELECT TOP 1 LTRIM(RTRIM(ISNULL(p.ApellidoYNombre, ''))) AS Nombre
          FROM dbo.imVisita v
          LEFT JOIN dbo.imPacientes p ON p.IdPaciente = v.IDPACIENTE
          WHERE v.NumeroVisita = @p0
        `,
        [{ value: ocupante }],
      );
      ctx.ocupanteNombre = String(occNom?.[0]?.Nombre || '').trim();
    } catch (_) {
      ctx.ocupanteNombre = '';
    }
    const quienOcupa = ctx.ocupanteNombre ? ` Hoy está ${ctx.ocupanteNombre}.` : '';
    ctx.avisos.push({
      codigo: 'cama_ocupada',
      mensaje: `La ${etiquetaUbicacion} ya está ocupada.${quienOcupa} Si anulás el egreso, ${ctx.pacienteNombre} quedará sin cama; después podés asignarle ubicación en movimientos.`,
    });
    return finalizarContextoRevertir(ctx);
  }

  if (estado && estado !== 'U') {
    ctx.camaEstado = 'no_disponible';
    const detalle = ctx.estadoCamaDescripcion && ctx.estadoCamaDescripcion !== estado
      ? ` (${ctx.estadoCamaDescripcion})`
      : '';
    ctx.avisos.push({
      codigo: 'cama_no_disponible',
      mensaje: `La ${etiquetaUbicacion} no está libre${detalle}. Se anula el egreso y ${ctx.pacienteNombre} queda sin cama para asignarle ubicación en movimientos.`,
    });
    return finalizarContextoRevertir(ctx);
  }

  // Libre ahora, pero si otro paciente pasó por esa cama después del egreso, reabrir la
  // estadía original superpondría las dos historias.
  if (ctx.fechaEgreso > 0) {
    const usoPosterior = await executeQuery(
      `
        SELECT TOP 1
          m.NumeroVisita,
          LTRIM(RTRIM(ISNULL(p.ApellidoYNombre, ''))) AS Nombre
        FROM dbo.imVisitaMovimiento m
        LEFT JOIN dbo.imVisita v ON v.NumeroVisita = m.NumeroVisita
        LEFT JOIN dbo.imPacientes p ON p.IdPaciente = v.IDPACIENTE
        WHERE m.NumeroVisita <> @p0
          AND LTRIM(RTRIM(m.ValorHabitacionCama)) = LTRIM(RTRIM(@p1))
          AND LTRIM(RTRIM(m.ValorSector)) = LTRIM(RTRIM(@p2))
          AND (
            m.FechaAdmision > @p3
            OR (m.FechaAdmision = @p3 AND m.HoraAdmision >= @p4)
          )
        ORDER BY m.FechaAdmision, m.HoraAdmision
      `,
      [{ value: num }, { value: cama }, { value: sector }, { value: ctx.fechaEgreso }, { value: ctx.horaEgreso }],
    );
    if (usoPosterior?.[0]) {
      ctx.camaEstado = 'usada_despues';
      const quien = String(usoPosterior[0].Nombre || '').trim();
      ctx.avisos.push({
        codigo: 'cama_usada_despues',
        mensaje: `Después del egreso la ${etiquetaUbicacion} la ocupó otro paciente${quien ? ` (${quien})` : ''}. Se anula el egreso y ${ctx.pacienteNombre} queda sin cama para asignarle ubicación en movimientos; su estadía anterior en esa cama queda en el historial.`,
      });
      return finalizarContextoRevertir(ctx);
    }
  }

  ctx.camaEstado = 'libre';
  return finalizarContextoRevertir(ctx);
}

const ESTADOS_REVERTIR_SIN_CAMA = new Set(['sin_cama', 'inexistente', 'ocupada', 'no_disponible', 'usada_despues']);

function finalizarContextoRevertir(ctx) {
  ctx.puedeRevertir = ctx.conflictos.length === 0;
  ctx.mensaje = mensajeEstadoRevertir(ctx);
  return ctx;
}

function mensajeEstadoRevertir(ctx) {
  const quien = ctx.pacienteNombre;
  const donde = ctx.etiquetaUbicacion;
  if (!ctx.puedeRevertir && ctx.conflictos.length) {
    return ctx.conflictos.map((c) => c.mensaje).join('\n\n');
  }
  if (ESTADOS_REVERTIR_SIN_CAMA.has(ctx.camaEstado)) {
    return `Se va a anular el egreso de ${quien}. Quedará en internación sin cama; después podés asignarle ubicación en movimientos.`;
  }
  return `Se va a anular el egreso de ${quien}. Volverá a internación en la ${donde}.`;
}

async function consultarEstadoRevertirEgreso(numeroVisita) {
  const ctx = await resolverContextoRevertirEgreso(numeroVisita);
  return {
    pacienteNombre: ctx.pacienteNombre,
    cama: ctx.cama,
    sector: ctx.sector,
    sectorDescripcion: ctx.sectorDescripcion,
    etiquetaUbicacion: ctx.etiquetaUbicacion,
    camaEstado: ctx.camaEstado,
    puedeRevertir: ctx.puedeRevertir,
    mensaje: ctx.mensaje,
    conflictos: ctx.conflictos,
    avisos: ctx.avisos,
  };
}

/**
 * Revierte un egreso hospitalario (requiere INTERNACION.MOVIMIENTOS.GESTIONAR).
 * Si la cama anterior está libre, la restaura; si no existe o no está
 * disponible, deja al paciente en internación sin cama.
 */
async function revertirEgresoVisita(numeroVisita, opciones = {}) {
  const ctx = await resolverContextoRevertirEgreso(numeroVisita);
  if (!ctx.puedeRevertir) {
    const err = new Error(ctx.mensaje);
    err.statusCode = 409;
    throw err;
  }

  const num = ctx.numeroVisita;
  const { cama, sector, ultimo, fechaIngresoMov } = ctx;
  const reubicarEnCama = ctx.camaEstado === 'libre' || ctx.camaEstado === 'propia';
  const limpiarCama = !reubicarEnCama;

  const pool = await getRequestPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    if (reubicarEnCama && cama && sector) {
      const reqOcc = new sql.Request(tx);
      reqOcc.input('nv', sql.Int, num);
      reqOcc.input('cama', sql.VarChar(20), cama);
      reqOcc.input('sec', sql.VarChar(20), sector);
      reqOcc.input('fi', sql.Int, fechaIngresoMov);
      const occ = await reqOcc.query(`
        UPDATE dbo.imHabitacionCamas
        SET
          FechaIngreso = CASE WHEN @fi > 0 THEN @fi ELSE FechaIngreso END,
          FechaEgreso = 0,
          ValorEstadoCama = 'O',
          NumeroVisita = @nv,
          Observaciones = ''
        WHERE LTRIM(RTRIM(ValorHabitacionCama)) = LTRIM(RTRIM(@cama))
          AND LTRIM(RTRIM(ValorSector)) = LTRIM(RTRIM(@sec))
          AND (
            ISNULL(TRY_CAST(NumeroVisita AS int), 0) = 0
            OR TRY_CAST(NumeroVisita AS int) = @nv
          )
          AND (
            UPPER(LTRIM(RTRIM(ISNULL(ValorEstadoCama, 'U')))) = 'U'
            OR TRY_CAST(NumeroVisita AS int) = @nv
          )
      `);
      if (!occ?.rowsAffected?.[0]) {
        const err = new Error(
          `No se pudo volver a la ${ctx.etiquetaUbicacion}: en este momento ya no está libre.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }

    const codOp = Number(opciones.codOperador);
    const opTexto = Number.isFinite(codOp) && codOp > 0 ? String(codOp) : '';
    const ultimoTeniaCama = Boolean(
      ultimo && String(ultimo.ValorHabitacionCama || ultimo.bedId || '').trim(),
    );
    // Sin poder volver a la cama: la estadía en esa cama queda cerrada en el historial y se abre
    // un movimiento nuevo sin cama, que después completa "Asignar cama" (asignarPacienteACama).
    const conservarEstadiaAnterior = Boolean(
      ultimo && limpiarCama && ultimoTeniaCama && ctx.fechaEgreso > 0,
    );

    if (ultimo) {
      const reqMov = new sql.Request(tx);
      reqMov.input('nv', sql.Int, num);
      reqMov.input('fa', sql.Int, clarionInt(ultimo.FechaAdmision));
      reqMov.input('ha', sql.Int, clarionInt(ultimo.HoraAdmision));
      reqMov.input('limpiar', sql.Int, limpiarCama ? 1 : 0);
      reqMov.input('conservar', sql.Int, conservarEstadiaAnterior ? 1 : 0);
      reqMov.input('estado', sql.VarChar(5), reubicarEnCama ? 'O' : '');
      reqMov.input('op', sql.VarChar(20), opTexto);
      reqMov.input('diagEgreso', sql.VarChar(20), ctx.diagnosticoEgreso);
      reqMov.input('diagVisita', sql.VarChar(20), ctx.diagnosticoVisita);
      await reqMov.query(`
        UPDATE dbo.imVisitaMovimiento
        SET
          FechaEgreso = CASE WHEN @conservar = 1 THEN FechaEgreso ELSE 0 END,
          HoraEgreso = CASE WHEN @conservar = 1 THEN HoraEgreso ELSE 0 END,
          DisposicionEgreso = 0,
          -- El egreso pisa el diagnóstico del movimiento con el de egreso: se vuelve al de la internación
          Diagnostico = CASE
            WHEN LTRIM(RTRIM(@diagEgreso)) <> ''
              AND LTRIM(RTRIM(@diagVisita)) <> ''
              AND LTRIM(RTRIM(ISNULL(Diagnostico, ''))) = LTRIM(RTRIM(@diagEgreso))
            THEN @diagVisita
            ELSE Diagnostico
          END,
          ValorHabitacionCama = CASE WHEN @limpiar = 1 AND @conservar = 0 THEN '' ELSE ValorHabitacionCama END,
          ValorSector = CASE WHEN @limpiar = 1 AND @conservar = 0 THEN '' ELSE ValorSector END,
          EstadoCama = CASE
            WHEN @conservar = 1 THEN EstadoCama
            WHEN @limpiar = 1 THEN ''
            WHEN LTRIM(RTRIM(@estado)) = '' THEN EstadoCama
            ELSE @estado
          END,
          Operador = CASE
            WHEN LTRIM(RTRIM(@op)) = '' THEN Operador
            WHEN LTRIM(RTRIM(ISNULL(CAST(Operador AS varchar(40)), ''))) IN ('', '0')
            THEN @op
            ELSE Operador
          END
        WHERE NumeroVisita = @nv
          AND FechaAdmision = @fa
          AND HoraAdmision = @ha
      `);
    }

    if (conservarEstadiaAnterior) {
      const ahora = new Date();
      const dos = (n) => String(n).padStart(2, '0');
      const hoyYmd = `${ahora.getFullYear()}-${dos(ahora.getMonth() + 1)}-${dos(ahora.getDate())}`;
      const ahoraHms = `${dos(ahora.getHours())}:${dos(ahora.getMinutes())}:${dos(ahora.getSeconds())}`;
      const reqNuevo = new sql.Request(tx);
      reqNuevo.input('nv', sql.Int, num);
      reqNuevo.input('fa', sql.Int, clarionInt(ultimo.FechaAdmision));
      reqNuevo.input('ha', sql.Int, clarionInt(ultimo.HoraAdmision));
      reqNuevo.input('feg', sql.Int, ctx.fechaEgreso);
      reqNuevo.input('heg', sql.Int, Math.max(1, ctx.horaEgreso));
      reqNuevo.input('op', sql.VarChar(20), opTexto);
      reqNuevo.input('diagVisita', sql.VarChar(20), ctx.diagnosticoVisita);
      reqNuevo.input('fc', sql.Int, convertirFechaAClarion(hoyYmd));
      reqNuevo.input('hc', sql.Int, convertirHoraAClarion(ahoraHms));
      await reqNuevo.query(`
        DECLARE @h int = @heg;
        WHILE EXISTS (
          SELECT 1 FROM dbo.imVisitaMovimiento
          WHERE NumeroVisita = @nv AND FechaAdmision = @feg AND HoraAdmision = @h
        )
          SET @h = @h + 1;

        INSERT INTO dbo.imVisitaMovimiento (
          NumeroVisita, FechaAdmision, HoraAdmision,
          FechaEgreso, HoraEgreso,
          EstadoAmbulatorio, Diagnostico, Operador,
          FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
          ServicioHospital, TipoPaciente, DoctorAsistiendo, [Status]
        )
        SELECT
          NumeroVisita, @feg, @h,
          0, 0,
          EstadoAmbulatorio,
          CASE WHEN LTRIM(RTRIM(@diagVisita)) <> '' THEN @diagVisita ELSE Diagnostico END,
          CASE WHEN LTRIM(RTRIM(@op)) <> '' THEN @op ELSE Operador END,
          @fc, @hc, '', '', '',
          ServicioHospital, TipoPaciente, DoctorAsistiendo, 0
        FROM dbo.imVisitaMovimiento
        WHERE NumeroVisita = @nv
          AND FechaAdmision = @fa
          AND HoraAdmision = @ha
      `);
    }

    const reqVis = new sql.Request(tx);
    reqVis.input('nv', sql.Int, num);
    reqVis.input('reubicar', sql.Int, reubicarEnCama ? 1 : 0);
    reqVis.input('limpiar', sql.Int, limpiarCama ? 1 : 0);
    reqVis.input('cama', sql.VarChar(20), cama || '');
    reqVis.input('sec', sql.VarChar(20), sector || '');
    await reqVis.query(`
      UPDATE dbo.imVisita
      SET
        FechaEgreso = 0,
        HoraEgreso = 0,
        DisposicionEgreso = 0,
        DiagnosticoEgreso = '',
        OperadorEgreso = 0,
        ValorHabitacionCama = CASE
          WHEN @reubicar = 1 THEN @cama
          WHEN @limpiar = 1 THEN ''
          ELSE ValorHabitacionCama
        END,
        ValorSector = CASE
          WHEN @reubicar = 1 AND LTRIM(RTRIM(@sec)) <> '' THEN @sec
          WHEN @limpiar = 1 THEN ''
          ELSE ValorSector
        END
      WHERE NumeroVisita = @nv
    `);

    await tx.commit();
    const message = reubicarEnCama
      ? `Se anuló el egreso. ${ctx.pacienteNombre} volvió a la ${ctx.etiquetaUbicacion}.`
      : `Se anuló el egreso. ${ctx.pacienteNombre} quedó en internación sin cama; asignale ubicación en movimientos.`;
    return {
      success: true,
      message,
      data: {
        numeroVisita: num,
        cama: reubicarEnCama ? cama : '',
        sector: reubicarEnCama ? sector : '',
        sinCama: !reubicarEnCama,
        estadiaAnteriorConservada: conservarEstadiaAnterior,
      },
    };
  } catch (err) {
    try {
      await tx.rollback();
    } catch (_) {
      /* transacción ya abortada */
    }
    console.error('Error al revertir egreso:', err);
    throw err;
  }
}
/**
 * Mueve un paciente de una cama a otra, actualizando todos los registros necesarios
 * @param {number} numeroVisita - Número de visita del paciente
 * @param {Object} datos - Datos para el movimiento
 * @param {number} datos.FechaAdmision - Fecha de admisión (formato Clarion)
 * @param {number} datos.HoraAdmision - Hora de admisión (formato Clarion)
 * @param {number} datos.FechaEgreso - Fecha de egreso (formato Clarion)
 * @param {number} datos.HoraEgreso - Hora de egreso (formato Clarion)
 * @param {string} datos.EstadoAmbulatorio - Código del estado ambulatorio
 * @param {string} datos.Diagnostico - Código del diagnóstico
 * @param {string} datos.bedId - ID de la cama destino
 * @param {string} datos.ValorSector - Sector de la cama destino
 * @param {string} datos.Operador - Código del operador
 * @param {number} datos.FechaCarga - Fecha de carga (formato Clarion)
 * @param {number} datos.HoraCarga - Hora de carga (formato Clarion)
 * @returns {Promise<Object>} - Resultado de la operación
 */
async function moverPacienteACamaVacia(numeroVisita, datos) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) throw new Error('Número de visita inválido');

  const {
    FechaAdmision,
    HoraAdmision,
    FechaEgreso,
    HoraEgreso,
    EstadoAmbulatorio,
    Diagnostico,
    bedId,
    ValorSector,
    Operador,
    FechaCarga,
    HoraCarga,
  } = datos;

  if (!FechaAdmision || !HoraAdmision || !FechaEgreso || !HoraEgreso ||
      !bedId || !ValorSector || !Operador || !FechaCarga || !HoraCarga) {
    throw errorNegocio(
      'Faltan datos obligatorios para el movimiento de cama. Se requiere: FechaAdmision, HoraAdmision, FechaEgreso, HoraEgreso, bedId, ValorSector, Operador, FechaCarga, HoraCarga',
      400,
    );
  }

  let ultimoMovimiento = await asegurarMovimientoDeIngreso(num, {
    fecha: FechaEgreso,
    hora: HoraEgreso,
  });
  if (!ultimoMovimiento) {
    throw errorNegocio(
      `La visita ${num} no tiene movimiento de internación ni cama registrada. Asignale una cama antes de trasladarla.`,
    );
  }
  ultimoMovimiento = await asegurarTramoAbiertoParaTraslado(num, ultimoMovimiento);
  if (!ultimoMovimiento || visitaYaEgresada(ultimoMovimiento.FechaEgreso)) {
    throw errorNegocio(`La visita ${num} ya tiene egreso; no se puede trasladar`);
  }

  // El cierre del tramo nunca puede ser anterior a su propio ingreso.
  let fechaEgresoCierre = clarionInt(FechaEgreso);
  let horaEgresoCierre = clarionInt(HoraEgreso);
  if (
    clarionAntes(
      fechaEgresoCierre,
      horaEgresoCierre,
      ultimoMovimiento.FechaAdmision,
      ultimoMovimiento.HoraAdmision,
    )
  ) {
    throw errorNegocio(
      `La fecha/hora del traslado (${fechaEgresoCierre}/${horaEgresoCierre}) es anterior al ingreso del tramo actual; corregí la hora.`,
      400,
    );
  }

  const cabecera = await obtenerCabeceraVisita(num);
  if (!cabecera) {
    throw errorNegocio(`No se encontró información del paciente para la visita ${num}`, 404);
  }
  if (visitaYaEgresada(cabecera.FechaEgreso)) {
    throw errorNegocio(`La visita ${num} ya tiene egreso hospitalario; no se puede trasladar`);
  }

  const estadoEnviado = String(EstadoAmbulatorio || '').trim();
  const diagnosticoEnviado = String(Diagnostico || '').trim();
  const estadoAmbMovimiento =
    estadoEnviado ||
    String(ultimoMovimiento.EstadoAmbulatorio || '').trim() ||
    String(cabecera.EstadoAmbulatorio || '').trim() ||
    ' ';
  const diagnosticoMovimiento =
    diagnosticoEnviado ||
    String(ultimoMovimiento.Diagnostico || '').trim() ||
    String(cabecera.Diagnostico || '').trim() ||
    null;
  const servicioHospital =
    String(ultimoMovimiento.ServicioHospital || '').trim() ||
    String(cabecera.ServicioHospital || '').trim() ||
    null;

  const camaActualResult = await executeQuery(
    `
      SELECT ValorHabitacionCama, ValorSector
      FROM imHabitacionCamas
      WHERE NumeroVisita = @param0
    `,
    [{ value: num }],
  );
  if (!camaActualResult || camaActualResult.length === 0) {
    throw errorNegocio(
      `La visita ${num} no tiene cama ocupada en internación. Usá "Asignar cama" para ubicar al paciente.`,
    );
  }

  const sectorPreferido = String(ultimoMovimiento.ValorSector || '').trim();
  const camaPreferida = camaActualResult.find(
    (r) => String(r.ValorSector || '').trim() === sectorPreferido,
  );
  const camaOrigen = camaPreferida || camaActualResult[0];
  const camaActual = String(camaOrigen.ValorHabitacionCama || '').trim();
  const sectorActual = String(camaOrigen.ValorSector || '').trim();
  const sectorDestino = String(ValorSector || '').trim();
  const camaDestino = codigoCama(bedId, sectorDestino, bedId);

  const camaDestinoResult = await executeQuery(
    `
      SELECT c.ValorHabitacionCama, c.ValorSector, c.ValorEstadoCama, e.Descripcion as EstadoDescripcion
      FROM imHabitacionCamas c
      LEFT JOIN imEstadoCama e ON c.ValorEstadoCama = e.Valor
      WHERE c.ValorHabitacionCama = @param0 AND c.ValorSector = @param1
    `,
    [{ value: camaDestino }, { value: sectorDestino }],
  );

  if (!camaDestinoResult || camaDestinoResult.length === 0) {
    throw errorNegocio(`La cama destino ${camaDestino} en el sector ${sectorDestino} no existe`);
  }

  const estadoCama = camaDestinoResult[0].ValorEstadoCama;
  if (estadoCama !== 'U') {
    throw errorNegocio(
      `La cama destino ${camaDestino} en el sector ${sectorDestino} no está disponible. Estado actual: ${camaDestinoResult[0].EstadoDescripcion || estadoCama}`,
    );
  }


  const query = `
    BEGIN TRY
      BEGIN TRANSACTION;

      -- 1. Egreso de la cama origen (no pisar diagnóstico/estado del tramo cerrado)
      UPDATE imVisitaMovimiento
      SET
        FechaEgreso = @param0,
        HoraEgreso = @param1,
        Operador = @param4
      WHERE
        NumeroVisita = @param5 AND
        FechaAdmision = @param6 AND
        HoraAdmision = @param7;

      -- 2. Liberar cama origen (deja FechaEgreso del traslado)
      UPDATE imHabitacionCamas
      SET
        FechaIngreso = 0,
        FechaEgreso = @param0,
        ValorEstadoCama = 'U',
        NumeroVisita = 0,
        Observaciones = 'Traslado a cama ' + @param13
      WHERE NumeroVisita = @param5
         OR (
           ValorHabitacionCama = @param8
           AND ValorSector = @param15
         );

      -- 3. Alta en la cama destino
      IF NOT EXISTS (
        SELECT 1 FROM imVisitaMovimiento
        WHERE NumeroVisita = @param5 AND FechaAdmision = @param9 AND HoraAdmision = @param10
      )
      BEGIN
        INSERT INTO imVisitaMovimiento (
          NumeroVisita, FechaAdmision, HoraAdmision,
          FechaEgreso, HoraEgreso,
          EstadoAmbulatorio, Diagnostico, Operador,
          FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
          ServicioHospital, [Status]
        )
        VALUES (
          @param5, @param9, @param10,
          0, 0,
          @param2, @param3, @param4,
          @param11, @param12, @param14, @param13, 'O',
          @param16, 0
        );
      END
      ELSE
      BEGIN
        DECLARE @NuevaHoraAdmision int = @param10 + 1;
        INSERT INTO imVisitaMovimiento (
          NumeroVisita, FechaAdmision, HoraAdmision,
          FechaEgreso, HoraEgreso,
          EstadoAmbulatorio, Diagnostico, Operador,
          FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
          ServicioHospital, [Status]
        )
        VALUES (
          @param5, @param9, @NuevaHoraAdmision,
          0, 0,
          @param2, @param3, @param4,
          @param11, @param12, @param14, @param13, 'O',
          @param16, 0
        );
      END;

      -- 4. Ocupar cama destino
      UPDATE imHabitacionCamas
      SET
        FechaIngreso = @param9,
        FechaEgreso = 0,
        ValorEstadoCama = 'O',
        NumeroVisita = @param5,
        Observaciones = 'Traslado desde cama ' + @param8
      WHERE ValorHabitacionCama = @param13
        AND ValorSector = @param14;

      -- 5. Ubicación actual (internación sigue abierta; no pisar Operador de admisión)
      UPDATE imVisita
      SET
        FechaEgreso = 0,
        HoraEgreso = 0,
        ValorHabitacionCama = @param13,
        ValorSector = @param14,
        EstadoAmbulatorio = CASE
          WHEN @param17 = 1 THEN @param2 ELSE EstadoAmbulatorio
        END,
        Diagnostico = CASE
          WHEN @param18 = 1 THEN @param3 ELSE Diagnostico
        END
      WHERE NumeroVisita = @param5;

      COMMIT;
    END TRY
    BEGIN CATCH
      ROLLBACK;
      THROW;
    END CATCH;
  `;

  const params = [
    { value: fechaEgresoCierre },
    { value: horaEgresoCierre },
    { value: estadoAmbMovimiento },
    { value: diagnosticoMovimiento },
    { value: String(Operador) },
    { value: num },
    { value: ultimoMovimiento.FechaAdmision },
    { value: ultimoMovimiento.HoraAdmision },
    { value: camaActual },
    { value: FechaAdmision },
    { value: HoraAdmision },
    { value: FechaCarga },
    { value: HoraCarga },
    { value: camaDestino },
    { value: sectorDestino },
    { value: sectorActual },
    { value: servicioHospital },
    { value: estadoEnviado ? 1 : 0 },
    { value: diagnosticoEnviado ? 1 : 0 },
  ];

  try {
    await executeQuery(query, params);

    const nuevoMovimiento = await obtenerUltimoMovimientoVisita(num);
    invalidarConteoInternadosSinCama();

    return {
      success: true,
      message: 'Paciente trasladado exitosamente a la nueva cama',
      data: {
        numeroVisita: num,
        camaAnterior: camaActual,
        camaNueva: camaDestino,
        movimiento: nuevoMovimiento,
      },
    };
  } catch (err) {
    console.error('Error en la transacción de traslado:', err);
    throw new Error(`Error al trasladar al paciente: ${err.message}`);
  }
}
/**
 * Intercambia las camas entre dos pacientes
 * @param {number} numeroVisita1 - Número de visita del primer paciente
 * @param {number} numeroVisita2 - Número de visita del segundo paciente
 * @param {Object} datos - Datos para el intercambio
 * @param {number} datos.FechaEgreso - Fecha de egreso (formato Clarion)
 * @param {number} datos.HoraEgreso - Hora de egreso (formato Clarion)
 * @param {number} datos.FechaAdmision - Fecha de admisión (formato Clarion)
 * @param {number} datos.HoraAdmision - Hora de admisión (formato Clarion)
 * @param {string} datos.EstadoAmbulatorio - Código del estado ambulatorio
 * @param {string} datos.Diagnostico - Código del diagnóstico
 * @param {string} datos.Operador - Código del operador
 * @param {number} datos.FechaCarga - Fecha de carga (formato Clarion)
 * @param {number} datos.HoraCarga - Hora de carga (formato Clarion)
 * @returns {Promise<Object>} - Resultado de la operación
 */
async function intercambiarCamasPacientes(numeroVisita1, numeroVisita2, datos) {
  const num1 = parseInt(numeroVisita1, 10);
  const num2 = parseInt(numeroVisita2, 10);
  
  if (isNaN(num1) || isNaN(num2)) {
    throw new Error('Números de visita inválidos');
  }
  
  if (num1 === num2) {
    throw new Error('No se puede intercambiar un paciente consigo mismo');
  }

  // Validar datos requeridos
  const { 
    FechaEgreso, 
    HoraEgreso, 
    FechaAdmision, 
    HoraAdmision, 
    EstadoAmbulatorio, 
    Diagnostico, 
    Operador,
    FechaCarga,
    HoraCarga 
  } = datos;

  if (!FechaEgreso || !HoraEgreso || !FechaAdmision || !HoraAdmision || 
      !Operador || !FechaCarga || !HoraCarga) {
    throw new Error('Faltan datos obligatorios para el intercambio de camas');
  }

  // Obtener información del último movimiento para ambos pacientes
  let ultimoMovimiento1 = await obtenerUltimoMovimientoVisita(num1);
  let ultimoMovimiento2 = await obtenerUltimoMovimientoVisita(num2);

  if (!ultimoMovimiento1 || !ultimoMovimiento2) {
    throw new Error(`No se encontró el último movimiento para alguna de las visitas`);
  }
  try {
    ultimoMovimiento1 = await asegurarTramoAbiertoParaTraslado(num1, ultimoMovimiento1);
    ultimoMovimiento2 = await asegurarTramoAbiertoParaTraslado(num2, ultimoMovimiento2);
  } catch (err) {
    throw new Error(err.message || 'No se puede intercambiar: alguna de las visitas ya tiene egreso');
  }
  if (
    !ultimoMovimiento1 ||
    !ultimoMovimiento2 ||
    visitaYaEgresada(ultimoMovimiento1.FechaEgreso) ||
    visitaYaEgresada(ultimoMovimiento2.FechaEgreso)
  ) {
    throw new Error('No se puede intercambiar: alguna de las visitas ya tiene egreso');
  }

  const cab1 = await obtenerCabeceraVisita(num1);
  const cab2 = await obtenerCabeceraVisita(num2);
  if (!cab1 || !cab2) {
    throw new Error('No se encontró una de las visitas');
  }
  if (visitaYaEgresada(cab1.FechaEgreso) || visitaYaEgresada(cab2.FechaEgreso)) {
    throw new Error('No se puede intercambiar: alguna de las visitas ya tiene egreso hospitalario');
  }

  const estado1 =
    String(ultimoMovimiento1.EstadoAmbulatorio || '').trim() ||
    String(cab1.EstadoAmbulatorio || '').trim() ||
    ' ';
  const estado2 =
    String(ultimoMovimiento2.EstadoAmbulatorio || '').trim() ||
    String(cab2.EstadoAmbulatorio || '').trim() ||
    ' ';
  const diagnostico1 =
    String(ultimoMovimiento1.Diagnostico || '').trim() ||
    String(cab1.Diagnostico || '').trim() ||
    null;
  const diagnostico2 =
    String(ultimoMovimiento2.Diagnostico || '').trim() ||
    String(cab2.Diagnostico || '').trim() ||
    null;
  const servicio1 =
    String(ultimoMovimiento1.ServicioHospital || '').trim() ||
    String(cab1.ServicioHospital || '').trim() ||
    null;
  const servicio2 =
    String(ultimoMovimiento2.ServicioHospital || '').trim() ||
    String(cab2.ServicioHospital || '').trim() ||
    null;

  const camasQuery = `
    SELECT v.NumeroVisita, hc.ValorHabitacionCama, hc.ValorSector, v.IDPaciente
    FROM imHabitacionCamas hc
    JOIN imVisita v ON hc.NumeroVisita = v.NumeroVisita
    WHERE v.NumeroVisita IN (@param0, @param1)
  `;
  
  const camasResult = await executeQuery(camasQuery, [
    { value: num1 },
    { value: num2 }
  ]);
  
  if (!camasResult || camasResult.length !== 2) {
    throw new Error(`No se encontraron las camas para ambos pacientes`);
  }
  
  const paciente1 = camasResult.find(c => parseInt(c.NumeroVisita) === num1);
  const paciente2 = camasResult.find(c => parseInt(c.NumeroVisita) === num2);
  
  if (!paciente1 || !paciente2) {
    throw new Error('No se pudo identificar correctamente a los pacientes');
  }
  
  const cama1 = paciente1.ValorHabitacionCama;
  const sector1 = paciente1.ValorSector;
  const cama2 = paciente2.ValorHabitacionCama;
  const sector2 = paciente2.ValorSector;
  
  const query = `
    BEGIN TRY
      BEGIN TRANSACTION;

      UPDATE imVisitaMovimiento
      SET FechaEgreso = @param0, HoraEgreso = @param1, Operador = @param4
      WHERE NumeroVisita = @param5 AND FechaAdmision = @param6 AND HoraAdmision = @param7;

      UPDATE imVisitaMovimiento
      SET FechaEgreso = @param0, HoraEgreso = @param1, Operador = @param4
      WHERE NumeroVisita = @param8 AND FechaAdmision = @param9 AND HoraAdmision = @param10;

      UPDATE imHabitacionCamas
      SET NumeroVisita = 0, ValorEstadoCama = 'M'
      WHERE NumeroVisita IN (@param5, @param8)
         OR (ValorHabitacionCama = @param11 AND ValorSector = @param17)
         OR (ValorHabitacionCama = @param12 AND ValorSector = @param18);

      INSERT INTO imVisitaMovimiento (
        NumeroVisita, FechaAdmision, HoraAdmision,
        FechaEgreso, HoraEgreso,
        EstadoAmbulatorio, Diagnostico, Operador,
        FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
        ServicioHospital, [Status]
      )
      VALUES (
        @param5, @param13, @param14,
        0, 0,
        @param2, @param3, @param4,
        @param15, @param16, @param18, @param12, 'O',
        @param19, 0
      );

      INSERT INTO imVisitaMovimiento (
        NumeroVisita, FechaAdmision, HoraAdmision,
        FechaEgreso, HoraEgreso,
        EstadoAmbulatorio, Diagnostico, Operador,
        FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
        ServicioHospital, [Status]
      )
      VALUES (
        @param8, @param13, @param14,
        0, 0,
        @param20, @param21, @param4,
        @param15, @param16, @param17, @param11, 'O',
        @param22, 0
      );

      UPDATE imHabitacionCamas
      SET
        FechaIngreso = @param13,
        FechaEgreso = 0,
        ValorEstadoCama = 'O',
        NumeroVisita = @param8,
        Observaciones = 'Intercambio desde cama ' + @param12
      WHERE ValorHabitacionCama = @param11 AND ValorSector = @param17;

      UPDATE imHabitacionCamas
      SET
        FechaIngreso = @param13,
        FechaEgreso = 0,
        ValorEstadoCama = 'O',
        NumeroVisita = @param5,
        Observaciones = 'Intercambio desde cama ' + @param11
      WHERE ValorHabitacionCama = @param12 AND ValorSector = @param18;

      UPDATE imVisita
      SET
        FechaEgreso = 0,
        HoraEgreso = 0,
        ValorHabitacionCama = @param12,
        ValorSector = @param18
      WHERE NumeroVisita = @param5;

      UPDATE imVisita
      SET
        FechaEgreso = 0,
        HoraEgreso = 0,
        ValorHabitacionCama = @param11,
        ValorSector = @param17
      WHERE NumeroVisita = @param8;

      COMMIT;
    END TRY
    BEGIN CATCH
      ROLLBACK;
      THROW;
    END CATCH;
  `;

  const params = [
    { value: FechaEgreso },
    { value: HoraEgreso },
    { value: estado1 },
    { value: diagnostico1 },
    { value: String(Operador) },
    { value: num1 },
    { value: ultimoMovimiento1.FechaAdmision },
    { value: ultimoMovimiento1.HoraAdmision },
    { value: num2 },
    { value: ultimoMovimiento2.FechaAdmision },
    { value: ultimoMovimiento2.HoraAdmision },
    { value: cama1 },
    { value: cama2 },
    { value: FechaAdmision },
    { value: HoraAdmision },
    { value: FechaCarga },
    { value: HoraCarga },
    { value: sector1 },
    { value: sector2 },
    { value: servicio1 },
    { value: estado2 },
    { value: diagnostico2 },
    { value: servicio2 },
  ];

  try {
    await executeQuery(query, params);
    
    // Obtener los nuevos movimientos para confirmar
    const nuevoMovimiento1 = await obtenerUltimoMovimientoVisita(num1);
    const nuevoMovimiento2 = await obtenerUltimoMovimientoVisita(num2);
    invalidarConteoInternadosSinCama();

    return {
      success: true,
      message: 'Intercambio de camas realizado exitosamente',
      data: {
        paciente1: {
          numeroVisita: num1,
          camaAnterior: cama1,
          camaNueva: cama2,
          movimiento: nuevoMovimiento1
        },
        paciente2: {
          numeroVisita: num2,
          camaAnterior: cama2,
          camaNueva: cama1,
          movimiento: nuevoMovimiento2
        }
      }
    };
  } catch (err) {
    console.error('Error en la transacción de intercambio de camas:', err);
    throw new Error(`Error al intercambiar las camas: ${err.message}`);
  }
}

/**
 * Actividad reciente del dashboard: 1 último ingreso + 1 último egreso + 1 último traslado.
 * - Ingreso: primer movimiento de la visita (independiente de traslados posteriores)
 * - Egreso: último segmento cerrado (FechaEgreso > 0)
 * - Traslado: cualquier pase posterior al primero (RnAsc > 1)
 * @param {number} limite - Máximo de filas (default 3 = una por tipo)
 * @returns {Promise<Array>}
 */
async function obtenerMovimientosRecientes(limite = 3) {
  const tope = Math.min(Math.max(parseInt(limite, 10) || 3, 1), 50);
  const clarionHoy = fechaClarionHoyArgentina() || convertirFechaAClarion(new Date()) || 1;
  const clarionDesde = Math.max(1, clarionHoy - 90);
  // +1 tolera Clarion grabado con reloj UTC (después de ~21:00 ART “mañana”).
  const clarionHasta = clarionHoy + 1;

  const sql = `
    WITH VisitasRecientes AS (
      SELECT DISTINCT vm.NumeroVisita
      FROM dbo.imVisitaMovimiento vm
      WHERE TRY_CAST(vm.FechaAdmision AS int) BETWEEN 1 AND ${CLARION_FECHA_MAX}
        AND (
          TRY_CAST(vm.FechaAdmision AS int) BETWEEN @p1 AND @p2
          OR TRY_CAST(ISNULL(vm.FechaEgreso, 0) AS int) BETWEEN @p1 AND @p2
        )
    ),
    Base AS (
      SELECT
        vm.NumeroVisita,
        vm.FechaAdmision,
        vm.HoraAdmision,
        vm.FechaEgreso,
        vm.HoraEgreso,
        vm.ValorHabitacionCama,
        vm.ValorSector,
        vm.EstadoCama,
        v.IDPaciente,
        p.ApellidoyNombre,
        p.NumeroDocumento,
        s.Descripcion AS SectorDescripcion,
        ROW_NUMBER() OVER (
          PARTITION BY vm.NumeroVisita
          ORDER BY vm.FechaAdmision ASC, vm.HoraAdmision ASC
        ) AS RnAsc,
        ROW_NUMBER() OVER (
          PARTITION BY vm.NumeroVisita
          ORDER BY vm.FechaAdmision DESC, vm.HoraAdmision DESC
        ) AS RnDesc
      FROM dbo.imVisitaMovimiento vm
      INNER JOIN VisitasRecientes vr ON vr.NumeroVisita = vm.NumeroVisita
      INNER JOIN dbo.imVisita v ON vm.NumeroVisita = v.NumeroVisita
      INNER JOIN dbo.imPacientes p ON v.IDPaciente = p.IDPaciente
      LEFT JOIN dbo.imSectores s ON vm.ValorSector = s.Valor
      WHERE TRY_CAST(vm.FechaAdmision AS int) BETWEEN 1 AND ${CLARION_FECHA_MAX}
    ),
    Eventos AS (
      -- Último ingreso = primer segmento de la visita más reciente
      SELECT
        NumeroVisita,
        FechaAdmision,
        HoraAdmision,
        FechaEgreso,
        HoraEgreso,
        ValorHabitacionCama,
        ValorSector,
        EstadoCama,
        IDPaciente,
        ApellidoyNombre,
        NumeroDocumento,
        SectorDescripcion,
        CAST('Ingreso' AS varchar(40)) AS TipoMovimiento,
        TRY_CAST(FechaAdmision AS int) AS FechaEvento,
        ISNULL(TRY_CAST(HoraAdmision AS int), 0) AS HoraEvento
      FROM Base
      WHERE RnAsc = 1

      UNION ALL

      -- Último egreso = segmento vigente cerrado
      SELECT
        NumeroVisita,
        FechaAdmision,
        HoraAdmision,
        FechaEgreso,
        HoraEgreso,
        ValorHabitacionCama,
        ValorSector,
        EstadoCama,
        IDPaciente,
        ApellidoyNombre,
        NumeroDocumento,
        SectorDescripcion,
        CAST('Egreso' AS varchar(40)) AS TipoMovimiento,
        TRY_CAST(FechaEgreso AS int) AS FechaEvento,
        ISNULL(TRY_CAST(HoraEgreso AS int), 0) AS HoraEvento
      FROM Base
      WHERE RnDesc = 1
        AND ISNULL(TRY_CAST(FechaEgreso AS int), 0) > 0

      UNION ALL

      -- Último traslado = pase posterior al ingreso
      SELECT
        NumeroVisita,
        FechaAdmision,
        HoraAdmision,
        FechaEgreso,
        HoraEgreso,
        ValorHabitacionCama,
        ValorSector,
        EstadoCama,
        IDPaciente,
        ApellidoyNombre,
        NumeroDocumento,
        SectorDescripcion,
        CAST('Movimiento de cama' AS varchar(40)) AS TipoMovimiento,
        TRY_CAST(FechaAdmision AS int) AS FechaEvento,
        ISNULL(TRY_CAST(HoraAdmision AS int), 0) AS HoraEvento
      FROM Base
      WHERE RnAsc > 1
    ),
    PorTipo AS (
      SELECT
        *,
        ROW_NUMBER() OVER (
          PARTITION BY TipoMovimiento
          ORDER BY FechaEvento DESC, HoraEvento DESC, NumeroVisita DESC
        ) AS RnTipo
      FROM Eventos
      WHERE FechaEvento IS NOT NULL
        AND FechaEvento BETWEEN @p1 AND @p2
    )
    SELECT TOP (@p0)
      NumeroVisita,
      FechaAdmision,
      HoraAdmision,
      FechaEgreso,
      HoraEgreso,
      ValorHabitacionCama,
      ValorSector,
      EstadoCama,
      IDPaciente,
      ApellidoyNombre,
      NumeroDocumento,
      SectorDescripcion,
      TipoMovimiento,
      FechaEvento,
      HoraEvento
    FROM PorTipo
    WHERE RnTipo = 1
    ORDER BY
      CASE TipoMovimiento
        WHEN 'Ingreso' THEN 1
        WHEN 'Egreso' THEN 2
        ELSE 3
      END,
      FechaEvento DESC,
      HoraEvento DESC,
      NumeroVisita DESC
  `;

  try {
    const result = normalizarFilas(
      await executeQuery(sql, [
        { value: tope },
        { value: clarionDesde },
        { value: clarionHasta },
      ]),
    );

    const clampIso = (clarion) => {
      const n = Number(clarion) || 0;
      if (n <= 0) return null;
      return clarionAIsoCalendario(Math.min(n, clarionHoy));
    };

    const resultadoFinal = [];
    for (const row of result) {
      const fechaEventoN = Number(row.FechaEvento) || 0;
      // Basura real (más de un día adelante): descartar.
      if (fechaEventoN > clarionHasta) {
        console.warn(
          `Registro saltado por fecha de evento futura: ${row.ApellidoyNombre} - ${clarionAIsoCalendario(fechaEventoN)}`,
        );
        continue;
      }

      const admN = Number(row.FechaAdmision) || 0;
      const egrN = Number(row.FechaEgreso) || 0;
      resultadoFinal.push({
        ...row,
        // Clarion de display clampeado a hoy AR (evita “mañana” por UTC al grabar).
        FechaAdmision: admN > 0 ? Math.min(admN, clarionHoy) : row.FechaAdmision,
        FechaEgreso: egrN > 0 ? Math.min(egrN, clarionHoy) : row.FechaEgreso,
        FechaEvento: Math.min(fechaEventoN, clarionHoy) || row.FechaEvento,
        FechaAdmisionFormateada: clampIso(row.FechaAdmision),
        FechaEgresoFormateada: clampIso(row.FechaEgreso),
        FechaEventoFormateada: clampIso(row.FechaEvento),
        HoraAdmisionFormateada: convertirHoraClarionAString(row.HoraAdmision),
        HoraEgresoFormateada:
          row.HoraEgreso && Number(row.HoraEgreso) > 0
            ? convertirHoraClarionAString(row.HoraEgreso)
            : null,
        HoraEventoFormateada:
          row.TipoMovimiento === 'Egreso'
            ? row.HoraEgreso && Number(row.HoraEgreso) > 0
              ? convertirHoraClarionAString(row.HoraEgreso)
              : null
            : convertirHoraClarionAString(row.HoraAdmision),
      });
    }

    return resultadoFinal;
  } catch (error) {
    console.error('Error al obtener movimientos recientes:', error);
    throw new Error('Error al obtener los movimientos recientes de internación');
  }
}


/**
 * Pacientes con clase que requiere cama (I = Internado, H = Hospital de día) vigentes
 * sin cama asignada en imHabitacionCamas.
 * @param {string} [termino] - Nombre, documento o número de visita
 */
async function obtenerPacientesInternadosSinCama(termino = '') {
  const term = typeof termino === 'string' ? termino.trim() : '';
  const params = [];
  let filtroBusqueda = '';

  if (term) {
    const like = `%${term}%`;
    filtroBusqueda = `
      AND (
        p.ApellidoYNombre LIKE @p0
        OR CAST(p.NumeroDocumento AS varchar(40)) LIKE @p1
        OR CAST(v.NumeroVisita AS varchar(20)) LIKE @p2
        OR CAST(ISNULL(p.NumeroHC, '') AS varchar(40)) LIKE @p3
      )
    `;
    params.push({ value: like }, { value: like }, { value: like }, { value: like });
  }

  const sql = `
    SELECT TOP 50
      v.NumeroVisita AS numeroVisita,
      v.IDPaciente AS idPaciente,
      LTRIM(RTRIM(ISNULL(p.ApellidoYNombre, ''))) AS apellidoYNombre,
      LTRIM(RTRIM(ISNULL(CAST(p.NumeroDocumento AS varchar(40)), ''))) AS numeroDocumento,
      LTRIM(RTRIM(ISNULL(CAST(p.NumeroHC AS varchar(40)), ''))) AS numeroHC,
      LTRIM(RTRIM(ISNULL(p.Sexo, ''))) AS sexo,
      CONVERT(varchar(10), v.FECHAADMISIONS, 23) AS fechaAdmision,
      CONVERT(varchar(5), v.FECHAADMISIONS, 108) AS horaAdmision,
      LTRIM(RTRIM(ISNULL(v.VALORSECTOR, ''))) AS valorSector,
      LTRIM(RTRIM(ISNULL(v.Diagnostico, ''))) AS diagnostico,
      LTRIM(RTRIM(ISNULL(d.Descripcion, ''))) AS diagnosticoDescripcion
    FROM dbo.imVisita v
    INNER JOIN dbo.imPacientes p ON p.IDPaciente = v.IDPaciente
    LEFT JOIN dbo.imDiagnosticos d
      ON LTRIM(RTRIM(ISNULL(v.Diagnostico, ''))) = LTRIM(RTRIM(ISNULL(d.CodigoOMS, '')))
    WHERE ${sqlClaseConCama('v.ClasePaciente')}
      AND (
        v.FECHAEGRESO IS NULL
        OR TRY_CAST(v.FECHAEGRESO AS int) IS NULL
        OR TRY_CAST(v.FECHAEGRESO AS int) = 0
      )
      AND NOT EXISTS (
        SELECT 1
        FROM dbo.imHabitacionCamas hc
        WHERE hc.NumeroVisita = v.NumeroVisita
          AND ISNULL(hc.NumeroVisita, 0) <> 0
      )
      ${filtroBusqueda}
    ORDER BY v.FECHAADMISIONS DESC, v.NumeroVisita DESC
  `;

  return await executeQuery(sql, params);
}

/**
 * Cantidad de visitas vigentes con clase que requiere cama (I / H) sin cama.
 * Usa CTE de visitas ocupadas (una pasada sobre imHabitacionCamas) en lugar de
 * NOT EXISTS correlacionado por fila de imVisita — suele ser más barato en tenants grandes.
 */
async function contarPacientesInternadosSinCama() {
  const cacheKey = `${tenantCacheKey()}|total`;
  if (conteoSinCamaCache.ttlMs > 0) {
    const hit = conteoSinCamaCache.get(cacheKey);
    if (hit !== undefined) return hit;
  }

  const sql = `
    WITH visitas_con_cama AS (
      SELECT DISTINCT hc.NumeroVisita
      FROM dbo.imHabitacionCamas hc
      WHERE ISNULL(hc.NumeroVisita, 0) <> 0
    )
    SELECT COUNT(1) AS total
    FROM dbo.imVisita v
    WHERE ${sqlClaseConCama('v.ClasePaciente')}
      AND ISNULL(TRY_CAST(v.FECHAEGRESO AS int), 0) = 0
      AND NOT EXISTS (
        SELECT 1
        FROM visitas_con_cama vc
        WHERE vc.NumeroVisita = v.NumeroVisita
      )
  `;
  const total = await conteoSinCamaCache.getOrLoad(cacheKey, async () => {
    const rows = await executeQuery(sql, []);
    const n = Number(rows?.[0]?.total ?? 0);
    return Number.isFinite(n) ? n : 0;
  });
  return total;
}

/**
 * Asigna por primera vez una cama libre a un internado sin ubicación.
 * Tablas: imVisitaMovimiento (insert), imHabitacionCamas (ocupar), imVisita (actualizar).
 */
async function asignarPacienteACama(numeroVisita, datos) {
  const num = parseInt(numeroVisita, 10);
  if (isNaN(num)) throw new Error('Número de visita inválido');

  const {
    FechaAdmision,
    HoraAdmision,
    ClasePaciente,
    EstadoAmbulatorio,
    Diagnostico,
    bedId,
    ValorSector,
    Operador,
    FechaCarga,
    HoraCarga,
  } = datos;

  const clasePaciente = String(ClasePaciente || '').trim();
  if (!FechaAdmision || !HoraAdmision || !clasePaciente || !bedId || !ValorSector || !Operador || !FechaCarga || !HoraCarga) {
    throw new Error('Faltan datos obligatorios para asignar la cama (incluye ClasePaciente)');
  }

  const visitaRows = await executeQuery(
    `
      SELECT
        IDPaciente,
        ClasePaciente,
        LTRIM(RTRIM(ISNULL(EstadoAmbulatorio, ''))) AS EstadoAmbulatorio,
        LTRIM(RTRIM(ISNULL(ServicioHospital, ''))) AS ServicioHospital,
        LTRIM(RTRIM(ISNULL(Diagnostico, ''))) AS Diagnostico,
        FECHAEGRESO,
        LTRIM(RTRIM(ISNULL(VALORHABITACIONCAMA, ''))) AS ValorHabitacionCama
      FROM dbo.imVisita
      WHERE NumeroVisita = @p0
    `,
    [{ value: num }],
  );

  if (!visitaRows?.length) {
    throw new Error(`No se encontró la visita ${num}`);
  }

  const visita = visitaRows[0];
  const fechaEgreso = Number(visita.FECHAEGRESO) || 0;
  if (fechaEgreso > 0) {
    throw new Error('La visita ya tiene egreso registrado');
  }

  const camaOcupada = await executeQuery(
    `
      SELECT TOP 1 ValorHabitacionCama, ValorSector
      FROM dbo.imHabitacionCamas
      WHERE NumeroVisita = @p0 AND ISNULL(NumeroVisita, 0) <> 0
    `,
    [{ value: num }],
  );
  if (camaOcupada?.length) {
    throw new Error(
      `La visita ya tiene cama asignada (${camaOcupada[0].ValorSector}-${camaOcupada[0].ValorHabitacionCama})`,
    );
  }

  const camaDestinoCodigo = codigoCama(bedId, ValorSector, bedId);

  const camaDestinoResult = await executeQuery(
    `
      SELECT c.ValorHabitacionCama, c.ValorSector, c.ValorEstadoCama, e.Descripcion AS EstadoDescripcion
      FROM dbo.imHabitacionCamas c
      LEFT JOIN dbo.imEstadoCama e ON c.ValorEstadoCama = e.Valor
      WHERE c.ValorHabitacionCama = @p0 AND c.ValorSector = @p1
    `,
    [{ value: camaDestinoCodigo }, { value: ValorSector }],
  );

  if (!camaDestinoResult?.length) {
    throw new Error(`La cama ${camaDestinoCodigo} en el sector ${ValorSector} no existe`);
  }
  if (camaDestinoResult[0].ValorEstadoCama !== 'U') {
    throw new Error(
      `La cama no está disponible. Estado: ${camaDestinoResult[0].EstadoDescripcion || camaDestinoResult[0].ValorEstadoCama}`,
    );
  }

  const estadoAmbMovimiento =
    String(EstadoAmbulatorio || '').trim() ||
    String(visita.EstadoAmbulatorio || '').trim() ||
    ' ';
  const servicioHospital = String(visita.ServicioHospital || '').trim() || null;

  // Si ya hay un pase abierto sin cama (p.ej. egreso anulado), actualizarlo en lugar de insertar otro.
  const abiertoSinCama = await executeQuery(
    `
      SELECT TOP 1
        FechaAdmision,
        HoraAdmision
      FROM dbo.imVisitaMovimiento
      WHERE NumeroVisita = @p0
        AND ISNULL(TRY_CAST(FechaEgreso AS int), 0) = 0
        AND LTRIM(RTRIM(ISNULL(ValorHabitacionCama, ''))) = ''
      ORDER BY FechaAdmision DESC, HoraAdmision DESC
    `,
    [{ value: num }],
  );

  const query = abiertoSinCama?.length
    ? `
    BEGIN TRY
      BEGIN TRANSACTION;

      UPDATE dbo.imVisitaMovimiento
      SET
        FechaAdmision = @param1,
        HoraAdmision = @param2,
        FechaEgreso = 0,
        HoraEgreso = 0,
        EstadoAmbulatorio = @param3,
        Diagnostico = CASE
          WHEN @param4 IS NULL OR LTRIM(RTRIM(@param4)) = '' THEN Diagnostico
          ELSE @param4
        END,
        Operador = @param5,
        FechaCarga = @param6,
        HoraCarga = @param7,
        ValorSector = @param8,
        ValorHabitacionCama = @param9,
        EstadoCama = 'O',
        ServicioHospital = @param11
      WHERE NumeroVisita = @param0
        AND FechaAdmision = @param12
        AND HoraAdmision = @param13;

      UPDATE dbo.imHabitacionCamas
      SET
        FechaIngreso = @param1,
        FechaEgreso = 0,
        ValorEstadoCama = 'O',
        NumeroVisita = @param0,
        Observaciones = 'Asignación inicial de cama'
      WHERE ValorHabitacionCama = @param9 AND ValorSector = @param8;

      UPDATE dbo.imVisita
      SET
        ValorHabitacionCama = @param9,
        ValorSector = @param8,
        ClasePaciente = @param10,
        Diagnostico = CASE
          WHEN @param4 IS NULL OR LTRIM(RTRIM(@param4)) = '' THEN Diagnostico
          ELSE @param4
        END
      WHERE NumeroVisita = @param0;

      COMMIT;
    END TRY
    BEGIN CATCH
      ROLLBACK;
      THROW;
    END CATCH;
  `
    : `
    BEGIN TRY
      BEGIN TRANSACTION;

      IF NOT EXISTS (
        SELECT 1 FROM dbo.imVisitaMovimiento
        WHERE NumeroVisita = @param0 AND FechaAdmision = @param1 AND HoraAdmision = @param2
      )
      BEGIN
        INSERT INTO dbo.imVisitaMovimiento (
          NumeroVisita, FechaAdmision, HoraAdmision,
          FechaEgreso, HoraEgreso,
          EstadoAmbulatorio, Diagnostico, Operador,
          FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
          ServicioHospital, [Status]
        )
        VALUES (
          @param0, @param1, @param2,
          0, 0,
          @param3, @param4, @param5,
          @param6, @param7, @param8, @param9, 'O',
          @param11, 0
        );
      END
      ELSE
      BEGIN
        DECLARE @HoraAdj int = @param2 + 1;
        INSERT INTO dbo.imVisitaMovimiento (
          NumeroVisita, FechaAdmision, HoraAdmision,
          FechaEgreso, HoraEgreso,
          EstadoAmbulatorio, Diagnostico, Operador,
          FechaCarga, HoraCarga, ValorSector, ValorHabitacionCama, EstadoCama,
          ServicioHospital, [Status]
        )
        VALUES (
          @param0, @param1, @HoraAdj,
          0, 0,
          @param3, @param4, @param5,
          @param6, @param7, @param8, @param9, 'O',
          @param11, 0
        );
      END;

      UPDATE dbo.imHabitacionCamas
      SET
        FechaIngreso = @param1,
        FechaEgreso = 0,
        ValorEstadoCama = 'O',
        NumeroVisita = @param0,
        Observaciones = 'Asignación inicial de cama'
      WHERE ValorHabitacionCama = @param9 AND ValorSector = @param8;

      UPDATE dbo.imVisita
      SET
        ValorHabitacionCama = @param9,
        ValorSector = @param8,
        ClasePaciente = @param10,
        Diagnostico = CASE
          WHEN @param4 IS NULL OR LTRIM(RTRIM(@param4)) = '' THEN Diagnostico
          ELSE @param4
        END
      WHERE NumeroVisita = @param0;

      COMMIT;
    END TRY
    BEGIN CATCH
      ROLLBACK;
      THROW;
    END CATCH;
  `;

  const params = [
    { value: num },
    { value: FechaAdmision },
    { value: HoraAdmision },
    { value: estadoAmbMovimiento },
    { value: Diagnostico || null },
    { value: String(Operador) },
    { value: FechaCarga },
    { value: HoraCarga },
    { value: ValorSector },
    { value: camaDestinoCodigo },
    { value: clasePaciente },
    { value: servicioHospital },
  ];
  if (abiertoSinCama?.length) {
    params.push(
      { value: Number(abiertoSinCama[0].FechaAdmision) || 0 },
      { value: Number(abiertoSinCama[0].HoraAdmision) || 0 },
    );
  }

  try {
    await executeQuery(query, params);
    const movimiento = await obtenerUltimoMovimientoVisita(num);
    invalidarConteoInternadosSinCama();
    return {
      success: true,
      message: 'Cama asignada correctamente',
      data: {
        numeroVisita: num,
        cama: camaDestinoCodigo,
        sector: ValorSector,
        movimiento,
      },
    };
  } catch (err) {
    console.error('Error al asignar cama:', err);
    throw new Error(`Error al asignar la cama: ${err.message}`);
  }
}

module.exports = {
  obtenerUltimoMovimientoVisita,
  actualizarUltimoMovimientoVisita,
  consultarEstadoRevertirEgreso,
  revertirEgresoVisita,
  obtenerMovimientosVisita,
  moverPacienteACamaVacia,
  intercambiarCamasPacientes,
  obtenerMovimientosRecientes,
  obtenerPacientesInternadosSinCama,
  contarPacientesInternadosSinCama,
  invalidarConteoInternadosSinCama,
  asignarPacienteACama,
};
