import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import { Invoice } from 'src/invoices/entities/invoice.entity';
import { InvoicesService } from 'src/invoices/invoices.service';
import { FacturasService } from './facturas.service';
import { totalesDelComprobante } from './totales-comprobante';

const item = ( cambios: any = {} ) => ({ cantidad: 1, precioUnitario: 10, descuento: 0, tipo_iva: 15, ...cambios });

// Los valores esperados salen del microservicio (calcularDetalle).
describe('totalesDelComprobante', () => {
  it('calcula el ICE por porcentaje sobre el valor con descuento', () => {
    const ice = { tipo_ice: 3092, tarifa_ice: 15 };

    expect( totalesDelComprobante([ item({ precioUnitario: 20, descuento: 2, ...ice }) ]) )
      .toEqual({ subtotal: 20, descuento: 2, ice: 2.7, iva: 3.11, total: 23.81 });

    expect( totalesDelComprobante([
      item({ cantidad: 6, precioUnitario: 65.72, descuento: 9.76, ...ice }),
      item({ precioUnitario: 38.16, descuento: 9.5, ...ice }),
      item({ cantidad: 4, precioUnitario: 44.04, descuento: 8.5, ...ice })
    ])?.total ).toBe( 768.21 );
  });

  it('multiplica el ICE de valor fijo por la cantidad', () => {
    expect( totalesDelComprobante([ item({ cantidad: 3, tipo_ice: 3680, valor_ice: 0.5 }) ]) )
      .toEqual({ subtotal: 30, descuento: 0, ice: 1.5, iva: 4.72, total: 36.23 });
  });

  it('no pierde centavos al multiplicar', () => {
    expect( totalesDelComprobante([ item({ cantidad: 3, precioUnitario: 1.15, tipo_iva: 0 }) ])?.total ).toBe( 3.45 );
    expect( totalesDelComprobante([ item({ cantidad: 7, precioUnitario: 32.11 }) ])?.total ).toBe( 258.49 );
  });

  it('el total puede diferir en 1 centavo de la suma de sus partes, como en el XML', () => {
    expect( totalesDelComprobante([ item({ precioUnitario: 7.1 }) ]) )
      .toEqual({ subtotal: 7.1, descuento: 0, ice: 0, iva: 1.07, total: 8.16 });
  });

  it('redondea el IVA por tarifa', () => {
    const lineas = [ item({ precioUnitario: 0.1, tipo_iva: 5 }), item({ precioUnitario: 0.1 }), item({ precioUnitario: 0.1, tipo_iva: 0 }) ];
    expect( totalesDelComprobante( lineas )?.iva ).toBe( 0.03 );
  });

  it('sin ítems o con valores que no son números devuelve null', () => {
    expect( totalesDelComprobante([]) ).toBeNull();
    expect( totalesDelComprobante([ item({ cantidad: NaN }) ]) ).toBeNull();
  });
});

