const { executeQuery } = require("../models/db");
const {
    convertirFechaAClarion,
    convertirHoraAClarion,
    convertirHoraClarionAString,
    filtroPeriodoClarion,
    fechaCalendarioArgentina,
    horaWallArgentina,
    clarionAIsoCalendario,
    clarionTimeAMinutos,
    sumarMinutosAFechaHoraWall,
} = require("../utils/dateUtils");
const { normalizarTextoParaClarionAnsi } = require("../utils/clarionText");
const { normalizarFilas } = require("../utils/codigoSector");
const { resolverPresionMedia } = require("../utils/presionArterial");
const { sqlApplyOperador, sqlApplyFicha } = require("../utils/sqlNombrePersona");
const vistoEnfermeria = require("./indicacionesVistoEnfermeria.service");

/** Recorta texto ya normalizado para ANSI/Clarion (saltos CRLF + CP1252). */
const limitLength = (str, max) =>
    str == null ? null : normalizarTextoParaClarionAnsi(str).substring(0, max);

const toNumberOrNull = (v) =>
    v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v);

const toBitOrNull = (v) => (v == null ? null : v ? 1 : 0);

/** Estado Clarion: recorta espacios (CHAR/VARCHAR). */
const normalizarEstadoIndicacion = (estado) =>
	String(estado ?? '').trim().toUpperCase();

const esEstadoSinEfecto = (estado) => normalizarEstadoIndicacion(estado) === 'S';

/**
 * Clarion deja sin efecto con FechaExpiro/HoraExpiro (>0). Estado='S' casi no se usa
 * en escritorio (en iSource: 0 filas Estado=S vs cientos de miles con FechaExpiro).
 * La web también setea Estado='S' al anular; hay que reconocer ambos.
 */
const esSinEfecto = (rowOrEstado) => {
	if (rowOrEstado != null && typeof rowOrEstado === 'object') {
		if (esEstadoSinEfecto(rowOrEstado.Estado ?? rowOrEstado.estado)) return true;
		const fe = Number(rowOrEstado.FechaExpiro ?? rowOrEstado.fechaExpiro ?? 0);
		return Number.isFinite(fe) && fe > 0;
	}
	return esEstadoSinEfecto(rowOrEstado);
};

/** SQL: dejada sin efecto (Estado S o FechaExpiro Clarion > 0). */
const SQL_ES_SIN_EFECTO =
	"(UPPER(LTRIM(RTRIM(ISNULL(iim.Estado, '')))) = 'S' OR ISNULL(TRY_CAST(iim.FechaExpiro AS int), 0) > 0)";

/** SQL: no listar indicaciones dejadas sin efecto. */
const SQL_EXCLUIR_SIN_EFECTO = `NOT ${SQL_ES_SIN_EFECTO}`;

/**
 * SQL: médico de la indicación (ProfesionalAsiste = imPersonal.Valor).
 * Expone `prof` (nombre) y `per` (ficha); usar después de FROM imInterIndMedicas AS iim.
 */
const SQL_APPLY_PERSONAL_PROFESIONAL = `
${sqlApplyFicha('iim.ProfesionalAsiste', 'prof')}
LEFT JOIN dbo.imPersonal AS per ON per.Valor = prof.ValorPersonal`;

const SQL_NOMBRE_PROFESIONAL = 'prof.NombreCompleto';

/**
 * Minutos entre tomas desde imFrecuenciasAdmin.Intervalo (Clarion TIME).
 * 2.160.001 → 360 (6 hs). Si el valor ya viniera en minutos (< 1 min en ticks), se usa tal cual.
 */
const SQL_INTERVALO_MINUTOS = `CASE
    WHEN fa.Intervalo IS NULL OR fa.Intervalo <= 0 THEN NULL
    WHEN fa.Intervalo >= 6000 THEN CONVERT(int, ROUND((fa.Intervalo - 1) / 6000.0, 0))
    ELSE fa.Intervalo
  END`;

/**
 * Vigente desde = primera indicación de la cadena NroIndicacionAnterior.
 * La copia diaria (reindicar) guarda FechaCarga de hoy para el filtro; en pantalla
 * hay que mostrar cuándo se indicó por primera vez, no la hora del último "volver a indicar".
 * Arranca en la visita (@param0) y sube padres aunque sean de días anteriores.
 */
const SQL_CTE_VIGENTE_DESDE = `
WITH cadenaVigente AS (
  SELECT
    iim.NroIndicacion AS Hoja,
    iim.NroIndicacion AS Actual,
    ISNULL(iim.NroIndicacionAnterior, 0) AS Ant,
    iim.FechaCarga,
    iim.HoraCarga,
    0 AS n
  FROM dbo.imInterIndMedicas AS iim
  WHERE iim.NumeroVisita = @param0
  UNION ALL
  SELECT
    c.Hoja,
    p.NroIndicacion,
    ISNULL(p.NroIndicacionAnterior, 0),
    p.FechaCarga,
    p.HoraCarga,
    c.n + 1
  FROM cadenaVigente c
  INNER JOIN dbo.imInterIndMedicas AS p ON p.NroIndicacion = c.Ant
  WHERE c.Ant > 0
    AND c.n < 80
    AND p.NroIndicacion <> c.Actual
),
origenVigente AS (
  SELECT Hoja, FechaCarga AS FechaVigente, HoraCarga AS HoraVigente
  FROM (
    SELECT
      Hoja, FechaCarga, HoraCarga,
      ROW_NUMBER() OVER (PARTITION BY Hoja ORDER BY n DESC) AS rn
    FROM cadenaVigente
  ) x
  WHERE rn = 1
)`;

/**
 * Variante sin la cadena recursiva: `origenVigente` queda vacío, así que "vigente desde" cae a la
 * FechaCarga de cada hoja. Para consumidores que consolidan por su cuenta (epicrisis con IA):
 * en internaciones largas la CTE recursiva sobre miles de hojas no termina en tiempo razonable.
 */
const SQL_CTE_SIN_CADENA = `
WITH origenVigente AS (
  SELECT CAST(NULL AS INT) AS Hoja, CAST(NULL AS INT) AS FechaVigente, CAST(NULL AS INT) AS HoraVigente
  WHERE 1 = 0
)`;

/**
 * Próxima toma = última aplicación + intervalo de la frecuencia.
 * Si nunca se aplicó, cae a FechaProximo/HoraProximo guardados.
 */
const SQL_PROXIMA_APLICACION = `CASE
    WHEN iim.FechaCumplido IS NOT NULL AND iim.FechaCumplido > 0
         AND ${SQL_INTERVALO_MINUTOS} IS NOT NULL AND ${SQL_INTERVALO_MINUTOS} > 0 THEN
      CONVERT(varchar(19),
        DATEADD(MINUTE, ${SQL_INTERVALO_MINUTOS},
          DATEADD(ms, (ISNULL(NULLIF(iim.HoraCumplido, 0), 1) - 1) * 10,
            DATEADD(day, iim.FechaCumplido, '1800-12-28')
          )
        ), 120)
    WHEN iim.FechaProximo IS NOT NULL AND iim.FechaProximo > 0 THEN
      CONVERT(varchar(19),
        DATEADD(ms, (NULLIF(iim.HoraProximo, 0) - 1) * 10,
          DATEADD(day, iim.FechaProximo, '1800-12-28')
        ), 120)
    ELSE NULL
  END`;

/**
 * Normaliza FormaAdicional para compatibilidad entre sistema viejo y nuevo
 * Sistema viejo: "Más", "Alterno", "Paralero" (con espacios y variantes de capitalización)
 * Sistema nuevo: "MAS", "ALTERNO", "PARALELO"
 * @param {string} valor - Valor a normalizar
 * @param {boolean} paraGuardar - Si es true, convierte a formato sistema viejo; si es false, a formato sistema nuevo
 * @returns {string} Valor normalizado
 */
const normalizarFormaAdicional = (valor, paraGuardar = false) => {
    if (!valor || typeof valor !== 'string') return '';
    
    // Limpiar espacios y convertir a mayúsculas para comparación
    const limpio = valor.trim().toUpperCase();
    
    // Mapeo de variantes a formato estándar
    const mapeoNuevo = {
        'MAS': 'MAS',
        'MÁS': 'MAS',
        'M?S': 'MAS', // encoding corrupto
        'ALTERNO': 'ALTERNO',
        'PARALELO': 'PARALELO',
        'PARALERO': 'PARALELO', // typo del sistema viejo
    };
    
    const mapeoViejo = {
        'MAS': 'Más',
        'MÁS': 'Más',
        'M?S': 'Más',
        'ALTERNO': 'Alterno',
        'PARALELO': 'Paralero', // sistema viejo usa "Paralero" con 'r'
        'PARALERO': 'Paralero',
    };
    
    const valorNormalizado = mapeoNuevo[limpio] || limpio;
    
    if (paraGuardar) {
        // Para guardar en BD: usar formato sistema viejo (con tilde y capitalizado)
        return mapeoViejo[valorNormalizado] || valor.trim();
    } else {
        // Para enviar al frontend: usar formato sistema nuevo (mayúsculas sin tilde)
        return valorNormalizado;
    }
};

/**
 * Calcula la próxima fecha/hora de aplicación (última aplicación + intervalo).
 * Trabaja en hora de pared: no convierte UTC-3 sobre un Date del proceso.
 * @param {number} fechaCumplido - Fecha Clarion de última aplicación
 * @param {number} horaCumplido - Hora Clarion de última aplicación
 * @param {number} intervaloMinutos - Minutos entre tomas (ya convertidos de Clarion TIME)
 * @returns {Object} { fechaProximo, horaProximo } en formato Clarion
 */
const calcularProximaAplicacion = (fechaCumplido, horaCumplido, intervaloMinutos) => {
    if (!fechaCumplido || fechaCumplido <= 0 || !intervaloMinutos || intervaloMinutos <= 0) {
        return { fechaProximo: null, horaProximo: null };
    }

    const fechaIso = clarionAIsoCalendario(fechaCumplido);
    const horaStr = convertirHoraClarionAString(horaCumplido) || '00:00:00';
    const next = fechaIso && sumarMinutosAFechaHoraWall(fechaIso, horaStr, intervaloMinutos);
    if (!next) {
        return { fechaProximo: null, horaProximo: null };
    }

    return {
        fechaProximo: convertirFechaAClarion(next.fecha),
        horaProximo: convertirHoraAClarion(next.hora),
    };
};

/**
 * Obtiene el intervalo en minutos para una frecuencia dada
 * @param {string} frecuencia - Código de frecuencia
 * @returns {Promise<number|null>} Intervalo en minutos o null
 */
