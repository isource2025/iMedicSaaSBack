/**
 * Configuración principal de la aplicación Express
 * @module app
 */
const express = require('express');
const dotenv = require('dotenv');
const path = require('path');
const fs = require('fs');
const { configureCors } = require('./middlewares/cors.middleware'); // ✅ ACTIVADO
// Importar middlewares
// const { configureCors } = require('./middlewares/cors.middleware');

// Importar rutas
const authRoutes = require('./routes/auth.routes');
const bedsRoutes = require('./routes/beds.routes');
const patientsRoutes = require('./routes/patients.routes');
const indicacionesRoutes = require('./routes/indicaciones.routes');
const evolucionesRoutes = require('./routes/evoluciones.routes');
const epicrisisRoutes = require('./routes/epicrisis.routes');
const indicadoresRoutes = require('./routes/indicadores.routes');
const empresaRoutes = require('./routes/empresa.routes');
const catalogsRoutes = require('./routes/catalogs.routes');
const disposicionEgresoRoutes = require('./routes/disposicionEgreso.routes');
const clasePacienteRoutes = require('./routes/clasePaciente.routes');
const provinciaRoutes = require('./routes/provincias.routes');
const localidadesRoutes = require('./routes/localidades.routes');
const sexoRoutes = require('./routes/sexo.routes');
const localidadRoutes = require('./routes/localidad.routes');
const opcGrdRoutes = require('./routes/opcGrd.routes');
const renaperRoutes = require('./routes/renaper.routes');
// Catálogos individuales
const razaRoutes = require('./routes/raza.routes');
const idiomasISORoutes = require('./routes/idiomasISO.routes');
const religionRoutes = require('./routes/religion.routes');
const feriadosTablaRoutes = require('./routes/feriadosTabla.routes');
const grupoEtnicoRoutes = require('./routes/grupoEtnico.routes');
const estadoMilitarRoutes = require('./routes/estadoMilitar.routes');
const nacionalidadRoutes = require('./routes/nacionalidad.routes');
const parentescoRoutes = require('./routes/parentesco.routes');
const requisitoRoutes = require('./routes/requisito.routes');
const rolContactoRoutes = require('./routes/rolContacto.routes');
const tipoAdmisionRoutes = require('./routes/tipoAdmision.routes');
const tipoPacienteRoutes = require('./routes/tipoPaciente.routes');
const diagnosticoRoutes = require('./routes/diagnostico.routes');
const provinciaCrudRoutes = require('./routes/provincia.routes');
const clientesRequisitosRoutes = require('./routes/clientesRequisitos.routes');
const catalogoSqlRoutes = require('./routes/catalogoSql.routes');
const dadorOrganosRoutes = require('./routes/dadorOrganos.routes');
const coberturaRoutes = require('./routes/cobertura.routes');
const visitaMovimientosRoutes = require('./routes/visitaMovimientos.routes');
const estadoAmbulatorioRoutes = require('./routes/estadoAmbulatorio.routes');
const estadosCivilesRoutes = require('./routes/estadoCivil.routes.js');
const medicacionControlRoutes = require('./routes/medicacionControl.routes');
const controlesFrecuentesRoutes = require('./routes/controlesFrecuentes.routes');
const evolucionEnfermeriaRoutes = require('./routes/evolucionEnfermeria.routes');
const balanceHidricoRoutes = require('./routes/balanceHidrico.routes');
const dietaControlRoutes = require('./routes/dietaControl.routes');
const actualizacionRoutes = require('./routes/actualizacion.routes');
const hcIngresoRoutes = require('./routes/hcIngreso.routes');
const auditoriaHciRoutes = require('./routes/auditoriaHci.routes');
const hciRoutes = require('./routes/hci.routes');
const adjuntosRoutes = require('./routes/adjuntos.routes');
const signosVitalesRoutes = require('./routes/signosVitales.routes');
const usersRoutes = require('./routes/users.routes');
const laboratoriosRoutes = require('./routes/laboratorios.routes');
const estudiosRoutes = require('./routes/estudios.routes');
const pacsRoutes = require('./routes/pacs.routes');
const solicitudesEstudiosRoutes = require('./routes/solicitudesEstudios.routes');
const procedimientosRoutes = require('./routes/procedimientos.routes');
const protocolosRoutes = require('./routes/protocolos.routes');
const interconsultasRoutes = require('./routes/interconsultas.routes');
const sectoresRoutes = require('./routes/sectores.routes');
const notificacionesRoutes = require('./routes/notificaciones.routes');
const admissionSearchRoutes = require('./routes/admissionSearch.routes');
const admissionNuevaRoutes = require('./routes/admissionNueva.routes');
const admisionesVigentesRoutes = require('./routes/admisionesVigentes.routes');
const visitaAcompanantesRoutes = require('./routes/visitaAcompanantes.routes');
const rendicionesRoutes = require('./routes/rendiciones.routes');
const liquidacionImportRoutes = require('./routes/liquidacionImport.routes');
const conveniosRoutes = require('./routes/convenios.routes');
const personalRoutes = require('./routes/personal.routes');
const firmasRoutes = require('./routes/firmas.routes');
const miPerfilRoutes = require('./routes/miPerfil.routes');
const rolesRoutes = require('./routes/roles.routes');
const permisosRoutes = require('./routes/permisos.routes');
const superAdminRoutes = require('./routes/superAdmin.routes');
const agendaConfigRoutes = require('./routes/agendaConfig.routes');
const turnosAdminRoutes = require('./routes/turnosAdmin.routes');
const botIntegrationRoutes = require('./routes/botIntegration.routes');
const botAdminRoutes = require('./routes/botAdmin.routes');
const turneroRoutes = require('./routes/turnero.routes');
const turneroDisplayRoutes = require('./routes/turneroDisplay.routes');
const teleconsultaRoutes = require('./routes/teleconsulta.routes');
const teleconsultaPublicaRoutes = require('./routes/teleconsultaPublica.routes');
const whatsappWebhookRoutes = require('./routes/whatsappWebhook.routes');
const healthRoutes = require('./routes/health.routes');
const almacenRoutes = require('./routes/almacen.routes');
const analyticsRoutes = require('./routes/analytics.routes');
const erroresClienteRoutes = require('./routes/erroresCliente.routes');
const asistente = require('./asistente');
const { whatsappRawBody } = require('./middlewares/whatsappRawBody.middleware');

