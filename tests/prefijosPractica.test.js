'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { capituloDe, parsear } = require('../src/services/prefijosPractica.service');

describe('prefijosPractica.capituloDe', () => {
	it('capítulo = IdPractica / 10000', () => {
		assert.equal(capituloDe(100101), 10);
		assert.equal(capituloDe(180623), 18);
		assert.equal(capituloDe(42123456), 4212);
	});

	it('códigos sin capítulo devuelven 0', () => {
		assert.equal(capituloDe(9999), 0);
		assert.equal(capituloDe(null), 0);
	});
});

describe('prefijosPractica.parsear', () => {
	it('normaliza lista numérica', () => {
		assert.deepEqual(parsear('42, 66,87'), ['42', '66', '87']);
	});
});