describe('crear una venta', () => {
  beforeEach(() => { jest.spyOn( Logger.prototype, 'error' ).mockImplementation( () => undefined ); });
  afterEach(() => jest.restoreAllMocks());

  const producto = ( cambios: any = {} ) => ({
    id: 'p1', nombre: 'TV', cantidad: '1', pvp: '20.00', descuento: 2, impuesto: 15,
    ice: 'tarifa', tipo_ice: '3092', valor_ice: '15', ...cambios
  });

  const PROFORMA = '11111111-1111-4111-8111-111111111111';

  /** Base simulada: la proforma guardada (estado y empresa) y la sucursal elegida. */
  const crear = async ( tipo: string, products: any[], opciones: any = {} ) => {
    const { estado = 'PROFORMA', empresa = 'e1', datos = {}, falla = '' } = opciones;
    const pasos: string[] = [];
    const paso = ( nombre: string, resultado?: any ) => jest.fn( async (..._: any[]) => {
      if ( falla === nombre ) throw Object.assign( new Error( nombre ), { code: 'XX000' } );
      pasos.push( nombre );
      return resultado;
    });
    const manager = {
      findOne: jest.fn( async ( entidad: any, { lock }: any ): Promise<any> => {
        if ( entidad !== Invoice ) return { id: 's1', company_id: { id: 'e1' } };
        if ( !lock ) return { sucursal_id: { company_id: { id: empresa } } };
        pasos.push('bloquear');
        return estado && { id: PROFORMA, estadoSRI: estado };
      }),
      update: paso('actualizar'),
      delete: paso('borrar líneas'),
      save: paso('guardar líneas')
    };
    const svc: any = Object.create( InvoicesService.prototype );
    const facturas: any = Object.create( FacturasService.prototype );

    facturas.reservarNumeroComprobante = jest.fn().mockResolvedValue({ numComprobante: '001-001-000000001' });
    facturas.generarFacturaElectronica = paso( 'emitir', {} );
    facturas.generarProforma = paso('generar PDF');
    svc.logger = new Logger();
    svc.facturaService = facturas;
    svc.validarCliente = jest.fn();
    svc.invoiceRepository = {
      save: jest.fn().mockResolvedValue({ id: 'v1' }),
      update: jest.fn(),
      manager: {
        transaction: async ( tarea: any ) => {
          await tarea( manager );
          pasos.push('confirmar');
        }
      }
    };
    svc.tablePivotRepository = { save: jest.fn() };

    const error = await svc
      .create({
        id: PROFORMA, tipo, products, porcentaje_iva: 15,
        subtotal: 1, descuento: 1, iva: 1, ice: 1, total: 99, ...datos
      }, 's1')
      .then( () => null, ( e: any ) => e );

    return { svc, error, manager, pasos };
  };

  const TOTALES = { subtotal: 20, descuento: 2, ice: 2.7, iva: 3.11, total: 23.81 };

  it('valida y guarda los totales que se emiten, no los de la pantalla', async () => {
    const { svc } = await crear( 'FACTURA', [ producto() ] );

    expect( svc.validarCliente.mock.calls[0][0] ).toMatchObject( TOTALES );
    expect( svc.invoiceRepository.save ).toHaveBeenCalledWith( expect.objectContaining( TOTALES ) );
  });

  describe('al emitir o editar una proforma', () => {
    const CAMBIOS = { customer_id: 'c2', forma_pago: '20', descripcion: 'NUEVA' };
    const GUARDADO = [ 'bloquear', 'actualizar', 'borrar líneas', 'guardar líneas', 'confirmar' ];

    it('guarda lo que está en pantalla y solo después emite', async () => {
      const { error, manager, pasos } = await crear( 'EMISION', [ producto() ], { datos: { ...CAMBIOS, user_id: 'u2' } });

      expect( error ).toBeNull();
      expect( pasos ).toEqual([ ...GUARDADO, 'emitir' ]);
      expect( manager.findOne.mock.calls[0][1].lock ).toEqual({ mode: 'pessimistic_write' });

      // Sin número, clave ni user_id: los dos primeros los pone la emisión y quien la creó no cambia.
      expect( manager.update.mock.calls[0].slice( 1 ) ).toEqual([
        PROFORMA,
        { ...CAMBIOS, ...TOTALES, porcentaje_iva: 15, estadoSRI: 'PENDIENTE', sucursal_id: { id: 's1' } }
      ]);
    });

    it('reemplaza las líneas y las guarda en orden inverso', async () => {
      const { manager } = await crear( 'EMISION', [
        producto({ v_total: 20 }),
        producto({ id: 'p2', cantidad: '3', v_total: 60 })
      ]);

      expect( manager.delete.mock.calls[0][1] ).toEqual({ invoice_id: { id: PROFORMA } });
      expect( manager.save.mock.calls[0][1] ).toMatchObject([
        { product_id: 'p2', cantidad: '3', v_total: 60, invoice_id: { id: PROFORMA } },
        { product_id: 'p1', cantidad: '1', v_total: 20, descuento: 2 }
      ]);
    });

    it('al editarla sigue siendo proforma y no se emite', async () => {
      const { manager, pasos } = await crear( 'PROFORMA', [ producto() ], { datos: { ...CAMBIOS, estadoSRI: 'PROFORMA' } });

      expect( pasos ).toEqual([ ...GUARDADO, 'generar PDF' ]);
      expect( manager.update.mock.calls[0][2] )
        .toMatchObject({ ...CAMBIOS, ...TOTALES, estadoSRI: 'PROFORMA', numero_comprobante: '--- --- ---------' });
    });

    it.each([
      [ 'EMISION', 'PENDIENTE' ], [ 'EMISION', 'AUTORIZADO' ], [ 'EMISION', 'ANULADO' ],
      [ 'PROFORMA', 'PENDIENTE' ], [ 'PROFORMA', 'AUTORIZADO' ]
    ])('con %s no cambia nada si la venta ya está en %s', async ( tipo, estado ) => {
      const { error, pasos } = await crear( tipo, [ producto() ], { estado, datos: { estadoSRI: 'PROFORMA' } });

      expect( error ).toBeInstanceOf( BadRequestException );
      expect( error.message ).toContain('ya se emitió');
      expect( pasos ).toEqual([ 'bloquear' ]);
    });

    it.each([
      [ 'es de otra empresa', { empresa: 'e2' }, 'no es de esta empresa', [ 'bloquear' ] ],
      [ 'no existe', { estado: null }, 'no existe', [ 'bloquear' ] ],
      [ 'no tiene id', { datos: { id: undefined } }, 'No se encontró la proforma', [] ],
      [ 'su id no es válido', { datos: { id: 'x' } }, 'No se encontró la proforma', [] ]
    ])('no guarda ni emite si %s', async ( _, opciones, mensaje, esperados ) => {
      const { error, pasos } = await crear( 'EMISION', [ producto() ], opciones );

      expect( error ).toBeInstanceOf( BadRequestException );
      expect( error.message ).toContain( mensaje );
      expect( pasos ).toEqual( esperados );
    });

    it.each([ 'actualizar', 'borrar líneas', 'guardar líneas' ])('si falla al %s, no confirma ni emite', async ( falla ) => {
      const { error, pasos } = await crear( 'EMISION', [ producto() ], { falla });

      expect( error ).toBeInstanceOf( HttpException );
      expect( pasos ).not.toContain('confirmar');
      expect( pasos ).not.toContain('emitir');
    });
  });

  it('una venta o proforma nueva se sigue creando igual', async () => {
    const venta = await crear( 'FACTURA', [ producto() ], { datos: { id: undefined } });
    const proforma = await crear( 'PROFORMA', [ producto() ], { datos: { id: undefined } });

    expect( venta.pasos ).toEqual([ 'emitir' ]);
    expect( venta.svc.invoiceRepository.save ).toHaveBeenCalledWith( expect.objectContaining({ estadoSRI: 'PENDIENTE' }) );
    expect( proforma.pasos ).toEqual([ 'generar PDF' ]);
    expect( proforma.svc.invoiceRepository.save ).toHaveBeenCalledWith( expect.objectContaining({ estadoSRI: 'PROFORMA' }) );
  });

  it.each([ '1.5', 1.5, 'x', undefined ])('rechaza la cantidad %p sin reservar un número', async ( cantidad ) => {
    const { svc, error } = await crear( 'FACTURA', [ producto(), producto({ cantidad, nombre: 'CABLE' }) ] );

    expect( error ).toBeInstanceOf( BadRequestException );
    expect( error.message ).toContain('CABLE');
    expect( svc.facturaService.reservarNumeroComprobante ).not.toHaveBeenCalled();
    expect( svc.invoiceRepository.save ).not.toHaveBeenCalled();
  });
});