// Importar conexión a la base de datos
const { connectDB, isPlatformSqlConfigured } = require('./config/database');
const { isAuthCentralEnabled } = require('./config/authCentralDb');

// Cargar variables de entorno
dotenv.config();

const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const { requestTimingMiddleware, instalarRastroConsola } = require('./context/requestTiming');
instalarRastroConsola();
const dashboardRoutes = require('./routes/dashboard.routes');

// Inicializar la aplicación Express
const app = express();
app.set('trust proxy', 1);
app.use(
	helmet({
		contentSecurityPolicy: false,
		crossOriginEmbedderPolicy: false,
	}),
);
app.use(cookieParser());
// Server-Timing (mysql / sqlserver / total) por request — visible en DevTools → Network → Timing.
app.use(requestTimingMiddleware);
// gzip/brotli de respuestas JSON (listas de camas, pacientes, analítica: 5–10x menos bytes).
// SSE (streams) ya se marca con Cache-Control: no-transform, así que compression lo deja pasar.
app.use(
	compression({
		threshold: 1024,
		filter: (req, res) => {
			if (req.headers['x-no-compression']) return false;
			if (/text\/event-stream/i.test(String(res.getHeader('Content-Type') || ''))) return false;
			return compression.filter(req, res);
		},
	}),
);

// Webhook Meta PRIMERO — stream crudo antes de cors/body-parser (firma X-Hub-Signature-256)
app.use('/api/webhook/whatsapp', whatsappRawBody, whatsappWebhookRoutes);

// SQL plataforma: solo precargar pool en modo legacy (sin MySQL auth).
// En Railway/local con AUTH_DB=1 la conexión clínica sale de Empresas por tenant.
if (isPlatformSqlConfigured() && !isAuthCentralEnabled()) {
	connectDB()
		.then(() => {
			console.log('Base de datos plataforma (SQL Server) conectada');
		})
		.catch((err) => {
			console.error('Error de conexión SQL plataforma:', err.message);
		});
} else if (isAuthCentralEnabled()) {
	const { testAuthCentralConnection } = require('./config/authCentralDb');
	testAuthCentralConnection()
		.then(() => console.log('✓ MySQL auth (imPassword / imPersonalEmpresas / Empresas) accesible'))
		.catch((err) => {
			console.error('❌ No se pudo conectar a MySQL auth:', err.message);
		});
}

