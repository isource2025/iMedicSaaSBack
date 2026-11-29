/**
 * Cliente OpenAI Chat Completions para respuestas del bot WhatsApp.
 */
const agenteTrace = require('../utils/botAgenteTrace');

const OPENAI_TIMEOUT_MS = 90000;

function getApiKey() {
	return String(process.env.OPENAI_API_KEY || '').trim();
}

function getModel() {
	return String(process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
}

/** Proyecto OpenAI aparte: la epicrisis no comparte la key del asistente ni del bot. */
function getEpicrisisApiKey() {
	return String(process.env.OPENAI_API_KEY_EPICRISIS || '').trim();
}

function getEpicrisisModel() {
	return String(process.env.OPENAI_MODEL_EPICRISIS || process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
}

function openAiFetch(url, options) {
	return fetch(url, {
		...options,
		signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
	});
}

function isConfigured() {
	return Boolean(getApiKey());
}

function isEpicrisisConfigured() {
	return Boolean(getEpicrisisApiKey());
}

/** chat / chatConHerramientas son del bot: su consumo va a Consumo IA (chatJson lo registra quien la llama). */
function registrarConsumo(data, payload, capa) {
	if (!data?.usage) return;
	require('../asistente/auditoria')
		.registrarConsumoBot({ modelo: data.model || payload.model, usage: data.usage, capa })
		.catch(() => {});
}

/**
 * @param {{ system: string, messages: Array<{ role: 'user'|'assistant', content: string }> }} opts
 * @returns {Promise<string>}
 */
async function chat({ system, messages }) {
	const apiKey = getApiKey();
	if (!apiKey) {
		const err = new Error('OPENAI_API_KEY no configurada');
		err.statusCode = 503;
		throw err;
	}

	const payload = {
		model: getModel(),
		messages: [{ role: 'system', content: system }, ...(messages || [])],
		temperature: Number(process.env.OPENAI_TEMPERATURE || 0.4),
		max_tokens: Number(process.env.OPENAI_MAX_TOKENS || 500),
	};

	const resp = await openAiFetch('https://api.openai.com/v1/chat/completions', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(payload),
	});

	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		const err = new Error(data?.error?.message || `OpenAI error ${resp.status}`);
		err.statusCode = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
		err.openaiError = data?.error || null;
		throw err;
	}
	registrarConsumo(data, payload, 'chat');

	const text = data.choices?.[0]?.message?.content?.trim();
	if (!text) {
		const err = new Error('OpenAI no devolvió contenido');
		err.statusCode = 502;
		throw err;
	}
	return text;
}

/**
 * Chat Completions con function-calling (tools). Devuelve el mensaje crudo del
 * modelo (content + tool_calls) para que el llamador ejecute el bucle de
 * herramientas. No lanza si content viene vacío (puede venir solo tool_calls).
 *
 * @param {{
 *   messages: Array<object>,
 *   tools?: Array<object>,
 *   toolChoice?: 'auto'|'none'|object,
 *   temperature?: number,
 *   maxTokens?: number,
 * }} opts
 * @returns {Promise<{ content: string|null, toolCalls: Array<object>, finishReason: string }>}
 */
async function chatConHerramientas({ messages, tools, toolChoice = 'auto', temperature, maxTokens }) {
	const apiKey = getApiKey();
	if (!apiKey) {
		const err = new Error('OPENAI_API_KEY no configurada');
		err.statusCode = 503;
		throw err;
	}

	const payload = {
		model: getModel(),
		messages: messages || [],
		temperature:
			temperature != null ? temperature : Number(process.env.OPENAI_TEMPERATURE || 0.5),
		max_tokens: maxTokens != null ? maxTokens : Number(process.env.OPENAI_MAX_TOKENS || 600),
	};
	if (Array.isArray(tools) && tools.length) {
		payload.tools = tools;
		payload.tool_choice = toolChoice;
	}

	agenteTrace.logOpenAiRequest({
		capa: 'chatConHerramientas',
		messages: payload.messages,
		tools: payload.tools,
		toolChoice,
		extra: {
			model: payload.model,
			temperature: payload.temperature,
			max_tokens: payload.max_tokens,
		},
	});

	const resp = await openAiFetch('https://api.openai.com/v1/chat/completions', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(payload),
	});

	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		const err = new Error(data?.error?.message || `OpenAI error ${resp.status}`);
		err.statusCode = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
		err.openaiError = data?.error || null;
		throw err;
	}
	registrarConsumo(data, payload, 'chatConHerramientas');

	const choice = data.choices?.[0] || {};
	const msg = choice.message || {};
	const out = {
		content: msg.content ? String(msg.content).trim() : null,
		toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
		finishReason: choice.finish_reason || null,
		rawMessage: msg,
	};

	agenteTrace.logOpenAiResponse({
		capa: 'chatConHerramientas',
		content: out.content,
		toolCalls: out.toolCalls,
		finishReason: out.finishReason,
		usage: data.usage || null,
	});

	return out;
}

