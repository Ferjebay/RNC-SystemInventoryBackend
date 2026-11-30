import { Injectable, HttpException, Logger, BadRequestException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { UpdateInvoiceDto } from './dto/update-invoice.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { Invoice } from './entities/invoice.entity';
import { Between, ILike, Not, Repository } from 'typeorm';
import { Sucursal } from 'src/sucursal/entities/sucursal.entity';
import { FacturasService } from 'src/comprobantes-electronicos/facturas/facturas.service';
import { InvoiceToProduct } from './entities/invoiceToProduct.entity';
import { paginar, OpcionesPaginacion, Paginado } from 'src/common/helpers/paginar.helper';
import { Company } from 'src/companies/entities/company.entity';
import { CustomersService } from 'src/customers/customers.service';
import {
  CONSUMIDOR_FINAL_MONTO_MAXIMO,
  CONSUMIDOR_FINAL_NOMBRES,
  esConsumidorFinal
} from 'src/customers/consumidor-final';
const path = require('path');
const AdmZip = require('adm-zip');
const fs = require('fs');

@Injectable()
export class InvoicesService {

  private readonly logger = new Logger('InvoiceService');

  constructor(
    @InjectRepository(Invoice)
    private readonly invoiceRepository: Repository<Invoice>,
    @InjectRepository(InvoiceToProduct)
    private readonly tablePivotRepository: Repository<InvoiceToProduct>,
    @InjectRepository(Sucursal)
    private readonly sucursalRepository: Repository<Sucursal>,
    private readonly facturaService: FacturasService,
    private readonly customerService: CustomersService
  ){}

  /**
   * Reglas del SRI que dependen del cliente.
   *
   * Se validan en el backend y no solo en el formulario porque la factura se
   * guarda antes de emitirse y el envio al SRI corre en segundo plano: un
   * comprobante invalido quedaria registrado igual.
   */
  private async validarCliente( createInvoiceDto: CreateInvoiceDto, tipo: string, sucursal_id: Sucursal ) {

    const customerId: any = ( createInvoiceDto.customer_id as any )?.id
      ?? createInvoiceDto.customer_id;

    const sucursal = await this.sucursalRepository.findOne({
      where: { id: ( sucursal_id as any )?.id ?? sucursal_id as any },
      relations: { company_id: true }
    });

    if ( !sucursal )
      throw new BadRequestException('La sucursal del comprobante no existe.');

    // El cliente tiene que existir y ser de la misma empresa. Sin esto la
    // insercion moria con un error de llave foranea (500 sin mensaje util)
    // cuando llegaba un customer_id que no estaba en la base.
    const cliente = await this.customerService.obtenerParaFacturar(
      customerId,
      sucursal.company_id?.id as any
    );

    // La proforma no es un comprobante autorizado por el SRI: ahi el tope no
    // aplica.
    const esComprobante = tipo === 'FACTURA' || tipo === 'EMISION';

    if ( !esComprobante || !esConsumidorFinal( cliente ) ) return;

    // Ficha tecnica, numeral 9.10: sobre 50 USD hay que identificar al
    // adquirente.
    if ( Number( createInvoiceDto.total ) > CONSUMIDOR_FINAL_MONTO_MAXIMO )
      throw new BadRequestException(
        `La factura supera los $${ CONSUMIDOR_FINAL_MONTO_MAXIMO.toFixed(2) }: ` +
        `debe emitirse a un cliente identificado y no a ${ CONSUMIDOR_FINAL_NOMBRES }`
      );
  }

  /**
   * Producto con cantidad no entera (la base no guarda decimales) y totales de la
   * venta según el cálculo del microservicio.
   */
  private revisarProductos( venta: CreateInvoiceDto ) {
    const invalido = venta.products.find( ({ cantidad }) => !Number.isInteger( Number( cantidad ) ) );

    return {
      cantidadInvalida: invalido && ( invalido.nombre || 'cada producto' ),
      totales: this.facturaService.totalesDeLaVenta( venta )
    };
  }

  /**
   * Guarda los cambios y las líneas de una proforma, para editarla o emitirla.
   *
   * Todo en una transacción y con la fila bloqueada: si ya no es una proforma
   * (doble clic, o se emitió desde otra pestaña) no cambia nada. Si no,
   * reemplazaría los datos de una factura emitida o la emitiría dos veces.
   */
  private async guardarProforma(
    id: string,
    sucursal_id: Sucursal,
    cambios: Partial<Invoice>,
    products: any[]
  ): Promise<void> {
    if ( !isUUID( id ) )
      throw new BadRequestException('No se encontró la proforma. Si es nueva, guárdala antes de emitirla.');

    try {
      await this.invoiceRepository.manager.transaction( async manager => {
        // Sin relaciones: Postgres no permite bloquear el lado opcional de un join.
        const proforma = await manager.findOne( Invoice, {
          where: { id },
          select: { id: true, estadoSRI: true },
          lock: { mode: 'pessimistic_write' }
        });

        if ( !proforma )
          throw new BadRequestException('La proforma no existe.');

        if ( proforma.estadoSRI?.trim() !== 'PROFORMA' )
          throw new BadRequestException(
            'Esta proforma ya se emitió o se está emitiendo. Revísala en Ventas: no se guardó ningún cambio.'
          );

        const { sucursal_id: actual } = await manager.findOne( Invoice, {
          where: { id },
          relations: { sucursal_id: { company_id: true } }
        });

        const nueva = await manager.findOne( Sucursal, {
          where: { id: ( sucursal_id as any )?.id ?? sucursal_id as any },
          relations: { company_id: true }
        });

        if ( !nueva || actual?.company_id?.id !== nueva.company_id?.id )
          throw new BadRequestException('La proforma no es de esta empresa.');

        await manager.update( Invoice, id, { ...cambios, sucursal_id: { id: nueva.id } as Sucursal });

        await manager.delete( InvoiceToProduct, { invoice_id: { id } });

        // La pantalla muestra las líneas en orden inverso al guardado.
        await manager.save( InvoiceToProduct, [ ...products ].reverse().map( product => new InvoiceToProduct(
          product.cantidad,
          product.v_total,
          product.descuento,
          { id },
          product.id
        )));
      });
    } catch (error) {
      if ( error instanceof HttpException ) throw error;

      this.handleDBExceptions( error );
    }
  }

  async create(createInvoiceDto: CreateInvoiceDto, sucursal_id: Sucursal) {

    const { cantidadInvalida, totales } = this.revisarProductos( createInvoiceDto );

    if ( cantidadInvalida )
      throw new BadRequestException(`La cantidad de ${ cantidadInvalida } debe ser un número entero.`);

    // Se guardan los totales que se emiten, no los que calcula la pantalla.
    Object.assign( createInvoiceDto, totales );

    const { products, tipo, send_messages, name_proforma, ...rest } = createInvoiceDto;

    await this.validarCliente( createInvoiceDto, tipo, sucursal_id );

    const editarProforma = createInvoiceDto.estadoSRI == 'PROFORMA' && tipo == 'PROFORMA';

    if ( editarProforma )
      await this.guardarProforma( createInvoiceDto.id, sucursal_id, {
        ...rest,
        numero_comprobante: '--- --- ---------'
      }, products );

    // Con los cambios que tenga en pantalla, aunque no se hayan guardado antes: la
    // venta tiene que quedar igual que la factura que se emite.
    if ( tipo == 'EMISION' )
      await this.guardarProforma( createInvoiceDto.id, sucursal_id, {
        customer_id:    rest.customer_id,
        forma_pago:     rest.forma_pago,
        descripcion:    rest.descripcion,
        porcentaje_iva: rest.porcentaje_iva,
        subtotal:       rest.subtotal,
        descuento:      rest.descuento,
        ice:            rest.ice,
        iva:            rest.iva,
        total:          rest.total,
        estadoSRI:      'PENDIENTE'
      }, products );

    if ( editarProforma ) {
      try {
        const ruta = path.resolve(__dirname, `../../static/SRI/PROFORMAS`);

        if(await fs.existsSync(`${ ruta }/${ name_proforma }`))
          await fs.unlinkSync(`${ ruta }/${ name_proforma }`)

        await this.facturaService.generarProforma(
          createInvoiceDto,
          sucursal_id,
          createInvoiceDto.id,
          send_messages
        );
      } catch (error) {
        console.log( error );
        throw new BadRequestException("Ocurrio un error al editar la proforma");
      }
    }else{ //Crear Factura o Proforma
      try {
        let invoiceCreated: any = { id: null };

        if (createInvoiceDto.tipo !== 'EMISION'){
          // La factura toma y CONSUME su número acá, de forma atómica: la
          // secuencia no puede depender de lo que conteste el SRI. La proforma no
          // es un comprobante, no lleva número ni toca la secuencia.
          const numeroReservado = createInvoiceDto.tipo == 'PROFORMA'
            ? null
            : await this.facturaService.reservarNumeroComprobante( sucursal_id );

          let invoiceEntity = new Invoice();
          invoiceEntity = {
            ...createInvoiceDto,
            sucursal_id,
            numero_comprobante: numeroReservado?.numComprobante ?? '--- --- ---------',
            estadoSRI: createInvoiceDto.tipo == 'PROFORMA' ? 'PROFORMA' : 'PENDIENTE'
          }

          try {
            invoiceCreated = await this.invoiceRepository.save( invoiceEntity );
          } catch ( error ) {
            // La factura no quedó guardada: nadie va a usar el número reservado.
            if ( numeroReservado )
              await this.facturaService.devolverNumeroComprobante(
                sucursal_id, 'factura', numeroReservado.ambiente, numeroReservado.secuencial
              ).catch(() => undefined);

            throw error;
          }

          const pivot: Array<InvoiceToProduct> = [];
          createInvoiceDto.products.forEach( product => {
            pivot.push(new InvoiceToProduct(
              product.cantidad,
              product.v_total,
              product.descuento,
              invoiceCreated,
              product.id
            ));
          })
          this.tablePivotRepository.save( pivot );
        }else
          invoiceCreated.id = createInvoiceDto.id

        if (createInvoiceDto.tipo == 'FACTURA' || createInvoiceDto.tipo == 'EMISION') {
          // Corre en segundo plano: la respuesta no espera al SRI. Sin el .catch
          // un fallo se perdia como unhandled rejection y la factura quedaba en
          // PENDIENTE sin ninguna pista de por que.
          this.facturaService.generarFacturaElectronica(
            createInvoiceDto,
            sucursal_id,
            invoiceCreated.id,
            'Invoice',
            createInvoiceDto.send_messages,
            createInvoiceDto.tipo == 'FACTURA'
          ).catch( async error => {
            const motivo = error?.response?.data?.message ?? error?.message ?? 'error desconocido';

            this.logger.error(`Fallo la emision de la factura ${ invoiceCreated.id }: ${ motivo }`);

            if ( invoiceCreated.id )
              await this.invoiceRepository
                .update( invoiceCreated.id, { respuestaSRI: `ERROR EMISION: ${ motivo }` } )
                .catch(() => undefined);
          });
        }else{
          // Corre en segundo plano: la respuesta no espera al PDF. El .catch es
          // obligatorio, sin él un fallo acá se vuelve unhandled rejection.
          this.facturaService.generarProforma(
            createInvoiceDto,
            sucursal_id,
            invoiceCreated.id,
            createInvoiceDto.send_messages
          ).catch( error => console.error('Error generando la proforma:', error?.message ?? error) );
        }
      } catch (error) {
        this.handleDBExceptions( error )
      }
    }
    return { ok: true };
  }

  async findAll(
      options: OpcionesPaginacion,
      tipo: string,
      sucursal_id: string,
      desde,
      hasta,
      busqueda,
      company_id: Company ): Promise<Paginado<Invoice>> {
    try {
      return await this.getVentas(options, tipo, sucursal_id, desde, hasta, busqueda, company_id)
    } catch (error) {
      this.handleDBExceptions(error);
    }
  }

  async contarTotalProforma( sucursal_id ){
    const proformas = await this.invoiceRepository.find({
      where: {
        sucursal_id: { id: sucursal_id },
        estadoSRI: 'PROFORMA'
      }
    })

    return proformas.length + 1;
  }

  async getVentas(options: OpcionesPaginacion, tipo: string, sucursal_id: string, desde, hasta, busqueda, company_id?: Company){
    try {

      let inicio, fin;
      if ( desde != "" && hasta == "" ) {
        inicio = new Date( desde );
        fin = new Date( desde );
        fin.setHours(23, 59, 59, 999);
      }
      if ( desde == "" && hasta != "" ) {
        inicio = new Date( hasta );
        fin = new Date( hasta );
        fin.setHours(23, 59, 59, 999);
      }
      if ( desde != "" && hasta != "" ) {
        inicio = new Date( desde );
        fin = new Date( hasta );
        fin.setHours(23, 59, 59, 999);
      }

      let estadoSRI: any = null
      if ( tipo == 'FACTURAS' ) estadoSRI   = Not("PROFORMA");
      else estadoSRI = tipo;

      let option: any = {
        relations: {
          user_id: true,
          sucursal_id: { company_id: { proforma: true } },
          customer_id: true,
          invoiceToProduct: { product_id: true }
        },
        where: [
          {
            numero_comprobante: ILike(`%${ busqueda }%`),
            created_at: ( desde != "" || hasta != "" ) ? Between( inicio, fin ) : null,
            sucursal_id: { id: sucursal_id, company_id: { id: company_id } },
            estadoSRI
          },
          {
            clave_acceso: ILike(`%${ busqueda }%`),
            created_at: ( desde != "" || hasta != "" ) ? Between( inicio, fin ) : null,
            sucursal_id: { id: sucursal_id, company_id: { id: company_id } },
            estadoSRI
          },
          {
            customer_id: { nombres: ILike(`%${ busqueda }%`) },
            created_at: ( desde != "" || hasta != "" ) ? Between( inicio, fin ) : null,
            sucursal_id: { id: sucursal_id, company_id: { id: company_id } },
            estadoSRI
          },
          {
            customer_id: { numero_documento: ILike(`%${ busqueda }%`) },
            created_at: ( desde != "" || hasta != "" ) ? Between( inicio, fin ) : null,
            sucursal_id: { id: sucursal_id, company_id: { id: company_id } },
            estadoSRI
          }
        ],
        order: { created_at: "DESC" }
      }

      return await paginar<Invoice>(this.invoiceRepository, options, option);

    } catch (error) {
      this.handleDBExceptions(error)
    }
  }

  async downloadComprobantes( sucursal_id: string, desde, hasta ) {

    const ventas = await this.getVentas({
      page: 1,
      limit: 1000000
    }, 'FACTURAS', sucursal_id, desde, hasta, '');

    const zip = new AdmZip();

    // Los RIDE ya no están en disco: se piden al microservicio uno a uno. Va en
    // serie a propósito, para no dispararle decenas de peticiones simultáneas.
    let fallidos = 0;

    for ( const venta of ventas.items ) {
      if ( !venta.clave_acceso ) continue;

      try {
        const pdf = await this.facturaService.descargarComprobante( 'ride', venta.clave_acceso );
        zip.addFile(`${ venta.numero_comprobante ?? venta.clave_acceso }.pdf`, pdf);
      } catch (error) {
        fallidos++;
        this.logger.warn(`No se pudo obtener el RIDE de ${ venta.clave_acceso }`);
      }
    }

    if ( fallidos > 0 )
      this.logger.warn(`Descarga masiva: ${ fallidos } de ${ ventas.items.length } comprobantes no se pudieron incluir.`);

    return zip.toBuffer();
  }

  /**
   * Entrega el archivo de un comprobante.
   *
   * El RIDE y el XML vienen del microservicio, que es quien los emitió y los
   * conserva. La proforma sí sigue siendo local: no es un comprobante del SRI,
   * se genera aquí con puppeteer.
   */
  async downloadRideXml(
    clave_acceso: string,
    tipo_documento: string,
    razon_social: string,
    tipo_comprobante: 'factura' | 'nota-credito' = 'factura',
    invoice_id?: string
  ) {

    if ( tipo_documento == 'proforma' ) {
      const carpeta = path.resolve(__dirname, `../../static/SRI/PROFORMAS`);

      if ( clave_acceso && fs.existsSync(`${ carpeta }/${ clave_acceso }`) )
        return fs.readFileSync(`${ carpeta }/${ clave_acceso }`);

      // El archivo no está: proforma anterior al arreglo de la carpeta, disco
      // limpiado o despliegue en otro servidor. El PDF de la proforma solo vive
      // acá (el SRI no la custodia, no es un comprobante), así que se rehace con
      // lo que hay en la base en vez de dejar al usuario sin descarga.
      if ( !invoice_id )
        throw new BadRequestException('Esta proforma no tiene PDF y no se puede regenerar. Edítala y guárdala.');

      const nombre = await this.regenerarProforma( invoice_id );

      return fs.readFileSync(`${ carpeta }/${ nombre }`);
    }

    if ( tipo_documento !== 'ride' && tipo_documento !== 'xml' )
      throw new BadRequestException(`Tipo de documento no soportado: ${ tipo_documento }`);

    if ( !clave_acceso )
      throw new BadRequestException(
        tipo_comprobante == 'nota-credito'
          ? 'La factura no tiene nota de crédito: no hay nada que descargar.'
          : 'La factura no tiene clave de acceso: no hay nada que descargar.'
      );

    return this.facturaService.descargarComprobante(
      tipo_documento, clave_acceso, tipo_comprobante, razon_social
    );
  }

  /**
   * Rehace el PDF de una proforma a partir de lo guardado y devuelve el nombre
   * del archivo (cambia al regenerarse, por eso se relee de la BD).
   */
  private async regenerarProforma( invoice_id: string ): Promise<string> {
    const invoice = await this.invoiceRepository.findOne({
      where: { id: invoice_id },
      relations: {
        customer_id: true,
        sucursal_id: true,
        invoiceToProduct: { product_id: true }
      }
    });

    if ( !invoice )
      throw new NotFoundException('No se encontró la proforma');

    // Postgres devuelve los numeric como texto y la plantilla llama .toFixed():
    // sin convertirlos revienta al armar el HTML.
    const numero = ( valor: any ) => Number( valor ?? 0 );

    const datosFactura = {
      ...invoice,
      customer_id: ( invoice.customer_id as any )?.id,
      subtotal:    numero( invoice.subtotal ),
      descuento:   numero( invoice.descuento ),
      iva:         numero( invoice.iva ),
      ice:         numero( invoice.ice ),
      total:       numero( invoice.total ),
      descripcion: invoice.descripcion ?? '',   // la plantilla hace .length
      products: ( invoice.invoiceToProduct ?? [] ).map( item => ({
        cantidad: numero( item.cantidad ),
        nombre:   item.product_id?.nombre ?? '',
        pvp:      numero( item.product_id?.pvp ),
        v_total:  numero( item.v_total )
      }))
    };

    // send_messages en false a propósito: esto es una descarga, no se le puede
    // reenviar el correo ni el WhatsApp al cliente por bajar un PDF.
    await this.facturaService.generarProforma(
      datosFactura,
      ( invoice.sucursal_id as any ).id,
      invoice.id,
      false
    );

    const actualizada = await this.invoiceRepository.findOne({ where: { id: invoice_id } });

    return actualizada.name_proforma;
  }

  async findOne(id: string) {
    const invoice = await this.invoiceRepository.findOne({
      where:  { id },
      relations: {
        customer_id: true,
        invoiceToProduct: { product_id: true },
        sucursal_id: { company_id: true }
      },
      select: {
        customer_id: { id: true },
        sucursal_id: { id: true, company_id: { id: true } }
      }
    });

    if ( !invoice )
      throw new NotFoundException(`No se encontro la factura/proforma`);

    return invoice;
  }

  async update(id: string, updateInvoiceDto: UpdateInvoiceDto) {
    try {
      await this.invoiceRepository.update( id, updateInvoiceDto );

      return {
        ok: true,
        msg: "Registro actualizado exitosamente"
      };

    } catch (error) {
      this.handleDBExceptions( error );
    }
  }

  async remove(id: string) {
    const pivot = await this.tablePivotRepository.find({ where: { invoice_id: { id } } });
    await this.tablePivotRepository.remove( pivot );

    return await this.invoiceRepository.delete( id );
  }

  private handleDBExceptions( error: any ) {
    if ( error.code === '23505' )
      throw new BadRequestException(error.detail);

    this.logger.error(error)
    throw new InternalServerErrorException('Unexpected error, check server logs');
  }
}
