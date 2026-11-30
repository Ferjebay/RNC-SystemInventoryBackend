/** Valores que se guardan en la venta. */
export interface TotalesComprobante {
  /** Suma de las líneas, antes de descuentos. */
  subtotal: number;
  descuento: number;
  ice: number;
  iva: number;
  total: number;
}

const redondear = ( valor: number, decimales = 2 ): number => {
  const factor = 10 ** decimales;

  return Math.round( valor * factor ) / factor;
};

/**
 * Totales del comprobante a partir de los ítems que se envían al microservicio.
 *
 * Réplica exacta de su cálculo (comprobantes/calculo-detalle.ts), también en el
 * orden de las operaciones: el ICE va sobre el valor con descuento, el total suma
 * las líneas sin redondear y se redondea una sola vez, y el IVA se redondea por
 * tarifa. El total puede diferir en 1 centavo de la suma de los demás valores,
 * igual que en el XML autorizado.
 *
 * Devuelve null si algún ítem no tiene números válidos.
 */
export function totalesDelComprobante( items: any[] ): TotalesComprobante | null {
  const ivaPorTarifa: Record<string, number> = {};
  let subtotal = 0, descuento = 0, ice = 0, sinImpuestos = 0, impuestos = 0;

  for ( const item of items ) {
    const totalLinea = item.cantidad * item.precioUnitario;
    let iceLinea = 0;

    if ( item.tipo_ice && item.tarifa_ice != null )
      iceLinea = Math.round( ( totalLinea - item.descuento ) * item.tarifa_ice ) / 100;
    else if ( item.tipo_ice && item.valor_ice )
      iceLinea = redondear( item.valor_ice * item.cantidad );

    const base = ( totalLinea - item.descuento ) + iceLinea;
    const ivaLinea = ( base * item.tipo_iva ) / 100;

    subtotal  += totalLinea;
    descuento += item.descuento;
    ice       += iceLinea;

    sinImpuestos += base - iceLinea;
    impuestos    += ivaLinea + iceLinea;

    ivaPorTarifa[ item.tipo_iva ] = ( ivaPorTarifa[ item.tipo_iva ] ?? 0 ) + redondear( ivaLinea, 3 );
  }

  const iva = Object.values( ivaPorTarifa ).reduce( ( suma, valor ) => suma + redondear( valor ), 0 );

  const totales = {
    subtotal:  redondear( subtotal ),
    descuento: redondear( descuento ),
    ice:       redondear( ice ),
    iva:       redondear( iva ),
    total:     redondear( sinImpuestos + impuestos )
  };

  return items.length && Object.values( totales ).every( Number.isFinite ) ? totales : null;
}
