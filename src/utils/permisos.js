/**
 * Matriz de permisos por rol — Fase 2.
 *
 * MODELO JERÁRQUICO:
 *   MODULO  →  SUBMODULO  →  ACCION
 *
 *   Códigos de permiso: 'MODULO.SUBMODULO.ACCION'
 *
 * Acciones canónicas (todas las entidades con CRUD las exponen):
 *   VER, CREAR, EDITAR, ELIMINAR
 * Acciones especiales (donde aplica):
 *   GESTIONAR  (asignaciones, movimientos, configuración)
 *   TRASLADAR  (mover / intercambiar / asignar cama, sin egreso)
 *   APLICAR    (firmar / aplicar indicación)
 *   EXPORTAR   (descargar reportes / tablas)
 *   IMPRIMIR
 *   EDITAR_AJENOS (modificar registros clínicos de otro profesional)
 *   CERRAR     (cerrar turno / dar atención)
 *   LLEGADA    (marcar llegada del paciente en agenda)
 *   MARCAR_VISTO (marcar indicaciones como vistas — enfermería)
 *   VER_TODOS  (bandeja de todos los sectores, no solo el de sesión)
 *   SOLO_PROPIA (alcance forzado a la matrícula del usuario)
 *
 * IMPORTANTE: este archivo está duplicado y sincronizado con
 * `iMedicWSFront/src/app/utils/permisos.ts`. Si se modifica uno, hay que
 * tocar el otro (y luego ejecutar `node scripts/seed_permisos.js` en el
 * back para reflejar los cambios en BD).
 *
 * Roles definidos en imRoles (IDs fijos):
 *   1 = ADMIN (administrador del sistema),
 *   2 = MEDICO, 3 = ENFERMERO,
 *   4 = ADMINISTRATIVO (ver todo; gestiona pacientes; sin escritura clínica),
 *   5 = SUPER_ADMIN, 6 = CARGA_HC, 7 = PANEL_DATOS
 *
 * Un usuario puede tener varios roles: los permisos efectivos son la unión
 * de las plantillas (imPersonalRoles + imPersonal.Rol como principal).
 */

// ============================================================================
// Acciones canónicas
// ============================================================================
const ACCIONES = Object.freeze({
	VER: 'VER',
	CREAR: 'CREAR',
	EDITAR: 'EDITAR',
	ELIMINAR: 'ELIMINAR',
	GESTIONAR: 'GESTIONAR',
	TRASLADAR: 'TRASLADAR',
	APLICAR: 'APLICAR',
	EXPORTAR: 'EXPORTAR',
	IMPRIMIR: 'IMPRIMIR',
	EDITAR_AJENOS: 'EDITAR_AJENOS',
	CERRAR: 'CERRAR',
	LLEGADA: 'LLEGADA',
	MARCAR_VISTO: 'MARCAR_VISTO',
	VER_TODOS: 'VER_TODOS',
	SOLO_PROPIA: 'SOLO_PROPIA',
	/** Solo admisiones de internación (I/H): reasignar imVisita.IDPACIENTE. */
	CAMBIAR_PACIENTE_INTERNACION: 'CAMBIAR_PACIENTE_INTERNACION',
});

const CRUD = Object.freeze([ACCIONES.VER, ACCIONES.CREAR, ACCIONES.EDITAR, ACCIONES.ELIMINAR]);

/** Agrupación visual/lógica dentro de Internación (matriz y plantillas). */
const ETIQUETA_GRUPO_INTERNACION = Object.freeze({
	operativa: 'Operativa (camas / movimientos)',
	medica: 'Gestión médica',
	enfermeria: 'Gestión enfermería',
	documentacion: 'Documentación',
});