const obtenerIntervaloFrecuencia = async (frecuencia) => {
    if (!frecuencia) return null;
    
    try {
        // ✅ NUEVO: Primero intentar interpretar frecuencias textuales comunes
        const frecuenciaUpper = frecuencia.toUpperCase().trim();
        
        // Patrón especial: "POR UNICA VEZ" o "UNICA VEZ" (sin intervalo)
        if (frecuenciaUpper.includes('UNICA VEZ') || frecuenciaUpper.includes('ÚNICA VEZ') || frecuenciaUpper.includes('POR UNICA')) {
            console.log(`[FRECUENCIA] "${frecuencia}" es de única vez - NO tiene intervalo`);
            return null;
        }
        
        // Patrón especial: "CADA HORA" (sin número)
        if (frecuenciaUpper === 'CADA HORA' || frecuenciaUpper === 'C/HORA' || frecuenciaUpper === 'C/ HORA') {
            console.log(`[FRECUENCIA] "${frecuencia}" interpretado como cada hora = 60 minutos`);
            return 60;
        }
        
        // Patrón: "X VECES P/DIA", "X VEZ AL DIA", "X VECES POR DIA"
        const vecesMatch = frecuenciaUpper.match(/(\d+)\s*(?:VECES?|VEZ)\s*(P\/DIA|POR\s*DIA|P\/D|AL\s*DIA)/);
        if (vecesMatch) {
            const veces = parseInt(vecesMatch[1], 10);
            // X veces por día = 24 horas / X veces = intervalo en horas
            const intervaloHoras = 24 / veces;
            const intervaloMinutos = Math.round(intervaloHoras * 60);
            console.log(`[FRECUENCIA] "${frecuencia}" interpretado como ${veces} veces/día = ${intervaloMinutos} minutos`);
            return intervaloMinutos;
        }
        
        // Patrón: "CADA X HS" o "CADA X HORAS"
        const horasMatch = frecuenciaUpper.match(/CADA\s*(\d+)\s*(HS|HORAS?)/);
        if (horasMatch) {
            const horas = parseInt(horasMatch[1]);
            const intervaloMinutos = horas * 60;
            console.log(`[FRECUENCIA] "${frecuencia}" interpretado como cada ${horas} horas = ${intervaloMinutos} minutos`);
            return intervaloMinutos;
        }
        
        // Patrón: "CADA X MIN" o "CADA X MINUTOS"
        const minutosMatch = frecuenciaUpper.match(/CADA\s*(\d+)\s*(MIN|MINUTOS?)/);
        if (minutosMatch) {
            const minutos = parseInt(minutosMatch[1]);
            console.log(`[FRECUENCIA] "${frecuencia}" interpretado como cada ${minutos} minutos`);
            return minutos;
        }
        
        // Catálogo: Intervalo es Clarion TIME (centésimas de segundo + 1), no minutos.
        // 4/24 hs = cada 6 hs → 2.160.001. Si se suma como minutos da ~1500 días (nov/dic).
        const result = await executeQuery(
            'SELECT Intervalo FROM imFrecuenciasAdmin WHERE LTRIM(RTRIM(Valor)) = LTRIM(RTRIM(@p0))',
            [{ value: frecuencia.trim() }]
        );
        
        if (result && result[0] && result[0].Intervalo) {
            const minutos = clarionTimeAMinutos(result[0].Intervalo);
            console.log(`[FRECUENCIA] "${frecuencia}" Intervalo Clarion ${result[0].Intervalo} = ${minutos} minutos`);
            return minutos;
        }
        
        console.warn(`[FRECUENCIA] No se pudo interpretar la frecuencia: "${frecuencia}"`);
        return null;
    } catch (error) {
        console.error('Error al obtener intervalo de frecuencia:', error);
        return null;
    }
};

/**
 * FUNCIÓN UNIFICADA: Obtener indicaciones médicas por visita.
 * Soporta filtro por fecha (opcional) y límite (opcional).
 * SIEMPRE ordena por tit.Orden ASC (campo Orden de imInterTipoIndicacion).
 * 
 * @param {number} numeroVisita - Número de visita (requerido)
 * @param {Object} opciones - Opciones de filtrado
 * @param {string} [opciones.fecha] - Fecha en formato 'YYYY-MM-DD' para filtrar por FechaCarga
 * @param {number} [opciones.limit] - Límite de registros (TOP N)
 * @param {boolean} [opciones.incluirSuspendidas] - Incluir sin efecto (FechaExpiro>0 o Estado='S')
 * @returns {Promise<Array>} Lista de indicaciones agrupadas (padre + hijas), ordenadas por tit.Orden ASC
 */
async function getIndicacionesByVisita(numeroVisita, opciones = {}) {
    const { fecha, days, limit, excluirSuspendidas = false, incluirSuspendidas = false, sinCadena = false } = opciones;

    // Construir cláusula TOP dinámica
    const topClause = limit ? `TOP (${parseInt(limit)})` : '';

    // Construir filtros WHERE dinámicos
    const whereParts = ['iim.NumeroVisita = @param0'];
    const params = [{ value: numeroVisita }];

    if (fecha) {
        if (incluirSuspendidas) {
            // Vigentes del día (FechaCarga) + sin efecto del día (FechaExpiro), Clarion.
            const periodoCarga = filtroPeriodoClarion('iim.FechaCarga', fecha, days, params.length);
            const periodoExpiro = filtroPeriodoClarion(
                'iim.FechaExpiro',
                fecha,
                days,
                params.length + (periodoCarga.params?.length || 0),
            );
            if (periodoCarga.sql && periodoExpiro.sql) {
                whereParts.push(`(
  (${periodoCarga.sql} AND ${SQL_EXCLUIR_SIN_EFECTO})
  OR
  (${periodoExpiro.sql} AND ${SQL_ES_SIN_EFECTO})
)`);
                params.push(...periodoCarga.params, ...periodoExpiro.params);
            } else if (periodoCarga.sql) {
                whereParts.push(periodoCarga.sql);
                params.push(...periodoCarga.params);
            }
        } else {
            const periodo = filtroPeriodoClarion('iim.FechaCarga', fecha, days, params.length);
            if (periodo.sql) {
                whereParts.push(periodo.sql);
                params.push(...periodo.params);
            }
        }
    }

    // Excluir insumos/descartables (TipoIndicacion = 9)
    whereParts.push('iim.TipoIndicacion <> 9');
    // Excluir descartables sin registro
    whereParts.push("(tit.Tipo <> 'M' OR v.TipoMedicamento IS NULL OR v.TipoMedicamento <> 'DESC' OR ISNULL(v.NROREG1, 0) > 0)");
    // Tabla de cama: no listar sin efecto (FechaExpiro o Estado S)
    if (excluirSuspendidas && !incluirSuspendidas) {
        whereParts.push(SQL_EXCLUIR_SIN_EFECTO);
    }

    const sql = `
${sinCadena ? SQL_CTE_SIN_CADENA : SQL_CTE_VIGENTE_DESDE}
SELECT ${topClause}
  iim.NroIndicacion,
  iim.NroAdicional,
  iim.CantidadIndicada AS Cantidad,
  iim.TipoUnidad,
  iim.ProfesionalAsiste,
  ${SQL_NOMBRE_PROFESIONAL} AS FullName,
  per.Matricula AS MatriculaProfesional,
  per.Valor AS IdPersonalProfesional,
  LTRIM(RTRIM(ISNULL(esp.Descripcion, ''))) AS EspecialidadProfesional,
  iim.Frecuencia,
  fa.Intervalo,
  iim.Observaciones,
  iim.Estado,
  iim.FechaExpiro,
  iim.HoraExpiro,
  
  CONVERT(varchar(10), DATEADD(day, NULLIF(iim.FechaProximo,0), '1800-12-28'), 23) AS FechaProximoISO,
  CONVERT(varchar(10), DATEADD(day, NULLIF(iim.FechaRevision,0), '1800-12-28'), 23) AS FechaRevisionISO,
  -- Fecha/hora de ESTA hoja (reindicar = día de la copia; sirve para listar por fecha en HC).
  CONVERT(varchar(10), DATEADD(day, NULLIF(iim.FechaCarga,0), '1800-12-28'), 23) AS FechaHojaISO,
  CONVERT(varchar(8), DATEADD(ms, (NULLIF(iim.HoraCarga,0) - 1) * 10, 0), 108) AS HoraHoja,
  -- Vigente desde = origen de la cadena (primera indicación), no la copia diaria.
  CONVERT(varchar(10), DATEADD(day, NULLIF(COALESCE(NULLIF(origenVigente.FechaVigente, 0), iim.FechaCarga), 0), '1800-12-28'), 23) AS FechaCargaISO,
  CONVERT(varchar(10), DATEADD(day, NULLIF(TRY_CAST(iim.FechaExpiro AS int), 0), CONVERT(datetime, '18001228', 112)), 23) AS FechaExpiroISO,
  
  CONVERT(varchar(8), DATEADD(ms, (NULLIF(iim.HoraProximo,0) - 1) * 10, 0), 108) AS HoraProximo,
  CONVERT(varchar(8), DATEADD(ms, (NULLIF(iim.HoraRevision,0) - 1) * 10, 0), 108) AS HoraRevision,
  CONVERT(varchar(8), DATEADD(ms, (NULLIF(COALESCE(NULLIF(origenVigente.HoraVigente, 0), iim.HoraCarga), 0) - 1) * 10, 0), 108) AS HoraCarga,
  CASE
    WHEN ISNULL(TRY_CAST(iim.HoraExpiro AS int), 0) > 0
      AND TRY_CAST(iim.HoraExpiro AS int) <= 8640001
    THEN CONVERT(varchar(8), DATEADD(ms, (TRY_CAST(iim.HoraExpiro AS int) - 1) * 10.0, CONVERT(datetime, '19000101', 112)), 108)
    ELSE NULL
  END AS HoraExpiroISO,
  
  CASE 
    WHEN iim.FechaCumplido IS NOT NULL AND iim.FechaCumplido > 0 THEN
      CONVERT(varchar(19), 
        DATEADD(ms, (NULLIF(iim.HoraCumplido,0) - 1) * 10,
          DATEADD(day, iim.FechaCumplido, '1800-12-28')
        ), 120)
    ELSE NULL
  END AS UltimaAplicacion,
  
  ${SQL_PROXIMA_APLICACION} AS ProximaAplicacion,
  
  iim.IdSector,
  iim.AliasMedicamento,
  iim.Codigo,
  iim.FormaAdicional,
  iim.OperadorCarga,
  tit.Tipo as TipoIndicacion,
  LTRIM(RTRIM(ISNULL(tit.Descripcion, ''))) AS TipoIndicacionDescripcion,
  tit.PromptCodigo,
  tit.Orden as OrdenTipo,
  v.TipoMedicamento,
  ${vistoEnfermeria.CASE_NUEVA_ENFERMERIA},
  
  CASE 
    WHEN tit.Tipo = 'M' THEN COALESCE(v.Alias, v.Descripcion, iim.AliasMedicamento)
    WHEN tit.Tipo = 'C' THEN tc.Descripcion
    WHEN tit.Tipo = 'D' THEN td.Descripcion
    WHEN tit.Tipo = 'A' THEN ca.Descripcion
    ELSE iim.AliasMedicamento
  END AS DescripcionIndicacion
FROM dbo.imInterIndMedicas AS iim
LEFT JOIN origenVigente ON origenVigente.Hoja = iim.NroIndicacion
${SQL_APPLY_PERSONAL_PROFESIONAL}
INNER JOIN dbo.imInterTipoIndicacion AS tit ON iim.TipoIndicacion = tit.Valor
LEFT JOIN dbo.imFrecuenciasAdmin AS fa ON iim.Frecuencia = fa.Valor
LEFT JOIN dbo.imInterTipoControles AS tc ON tit.Tipo = 'C' AND iim.Codigo = tc.Valor
LEFT JOIN dbo.imTipoDieta AS td ON tit.Tipo = 'D' AND iim.Codigo = td.Valor
LEFT JOIN dbo.imInterCtrlAsistenciales AS ca ON tit.Tipo = 'A' AND iim.Codigo = ca.Valor
LEFT JOIN dbo.imVademecum AS v ON tit.Tipo = 'M' AND iim.Codigo = v.Troquel
LEFT JOIN dbo.imEspecialidad AS esp ON esp.Valor = per.ValorEspecialidad
WHERE ${whereParts.join('\n  AND ')}
ORDER BY tit.Orden ASC, iim.NroIndicacion ASC, iim.NroAdicional ASC
OPTION (MAXRECURSION 80);
  `;

    const rows = normalizarFilas(await executeQuery(sql, params));

    // Agrupar indicaciones padre con sus hijas
    const indicacionesPadre = [];
    const indicacionesHijas = new Map();
    
    rows.forEach((r) => {
        if (!incluirSuspendidas && esSinEfecto(r)) {
            return;
        }

        const nroAdicional = r.NroAdicional || 0;
        
        if (nroAdicional === 0) {
            const estadoNorm = normalizarEstadoIndicacion(r.Estado);
            const suspendida = esSinEfecto(r);
            indicacionesPadre.push({
                id: String(r.NroIndicacion),
                nroIndicacion: r.NroIndicacion,
                nroAdicional: r.NroAdicional,
                cantidad: r.Cantidad,
                tipoUnidad: r.TipoUnidad,
                descripcion: r.DescripcionIndicacion,
                profesional: r.ProfesionalAsiste,
                OperadorCarga: r.OperadorCarga ?? null, // para control de propiedad
                fullName: r.FullName,
                matricula: r.MatriculaProfesional ?? null,
                idPersonal: r.IdPersonalProfesional ?? null,
                especialidad: r.EspecialidadProfesional || null,
                frecuencia: r.Frecuencia,
                intervalo: r.Intervalo,
                observaciones: r.Observaciones,
                proximo: r.FechaProximoISO,
                HoraProximo: r.HoraProximo,
                anterior: r.FechaRevisionISO,
                horaAnterior: r.HoraRevision,
                // Origen de la cadena (primera vez que se indicó) — lo muestra internación.
                vigenteDesde: r.FechaCargaISO,
                horaCarga: r.HoraCarga,
                // Día de esta hoja / copia (reindicar): calendario de internación y resumen HC.
                fechaCarga: r.FechaHojaISO || r.FechaCargaISO,
                horaHoja: r.HoraHoja || r.HoraCarga,
                fechaExpiro: r.FechaExpiroISO || null,
                horaExpiro: r.HoraExpiroISO || null,
                tipo: r.TipoIndicacion,
                tipoDescripcion: r.TipoIndicacionDescripcion || null,
                promptCodigo: r.PromptCodigo,
                ordenTipo: r.OrdenTipo,
                nro: r.NroIndicacion,
                idSector: r.IdSector,
                medicamento: r.AliasMedicamento,
                ultimaAplicacion: r.UltimaAplicacion,
                proximaAplicacion: r.ProximaAplicacion,
                estado: suspendida ? 'S' : (estadoNorm || r.Estado),
                suspendida,
                unicaVez: (() => {
                    const freq = String(r.Frecuencia ?? '').toUpperCase();
                    return (
                        freq.includes('UNICA VEZ') ||
                        freq.includes('ÚNICA VEZ') ||
                        freq.includes('POR UNICA') ||
                        estadoNorm === 'U'
                    );
                })(),
                nuevaEnfermeria: Number(r.NuevaEnfermeria) === 1,
                indicacionesHijas: []
            });
        } else {
            const hija = {
                nroIndicacion: r.NroIndicacion,
                nroAdicional: r.NroAdicional,
                cantidad: r.Cantidad,
                tipoUnidad: r.TipoUnidad,
                medicamento: r.AliasMedicamento,
                descripcion: r.DescripcionIndicacion,
                observaciones: r.Observaciones,
                frecuencia: r.Frecuencia,
                formaAdicional: normalizarFormaAdicional(r.FormaAdicional, false),
            };
            
            if (!indicacionesHijas.has(r.NroAdicional)) {
                indicacionesHijas.set(r.NroAdicional, []);
            }
            indicacionesHijas.get(r.NroAdicional).push(hija);
        }
    });
    
    // Asignar hijas a sus padres
    indicacionesPadre.forEach((padre) => {
        if (indicacionesHijas.has(padre.nroIndicacion)) {
            padre.indicacionesHijas = indicacionesHijas.get(padre.nroIndicacion);
        }
    });
    
    return indicacionesPadre;
}

