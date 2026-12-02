const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { respuestaDesdeGrabacion } = require('../src/services/almacen.remitos.service');

describe('respuestaDesdeGrabacion', () => {
	it('arma la respuesta del POST sin releer ítems de la base', () => {
		const datos = {
			tipo: 'RSM',
			tipoRow: { Descripcion: 'Salida a servicio', IdStatus: 2 },
			grupo: 2026,
			letra: 'X',
			idDeposito: 3,
			idDepositoDest: 8,
			idProveedor: null,
			idCliente: null,
			fecha: new Date('2026-12-02T00:00:00Z'),
			bultos: 5,
			total: 1200,
			costo: 800,
			sentido: 'S',
			observacion: 'test',
			items: [
				{
					IdProducto: 10,
					DescripcionProducto: 'Prod',
					Cantidad: 5,
					IdUnidad: 'UN',
					ImporteUnitario: 240,
					ImporteTotal: 1200,
					IdPaciente: null,
					NroIndicacion: 99,
				},
			],
		};
		const out = respuestaDesdeGrabacion({
			idTx: 777,
			nro: 42,
			datos,
			ctx: { idEmpresa: 1, idSucursal: 1 },
			body: { Hora: '11:42' },
		});
		assert.equal(out.IdTransaccion, 777);
		assert.equal(out.NroRemitoFmt, '2026-X-00000042');
		assert.equal(out.items.length, 1);
		assert.equal(out.items[0].Renglon, 1);
		assert.equal(out.items[0].NroIndicacion, 99);
		assert.equal(out.TotalRemito, 1200);
		assert.equal(out.Hora, '11:42');
	});
});