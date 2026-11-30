const express = require('express');
const router = express.Router();
const c = require('../controllers/rendiciones.controller');
const { requireTenant } = require('../middlewares/requireTenant.middleware');
const { requirePermiso } = require('../middlewares/requirePermiso.middleware');

router.use(requireTenant);

const ver = requirePermiso('FACTURACION.RENDICIONES.VER');
const crear = requirePermiso('FACTURACION.RENDICIONES.CREAR');
const editar = requirePermiso('FACTURACION.RENDICIONES.EDITAR');
const eliminar = requirePermiso('FACTURACION.RENDICIONES.ELIMINAR');
const exportar = requirePermiso('FACTURACION.RENDICIONES.EXPORTAR');
const gestionar = requirePermiso('FACTURACION.RENDICIONES.GESTIONAR');

// Solo se borran rendiciones vacías (ver docs/FACTURACION_RENDICIONES.md).
router.get('/catalogos', ver, c.catalogos);
router.get('/exportar', exportar, c.exportar);
router.get('/', ver, c.listar);
router.post('/', crear, c.crear);
router.get('/:id', ver, c.obtener);
router.put('/:id', editar, c.actualizar);
router.delete('/:id', eliminar, c.eliminar);
router.get('/:id/visitas', ver, c.visitas);
router.get('/:id/lineas', ver, c.lineas);
router.get('/:id/facturas', ver, c.facturas);
router.get('/:id/agregar/admisiones', gestionar, c.buscarAdmisiones);
router.post('/:id/agregar/desglose', gestionar, c.desgloseAgregar);
router.post('/:id/agregar', gestionar, c.confirmarAgregar);
router.delete('/:id/visitas/:visita', gestionar, c.quitarAdmision);
router.delete('/:id/lineas/:idDetalle', gestionar, c.quitarLinea);
router.get('/:id/reporte-resumen', exportar, c.reporteResumen);
router.get('/:id/reporte-detalle', exportar, c.reporteDetalle);
router.get('/:id/reporte-profesional', exportar, c.reporteProfesional);
router.get('/:id/profesionales', ver, c.profesionales);
router.get('/:id/reporte-profesional-sumario', exportar, c.reporteProfesionalSumario);
router.get('/:id/opciones-practica-detalle', ver, c.opcionesPracticaDetalle);
router.get('/:id/reporte-practica-detalle', exportar, c.reportePracticaDetalle);
router.get('/:id/reporte-practica-resumen', exportar, c.reportePracticaResumen);

module.exports = router;