function errorOpenAi(resp, data) {
	const err = new Error(data?.error?.message || `OpenAI error ${resp.status}`);
	err.statusCode = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
	err.openaiError = data?.error || null;
	return err;
}

function avisarUso(onUsage, data, modelo) {
	if (typeof onUsage !== 'function' || !data?.usage) return;
	try {
		onUsage({ modelo: data.model || modelo, usage: data.usage });
	} catch (_) {
		/* el consumo nunca debe romper la respuesta */
	}
}

/**
 * Lee la respuesta SSE de Chat Completions (stream: true) acumulando el texto.
 * @returns {Promise<{ content: string, finishReason: string|null, model: string|null, usage: object|null }>}
 */
async function leerStream(resp, onDelta) {
	const decoder = new TextDecoder();
	let buffer = '';
	let content = '';
	let finishReason = null;
	let model = null;
	let usage = null;
	for await (const chunk of resp.body) {
		buffer += decoder.decode(chunk, { stream: true });
		let corte;
		while ((corte = buffer.indexOf('\n')) >= 0) {
			const linea = buffer.slice(0, corte).trim();
			buffer = buffer.slice(corte + 1);
			if (!linea.startsWith('data:')) continue;
			const dato = linea.slice(5).trim();
			if (!dato || dato === '[DONE]') continue;
			let ev;
			try {
				ev = JSON.parse(dato);
			} catch {
				continue;
			}
			model = ev.model || model;
			if (ev.usage) usage = ev.usage;
			const choice = ev.choices?.[0];
			if (choice?.finish_reason) finishReason = choice.finish_reason;
			const delta = choice?.delta?.content;
			if (delta) {
				content += delta;
				if (typeof onDelta === 'function') {
					try {
						onDelta(content.length);
					} catch (_) {
						/* el progreso nunca debe romper la respuesta */
					}
				}
			}
		}
	}
	return { content, finishReason, model, usage };
}

/** Timeout por inactividad: en streaming una respuesta larga puede superar OPENAI_TIMEOUT_MS sin estar colgada. */
function fetchConInactividad(url, options, inactividadMs) {
	const ctrl = new AbortController();
	let timer = setTimeout(() => ctrl.abort(new Error('OpenAI sin respuesta (timeout)')), inactividadMs);
	const reiniciar = () => {
		clearTimeout(timer);
		timer = setTimeout(() => ctrl.abort(new Error('OpenAI sin respuesta (timeout)')), inactividadMs);
	};
	const terminar = () => clearTimeout(timer);
	return { promesa: fetch(url, { ...options, signal: ctrl.signal }), reiniciar, terminar };
}

/**
 * Chat Completions con respuesta de texto libre (sin JSON): si se corta por max_tokens el texto
 * parcial sigue siendo útil, a diferencia de un JSON truncado.
 *
 * @param {{ system: string, messages?: Array<object>, temperature?: number, maxTokens?: number, apiKey?: string, model?: string, onUsage?: Function }} opts
 * @returns {Promise<{ texto: string, finishReason: string|null }>}
 */
