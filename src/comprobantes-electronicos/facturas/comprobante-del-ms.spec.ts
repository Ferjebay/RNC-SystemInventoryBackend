import { Logger } from '@nestjs/common';
import axios from 'axios';
import { FacturacionMsClient } from '../facturacion-ms/facturacion-ms.client';
import {
  compararComprobante,
  datosDeLaVenta,
  facturaYaEmitida,
  mensajeNumeroUsado,
  NumeroUsadoError,
  numeroUsadoPorOtra
} from './comprobante-del-ms';
import { FacturasService } from './facturas.service';

const RUC = '1790016919001';
const NUMERO = '001-001-000000123';
const CLAVE = '30112026' + '01' + RUC + '2' + '001001' + '000000123' + '12345678' + '1' + '5';
const CLAVE_NUEVA = '01122026' + CLAVE.slice( 8 );
const ID = '11111111-1111-4111-8111-111111111111';
const OTRO_ID = '22222222-2222-4222-8222-222222222222';

const comprobante = ( cambios: any = {} ) => ({
  claveAcceso: CLAVE,
  numeroComprobante: NUMERO,
  estado: cambios.estado ?? 'AUTORIZADO',
  mensaje: '',
  factura: {
    infoTributaria: { ruc: cambios.ruc ?? RUC, ambiente: cambios.ambiente ?? 2 },
    infoFactura: {
      identificacionComprador: cambios.identificacion ?? '1710034065',
      totalSinImpuestos: cambios.sinImpuestos ?? 18,
      importeTotal: cambios.total ?? 20.7
    },
    detalles: { detalle: Array( cambios.lineas ?? 1 ).fill({}) }
  }
});

/** Venta tal como sale de la base: los decimales llegan como texto. */
const ventaGuardada = ( cambios: any = {} ): any => ({
  id: ID,
  clave_acceso: null,
  numero_comprobante: NUMERO,
  subtotal: '20.00',
  descuento: '2.00',
  total: '20.70',
  customer_id: { tipo_documento: '05', numero_documento: ' 1710034065 ' },
  user_id: { id: 'u1' },
  sucursal_id: { id: 's1', ambiente: 'PRODUCCION', company_id: { ruc: RUC } },
  ...cambios
});

const venta = datosDeLaVenta( ventaGuardada() );

beforeEach(() => {
  for ( const nivel of [ 'log', 'warn', 'error' ] as const )
    jest.spyOn( Logger.prototype, nivel ).mockImplementation( () => undefined );
});
afterEach(() => jest.restoreAllMocks());

describe('datosDeLaVenta', () => {
  it('toma los datos guardados con los que se emite', () => {
    expect( venta ).toEqual({ ruc: RUC, ambiente: 'PRODUCCION', identificacion: '1710034065', sinImpuestos: 18 });
  });

  it('usa la identificación fija del SRI para el tipo 07', () => {
    const cliente = { tipo_documento: '07', numero_documento: '123' };
    expect( datosDeLaVenta( ventaGuardada({ customer_id: cliente }) ).identificacion ).toBe('9999999999999');
  });

  it('una venta de 0.00 tiene valor; una sin subtotal, no', () => {
    expect( datosDeLaVenta( ventaGuardada({ subtotal: '0.00', descuento: '0.00' }) ).sinImpuestos ).toBe( 0 );
    expect( datosDeLaVenta( ventaGuardada({ subtotal: null }) ).sinImpuestos ).toBeUndefined();
    expect( datosDeLaVenta( undefined ) ).toEqual({});
  });
});

