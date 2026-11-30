import { BadRequestException } from '@nestjs/common';
import {
  CONSUMIDOR_FINAL_NUM_DOCUMENTO,
  CONSUMIDOR_FINAL_TIPO_DOCUMENTO
} from '../../customers/consumidor-final';

/**
 * Comprobaciones antes de guardar en una venta una factura que ya existe en el
 * microservicio. El número se repite entre empresas y, si la secuencia de la
 * sucursal está mal, también entre ventas: no basta para saber de quién es.
 */

export type Comparacion = 'misma-factura' | 'otro-emisor' | 'otra-factura';

export interface DatosDeLaVenta {
  ruc?: string;
  ambiente?: string;
  identificacion?: string;
  /** Subtotal menos descuentos, antes de ICE e IVA. */
  sinImpuestos?: number;
}

const texto = ( valor: unknown ): string => String( valor ?? '' ).trim();
const centavos = ( valor: unknown ): number => Math.round( Number( valor ) * 100 );
const sinValor = ( valor: unknown ): boolean => valor === null || valor === undefined || valor === '';

/** Datos con los que se emite una venta guardada (con cliente, sucursal y empresa). */
export function datosDeLaVenta( venta: any ): DatosDeLaVenta {
  const cliente = venta?.customer_id;

  // El microservicio pone siempre esta identificación al tipo 07.
  const identificacion = texto( cliente?.tipo_documento ) === CONSUMIDOR_FINAL_TIPO_DOCUMENTO
    ? CONSUMIDOR_FINAL_NUM_DOCUMENTO
    : texto( cliente?.numero_documento );

  return {
    ruc:            texto( venta?.sucursal_id?.company_id?.ruc ) || undefined,
    ambiente:       texto( venta?.sucursal_id?.ambiente ) || undefined,
    identificacion: identificacion || undefined,
    sinImpuestos:   sinValor( venta?.subtotal )
      ? undefined
      : Number( venta.subtotal ) - Number( venta.descuento ?? 0 )
  };
}

/**
 * ¿La factura del microservicio es la de esta venta? Si falta algún dato para
 * saberlo responde 'otra-factura': ante la duda no se guarda.
 *
 * Compara el valor sin impuestos y no el total. En las ventas anteriores a
 * `totalesDelComprobante` la pantalla truncaba los decimales y calculaba el ICE
 * por porcentaje antes del descuento: su total puede diferir en dólares.
 */
export function compararComprobante( comprobante: any, venta: DatosDeLaVenta ): Comparacion {
  const clave = texto( comprobante?.claveAcceso );
  const { infoTributaria, infoFactura, detalles } = comprobante?.factura ?? {};

  // En la clave de acceso, el RUC va en los dígitos 11 al 23 y el ambiente en el 24.
  const ruc = texto( infoTributaria?.ruc ) || ( clave.length === 49 ? clave.substring( 10, 23 ) : '' );
  const codigoAmbiente = texto( infoTributaria?.ambiente ) || ( clave.length === 49 ? clave[23] : '' );
  const ambiente = { '1': 'PRUEBA', '2': 'PRODUCCION' }[ codigoAmbiente ];

  if ( ruc && venta.ruc && ruc !== venta.ruc ) return 'otro-emisor';

  // El mismo número en el otro ambiente es otro comprobante.
  if ( ambiente && venta.ambiente && ambiente !== venta.ambiente ) return 'otro-emisor';

  const identificacion = texto( infoFactura?.identificacionComprador );

  if ( !ruc || !venta.ruc || !ambiente || !venta.ambiente ) return 'otra-factura';
  if ( !identificacion || identificacion !== venta.identificacion ) return 'otra-factura';
  if ( sinValor( infoFactura?.totalSinImpuestos ) || sinValor( venta.sinImpuestos ) ) return 'otra-factura';

  // Un centavo por línea, por los decimales que truncaba la pantalla, y otro del total.
  const lineas = Array.isArray( detalles?.detalle ) ? detalles.detalle.length : 1;
  const diferencia = Math.abs( centavos( infoFactura.totalSinImpuestos ) - centavos( venta.sinImpuestos ) );

  // Con un valor que no es número la comparación también da false.
  return diferencia <= lineas + 1 ? 'misma-factura' : 'otra-factura';
}

/** Respuesta 409 con la que el microservicio protege una factura autorizada o en proceso. */
function conflictoDeNumero( error: any ): any | null {
  const respuesta = error?.response;

  return respuesta?.status === 409
    && [ 'FACTURA_AUTORIZADA', 'FACTURA_EN_PROCESO' ].includes( respuesta.data?.code )
    ? respuesta.data
    : null;
}

/**
 * La factura que ya estaba emitida, si el microservicio confirma que su contenido
 * es el mismo. Null en cualquier otro caso. Antes de guardarla hay que comprobar
 * que no sea de otra venta: dos ventas distintas pueden tener el mismo contenido.
 */
export function facturaYaEmitida( error: any ) {
  const conflicto = conflictoDeNumero( error );
  const existente = conflicto?.existente;

  if ( conflicto?.mismaFactura !== true || !/^\d{49}$/.test( texto( existente?.claveAcceso ) ) )
    return null;

  return {
    claveAcceso:       texto( existente.claveAcceso ),
    numeroComprobante: texto( existente.numeroComprobante ),
    estado:            texto( existente.estado ),
    yaExistia:         true
  };
}

/** ¿El número ya lo usa otra factura? */
export function numeroUsadoPorOtra( error: any ): boolean {
  const conflicto = conflictoDeNumero( error );

  return !!conflicto && conflicto.mismaFactura !== true;
}

export const mensajeNumeroUsado = ( numero: unknown ): string =>
  `El número ${ texto( numero ) } ya lo usa otra factura. No se guardó la clave de esa factura. ` +
  'Revisa que la identificación del cliente y los valores no hayan cambiado, y la secuencia de la sucursal.';

/** Números ocupados que se saltan en una emisión, como máximo. */
export const MAX_CAMBIOS_DE_NUMERO = 10;

/**
 * El número lo usa otra factura. `claveExistente` es null cuando el microservicio
 * comprobó que ninguno de sus envíos con ese número es el que tiene el SRI, y
 * undefined si no la informó.
 */
export class NumeroUsadoError extends BadRequestException {
  constructor( numero: unknown, readonly claveExistente?: string | null ) {
    super( mensajeNumeroUsado( numero ) );
  }

  static desde( error: any, numero: unknown ): NumeroUsadoError {
    return new NumeroUsadoError( numero, conflictoDeNumero( error )?.existente?.claveAcceso );
  }
}