async function chatTexto({ system, messages, temperature, maxTokens, onUsage, apiKey: apiKeyOverride, model: modelOverride }) {
	const apiKey = String(apiKeyOverride || getApiKey()).trim();
	if (!apiKey) {
		const err = new Error('OPENAI_API_KEY no configurada');
		err.statusCode = 503;
		throw err;
	}
	const payload = {
		model: String(modelOverride || getModel()).trim(),
		messages: [{ role: 'system', content: system }, ...(messages || [])],
		temperature: temperature != null ? temperature : 0.1,
		max_tokens: maxTokens != null ? maxTokens : 400,
	};
	const resp = await openAiFetch('https://api.openai.com/v1/chat/completions', {
		method: 'POST',
		headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
		body: JSON.stringify(payload),
	});
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) throw errorOpenAi(resp, data);
	avisarUso(onUsage, data, payload.model);
	const choice = data.choices?.[0] || {};
	return { texto: String(choice.message?.content || '').trim(), finishReason: choice.finish_reason || null };
}

/**
 * Chat Completions con respuesta JSON estructurada (clasificación de intención, etc.).
 * Con `onDelta` la respuesta se pide en streaming y se informa la cantidad de caracteres recibidos.
 *
 * @param {{ system: string, messages?: Array<object>, temperature?: number, maxTokens?: number, apiKey?: string, model?: string, onUsage?: (u: { modelo: string, usage: object }) => void, onDelta?: (chars: number) => void }} opts
 * @returns {Promise<object>}
 */
async function chatJson({ system, messages, temperature, maxTokens, onUsage, onDelta, apiKey: apiKeyOverride, model: modelOverride }) {
	const apiKey = String(apiKeyOverride || getApiKey()).trim();
	if (!apiKey) {
		const err = new Error('OPENAI_API_KEY no configurada');
		err.statusCode = 503;
		throw err;
	}

	const payload = {
		model: String(modelOverride || getModel()).trim(),
		messages: [{ role: 'system', content: system }, ...(messages || [])],
		temperature: temperature != null ? temperature : 0.1,
		max_tokens: maxTokens != null ? maxTokens : 400,
		response_format: { type: 'json_object' },
	};

	if (typeof onDelta === 'function') {
		payload.stream = true;
		payload.stream_options = { include_usage: true };
		const { promesa, reiniciar, terminar } = fetchConInactividad(
			'https://api.openai.com/v1/chat/completions',
			{
				method: 'POST',
				headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
			},
			OPENAI_TIMEOUT_MS,
		);
		try {
			const resp = await promesa;
			if (!resp.ok) {
				const data = await resp.json().catch(() => ({}));
				throw errorOpenAi(resp, data);
			}
			const out = await leerStream(resp, (n) => {
				reiniciar();
				onDelta(n);
			});
			avisarUso(onUsage, out, payload.model);
			const raw = out.content.trim();
			if (!raw) {
				const err = new Error('OpenAI no devolvió JSON');
				err.statusCode = 502;
				throw err;
			}
			try {
				return JSON.parse(raw);
			} catch {
				const err = new Error(
					out.finishReason === 'length' ? 'OpenAI cortó la respuesta por longitud' : 'OpenAI devolvió JSON inválido',
				);
				err.statusCode = 502;
				throw err;
			}
		} finally {
			terminar();
		}
	}

	const resp = await openAiFetch('https://api.openai.com/v1/chat/completions', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(payload),
	});

	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		const err = new Error(data?.error?.message || `OpenAI error ${resp.status}`);
		err.statusCode = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
		err.openaiError = data?.error || null;
		throw err;
	}

	if (typeof onUsage === 'function' && data.usage) {
		try {
			onUsage({ modelo: data.model || payload.model, usage: data.usage });
		} catch (_) {
			/* el consumo nunca debe romper la respuesta */
		}
	}

	const raw = data.choices?.[0]?.message?.content?.trim();
	if (!raw) {
		const err = new Error('OpenAI no devolvió JSON');
		err.statusCode = 502;
		throw err;
	}
	try {
		return JSON.parse(raw);
	} catch {
		const err = new Error('OpenAI devolvió JSON inválido');
		err.statusCode = 502;
		throw err;
	}
}

module.exports = {
	getApiKey,
	getModel,
	getEpicrisisApiKey,
	getEpicrisisModel,
	isConfigured,
	isEpicrisisConfigured,
	chat,
	chatConHerramientas,
	chatJson,
	chatTexto,
};