describe('compararComprobante', () => {
  it('reconoce la misma factura aunque el total difiera por el ICE', () => {
    expect( compararComprobante( comprobante(), venta ) ).toBe('misma-factura');
    expect( compararComprobante( comprobante({ total: 22.5 }), venta ) ).toBe('misma-factura');
  });

  it('admite un centavo por línea y uno más', () => {
    expect( compararComprobante( comprobante({ sinImpuestos: 18.02 }), venta ) ).toBe('misma-factura');
    expect( compararComprobante( comprobante({ sinImpuestos: 18.03 }), venta ) ).toBe('otra-factura');
    expect( compararComprobante( comprobante({ sinImpuestos: 18.11, lineas: 10 }), venta ) ).toBe('misma-factura');
    expect( compararComprobante( comprobante({ sinImpuestos: 18.12, lineas: 10 }), venta ) ).toBe('otra-factura');
  });

  it('distingue otra empresa y otro ambiente, aunque solo vengan en la clave', () => {
    expect( compararComprobante( comprobante({ ruc: '1760013210001' }), venta ) ).toBe('otro-emisor');
    expect( compararComprobante( comprobante({ ambiente: 1 }), venta ) ).toBe('otro-emisor');
    expect( compararComprobante({ claveAcceso: CLAVE }, { ...venta, ruc: '1760013210001' }) ).toBe('otro-emisor');
    expect( compararComprobante({ claveAcceso: CLAVE }, { ...venta, ambiente: 'PRUEBA' }) ).toBe('otro-emisor');
  });

  it.each([
    [ 'otro comprador', comprobante({ identificacion: '0102030405' }), venta ],
    [ 'otro valor', comprobante({ sinImpuestos: 30 }), venta ],
    [ 'un valor que no es número', comprobante({ sinImpuestos: 'x' }), venta ],
    [ 'sin datos del comprobante', { claveAcceso: CLAVE }, venta ],
    [ 'respuesta vacía', undefined, venta ],
    [ 'sin el cliente de la venta', comprobante(), { ...venta, identificacion: undefined } ],
    [ 'sin el valor de la venta', comprobante(), { ...venta, sinImpuestos: undefined } ],
    [ 'sin el RUC de la empresa', comprobante(), { ...venta, ruc: undefined } ],
    [ 'sin el ambiente de la sucursal', comprobante(), { ...venta, ambiente: undefined } ]
  ])('ante la duda no la da por suya: %s', ( _, c: any, v: any ) => {
    expect( compararComprobante( c, v ) ).toBe('otra-factura');
  });
});

const conflicto = ( cambios: any = {}, status = 409 ) => ({
  response: {
    status,
    data: {
      code: 'FACTURA_AUTORIZADA',
      message: 'ya está AUTORIZADA',
      mismaFactura: true,
      existente: { facturaId: 'f1', claveAcceso: CLAVE, numeroComprobante: NUMERO, estado: 'AUTORIZADO' },
      ...cambios
    }
  }
});

