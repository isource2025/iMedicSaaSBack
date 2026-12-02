const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middlewares/authJwt.middleware');
const { requirePermiso } = require('../middlewares/requirePermiso.middleware');
const { requireTenant } = require('../middlewares/requireTenant.middleware');
const ctrl = require('../controllers/teleconsulta.controller');

router.use(requireAuth, requireTenant, requirePermiso('TURNOS.AGENDA.CERRAR'));

router.post('/turno/:idTurno', ctrl.abrirPorTurno);
router.post('/:idTeleconsulta/audio', ctrl.subirAudioProfesional);
router.get('/:idTeleconsulta/transcripcion', ctrl.obtenerTranscripcion);
router.post('/:idTeleconsulta/finalizar', ctrl.finalizar);

module.exports = router;