// ============================================================================
// Estructura de módulos (alineada con el sidebar del frontend)
// ============================================================================
const MODULOS = Object.freeze([
	{
		id: 'DASHBOARD',
		label: 'Dashboard',
		path: '/dashboard',
		// Panel de control con métricas de la clínica. Solo está en la plantilla
		// ADMIN: para habilitárselo a otro rol, agregarle 'DASHBOARD.INICIO.VER'.
		submodulos: [
			{ id: 'INICIO', label: 'Inicio', path: '/dashboard', acciones: [ACCIONES.VER] },
		],
	},
	{
		id: 'TURNOS',
		label: 'Turnos',
		submodulos: [
			{
				id: 'AGENDA',
				label: 'Agenda',
				path: '/dashboard/turnos/agenda',
				acciones: [
					...CRUD,
					ACCIONES.LLEGADA,
					ACCIONES.CERRAR,
					ACCIONES.SOLO_PROPIA,
					ACCIONES.GESTIONAR,
				],
			},
			{ id: 'ADMIN',         label: 'Gestión de turnos', path: '/dashboard/turnos/admin',         acciones: [...CRUD, ACCIONES.GESTIONAR] },
			{ id: 'EXCEPCIONES',   label: 'Excepciones',      path: '/dashboard/turnos/excepciones',   acciones: [...CRUD] },
			{ id: 'CONFIGURACION', label: 'Configuración',    path: '/dashboard/turnos/configuracion', acciones: [ACCIONES.VER, ACCIONES.EDITAR, ACCIONES.GESTIONAR] },
			{ id: 'TABLA',         label: 'Tabla de Turnos',  path: '/dashboard/turnos/tabla',         acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
			{ id: 'CONVERSACIONES', label: 'Conversaciones WhatsApp', path: '/dashboard/turnos/chats', acciones: [ACCIONES.VER] },
		],
	},
	{
		id: 'ADMISION',
		label: 'Admisión',
		submodulos: [
			{ id: 'PACIENTES', label: 'Pacientes',          path: '/dashboard/patients',         acciones: [...CRUD] },
			{ id: 'BUSQUEDA',  label: 'Consulta general de admisiones',  path: '/dashboard/admission/search', acciones: [ACCIONES.VER] },
			{
				id: 'NUEVA',
				label: 'Nueva Admisión',
				path: '/dashboard/admission/new',
				acciones: [ACCIONES.CREAR, ACCIONES.CAMBIAR_PACIENTE_INTERNACION],
			},
			{ id: 'TABLA',     label: 'Tabla de Admisiones',path: '/dashboard/admission/tables', acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
		],
	},
	{
		id: 'INTERNACION',
		label: 'Internación',
		submodulos: [
			// —— Operativa ——
			{ id: 'CAMAS',       label: 'Gestión de Camas',     path: '/dashboard/beds',        acciones: [...CRUD, ACCIONES.GESTIONAR], grupo: 'operativa' },
			{ id: 'TABLA',       label: 'Tabla de Internación', path: '/dashboard/beds/tables', acciones: [ACCIONES.VER, ACCIONES.EXPORTAR], grupo: 'operativa' },
			// TRASLADAR = cambio/intercambio/asignación de cama.
			// GESTIONAR = egreso completo + editar último movimiento + trasladar.
			{ id: 'MOVIMIENTOS', label: 'Movimientos / traslados', acciones: [ACCIONES.VER, ACCIONES.TRASLADAR, ACCIONES.GESTIONAR], grupo: 'operativa' },

			// —— Gestión médica (sidebar) ——
			{ id: 'HISTORIA_CLINICA', label: 'Historia clínica',     acciones: [...CRUD], grupo: 'medica' },
			{ id: 'INDICACIONES',     label: 'Indicaciones médicas', acciones: [...CRUD, ACCIONES.APLICAR, ACCIONES.MARCAR_VISTO], grupo: 'medica' },
			{ id: 'EVOLUCIONES',      label: 'Evoluciones médicas',  acciones: [...CRUD], grupo: 'medica' },
			{ id: 'INTERCONSULTAS',   label: 'Interconsultas',       acciones: [...CRUD, ACCIONES.VER_TODOS], grupo: 'medica' },
			{ id: 'ESTUDIOS',         label: 'Pedidos de estudios (bandeja / responder)', acciones: [...CRUD, ACCIONES.VER_TODOS], grupo: 'medica' },
			{ id: 'PROTOCOLOS',       label: 'Protocolos',           acciones: [...CRUD], grupo: 'medica' },
			{ id: 'PROCEDIMIENTOS',   label: 'Procedimientos',       acciones: [...CRUD], grupo: 'medica' },
			{ id: 'EPICRISIS',        label: 'Epicrisis',            acciones: [...CRUD, ACCIONES.IMPRIMIR], grupo: 'medica' },
			// Historial de cambios de la HC. Solo lectura; reservado a ADMIN (excluido de ADMINISTRATIVO).
			{ id: 'AUDITORIA_HC',     label: 'Auditoría de historia clínica', acciones: [ACCIONES.VER], grupo: 'medica' },
			{ id: 'REGISTROS',        label: 'Modificar registros de otro profesional', acciones: [ACCIONES.EDITAR_AJENOS], grupo: 'medica' },

			// —— Gestión enfermería (sidebar) ——
			{ id: 'EVOLUCION_ENFERMERIA', label: 'Evolución de enfermería',    acciones: [...CRUD], grupo: 'enfermeria' },
			{ id: 'SIGNOS_VITALES',       label: 'Controles / signos vitales', acciones: [...CRUD], grupo: 'enfermeria' },
			{ id: 'MEDICACION',           label: 'Medicación suministrada',    acciones: [...CRUD], grupo: 'enfermeria' },
			{ id: 'DIETA',                label: 'Dietas',                     acciones: [...CRUD], grupo: 'enfermeria' },
			{ id: 'BALANCE_HIDRICO',      label: 'Balance hídrico',            acciones: [...CRUD], grupo: 'enfermeria' },
			{ id: 'INSUMOS',              label: 'Insumos',                    acciones: [...CRUD], grupo: 'enfermeria' },
			// Override de autoría solo en secciones de enfermería (no habilita editar lo médico).
			{ id: 'REGISTROS_ENFERMERIA', label: 'Modificar registros de otro profesional', acciones: [ACCIONES.EDITAR_AJENOS], grupo: 'enfermeria' },

			// —— Documentación ——
			{ id: 'ADJUNTOS', label: 'Adjuntos', acciones: [...CRUD], grupo: 'documentacion' },
		],
	},
	{
		id: 'FACTURACION',
		label: 'Facturación',
		submodulos: [
			{ id: 'CONVENIOS',     label: 'Convenios',     path: '/dashboard/billing/convenios',     acciones: [...CRUD] },
			{ id: 'RENDICIONES',   label: 'Rendiciones',   path: '/dashboard/billing/rendiciones',   acciones: [...CRUD, ACCIONES.EXPORTAR, ACCIONES.GESTIONAR] },
			{ id: 'LIQUIDACIONES', label: 'Liquidaciones', path: '/dashboard/billing/liquidaciones', acciones: [...CRUD, ACCIONES.GESTIONAR] },
			{ id: 'PRACTICAS',     label: 'Prácticas',                                                acciones: [...CRUD] },
			{ id: 'TABLA',         label: 'Tabla de Facturación', path: '/dashboard/billing/tables', acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
		],
	},
	{
		id: 'ALMACEN',
		label: 'Almacén',
		submodulos: [
			{ id: 'PRODUCTOS', label: 'Productos', path: '/dashboard/almacen/productos', acciones: [...CRUD, ACCIONES.EXPORTAR] },
			{ id: 'REMITOS',   label: 'Remitos',   path: '/dashboard/almacen/remitos',   acciones: [...CRUD] },
			// GESTIONAR = ajustes de cantidad (comprobante AJU + Stock_Mov).
			{ id: 'STOCK', label: 'Stock', path: '/dashboard/almacen/stock', acciones: [...CRUD, ACCIONES.GESTIONAR, ACCIONES.EXPORTAR] },
			{
				id: 'PROVEEDORES',
				label: 'Proveedores',
				path: '/dashboard/almacen/proveedores',
				acciones: [...CRUD, ACCIONES.EXPORTAR],
			},
			// Circuito imAlmacén (solicitudes → órdenes → actas).
			{ id: 'ARTICULOS',   label: 'Artículos',             acciones: [ACCIONES.VER, ACCIONES.CREAR, ACCIONES.EDITAR] },
			{ id: 'MOVIMIENTOS', label: 'Movimientos',           acciones: [ACCIONES.VER] },
			{ id: 'CONFIG',      label: 'Configuración almacén', acciones: [ACCIONES.VER, ACCIONES.EDITAR] },
			{ id: 'SOLICITUDES', label: 'Solicitudes de provisión', acciones: [ACCIONES.VER, ACCIONES.CREAR, ACCIONES.EDITAR, ACCIONES.GESTIONAR] },
			{ id: 'ORDENES',     label: 'Órdenes de provisión',  acciones: [ACCIONES.VER, ACCIONES.CREAR] },
			{ id: 'ACTAS',       label: 'Actas de recepción',    acciones: [ACCIONES.VER, ACCIONES.CREAR] },
		],
	},
	{
		id: 'REPORTES',
		label: 'Reportes',
		submodulos: [
			{ id: 'ESTADISTICAS', label: 'Estadísticas', path: '/dashboard/reports/estadisticas', acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
			{ id: 'FACTURACION',  label: 'Facturación',  path: '/dashboard/reports/facturacion',  acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
			{ id: 'OCUPACION',    label: 'Ocupación',    path: '/dashboard/reports/ocupacion',    acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
		],
	},
	{
		id: 'CONFIGURACION',
		label: 'Configuración',
		submodulos: [
			{ id: 'PERSONAL', label: 'Personal', path: '/dashboard/personal',         acciones: [...CRUD, ACCIONES.GESTIONAR] },
			// Matriz de permisos: crear roles personalizados y asignarles permisos.
			// Sólo lo incluyen ADMIN y SUPER_ADMIN (plantillas generadas); nunca
			// puede asignarse a un rol personalizado.
			{ id: 'ROLES',    label: 'Matriz de permisos', path: '/dashboard/configuracion/permisos', acciones: [...CRUD] },
			{ id: 'INSTITUCION', label: 'Institución', path: '/dashboard/configuracion/institucion', acciones: [ACCIONES.VER, ACCIONES.EDITAR] },
			{ id: 'OPCGRD', label: 'Opciones de grilla', acciones: [...CRUD] },
		],
	},
	{
		id: 'ASISTENTE',
		label: 'Asistente',
		submodulos: [
			{ id: 'SQL', label: 'Consultas SQL de solo lectura', acciones: [ACCIONES.VER] },
		],
	},
	{
		id: 'PLATAFORMA',
		label: 'Super Admin',
		submodulos: [
			{ id: 'PANEL',      label: 'Panel',       path: '/dashboard/super-admin',                    acciones: [ACCIONES.VER] },
			{ id: 'EMPRESAS',   label: 'Empresas',    path: '/dashboard/super-admin/empresas',         acciones: [...CRUD, ACCIONES.GESTIONAR] },
			{ id: 'USUARIOS',   label: 'Usuarios',    path: '/dashboard/super-admin/usuarios',         acciones: [ACCIONES.VER, ACCIONES.GESTIONAR] },
			{ id: 'ONBOARDING', label: 'Alta de empresa', path: '/dashboard/super-admin/alta', acciones: [ACCIONES.VER, ACCIONES.GESTIONAR] },
			{ id: 'COBRANZA',   label: 'Cobranza',    path: '/dashboard/super-admin/cobranza',         acciones: [ACCIONES.VER, ACCIONES.GESTIONAR, ACCIONES.EXPORTAR] },
			{ id: 'CONFIG',     label: 'Configuración', path: '/dashboard/super-admin/configuracion', acciones: [ACCIONES.VER, ACCIONES.GESTIONAR] },
			{ id: 'SEGURIDAD',  label: 'Seguridad',   path: '/dashboard/super-admin/seguridad',       acciones: [ACCIONES.VER, ACCIONES.GESTIONAR] },
			{ id: 'ANALITICA',  label: 'Analítica',   path: '/dashboard/super-admin/analitica',       acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
			{ id: 'CHATS_IA',   label: 'Chats IA',    path: '/dashboard/super-admin/chats-ia',        acciones: [ACCIONES.VER] },
		],
	},
	{
		id: 'USUARIO',
		label: 'Mi Perfil',
		submodulos: [
			{ id: 'PERFIL',     label: 'Mi Perfil',     path: '/dashboard/profile', acciones: [ACCIONES.VER] },
			{ id: 'PRODUCCION', label: 'Mi Producción',                              acciones: [ACCIONES.VER, ACCIONES.EXPORTAR] },
		],
	},
]);

/** Lista todos los códigos de un submódulo. */
function _todas(modId, subId) {
	const mod = MODULOS.find((m) => m.id === modId);
	if (!mod) return [];
	const sub = mod.submodulos.find((s) => s.id === subId);
	if (!sub) return [];
	return sub.acciones.map((a) => `${modId}.${subId}.${a}`);
}

/** Solo VER en los submódulos del módulo que lo exponen, menos los excluidos. */
function _soloVer(modId, excluir = []) {
	const mod = MODULOS.find((m) => m.id === modId);
	if (!mod) return [];
	return mod.submodulos
		.filter((s) => s.acciones.includes(ACCIONES.VER) && !excluir.includes(s.id))
		.map((s) => `${modId}.${s.id}.${ACCIONES.VER}`);
}

/** Solo VER de un grupo de Internación (médica / enfermería / …). */
function _soloVerGrupo(grupo, excluir = []) {
	const mod = MODULOS.find((m) => m.id === 'INTERNACION');
	if (!mod) return [];
	return mod.submodulos
		.filter(
			(s) =>
				s.grupo === grupo &&
				s.acciones.includes(ACCIONES.VER) &&
				!excluir.includes(s.id),
		)
		.map((s) => `INTERNACION.${s.id}.${ACCIONES.VER}`);
}

function verGestionMedica(excluir = ['AUDITORIA_HC']) {
	return _soloVerGrupo('medica', excluir);
}

function verGestionEnfermeria() {
	return _soloVerGrupo('enfermeria');
}

// ============================================================================
// Plantillas por rol (la matriz)
// ============================================================================
const PLANTILLAS = Object.freeze({
	// ──────────────────────────────────────────────────────────────────────
	// ADMIN — todos los permisos disponibles.
	// ──────────────────────────────────────────────────────────────────────
	ADMIN: Object.freeze(
		MODULOS.filter((m) => m.id !== 'PLATAFORMA').flatMap((m) =>
			m.submodulos.flatMap((s) => s.acciones.map((a) => `${m.id}.${s.id}.${a}`)),
		),
	),

	SUPER_ADMIN: Object.freeze(
		MODULOS.flatMap((m) =>
			m.submodulos.flatMap((s) => s.acciones.map((a) => `${m.id}.${s.id}.${a}`)),
		),
	),

	// ──────────────────────────────────────────────────────────────────────
	// MEDICO — atención clínica completa. Sólo lee secciones de enfermería.
	// ──────────────────────────────────────────────────────────────────────
	MEDICO: Object.freeze([
		// Agenda propia (el back fuerza matricula = req.auth.matricula)
		'TURNOS.AGENDA.VER',
		'TURNOS.AGENDA.CREAR',
		'TURNOS.AGENDA.EDITAR',
		'TURNOS.AGENDA.ELIMINAR',
		'TURNOS.AGENDA.LLEGADA',
		'TURNOS.AGENDA.CERRAR',
		'TURNOS.AGENDA.SOLO_PROPIA',
		'TURNOS.EXCEPCIONES.VER',
		'TURNOS.EXCEPCIONES.CREAR',
		'TURNOS.EXCEPCIONES.EDITAR',
		'TURNOS.EXCEPCIONES.ELIMINAR',
		'TURNOS.CONFIGURACION.VER', // sólo lectura de su propia config
		'TURNOS.TABLA.VER',

		'ADMISION.PACIENTES.VER',
		'ADMISION.PACIENTES.CREAR',
		'ADMISION.PACIENTES.EDITAR',
		'ADMISION.BUSQUEDA.VER',
		'ADMISION.TABLA.VER',

		// Internación: top-level
		'INTERNACION.CAMAS.VER',
		'INTERNACION.CAMAS.GESTIONAR',
		'INTERNACION.TABLA.VER',
		// Funcionalidades clínicas: ámbito médico (CRUD completo)
		..._todas('INTERNACION', 'HISTORIA_CLINICA'),
		// Médico: crea, edita y elimina indicaciones, pero NO las aplica (eso es enfermería)
		'INTERNACION.INDICACIONES.VER',
		'INTERNACION.INDICACIONES.CREAR',
		'INTERNACION.INDICACIONES.EDITAR',
		'INTERNACION.INDICACIONES.ELIMINAR',
		..._todas('INTERNACION', 'EVOLUCIONES'),
		// CRUD sin VER_TODOS (bandeja de todos los sectores es de administración)
		'INTERNACION.INTERCONSULTAS.VER',
		'INTERNACION.INTERCONSULTAS.CREAR',
		'INTERNACION.INTERCONSULTAS.EDITAR',
		'INTERNACION.INTERCONSULTAS.ELIMINAR',
		'INTERNACION.ESTUDIOS.VER',
		'INTERNACION.ESTUDIOS.CREAR',
		'INTERNACION.ESTUDIOS.EDITAR',
		'INTERNACION.ESTUDIOS.ELIMINAR',
		..._todas('INTERNACION', 'PROTOCOLOS'),
		..._todas('INTERNACION', 'PROCEDIMIENTOS'),
		..._todas('INTERNACION', 'EPICRISIS'),
		'INTERNACION.MOVIMIENTOS.VER',
		'INTERNACION.MOVIMIENTOS.TRASLADAR',
		'INTERNACION.MOVIMIENTOS.GESTIONAR',
		// Funcionalidades de enfermería: lectura
		'INTERNACION.EVOLUCION_ENFERMERIA.VER',
		'INTERNACION.SIGNOS_VITALES.VER',
		'INTERNACION.MEDICACION.VER',
		'INTERNACION.DIETA.VER',
		'INTERNACION.BALANCE_HIDRICO.VER',
		'INTERNACION.INSUMOS.VER',
		// Adjuntos: ver/crear + editar/eliminar propios (ownership en API)
		'INTERNACION.ADJUNTOS.VER',
		'INTERNACION.ADJUNTOS.CREAR',
		'INTERNACION.ADJUNTOS.EDITAR',
		'INTERNACION.ADJUNTOS.ELIMINAR',

		'FACTURACION.PRACTICAS.VER',
		'FACTURACION.PRACTICAS.CREAR',

		'REPORTES.ESTADISTICAS.VER',
		'REPORTES.OCUPACION.VER',

		'USUARIO.PERFIL.VER',
		'USUARIO.PRODUCCION.VER',
		'USUARIO.PRODUCCION.EXPORTAR',

		'ASISTENTE.SQL.VER',
	]),

	// ──────────────────────────────────────────────────────────────────────
	// ENFERMERO — control asistencial. Lee lo médico y CRUD lo de enfermería.
	// ──────────────────────────────────────────────────────────────────────
	ENFERMERO: Object.freeze([
		'ADMISION.PACIENTES.VER',
		'ADMISION.BUSQUEDA.VER',

		'INTERNACION.CAMAS.VER',
		'INTERNACION.CAMAS.GESTIONAR',
		// Lectura de lo médico (puede consultar HC, indicaciones, evoluciones)
		'INTERNACION.HISTORIA_CLINICA.VER',
		'INTERNACION.INDICACIONES.VER',
		'INTERNACION.INDICACIONES.APLICAR',  // marcar como aplicada
		'INTERNACION.INDICACIONES.MARCAR_VISTO',
		'INTERNACION.EVOLUCIONES.VER',
		'INTERNACION.INTERCONSULTAS.VER',
		'INTERNACION.ESTUDIOS.VER',
		'INTERNACION.PROTOCOLOS.VER',
		'INTERNACION.PROCEDIMIENTOS.VER',
		'INTERNACION.EPICRISIS.VER',
		'INTERNACION.MOVIMIENTOS.VER',
		'INTERNACION.MOVIMIENTOS.TRASLADAR', // cambio de cama (sin egreso)
		// CRUD de enfermería
		..._todas('INTERNACION', 'EVOLUCION_ENFERMERIA'),
		..._todas('INTERNACION', 'SIGNOS_VITALES'),
		..._todas('INTERNACION', 'MEDICACION'),
		..._todas('INTERNACION', 'DIETA'),
		..._todas('INTERNACION', 'BALANCE_HIDRICO'),
		..._todas('INTERNACION', 'INSUMOS'),
		// Adjuntos: CRUD; ajenos requieren EDITAR_AJENOS (médico o enfermería según sección)
		'INTERNACION.ADJUNTOS.VER',
		'INTERNACION.ADJUNTOS.CREAR',
		'INTERNACION.ADJUNTOS.EDITAR',
		'INTERNACION.ADJUNTOS.ELIMINAR',
		// Sin REGISTROS_ENFERMERIA.EDITAR_AJENOS por defecto: se otorga explícitamente.

		'REPORTES.OCUPACION.VER',

		'USUARIO.PERFIL.VER',
	]),

	// ──────────────────────────────────────────────────────────────────────
	// ADMINISTRATIVO — ve todo (incl. clínica), gestiona pacientes/admisiones/
	// camas/agenda. Internación: VER operativa + médica + enfermería + docs.
	// Sin escritura clínica. ≠ ADMIN.
	// ──────────────────────────────────────────────────────────────────────
	ADMINISTRATIVO: Object.freeze([
		..._soloVer('TURNOS'),
		..._soloVer('ADMISION'),
		..._soloVerGrupo('operativa'),
		...verGestionMedica(['AUDITORIA_HC']),
		...verGestionEnfermeria(),
		..._soloVerGrupo('documentacion'),
		..._soloVer('FACTURACION'),
		// Almacén operativo: catálogo y remitos (sin escritura clínica).
		..._todas('ALMACEN', 'PRODUCTOS'),
		..._todas('ALMACEN', 'REMITOS'),
		'ALMACEN.STOCK.VER',
		'ALMACEN.STOCK.EXPORTAR',
		'ALMACEN.PROVEEDORES.VER',
		'ALMACEN.PROVEEDORES.EXPORTAR',
		// Reportes → Facturación (producción del hospital) muestra montos por
		// profesional y cobertura: queda reservado a ADMIN.
		..._soloVer('REPORTES', ['FACTURACION']),
		'CONFIGURACION.PERSONAL.VER',

		..._todas('ADMISION', 'PACIENTES'),
		'ADMISION.NUEVA.CREAR',
		'ADMISION.NUEVA.CAMBIAR_PACIENTE_INTERNACION',
		'ADMISION.TABLA.EXPORTAR',

		'INTERNACION.CAMAS.CREAR',
		'INTERNACION.CAMAS.EDITAR',
		'INTERNACION.CAMAS.ELIMINAR',
		'INTERNACION.CAMAS.GESTIONAR',
		'INTERNACION.MOVIMIENTOS.TRASLADAR',
		'INTERNACION.MOVIMIENTOS.GESTIONAR',
		'INTERNACION.TABLA.EXPORTAR',

		'TURNOS.AGENDA.CREAR',
		'TURNOS.AGENDA.EDITAR',
		'TURNOS.AGENDA.ELIMINAR',
		'TURNOS.AGENDA.LLEGADA',
		'TURNOS.AGENDA.CERRAR',
		'TURNOS.AGENDA.GESTIONAR',
		'TURNOS.CONVERSACIONES.VER',
		'TURNOS.TABLA.EXPORTAR',

		// Importar el Excel de liquidación de la obra social: es tarea
		// administrativa, aunque el resto de Facturación sea solo lectura.
		'FACTURACION.LIQUIDACIONES.GESTIONAR',

		'USUARIO.PERFIL.VER',
	]),

	// ──────────────────────────────────────────────────────────────────────
	// CARGA_HC — adjuntos + bandeja de pedidos (laboratorio sube resultados).
	// CRUD de adjuntos propios. Ven estudios para cumplir/adjuntar. Sin clínica.
	// ──────────────────────────────────────────────────────────────────────
	CARGA_HC: Object.freeze([
		'ADMISION.PACIENTES.VER',
		'ADMISION.BUSQUEDA.VER',
		'ADMISION.TABLA.VER',

		'INTERNACION.CAMAS.VER',
		'INTERNACION.CAMAS.GESTIONAR',
		'INTERNACION.ESTUDIOS.VER',
		'INTERNACION.ESTUDIOS.CREAR',
		'INTERNACION.ADJUNTOS.VER',
		'INTERNACION.ADJUNTOS.CREAR',
		'INTERNACION.ADJUNTOS.EDITAR',
		'INTERNACION.ADJUNTOS.ELIMINAR',

		'USUARIO.PERFIL.VER',
	]),

	// ──────────────────────────────────────────────────────────────────────
	// PANEL_DATOS — solo el panel de control (/dashboard) y el perfil.
	// Pensado para sumarse a otro rol (multi-rol) desde Personal.
	// ──────────────────────────────────────────────────────────────────────
	PANEL_DATOS: Object.freeze([
		'DASHBOARD.INICIO.VER',
		'USUARIO.PERFIL.VER',
	]),
});

// ============================================================================
// Helpers
// ============================================================================

function _nombreRol(rol) {
	if (!rol) return null;
	const n = typeof rol === 'string' ? rol : rol.nombre || '';
	const up = String(n).trim().toUpperCase();
	return up || null;
}

/** Lista todos los permisos asociados al rol (string[]). */
function permisosDeRol(rol) {
	const n = _nombreRol(rol);
	if (!n) return [];
	const lista = PLANTILLAS[n];
	return lista ? [...lista] : [];
}

/**
 * ¿El rol tiene el permiso indicado?
 *
 * Acepta verificación parcial:
 *   tienePermiso(rol, 'INTERNACION')                    → cualquier sub/acc
 *   tienePermiso(rol, 'INTERNACION.HISTORIA_CLINICA')   → cualquier acción
 *   tienePermiso(rol, 'INTERNACION.HISTORIA_CLINICA.VER')
 */
function tienePermiso(rol, codigo) {
	if (!codigo) return false;
	const lista = permisosDeRol(rol);
	const c = String(codigo);
	if (lista.includes(c)) return true;
	const dots = (c.match(/\./g) || []).length;
	if (dots < 2) {
		const prefijo = c + '.';
		return lista.some((p) => p.startsWith(prefijo));
	}
	return false;
}

function tieneAccesoAModulo(rol, idModulo) {
	const prefijo = `${String(idModulo).toUpperCase()}.`;
	return permisosDeRol(rol).some((p) => p.startsWith(prefijo));
}

function tieneAccesoASubmodulo(rol, idModulo, idSubmodulo) {
	const prefijo = `${String(idModulo).toUpperCase()}.${String(idSubmodulo).toUpperCase()}.`;
	return permisosDeRol(rol).some((p) => p.startsWith(prefijo));
}

/** Árbol MODULOS filtrado a lo que el rol puede ver. */
function modulosVisibles(rol) {
	const permisos = new Set(permisosDeRol(rol));
	const out = [];
	for (const m of MODULOS) {
		const subs = m.submodulos.filter((s) =>
			s.acciones.some((a) => permisos.has(`${m.id}.${s.id}.${a}`)),
		);
		if (subs.length) out.push({ ...m, submodulos: subs });
	}
	return out;
}

/** Devuelve el listado plano de TODOS los códigos definidos en MODULOS. */
function todosLosCodigos() {
	const out = [];
	for (const m of MODULOS) {
		for (const s of m.submodulos) {
			for (const a of s.acciones) out.push({ modulo: m.id, submodulo: s.id, accion: a, codigo: `${m.id}.${s.id}.${a}` });
		}
	}
	return out;
}

module.exports = {
	ACCIONES,
	CRUD,
	MODULOS,
	PLANTILLAS,
	ETIQUETA_GRUPO_INTERNACION,
	verGestionMedica,
	verGestionEnfermeria,
	permisosDeRol,
	tienePermiso,
	tieneAccesoAModulo,
	tieneAccesoASubmodulo,
	modulosVisibles,
	todosLosCodigos,
};