describe('respuesta 409 del microservicio', () => {
  const payload = { emisor: { estab: '001', ptoEmi: '001', secuencial: '000000123' } };

  beforeEach(() => { process.env.HOST_API_FACTURACION = 'http://ms/api'; });

  it.each([
    [ 'otro código', conflicto({ code: 'OTRO' }) ],
    [ 'otro estado HTTP', conflicto({}, 400) ],
    [ 'sin clave válida', conflicto({ existente: { claveAcceso: 'x' } }) ],
    [ 'es de otra venta', conflicto({ mismaFactura: false }) ],
    [ '"true" como texto', conflicto({ mismaFactura: 'true' }) ],
    [ 'sin respuesta', { message: 'timeout' } ],
    [ 'sin error', undefined ]
  ])('no toma la existente si: %s', ( _, error ) => expect( facturaYaEmitida( error ) ).toBeNull());

  it('el cliente devuelve la existente si es la misma', async () => {
    jest.spyOn( axios, 'post' ).mockRejectedValue( conflicto() );
    expect( await new FacturacionMsClient().emitirFactura( payload ) )
      .toEqual({ claveAcceso: CLAVE, numeroComprobante: NUMERO, estado: 'AUTORIZADO', yaExistia: true });
  });

  it('si es otra, explica qué pasó y no devuelve sus datos', async () => {
    const otra = conflicto({ mismaFactura: false });
    jest.spyOn( axios, 'post' ).mockRejectedValue( otra );

    expect( numeroUsadoPorOtra( otra ) ).toBe( true );
    await expect( new FacturacionMsClient().emitirFactura( payload ) ).rejects.toThrow( mensajeNumeroUsado( NUMERO ) );
  });

  it.each([
    [ 'con su clave', { claveAcceso: CLAVE }, CLAVE ],
    [ 'sin clave si el microservicio comprobó que es ajeno', { claveAcceso: null }, null ],
    [ 'sin saberlo si no la informa', undefined, undefined ]
  ])('el error indica de quién es el número: %s', async ( _, existente, esperada ) => {
    jest.spyOn( axios, 'post' ).mockRejectedValue( conflicto({ mismaFactura: false, existente }) );

    const error: any = await new FacturacionMsClient().emitirFactura( payload ).catch( ( e: any ) => e );

    expect( error ).toBeInstanceOf( NumeroUsadoError );
    expect( error.claveExistente ).toBe( esperada );
  });

  it('los demás errores conservan el estado HTTP o el código de red', async () => {
    const post = jest.spyOn( axios, 'post' );
    const cliente = new FacturacionMsClient();

    post.mockRejectedValueOnce({ response: { status: 400, data: { message: 'RUC inválido' } } });
    await expect( cliente.emitirFactura( payload ) ).rejects.toMatchObject({ estadoHttp: 400, codigoRed: undefined });

    post.mockRejectedValueOnce({ code: 'ECONNREFUSED', message: 'x' });
    await expect( cliente.emitirFactura( payload ) ).rejects.toMatchObject({ estadoHttp: undefined, codigoRed: 'ECONNREFUSED' });
  });
});

/**
 * Servicio con una base simulada: la venta y, si se indica, otra con la misma
 * clave (autorizada o no).
 */
const armar = ( guardada: any, ms: any = {}, duenioDeLaClave: string | null = null, duenioAutorizado = false ) => {
  const svc: any = Object.create( FacturasService.prototype );
  const repo = {
    findOne: jest.fn( async ({ where }: any ) => {
      if ( !( 'clave_acceso' in where ) ) return guardada;

      // `id: Not( venta )` excluye la propia.
      const esOtra = duenioDeLaClave && duenioDeLaClave !== where.id?.value;

      return esOtra && ( !where.estadoSRI || duenioAutorizado ) ? { id: duenioDeLaClave } : null;
    })
  };

  svc.logger = new Logger();
  svc.dataSource = { getRepository: () => repo };
  svc.invoiceService = { update: jest.fn() };
  svc.messageWsService = { updateStateInvoice: jest.fn() };
  svc.avanzarSecuenciaSiHaceFalta = jest.fn();
  svc.facturacionMs = { consultarFactura: jest.fn(), reenviarFactura: jest.fn(), ...ms };

  return { svc, repo };
};

const noExiste = () => Object.assign( new Error('no encontrada'), { estadoHttp: 400 } );