// Aliases de compatibilidad que llaman a la función unificada
const obtenerUltimaIndicacionPorVisita = (numeroVisita) =>
    getIndicacionesByVisita(numeroVisita, { limit: 1 });

const obtenerUltimasIndicacionesPorVisita = (numeroVisita, limit = 3) =>
    getIndicacionesByVisita(numeroVisita, { limit });

const getByVisitaAndDate = (numeroVisita, ymdDate, { incluirSuspendidas = false, days } = {}) =>
    getIndicacionesByVisita(numeroVisita, {
        fecha: ymdDate,
        days,
        excluirSuspendidas: true,
        incluirSuspendidas,
    });

// ✅ NUEVA FUNCIÓN: Obtener solo insumos/descartables por visita y fecha
async function getInsumosByVisitaAndDate(numeroVisita, ymdDate, { days } = {}) {
    const periodo = filtroPeriodoClarion('iim.FechaCarga', ymdDate, days, 1);
    const sql = `
SELECT DISTINCT
  iim.NroIndicacion,
  iim.Cantidad,
  iim.Codigo,
  iim.OperadorCarga,
  p.Apellido,
  p.Nombres,
  NULLIF(LTRIM(RTRIM(ISNULL(p.Apellido, '') + ' ' + ISNULL(p.Nombres, ''))), '') AS FullName,
  iim.Observaciones,
  
  CONVERT(varchar(10), DATEADD(day, NULLIF(iim.FechaCarga,0), '1800-12-28'), 23) AS FechaCargaISO,
  CONVERT(varchar(8), DATEADD(ms, (NULLIF(iim.HoraCarga,0) - 1) * 10, 0), 108) AS HoraCarga,
  
  iim.IdSector,
  iim.AliasMedicamento,
  tit.Tipo as TipoIndicacion,
  v.TipoMedicamento,
  COALESCE(v.Alias, v.Descripcion, iim.AliasMedicamento) AS DescripcionIndicacion,
  iim.NroAdicional,
  iim.Orden,
  op.Matricula AS MatriculaOperador,
  op.ValorPersonal AS ValorPersonalOperador
FROM dbo.imInterIndMedicas AS iim
LEFT JOIN dbo.imPassword AS p ON p.CodOperador = iim.OperadorCarga
INNER JOIN dbo.imInterTipoIndicacion AS tit ON iim.TipoIndicacion = tit.Valor
INNER JOIN dbo.imVademecum AS v ON iim.Codigo = v.Troquel
${sqlApplyOperador('iim.OperadorCarga', 'op')}
WHERE iim.NumeroVisita = @param0
  ${periodo.sql ? `AND ${periodo.sql}` : ''}
  AND iim.TipoIndicacion = 9
  AND (iim.NroAdicional IS NULL OR iim.NroAdicional = 0)
ORDER BY iim.Orden ASC;
  `;

    const params = [{ value: numeroVisita }, ...periodo.params];

    const rows = normalizarFilas(await executeQuery(sql, params));
    
    console.log('🔍 BACKEND INSUMOS - Total registros:', rows.length);
    if (rows.length > 0) {
        console.log('🔍 BACKEND INSUMOS - Todos los registros:');
        rows.forEach((r, idx) => {
            console.log(`  [${idx}] NroIndicacion: ${r.NroIndicacion}, Codigo: ${r.Codigo}, Cantidad: ${r.Cantidad}, Descripcion: ${r.DescripcionIndicacion}, Profesional: ${r.ProfesionalAsiste}, NroAdicional: ${r.NroAdicional}, Orden: ${r.Orden}`);
        });
        
        // Detectar duplicados por código
        const codigosVistos = {};
        rows.forEach(r => {
            if (codigosVistos[r.Codigo]) {
                console.log(`⚠️ DUPLICADO DETECTADO - Codigo: ${r.Codigo}, NroIndicacion: ${r.NroIndicacion}`);
            }
            codigosVistos[r.Codigo] = (codigosVistos[r.Codigo] || 0) + 1;
        });
        
        console.log('🔍 BACKEND INSUMOS - Resumen de códigos:');
        Object.keys(codigosVistos).forEach(codigo => {
            console.log(`  Codigo ${codigo}: ${codigosVistos[codigo]} registro(s)`);
        });
    }
    
    return rows.map((r) => ({
        id: String(r.NroIndicacion),
        cantidad: r.Cantidad,
        codigo: r.Codigo,
        descripcion: r.DescripcionIndicacion,
        profesional: r.OperadorCarga,
        apellido: r.Apellido,
        nombres: r.Nombres,
        fullName: r.FullName,
        matricula: r.MatriculaOperador ?? null,
        idPersonal: r.ValorPersonalOperador ?? null,
        observaciones: r.Observaciones,
        vigenteDesde: r.FechaCargaISO,
        horaCarga: r.HoraCarga,
        tipo: r.TipoIndicacion,
        nro: r.NroIndicacion,
        idSector: r.IdSector,
        medicamento: r.AliasMedicamento,
        tipoMedicamento: r.TipoMedicamento,
    }));
}

/**
 * Obtener datos para el formulario de creación de indicaciones
 * @returns {Promise<Object>} Objeto con todos los catálogos necesarios
 */
const obtenerDatosFormulario = async () => {
    try {
        // Consultar todas las tablas en paralelo para mejor rendimiento
        const [
            tiposIndicacion,
            vademecum,
            tiposDieta,
            tiposControles,
            controlesAsistenciales,
            unidadesMedida,
            frecuenciasAdmin,
        ] = await Promise.all([
            // imInterTipoIndicacion - Tipos de indicaciones
            executeQuery(`
				SELECT
					Valor,
					Descripcion,
					Tipo,
					Orden as OrdenMedicacion
				FROM imInterTipoIndicacion
				ORDER BY Descripcion
			`),

            // // imVademecum - Medicamentos
            executeQuery(`
				SELECT
					Troquel as Valor,
					Alias as Nombre,
					Descripcion,
					TipoMedicamento
				FROM imVademecum
				WHERE Alias <> ''
				ORDER BY Nombre
			`),

            // // imTipoDieta - Tipos de dieta
            executeQuery(`
				SELECT
					Valor,
					Descripcion
				FROM imTipoDieta
				ORDER BY Descripcion
			`),

            // // imInterTipoControles - Tipos de controles
            executeQuery(`
				SELECT
					Valor,
					Descripcion
				FROM imInterTipoControles
				ORDER BY Descripcion
			`),

            // // imInterCtrlAsistenciales - Controles asistenciales
            executeQuery(`
				SELECT
					Valor,
					Descripcion
				FROM imInterCtrlAsistenciales
				ORDER BY Descripcion
			`),

            // // imTipoUnidadMedida - Unidades de medida
            executeQuery(`
				SELECT
					Valor,
					Descripcion
				FROM imTipoUnidadMedida
				ORDER BY Descripcion
			`),

            // // imFrecuenciasAdmin - Frecuencias de administración
            executeQuery(`
				SELECT
					Valor,
					Intervalo
				FROM imFrecuenciasAdmin
			`),
        ]);

        return {
            tiposIndicacion: tiposIndicacion || [],
            vademecum: vademecum || [],
            tiposDieta: tiposDieta || [],
            tiposControles: tiposControles || [],
            controlesAsistenciales: controlesAsistenciales || [],
            unidadesMedida: unidadesMedida || [],
            frecuenciasAdmin: frecuenciasAdmin || [],
        };
    } catch (error) {
        console.error("Error al obtener datos del formulario:", error);
        throw error;
    }
};

const parseYmd = (value) => {
    if (value == null || value === "") return null;
    const m = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};

/**
 * Fecha/hora que indica (= FechaCarga). Default: hoy (Argentina).
 * Se acepta cualquier día válido: el formulario puede retrofechar (p. ej. post-egreso).
 * La UI sigue ofreciendo hoy/mañana como atajo al abrir desde el calendario.
 */
const resolverFechaCargaIndicacion = (fechaSolicitada) => {
    const hoy = fechaCalendarioArgentina();
    const ymd = parseYmd(fechaSolicitada);
    if (fechaSolicitada != null && String(fechaSolicitada).trim() !== "" && !ymd) {
        const err = new Error("Fecha/Hora que indica inválida");
        err.statusCode = 400;
        throw err;
    }
    return ymd || hoy;
};