// Configurar middlewares
configureCors(app); // Configuración CORS (único middleware; evita doble cors con allow-origin *)

// Los lotes de nomenclador de un convenio pueden traer miles de filas.
app.use('/api/convenios', express.json({ limit: '10mb' }));
app.use(express.json()); // UTF-8; textos Clarion/Renaper se reparan en capa de datos
app.use((req, res, next) => {
	res.charset = 'utf-8';
	next();
});
// Soporte para formularios multipart (lo maneja multer en las rutas específicas)

// Asegurar carpetas de uploads
const uploadsDir = path.join(__dirname, '..', 'uploads');
const patientPhotosDir = path.join(uploadsDir, 'patient-photos');
for (const dir of [uploadsDir, patientPhotosDir]) {
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
// Fotos de pacientes: URL firmada (la API la devuelve en FotoURL) o sesión válida.
const { requireMediaAccess, onlyLegacyPhotoPaths } = require('./middlewares/mediaAccess.middleware');
const staticPrivado = { cacheControl: false, dotfiles: 'deny', index: false, redirect: false };
app.use('/uploads', onlyLegacyPhotoPaths, requireMediaAccess, express.static(uploadsDir, staticPrivado)); // legado
app.use('/media/patients', requireMediaAccess, express.static(patientPhotosDir, staticPrivado));

// Configurar rutas
const { apiAuthUnlessPublic } = require('./middlewares/apiAuth.middleware');
const { auditoriaEscrituras } = require('./middlewares/auditoriaEscrituras.middleware');
const { reporteErroresHttp } = require('./middlewares/reporteErrores.middleware');

app.use('/api', reporteErroresHttp);
app.use('/api/auth', authRoutes);
app.use('/api/health', healthRoutes);
// Pantalla pública del turnero (sin JWT) — antes de apiAuthUnlessPublic
app.use('/api/turnero/display', turneroDisplayRoutes);
// Enlace del paciente a la teleconsulta (token firmado, sin JWT de sesión)
app.use('/api/teleconsulta-publica', teleconsultaPublicaRoutes);
// JWT + idEmpresa en contexto (sin esto, /api/beds e indicadores usan DB_* de plataforma y fallan en Railway)
app.use('/api', apiAuthUnlessPublic);
app.use('/api', auditoriaEscrituras);

app.use('/api/beds', bedsRoutes);
app.use('/api/patients', patientsRoutes);
app.use('/api/indicaciones', indicacionesRoutes);
app.use('/api/evoluciones', evolucionesRoutes);
app.use('/api/epicrisis', epicrisisRoutes);
app.use('/api/indicadores', indicadoresRoutes);
app.use('/api/dashboard', dashboardRoutes); // agregado del panel de inicio (1 request en vez de ~10)
app.use('/api/empresa', empresaRoutes);
app.use('/api/catalogs', catalogsRoutes);
app.use('/api/disposiciones-egreso', disposicionEgresoRoutes);
app.use('/api/clases-paciente', clasePacienteRoutes);
app.use('/api/provincias', provinciaRoutes);
app.use('/api/sexo', sexoRoutes);

app.use('/api/localidad', localidadRoutes);
app.use('/api/raza', razaRoutes);
app.use('/api/idiomas-iso', idiomasISORoutes);
app.use('/api/religion', religionRoutes);
app.use('/api/feriados-tabla', feriadosTablaRoutes);
app.use('/api/grupo-etnico', grupoEtnicoRoutes);
app.use('/api/estado-militar', estadoMilitarRoutes);
// Alias en plural: los servicios de catálogos del front usan esta forma.
app.use('/api/grupos-etnicos', grupoEtnicoRoutes);
app.use('/api/estados-militares', estadoMilitarRoutes);
app.use('/api/nacionalidad', nacionalidadRoutes);
app.use('/api/parentesco', parentescoRoutes);
app.use('/api/requisitos', requisitoRoutes);
app.use('/api/rolcontacto', rolContactoRoutes);
app.use('/api/tipoadmision', tipoAdmisionRoutes);
app.use('/api/tipopaciente', tipoPacienteRoutes);
app.use('/api/diagnosticos', diagnosticoRoutes);
// provincias.routes es solo lectura; provincia.routes trae el CRUD.
app.use('/api/provincia', provinciaCrudRoutes);
app.use('/api/clientes-requisitos', clientesRequisitosRoutes);
app.use('/api/catalogos-sql', catalogoSqlRoutes);
app.use('/api/dador-organos', dadorOrganosRoutes);
app.use('/api/admin/opcgrd', opcGrdRoutes); // Ruta protegida para administradores
app.use('/api/renaper', renaperRoutes);
app.use('/api/cobertura', coberturaRoutes);
app.use('/api/visita-movimientos', visitaMovimientosRoutes);
app.use('/api/estados-ambulatorios', estadoAmbulatorioRoutes);
app.use('/api/estados-civiles', estadosCivilesRoutes);
app.use('/api/medicacion-control', medicacionControlRoutes);
app.use('/api/controles-frecuentes', controlesFrecuentesRoutes);
app.use('/api/evolucion-enfermeria', evolucionEnfermeriaRoutes);
app.use('/api/balance-hidrico', balanceHidricoRoutes);
app.use('/api/dieta-control', dietaControlRoutes);
app.use('/api/actualizacion', actualizacionRoutes);
app.use('/api/hc-ingreso', hcIngresoRoutes);
app.use('/api/auditoria-hci', auditoriaHciRoutes);
app.use('/api/hci', hciRoutes);
app.use('/api/adjuntos', adjuntosRoutes);
app.use('/api/signos-vitales', signosVitalesRoutes);
app.use('/api/admin/users', usersRoutes);
app.use('/api/laboratorios', laboratoriosRoutes);
app.use('/api/estudios', estudiosRoutes);
app.use('/api/pacs', pacsRoutes);
app.use('/api/solicitudes-estudios', solicitudesEstudiosRoutes);
app.use('/api/procedimientos', procedimientosRoutes);
app.use('/api/protocolos', protocolosRoutes);
app.use('/api/interconsultas', interconsultasRoutes);
app.use('/api/sectores', sectoresRoutes);
app.use('/api/notificaciones', notificacionesRoutes);
app.use('/api/admission-search', admissionSearchRoutes);
app.use('/api/admision-nueva', admissionNuevaRoutes);
app.use('/api/admisiones-vigentes', admisionesVigentesRoutes);
app.use('/api/visita-acompanantes', visitaAcompanantesRoutes);
app.use('/api/rendiciones', rendicionesRoutes);
app.use('/api/liquidaciones', liquidacionImportRoutes);
app.use('/api/convenios', conveniosRoutes);
app.use('/api/personal', personalRoutes);
app.use('/api/firmas', firmasRoutes);
app.use('/api/mi-perfil', miPerfilRoutes);
app.use('/api/roles', rolesRoutes);
app.use('/api/permisos', permisosRoutes);
app.use('/api/super-admin', superAdminRoutes);
app.use('/api/agenda', agendaConfigRoutes);
app.use('/api/turnos-admin', turnosAdminRoutes);
app.use('/api/integrations/bot', botIntegrationRoutes);
app.use('/api/admin/bot', botAdminRoutes);
app.use('/api/turnero', turneroRoutes);
app.use('/api/teleconsultas', teleconsultaRoutes);
app.use('/api/almacen', almacenRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/errores-cliente', erroresClienteRoutes);
app.use('/api/asistente', asistente.routes);
asistente.bindApp(app);

// Ruta de prueba
app.get('/', (req, res) => {
	res.send('API de iMedicWS funcionando correctamente');
});

// Middleware para manejo de errores global
app.use((err, req, res, next) => {
	console.error('Error en la aplicación:', err.message);
	res.locals.errorParaReporte = err;
	if (process.env.NODE_ENV === 'development') {
		console.error('Stack:', err.stack);
	}
	const tenantCodes = new Set([
		'TENANT_DB_NOT_CONFIGURED',
		'TENANT_DB_DECRYPT_FAILED',
		'TENANT_EMPRESA_NOT_FOUND',
	]);
	const status = tenantCodes.has(err.code) ? 503 : 500;
	res.status(status).json({
		success: false,
		mensaje: err.message || 'Error interno del servidor',
		code: err.code,
		error: process.env.NODE_ENV === 'development' ? err.message : undefined,
	});
});

// Middleware para rutas no encontradas
app.use((req, res) => {
	res.status(404).json({
		success: false,
		mensaje: 'Ruta no encontrada',
	});
});

module.exports = app;
