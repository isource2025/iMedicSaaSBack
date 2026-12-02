const express = require('express');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const ctrl = require('../controllers/botWebchat.controller');

const router = express.Router();

const webchatLimiter = rateLimit({
	windowMs: 60 * 1000,
	max: Number(process.env.BOT_WEBCHAT_RATE_MAX) || 30,
	standardHeaders: true,
	legacyHeaders: false,
	message: { success: false, mensaje: 'Demasiados mensajes. Probá de nuevo en un momento.' },
	keyGenerator: (req) => {
		const ip = ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown');
		const token = String(req.params.token || '').slice(0, 16);
		return `${ip}:${token}`;
	},
});

router.get('/:token', ctrl.infoPublica);
router.post('/:token/mensajes', webchatLimiter, ctrl.mensajePublico);

module.exports = router;