/**
 * Fecha (YYYY-MM-DD) de carga de la indicación principal. Un adicional hereda la fecha de su padre:
 * al editar una indicación que viene de un día anterior no corresponde exigir "hoy o mañana".
 */
const obtenerFechaCargaPadre = async (nroPadre) => {
    const rows = await executeQuery(
        `SELECT TOP 1 CONVERT(varchar(10), DATEADD(DAY, CAST(FechaCarga AS int), '1800-12-28'), 23) AS FechaCarga
         FROM dbo.imInterIndMedicas
         WHERE NroIndicacion = @param0`,
        [{ value: nroPadre }],
    );
    const ymd = parseYmd(rows?.[0]?.FechaCarga);
    if (!ymd) {
        const err = new Error("La indicación principal del adicional no existe");
        err.statusCode = 404;
        throw err;
    }
    return ymd;
};

//Crear - Insertar nueva indicación

const nuevaIndicacion = async (data) => {
    console.log('🔍 BACKEND - Recibiendo data.NroAdicional:', data.NroAdicional, 'Tipo:', typeof data.NroAdicional);

    const { assertIdentidadParaIndicacion } = require('../utils/identidadClinica');
    await assertIdentidadParaIndicacion({
        ProfesionalAsiste: data.ProfesionalAsiste,
        OperadorCarga: data.OperadorCarga,
    });
    
    // Fecha de carga: hoy por defecto, o mañana si el médico la pide.
    // Un adicional (NroAdicional > 0) hereda la fecha de su indicación principal.
    const nroPadre = toNumberOrNull(data.NroAdicional);
    const fechaCargaYmd = nroPadre
        ? await obtenerFechaCargaPadre(nroPadre)
        : resolverFechaCargaIndicacion(data.FechaCarga);
    // Hora que indica: la del formulario si viene; si no, ahora (Argentina).
    const horaIndicada =
        typeof data.HoraCarga === 'string' && data.HoraCarga.trim()
            ? data.HoraCarga.trim()
            : horaWallArgentina(true);

    const { assertCargaAntesDeEgreso } = require('../utils/visitaEstado');
    const estadoVisita = await assertCargaAntesDeEgreso(
        data.NumeroVisita,
        fechaCargaYmd,
        horaIndicada,
    );
    // En visita egresada no debe figurar como NUEVA para enfermería (ya "vista").
    const estadoInicial = estadoVisita?.egresada
        ? null
        : limitLength(data.Estado, 1) || 'N';

    let horaCarga = convertirHoraAClarion(horaIndicada);
    
    // Si es una indicación adicional, incrementar HoraCarga para que sea única
    if (data.NroAdicional) {
        // Contar cuántas indicaciones adicionales ya existen para este padre
        const sqlContarHijas = `
            SELECT COUNT(*) as Total
            FROM imInterIndMedicas
            WHERE NroAdicional = @param0
        `;
        const contarParams = [{ value: data.NroAdicional }];
        const contarResult = await executeQuery(sqlContarHijas, contarParams);
        const cantidadExistentes = contarResult[0]?.Total || 0;
        
        // Incrementar HoraCarga según la cantidad de hijas existentes + 1
        // Cada indicación adicional tendrá un incremento de 100 (1 segundo en formato Clarion)
        horaCarga = horaCarga + ((cantidadExistentes + 1) * 100);
        
        console.log(`📝 Indicación adicional #${cantidadExistentes + 1} para padre ${data.NroAdicional}, HoraCarga incrementada a: ${horaCarga}`);
    }

    // Índice único Por_NroVisita: (NumeroVisita, TipoIndicacion, FechaCarga, HoraCarga).
    // En reindicar/lote varias del mismo tipo chocan si comparten el mismo segundo.
    {
        const numeroVisitaHora = toNumberOrNull(data.NumeroVisita) || 0;
        const tipoIndicacionHora = toNumberOrNull(data.TipoIndicacion) || 0;
        const fechaCargaClarion = convertirFechaAClarion(fechaCargaYmd);
        for (let intento = 0; intento < 300; intento++) {
            const choque = await executeQuery(
                `
                SELECT TOP 1 NroIndicacion
                FROM dbo.imInterIndMedicas
                WHERE NumeroVisita = @param0
                  AND TipoIndicacion = @param1
                  AND FechaCarga = @param2
                  AND HoraCarga = @param3
                `,
                [
                    { value: numeroVisitaHora },
                    { value: tipoIndicacionHora },
                    { value: fechaCargaClarion },
                    { value: horaCarga },
                ],
            );
            if (!choque?.length) break;
            horaCarga += 100; // +1 segundo Clarion
        }
    }
    
    const nroAdicionalConvertido = toNumberOrNull(data.NroAdicional);
    console.log('🔍 BACKEND - NroAdicional recibido:', data.NroAdicional, '→ convertido:', nroAdicionalConvertido);
    
    // ✅ COMPATIBILIDAD CLARION: Usar 0 en lugar de NULL para campos numéricos
    // y strings vacíos en lugar de NULL para campos de texto.
    // Clarion NO maneja NULLs - los registros con NULLs no se ven en el sistema viejo.
    const sd = {
        NumeroVisita: toNumberOrNull(data.NumeroVisita) || 0,
        NroAdicional: nroAdicionalConvertido || 0,

        FechaCarga: convertirFechaAClarion(fechaCargaYmd),
        HoraCarga: horaCarga,
        OperadorCarga: toNumberOrNull(data.OperadorCarga) || 0,
        ProfesionalAsiste: toNumberOrNull(data.ProfesionalAsiste) || 0,

        // Al crear, estos campos deben ser 0 (no NULL) para Clarion
        FechaCumplido: 0,
        HoraCumplido: 0,
        FechaProximo: 0,
        HoraProximo: 0,
        FechaRevision: 0,
        HoraRevision: 0,

        TipoIndicacion: toNumberOrNull(data.TipoIndicacion) || 0,
        Codigo: toNumberOrNull(data.Codigo) || 0,

        Cantidad: data.Cantidad == null ? 0 : Number(data.Cantidad),
        TipoUnidad: limitLength(data.TipoUnidad, 5) || "",
        Frecuencia: limitLength(data.Frecuencia, 20) || "",
        Observaciones: limitLength(data.Observaciones, 255) || "",
        FechaExpiro: data?.FechaExpiro === 0 ? 0 : (convertirFechaAClarion(data.FechaExpiro) || 0),
        HoraExpiro: data.HoraExpiro
            ? convertirHoraAClarion(data.HoraExpiro)
            : 0,

        CantidadIndicada:
            data.CantidadIndicada == null
                ? 0
                : Number(data.CantidadIndicada),
        Orden: toNumberOrNull(data.Orden) || 0,
        Estado: estadoInicial, // 'N' = nueva enfermería; null = ya vista (visita egresada)
        CantidadPorTurno:
            data.CantidadPorTurno == null
                ? 0
                : Number(data.CantidadPorTurno),
        CantidadEntregada:
            data.CantidadEntregada == null
                ? 0
                : Number(data.CantidadEntregada),

        ParaFechaEntrega: data.ParaFechaEntrega || null, // ÚNICA date real en SQL - se mantiene null si no hay

        FormaAdicional: limitLength(normalizarFormaAdicional(data.FormaAdicional, true), 15) || "",
        NroIndicacionAnterior: toNumberOrNull(data.NroIndicacionAnterior) || 0,
        IdSector: limitLength(data.IdSector, 4) || "",
        AliasMedicamento: limitLength(data.AliasMedicamento, 50) || "",
        ExcluidoDeEntrega: toBitOrNull(data.ExcluidoDeEntrega) || 0,
    };

    // 2) SQL paramétrico (mismo patrón que crearPaciente)
    const insert = `
    INSERT INTO dbo.imInterIndMedicas (
      NumeroVisita, NroAdicional, FechaCarga, HoraCarga, OperadorCarga, ProfesionalAsiste,
      FechaCumplido, HoraCumplido, FechaProximo, HoraProximo, FechaRevision, HoraRevision,
      TipoIndicacion, Codigo, Cantidad, TipoUnidad, Frecuencia, Observaciones,
      FechaExpiro, HoraExpiro, CantidadIndicada, Orden, Estado, CantidadPorTurno,
      CantidadEntregada, ParaFechaEntrega, FormaAdicional, NroIndicacionAnterior,
      IdSector, AliasMedicamento, ExcluidoDeEntrega
    ) VALUES (
      @p0,@p1,@p2,@p3,@p4,@p5,
      @p6,@p7,@p8,@p9,@p10,@p11,
      @p12,@p13,@p14,@p15,@p16,@p17,
      @p18,@p19,@p20,@p21,@p22,@p23,
      @p24,@p25,@p26,@p27,@p28,@p29,@p30
    );
    SELECT
      NroIndicacion, NumeroVisita, NroAdicional, TipoIndicacion, Codigo,
      Cantidad, TipoUnidad, Frecuencia, Observaciones, CantidadIndicada, Orden,
      Estado, CantidadPorTurno, CantidadEntregada, ParaFechaEntrega,
      FormaAdicional, NroIndicacionAnterior, IdSector, AliasMedicamento, ExcluidoDeEntrega,

      -- Helpers para ver legible las Clarion dates/times (opcionales en la respuesta)
      CONVERT(varchar(10), DATEADD(day, NULLIF(FechaCarga,0), '1800-12-28'), 23)  AS FechaCargaISO,
      CONVERT(varchar(8),  DATEADD(ms, (NULLIF(HoraCarga,0) - 1) * 10, 0), 108)       AS HoraCargaISO,
      CONVERT(varchar(10), DATEADD(day, NULLIF(FechaCumplido,0), '1800-12-28'), 23) AS FechaCumplidoISO,
      CONVERT(varchar(8),  DATEADD(ms, (NULLIF(HoraCumplido,0) - 1) * 10, 0), 108)      AS HoraCumplidoISO,
      CONVERT(varchar(10), DATEADD(day, NULLIF(FechaProximo,0), '1800-12-28'), 23)  AS FechaProximoISO,
      CONVERT(varchar(8),  DATEADD(ms, (NULLIF(HoraProximo,0) - 1) * 10, 0), 108)       AS HoraProximoISO,
      CONVERT(varchar(10), DATEADD(day, NULLIF(FechaRevision,0), '1800-12-28'), 23) AS FechaRevisionISO,
      CONVERT(varchar(8),  DATEADD(ms, (NULLIF(HoraRevision,0) - 1) * 10, 0), 108)      AS HoraRevisionISO,
      CONVERT(varchar(10), DATEADD(day, NULLIF(FechaExpiro,0), '1800-12-28'), 23)   AS FechaExpiroISO,
      CONVERT(varchar(8),  DATEADD(ms, (NULLIF(HoraExpiro,0) - 1) * 10, 0), 108)        AS HoraExpiroISO
    FROM dbo.imInterIndMedicas
    WHERE NroIndicacion = SCOPE_IDENTITY();
  `;

    const params = [
        { value: sd.NumeroVisita }, // @p0
        { value: sd.NroAdicional }, // @p1
        { value: sd.FechaCarga }, // @p2 (Clarion DATE)
        { value: sd.HoraCarga }, // @p3 (Clarion TIME)
        { value: sd.OperadorCarga }, // @p4
        { value: sd.ProfesionalAsiste }, // @p5
        { value: sd.FechaCumplido }, // @p6
        { value: sd.HoraCumplido }, // @p7
        { value: sd.FechaProximo }, // @p8
        { value: sd.HoraProximo }, // @p9
        { value: sd.FechaRevision }, // @p10
        { value: sd.HoraRevision }, // @p11
        { value: sd.TipoIndicacion }, // @p12
        { value: sd.Codigo }, // @p13
        { value: sd.Cantidad }, // @p14 (real)
        { value: sd.TipoUnidad }, // @p15 char(5)
        { value: sd.Frecuencia }, // @p16 varchar(20)
        { value: sd.Observaciones }, // @p17 varchar(255)
        { value: sd.FechaExpiro }, // @p18
        { value: sd.HoraExpiro }, // @p19
        { value: sd.CantidadIndicada }, // @p20 (real)
        { value: sd.Orden }, // @p21 smallint
        { value: sd.Estado }, // @p22 char(1)
        { value: sd.CantidadPorTurno }, // @p23 (real)
        { value: sd.CantidadEntregada }, // @p24 (real)
        { value: sd.ParaFechaEntrega }, // @p25 date
        { value: sd.FormaAdicional }, // @p26 varchar(15)
        { value: sd.NroIndicacionAnterior }, // @p27
        { value: sd.IdSector }, // @p28 varchar(4)
        { value: sd.AliasMedicamento }, // @p29 varchar(50)
        { value: sd.ExcluidoDeEntrega }, // @p30 bit
    ];

    try {
        console.log("[EJECUTANDO INSERT] Parámetros:", params.map((p, i) => `@p${i}: ${p.value}`));
        const [nueva] = await executeQuery(insert, params);
        console.log("[INSERT EXITOSO] Nueva indicación:", nueva);
        
        // ✅ CORREGIDO: Obtener el tipo de indicación (letra) desde la BD para saber si es Dieta, Control, etc.
        let tipoLetra = null;
        if (data.TipoIndicacion) {
            const sqlTipo = `SELECT Tipo FROM imInterTipoIndicacion WHERE Valor = @param0`;
            const tipoResult = await executeQuery(sqlTipo, [{ value: data.TipoIndicacion }]);
            tipoLetra = tipoResult[0]?.Tipo;
            
            console.log(`[TIPO INDICACION] Valor: ${data.TipoIndicacion}, Tipo: ${tipoLetra}`);
        }
        
        // ✅ NUEVO: Insertar en tablas secundarias según el tipo de indicación
        const nroIndicacion = nueva.NroIndicacion;
        
        if (tipoLetra === "D" && data.Codigo) {
            console.log("[INSERTANDO DIETA] en imInterCtrlDieta");
            const maxValorResult = await executeQuery('SELECT ISNULL(MAX(Valor), 0) + 1 AS NextValor FROM dbo.imInterCtrlDieta');
            const nextValor = maxValorResult[0]?.NextValor || 1;
            
            const insertDieta = `
                INSERT INTO dbo.imInterCtrlDieta (
                    Valor, NumeroVisita, FechaCarga, HoraCarga,
                    Observaciones, Profesional, OperadorCarga, Nroindicacion, TipoDieta
                ) VALUES (@p0, @p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8)
            `;
            
            await executeQuery(insertDieta, [
                { value: nextValor },
                { value: data.NumeroVisita },
                { value: convertirFechaAClarion(fechaCargaYmd) },
                { value: convertirHoraAClarion(horaIndicada) },
                { value: limitLength(data.Observaciones || '', 255) },
                { value: data.ProfesionalAsiste },
                { value: data.OperadorCarga },
                { value: nroIndicacion },
                { value: data.Codigo }
            ]);
            console.log("[DIETA INSERTADA] correctamente");
        }
        
        return nueva; // incluye NroIndicacion y los campos ISO auxiliares
    } catch (error) {
        console.error("[ERROR EN INSERT]", error);
        console.error("[DATOS QUE CAUSARON ERROR]", sd);
        throw error;
    }
};

