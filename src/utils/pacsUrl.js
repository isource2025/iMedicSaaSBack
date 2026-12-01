/**
 * URL pública del bridge PACS por empresa.
 * Hostname fijo: https://pacs-<clinica>.imedic.com.ar
 */
const axios = require('axios');
const { getTenantId } = require('../context/tenantContext');
const { markForSigning, installAxiosSigner } = require('./signedFileToken');

/** Clave compartida legada; se borra de Railway cuando los bridges validan la firma. */
const PACS_TOKEN = String(process.env.PACS_BRIDGE_KEY || process.env.PACS_BRIDGE_TOKEN || '').trim();

installAxiosSigner(axios);

/**
 * @param {Record<string, string>} [extra]
 * @param {number|string} [idEmpresaOpt] por defecto, la empresa del request
 */
function pacsHeaders(extra, idEmpresaOpt) {
	const headers = { ...(extra || {}) };
	if (PACS_TOKEN) {
		headers['x-imedic-pacs-key'] = PACS_TOKEN;
		// pacs-bridge.js (Node) valida x-imedic-token
		headers['x-imedic-token'] = PACS_TOKEN;
	}
	const id = idEmpresaOpt != null && idEmpresaOpt !== '' ? idEmpresaOpt : getTenantId();
	markForSigning(headers, 'pacs', id);
	return headers;
}

function normalizeBaseUrl(url) {
	return String(url || '')
		.trim()
		.replace(/\/+$/, '');
}

function isCloudRuntime() {
	return (
		process.env.NODE_ENV === 'production' ||
		Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME)
	);
}

function hostnameOf(url) {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return '';
	}
}

function isUnreachableFromCloud(url) {
	const host = hostnameOf(url);
	if (!host) return true;
	if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
	if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
	if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
	if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(host)) return true;
	return false;
}

function pickUsableUrl(url) {
	const n = normalizeBaseUrl(url);
	if (!n) return '';
	if (isCloudRuntime() && isUnreachableFromCloud(n)) return '';
	return n;
}

function missingUrlError(id) {
	const err = new Error(
		`La empresa ${id} no tiene PacsUrl. Cargá https://pacs-<clinica>.imedic.com.ar (túnel del bridge PACS).`,
	);
	err.code = 'PACS_URL_MISSING';
	err.status = 404;
	return err;
}

/**
 * @param {number|string|null} [idEmpresaOpt]
 * @returns {Promise<string>}
 */
async function resolvePacsUrl(idEmpresaOpt) {
	const idRaw = idEmpresaOpt != null && idEmpresaOpt !== '' ? idEmpresaOpt : getTenantId();
	const id = Number(idRaw);

	if (Number.isFinite(id) && id > 0) {
		try {
			const { loadEmpresaConnectionRow } = require('../config/tenantDb');
			const row = await loadEmpresaConnectionRow(id);
			const fromEmpresa = pickUsableUrl(row?.PacsUrl);
			if (fromEmpresa) return fromEmpresa;
		} catch (e) {
			if (e.code === 'PACS_URL_MISSING') throw e;
			console.warn(`[pacsUrl] empresa ${id}:`, e.message);
		}
	}

	const envUrl = pickUsableUrl(process.env.PACS_BRIDGE_URL || '');
	if (envUrl) return envUrl;

	throw missingUrlError(Number.isFinite(id) ? id : '?');
}

module.exports = {
	resolvePacsUrl,
	pacsHeaders,
	normalizeBaseUrl,
	PACS_TOKEN,
};
