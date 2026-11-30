/**
 * Facturación > Rendiciones: cabecera (imRendiciones) y su detalle valorizado (imFacDetalle).
 */
const rendicionesService = require('../services/facturacion/rendiciones.service');
const agregarService = require('../services/facturacion/rendicionesAgregar.service');
const { statusDeError, mensajeDeError } = require('../utils/httpError');
const { firma } = require('../identidad/contrato');

const ctx = (req) => ({ actor: req.valorPersonal ?? null, ip: req.ip });

/** Envuelve un handler: responde { success, data } o el error con `detalles`. */
const manejar = (mensajeGenerico, fn) => async (req, res) => {
	try {
		const data = await fn(req);
		return res.json({ success: true, data });
	} catch (error) {
		const status = statusDeError(error);
		if (status >= 500) console.error(`${mensajeGenerico}:`, error);
		return res.status(status).json({
			success: false,
			mensaje: mensajeDeError(error, mensajeGenerico),
			detalles: Array.isArray(error?.detalles) ? error.detalles : undefined,
		});
	}
};

module.exports = {
	catalogos: manejar('Error al obtener los catálogos de rendiciones', () => rendicionesService.catalogos()),
	listar: manejar('Error al listar las rendiciones', (req) => rendicionesService.listar(req.query)),
	exportar: manejar('Error al exportar las rendiciones', (req) => rendicionesService.exportar(req.query)),
	obtener: manejar('Error al obtener la rendición', (req) => rendicionesService.obtener(req.params.id)),
	visitas: manejar('Error al obtener las visitas de la rendición', (req) =>
		rendicionesService.visitas(req.params.id, req.query),
	),
	lineas: manejar('Error al obtener las prestaciones de la rendición', (req) =>
		rendicionesService.lineas(req.params.id, req.query),
	),
	facturas: manejar('Error al obtener las facturas de la rendición', (req) => rendicionesService.facturas(req.params.id)),
	buscarAdmisiones: manejar('Error al buscar admisiones para la rendición', (req) =>
		agregarService.buscarAdmisiones(req.params.id, req.query),
	),
	desgloseAgregar: manejar('Error al valorizar las admisiones', (req) => agregarService.desglose(req.params.id, req.body)),
	confirmarAgregar: manejar('Error al agregar las admisiones a la rendición', (req) =>
		agregarService.confirmar(req.params.id, req.body, ctx(req)),
	),
	quitarAdmision: manejar('Error al quitar la admisión de la rendición', (req) =>
		agregarService.quitarAdmision(req.params.id, req.params.visita, ctx(req)),
	),
	quitarLinea: manejar('Error al quitar la prestación de la rendición', (req) =>
		agregarService.quitarLinea(req.params.id, req.params.idDetalle, ctx(req)),
	),
	reporteResumen: manejar('Error al generar el resumen de la rendición', (req) =>
		rendicionesService.reporteResumen(req.params.id, req.query),
	),
	reporteDetalle: manejar('Error al generar el detalle de la rendición', (req) =>
		rendicionesService.reporteDetalle(req.params.id, req.query),
	),
	reporteProfesional: manejar('Error al generar el reporte por profesional', (req) =>
		rendicionesService.reporteProfesional(req.params.id, req.query),
	),
	profesionales: manejar('Error al listar profesionales de la rendición', (req) =>
		rendicionesService.profesionales(req.params.id),
	),
	reporteProfesionalSumario: manejar('Error al generar el sumario por profesional', (req) =>
		rendicionesService.reporteProfesionalSumario(req.params.id, req.query),
	),
	opcionesPracticaDetalle: manejar('Error al cargar opciones del detalle por práctica', (req) =>
		rendicionesService.opcionesPracticaDetalle(req.params.id),
	),
	reportePracticaDetalle: manejar('Error al generar el detalle por práctica', (req) =>
		rendicionesService.reportePracticaDetalle(req.params.id, req.query),
	),
	reportePracticaResumen: manejar('Error al generar el resumen por práctica', (req) =>
		rendicionesService.reportePracticaResumen(req.params.id, req.query),
	),
	crear: manejar('Error al crear la rendición', (req) => rendicionesService.crear(req.body, ctx(req))),
	actualizar: manejar('Error al guardar la rendición', (req) =>
		rendicionesService.actualizar(req.params.id, req.body, ctx(req)),
	),
	eliminar: manejar('Error al borrar la rendición', (req) => rendicionesService.eliminar(req.params.id, ctx(req))),
};