const deleteIndicacion = async (nroIndicacion) => {
    // Primero los adicionales (Clarion: NroAdicional = nº del padre), luego la principal.
    await executeQuery(
        `DELETE FROM imInterIndMedicas WHERE NroAdicional = @param0`,
        [{ value: nroIndicacion }],
    );
    await executeQuery(
        `DELETE FROM imInterIndMedicas WHERE NroIndicacion = @param0`,
        [{ value: nroIndicacion }],
    );
};

/**
 * Elimina una indicación hija (adicional) sin validaciones de padre
 * @param {number} nroIndicacion - Número de indicación hija a eliminar
 */
const deleteIndicacionHija = async (nroIndicacion) => {
    // Verificar que sea realmente una indicación hija (tiene NroAdicional > 0)
    const checkHija = `
SELECT NroAdicional
FROM imInterIndMedicas
WHERE NroIndicacion = @param0
`;
    const checkParams = [{ value: nroIndicacion }];
    const result = await executeQuery(checkHija, checkParams);
    
    if (result.length === 0) {
        throw new Error('La indicación no existe');
    }
    
    if (!result[0].NroAdicional || result[0].NroAdicional === 0) {
        throw new Error('Esta no es una indicación adicional. Use el endpoint de eliminación normal.');
    }
    
    const sql = `
DELETE FROM imInterIndMedicas
WHERE NroIndicacion = @param0
`;
    const params = [{ value: nroIndicacion }];
    await executeQuery(sql, params);
    
    console.log(`✅ Indicación hija ${nroIndicacion} eliminada correctamente`);
};

const crearIndicacionHija = async (data) => {
    // Validar que la indicación padre existe y es realmente un padre
    const sqlValidarPadre = `
SELECT NroIndicacion, NumeroVisita, NroAdicional, IdSector
FROM imInterIndMedicas
WHERE NroIndicacion = @param0
  AND (NroAdicional IS NULL OR NroAdicional = 0)
`;
    const validarParams = [{ value: data.nroIndicacionPadre }];
    const padreRows = await executeQuery(sqlValidarPadre, validarParams);
    
    if (padreRows.length === 0) {
        throw new Error('La indicación padre no existe o no es una indicación padre válida');
    }
    
    const padre = padreRows[0];
    const fechaHijaYmd = fechaCalendarioArgentina();
    const horaHija = horaWallArgentina(true);
    const { assertCargaAntesDeEgreso } = require('../utils/visitaEstado');
    const estadoVisitaHija = await assertCargaAntesDeEgreso(
        padre.NumeroVisita,
        fechaHijaYmd,
        horaHija,
    );
    
    // Obtener próximo NroIndicacion
    const sqlProximoNro = `
SELECT ISNULL(MAX(NroIndicacion), 0) + 1 AS ProximoNro
FROM imInterIndMedicas
`;
    const proximoRows = await executeQuery(sqlProximoNro, []);
    const proximoNro = proximoRows[0].ProximoNro;
    
    // Preparar datos para inserción
    const fechaCarga = convertirFechaAClarion(fechaHijaYmd);
    const horaCarga = convertirHoraAClarion(horaHija);
    
    // ✅ COMPATIBILIDAD CLARION: Usar 0 en lugar de NULL para campos numéricos
    // y strings vacíos en lugar de NULL para campos de texto.
    const sd = {
        NroIndicacion: proximoNro,
        NumeroVisita: padre.NumeroVisita,
        NroAdicional: data.nroIndicacionPadre || 0,
        FechaCarga: fechaCarga,
        HoraCarga: horaCarga,
        OperadorCarga: toNumberOrNull(data.operadorCarga) || 0,
        ProfesionalAsiste: toNumberOrNull(data.profesionalAsiste) || 0,
        TipoIndicacion: toNumberOrNull(data.tipoIndicacion) || 0,
        Codigo: toNumberOrNull(data.codigo) || 0,
        CantidadIndicada: data.cantidadIndicada == null ? 0 : Number(data.cantidadIndicada),
        TipoUnidad: limitLength(data.tipoUnidad, 5) || "",
        Frecuencia: limitLength(data.frecuencia, 20) || "",
        Observaciones: limitLength(data.observaciones, 255) || "",
        IdSector: padre.IdSector || "",
        Estado: estadoVisitaHija?.egresada ? null : 'N',
        Cantidad: data.cantidadIndicada == null ? 0 : Number(data.cantidadIndicada),
        AliasMedicamento: limitLength(data.aliasMedicamento, 50) || "",
    };
    
    const sql = `
INSERT INTO imInterIndMedicas (
    NroIndicacion, NumeroVisita, NroAdicional, FechaCarga, HoraCarga,
    OperadorCarga, ProfesionalAsiste, TipoIndicacion, Codigo,
    CantidadIndicada, TipoUnidad, Frecuencia, Observaciones,
    IdSector, Estado, Cantidad, AliasMedicamento
) VALUES (
    @p0, @p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8, @p9, @p10, @p11, @p12, @p13, @p14, @p15, @p16
)
`;
    
    const params = [
        { value: sd.NroIndicacion },
        { value: sd.NumeroVisita },
        { value: sd.NroAdicional },
        { value: sd.FechaCarga },
        { value: sd.HoraCarga },
        { value: sd.OperadorCarga },
        { value: sd.ProfesionalAsiste },
        { value: sd.TipoIndicacion },
        { value: sd.Codigo },
        { value: sd.CantidadIndicada },
        { value: sd.TipoUnidad },
        { value: sd.Frecuencia },
        { value: sd.Observaciones },
        { value: sd.IdSector },
        { value: sd.Estado },
        { value: sd.Cantidad },
        { value: sd.AliasMedicamento },
    ];
    
    try {
        await executeQuery(sql, params);
        console.log('✅ Indicación hija creada:', proximoNro, 'para padre:', data.nroIndicacionPadre);
        return {
            nroIndicacion: proximoNro,
            nroAdicional: data.nroIndicacionPadre,
        };
    } catch (error) {
        console.error('❌ Error al crear indicación hija:', error);
        console.error('[DATOS QUE CAUSARON ERROR]', sd);
        throw error;
    }
};