describe('verificar una factura', () => {
  it('sin clave, guarda la encontrada por número si es la misma', async () => {
    const { svc } = armar( ventaGuardada(), { consultarFactura: jest.fn().mockResolvedValue( comprobante() ) });

    expect( await svc.verificarEstadoSRI({ id: ID }) ).toMatchObject({ ok: true, clave_acceso: CLAVE, estado: 'AUTORIZADO' });
    expect( svc.invoiceService.update ).toHaveBeenCalledWith( ID, expect.objectContaining({ clave_acceso: CLAVE, estadoSRI: 'AUTORIZADO' }) );
  });

  it.each([
    [ 'otro comprador', { identificacion: '0102030405' }, 'ya lo usa otra factura' ],
    [ 'otro valor', { sinImpuestos: 99 }, 'ya lo usa otra factura' ],
    [ 'otra empresa', { ruc: '1760013210001' }, 'otra empresa o de otro ambiente' ],
    [ 'otro ambiente', { ambiente: 1 }, 'otra empresa o de otro ambiente' ]
  ])('por número no guarda ni reenvía la de otra venta: %s', async ( _, cambios, mensaje ) => {
    const { svc } = armar( ventaGuardada(), { consultarFactura: jest.fn().mockResolvedValue( comprobante({ ...cambios, estado: 'RECIBIDA' }) ) });

    await expect( svc.verificarEstadoSRI({ id: ID }) ).rejects.toThrow( mensaje );
    expect( svc.invoiceService.update ).not.toHaveBeenCalled();
    expect( svc.facturacionMs.reenviarFactura ).not.toHaveBeenCalled();
    expect( svc.avanzarSecuenciaSiHaceFalta ).not.toHaveBeenCalled();
  });

  it('no guarda la de otra venta idéntica que ya tiene esa clave', async () => {
    const { svc } = armar( ventaGuardada(), { consultarFactura: jest.fn().mockResolvedValue( comprobante() ) }, OTRO_ID );

    await expect( svc.verificarEstadoSRI({ id: ID }) ).rejects.toThrow('ya lo usa otra factura');
    expect( svc.invoiceService.update ).not.toHaveBeenCalled();
  });

  it('usa la clave, el número y la sucursal de la base, no los de la petición', async () => {
    const { svc } = armar( ventaGuardada({ clave_acceso: CLAVE }), { consultarFactura: jest.fn().mockResolvedValue( comprobante() ) });

    await svc.verificarEstadoSRI({ id: ID, clave_acceso: 'clave-ajena', numero_comprobante: '009-009-000000009', sucursal_id: 'ajena' });

    expect( svc.facturacionMs.consultarFactura.mock.calls ).toEqual([[ CLAVE ]]);
    expect( svc.avanzarSecuenciaSiHaceFalta ).toHaveBeenCalledWith( expect.objectContaining({ id: 's1' }), NUMERO, CLAVE );
  });

  it('con su clave no necesita comparar: la factura ya es suya', async () => {
    const { svc } = armar( ventaGuardada({ clave_acceso: CLAVE }), { consultarFactura: jest.fn().mockResolvedValue( comprobante({ sinImpuestos: 99 }) ) });
    expect( await svc.verificarEstadoSRI({ id: ID }) ).toMatchObject({ ok: true });
  });

  it('si su clave ya no existe porque cambió, la recupera por número', async () => {
    const consultarFactura = jest.fn().mockRejectedValueOnce( noExiste() ).mockResolvedValueOnce( comprobante() );
    const { svc } = armar( ventaGuardada({ clave_acceso: 'clave-anterior' }), { consultarFactura }, ID );

    expect( await svc.verificarEstadoSRI({ pago_id: ID }) ).toMatchObject({ clave_acceso: CLAVE });
    expect( consultarFactura.mock.calls ).toEqual([ [ 'clave-anterior' ], [ NUMERO ] ]);
  });

  it('si al reenviarla cambia la clave, guarda la nueva', async () => {
    const { svc } = armar( ventaGuardada({ clave_acceso: CLAVE }), {
      consultarFactura: jest.fn().mockResolvedValue( comprobante({ estado: 'DEVUELTA' }) ),
      reenviarFactura: jest.fn().mockResolvedValue({ estado: 'AUTORIZADO', claveAcceso: CLAVE_NUEVA })
    });

    expect( await svc.verificarEstadoSRI({ id: ID }) ).toMatchObject({ clave_acceso: CLAVE_NUEVA, estado: 'AUTORIZADO' });
    expect( svc.facturacionMs.reenviarFactura ).toHaveBeenCalledWith( CLAVE );
    expect( svc.invoiceService.update ).toHaveBeenCalledWith( ID, expect.objectContaining({ clave_acceso: CLAVE_NUEVA }) );
  });

  it('solo sugiere volver a emitir si el microservicio confirma que no la tiene', async () => {
    const { svc } = armar( ventaGuardada(), { consultarFactura: jest.fn().mockRejectedValue( noExiste() ) });
    await expect( svc.verificarEstadoSRI({ id: ID }) ).rejects.toThrow('Vuelve a emitir la factura');
  });

  it.each([
    [ 'no responde', { codigoRed: 'ECONNREFUSED' } ],
    [ 'rechaza el token', { estadoHttp: 401 } ],
    [ 'tiene un error interno', { estadoHttp: 500 } ]
  ])('si el microservicio %s, no sugiere volver a emitir ni busca por número', async ( _, datos ) => {
    const consultarFactura = jest.fn().mockRejectedValue( Object.assign( new Error('x'), datos ) );
    const { svc } = armar( ventaGuardada({ clave_acceso: CLAVE }), { consultarFactura });

    await expect( svc.verificarEstadoSRI({ id: ID }) ).rejects.toThrow('no vuelvas a emitir');
    expect( consultarFactura ).toHaveBeenCalledTimes( 1 );
  });

  it.each([
    [ 'no existe', { id: ID }, null, 'No se encontró la factura' ],
    [ 'no llega su id', {}, ventaGuardada(), 'No se encontró la factura' ],
    [ 'el id no es válido', { id: '1 OR 1=1' }, ventaGuardada(), 'No se encontró la factura' ],
    [ 'es una proforma sin número', { id: ID }, ventaGuardada({ numero_comprobante: '--- --- ---------' }), 'no se puede verificar' ]
  ])('rechaza la verificación si la factura %s', async ( _, datos, guardada, mensaje ) => {
    const { svc } = armar( guardada );
    await expect( svc.verificarEstadoSRI( datos ) ).rejects.toThrow( mensaje );
    expect( svc.facturacionMs.consultarFactura ).not.toHaveBeenCalled();
  });
});

