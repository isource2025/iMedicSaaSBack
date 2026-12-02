/**
 * Enlace del paciente a la teleconsulta (sin login). El token del path es un JWT
 * firmado por el back que fija empresa + teleconsulta; ver teleconsultaJitsi.service.
 */
const express = require('express');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const ctrl = require('../controllers/teleconsulta.controller');

const router = express.Router();

const limitePorEnlace = rateLimit({
	windowMs: 60 * 1000,
	max: Number(process.env.TELECONSULTA_PUBLICA_RATE_MAX) || 30,
	standardHeaders: true,
	legacyHeaders: false,
	message: { success: false, mensaje: 'Demasiadas solicitudes. Intente más tarde.' },
	keyGenerator: (req) =>
		`${ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown')}:${String(req.params.token || '').slice(-16)}`,
});

router.get('/:token', limitePorEnlace, ctrl.abrirPaciente);
router.post('/:token/audio', limitePorEnlace, ctrl.subirAudioPaciente);

module.exports = router;