const getIndicacionById = async (nroIndicacion) => {
    const sql = `
SELECT 
    iim.NroIndicacion,
    iim.NumeroVisita,
    iim.NroAdicional,
    CONVERT(varchar(10), DATEADD(DAY, CAST(iim.FechaCarga AS int), '1800-12-28'), 23) AS FechaCarga,
    CONVERT(varchar(8), DATEADD(SECOND, iim.HoraCarga / 100, '00:00:00'), 108) AS HoraCarga,    
    iim.OperadorCarga,
    iim.ProfesionalAsiste,
    ISNULL(${SQL_NOMBRE_PROFESIONAL}, '') AS ProfesionalNombre,
    CONVERT(varchar(10), DATEADD(DAY, iim.FechaCumplido, '1800-12-28'), 23) AS FechaCumplido,
    CONVERT(varchar(8), DATEADD(SECOND, iim.HoraCumplido / 100, '00:00:00'), 108) AS HoraCumplido, 
   
    CONVERT(varchar(10), DATEADD(DAY, iim.FechaProximo, '1800-12-28'), 23) AS FechaProximo,
    CONVERT(varchar(8), DATEADD(SECOND, iim.HoraProximo / 100, '00:00:00'), 108) AS HoraProximo,    

    CONVERT(varchar(10), DATEADD(DAY, iim.FechaRevision, '1800-12-28'), 23) AS FechaRevision,
    CONVERT(varchar(8), DATEADD(SECOND, iim.HoraRevision / 100, '00:00:00'), 108) AS HoraRevision,  
    iim.TipoIndicacion,
    tit.Tipo as TipoIndicacionCodigo,
    tit.Descripcion as TipoIndicacionDescripcion,
    iim.Codigo,
    iim.CantidadIndicada,
    iim.TipoUnidad,
    iim.Frecuencia,
    fa.Intervalo as Intervalo,      
    iim.Cantidad,
    iim.Observaciones,
    iim.FechaExpiro,     
    iim.HoraExpiro,       
    iim.Orden,
    iim.Estado,
    iim.CantidadPorTurno,
    iim.CantidadEntregada,
    iim.ParaFechaEntrega,
    iim.FormaAdicional,
    iim.NroIndicacionAnterior,
    iim.IdSector,
    iim.AliasMedicamento,
    iim.ExcluidoDeEntrega,
    CASE 
        WHEN tit.Tipo = 'M' THEN COALESCE(v.Alias, v.Descripcion, iim.AliasMedicamento)
        WHEN tit.Tipo = 'C' THEN tc.Descripcion
        WHEN tit.Tipo = 'D' THEN td.Descripcion
        WHEN tit.Tipo = 'A' THEN ca.Descripcion
        ELSE iim.AliasMedicamento
    END AS DescripcionIndicacion,
    v.TipoMedicamento AS VademecumTipoMedicamento
FROM imInterIndMedicas iim
${SQL_APPLY_PERSONAL_PROFESIONAL}
LEFT JOIN imFrecuenciasAdmin fa ON iim.Frecuencia = fa.Valor
LEFT JOIN imInterTipoIndicacion tit ON iim.TipoIndicacion = tit.Valor
LEFT JOIN imInterTipoControles tc ON tit.Tipo = 'C' AND iim.Codigo = tc.Valor
LEFT JOIN imTipoDieta td ON tit.Tipo = 'D' AND iim.Codigo = td.Valor
LEFT JOIN imInterCtrlAsistenciales ca ON tit.Tipo = 'A' AND iim.Codigo = ca.Valor
LEFT JOIN imVademecum v ON tit.Tipo = 'M' AND iim.Codigo = v.Troquel
WHERE iim.NroIndicacion = @param0
  AND (iim.NroAdicional IS NULL OR iim.NroAdicional = 0)
`;
    const params = [{ value: nroIndicacion }];
    const rows = normalizarFilas(await executeQuery(sql, params));
    const indicacionPadre = rows[0] || null;
    
    if (!indicacionPadre) return null;
    
    // Obtener indicaciones hijas (donde NroAdicional = NroIndicacion del padre)
    const sqlHijas = `
SELECT 
    iim.NroIndicacion,
    iim.NroAdicional,
    iim.CantidadIndicada AS Cantidad,
    iim.TipoUnidad,
    iim.AliasMedicamento,
    iim.Observaciones,
    iim.Frecuencia,
    iim.Codigo,
    iim.FormaAdicional,
    tit.Tipo as TipoIndicacion,
    v.TipoMedicamento,
    CASE 
        WHEN tit.Tipo = 'M' THEN COALESCE(v.Alias, v.Descripcion, iim.AliasMedicamento)
        WHEN tit.Tipo = 'C' THEN tc.Descripcion
        WHEN tit.Tipo = 'D' THEN td.Descripcion
        WHEN tit.Tipo = 'A' THEN ca.Descripcion
        ELSE iim.AliasMedicamento
    END AS DescripcionIndicacion
FROM imInterIndMedicas iim
LEFT JOIN imInterTipoIndicacion tit ON iim.TipoIndicacion = tit.Valor
LEFT JOIN imInterTipoControles tc ON tit.Tipo = 'C' AND iim.Codigo = tc.Valor
LEFT JOIN imTipoDieta td ON tit.Tipo = 'D' AND iim.Codigo = td.Valor
LEFT JOIN imInterCtrlAsistenciales ca ON tit.Tipo = 'A' AND iim.Codigo = ca.Valor
LEFT JOIN imVademecum v ON tit.Tipo = 'M' AND iim.Codigo = v.Troquel
WHERE iim.NroAdicional = @param0
ORDER BY iim.NroIndicacion ASC
`;
    const hijasRows = await executeQuery(sqlHijas, params);
    
    // Agregar indicaciones hijas al objeto padre
    const indicacionesHijas = hijasRows.map(h => ({
        nroIndicacion: h.NroIndicacion,
        nroAdicional: h.NroAdicional,
        cantidad: h.Cantidad,
        tipoUnidad: h.TipoUnidad,
        medicamento: h.AliasMedicamento,
        descripcion: h.DescripcionIndicacion,
        observaciones: h.Observaciones,
        frecuencia: h.Frecuencia,
        formaAdicional: normalizarFormaAdicional(h.FormaAdicional, false),
    }));
    
    console.log('🔍 BACKEND - Indicación padre cargada:', indicacionPadre.NroIndicacion);
    console.log('🔍 BACKEND - Indicaciones hijas encontradas:', indicacionesHijas.length);
    
    indicacionPadre.indicacionesHijas = indicacionesHijas;
    
    return indicacionPadre;
};

const updateIndicacion = async (nroIndicacion, data) => {
    // ✅ COMPATIBILIDAD CLARION: Usar 0 en lugar de NULL para campos numéricos
    // y strings vacíos en lugar de NULL para campos de texto.
    const sd = {
        NumeroVisita: toNumberOrNull(data.NumeroVisita) || 0,
        NroAdicional: toNumberOrNull(data.NroAdicional) || 0,

        FechaCarga: data.FechaCarga
            ? convertirFechaAClarion(data.FechaCarga)
            : 0,
        HoraCarga: data.HoraCarga
            ? convertirHoraAClarion(data.HoraCarga)
            : 0,
        OperadorCarga: toNumberOrNull(data.OperadorCarga) || 0,
        ProfesionalAsiste: toNumberOrNull(data.ProfesionalAsiste) || 0,

        FechaCumplido: data.FechaCumplido
            ? convertirFechaAClarion(data.FechaCumplido)
            : 0,
        HoraCumplido: data.HoraCumplido
            ? convertirHoraAClarion(data.HoraCumplido)
            : 0,
        FechaProximo: data.FechaProximo
            ? convertirFechaAClarion(data.FechaProximo)
            : 0,
        HoraProximo: data.HoraProximo
            ? convertirHoraAClarion(data.HoraProximo)
            : 0,
        FechaRevision: data.FechaRevision
            ? convertirFechaAClarion(data.FechaRevision)
            : 0,
        HoraRevision: data.HoraRevision
            ? convertirHoraAClarion(data.HoraRevision)
            : 0,

        TipoIndicacion: toNumberOrNull(data.TipoIndicacion) || 0,
        Codigo: toNumberOrNull(data.Codigo) || 0,

        Cantidad: data.Cantidad == null ? 0 : Number(data.Cantidad),
        TipoUnidad: limitLength(data.TipoUnidad, 5) || "",
        Frecuencia: limitLength(data.Frecuencia, 20) || "",
        Observaciones: limitLength(data.Observaciones, 255) || "",

        FechaExpiro: data.FechaExpiro
            ? convertirFechaAClarion(data.FechaExpiro)
            : 0,
        HoraExpiro: data.HoraExpiro
            ? convertirHoraAClarion(data.HoraExpiro)
            : 0,

        CantidadIndicada:
            data.CantidadIndicada == null
                ? 0
                : Number(data.CantidadIndicada),
        Orden: toNumberOrNull(data.Orden) || 0,
        Estado: limitLength(data.Estado, 1) || "N",
        CantidadPorTurno:
            data.CantidadPorTurno == null
                ? 0
                : Number(data.CantidadPorTurno),
        CantidadEntregada:
            data.CantidadEntregada == null
                ? 0
                : Number(data.CantidadEntregada),

        ParaFechaEntrega: data.ParaFechaEntrega || null, // ÚNICA date real en SQL

        FormaAdicional: limitLength(normalizarFormaAdicional(data.FormaAdicional, true), 15) || "",
        NroIndicacionAnterior: toNumberOrNull(data.NroIndicacionAnterior) || 0,
        IdSector: limitLength(data.IdSector, 4) || "",
        AliasMedicamento: limitLength(data.AliasMedicamento, 50) || "",
        ExcluidoDeEntrega: toBitOrNull(data.ExcluidoDeEntrega) || 0,
    };

    const sql = `
UPDATE imInterIndMedicas
SET
  NumeroVisita        = @p0,
  NroAdicional        = @p1,
  FechaCarga          = @p2,
  HoraCarga           = @p3,
  OperadorCarga       = @p4,
  ProfesionalAsiste   = @p5,

  FechaCumplido       = @p6,
  HoraCumplido        = @p7,
  FechaProximo        = @p8,
  HoraProximo         = @p9,
  FechaRevision       = @p10,
  HoraRevision        = @p11,

  TipoIndicacion      = @p12,
  Codigo              = @p13,
  Cantidad            = @p14,
  TipoUnidad          = @p15,
  Frecuencia          = @p16,
  Observaciones       = @p17,

  FechaExpiro         = @p18,
  HoraExpiro          = @p19,

  CantidadIndicada    = @p20,
  Orden               = @p21,
  Estado              = @p22,
  CantidadPorTurno    = @p23,
  CantidadEntregada   = @p24,

  ParaFechaEntrega    = @p25,
  FormaAdicional      = @p26,
  NroIndicacionAnterior = @p27,
  IdSector            = @p28,
  AliasMedicamento    = @p29,
  ExcluidoDeEntrega   = @p30
WHERE NroIndicacion = @p31
`;

    const params = [
        { value: sd.NumeroVisita }, // @p0
        { value: sd.NroAdicional }, // @p1
        { value: sd.FechaCarga }, // @p2  (Clarion DATE)
        { value: sd.HoraCarga }, // @p3  (Clarion TIME)
        { value: sd.OperadorCarga }, // @p4
        { value: sd.ProfesionalAsiste }, // @p5

        { value: sd.FechaCumplido }, // @p6
        { value: sd.HoraCumplido }, // @p7
        { value: sd.FechaProximo }, // @p8
        { value: sd.HoraProximo }, // @p9
        { value: sd.FechaRevision }, // @p10
        { value: sd.HoraRevision }, // @p11

        { value: sd.TipoIndicacion }, // @p12
        { value: sd.Codigo }, // @p13
        { value: sd.Cantidad }, // @p14 (real)
        { value: sd.TipoUnidad }, // @p15 char(5)
        { value: sd.Frecuencia }, // @p16 varchar(20)
        { value: sd.Observaciones }, // @p17 varchar(255)

        { value: sd.FechaExpiro }, // @p18
        { value: sd.HoraExpiro }, // @p19

        { value: sd.CantidadIndicada }, // @p20 (real)
        { value: sd.Orden }, // @p21 smallint
        { value: sd.Estado }, // @p22 char(1)
        { value: sd.CantidadPorTurno }, // @p23 (real)
        { value: sd.CantidadEntregada }, // @p24 (real)

        { value: sd.ParaFechaEntrega }, // @p25 date (YYYY-MM-DD)
        { value: sd.FormaAdicional }, // @p26 varchar(15)
        { value: sd.NroIndicacionAnterior }, // @p27
        { value: sd.IdSector }, // @p28 varchar(4)
        { value: sd.AliasMedicamento }, // @p29 varchar(50)
        { value: sd.ExcluidoDeEntrega }, // @p30 bit

        { value: nroIndicacion }, // @p31 WHERE
    ];

    await executeQuery(sql, params);
    // Devuelve el registro actualizado con el mismo selector que ya usas:
    return getIndicacionById(nroIndicacion);
};

/**
 * Dejar indicación sin efecto.
 * Clarion: FechaExpiro + HoraExpiro. Web también marca Estado='S'.
 * Registra en Observaciones quién y cuándo lo hizo.
 * @param {number} nroIndicacion
 * @param {{ nombreOperador: string }} meta
 */
