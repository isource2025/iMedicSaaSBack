/**
 * Manda los errores al detector de bugs (`imedic-bugbot`) en lotes.
 * Sin `BUGBOT_URL` + `BUGBOT_SECRET` no hace nada. Nunca lanza ni demora una respuesta.
 */
const INTERVALO_MS = 3000;
const MAX_LOTE = 50;
const MAX_COLA = 500;
const TIMEOUT_MS = 5000;

const cola = [];
let timer = null;
let enviando = null;

function configurado() {
	return Boolean(process.env.BUGBOT_URL?.trim() && process.env.BUGBOT_SECRET?.trim());
}

function version() {
	const sha = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RENDER_GIT_COMMIT || '';
	return sha ? `back ${sha.slice(0, 7)}` : null;
}

async function enviarLote(fetchImpl = fetch) {
	if (!cola.length || !configurado()) return;
	const lote = cola.splice(0, MAX_LOTE);
	try {
		const r = await fetchImpl(`${process.env.BUGBOT_URL.replace(/\/$/, '')}/reportes`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-bugbot-secret': process.env.BUGBOT_SECRET.trim() },
			body: JSON.stringify({ eventos: lote }),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!r.ok) console.warn('[reporteErrores] bugbot respondió', r.status);
	} catch (e) {
		console.warn('[reporteErrores] no se pudo enviar:', e.message);
		if (cola.length + lote.length <= MAX_COLA) cola.unshift(...lote);
	}
}

/** Vacía la cola ya (lo usa el apagado por caída del proceso). */
function vaciar(fetchImpl) {
	if (timer) {
		clearTimeout(timer);
		timer = null;
	}
	enviando = (enviando || Promise.resolve()).then(() => enviarLote(fetchImpl));
	return enviando;
}

function programar() {
	if (timer) return;
	timer = setTimeout(() => {
		timer = null;
		vaciar().then(() => cola.length && programar());
	}, INTERVALO_MS);
	timer.unref?.();
}

/**
 * @param {{ fuente?: 'back'|'front', tipo?: string, metodo?: string, ruta?: string, status?: number,
 *   mensaje?: string, stack?: string, pantalla?: string, empresa?: number, usuario?: string }} evento
 */
function reportar(evento) {
	if (!configurado() || !evento) return;
	if (cola.length >= MAX_COLA) return;
	cola.push({ fuente: 'back', version: version(), ...evento });
	if (cola.length >= MAX_LOTE) vaciar();
	else programar();
}

function _cola() {
	return cola;
}

module.exports = { reportar, vaciar, configurado, _cola };