describe('emitir una factura que ya existía', () => {
  const emitir = async (
    respuesta: any,
    duenioDeLaClave: string | null = null,
    duenioAutorizado = false,
    { recienCreada = false, esNuevo = false } = {}
  ) => {
    let siguiente = 124;
    const enviados: string[] = [];
    const respuestas = [ respuesta ].flat();
    const emitirFactura = jest.fn( async ( { emisor }: any ) => {
      enviados.push( emisor.secuencial );
      const actual = respuestas[ Math.min( enviados.length, respuestas.length ) - 1 ];
      if ( actual instanceof Error ) throw actual;
      return actual;
    });
    const { svc } = armar( null, { emitirFactura }, duenioDeLaClave, duenioAutorizado );
    svc.reservarNumeroComprobante = jest.fn( async () => ({ numComprobante: `001-001-000000${ siguiente++ }` }) );
    svc.customerService = { findOne: jest.fn().mockResolvedValue([ { tipo_documento: '05', numero_documento: '1710034065', nombres: 'JUAN' } ]) };
    svc.sucursalRepository = { find: jest.fn().mockResolvedValue([ { direccion: 'QUITO', company_id: { ruc: RUC } } ]) };
    svc.numeroParaEmitir = jest.fn().mockResolvedValue({ numComprobante: NUMERO, ambiente: 'PRODUCCION', esNuevo });
    svc.enviarComprobantes = jest.fn();

    const resultado = await svc
      .generarFacturaElectronica({ customer_id: 'c1', products: [] }, 's1', ID, 'Invoice', true, recienCreada )
      .catch( ( e: any ) => e );
    return { svc, resultado, enviados };
  };
  const existente = { claveAcceso: CLAVE, numeroComprobante: NUMERO, estado: 'AUTORIZADO', yaExistia: true };

  it('la guarda y envía sus comprobantes', async () => {
    const { svc, resultado } = await emitir( existente );
    expect( resultado ).toMatchObject({ ok: true, claveAcceso: CLAVE });
    expect( svc.invoiceService.update ).toHaveBeenCalledWith( ID, expect.objectContaining({ clave_acceso: CLAVE, estadoSRI: 'AUTORIZADO' }) );
    expect( svc.enviarComprobantes ).toHaveBeenCalled();
  });

  it('no la guarda si esa clave es de otra venta idéntica', async () => {
    const { svc, resultado } = await emitir( existente, OTRO_ID );
    expect( resultado.message ).toBe( mensajeNumeroUsado( NUMERO ) );
    expect( svc.invoiceService.update ).not.toHaveBeenCalled();
    expect( svc.enviarComprobantes ).not.toHaveBeenCalled();
  });

  describe('con el número ocupado', () => {
    const ocupado = ( clave?: string | null ) => new NumeroUsadoError( NUMERO, clave );
    const emitida = { claveAcceso: CLAVE_NUEVA, numeroComprobante: '001-001-000000125', estado: 'AUTORIZADO' };

    it('salta los de otras ventas y guarda cada número antes de usarlo', async () => {
      const { svc, resultado, enviados } = await emitir( [ ocupado( CLAVE ), ocupado( CLAVE ), emitida ], OTRO_ID, true );

      expect( resultado ).toMatchObject({ ok: true, claveAcceso: CLAVE_NUEVA });
      expect( enviados ).toEqual([ '000000123', '000000124', '000000125' ]);
      expect( svc.invoiceService.update.mock.calls.slice( 0, 2 ) ).toEqual([
        [ ID, { numero_comprobante: '001-001-000000124' } ],
        [ ID, { numero_comprobante: '001-001-000000125' } ]
      ]);
    });

    it.each([
      [ 'la factura se acaba de crear', { recienCreada: true } ],
      [ 'el número se acaba de reservar', { esNuevo: true } ]
    ])('lo cambia si %s', async ( _, opciones ) => {
      const { enviados } = await emitir( [ ocupado( CLAVE ), emitida ], null, false, opciones );
      expect( enviados ).toEqual([ '000000123', '000000124' ]);
    });

    it('lo cambia si el microservicio comprobó que es ajeno', async () => {
      const { enviados } = await emitir( [ ocupado( null ), emitida ] );
      expect( enviados ).toEqual([ '000000123', '000000124' ]);
    });

    it('lo cambia si otra venta idéntica ya la tiene autorizada', async () => {
      const { enviados } = await emitir( [ existente, emitida ], OTRO_ID, true );
      expect( enviados ).toEqual([ '000000123', '000000124' ]);
    });

    it.each([
      [ 'ninguna otra venta la tiene: puede ser esta, con datos cambiados', CLAVE, null ],
      [ 'la otra venta no la tiene autorizada', CLAVE, OTRO_ID ],
      [ 'no se sabe de quién es', undefined, OTRO_ID ]
    ])('solo avisa si %s', async ( _, clave, duenio ) => {
      const { svc, resultado, enviados } = await emitir( ocupado( clave ), duenio );

      expect( resultado.message ).toBe( mensajeNumeroUsado( NUMERO ) );
      expect( enviados ).toEqual([ '000000123' ]);
      expect( svc.reservarNumeroComprobante ).not.toHaveBeenCalled();
    });

    it('se detiene después de 10 cambios y no repite con otros errores', async () => {
      expect( ( await emitir( ocupado( null ) ) ).enviados ).toHaveLength( 11 );
      expect( ( await emitir( new Error('timeout') ) ).enviados ).toHaveLength( 1 );
    });
  });

  it('sin autorizar queda PENDIENTE para verificarla y no se envía al cliente', async () => {
    const { svc } = await emitir({ ...existente, estado: '' });
    expect( svc.invoiceService.update ).toHaveBeenCalledWith( ID, expect.objectContaining({ clave_acceso: CLAVE, estadoSRI: 'PENDIENTE' }) );
    expect( svc.enviarComprobantes ).not.toHaveBeenCalled();
  });

  it('una emisión normal no busca otras ventas y funciona igual que antes', async () => {
    const { svc, resultado } = await emitir({ claveAcceso: CLAVE, numeroComprobante: NUMERO, estado: 'AUTORIZADO' }, OTRO_ID );
    expect( resultado.ok ).toBe( true );
    expect( svc.enviarComprobantes ).toHaveBeenCalled();
  });
});