const dejarSinEfecto = async (nroIndicacion, meta = {}) => {
	const rows = await executeQuery(
		`
    SELECT TOP 1 NroIndicacion, Estado, FechaExpiro, HoraExpiro, Observaciones
    FROM dbo.imInterIndMedicas
    WHERE NroIndicacion = @p0 AND ISNULL(NroAdicional, 0) = 0
    `,
		[{ value: Number(nroIndicacion) }],
	);
	if (!rows.length) {
		const e = new Error('Indicación no encontrada');
		e.statusCode = 404;
		throw e;
	}
	if (esSinEfecto(rows[0])) {
		const e = new Error('La indicación ya está sin efecto');
		e.statusCode = 400;
		throw e;
	}

	const { fechaCalendarioArgentina, horaWallArgentina } = require('../utils/dateUtils');
	const fechaIso = fechaCalendarioArgentina();
	const horaIso = horaWallArgentina(false);
	const nombre = String(meta.nombreOperador || 'Usuario').trim() || 'Usuario';
	const nota = `Dejada sin efecto por ${nombre} el ${fechaIso} ${horaIso}`;
	const obsPrev = String(rows[0].Observaciones || '').trim();
	const observaciones = limitLength(obsPrev ? `${obsPrev} | ${nota}` : nota, 255);
	const fechaExpiroClarion = convertirFechaAClarion(fechaIso);
	const horaExpiroClarion = convertirHoraAClarion(horaIso.includes(':') && horaIso.split(':').length === 2 ? `${horaIso}:00` : horaIso);

	await executeQuery(
		`
    UPDATE dbo.imInterIndMedicas
    SET Estado = 'S',
        FechaExpiro = @p1,
        HoraExpiro = @p2
    WHERE NroIndicacion = @p0
       OR NroAdicional = @p0
    `,
		[
			{ value: Number(nroIndicacion) },
			{ value: fechaExpiroClarion },
			{ value: horaExpiroClarion },
		],
	);

	await executeQuery(
		`
    UPDATE dbo.imInterIndMedicas
    SET Observaciones = @p1
    WHERE NroIndicacion = @p0
      AND ISNULL(NroAdicional, 0) = 0
    `,
		[
			{ value: Number(nroIndicacion) },
			{ value: observaciones },
		],
	);

	return getIndicacionById(nroIndicacion);
};

const aplicarIndicacion = async (nroIndicacion, data) => {

    try {
        // ✅ NUEVO: Obtener la indicación actual para conocer su frecuencia
        const indicacionActual = await getIndicacionById(nroIndicacion);
        if (!indicacionActual) {
            throw new Error('Indicación no encontrada');
        }

        if (esSinEfecto(indicacionActual)) {
            const e = new Error('No se puede aplicar una indicación dejada sin efecto');
            e.statusCode = 400;
            throw e;
        }

        {
            const nv = Number(indicacionActual.NumeroVisita) || 0;
            if (nv > 0) {
                const { assertCargaEnRangoVisita } = require('../utils/visitaEstado');
                await assertCargaEnRangoVisita(
                    nv,
                    data.fechaCumplido
                        ? String(data.fechaCumplido).slice(0, 10)
                        : null,
                    data.horaCumplido != null ? String(data.horaCumplido) : null,
                );
            }
        }

        // ✅ NUEVO: Detectar si es única vez por frecuencia
        const frecuenciaUpper = indicacionActual.Frecuencia ? indicacionActual.Frecuencia.toUpperCase().trim() : '';
        const esUnicaVez = normalizarEstadoIndicacion(indicacionActual.Estado) === 'U' || 
                          frecuenciaUpper.includes('UNICA VEZ') || 
                          frecuenciaUpper.includes('ÚNICA VEZ') ||
                          frecuenciaUpper.includes('POR UNICA');

        // ✅ NUEVO: Validar que indicaciones de única vez no se apliquen más de una vez
        if (esUnicaVez && indicacionActual.FechaCumplido && indicacionActual.FechaCumplido !== '1800-12-28') {
            throw new Error('Esta indicación es de única vez y ya fue aplicada anteriormente');
        }
        
        // ✅ NUEVO: Obtener intervalo de la frecuencia (solo si NO es única vez)
        const intervaloMinutos = esUnicaVez ? null : await obtenerIntervaloFrecuencia(indicacionActual.Frecuencia);
        
        // ✅ NUEVO: Calcular próxima aplicación automáticamente si se está aplicando
        let fechaProximoCalculada = null;
        let horaProximoCalculada = null;
        
        if (!esUnicaVez && data.fechaCumplido && data.horaCumplido && intervaloMinutos) {
            const fechaCumplidoClarion = convertirFechaAClarion(data.fechaCumplido);
            const horaCumplidoClarion = convertirHoraAClarion(data.horaCumplido);
            
            const resultado = calcularProximaAplicacion(
                fechaCumplidoClarion,
                horaCumplidoClarion,
                intervaloMinutos
            );
            
            fechaProximoCalculada = resultado.fechaProximo;
            horaProximoCalculada = resultado.horaProximo;
            
            console.log(`[APLICAR INDICACIÓN ${nroIndicacion}] Próxima aplicación calculada:`, {
                fechaCumplido: data.fechaCumplido,
                horaCumplido: data.horaCumplido,
                intervaloMinutos,
                fechaProximo: fechaProximoCalculada,
                horaProximo: horaProximoCalculada
            });
        } else if (esUnicaVez) {
            console.log(`[APLICAR INDICACIÓN ${nroIndicacion}] Es única vez - NO se calcula próxima aplicación`);
        }

        // Construir el UPDATE dinámicamente - solo campos que vienen en data
        const fieldsToUpdate = [];
        const params = [];
        let paramIndex = 0;

        // Siempre actualizar estos campos si vienen
        if (data.fechaCumplido) {
            fieldsToUpdate.push(`FechaCumplido = @p${paramIndex}`);
            params.push({ value: convertirFechaAClarion(data.fechaCumplido) });
            paramIndex++;
        }

        if (data.horaCumplido) {
            fieldsToUpdate.push(`HoraCumplido = @p${paramIndex}`);
            params.push({ value: convertirHoraAClarion(data.horaCumplido) });
            paramIndex++;
        }

        // ✅ MODIFICADO: Usar valores calculados automáticamente si existen
        if (fechaProximoCalculada !== null) {
            fieldsToUpdate.push(`FechaProximo = @p${paramIndex}`);
            params.push({ value: fechaProximoCalculada });
            paramIndex++;
        } else if (data.fechaProximo) {
            fieldsToUpdate.push(`FechaProximo = @p${paramIndex}`);
            params.push({ value: convertirFechaAClarion(data.fechaProximo) });
            paramIndex++;
        }

        if (horaProximoCalculada !== null) {
            fieldsToUpdate.push(`HoraProximo = @p${paramIndex}`);
            params.push({ value: horaProximoCalculada });
            paramIndex++;
        } else if (data.horaProximo) {
            fieldsToUpdate.push(`HoraProximo = @p${paramIndex}`);
            params.push({ value: convertirHoraAClarion(data.horaProximo) });
            paramIndex++;
        }

        // ✅ NUEVO: Actualizar FechaRevision/HoraRevision con la aplicación anterior
        if (indicacionActual.FechaCumplido && indicacionActual.FechaCumplido !== '1800-12-28') {
            fieldsToUpdate.push(`FechaRevision = @p${paramIndex}`);
            params.push({ value: convertirFechaAClarion(indicacionActual.FechaCumplido) });
            paramIndex++;
        }

        if (indicacionActual.HoraCumplido && indicacionActual.HoraCumplido !== '00:00:00') {
            fieldsToUpdate.push(`HoraRevision = @p${paramIndex}`);
            params.push({ value: convertirHoraAClarion(indicacionActual.HoraCumplido) });
            paramIndex++;
        }

        if (data.observaciones !== undefined) {
            fieldsToUpdate.push(`Observaciones = @p${paramIndex}`);
            params.push({ value: limitLength(data.observaciones, 255) || "" });
            paramIndex++;
        }

        // NO actualizar ProfesionalAsiste al aplicar: es el médico/indicador original.
        // Quién aplica queda en OperadorCarga/Profesional de imInterCtrl*.

        if (data.cantidadIndicada) {
            fieldsToUpdate.push(`CantidadIndicada = @p${paramIndex}`);
            params.push({ value: Number(data.cantidadIndicada) });
            paramIndex++;
        }

        // Solo hacer el UPDATE si hay campos para actualizar
        if (fieldsToUpdate.length === 0) {
            console.log("No hay campos para actualizar en la indicación principal");
            return;
        }

        // Agregar el WHERE al final
        params.push({ value: nroIndicacion });

        const updateIndicacion = `
        UPDATE dbo.imInterIndMedicas 
        SET ${fieldsToUpdate.join(', ')}
        WHERE NroIndicacion = @p${paramIndex}
    `;


        await executeQuery(updateIndicacion, params);

        // ✅ Insertar en tablas secundarias según el tipo de indicación
        const dateCarga = new Date();

        if (data.tipoIndicacion === "C") {
        const controlData = {
            NroIndicacion: nroIndicacion,
            NumeroVisita: data.numeroVisita,

            // Convertir fechas y horas a formato Clarion
            FechaCarga: data.fechaCumplido ? convertirFechaAClarion(fechaCalendarioArgentina(dateCarga)) : null,
            HoraCarga: data.horaCumplido ? convertirHoraAClarion(horaWallArgentina(true, dateCarga)) : null,
            FechaControl: data.fechaCumplido ? convertirFechaAClarion(data.fechaCumplido) : null,
            HoraControl: data.horaCumplido ? convertirHoraAClarion(data.horaCumplido) : null,

            // Campos de control - solo incluir si tienen valor
            Pulso: data.control.pulso ? toNumberOrNull(data.control.pulso) : null,
            Maximo: data.control.presionArterialMax ? toNumberOrNull(data.control.presionArterialMax) : null,
            Minimo: data.control.presionArterialMin ? toNumberOrNull(data.control.presionArterialMin) : null,
            FrecuenciaRespiratoria: data.control.frResp ? toNumberOrNull(data.control.frResp) : null,
            Axilar: data.control.temperaturaAxilar ? parseFloat(data.control.temperaturaAxilar) : null,
            Rectal: data.control.temperaturaRectal ? parseFloat(data.control.temperaturaRectal) : null,
            Observaciones: limitLength(data.observaciones || '', 255),
            Nroindicacion: nroIndicacion, // Parece que hay dos campos similares
            Hgt: data.control.glucemia ? toNumberOrNull(data.control.glucemia) : null,
            IdSector: limitLength(data.sector || '', 4),
            // PAMedia se calcula con máx/mín; si no hay ambas se conserva la informada
            PAMedia: resolverPresionMedia({
                presionMax: data.control.presionArterialMax,
                presionMin: data.control.presionArterialMin,
                presionMedia: data.control.presionArterialMedia,
            }) || null,
            Saturometria: data.control.saturometria ? toNumberOrNull(data.control.saturometria) : null,
            Peso: null, // No viene del frontend por ahora
            Talla: null, // No viene del frontend por ahora
            IdTurno: null, // Se puede calcular o venir de contexto
        };

        const insertControl = `
        INSERT INTO dbo.imInterCtrlFrecuente (
            NumeroVisita, FechaCarga, HoraCarga, FechaControl, HoraControl,
            Pulso, Maximo, Minimo, FrecuenciaRespiratoria,
            Axilar, Rectal, Observaciones, Nroindicacion,
            Hgt, IdSector, PAMedia, Saturometria, Peso, Talla, IdTurno, Profesional, OperadorCarga
        ) VALUES (
            @p0, @p1, @p2, @p3, @p4, @p5, @p6, @p7,
            @p8, @p9, @p10, @p11, @p12, @p13, @p14, @p15, @p16, @p17, @p18, @p19, @p20, @p21
        )
    `;

        const controlParams = [
            { value: controlData.NumeroVisita },
            { value: controlData.FechaCarga },
            { value: controlData.HoraCarga },
            { value: controlData.FechaControl },
            { value: controlData.HoraControl },
            { value: controlData.Pulso },
            { value: controlData.Maximo },
            { value: controlData.Minimo },
            { value: controlData.FrecuenciaRespiratoria },
            { value: controlData.Axilar },
            { value: controlData.Rectal },
            { value: controlData.Observaciones },
            { value: controlData.Nroindicacion },
            { value: controlData.Hgt },
            { value: controlData.IdSector },
            { value: controlData.PAMedia },
            { value: controlData.Saturometria },
            { value: controlData.Peso },
            { value: controlData.Talla },
            { value: controlData.IdTurno },
            // Profesional = matrícula/ValorPersonal; OperadorCarga = CodOperador (quién aplicó)
            { value: toNumberOrNull(data.profesionalAsiste) },
            { value: toNumberOrNull(data.operadorCarga) },
        ];

        try {
            await executeQuery(insertControl, controlParams);
        } catch (e) {
            console.error(e);
            throw e;
        }
    }

    if (data.tipoIndicacion === "D") {
        console.log("[DATA Dieta]", data);
        // ✅ NUEVO: Obtener el siguiente valor para el campo Valor
        const maxValorResult = await executeQuery('SELECT ISNULL(MAX(Valor), 0) + 1 AS NextValor FROM dbo.imInterCtrlDieta');
        const nextValor = maxValorResult[0]?.NextValor || 1;

        const dietaData = {
            Valor: nextValor,
            NumeroVisita: data.numeroVisita,

            // Fecha/Hora Carga (Servidor) - según tu regla
            // Solo se graba si el front envió una fecha de cumplimiento
            FechaCarga: convertirFechaAClarion(fechaCalendarioArgentina(dateCarga)),
            HoraCarga: convertirHoraAClarion(horaWallArgentina(true, dateCarga)),

            // Fecha/Hora Dieta (Front) - según tu regla
            FechaDieta: data.fechaCumplido ? convertirFechaAClarion(data.fechaCumplido) : null,
            HoraDieta: data.horaCumplido ? convertirHoraAClarion(data.horaCumplido) : null,

            Observaciones: limitLength(data.observaciones || '', 255),
            Profesional: toNumberOrNull(data.profesionalAsiste),
            OperadorCarga: toNumberOrNull(data.operadorCarga),
            Nroindicacion: nroIndicacion,
            TipoDieta: toNumberOrNull(data.dieta.tipoDieta),
        };

        const insertDieta = `
            INSERT INTO dbo.imInterCtrlDieta (
                Valor, NumeroVisita, FechaCarga, HoraCarga, FechaDieta, HoraDieta,
                Observaciones, Profesional, OperadorCarga, Nroindicacion,
                TipoDieta
            ) VALUES (
                @p0, @p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8, @p9, @p10
            )
        `;

        const dietaParams = [
            { value: dietaData.Valor },
            { value: dietaData.NumeroVisita },
            { value: dietaData.FechaCarga },
            { value: dietaData.HoraCarga },
            { value: dietaData.FechaDieta },
            { value: dietaData.HoraDieta },
            { value: dietaData.Observaciones },
            { value: dietaData.Profesional },
            { value: dietaData.OperadorCarga },
            { value: dietaData.Nroindicacion },
            { value: dietaData.TipoDieta }
        ];

        try {
            await executeQuery(insertDieta, dietaParams);
            console.log("Registro de dieta (imInterCtrlDieta) insertado correctamente.");
        } catch (e) {
            console.error("Error al insertar en imInterCtrlDieta:", e);
            throw e; // Relanzar el error para que el try/catch exterior lo maneje
        }
    }

    // ✅ CORREGIDO: Obtener el tipo de indicación desde la BD
    let tipoIndicacion = data.tipoIndicacion;
    if (!tipoIndicacion && indicacionActual) {
        const sqlTipo = `SELECT Tipo FROM imInterTipoIndicacion WHERE Valor = @param0`;
        const tipoResult = await executeQuery(sqlTipo, [{ value: indicacionActual.TipoIndicacion }]);
        tipoIndicacion = tipoResult[0]?.Tipo;
        console.log(`[APLICAR INDICACION] Tipo obtenido de BD: ${tipoIndicacion}`);
    }

    if (tipoIndicacion === "M") {
        console.log("[APLICAR MEDICAMENTO] Insertando en imInterCtrlMedicamento");
        console.log("[DEBUG] Valores recibidos:", {
            profesionalAsiste_data: data.profesionalAsiste,
            operadorCarga_data: data.operadorCarga,
            profesionalAsiste_indicacion: indicacionActual.ProfesionalAsiste,
            operadorCarga_indicacion: indicacionActual.OperadorCarga
        });

        const medicamentoData = {
            NumeroVisita: indicacionActual.NumeroVisita,
            Nroindicacion: nroIndicacion,
            Observaciones: limitLength(data.observaciones || indicacionActual.Observaciones || '', 255),
            // Quién aplicó (sesión), no el médico indicador ni el OperadorCarga original
            Profesional: toNumberOrNull(data.profesionalAsiste),
            OperadorCarga: toNumberOrNull(data.operadorCarga),

            //Fecha
            HoraCarga: convertirHoraAClarion(horaWallArgentina(true, dateCarga)),
            FechaCarga: convertirFechaAClarion(fechaCalendarioArgentina(dateCarga)),
            HoraControl: data.horaCumplido ? convertirHoraAClarion(data.horaCumplido) : null,
            FechaControl: data.fechaCumplido ? convertirFechaAClarion(data.fechaCumplido) : null,

            //Data Medicamento - usar datos de la indicación actual
            Sector: indicacionActual.IdSector,
            Cantidad: indicacionActual.Cantidad,
            CantidadIndicada: indicacionActual.CantidadIndicada,
            TipoUnidad: indicacionActual.TipoUnidad,
        }

        console.log("[DEBUG] Datos finales a insertar:", medicamentoData);

        const insertMedicamento = `
        INSERT INTO dbo.imInterCtrlMedicamento (
            NumeroVisita, Nroindicacion, Observaciones, Profesional, OperadorCarga, HoraCarga, FechaCarga, HoraControl, FechaControl,
            Sector, Cantidad, CantidadIndicada, TipoUnidad, Troquel
        ) Values (
            @p0, @p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8, @p9, @p10, @p11, @p12, @p13
        )
        `;

        const medicamentoParams = [
            { value: medicamentoData.NumeroVisita },
            { value: medicamentoData.Nroindicacion },
            { value: medicamentoData.Observaciones },
            { value: medicamentoData.Profesional },
            { value: medicamentoData.OperadorCarga },
            { value: medicamentoData.HoraCarga },
            { value: medicamentoData.FechaCarga },
            { value: medicamentoData.HoraControl },
            { value: medicamentoData.FechaControl },
            { value: medicamentoData.Sector },
            { value: medicamentoData.Cantidad },
            { value: medicamentoData.CantidadIndicada },
            { value: medicamentoData.TipoUnidad },
            { value: indicacionActual.Codigo }, // ✅ Troquel del medicamento
        ]

        try {
            await executeQuery(insertMedicamento, medicamentoParams);
            console.log("Registro de medicamento (imInterCtrlMedicamento) insertado correctamente.");
            
            // ✅ NUEVO: Buscar y aplicar también las indicaciones adicionales
            const sqlAdicionales = `
                SELECT NroIndicacion, Codigo, CantidadIndicada, Cantidad, TipoUnidad, FormaAdicional, AliasMedicamento
                FROM imInterIndMedicas
                WHERE NroAdicional = @param0
            `;
            const adicionales = await executeQuery(sqlAdicionales, [{ value: nroIndicacion }]);
            
            if (adicionales && adicionales.length > 0) {
                console.log(`[APLICAR MEDICAMENTO] Encontradas ${adicionales.length} indicaciones adicionales`);
                
                for (const adicional of adicionales) {
                    const adicionalData = {
                        NumeroVisita: indicacionActual.NumeroVisita,
                        Nroindicacion: adicional.NroIndicacion,
                        Observaciones: limitLength(data.observaciones || '', 255),
                        Profesional: medicamentoData.Profesional,
                        OperadorCarga: medicamentoData.OperadorCarga,
                        HoraCarga: medicamentoData.HoraCarga,
                        FechaCarga: medicamentoData.FechaCarga,
                        HoraControl: medicamentoData.HoraControl,
                        FechaControl: medicamentoData.FechaControl,
                        Sector: medicamentoData.Sector,
                        Cantidad: adicional.Cantidad,
                        CantidadIndicada: adicional.CantidadIndicada,
                        TipoUnidad: adicional.TipoUnidad,
                        Troquel: adicional.Codigo
                    };
                    
                    const adicionalParams = [
                        { value: adicionalData.NumeroVisita },
                        { value: adicionalData.Nroindicacion },
                        { value: adicionalData.Observaciones },
                        { value: adicionalData.Profesional },
                        { value: adicionalData.OperadorCarga },
                        { value: adicionalData.HoraCarga },
                        { value: adicionalData.FechaCarga },
                        { value: adicionalData.HoraControl },
                        { value: adicionalData.FechaControl },
                        { value: adicionalData.Sector },
                        { value: adicionalData.Cantidad },
                        { value: adicionalData.CantidadIndicada },
                        { value: adicionalData.TipoUnidad },
                        { value: adicionalData.Troquel }
                    ];
                    
                    await executeQuery(insertMedicamento, adicionalParams);
                    console.log(`[APLICAR MEDICAMENTO] Indicación adicional ${adicional.NroIndicacion} insertada (${adicional.AliasMedicamento})`);
                }
            }
        } catch (e) {
            console.error("Error al insertar en imInterCtrlMedicamento:", e);
            throw e; // Relanzar el error para que el try/catch exterior lo maneje
        }
    }

    if (tipoIndicacion === "A") {
        console.log("[APLICAR MEDIDA ASISTENCIAL] Insertando en imFacPracticas");

        const medidaAsistencialData = {
            Numero: 0,
            NumeroVisita: indicacionActual.NumeroVisita,
            ValorSector: data.medidaAsistencial.valorSector,
            CodOperador: toNumberOrNull(data.operadorCarga),
            HoraGraba: convertirHoraAClarion(horaWallArgentina(true, dateCarga)),
            FechaGraba: convertirFechaAClarion(fechaCalendarioArgentina(dateCarga)),
            Observaciones: limitLength(data.observaciones || '', 255),
        }

        const insertMedidaAsistencial = `
        INSERT INTO dbo.imFacPracticas (
            Numero, NumeroVisita, ValorSector, CodOperador, HoraGraba, FechaGraba, Observaciones
        ) VALUES (
            @p0, @p1, @p2, @p3, @p4, @p5, @p6
        )`

        const medidaAsistencialParams = [
            { value: medidaAsistencialData.Numero },
            { value: medidaAsistencialData.NumeroVisita },
            { value: medidaAsistencialData.ValorSector },
            { value: medidaAsistencialData.CodOperador },
            { value: medidaAsistencialData.HoraGraba },
            { value: medidaAsistencialData.FechaGraba },
            { value: medidaAsistencialData.Observaciones }
        ]


        try {
            await executeQuery(insertMedidaAsistencial, medidaAsistencialParams);
            console.log("Registro de medida asistencial (imFacPracticas) insertado correctamente.");
        } catch (e) {
            console.error("Error al insertar en imFacPracticas:", e);
            throw e; // Relanzar el error para que el try/catch exterior lo maneje
        }
    }
    
    } catch (error) {
        console.error("[ERROR APLICAR INDICACION]", error);
        throw error;
    }
};

module.exports = {
    getIndicacionesByVisita,
    obtenerUltimaIndicacionPorVisita,
    obtenerUltimasIndicacionesPorVisita,
    getByVisitaAndDate,
    getInsumosByVisitaAndDate,
    obtenerDatosFormulario,
    nuevaIndicacion,
    deleteIndicacion,
    deleteIndicacionHija,
    getIndicacionById,
    updateIndicacion,
    aplicarIndicacion,
    crearIndicacionHija,
    dejarSinEfecto,
    marcarVistoEnfermeria: vistoEnfermeria.marcarVistoPorVisita,
    listarNuevasEnfermeria: vistoEnfermeria.listarNuevasResumen,
    calcularProximaAplicacion,
    obtenerIntervaloFrecuencia,
};
