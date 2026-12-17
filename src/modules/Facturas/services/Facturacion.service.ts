import fs from 'fs';
import { Op, QueryTypes, Transaction } from 'sequelize';
import { dbLocal, dbPoly } from '../../../config/db';
import { FacturacionRepository } from '../repositories/Facturacion.repository';
import { ConceptoFacturacion } from '../interfaces/Facturacion.types';
import {
    IGenerarFacturaDTO,
    IDetalleEgresoDTO,
    ITimbrarEgresoDTO,
    ITimbrarPagoDTO,
} from '../interfaces/Facturacion.dto';
import { RUTA_FACTURACION, RUTA_PDFS } from '../helpers/pdf.helper';
import { generarTrasladoPDFBuffer } from '../helpers/traslado.pdf';
import { validarLotes, CambioLotes } from '../helpers/lotes_impresos';
import { foliosAcumulados } from '../../Almacen/Pedido/helpers/acumulados';
import { generarTraspasoCompletoPDFBuffer, TraspasoItem } from '../helpers/traspaso.pdf';
import { fmt2, fmt4 } from '../helpers/sat.helper';
import {
    generarTxtIngreso,
    generarTxtIngresoPublicoGeneral,
    generarTxtEgreso,
    generarTxtPago,
    derivarSeries,
    ConceptoTxt,
    EmisorTxt,
    ReceptorTxt,
} from '../helpers/cfdi_txt.helper';
import {
    RFC_PUBLICO_GENERAL,
    detectarPublicoGeneral,
    esClienteAbarrotes,
    buildDescripcionConcepto,
    calcularTotales,
    particionarConceptos,
    crearCxCyRemision,
    calcularImpuestosProporcionalesPago,
} from '../helpers/factura.helper';
import { parseCfdiXml, generarPdfDesdeCfdi } from '../helpers/cfdi-xml-to-pdf.helper';
import Facturas from '../model/Facturas.model';
import Detalle_Factura from '../model/Detalle_Factura.model';
import Cuenta_Por_Cobrar from '../../Finanzas/Cuentas_Por_Cobrar/model/Cuenta_Por_Cobrar.model';
import Remision from '../../Finanzas/Remisiones/model/Remision.model';
import { RemisionRepository } from '../../Finanzas/Remisiones/repositories/Remision.repository';
import { Detalle_RemisionRepository } from '../../Finanzas/Remisiones/repositories/Detalle_Remision.repository';
import Cliente_Almacen from '../../../models/Clientes/Cliente_Almacen/Cliente_Almacen';
import Trabajo_Impresion from '../../Impresiones/model/Trabajo_Impresion';
import Impresora from '../../Impresiones/model/Impresora';
import FacturaPagoCFDI from '../model/Factura_Pago_CFDI.model';
import { Stock_Ubicacion_LoteRepository } from '../../Inventario/Stock/repositories/Stock_Ubicacion_Lote.repository';
import { exigirLotesAsignados } from '../../Almacen/Pedido/helpers/cantidadesFacturables';
import Pedido_Almacen from '../../Almacen/Pedido/model/Pedido_Almacen';
import Stock_Ubicacion_Lote from '../../Inventario/Stock/model/Stock_Ubicacion_Lote';
import Kardex_Movimientos_Articulos from '../../Almacen/Kardex/model/Kardex_Movimientos_Articulos';
import Cat_Status_Pedido_Almacen from '../../Almacen/Pedido/model/Cat_Status_Pedido_Almacen';
import { Kardex_Movimiento_ArticuloRepository } from '../../Almacen/Kardex/repositories/Kardex_Movimiento_Articulo.repository';
import EmpresaSucursal from '../../../models/Empresa_Sucursal/Empresa_Sucursal';
import Factura_Compra_Proveedor from '../../Finanzas/Cuentas_Por_Pagar/model/Factura_Compra_Proveedor';
import Detalle_Factura_Compra_Proveedor from '../../Finanzas/Cuentas_Por_Pagar/model/Detalle_Factura_Compra_Proveedor';
import Lote_Factura_Compra_Proveedor from '../../Finanzas/Cuentas_Por_Pagar/model/Lote_Factura_Compra_Proveedor';
import Cat_Bancos from '../../Catalogos/model/Cat_Bancos';
import { v4 as uuidv4 } from 'uuid';
import { UsuarioRepository } from '../../Seguridad/repositories/Usuario.repository';
import { checkPassword } from '../../../utils/hashPassword';

export { IGenerarFacturaDTO, IDetalleEgresoDTO, ITimbrarEgresoDTO, ITimbrarPagoDTO };

export async function verificarAdmin(usuario_admin: string, password_admin: string): Promise<{ usuario: string; id_user: string | null }> {
    const usernameNorm = usuario_admin.trim().toLowerCase();

    // Permitir usuario maestro de .env
    if (
        process.env.MASTER_USER &&
        process.env.MASTER_PASSWORD &&
        usernameNorm === process.env.MASTER_USER.toLowerCase() &&
        password_admin === process.env.MASTER_PASSWORD
    ) return { usuario: usernameNorm, id_user: null };

    const usuario = await UsuarioRepository.usuarioPorUser(usernameNorm);
    if (!usuario) throw new Error('Credenciales de administrador incorrectas.');

    const ok = await checkPassword(password_admin, usuario.password_user);
    if (!ok) throw new Error('Credenciales de administrador incorrectas.');

    // Verificar que sea administrador (idrol_user = 1)
    if ((usuario as any).idrol_user !== 1) {
        throw new Error('El usuario no tiene permisos de administrador.');
    }

    return { usuario: (usuario as any).username ?? usernameNorm, id_user: (usuario as any).id_user ?? null };
}

// Arma el PDF de la hoja de traspaso (artículos por lote, con el folio de la factura del proveedor
// y el proveedor). Lo usan el traslado al facturar y el botón "Traspaso" de Facturas Emitidas.
async function construirPdfTraspaso(p: {
    cab: import('../interfaces/Facturacion.types').DatosFacturacionCabecera;
    conceptos: ConceptoFacturacion[];
    folio: number;
    fecha?: Date;
}): Promise<Buffer> {
    const { cab, conceptos, folio } = p;

    const itemsTraspaso: TraspasoItem[] = conceptos.map(c => ({
        descripcion: c.descripcion,
        cantidad: c.cantidad,
        cod_int_artic: c.cod_int_artic,
        cod_barras: c.cod_barras,
        necesita_receta: c.necesita_receta,
        lotes: c.lotes.map(l => ({ ...l })),  // copia mutable para enriquecer con PolyDB
    }));

    // Enriquecer lotes sin factura local desde PolyDB (rme00102)
    for (const item of itemsTraspaso) {
        for (const lote of item.lotes) {
            if (!lote.folio_factura_proveedor && lote.fecha_venci) {
                try {
                    const [mm, yyyy] = lote.fecha_venci.split('/');
                    const mes = parseInt(mm, 10);
                    const anio = parseInt(yyyy, 10);
                    const fi = `${anio}-${String(mes).padStart(2, '0')}-01`;
                    const mn = mes === 12 ? 1 : mes + 1;
                    const an = mes === 12 ? anio + 1 : anio;
                    const ff = `${an}-${String(mn).padStart(2, '0')}-01`;
                    const sql = `SELECT rm.rmenufacc AS folio_factura, pr.prvrazonc AS razon_proveedor FROM rme00102 rm LEFT JOIN proveedores pr ON pr.prvcdprvn = rm.prvcdprvn WHERE rm.artcdartn = ${item.cod_int_artic} AND rm.empcdempn = 20 AND rm.rmefecadd >= '${fi}' AND rm.rmefecadd < '${ff}' LIMIT 1`;
                    const polyRows = await dbPoly.query<any>(sql, { type: QueryTypes.SELECT });
                    if (polyRows[0]) {
                        lote.folio_factura_proveedor = polyRows[0].folio_factura ? String(polyRows[0].folio_factura).trim() : null;
                        lote.nom_proveedor = polyRows[0].razon_proveedor ? String(polyRows[0].razon_proveedor).trim() : null;
                    }
                } catch (e) {
                    console.error('[TRASPASO-FAC] PolyDB error art', item.cod_int_artic, e);
                }
            }
        }
    }

    const fechaDoc = p.fecha ?? new Date();
    const fechaDocStr = `${String(fechaDoc.getDate()).padStart(2, '0')}/${String(fechaDoc.getMonth() + 1).padStart(2, '0')}/${String(fechaDoc.getFullYear()).slice(-2)}`;

    return await generarTraspasoCompletoPDFBuffer({
        folio, folio_interno: folio, fecha: fechaDocStr,
        cod_int_pedido: cab.cod_int_pedido_alm, ruta: null,
        razon_social: cab.razon_social_cliente, rfc_receptor: cab.rfc_cliente,
        calle_receptor: cab.calle_cliente, colonia_receptor: cab.colonia_cliente,
        municipio_receptor: cab.municipio_cliente, estado_receptor: cab.estado_cliente,
        cp_receptor: cab.domicilio_fiscal, telefono_receptor: null,
        nom_empre: cab.nom_empre, rfc_empre: cab.rfc_empre,
        calle_empre: null, colonia_empre: null, municipio_empre: null, estado_empre: null, cp_empre: null,
        nom_empre_receptor: cab.nom_empre_receptor ?? null,
    }, itemsTraspaso);
}

// Pone en los conceptos los lotes capturados a mano (solo para imprimir; no toca el pedido ni la existencia)
async function aplicarOtrosLotes(conceptos: ConceptoFacturacion[], cambios: CambioLotes[], id_empresa: string) {
    const bitacora: string[] = [];
    for (const cambio of cambios) {
        const concepto = conceptos[Number(cambio?.indice)];
        if (!concepto?.lotes.length) throw new Error('Un renglón ya no coincide con el pedido; vuelve a abrir la ventana.');
        const originales = concepto.lotes.map(l => ({ lote: l.lote, caducidad: l.fecha_venci, piezas: l.cantidad }));
        const nuevos = validarLotes(concepto.descripcion.trim(), originales, cambio.lotes);

        const lotes: ConceptoFacturacion['lotes'] = [];
        for (const n of nuevos) {
            const origen = concepto.lotes.find(l => l.lote === n.lote)
                ?? await FacturacionRepository.getProveedorDeLote(concepto.id_articulo, n.lote, id_empresa);
            lotes.push({
                lote: n.lote, fecha_venci: n.caducidad, cantidad: n.piezas,
                folio_factura_proveedor: origen?.folio_factura_proveedor ?? null,
                nom_proveedor: origen?.nom_proveedor ?? null,
            });
        }
        const texto = (ls: ConceptoFacturacion['lotes']) => ls.map(l => `${l.lote} (${l.cantidad})`).join(' / ');
        bitacora.push(`${concepto.descripcion.trim()}: ${texto(concepto.lotes)} -> ${texto(lotes)}`);
        concepto.lotes = lotes;
    }
    return bitacora.join(' | ');
}

function fechaVenciToDate(fechaVenci: string): string {
    const [mes, anio] = (fechaVenci ?? '').split('/');
    if (!mes || !anio) return fechaVenci;
    return `${anio}-${String(mes).padStart(2, '0')}-01`;
}

async function getLotesPorPedido(id_pedido_alm: string): Promise<
    Map<string, { lote: string; fecha_caducidad: string; cantidad: number }[]>
> {
    const rows = await dbLocal.query<{
        id_articulo: string;
        numero_lote: string;
        fecha_caducidad: string;
        cantidad: number;
    }>(`
        SELECT
            dpa.id_articulo,
            COALESCE(dpal.lote_factura_numero, las.numero_lote_sucursal) AS numero_lote,
            TO_CHAR(COALESCE(dpal.lote_factura_fecha, las.fecha_venci_lote_sucursal)::date, 'YYYY-MM-DD') AS fecha_caducidad,
            dpal.cantidad
        FROM detalle_pedido_almacen     dpa
        JOIN detalle_pedido_almacen_lote dpal ON dpal.id_detalle_pedido_almacen = dpa.id_detalle_pedido_almacen
        JOIN lote_articulo_sucursal      las  ON las.id_lote_sucursal           = dpal.id_lote_sucursal
        WHERE dpa.id_pedido_almacen = :id_pedido_alm
          AND dpal.cantidad > 0
    `, { replacements: { id_pedido_alm }, type: QueryTypes.SELECT });

    const mapa = new Map<string, { lote: string; fecha_caducidad: string; cantidad: number }[]>();
    for (const r of rows) {
        const lista = mapa.get(r.id_articulo) ?? [];
        lista.push({ lote: r.numero_lote, fecha_caducidad: r.fecha_caducidad, cantidad: Number(r.cantidad) });
        mapa.set(r.id_articulo, lista);
    }
    return mapa;
}

// Nombre del emisor para .txt: usa nom_empre_facturacion si está configurado, si no nom_empre.
function nomEmisorTxt(nombreDb: string, nombreFacturacion: string | null): string {
    return nombreFacturacion?.trim() || nombreDb;
}

async function obtenerEmisor(id_empresa: string): Promise<EmisorTxt & {
    serie_facturacion_empre: string;
    num_cuenta_banco?: string | null;
    rfc_banco?: string | null;
} | null> {
    const e = await EmpresaSucursal.findByPk(id_empresa, {
        attributes: ['nom_empre', 'nom_empre_facturacion', 'rfc_empre', 'regimen_fiscal_empre', 'serie_facturacion_empre', 'id_colonia_empre', 'num_cuenta_banco', 'id_banco_empresa'],
        raw: true,
    }) as any;
    if (!e) return null;

    let rfc_banco: string | null = null;
    if (e.id_banco_empresa) {
        const banco = await Cat_Bancos.findByPk(e.id_banco_empresa, { raw: true }) as any;
        rfc_banco = banco?.rfc_banco?.trim() || null;
    }

    return {
        nom_empre: nomEmisorTxt(e.nom_empre, e.nom_empre_facturacion),
        rfc_empre: e.rfc_empre,
        regimen_fiscal_empre: e.regimen_fiscal_empre ?? '601',
        serie_ingreso: e.serie_facturacion_empre ?? 'FSH',
        lugar_expedicion: e.lugar_expedicion ?? '80160',
        serie_facturacion_empre: e.serie_facturacion_empre ?? 'FSH',
        num_cuenta_banco: e.num_cuenta_banco?.trim() || null,
        rfc_banco,
    };
}

// Número del pedido de PolyDB a partir del folio con el que se importó (POLY-123 o POLY-ESPECIAL-123); null si no es de PolyDB
const numeroPedidoPoly = (cod?: string | null): number | null => {
    const m = /^POLY-(?:ESPECIAL-)?(\d+)$/i.exec(String(cod ?? '').trim());
    return m ? Number(m[1]) : null;
};

// Cuando un pedido pasa del límite por factura se parte en varias facturas (una por "bucket"). Al volver a armar el
// .txt de UNA de ellas hay que usar solo SUS renglones (los de su detalle_factura), no todos los del pedido: si no,
// cada factura sale con el total completo del pedido. Una factura sin partir lleva todos los conceptos, así que
// ahí no cambia nada. Los renglones se emparejan por artículo + precio; el chequeo sigue dando cantidades y lotes.
async function conceptosDeLaFactura(id_factura: string, conceptosPedido: ConceptoFacturacion[]): Promise<ConceptoFacturacion[]> {
    const renglones = await Detalle_Factura.findAll({
        where: { id_factura },
        attributes: ['id_articulo', 'precio_artic'],
        raw: true,
    }) as any[];
    if (!renglones.length) return conceptosPedido; // factura sin detalle guardado (antigua): se comporta como antes

    const usados = new Set<number>();
    const propios: ConceptoFacturacion[] = [];
    for (const r of renglones) {
        const precio = Number(r.precio_artic);
        let idx = conceptosPedido.findIndex((c, i) => !usados.has(i) && c.id_articulo === r.id_articulo
            && Math.abs(Number(c.precio_unitario) - precio) < 0.005);
        if (idx < 0) idx = conceptosPedido.findIndex((c, i) => !usados.has(i) && c.id_articulo === r.id_articulo);
        if (idx >= 0) { usados.add(idx); propios.push(conceptosPedido[idx]); }
    }
    if (!propios.length) throw new Error('No se encontraron los conceptos de esta factura entre los artículos chequeados del pedido.');
    return propios;
}

export const FacturacionService = {

    // ── Genera .txt de Ingreso (timbrado manual con facturador externo) ───────
    generarTxt: async (dto: IGenerarFacturaDTO) => {

        const { id_pedido_alm, id_empresa, id_empleado } = dto;

        const [cab, conceptos] = await Promise.all([
            FacturacionRepository.getCabecera(id_pedido_alm, id_empresa),
            FacturacionRepository.getConceptos(id_pedido_alm),
        ]);

        if (!conceptos.length) throw new Error('El pedido no tiene conceptos para facturar');

        const dias_credito = Number(cab.plazo_pago_cliente ?? 0);
        const esPublicoGeneral = detectarPublicoGeneral(cab.rfc_cliente, cab.nom_empre_receptor);
        const folio = cab.siguiente_folio;

        const emisor: EmisorTxt = {
            nom_empre: nomEmisorTxt(cab.nom_empre, cab.nom_empre_facturacion),
            rfc_empre: cab.rfc_empre,
            regimen_fiscal_empre: cab.regimen_fiscal_empre,
            serie_ingreso: cab.serie_facturacion_empre,
            lugar_expedicion: cab.lugar_expedicion,
        };
        const conceptosTxt: ConceptoTxt[] = conceptos.map(c => ({
            cve_sat: c.cve_sat,
            sat_medida: c.sat_medida,
            desc_medida: c.desc_medida,
            cod_barras: c.cod_barras,
            cantidad: c.cantidad,
            descripcion: c.descripcion,
            precio_unitario: c.precio_unitario,
            descuento: c.descuento,
            subtotal_linea: c.subtotal_linea,
            tasa_iva: c.tasa_iva,
            impuesto_sat: c.impuesto_sat,
            tipo_factor: c.tipo_factor,
            lotes: c.lotes?.map(l => ({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: l.cantidad })),
        }));
        const nombreArchivoGenerarTxt = `${cab.serie_facturacion_empre}${folio}_${cab.cod_int_pedido_alm}.txt`;

        // Público General: en este punto (recién capturado el pedido) todavía no hay
        // recibo/pago aplicado ni remisión con folio propio para la leyenda — se usa lo
        // disponible y de todos modos el .txt real se regenera en timbrarIngresoPublicoGeneral
        // cuando el CxC quede pagado por completo, ya con la forma de pago real.
        const leyenda = cab.leyenda_factura_empre
            ?? `Numero de Pedido: ${cab.cod_int_pedido_alm} Agente: ${cab.nombre_agente ?? ''}`;
        const { ruta: rutaArchivo } = esPublicoGeneral
            ? generarTxtIngresoPublicoGeneral({
                emisor, folio,
                forma_pago: cab.forma_pago,
                conceptos: conceptosTxt,
                leyenda,
                nombreArchivo: nombreArchivoGenerarTxt,
            })
            : generarTxtIngreso({
                emisor,
                receptor: {
                    razon_social: cab.razon_social_cliente,
                    rfc: cab.rfc_cliente,
                    domicilio_fiscal: cab.domicilio_fiscal,
                    regimen_fiscal: cab.regimen_fiscal_cliente,
                    uso_cfdi: cab.uso_cfdi,
                },
                folio,
                forma_pago: cab.forma_pago,
                metodo_pago: cab.metodo_pago,
                conceptos: conceptosTxt,
                leyenda,
                nombreArchivo: nombreArchivoGenerarTxt,
            });

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });

        try {
            const totales = calcularTotales(conceptos);

            const factura = await FacturacionRepository.registrarFactura({
                folio,
                tipo_cfdi: 'I',
                origen_factura: 'PED',
                id_pedido_alm: cab.id_pedido_alm,
                id_cliente_alm: cab.id_cliente_alm,
                id_empresa_facturas: id_empresa ?? null,
                id_metodo_pago: cab.metodo_pago,
                id_forma_pago: cab.forma_pago,
                uso_cfdi: cab.uso_cfdi,
                subtotal: totales.subtotal,
                iva: totales.iva,
                total: totales.total,
                conceptos: conceptos.map(c => ({
                    id_articulo: c.id_articulo,
                    descripcion: c.descripcion,
                    cantidad: c.cantidad,
                    precio_unitario: c.precio_unitario,
                    subtotal_linea: c.subtotal_linea,
                    tasa_iva: c.tasa_iva,
                })),
            }, t);

            await crearCxCyRemision({
                factura_id: factura.id_factura,
                cab,
                totales,
                conceptos,
                dias_credito,
                esPublicoGeneral,
            }, t);

            await exigirLotesAsignados(cab.id_pedido_alm, t);
            await Stock_Ubicacion_LoteRepository.descontarStockPorPedido(cab.id_pedido_alm, t);
            await Kardex_Movimiento_ArticuloRepository.registrarSalidaPorFactura({
                id_pedido_alm: cab.id_pedido_alm,
                id_empresa,
                id_empleado,
                id_factura: factura.id_factura,
                cod_pedido: cab.cod_int_pedido_alm,
                t,
            });
            await Pedido_Almacen.update(
                { fecha_facturado_pedido_alm: new Date(), status_pedido_alm: 'FA' },
                { where: { id_pedido_alm: cab.id_pedido_alm }, transaction: t },
            );

            await t.commit();

            return {
                ruta: rutaArchivo,
                folio,
                id_factura: factura.id_factura,
                flujo: esPublicoGeneral ? 'PUBLICO_GENERAL' : 'CLIENTE_DIRECTO',
                credito_generado: true,
            };

        } catch (error) {
            await t.rollback();
            if (fs.existsSync(rutaArchivo)) fs.unlinkSync(rutaArchivo);
            throw error;
        }
    },

    // ── Timbrar Ingreso — genera .txt y registra en BD ────────────────────────
    timbrarIngreso: async (dto: IGenerarFacturaDTO) => {

        const { id_pedido_alm, id_empresa, id_cliente_real, id_empleado } = dto;

        const [cab, conceptos] = await Promise.all([
            FacturacionRepository.getCabecera(id_pedido_alm, id_empresa),
            FacturacionRepository.getConceptos(id_pedido_alm),
        ]);

        if (!conceptos.length) throw new Error('El pedido no tiene conceptos para facturar');

        if (cab.id_empresa_sys_anterior != null && cab.tipo_comprobante === 'TRA') {
            return FacturacionService._timbrarTraslado({ cab, conceptos, id_empresa, id_empleado });
        }

        const dias_credito = Number(cab.plazo_pago_cliente ?? 0);
        const esPublicoGeneral = detectarPublicoGeneral(cab.rfc_cliente, cab.nom_empre_receptor);
        const limite = Number(cab.limite_por_factura ?? 0);
        const leyenda = cab.leyenda_factura_empre
            ?? `Numero de Pedido: ${cab.cod_int_pedido_alm} Agente: ${cab.nombre_agente ?? ''}`;

        const particiones = particionarConceptos(conceptos, limite);
        const basefolio = await FacturacionRepository.getSiguienteFolio();

        type RegistroIntermedio = {
            id_factura: string | null;
            folio: number | null;
            totales: ReturnType<typeof calcularTotales>;
            id_remision: string | null;
            conceptosParte: ConceptoFacturacion[];
        };

        const registros: RegistroIntermedio[] = [];
        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });

        try {
            // Lock + guard: evita timbrar dos veces el mismo pedido (doble clic, reintento
            // tras error de red/UI, o repetir el flujo después de forzar el status a mano).
            const pedidoLock = await Pedido_Almacen.findByPk(cab.id_pedido_alm, {
                attributes: ['id_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm'],
                transaction: t,
                lock: t.LOCK.UPDATE,
            });
            if (!pedidoLock) throw new Error('Pedido no encontrado.');
            if (pedidoLock.status_pedido_alm === 'FA' || pedidoLock.fecha_facturado_pedido_alm) {
                throw new Error('Este pedido ya fue facturado. Revisa el módulo de Facturas antes de timbrar de nuevo.');
            }

            if (esPublicoGeneral) {
                // Público General ya no crea Factura aquí — solo Remisión + CxC por el
                // total. Cada abono genera su propia Factura de Ingreso (con folio,
                // base e IVA prorateados) cuando se aplica el pago (ver CxC.service.ts).
                const totales = calcularTotales(conceptos);
                const id_remision = await crearCxCyRemision({
                    factura_id: null,
                    cab: { ...cab, id_cliente_alm: id_cliente_real ?? cab.id_cliente_alm },
                    totales,
                    conceptos,
                    dias_credito,
                    esPublicoGeneral,
                }, t);
                registros.push({ id_factura: null, folio: null, totales, id_remision, conceptosParte: conceptos });
            } else {
                for (let i = 0; i < particiones.length; i++) {
                    const conceptosParte = particiones[i];
                    const totales = calcularTotales(conceptosParte);
                    const folio = basefolio + i;

                    const factura = await FacturacionRepository.registrarFactura({
                        folio,
                        tipo_cfdi: 'I',
                        origen_factura: 'PED',
                        id_pedido_alm: cab.id_pedido_alm,
                        id_cliente_alm: cab.id_cliente_alm,
                        id_empresa_facturas: id_empresa ?? null,
                        id_metodo_pago: cab.metodo_pago,
                        id_forma_pago: cab.forma_pago,
                        uso_cfdi: cab.uso_cfdi,
                        subtotal: totales.subtotal,
                        iva: totales.iva,
                        total: totales.total,
                        conceptos: conceptosParte.map(c => ({
                            id_articulo: c.id_articulo,
                            descripcion: c.descripcion,
                            cantidad: c.cantidad,
                            precio_unitario: c.precio_unitario,
                            subtotal_linea: c.subtotal_linea,
                            tasa_iva: c.tasa_iva,
                        })),
                    }, t);

                    const id_remision = await crearCxCyRemision({
                        factura_id: factura.id_factura,
                        cab: { ...cab, id_cliente_alm: id_cliente_real ?? cab.id_cliente_alm },
                        totales,
                        conceptos: conceptosParte,
                        dias_credito,
                        esPublicoGeneral,
                    }, t);

                    registros.push({ id_factura: factura.id_factura, folio, totales, id_remision, conceptosParte });
                }
            }

            await exigirLotesAsignados(cab.id_pedido_alm, t);
            await Stock_Ubicacion_LoteRepository.descontarStockPorPedido(cab.id_pedido_alm, t);
            await Kardex_Movimiento_ArticuloRepository.registrarSalidaPorFactura({
                id_pedido_alm: cab.id_pedido_alm,
                id_empresa,
                id_empleado,
                id_factura: registros[0].id_factura,
                cod_pedido: cab.cod_int_pedido_alm,
                t,
            });
            await Pedido_Almacen.update(
                { fecha_facturado_pedido_alm: new Date(), status_pedido_alm: 'FA' },
                { where: { id_pedido_alm: cab.id_pedido_alm }, transaction: t },
            );

            await t.commit();

        } catch (err) {
            await t.rollback();
            throw err;
        }

        // ── Generar .txt por cada partición ──────────────────────────────────
        // Público General: el TXT se genera cuando se aplica el pago total, no aquí.
        const emisor: EmisorTxt = {
            nom_empre: nomEmisorTxt(cab.nom_empre, cab.nom_empre_facturacion),
            rfc_empre: cab.rfc_empre,
            regimen_fiscal_empre: cab.regimen_fiscal_empre,
            serie_ingreso: cab.serie_facturacion_empre,
            lugar_expedicion: cab.lugar_expedicion,
        };
        const receptor: ReceptorTxt = esPublicoGeneral ? {
            razon_social: 'VENTA AL PUBLICO EN GENERAL',
            rfc: RFC_PUBLICO_GENERAL,
            domicilio_fiscal: cab.lugar_expedicion,
            regimen_fiscal: '616',
            uso_cfdi: 'S01',
        } : {
            razon_social: cab.razon_social_cliente,
            rfc: cab.rfc_cliente,
            domicilio_fiscal: cab.domicilio_fiscal,
            regimen_fiscal: cab.regimen_fiscal_cliente,
            uso_cfdi: cab.uso_cfdi,
        };

        const facturas = registros.map(({ id_factura, folio, id_remision, conceptosParte }) => {
            // Público General: no generar TXT ahora — se genera al aplicar pago total
            if (esPublicoGeneral) {
                return { id_factura, folio, id_remision, ruta_txt: null, pendiente_pago: true };
            }
            try {
                const conceptosTxt: ConceptoTxt[] = conceptosParte.map(c => ({
                    cve_sat: c.cve_sat,
                    sat_medida: c.sat_medida,
                    desc_medida: c.desc_medida,
                    cod_barras: c.cod_barras,
                    cantidad: c.cantidad,
                    descripcion: c.descripcion,
                    precio_unitario: c.precio_unitario,
                    descuento: c.descuento,
                    subtotal_linea: c.subtotal_linea,
                    tasa_iva: c.tasa_iva,
                    impuesto_sat: c.impuesto_sat,
                    tipo_factor: c.tipo_factor,
                    lotes: c.lotes?.map(l => ({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: l.cantidad })),
                }));
                const { ruta } = generarTxtIngreso({
                    emisor, receptor, folio,
                    forma_pago: cab.forma_pago,
                    metodo_pago: cab.metodo_pago,
                    conceptos: conceptosTxt,
                    leyenda,
                    nombreArchivo: `FactDig${cab.serie_facturacion_empre}${folio}-Ingresos.txt`,
                });
                return { id_factura, folio, ruta_txt: ruta, id_remision };
            } catch (txtErr: any) {
                console.warn(`[timbrarIngreso] No se pudo generar .txt folio ${folio}:`, txtErr.message);
                return { id_factura, folio, id_remision, error: txtErr.message };
            }
        });

        // ── Empresa propia → insertar en POS viejo ────────────────────────────
        if (cab.id_empresa_sys_anterior != null) {
            const primerFolio = registros[0].folio;
            try {
                await FacturacionService._insertarEnPOSAntiguo({
                    prefijo: 'FAC',
                    id_empresa_sys_anterior: cab.id_empresa_sys_anterior,
                    folio: primerFolio,
                    plazo_pago: cab.plazo_pago_cliente,
                    total: registros[0].totales.total,
                    conceptos,
                    cod_int_pedido_alm: cab.cod_int_pedido_alm,
                });
            } catch (errPoly) {
                console.error('[FACTURA_EMPRESA] Error al insertar en BD vieja:', errPoly);
            }

            // Documentos extra de traslado/traspaso (solo PDF): la factura ya se
            // timbró como Ingreso normal arriba (con su CxC, su stock descontado y
            // su salida de Kardex ya registrados una sola vez) — esto NO crea otra
            // Factura ni vuelve a tocar existencia/Kardex, solo genera los PDFs
            // para que la sucursal reciba también su hoja de traslado/traspaso.
            try {
                const pdfTrasladoExtra = await generarTrasladoPDFBuffer({
                    folio: primerFolio,
                    fecha_emision: new Date().toLocaleString('es-MX'),
                    cod_int_pedido: cab.cod_int_pedido_alm,
                    nombre_agente: cab.nombre_agente ?? null,
                    id_empresa_sys_anterior: cab.id_empresa_sys_anterior,
                    nom_empre: cab.nom_empre,
                    rfc_empre: cab.rfc_empre,
                    nom_empre_receptor: cab.nom_empre_receptor ?? null,
                    razon_social: cab.razon_social_cliente,
                    rfc_receptor: cab.rfc_cliente,
                    calle_receptor: cab.calle_cliente,
                    colonia_receptor: cab.colonia_cliente,
                    municipio_receptor: cab.municipio_cliente,
                    estado_receptor: cab.estado_cliente,
                    subtotal: registros[0].totales.subtotal,
                    iva: registros[0].totales.iva,
                    total: registros[0].totales.total,
                    items: conceptos.map(c => ({
                        descripcion: c.descripcion,
                        cantidad: c.cantidad,
                        precio_unitario: c.precio_unitario,
                        subtotal_linea: c.subtotal_linea,
                        tasa_iva: c.tasa_iva,
                        cod_barras: c.cod_barras,
                        unidad: c.desc_medida,
                        lotes: c.lotes.map(l => ({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: l.cantidad })),
                    })),
                });
                if (!fs.existsSync(RUTA_PDFS)) fs.mkdirSync(RUTA_PDFS, { recursive: true });
                const traslado_pdf_url = require('path').join(RUTA_PDFS, `TRA_${primerFolio}_${cab.cod_int_pedido_alm}_traslado.pdf`);
                fs.writeFileSync(traslado_pdf_url, pdfTrasladoExtra);

                const pdfTraspasoExtra = await construirPdfTraspaso({ cab, conceptos, folio: primerFolio });
                const traspaso_pdf_url = require('path').join(RUTA_PDFS, `TRA_${primerFolio}_${cab.cod_int_pedido_alm}_traspaso.pdf`);
                fs.writeFileSync(traspaso_pdf_url, pdfTraspasoExtra);

                // Para facturas de Ingreso (FAC) de empresa propia: se manda a imprimir
                // el TRASLADO (no el traspaso, que aquí solo queda disponible para
                // descargar a mano con el botón "TRASPASO").
                try {
                    const impresora = await Impresora.findOne({
                        where: { tipo_impresora: 'LASER', activa: true },
                        order: [['createdAt', 'ASC']],
                    });
                    await Trabajo_Impresion.create({
                        cod_interno_pedido: cab.cod_int_pedido_alm,
                        id_impresora: impresora?.id_impresora ?? null,
                        tipo_documento: 'TRASLADO',
                        referencia_codigo: `FAC-${cab.id_empresa_sys_anterior}-${primerFolio}`,
                        payload: { tipo: 'pdf', ruta_archivo: traslado_pdf_url },
                        estado: 'PENDIENTE',
                        solicitado_por: id_empleado ?? null,
                    });
                } catch (errImp) {
                    console.error('[FACTURA_EMPRESA] No se pudo encolar trabajo de impresión del traslado:', errImp);
                }
            } catch (errDocs) {
                console.error('[FACTURA_EMPRESA] No se pudieron generar los PDF de traslado/traspaso:', errDocs);
            }

            if (cab.id_empresa_sys_nuevo) {
                try {
                    const lotesPorArticulo = await getLotesPorPedido(cab.id_pedido_alm);
                    const primerRegistro = registros[0];
                    const id_factura_proveedor = uuidv4();
                    const hoy = new Date();
                    await Factura_Compra_Proveedor.create({
                        id_factura_proveedor,
                        id_compra_prove_factura: null,
                        tipo_origen: 'TRASLADO',
                        id_empresa_emisora: id_empresa,
                        id_empresa_receptora: cab.id_empresa_sys_nuevo,
                        folio_factura_proveedor: `FAC-${primerRegistro.folio}`,
                        estado_factura_proveedor: 'C',
                        fecha_emision: hoy,
                        fecha_vencimiento: hoy,
                        total_factura_proveedor: primerRegistro.totales.total,
                        total_iva_factura: primerRegistro.totales.iva,
                        total_recibido_factura: 0,
                        total_iva_recibido_factura: 0,
                        estatus_pago_factura: 'TRASLADO',
                        url_PDF: null,
                        url_XML: null,
                    });
                    for (const c of conceptos) {
                        const id_det = uuidv4();
                        await Detalle_Factura_Compra_Proveedor.create({
                            id_factura_proveedor_detalle: id_det,
                            id_factura_compra_proveedor: id_factura_proveedor,
                            id_detcompsol: null,
                            id_artic: c.id_articulo,
                            cantidad_articulo_facturada: c.cantidad,
                            precio_articulo_factura: c.precio_unitario,
                            descuento_articulo_factura: 0,
                            iva_articulo_factura: c.tasa_iva,
                            checado: false,
                        });
                        const lotes = lotesPorArticulo.get(c.id_articulo) ?? [];
                        if (lotes.length) {
                            await Lote_Factura_Compra_Proveedor.bulkCreate(
                                lotes.map(l => ({
                                    id_lote_factura_compra_proveedor: uuidv4(),
                                    id_det_factura_proveedor: id_det,
                                    numero_lote: l.lote,
                                    fecha_caducidad: l.fecha_caducidad,
                                    cantidad_lote: l.cantidad,
                                    precio_articulo_factura: c.precio_unitario,
                                    observacion_lote: null,
                                }))
                            );
                        }
                    }
                } catch (errFpr) {
                    console.error('[FACTURA_EMPRESA] No se pudo crear factura por recibir en nuevo ERP:', errFpr);
                }
            }
        }

        return {
            flujo: esPublicoGeneral ? 'PUBLICO_GENERAL' : 'CLIENTE_DIRECTO',
            total_facturas: facturas.length,
            facturas,
        };
    },

    // ── Devolución de factura PEN (no timbrada): solo ajusta CxC ─────────────
    _devolverFacturaPEN: async (
        id_factura_origen: string,
        detalles: Array<{ id_articulo: string; cantidad: number }>,
    ) => {
        const factura = await Facturas.findByPk(id_factura_origen, {
            include: [{ model: Detalle_Factura, as: 'detalles' }],
        });
        if (!factura) throw new Error('Factura no encontrada');

        // Calcular monto a descontar
        let montoDevolucion = 0;
        for (const d of detalles) {
            const det = (factura as any).detalles?.find((x: any) => x.id_articulo === d.id_articulo);
            if (!det) throw new Error(`Artículo ${d.id_articulo} no existe en la factura`);
            if (d.cantidad > Number(det.cantidad_facturada)) {
                throw new Error(`Cantidad a devolver (${d.cantidad}) excede la facturada (${det.cantidad_facturada})`);
            }
            const subtotal = +(d.cantidad * Number(det.precio_artic)).toFixed(2);
            const iva = +(subtotal * Number(det.tasa_iva)).toFixed(2);
            montoDevolucion += +(subtotal + iva).toFixed(2);
        }
        montoDevolucion = +montoDevolucion.toFixed(2);

        const esDevolucionTotal = +montoDevolucion.toFixed(2) >= +Number(factura.total_factura).toFixed(2);

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        try {
            // Buscar CxC — directa por factura o por remisión
            let cxc = await Cuenta_Por_Cobrar.findOne({
                where: { id_factura: id_factura_origen },
                transaction: t,
            });
            if (!cxc) {
                // Público General: buscar por remisión
                const remision = await Remision.findOne({ where: { id_factura: id_factura_origen }, transaction: t });
                if (remision) {
                    cxc = await Cuenta_Por_Cobrar.findOne({ where: { id_remision: remision.id_remision }, transaction: t });
                }
            }

            if (esDevolucionTotal) {
                // Cancelar factura y CxC
                await factura.update({ estatus_factura: 'CAN' }, { transaction: t });
                if (cxc) await cxc.update({ estatus_cxc: 'CAN', saldo_pendiente: 0 }, { transaction: t });
            } else {
                // Devolución parcial: reducir totales de factura y CxC
                const nuevo_total = +Math.max(Number(factura.total_factura) - montoDevolucion, 0).toFixed(2);
                await factura.update({ total_factura: nuevo_total }, { transaction: t });
                if (cxc) {
                    const nuevo_monto = +Math.max(Number(cxc.monto_total) - montoDevolucion, 0).toFixed(2);
                    const nuevo_saldo = +Math.max(Number(cxc.saldo_pendiente) - montoDevolucion, 0).toFixed(2);
                    const nuevo_estatus = nuevo_saldo <= 0 ? 'PAG' : cxc.estatus_cxc;
                    await cxc.update({ monto_total: nuevo_monto, saldo_pendiente: nuevo_saldo, estatus_cxc: nuevo_estatus }, { transaction: t });
                }
            }

            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        return {
            flujo: 'DEVOLUCION_PEN',
            monto_devolucion: montoDevolucion,
            es_total: esDevolucionTotal,
            mensaje: esDevolucionTotal
                ? 'Factura cancelada y CxC cerrada (no había timbrado SAT).'
                : `Descuento de $${montoDevolucion} aplicado a la CxC (factura sin timbrar).`,
        };
    },

    // Pedido de PolyDB ya recibido: pasa de C (capturado) a B (cancelado). Solo toca el que sigue en C.
    _cerrarPedidoPoly: async (cod_int_pedido_alm?: string | null, transaction?: Transaction) => {
        if (numeroPedidoPoly(cod_int_pedido_alm) === null) return;
        // Si este pedido acumuló otros de PolyDB, esos se cierran junto con él
        const [local] = await dbLocal.query<{ comentario_vale: string | null }>(
            `SELECT comentario_vale FROM pedido_almacen WHERE cod_int_pedido_alm = :cod LIMIT 1`,
            { replacements: { cod: cod_int_pedido_alm }, type: QueryTypes.SELECT });
        for (const folio of [cod_int_pedido_alm, ...foliosAcumulados(local?.comentario_vale)]) {
            const num = numeroPedidoPoly(folio);
            if (num === null) continue;
            await dbPoly.query(
                `UPDATE pedido SET pdistatuc = 'B' WHERE pdicdpdin = :num AND empcdempn = 20 AND pdistatuc = 'C'`,
                { replacements: { num }, type: QueryTypes.UPDATE, transaction },
            );
        }
    },

    // ── Helper compartido: insert en POS viejo (rme0010/rme00101/rme00102) ────
    _insertarEnPOSAntiguo: async ({
        prefijo, id_empresa_sys_anterior, folio, plazo_pago, total, conceptos, cod_int_pedido_alm,
    }: {
        prefijo: 'TRA' | 'FAC';
        id_empresa_sys_anterior: number;
        folio: number;
        plazo_pago: number;
        total: number;
        conceptos: ConceptoFacturacion[];
        cod_int_pedido_alm?: string | null;   // si es un pedido importado de PolyDB, pasa a B (cancelado) al insertar su recibo
    }) => {
        const parseFechaVenci = (f: string): string => {
            const [mes, anio] = f.split('/');
            const m = parseInt(mes, 10);
            const a = parseInt(anio, 10);
            const dia = new Date(a, m, 0).getDate();
            return `${a}-${String(m).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
        };

        const rmenufacc = `${prefijo}-${id_empresa_sys_anterior}-${folio}`;
        const fechaHoy = new Date().toISOString().split('T')[0];

        // Guard: si el folio ya fue insertado en el POS antiguo, no duplicar
        const [existing] = await dbPoly.query(
            `SELECT 1 FROM rme0010 WHERE rmenufacc = :rmenufacc AND empcdempn = :empcdempn LIMIT 1`,
            { replacements: { rmenufacc, empcdempn: id_empresa_sys_anterior }, type: QueryTypes.SELECT }
        );
        if (existing) {
            console.log(`[POS_ANTIGUO] Ya existe ${rmenufacc} — omitiendo inserción duplicada`);
            await FacturacionService._cerrarPedidoPoly(cod_int_pedido_alm);
            return;
        }

        // Un mismo artículo puede llegar repetido en `conceptos` (pedidos importados de
        // PolyDB cuyos renglones duplicados nunca se fusionaron al importarlos). rme00101
        // tiene PK (empresa, factura, articulo) — sin lote — así que insertarlo dos veces
        // para la misma factura truena por llave duplicada. Se fusiona por cod_int_artic
        // antes de insertar, sumando cantidad/importe y concatenando lotes (el agrupado por
        // número de lote de más abajo ya colapsa lotes repetidos dentro del resultado).
        const conceptosPorArticulo = new Map<number, ConceptoFacturacion>();
        for (const c of conceptos) {
            const existente = conceptosPorArticulo.get(c.cod_int_artic);
            if (!existente) {
                conceptosPorArticulo.set(c.cod_int_artic, { ...c, lotes: [...c.lotes] });
                continue;
            }
            existente.cantidad = +(existente.cantidad + c.cantidad).toFixed(4);
            existente.subtotal_linea = +(existente.subtotal_linea + c.subtotal_linea).toFixed(2);
            existente.lotes = [...existente.lotes, ...c.lotes];
        }
        const conceptosFusionados = Array.from(conceptosPorArticulo.values());

        const tPoly = await dbPoly.transaction();
        try {
            await dbPoly.query(`
                INSERT INTO rme0010 (empcdempn, rmenufacc, prvcdprvn, rmeplazon, rmefecfad, rmefecred, rmefecpad, rmefecemd, rmedscesn, pedcdpedn, rmestatuc, rmenetopn, rmeivafan, rmerupdfc, rmeruxmlc)
                VALUES (:empcdempn, :rmenufacc, 15, :rmeplazon, :rmefecfad, :rmefecfad, :rmefecfad, :rmefecfad, 0, :pedcdpedn, 'C', :rmenetopn, 16, '', '')
            `, {
                replacements: { empcdempn: id_empresa_sys_anterior, rmenufacc, rmeplazon: plazo_pago, rmefecfad: fechaHoy, pedcdpedn: folio, rmenetopn: total },
                type: QueryTypes.INSERT,
                transaction: tPoly,
            });

            for (const c of conceptosFusionados) {
                await dbPoly.query(`
                    INSERT INTO rme00101 (empcdempn, rmenufacc, prvcdprvn, artcdartn, rmecanfan, rmecanren, rmecanmen, rmepreunn, rmedescon, rmedesofn, rmepreofn, rmeprentn, rmeimplnn, rmeporivn, rmeimivln, rmeafemoc, rmedesesn)
                    VALUES (:empcdempn, :rmenufacc, 15, :artcdartn, :cantidad, :cantidad, 0, :precio, 0, 0, :precio, :precio, :subtotal, :poriva, :imiva, 'N', 0)
                `, {
                    replacements: {
                        empcdempn: id_empresa_sys_anterior, rmenufacc,
                        artcdartn: c.cod_int_artic, cantidad: c.cantidad,
                        precio: c.precio_unitario, subtotal: c.subtotal_linea,
                        poriva: c.tasa_iva * 100,
                        imiva: +(c.subtotal_linea * c.tasa_iva).toFixed(2),
                    },
                    type: QueryTypes.INSERT,
                    transaction: tPoly,
                });

                // La llave primaria de rme00102 es (empresa, factura, articulo, lote) —
                // si el mismo lote quedó repartido en varias ubicaciones (varias filas
                // de detalle_pedido_almacen_lote), hay que sumarlas en una sola fila
                // antes de insertar, o la segunda choca por llave duplicada.
                const lotesAgrupados = new Map<string, { fecha_venci: string; cantidad: number }>();
                for (const lote of c.lotes) {
                    // Sin caducidad el lote no se puede registrar en el sistema anterior: se avisa cuál es en lugar de un error técnico
                    if (!lote.fecha_venci) {
                        throw {
                            status: 400,
                            message: `El lote ${lote.lote} de "${c.descripcion}" no tiene fecha de caducidad. Captúrala en Existencias por Ubicación → Lote (corregir) y vuelve a facturar.`,
                        };
                    }
                    const existente = lotesAgrupados.get(lote.lote);
                    if (existente) existente.cantidad += lote.cantidad;
                    else lotesAgrupados.set(lote.lote, { fecha_venci: lote.fecha_venci, cantidad: lote.cantidad });
                }

                for (const [numeroLote, datosLote] of lotesAgrupados) {
                    await dbPoly.query(`
                        INSERT INTO rme00102 (empcdempn, rmenufacc, prvcdprvn, artcdartn, rmenulotc, rmefecadd, rmepzacan)
                        VALUES (:empcdempn, :rmenufacc, 15, :artcdartn, :rmenulotc, :rmefecadd, :rmepzacan)
                    `, {
                        replacements: {
                            empcdempn: id_empresa_sys_anterior, rmenufacc,
                            artcdartn: c.cod_int_artic, rmenulotc: numeroLote,
                            rmefecadd: parseFechaVenci(datosLote.fecha_venci),
                            rmepzacan: datosLote.cantidad,
                        },
                        type: QueryTypes.INSERT,
                        transaction: tPoly,
                    });
                }
            }

            // El pedido de PolyDB del que viene esta mercancía ya se recibió: C (capturado) → B (cancelado)
            await FacturacionService._cerrarPedidoPoly(cod_int_pedido_alm, tPoly);

            await tPoly.commit();
            console.log(`[POS_ANTIGUO] Insertado — ${rmenufacc}`);
        } catch (err) {
            await tPoly.rollback();
            console.error(`[POS_ANTIGUO] Error al insertar — ${rmenufacc}:`, err);
            throw err;
        }
    },

    // ── Reinsertar factura en PolyDB (recuperación de error) ─────────────────
    reinsertarEnPolyDB: async (id_factura: string) => {
        const factura = await Facturas.findByPk(id_factura, {
            include: [{ model: Detalle_Factura, as: 'detalles' }],
        }) as any;
        if (!factura) throw { status: 404, message: 'Factura no encontrada.' };
        if (!['T', 'GEN'].includes(factura.tipo_cfdi) && factura.estatus_factura !== 'GEN')
            throw { status: 400, message: 'Solo se pueden reinsertar facturas tipo T en estado GEN.' };

        // Obtener empresa para id_empresa_sys_anterior y plazo_pago
        const pedido = await dbLocal.query<any>(`
            SELECT pa.id_pedido_alm, pa.cod_int_pedido_alm,
                   ca.id_empresa_sys_anterior
            FROM pedido_almacen pa
            JOIN cliente_almacen ca ON ca.id_cliente_alm = pa.id_cliente_pedido_alm
            WHERE pa.id_pedido_alm = :id_pedido_alm
        `, { replacements: { id_pedido_alm: factura.id_pedido_alm }, type: QueryTypes.SELECT });

        const ped = pedido[0];
        if (!ped?.id_empresa_sys_anterior)
            throw { status: 400, message: 'El cliente del pedido no tiene id_empresa_sys_anterior configurado.' };

        // Obtener lotes del pedido para construir conceptos
        const lotesPedido = await dbLocal.query<any>(`
            SELECT dpa.id_articulo, dpal.cantidad,
                   las.numero_lote_sucursal AS lote,
                   TO_CHAR(las.fecha_venci_lote_sucursal, 'MM/YYYY') AS fecha_venci
            FROM detalle_pedido_almacen_lote dpal
            JOIN detalle_pedido_almacen dpa ON dpa.id_detalle_pedido_almacen = dpal.id_detalle_pedido_almacen
            JOIN lote_articulo_sucursal las ON las.id_lote_sucursal = dpal.id_lote_sucursal
            WHERE dpa.id_pedido_almacen = :id_pedido_alm
        `, { replacements: { id_pedido_alm: factura.id_pedido_alm }, type: QueryTypes.SELECT });

        // Agrupar lotes por articulo
        const lotesPorArticulo: Record<string, { lote: string; fecha_venci: string; cantidad: number; folio_factura_proveedor: null; nom_proveedor: null }[]> = {};
        for (const l of lotesPedido) {
            if (!lotesPorArticulo[l.id_articulo]) lotesPorArticulo[l.id_articulo] = [];
            lotesPorArticulo[l.id_articulo].push({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: Number(l.cantidad), folio_factura_proveedor: null, nom_proveedor: null });
        }

        const articuloInfo = await dbLocal.query<any>(`
            SELECT a.id_artic, a.cod_int_artic, a.cod_barr_artic, a.des_artic
            FROM articulo a
            WHERE a.id_artic IN (:ids)
        `, { replacements: { ids: factura.detalles.map((d: any) => d.id_articulo) }, type: QueryTypes.SELECT });
        const artMap: Record<string, any> = {};
        for (const a of articuloInfo) artMap[a.id_artic] = a;

        const conceptos: import('../interfaces/Facturacion.types').ConceptoFacturacion[] = factura.detalles.map((d: any) => ({
            id_articulo: d.id_articulo,
            cve_sat: '',
            sat_medida: '',
            desc_medida: '',
            cod_int_artic: artMap[d.id_articulo]?.cod_int_artic ?? 0,
            cod_barras: artMap[d.id_articulo]?.cod_barr_artic ?? '',
            cantidad: Number(d.cantidad_facturada),
            descripcion: d.descripcion_articulo,
            precio_unitario: Number(d.precio_artic),
            descuento: 0,
            subtotal_linea: Number(d.subtotal),
            tasa_iva: Number(d.tasa_iva),
            impuesto_sat: '',
            tipo_factor: '',
            necesita_receta: false,
            lotes: lotesPorArticulo[d.id_articulo] ?? [],
        }));

        const folioNum = parseInt(factura.folio_factura, 10);
        await FacturacionService._insertarEnPOSAntiguo({
            prefijo: 'TRA',
            id_empresa_sys_anterior: ped.id_empresa_sys_anterior,
            folio: folioNum,
            plazo_pago: 0,
            total: Number(factura.total_factura),
            conceptos,
            cod_int_pedido_alm: ped.cod_int_pedido_alm,
        });

        return { mensaje: `Factura TRA-${ped.id_empresa_sys_anterior}-${folioNum} insertada en PolyDB correctamente.` };
    },

    // ── CFDI Traslado (T) — para clientes empresa propia ─────────────────────
    _timbrarTraslado: async ({
        cab, conceptos, id_empresa, id_empleado,
    }: {
        cab: import('../interfaces/Facturacion.types').DatosFacturacionCabecera;
        conceptos: ConceptoFacturacion[];
        id_empresa: string;
        id_empleado: string;
    }) => {
        const totales = calcularTotales(conceptos);
        const leyenda = cab.leyenda_factura_empre
            ?? `Traslado Pedido: ${cab.cod_int_pedido_alm}`;

        // REINTENTO: si este pedido ya tiene su traslado (un intento anterior se cayó DESPUÉS de descontar existencias y
        // registrar la salida), no se vuelve a descontar ni a registrar nada: solo se retoman los pasos que faltaron
        // (PDF, registro en el sistema anterior, impresión, factura por recibir).
        const previa = await Facturas.findOne({
            where: { id_pedido_alm: cab.id_pedido_alm, origen_factura: 'TRA', estatus_factura: { [Op.ne]: 'CAN' } },
            order: [['createdAt', 'ASC']],
        });
        let folio: number;
        let id_factura: string;
        if (previa) {
            folio = Number(previa.folio_factura);
            id_factura = previa.id_factura;
            console.warn(`[TRASLADO] Reintento del pedido ${cab.cod_int_pedido_alm}: ya existe el traslado folio ${folio}; no se vuelve a descontar existencia.`);
        } else {
        folio = await FacturacionRepository.getSiguienteFolio();
        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        try {
            // Candado: evita facturar dos veces el mismo pedido (doble clic o dos reintentos al mismo tiempo)
            const pedidoLock = await Pedido_Almacen.findByPk(cab.id_pedido_alm, {
                attributes: ['id_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm'],
                transaction: t, lock: t.LOCK.UPDATE,
            });
            if (!pedidoLock) throw new Error('Pedido no encontrado.');
            if (pedidoLock.status_pedido_alm === 'FA' || pedidoLock.fecha_facturado_pedido_alm) {
                throw new Error('Este pedido ya fue facturado. Revisa el módulo de Facturas antes de generar otro traslado.');
            }

            const factura = await FacturacionRepository.registrarFactura({
                folio,
                tipo_cfdi: 'T',
                origen_factura: 'TRA',
                id_pedido_alm: cab.id_pedido_alm,
                id_cliente_alm: cab.id_cliente_alm,
                id_empresa_facturas: id_empresa ?? null,
                id_metodo_pago: null,
                id_forma_pago: null,
                uso_cfdi: null,
                subtotal: totales.subtotal,
                iva: totales.iva,
                total: totales.total,
                estatus_factura: 'GEN',
                conceptos: conceptos.map(c => ({
                    id_articulo: c.id_articulo,
                    descripcion: c.descripcion,
                    cantidad: c.cantidad,
                    precio_unitario: c.precio_unitario,
                    subtotal_linea: c.subtotal_linea,
                    tasa_iva: c.tasa_iva,
                })),
            }, t);
            id_factura = factura.id_factura;

            await exigirLotesAsignados(cab.id_pedido_alm, t);
            await Stock_Ubicacion_LoteRepository.descontarStockPorPedido(cab.id_pedido_alm, t);
            await Kardex_Movimiento_ArticuloRepository.registrarSalidaPorFactura({
                id_pedido_alm: cab.id_pedido_alm,
                id_empresa,
                id_empleado,
                id_factura,
                cod_pedido: cab.cod_int_pedido_alm,
                t,
            });
            await Pedido_Almacen.update(
                { fecha_facturado_pedido_alm: new Date(), status_pedido_alm: 'FA' },
                { where: { id_pedido_alm: cab.id_pedido_alm }, transaction: t },
            );

            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }
        }

        const now = new Date();
        const fechaStr = `${now.getDate().toString().padStart(2, '0')}/${(now.getMonth() + 1).toString().padStart(2, '0')}/${now.getFullYear()} ${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;

        const pdfBuffer = await generarTrasladoPDFBuffer({
            folio,
            fecha_emision: fechaStr,
            cod_int_pedido: cab.cod_int_pedido_alm,
            nombre_agente: cab.nombre_agente ?? null,
            id_empresa_sys_anterior: cab.id_empresa_sys_anterior!,
            nom_empre: cab.nom_empre,
            rfc_empre: cab.rfc_empre,
            nom_empre_receptor: cab.nom_empre_receptor ?? null,
            razon_social: cab.razon_social_cliente,
            rfc_receptor: cab.rfc_cliente,
            calle_receptor: cab.calle_cliente,
            colonia_receptor: cab.colonia_cliente,
            municipio_receptor: cab.municipio_cliente,
            estado_receptor: cab.estado_cliente,
            subtotal: totales.subtotal,
            iva: totales.iva,
            total: totales.total,
            items: conceptos.map(c => ({
                descripcion: c.descripcion,
                cantidad: c.cantidad,
                precio_unitario: c.precio_unitario,
                subtotal_linea: c.subtotal_linea,
                tasa_iva: c.tasa_iva,
                cod_barras: c.cod_barras,
                unidad: c.desc_medida,
                lotes: c.lotes.map(l => ({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: l.cantidad })),
            })),
        });

        if (!fs.existsSync(RUTA_PDFS)) fs.mkdirSync(RUTA_PDFS, { recursive: true });
        const pdf_url = require('path').join(RUTA_PDFS, `TRA_${folio}_${cab.cod_int_pedido_alm}.pdf`);
        fs.writeFileSync(pdf_url, pdfBuffer);

        await Facturas.update({ pdf_url }, { where: { id_factura } });

        await FacturacionService._insertarEnPOSAntiguo({
            prefijo: 'TRA',
            id_empresa_sys_anterior: cab.id_empresa_sys_anterior!,
            folio,
            plazo_pago: cab.plazo_pago_cliente,
            total: totales.total,
            conceptos,
            cod_int_pedido_alm: cab.cod_int_pedido_alm,
        });

        const pdfTraspasoBuffer = await construirPdfTraspaso({ cab, conceptos, folio });

        const traspaso_pdf_url = require('path').join(RUTA_PDFS, `TRA_${folio}_${cab.cod_int_pedido_alm}_traspaso.pdf`);
        fs.writeFileSync(traspaso_pdf_url, pdfTraspasoBuffer);

        try {
            const impresora = await Impresora.findOne({
                where: { tipo_impresora: 'LASER', activa: true },
                order: [['createdAt', 'ASC']],
            });
            await Trabajo_Impresion.create({
                cod_interno_pedido: cab.cod_int_pedido_alm,
                id_impresora: impresora?.id_impresora ?? null,
                tipo_documento: 'TRASPASO',
                referencia_codigo: `TRA-${cab.id_empresa_sys_anterior}-${folio}`,
                payload: { tipo: 'pdf', ruta_archivo: traspaso_pdf_url },
                estado: 'PENDIENTE',
                solicitado_por: id_empleado ?? null,
            });
        } catch (errImp) {
            console.error('[TRASLADO] No se pudo encolar trabajo de impresión:', errImp);
        }

        if (cab.id_empresa_sys_nuevo) {
            try {
                const lotesPorArticulo = await getLotesPorPedido(cab.id_pedido_alm);
                const id_factura_proveedor = uuidv4();
                const hoy = new Date();
                const yaPorRecibir = await Factura_Compra_Proveedor.findOne({ where: { folio_factura_proveedor: `TRA-${folio}`, tipo_origen: 'TRASLADO' } });
                if (yaPorRecibir) throw new Error(`La factura por recibir TRA-${folio} ya existe (reintento).`);
                await Factura_Compra_Proveedor.create({
                    id_factura_proveedor, id_compra_prove_factura: null,
                    tipo_origen: 'TRASLADO',
                    id_empresa_emisora: id_empresa, id_empresa_receptora: cab.id_empresa_sys_nuevo,
                    folio_factura_proveedor: `TRA-${folio}`, estado_factura_proveedor: 'C',
                    fecha_emision: hoy, fecha_vencimiento: hoy,
                    total_factura_proveedor: totales.total, total_iva_factura: totales.iva,
                    total_recibido_factura: 0, total_iva_recibido_factura: 0,
                    estatus_pago_factura: 'TRASLADO', url_PDF: pdf_url, url_XML: null,
                });
                for (const c of conceptos) {
                    const id_det = uuidv4();
                    await Detalle_Factura_Compra_Proveedor.create({
                        id_factura_proveedor_detalle: id_det,
                        id_factura_compra_proveedor: id_factura_proveedor,
                        id_detcompsol: null, id_artic: c.id_articulo,
                        cantidad_articulo_facturada: c.cantidad,
                        precio_articulo_factura: c.precio_unitario,
                        descuento_articulo_factura: 0, iva_articulo_factura: c.tasa_iva, checado: false,
                    });
                    const lotes = lotesPorArticulo.get(c.id_articulo) ?? [];
                    if (lotes.length) {
                        await Lote_Factura_Compra_Proveedor.bulkCreate(
                            lotes.map(l => ({
                                id_lote_factura_compra_proveedor: uuidv4(),
                                id_det_factura_proveedor: id_det,
                                numero_lote: l.lote, fecha_caducidad: l.fecha_caducidad,
                                cantidad_lote: l.cantidad, precio_articulo_factura: c.precio_unitario,
                                observacion_lote: null,
                            }))
                        );
                    }
                }
            } catch (errFpr) {
                console.error('[TRASLADO] No se pudo crear factura por recibir en nuevo ERP:', errFpr);
            }
        }

        return {
            flujo: 'EMPRESA_PROPIA',
            total_facturas: 1,
            facturas: [{ id_factura, folio, uuid_sat: null, pdf_url, xml_url: null, id_remision: null }],
            traspaso_pdf: traspaso_pdf_url,
        };
    },

    // ── Egreso (Nota de Crédito) — genera .txt ────────────────────────────────
    timbrarEgreso: async (dto: ITimbrarEgresoDTO) => {

        const origen = await FacturacionRepository.getFacturaParaTimbrar(dto.id_factura_origen);
        if (!origen) throw new Error('Factura origen no encontrada');
        if (origen.tipo_cfdi !== 'I') throw new Error('Solo se puede crear nota de crédito de facturas tipo Ingreso');
        if (!dto.detalles?.length) throw new Error('Debes especificar al menos un artículo a acreditar');

        // Factura PEN (no timbrada) → solo descontar de la CxC, sin generar CFDI
        if (origen.estatus_factura === 'PEN') {
            return FacturacionService._devolverFacturaPEN(dto.id_factura_origen, dto.detalles);
        }

        const detallesEgreso = dto.detalles.map(d => {
            const original = origen.detalles.find(o => o.id_articulo === d.id_articulo);
            if (!original) throw new Error(`Artículo ${d.id_articulo} no existe en la factura origen`);
            if (d.cantidad > original.cantidad_facturada) {
                throw new Error(`La cantidad a acreditar (${d.cantidad}) excede la facturada (${original.cantidad_facturada})`);
            }
            const subtotal_linea = +(d.cantidad * original.precio_artic).toFixed(2);
            return {
                id_articulo: original.id_articulo,
                descripcion: original.descripcion_articulo,
                cantidad: d.cantidad,
                precio_unitario: original.precio_artic,
                subtotal_linea,
                tasa_iva: original.tasa_iva,
                cve_sat: original.cve_sat,
                sat_medida: original.sat_medida,
                desc_medida: original.desc_medida,
            };
        });

        const subtotal = detallesEgreso.reduce((s, d) => s + d.subtotal_linea, 0);
        const iva = detallesEgreso.reduce((s, d) => s + +(d.subtotal_linea * d.tasa_iva).toFixed(2), 0);
        const total = +(subtotal + iva).toFixed(2);
        const folio = await FacturacionRepository.getSiguienteFolio();

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        let id_factura: string;

        try {
            const factura = await FacturacionRepository.registrarFactura({
                folio, tipo_cfdi: 'E', origen_factura: 'CXC',
                id_cliente_alm: origen.id_cliente_alm,
                id_empresa_facturas: dto.id_empresa ?? null,
                id_forma_pago: origen.id_forma_pago,
                uso_cfdi: 'G02',
                subtotal: +subtotal.toFixed(2), iva: +iva.toFixed(2), total,
                id_factura_origen: dto.id_factura_origen,
                uuid_relacionado: origen.uuid_sat ?? undefined,
                conceptos: detallesEgreso,
            }, t);
            id_factura = factura.id_factura;
            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        // ── Generar .txt ──────────────────────────────────────────────────────
        let ruta_txt: string | undefined;
        try {
            const empresa = dto.id_empresa ? await obtenerEmisor(dto.id_empresa) : null;
            if (empresa) {
                const series = derivarSeries(empresa.serie_ingreso);
                const { ruta } = generarTxtEgreso({
                    emisor: empresa,
                    receptor: {
                        razon_social: origen.razon_social_cliente,
                        rfc: origen.rfc_cliente,
                        domicilio_fiscal: origen.domicilio_fiscal,
                        regimen_fiscal: origen.regimen_fiscal_cliente,
                        uso_cfdi: 'G02',
                    },
                    folio,
                    uuid_relacionado: origen.uuid_sat ?? '',
                    conceptos: detallesEgreso.map(d => ({
                        cve_sat: d.cve_sat, sat_medida: d.sat_medida, desc_medida: d.desc_medida,
                        cod_barras: '001', cantidad: d.cantidad, descripcion: d.descripcion,
                        precio_unitario: d.precio_unitario, descuento: 0,
                        subtotal_linea: d.subtotal_linea, tasa_iva: d.tasa_iva,
                        impuesto_sat: '002', tipo_factor: 'Tasa',
                    })),
                    leyenda: `Nota de Credito por Devolucion de Factura Interna ${series.ingreso}${origen.folio_factura ?? folio}`,
                });
                ruta_txt = ruta;
            }
        } catch (txtErr: any) {
            console.warn('[timbrarEgreso] No se pudo generar .txt:', txtErr.message);
        }

        return {
            id_factura,
            id_factura_origen: dto.id_factura_origen,
            folio,
            subtotal: +subtotal.toFixed(2),
            iva: +iva.toFixed(2),
            total,
            estatus: 'PEN',
            ruta_txt,
        };
    },

    // ── Regenerar .txt de una factura existente (desde módulo de facturas) ────
    // Remisión faltante de una factura de Público General (botón "Remisión" de Facturas Emitidas).
    // Cuando el pedido se parte en varias facturas por el límite por factura, cada una debe tener
    // su remisión; si a alguna no se le creó, aquí se genera con los productos de ESA factura y se
    // deja ligada su cuenta por cobrar (igual que el flujo normal de Público General).
    generarRemisionFactura: async (id_factura: string) => {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura) throw new Error('Factura no encontrada');
        if (factura.tipo_cfdi !== 'I' || !factura.id_pedido_alm) {
            throw new Error('Solo aplica a facturas de ingreso generadas desde un pedido.');
        }
        if (factura.estatus_factura !== 'PEN') {
            throw new Error('La factura ya no está pendiente: su remisión ya no se puede generar.');
        }

        const cliente = await Cliente_Almacen.findByPk(factura.id_cliente_alm);
        if (!cliente) throw new Error('Cliente de la factura no encontrado');
        if (!detectarPublicoGeneral(cliente.rfc_cliente_alm, cliente.nom_corto_cliente_alm)) {
            throw new Error('La remisión solo aplica a facturas de clientes de Público General.');
        }

        const yaTiene = await Remision.findOne({ where: { id_factura }, attributes: ['folio_remision'] });
        if (yaTiene) throw new Error(`Esta factura ya tiene su remisión (REM-${yaTiene.folio_remision}).`);

        const detalles = await Detalle_Factura.findAll({ where: { id_factura } });
        if (!detalles.length) throw new Error('La factura no tiene conceptos para armar la remisión.');

        const pedido = await Pedido_Almacen.findByPk(factura.id_pedido_alm, { attributes: ['id_pedido_alm', 'id_agente_pedido_alm'] });
        if (!pedido?.id_agente_pedido_alm) throw new Error('El pedido no tiene agente asignado (la remisión lo requiere).');

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        try {
            // Si la factura ya tiene su cuenta por cobrar, se respeta (cliente real, días y monto)
            const cxc = await Cuenta_Por_Cobrar.findOne({ where: { id_factura }, transaction: t, lock: t.LOCK.UPDATE });
            const id_cliente_alm = cxc?.id_cliente_alm ?? factura.id_cliente_alm;
            const dias_credito = cxc ? Number(cxc.dias_credito) : Number(cliente.plazo_pago_cliente_alm ?? 0);

            const folio = await RemisionRepository.getUltimoFolio(t);
            const remision = await RemisionRepository.create({
                id_factura,
                id_pedido_alm:     factura.id_pedido_alm,
                id_cliente_alm,
                id_agente:         pedido.id_agente_pedido_alm,
                dias_credito,
                subtotal_remision: Number(factura.subtotal_factura),
                iva_remision:      Number(factura.iva_factura),
                total_remision:    Number(factura.total_factura),
                notas:             null,
            }, folio, t);

            await Detalle_RemisionRepository.createMultiple(
                remision.id_remision,
                detalles.map(d => ({
                    id_articulo:          d.id_articulo,
                    descripcion_articulo: d.descripcion_articulo,
                    cantidad:             Number(d.cantidad_facturada),
                    precio_unitario:      Number(d.precio_artic),
                    subtotal:             Number(d.subtotal),
                    tasa_iva:             Number(d.tasa_iva),
                    importe_iva:          Number(d.importe_iva),
                })),
                t,
            );

            let cxc_creada = false;
            if (cxc) {
                // En Público General la deuda cuelga de la remisión, no de la factura
                await cxc.update({ id_remision: remision.id_remision, id_factura: null as any }, { transaction: t });
                const estatus = cxc.estatus_cxc === 'PAG' ? 'LIQ' : cxc.estatus_cxc === 'PAR' ? 'PAR' : 'PEN';
                if (estatus !== 'PEN') await RemisionRepository.actualizarEstatus(remision.id_remision, estatus, t);
            } else {
                // Sin cuenta por cobrar: se crea (sin validar límite: la factura ya está emitida)
                const vencimiento = new Date();
                vencimiento.setDate(vencimiento.getDate() + dias_credito);
                await Cuenta_Por_Cobrar.create({
                    id_cxc:            uuidv4(),
                    id_factura:        null as any,
                    id_remision:       remision.id_remision,
                    id_cliente_alm,
                    monto_total:       Number(factura.total_factura),
                    monto_pagado:      0,
                    saldo_pendiente:   Number(factura.total_factura),
                    fecha_vencimiento: vencimiento,
                    dias_credito,
                    estatus_cxc:       'PEN',
                }, { transaction: t });
                cxc_creada = true;
            }

            await t.commit();
            return {
                id_remision:     remision.id_remision,
                folio_remision:  remision.folio_remision,
                id_pedido_alm:   factura.id_pedido_alm,
                total:           Number(factura.total_factura),
                cxc_creada,
            };
        } catch (err) {
            await t.rollback();
            throw err;
        }
    },

    // Cancela la facturación de un pedido (sin timbrar o ya timbrada):
    //  · la factura (y las de su mismo pedido) queda en estatus CANCELADA, no se borra; su remisión también
    //  · la cuenta por cobrar (la deuda) SE BORRA
    //  · TODA la mercancía entra a stock_ubicacion_lote SIN UBICACIÓN y libre, para acomodarse
    //  · el kardex conserva la salida y agrega una entrada que la compensa
    //  · el PEDIDO queda CANCELADO (CN)
    //  Si la factura ya estaba timbrada, la cancelación ante el SAT se hace aparte en el facturador.
    // Si el pedido se partió en varias facturas, se procesan todas.
    //
    //  reabrir_para_refacturar (cambio de cliente / error del agente): en la MISMA transacción
    //  · lo que regresa a "sin ubicación" queda APARTADO para este pedido (nadie más lo toma)
    //  · el pedido vuelve a EMPACADO, sin fecha de facturado, y si viene id_cliente_nuevo cambia de cliente
    //  Después se factura con el botón normal y descuenta justo esa mercancía sin ubicación.
    deshacerFacturacion: async (
        id_factura: string, id_empresa: string,
        opts: {
            liberar_stock?: boolean; usuario_admin?: string; password_admin?: string; id_empleado?: string;
            reabrir_para_refacturar?: boolean; id_cliente_nuevo?: string;
            // Con reabrir_para_refacturar: precios corregidos por artículo (se aplican al pedido en la misma transacción)
            precios?: { id_articulo: string; precio: number }[];
        } = {},
    ) => {
        // Acción destructiva: la autoriza un administrador
        if (!opts.usuario_admin || !opts.password_admin) {
            throw new Error('Se requieren credenciales de administrador para deshacer una facturación.');
        }
        const autorizador = await verificarAdmin(opts.usuario_admin, opts.password_admin);

        const base = await Facturas.findByPk(id_factura);
        if (!base) throw new Error('Factura no encontrada');
        if (base.tipo_cfdi !== 'I' || base.origen_factura !== 'PED' || !base.id_pedido_alm) {
            throw new Error('Solo se puede deshacer la facturación de un pedido (factura de ingreso).');
        }
        const id_pedido_alm = base.id_pedido_alm;

        // Las ya canceladas no se vuelven a tocar
        const facturas = (await Facturas.findAll({ where: { id_pedido_alm, tipo_cfdi: 'I', origen_factura: 'PED' } }))
            .filter(f => f.estatus_factura !== 'CAN');
        if (!facturas.length) throw new Error('Las facturas de este pedido ya están canceladas.');
        const ids = facturas.map(f => f.id_factura);
        const folios = facturas.map(f => f.folio_factura);

        // Siempre se cancela (la factura queda CAN); si alguna ya estaba timbrada, falta cancelarla ante el SAT
        const cancelar = true;
        const conTimbrada = facturas.some(f => f.estatus_factura === 'TIM' || !!f.uuid_sat);

        const cab = await FacturacionRepository.getCabecera(id_pedido_alm, id_empresa);
        if (cab.id_empresa_sys_anterior != null) {
            throw new Error('Este pedido es de una empresa propia (se reflejó en el POS anterior y generó su factura por recibir). No se puede deshacer desde aquí.');
        }

        const contar = async (sql: string) => Number((await dbLocal.query<any>(sql, { replacements: { ids }, type: QueryTypes.SELECT }))[0]?.n ?? 0);
        const derivadas = await contar(`SELECT COUNT(*) n FROM facturas WHERE id_factura_origen IN (:ids)`);
        const complementos = await contar(`SELECT COUNT(*) n FROM factura_pago_cfdi WHERE id_factura IN (:ids)`);
        const devoluciones = await contar(`SELECT COUNT(*) n FROM devolucion_cliente WHERE id_factura IN (:ids)`);
        if (derivadas || complementos || devoluciones) {
            throw new Error('La factura ya tiene notas de crédito, complementos de pago o devoluciones ligadas; no se puede deshacer.');
        }
        const pagos = await contar(`
            SELECT COUNT(*) n FROM cuenta_por_cobrar c
            WHERE (c.id_factura IN (:ids) OR c.id_remision IN (SELECT id_remision FROM remision WHERE id_factura IN (:ids)))
              AND (COALESCE(c.monto_pagado, 0) > 0 OR EXISTS (SELECT 1 FROM pago_cxc p WHERE p.id_cxc = c.id_cxc))`);
        if (pagos) {
            throw new Error('La cuenta por cobrar ya tiene pagos o recibos capturados. Cancela primero esos pagos para poder deshacer la facturación.');
        }

        const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, { attributes: ['id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm', 'id_cliente_pedido_alm'] });
        if (!pedido) throw new Error('Pedido no encontrado.');
        if (cancelar && !pedido.fecha_facturado_pedido_alm) {
            throw new Error('El pedido no aparece como facturado: no hay mercancía descontada que regresar.');
        }

        // Cambio de cliente para refacturar (el cliente es opcional: en Público General el cliente real
        // se elige al volver a facturar, así que solo se reabre el pedido)
        const reabrir = opts.reabrir_para_refacturar === true;

        // Precios corregidos (solo cuando se reabre el pedido para refacturar)
        const preciosCorregidos = reabrir && Array.isArray(opts.precios)
            ? opts.precios.map(p => ({ id_articulo: String(p?.id_articulo ?? ''), precio: Number(p?.precio) }))
            : [];
        for (const p of preciosCorregidos) {
            if (!p.id_articulo || !Number.isFinite(p.precio) || p.precio < 0) {
                throw new Error('Hay un precio corregido que no es válido (debe ser 0 o mayor).');
            }
        }
        let preciosActualizados = 0;
        let clienteNuevo: Cliente_Almacen | null = null;
        if (reabrir && opts.id_cliente_nuevo) {
            clienteNuevo = await Cliente_Almacen.findByPk(opts.id_cliente_nuevo);
            if (!clienteNuevo) throw new Error('El cliente nuevo no existe.');
            if (clienteNuevo.id_cliente_alm === pedido.id_cliente_pedido_alm) {
                throw new Error('El cliente nuevo es el mismo que ya tiene el pedido.');
            }
        }

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        let sinUbicar = 0;
        let piezas = 0;
        try {
            await Pedido_Almacen.findByPk(id_pedido_alm, { transaction: t, lock: t.LOCK.UPDATE });

            // 1) Mercancía de regreso. El pedido solo guarda el lote (no la ubicación), así que:
            //    · lote con UNA sola ubicación en el stock → vuelve a esa ubicación
            //    · lote en varias ubicaciones o sin fila → vuelve a "sin ubicar" (se reubica en Existencias por Ubicación)
            const lotes = await dbLocal.query<any>(`
                SELECT dpa.id_articulo, dpal.id_lote_sucursal, SUM(dpal.cantidad) AS cantidad
                FROM detalle_pedido_almacen dpa
                JOIN detalle_pedido_almacen_lote dpal ON dpal.id_detalle_pedido_almacen = dpa.id_detalle_pedido_almacen
                WHERE dpa.id_pedido_almacen = :id_pedido_alm
                GROUP BY dpa.id_articulo, dpal.id_lote_sucursal`,
                { replacements: { id_pedido_alm }, type: QueryTypes.SELECT, transaction: t });

            for (const l of lotes) {
                const cant = Number(l.cantidad) || 0;
                if (cant <= 0) continue;

                if (cancelar) {
                    // Factura timbrada cancelada: todo entra libre a "sin ubicación", listo para acomodar.
                    // Si se reabre para refacturar, queda APARTADO para este pedido (nadie más lo toma y la
                    // nueva factura descuenta justo esa mercancía).
                    const apartarParaRefacturar = reabrir ? cant : 0;
                    const pendiente = await Stock_Ubicacion_Lote.findOne({
                        where: { id_empresa_sucursal: id_empresa, id_articulo: l.id_articulo, id_lote: l.id_lote_sucursal, id_ubicacion_sucursal: null as any },
                        transaction: t, lock: t.LOCK.UPDATE,
                    });
                    if (pendiente) {
                        await pendiente.update({
                            cantidad: (Number(pendiente.cantidad) || 0) + cant,
                            cantidad_apartada: (Number(pendiente.cantidad_apartada) || 0) + apartarParaRefacturar,
                        }, { transaction: t });
                    } else {
                        await Stock_Ubicacion_Lote.create({
                            id_empresa_sucursal: id_empresa, id_articulo: l.id_articulo, id_lote: l.id_lote_sucursal,
                            id_ubicacion_sucursal: null, cantidad: cant, cantidad_apartada: apartarParaRefacturar,
                        } as any, { transaction: t });
                    }
                    piezas += cant;
                    sinUbicar += cant;
                    continue;
                }

                const apartar = opts.liberar_stock ? 0 : cant;

                const filas = await Stock_Ubicacion_Lote.findAll({
                    where: { id_empresa_sucursal: id_empresa, id_articulo: l.id_articulo, id_lote: l.id_lote_sucursal },
                    transaction: t, lock: t.LOCK.UPDATE,
                });

                let destino = filas.length === 1 ? filas[0] : (filas.find(x => x.id_ubicacion_sucursal == null) ?? null);
                if (filas.length !== 1) sinUbicar += cant;

                if (destino) {
                    await destino.update({
                        cantidad: (Number(destino.cantidad) || 0) + cant,
                        // Por defecto queda apartada para este pedido, que se va a volver a facturar
                        cantidad_apartada: (Number(destino.cantidad_apartada) || 0) + apartar,
                    }, { transaction: t });
                } else {
                    await Stock_Ubicacion_Lote.create({
                        id_empresa_sucursal: id_empresa, id_articulo: l.id_articulo, id_lote: l.id_lote_sucursal,
                        id_ubicacion_sucursal: null, cantidad: cant, cantidad_apartada: apartar,
                    } as any, { transaction: t });
                }
                piezas += cant;
            }

            // 2) Kardex
            if (cancelar) {
                // La salida por venta se conserva y una entrada la compensa (queda la huella de la cancelación)
                const ahora = new Date();
                await Kardex_Movimientos_Articulos.bulkCreate(
                    lotes.filter(l => Number(l.cantidad) > 0).map(l => ({
                        id_empresa,
                        fecha: ahora,
                        id_articulo: l.id_articulo,
                        id_lote: l.id_lote_sucursal,
                        tipo_movimiento: 'ENTRADA' as const,
                        categoria: 'Entrada_Salida' as const,
                        cantidad_movimiento: Number(l.cantidad),
                        id_pedido: id_pedido_alm,
                        documento_ref: base.id_factura,
                        id_empleado: opts.id_empleado ?? null,
                        notas: reabrir
                            ? `Cancelación de factura ${folios.join(', ')} - Pedido ${pedido.cod_int_pedido_alm} (cambio de cliente: sin ubicación, apartado para refacturar)`
                            : `Cancelación de factura ${folios.join(', ')} - Pedido ${pedido.cod_int_pedido_alm} (sin ubicación, por acomodar)`,
                    } as any)),
                    { transaction: t },
                );
            } else {
                // Sin timbrar: se quitan las salidas por venta de estas facturas
                await dbLocal.query(
                    `DELETE FROM kardex_movimientos_articulos WHERE tipo_movimiento = 'VENTA' AND documento_ref IN (:ids)`,
                    { replacements: { ids }, transaction: t });
            }

            // 3) Cuentas por cobrar, remisiones y facturas
            const remisiones = await dbLocal.query<any>(
                `SELECT id_remision FROM remision WHERE id_factura IN (:ids)`,
                { replacements: { ids }, type: QueryTypes.SELECT, transaction: t });
            const idsRem = remisiones.map(r => r.id_remision);

            const cxcs = await dbLocal.query<any>(
                `SELECT id_cxc FROM cuenta_por_cobrar WHERE id_factura IN (:ids)${idsRem.length ? ' OR id_remision IN (:idsRem)' : ''}`,
                { replacements: { ids, idsRem }, type: QueryTypes.SELECT, transaction: t });
            const idsCxc = cxcs.map(c => c.id_cxc);

            if (cancelar) {
                // Las deudas se borran; factura y remisión se conservan como CANCELADAS
                if (idsCxc.length) {
                    await dbLocal.query(
                        `UPDATE autorizacion_credito SET id_cxc = NULL WHERE id_cxc IN (:idsCxc)`,
                        { replacements: { idsCxc }, transaction: t });
                    await dbLocal.query(`DELETE FROM cuenta_por_cobrar WHERE id_cxc IN (:idsCxc)`, { replacements: { idsCxc }, transaction: t });
                }
                if (idsRem.length) {
                    await dbLocal.query(`UPDATE remision SET estatus_remision = 'CAN' WHERE id_remision IN (:idsRem)`, { replacements: { idsRem }, transaction: t });
                }
                await dbLocal.query(`UPDATE facturas SET estatus_factura = 'CAN' WHERE id_factura IN (:ids)`, { replacements: { ids }, transaction: t });
            } else {
                // La bitácora de autorizaciones de crédito se conserva, sin ligas a lo que se borra
                await dbLocal.query(
                    `UPDATE autorizacion_credito SET id_factura = NULL, id_cxc = NULL WHERE id_factura IN (:ids)${idsCxc.length ? ' OR id_cxc IN (:idsCxc)' : ''}`,
                    { replacements: { ids, idsCxc }, transaction: t });

                if (idsCxc.length) await dbLocal.query(`DELETE FROM cuenta_por_cobrar WHERE id_cxc IN (:idsCxc)`, { replacements: { idsCxc }, transaction: t });
                if (idsRem.length) {
                    await dbLocal.query(`DELETE FROM detalle_remision WHERE id_remision IN (:idsRem)`, { replacements: { idsRem }, transaction: t });
                    await dbLocal.query(`DELETE FROM remision WHERE id_remision IN (:idsRem)`, { replacements: { idsRem }, transaction: t });
                }
                await dbLocal.query(`DELETE FROM detalle_factura WHERE id_factura IN (:ids)`, { replacements: { ids }, transaction: t });
                await dbLocal.query(`DELETE FROM facturas WHERE id_factura IN (:ids)`, { replacements: { ids }, transaction: t });
            }

            // 4) Pedido
            if (reabrir && preciosCorregidos.length) {
                // Los precios del pedido son los que se vuelven a facturar
                for (const p of preciosCorregidos) {
                    await dbLocal.query(
                        `UPDATE detalle_pedido_almacen SET precio_venta = :precio
                         WHERE id_pedido_almacen = :id_pedido_alm AND id_articulo = :id_articulo`,
                        { replacements: { precio: +p.precio.toFixed(2), id_pedido_alm, id_articulo: p.id_articulo }, transaction: t },
                    );
                    preciosActualizados += 1;
                }
            }

            if (reabrir) {
                // Cambio de cliente: vuelve a EMPACADO, sin fecha de facturado, para facturarse de nuevo
                await Pedido_Almacen.update(
                    {
                        status_pedido_alm: 'EM',
                        fecha_facturado_pedido_alm: null as any,
                        ...(clienteNuevo ? { id_cliente_pedido_alm: clienteNuevo.id_cliente_alm } : {}),
                    },
                    { where: { id_pedido_alm }, transaction: t });
            } else if (cancelar) {
                // Factura timbrada cancelada → el pedido queda CANCELADO (CN). Se conserva su fecha de facturado
                // para que no se pueda volver a facturar por error.
                await Cat_Status_Pedido_Almacen.findOrCreate({
                    where: { id_status_pedido_almacen: 'CN' },
                    defaults: { id_status_pedido_almacen: 'CN', descrip_almacen: 'CANCELADO', orden: 101, activo: true } as any,
                    transaction: t,
                });
                await Pedido_Almacen.update({ status_pedido_alm: 'CN' }, { where: { id_pedido_alm }, transaction: t });
            } else {
                // Sin timbrar: vuelve a Chequeo, sin fecha de facturado, para facturarse de nuevo
                await Pedido_Almacen.update(
                    { status_pedido_alm: 'CH', fecha_facturado_pedido_alm: null as any },
                    { where: { id_pedido_alm }, transaction: t });
            }

            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        // 5) Las que no estaban timbradas: si el .txt aún está en la carpeta del facturador, se quita para que no se timbre
        const txtEliminados: string[] = [];
        for (const folio of facturas.filter(x => x.estatus_factura !== 'TIM' && !x.uuid_sat).map(x => x.folio_factura)) {
            const nombre = `FactDig${cab.serie_facturacion_empre}${folio}-Ingresos.txt`;
            try {
                const ruta = `${RUTA_FACTURACION}/${nombre}`;
                if (RUTA_FACTURACION && fs.existsSync(ruta)) { fs.unlinkSync(ruta); txtEliminados.push(nombre); }
            } catch { /* si no se puede borrar, el usuario lo ve en la lista de txt pendientes */ }
        }

        console.warn(`[deshacerFacturacion] Pedido ${pedido.cod_int_pedido_alm} folios ${folios.join(',')} deshecho por ${autorizador.usuario}`);
        return {
            cod_pedido: pedido.cod_int_pedido_alm,
            folios,
            piezas_regresadas: piezas,
            piezas_sin_ubicar: sinUbicar,
            stock_apartado: reabrir ? true : (cancelar ? false : !opts.liberar_stock),
            txt_eliminados: txtEliminados,
            modo: 'CANCELADA' as const,
            sat_pendiente: conTimbrada,
            reabierto: reabrir,
            cliente_nuevo: clienteNuevo ? clienteNuevo.razon_social_cliente_alm : null,
            precios_actualizados: preciosActualizados,
        };
    },

    // Hoja de traspaso de un traslado ya emitido (botón "Traspaso" de Facturas Emitidas).
    // Rearma el documento con lo que se chequeó del pedido; no cambia stock ni estatus de nada.
    // Renglones con lote del pedido, para capturar otro lote en el traslado / traspaso
    getLotesTraslado: async (id_factura: string) => {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura?.id_pedido_alm) throw new Error('La factura no tiene un pedido asociado.');
        const conceptos = await FacturacionRepository.getConceptos(factura.id_pedido_alm);
        return conceptos
            .map((c, indice) => ({
                indice,
                codigo: String(c.cod_barras ?? '').trim(),
                descripcion: c.descripcion,
                cantidad: c.cantidad,
                lotes: c.lotes.map(l => ({ lote: l.lote, caducidad: l.fecha_venci, piezas: l.cantidad })),
            }))
            .filter(r => r.lotes.length > 0);
    },

    generarHojaTraspaso: async (id_factura: string, id_empresa: string, cambios: CambioLotes[] = [], usuario = '') => {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura) throw new Error('Factura no encontrada');
        if (!factura.id_pedido_alm) throw new Error('La factura no tiene un pedido asociado.');

        const [cab, conceptos] = await Promise.all([
            FacturacionRepository.getCabecera(factura.id_pedido_alm, id_empresa),
            FacturacionRepository.getConceptos(factura.id_pedido_alm),
        ]);
        if (factura.tipo_cfdi !== 'T' && cab.id_empresa_sys_anterior == null) {
            throw new Error('La hoja de traspaso solo aplica a traslados o a facturas de clientes empresa propia.');
        }
        if (!conceptos.length) throw new Error('El pedido no tiene artículos chequeados para el traspaso.');

        const cambiados = cambios.length ? await aplicarOtrosLotes(conceptos, cambios, id_empresa) : '';
        if (cambiados) console.warn(`[generarHojaTraspaso] ${usuario} generó el traspaso ${factura.folio_factura} con otro lote. ${cambiados}`);
        const sufijo = cambiados ? '_LOTE' : '';

        const folio = parseInt(String(factura.folio_factura), 10) || 0;
        const buffer = await construirPdfTraspaso({
            cab, conceptos, folio,
            fecha: factura.fecha_emision ? new Date(factura.fecha_emision) : undefined,
        });

        // Se deja también en la carpeta de PDFs, con el mismo nombre que al facturar
        try {
            if (!fs.existsSync(RUTA_PDFS)) fs.mkdirSync(RUTA_PDFS, { recursive: true });
            fs.writeFileSync(require('path').join(RUTA_PDFS, `TRA_${folio}_${cab.cod_int_pedido_alm}_traspaso${sufijo}.pdf`), buffer);
        } catch (e: any) {
            console.warn('[generarHojaTraspaso] No se pudo guardar el PDF en disco:', e.message);
        }

        return { buffer, nombre: `Traspaso_${folio}${sufijo}.pdf` };
    },

    // Regenera el PDF del documento de traslado bajo demanda — para traslados
    // (tipo T) o para facturas de Ingreso de clientes empresa propia.
    generarHojaTraslado: async (id_factura: string, id_empresa: string, cambios: CambioLotes[] = [], usuario = '') => {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura) throw new Error('Factura no encontrada');
        if (!factura.id_pedido_alm) throw new Error('La factura no tiene un pedido asociado.');

        const [cab, conceptos] = await Promise.all([
            FacturacionRepository.getCabecera(factura.id_pedido_alm, id_empresa),
            FacturacionRepository.getConceptos(factura.id_pedido_alm),
        ]);
        if (factura.tipo_cfdi !== 'T' && cab.id_empresa_sys_anterior == null) {
            throw new Error('El documento de traslado solo aplica a traslados o a facturas de clientes empresa propia.');
        }
        if (!conceptos.length) throw new Error('El pedido no tiene conceptos para el traslado.');

        const cambiados = cambios.length ? await aplicarOtrosLotes(conceptos, cambios, id_empresa) : '';
        if (cambiados) console.warn(`[generarHojaTraslado] ${usuario} generó el traslado ${factura.folio_factura} con otro lote. ${cambiados}`);

        const totales = calcularTotales(conceptos);
        const folio = parseInt(String(factura.folio_factura), 10) || 0;
        const fechaBase = factura.fecha_emision ? new Date(factura.fecha_emision) : new Date();
        const fechaStr = `${fechaBase.getDate().toString().padStart(2, '0')}/${(fechaBase.getMonth() + 1).toString().padStart(2, '0')}/${fechaBase.getFullYear()} ${fechaBase.getHours().toString().padStart(2, '0')}:${fechaBase.getMinutes().toString().padStart(2, '0')}`;

        const buffer = await generarTrasladoPDFBuffer({
            folio,
            fecha_emision: fechaStr,
            cod_int_pedido: cab.cod_int_pedido_alm,
            nombre_agente: cab.nombre_agente ?? null,
            id_empresa_sys_anterior: cab.id_empresa_sys_anterior!,
            nom_empre: cab.nom_empre,
            rfc_empre: cab.rfc_empre,
            nom_empre_receptor: cab.nom_empre_receptor ?? null,
            razon_social: cab.razon_social_cliente,
            rfc_receptor: cab.rfc_cliente,
            calle_receptor: cab.calle_cliente,
            colonia_receptor: cab.colonia_cliente,
            municipio_receptor: cab.municipio_cliente,
            estado_receptor: cab.estado_cliente,
            subtotal: totales.subtotal,
            iva: totales.iva,
            total: totales.total,
            items: conceptos.map(c => ({
                descripcion: c.descripcion,
                cantidad: c.cantidad,
                precio_unitario: c.precio_unitario,
                subtotal_linea: c.subtotal_linea,
                tasa_iva: c.tasa_iva,
                cod_barras: c.cod_barras,
                unidad: c.desc_medida,
                lotes: c.lotes.map(l => ({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: l.cantidad })),
            })),
        });

        return { buffer, nombre: `Traslado_${folio}${cambiados ? '_LOTE' : ''}.pdf` };
    },

    // Vuelve a generar el .txt de un consolidado de vales (CFDI a Público en General) ya registrado: lee sus renglones
    // de la propia factura y recupera los lotes de los vales que se facturaron junto con ella.
    regenerarTxtConsolidadoVales: async (factura: Facturas, id_empresa: string) => {
        const empresa = await EmpresaSucursal.findByPk(id_empresa);
        if (!empresa) throw new Error('Empresa no encontrada');
        const emisorData = await obtenerEmisor(id_empresa);
        if (!emisorData) throw new Error('Empresa no encontrada');

        const renglones = await dbLocal.query<any>(`
            SELECT df.id_articulo, df.descripcion_articulo, df.cantidad_facturada, df.precio_artic, df.subtotal, df.tasa_iva,
                   a.satclave_artic AS cve_sat, a.cod_barr_artic AS cod_barras, um.sat_medida, um.descrip_medida AS desc_medida,
                   ti.impuesto_sat, ti.tipo_factor
            FROM detalle_factura df
            LEFT JOIN articulo     a  ON a.id_artic  = df.id_articulo
            LEFT JOIN unidadmedida um ON um.id_medida = a.unidmedi_artic
            LEFT JOIN tipo_iva     ti ON ti.id_iva    = a.tipo_de_iva
            WHERE df.id_factura = :id_factura
            ORDER BY df.descripcion_articulo, df.precio_artic
        `, { replacements: { id_factura: factura.id_factura }, type: QueryTypes.SELECT }) as any[];
        if (!renglones.length) throw new Error('La factura no tiene conceptos registrados');

        // Vales que se facturaron con este consolidado: los que quedaron en FA al momento de generarlo
        const creada = new Date((factura as any).createdAt ?? Date.now());
        const vales = await dbLocal.query<any>(`
            SELECT pa.id_pedido_alm, pa."createdAt"::date::text AS fecha
            FROM pedido_almacen pa
            WHERE pa.origen_pedido = 'VALE' AND pa.status_pedido_alm = 'FA'
              AND (pa.id_pedido_alm = :primero
                   OR pa.fecha_facturado_pedido_alm BETWEEN :desde AND :hasta)
        `, {
            replacements: {
                primero: factura.id_pedido_alm ?? null,
                desde: new Date(creada.getTime() - 60_000).toISOString(),
                hasta: new Date(creada.getTime() + 10 * 60_000).toISOString(),
            },
            type: QueryTypes.SELECT,
        }) as any[];

        // Lotes por artículo + precio (igual que al consolidar)
        const lotesPorConcepto = new Map<string, { lote: string; fecha_venci: string; cantidad: number }[]>();
        if (vales.length) {
            const filasLote = await dbLocal.query<any>(`
                SELECT dpa.id_articulo, dpa.precio_venta,
                       COALESCE(las.numero_lote_sucursal, dpal.lote_factura_numero) AS lote,
                       COALESCE(las.fecha_venci_lote_sucursal::text, dpal.lote_factura_fecha::text) AS fecha_venci,
                       dpac.cantidad AS cant_lote
                FROM detalle_pedido_almacen dpa
                -- lo chequeado; si el renglón no tiene chequeos (vales viejos), lo surtido por lote (igual que al consolidar)
                JOIN (
                    SELECT c.id_detalle_pedido_almacen, c.id_detalle_pedido_almacen_lote, c.cant_chequeada AS cantidad
                      FROM detalle_pedido_almacen_chequeo c
                    UNION ALL
                    SELECT l.id_detalle_pedido_almacen, l.id_detalle_pedido_almacen_lote, l.cantidad AS cantidad
                      FROM detalle_pedido_almacen_lote l
                     WHERE NOT EXISTS (SELECT 1 FROM detalle_pedido_almacen_chequeo c2 WHERE c2.id_detalle_pedido_almacen = l.id_detalle_pedido_almacen)
                ) dpac ON dpac.id_detalle_pedido_almacen = dpa.id_detalle_pedido_almacen
                LEFT JOIN detalle_pedido_almacen_lote dpal ON dpal.id_detalle_pedido_almacen_lote = dpac.id_detalle_pedido_almacen_lote
                LEFT JOIN lote_articulo_sucursal las ON las.id_lote_sucursal = dpal.id_lote_sucursal
                WHERE dpa.id_pedido_almacen IN (:ids)
            `, { replacements: { ids: vales.map(v => v.id_pedido_alm) }, type: QueryTypes.SELECT }) as any[];
            for (const f of filasLote) {
                if (!f.lote) continue;
                const key = `${f.id_articulo}|${Number(f.precio_venta)}`;
                const lista = lotesPorConcepto.get(key) ?? [];
                const venci = f.fecha_venci ?? '';
                const ya = lista.find(l => l.lote === f.lote && l.fecha_venci === venci);
                if (ya) ya.cantidad += Number(f.cant_lote);
                else lista.push({ lote: f.lote, fecha_venci: venci, cantidad: Number(f.cant_lote) });
                lotesPorConcepto.set(key, lista);
            }
        }

        const fechas = vales.map(v => String(v.fecha)).sort();
        const periodo = fechas.length ? ` — ${fechas[0]} al ${fechas[fechas.length - 1]}` : '';
        const folio = Number(factura.folio_factura);
        const serie = (empresa as any).serie_facturacion_empre ?? 'FSH';

        const { ruta } = generarTxtIngreso({
            emisor: emisorData,
            receptor: {
                razon_social: 'PUBLICO EN GENERAL',
                rfc: 'XAXX010101000',
                domicilio_fiscal: (empresa as any).cp_empre ?? '80000',
                regimen_fiscal: '616',
                uso_cfdi: 'G01',
            },
            folio,
            forma_pago: factura.id_forma_pago || '01',
            metodo_pago: 'PUE',
            conceptos: renglones.map(r => {
                const precio = Number(r.precio_artic);
                const c = {
                    cantidad: Number(r.cantidad_facturada),
                    precio_unitario: precio,
                    subtotal_linea: Number(r.subtotal),
                    tasa_iva: Number(r.tasa_iva),
                    descripcion: String(r.descripcion_articulo ?? ''),
                    lotes: (lotesPorConcepto.get(`${r.id_articulo}|${precio}`) ?? []).map(l => ({ ...l, folio_factura_proveedor: '', nom_proveedor: '' })),
                };
                return {
                    cve_sat: r.cve_sat, sat_medida: r.sat_medida, desc_medida: r.desc_medida,
                    // NoIdentificacion = código de barras del artículo (no puede ir vacío: sin código se manda ".")
                    cod_barras: String(r.cod_barras ?? '').trim() || '.', cantidad: c.cantidad,
                    descripcion: buildDescripcionConcepto(c as any, ' '),   // vales: sin barras "|"
                    precio_unitario: precio, descuento: 0,
                    subtotal_linea: c.subtotal_linea, tasa_iva: c.tasa_iva,
                    impuesto_sat: r.impuesto_sat, tipo_factor: r.tipo_factor,
                };
            }),
            leyenda: `Vales de medicamentos empleados${periodo}`,
            nombreArchivo: `FactDig${serie}${folio}-Ingresos.txt`,
        });

        return { id_factura: factura.id_factura, folio, ruta_txt: ruta, flujo: 'PUBLICO_GENERAL' };
    },

    // Si forzarNuevoFolio=true, antes de regenerar el .txt se le asigna el siguiente folio
    // disponible y se marca como 'REF' (Refoliada). Sirve para cuando el facturador ya
    // registró el folio anterior (p.ej. se timbró, se canceló en el SAT y no acepta
    // reusar el mismo folio): sin esto, reintentarTimbrado reintenta con el folio viejo.
    reintentarTimbrado: async (id_factura: string, id_empresa: string, forzarNuevoFolio: boolean = false) => {

        const factura = await Facturas.findByPk(id_factura);
        if (!factura) throw new Error('Factura no encontrada');
        if (factura.estatus_factura === 'CAN') throw new Error('La factura está cancelada');

        const clienteFactura = factura.id_cliente_alm
            ? await Cliente_Almacen.findByPk(factura.id_cliente_alm, { attributes: ['nom_corto_cliente_alm'] })
            : null;
        if (esClienteAbarrotes(clienteFactura?.nom_corto_cliente_alm)) {
            throw new Error('Las facturas de clientes de abarrotes no se pueden reintentar ni refoliar.');
        }

        if (forzarNuevoFolio) {
            if (factura.estatus_factura === 'TIM') throw new Error('La factura ya está timbrada, no se le puede cambiar el folio');
            const nuevoFolio = await FacturacionRepository.getSiguienteFolio();
            await factura.update({ folio_factura: String(nuevoFolio), estatus_factura: 'REF' });
        }

        const empresa = await obtenerEmisor(id_empresa);
        if (!empresa) throw new Error('Empresa no encontrada');

        // ── Tipo I: Ingreso ───────────────────────────────────────────────────
        if (factura.tipo_cfdi === 'I') {
            // Consolidado de vales: es un solo CFDI a Público en General que junta varios vales de empleados.
            // No tiene cliente en el sistema, así que no se arma desde la cabecera de un pedido.
            if (factura.origen_factura === 'VAL' && !factura.id_cliente_alm) {
                return await FacturacionService.regenerarTxtConsolidadoVales(factura, id_empresa);
            }

            if (!factura.id_pedido_alm) throw new Error('La factura no tiene pedido asociado');

            const [cab, conceptosPedido] = await Promise.all([
                FacturacionRepository.getCabecera(factura.id_pedido_alm, id_empresa),
                FacturacionRepository.getConceptos(factura.id_pedido_alm),
            ]);
            if (!conceptosPedido.length) throw new Error('La factura no tiene conceptos registrados');

            const esPublicoGeneral = detectarPublicoGeneral(cab.rfc_cliente, cab.nom_empre_receptor);
            // Factura partida (varias del mismo pedido): este .txt lleva solo los renglones de ESTA factura.
            // Público General no se parte (una sola remisión), así que conserva todos los conceptos del pedido.
            const conceptos = esPublicoGeneral ? conceptosPedido : await conceptosDeLaFactura(id_factura, conceptosPedido);
            const folio = Number(factura.folio_factura);

            const emisor: EmisorTxt = {
                nom_empre: nomEmisorTxt(cab.nom_empre, cab.nom_empre_facturacion),
                rfc_empre: cab.rfc_empre,
                regimen_fiscal_empre: cab.regimen_fiscal_empre,
                serie_ingreso: cab.serie_facturacion_empre,
                lugar_expedicion: cab.lugar_expedicion,
            };
            const conceptosTxt: ConceptoTxt[] = conceptos.map(c => ({
                cve_sat: c.cve_sat, sat_medida: c.sat_medida, desc_medida: c.desc_medida,
                cod_barras: c.cod_barras, cantidad: c.cantidad,
                descripcion: c.descripcion,
                precio_unitario: c.precio_unitario, descuento: c.descuento,
                subtotal_linea: c.subtotal_linea,
                tasa_iva: c.tasa_iva, impuesto_sat: c.impuesto_sat, tipo_factor: c.tipo_factor,
                lotes: c.lotes?.map(l => ({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: l.cantidad })),
            }));
            const nombreArchivo = `FactDig${cab.serie_facturacion_empre}${folio}-Ingresos.txt`;

            let ruta: string;
            if (esPublicoGeneral) {
                const [formaPagoReal, foliosRemision] = await Promise.all([
                    FacturacionRepository.getFormaPagoRealPorFactura(id_factura),
                    FacturacionRepository.getFoliosRemisionPorFactura(id_factura),
                ]);
                const leyenda = foliosRemision.length
                    ? `Factura Generada de Remision(es) ${foliosRemision.join(', ')}`
                    : (cab.leyenda_factura_empre ?? `Numero de Pedido: ${cab.cod_int_pedido_alm} Agente: ${cab.nombre_agente ?? ''}`);
                ({ ruta } = generarTxtIngresoPublicoGeneral({
                    emisor, folio,
                    forma_pago: formaPagoReal ?? cab.forma_pago,
                    conceptos: conceptosTxt,
                    leyenda,
                    nombreArchivo,
                }));
            } else {
                const leyenda = cab.leyenda_factura_empre
                    ?? `Numero de Pedido: ${cab.cod_int_pedido_alm} Agente: ${cab.nombre_agente ?? ''}`;
                ({ ruta } = generarTxtIngreso({
                    emisor,
                    receptor: {
                        razon_social: cab.razon_social_cliente,
                        rfc: cab.rfc_cliente,
                        domicilio_fiscal: cab.domicilio_fiscal,
                        regimen_fiscal: cab.regimen_fiscal_cliente,
                        uso_cfdi: cab.uso_cfdi,
                    },
                    folio,
                    forma_pago: cab.forma_pago,
                    metodo_pago: cab.metodo_pago,
                    conceptos: conceptosTxt,
                    leyenda,
                    nombreArchivo,
                }));
            }

            return { id_factura, folio, ruta_txt: ruta, flujo: esPublicoGeneral ? 'PUBLICO_GENERAL' : 'CLIENTE_DIRECTO' };
        }

        // ── Tipo E: Egreso ────────────────────────────────────────────────────
        if (factura.tipo_cfdi === 'E') {
            const datos = await FacturacionRepository.getFacturaParaTimbrar(id_factura);
            if (!datos) throw new Error('No se encontraron los datos de la factura E');

            const series = derivarSeries(empresa.serie_ingreso);
            const folio = Number(factura.folio_factura);
            const esPG = detectarPublicoGeneral(datos.rfc_cliente, datos.nom_corto_cliente);
            const { ruta } = generarTxtEgreso({
                emisor: empresa,
                receptor: esPG ? {
                    razon_social: 'VENTA AL PUBLICO EN GENERAL',
                    rfc: RFC_PUBLICO_GENERAL,
                    domicilio_fiscal: empresa.lugar_expedicion,
                    regimen_fiscal: '616',
                    uso_cfdi: 'S01',
                } : {
                    razon_social: datos.razon_social_cliente,
                    rfc: datos.rfc_cliente,
                    domicilio_fiscal: datos.domicilio_fiscal,
                    regimen_fiscal: datos.regimen_fiscal_cliente,
                    uso_cfdi: 'G02',
                },
                folio,
                uuid_relacionado: factura.uuid_relacionado ?? datos.uuid_sat ?? '',
                conceptos: datos.detalles.map(d => ({
                    cve_sat: d.cve_sat, sat_medida: d.sat_medida, desc_medida: d.desc_medida,
                    cod_barras: '001', cantidad: d.cantidad_facturada,
                    descripcion: d.descripcion_articulo,
                    precio_unitario: d.precio_artic, descuento: 0,
                    subtotal_linea: +(d.cantidad_facturada * d.precio_artic).toFixed(2),
                    tasa_iva: d.tasa_iva, impuesto_sat: '002', tipo_factor: 'Tasa',
                })),
                leyenda: `Nota de Credito por Devolucion de Factura Interna ${series.ingreso}${folio}`,
            });

            return { id_factura, folio, ruta_txt: ruta };
        }

        // ── Tipo P: Complemento de Pago ───────────────────────────────────────
        if (factura.tipo_cfdi === 'P') {
            if (!factura.id_factura_origen) throw new Error('La factura P no tiene factura origen');

            const pagoCFDI = await FacturaPagoCFDI.findOne({
                where: { id_factura: factura.id_factura_origen },
                order: [['createdAt', 'DESC']],
            });
            if (!pagoCFDI) throw new Error('No se encontró el registro FacturaPagoCFDI');

            const origen = await FacturacionRepository.getFacturaParaTimbrar(factura.id_factura_origen);
            if (!origen) throw new Error('Factura origen no encontrada');

            const folio = Number(factura.folio_factura);
            const saldo_insoluto = +(Number(pagoCFDI.saldo_anterior) - Number(pagoCFDI.monto_pagado)).toFixed(2);
            const monto_pagado = Number(pagoCFDI.monto_pagado);
            const impuestos = await calcularImpuestosProporcionalesPago(
                factura.id_factura_origen, monto_pagado,
                origen.total_factura, origen.subtotal_factura, origen.iva_factura,
            );

            const { ruta } = generarTxtPago({
                emisor: empresa,
                receptor: {
                    razon_social: origen.razon_social_cliente,
                    rfc: origen.rfc_cliente,
                    domicilio_fiscal: origen.domicilio_fiscal,
                    regimen_fiscal: origen.regimen_fiscal_cliente,
                    uso_cfdi: 'CP01',
                },
                folio,
                fecha_pago: new Date(pagoCFDI.fecha_pago).toISOString().split('T')[0],
                id_forma_pago: pagoCFDI.forma_de_pago,
                moneda: pagoCFDI.moneda,
                num_cuenta_banco: empresa.num_cuenta_banco ?? undefined,
                rfc_cta_ben: empresa.rfc_banco ?? undefined,
                documentos: [{
                    uuid_relacionado: origen.uuid_sat ?? '',
                    folio_factura: origen.folio_factura ?? String(folio),
                    serie_factura: empresa.serie_ingreso,
                    monto_pago: monto_pagado,
                    saldo_anterior: Number(pagoCFDI.saldo_anterior),
                    saldo_insoluto,
                    num_parcialidad: pagoCFDI.num_parcialidad,
                    moneda: pagoCFDI.moneda,
                    impuestos,
                }],
            });

            return { id_factura, folio, ruta_txt: ruta };
        }

        throw new Error(`Tipo de CFDI '${factura.tipo_cfdi}' no soportado`);
    },

    // ── Complemento de Pago — genera .txt ─────────────────────────────────────
    timbrarPago: async (dto: ITimbrarPagoDTO) => {

        const origen = await FacturacionRepository.getFacturaParaTimbrar(dto.id_factura);
        if (!origen) throw new Error('Factura no encontrada');
        if (origen.tipo_cfdi !== 'I') throw new Error('Solo se puede generar complemento de pago de facturas tipo Ingreso');

        const moneda = dto.moneda ?? 'MXN';
        const saldo_insoluto = +(dto.saldo_anterior - dto.monto_pago).toFixed(2);
        const folio = await FacturacionRepository.getSiguienteFolio();

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        let id_factura_pago: string;
        let id_pago_cfdi: string;

        try {
            const facturaPago = await Facturas.create({
                folio_factura: String(folio),
                tipo_cfdi: 'P',
                origen_factura: 'CXC',
                fecha_emision: new Date(),
                subtotal_factura: 0,
                iva_factura: 0,
                total_factura: dto.monto_pago,
                estatus_factura: 'PEN',
                id_cliente_alm: origen.id_cliente_alm,
                id_factura_origen: dto.id_factura,
                uuid_relacionado: origen.uuid_sat,
            }, { transaction: t });
            id_factura_pago = facturaPago.id_factura;

            const pagoCFDI = await FacturaPagoCFDI.create({
                id_factura: dto.id_factura,
                id_pago_cxc: dto.id_pago_cxc ?? null,
                fecha_pago: new Date(dto.fecha_pago),
                forma_de_pago: dto.id_forma_pago,
                moneda,
                monto_pagado: dto.monto_pago,
                num_parcialidad: dto.num_parcialidad,
                saldo_anterior: dto.saldo_anterior,
                saldo_insoluto,
                uuid_relacionado: origen.uuid_sat,
                estatus_timbrado: 'PEN',
            }, { transaction: t });
            id_pago_cfdi = pagoCFDI.id_pago_cfdi;

            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        // ── Generar .txt ──────────────────────────────────────────────────────
        let ruta_txt: string | undefined;
        try {
            const empresa = dto.id_empresa ? await obtenerEmisor(dto.id_empresa) : null;
            if (empresa) {
                const impuestos = await calcularImpuestosProporcionalesPago(
                    dto.id_factura, dto.monto_pago,
                    origen.total_factura, origen.subtotal_factura, origen.iva_factura,
                );
                const { ruta } = generarTxtPago({
                    emisor: empresa,
                    receptor: {
                        razon_social: origen.razon_social_cliente,
                        rfc: origen.rfc_cliente,
                        domicilio_fiscal: origen.domicilio_fiscal,
                        regimen_fiscal: origen.regimen_fiscal_cliente,
                        uso_cfdi: 'CP01',
                    },
                    folio,
                    fecha_pago: dto.fecha_pago,
                    id_forma_pago: dto.id_forma_pago,
                    moneda,
                    num_cuenta_banco: empresa.num_cuenta_banco ?? undefined,
                    rfc_cta_ben: empresa.rfc_banco ?? undefined,
                    documentos: [{
                        uuid_relacionado: origen.uuid_sat ?? '',
                        folio_factura: origen.folio_factura ?? String(folio),
                        serie_factura: empresa.serie_ingreso,
                        monto_pago: dto.monto_pago,
                        saldo_anterior: dto.saldo_anterior,
                        saldo_insoluto,
                        num_parcialidad: dto.num_parcialidad,
                        moneda,
                        impuestos,
                    }],
                });
                ruta_txt = ruta;
            }
        } catch (txtErr: any) {
            console.warn('[timbrarPago] No se pudo generar .txt:', txtErr.message);
        }

        return {
            id_factura_pago,
            id_pago_cfdi,
            folio,
            estatus: 'PEN',
            ruta_txt,
        };
    },

    // ── Consolidado de vales — genera .txt ────────────────────────────────────
    timbrarConsolidadoVales: async (dto: {
        id_empresa: string;
        id_empleado: string;
        id_cliente_alm: string | null;
        ids_pedidos: string[];
        conceptos: ConceptoFacturacion[];
        periodo: string;
    }) => {
        const { id_empresa, id_empleado, id_cliente_alm, conceptos, periodo } = dto;

        const empresa = await EmpresaSucursal.findByPk(id_empresa);
        if (!empresa) throw new Error('Empresa no encontrada');

        const totales = calcularTotales(conceptos);
        const folio = await FacturacionRepository.getSiguienteFolio();
        const leyenda = `Vales de medicamentos empleados — ${periodo}`;

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        let id_factura: string;
        try {
            const factura = await FacturacionRepository.registrarFactura({
                folio, tipo_cfdi: 'I', origen_factura: 'VAL',
                id_pedido_alm: dto.ids_pedidos[0],
                id_cliente_alm,
                id_empresa_facturas: id_empresa ?? null,
                id_metodo_pago: 'PUE', id_forma_pago: '01', uso_cfdi: 'G01',
                subtotal: totales.subtotal, iva: totales.iva, total: totales.total,
                conceptos: conceptos.map(c => ({
                    id_articulo: c.id_articulo, descripcion: c.descripcion,
                    cantidad: c.cantidad, precio_unitario: c.precio_unitario,
                    subtotal_linea: c.subtotal_linea, tasa_iva: c.tasa_iva,
                })),
            }, t);
            id_factura = factura.id_factura;
            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        // ── Generar .txt ──────────────────────────────────────────────────────
        let ruta_txt: string | undefined;
        try {
            const emisorData = await obtenerEmisor(id_empresa);
            if (emisorData) {
                const { ruta } = generarTxtIngreso({
                    emisor: emisorData,
                    receptor: {
                        razon_social: 'PUBLICO EN GENERAL',
                        rfc: 'XAXX010101000',
                        domicilio_fiscal: (empresa as any).cp_empre ?? '80000',
                        regimen_fiscal: '616',
                        uso_cfdi: 'G01',
                    },
                    folio,
                    forma_pago: '01',
                    metodo_pago: 'PUE',
                    conceptos: conceptos.map(c => ({
                        cve_sat: c.cve_sat, sat_medida: c.sat_medida, desc_medida: c.desc_medida,
                        cod_barras: c.cod_barras, cantidad: c.cantidad,
                        descripcion: buildDescripcionConcepto(c, ' '),   // vales: sin barras "|"
                        precio_unitario: c.precio_unitario, descuento: c.descuento,
                        subtotal_linea: c.subtotal_linea, tasa_iva: c.tasa_iva,
                        impuesto_sat: c.impuesto_sat, tipo_factor: c.tipo_factor,
                    })),
                    leyenda,
                    nombreArchivo: `FactDig${(empresa as any).serie_facturacion_empre ?? 'FSH'}${folio}-Ingresos.txt`,
                });
                ruta_txt = ruta;
            }
        } catch (txtErr: any) {
            console.warn('[timbrarConsolidadoVales] No se pudo generar .txt:', txtErr.message);
        }

        return { id_factura, folio, estatus: 'PEN', ruta_txt };
    },

    // ── Recibe el XML timbrado y genera el PDF de la factura ─────────────────
    recibirXml: async (id_factura: string, xmlContent: string) => {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura) throw new Error('Factura no encontrada');

        const cfdi = parseCfdiXml(xmlContent);

        // Guardar XML en disco
        if (!fs.existsSync(RUTA_PDFS)) fs.mkdirSync(RUTA_PDFS, { recursive: true });
        const xmlFileName = `${cfdi.serie}${cfdi.folio}_${cfdi.uuid}.xml`;
        const xml_url = require('path').join(RUTA_PDFS, xmlFileName);
        fs.writeFileSync(xml_url, xmlContent, 'utf-8');

        // Generar PDF
        const pdfFileName = `${cfdi.serie}${cfdi.folio}_${cfdi.uuid}.pdf`;
        const pdf_url = require('path').join(RUTA_PDFS, pdfFileName);
        const logoPath = process.env.LOGO_EMPRESA_PATH ?? undefined;
        const pedidoRef = factura.id_pedido_alm
            ? await Pedido_Almacen.findByPk(factura.id_pedido_alm, { attributes: ['cod_int_pedido_alm'] })
            : null;
        // El PDF de toda factura lleva, por default, la clave del SAT y la clave de unidad SAT por renglón
        await generarPdfDesdeCfdi(
            cfdi, pdf_url, logoPath,
            pedidoRef?.cod_int_pedido_alm ? { pedido: pedidoRef.cod_int_pedido_alm } : undefined,
            'detalle_sat',
        );

        // Actualizar factura con UUID y rutas
        await factura.update({
            uuid_sat: cfdi.uuid,
            fecha_timbrado: new Date(cfdi.fechaTimbrado),
            estatus_factura: 'TIM',
            id_forma_pago: cfdi.formaPago || factura.id_forma_pago,
            id_metodo_pago: cfdi.metodoPago || factura.id_metodo_pago,
            uso_cfdi: cfdi.receptor.usoCFDI || factura.uso_cfdi,
            pdf_url,
            xml_url,
        });

        return {
            uuid: cfdi.uuid,
            folio: `${cfdi.serie}${cfdi.folio}`,
            pdf_url,
            xml_url,
        };
    },

    // ── PDF con detalle SAT por renglón (Clave SAT + Clave de Unidad SAT), para clientes que lo piden ──
    // Se genera a partir del XML ya timbrado; se guarda en disco junto al PDF/XML normales para no
    // regenerarlo cada vez que se pida.
    generarPdfDetalleSAT: async (id_factura: string): Promise<{ buffer: Buffer; nombre: string }> => {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura) throw new Error('Factura no encontrada.');
        if (!factura.xml_url || !fs.existsSync(factura.xml_url)) {
            throw new Error('Esta factura no tiene su XML timbrado guardado; no se puede generar el detalle SAT.');
        }

        const xmlContent = fs.readFileSync(factura.xml_url, 'utf-8');
        const cfdi = parseCfdiXml(xmlContent);

        const pdfFileName = `${cfdi.serie}${cfdi.folio}_${cfdi.uuid}_SAT.pdf`;
        const pdfPath = require('path').join(RUTA_PDFS, pdfFileName);

        if (!fs.existsSync(pdfPath)) {
            const logoPath = process.env.LOGO_EMPRESA_PATH ?? undefined;
            const pedidoRef = factura.id_pedido_alm
                ? await Pedido_Almacen.findByPk(factura.id_pedido_alm, { attributes: ['cod_int_pedido_alm'] })
                : null;
            await generarPdfDesdeCfdi(
                cfdi, pdfPath, logoPath,
                pedidoRef?.cod_int_pedido_alm ? { pedido: pedidoRef.cod_int_pedido_alm } : undefined,
                'detalle_sat',
            );
        }

        return { buffer: fs.readFileSync(pdfPath), nombre: `${cfdi.serie}${cfdi.folio}_SAT.pdf` };
    },

    // ── PDF de una nota de crédito (egreso) con un renglón por artículo devuelto ──
    // El CFDI timbrado lleva un concepto genérico ("Por Devolucion de Mercancia"). Este PDF es solo para
    // imprimir/enviar: toma el XML timbrado (encabezado, totales, sellos y QR quedan idénticos) y sustituye
    // los conceptos por los renglones devueltos que quedaron registrados en detalle_factura.
    generarPdfEgresoDetallado: async (id_factura: string): Promise<{ buffer: Buffer; nombre: string }> => {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura) throw new Error('Factura no encontrada.');
        if (factura.tipo_cfdi !== 'E') throw new Error('Solo aplica a facturas de egreso (devoluciones).');
        if (!factura.xml_url || !fs.existsSync(factura.xml_url)) {
            throw new Error('Este egreso aún no tiene su XML timbrado; no se puede generar el PDF con renglones.');
        }

        const filas = await dbLocal.query<{
            descripcion: string; cantidad: string; precio: string; importe: string; tasa_iva: string; importe_iva: string;
            cve_sat: string | null; sat_medida: string | null; desc_medida: string | null; cod: string | null;
        }>(`
            SELECT
                df.descripcion_articulo AS descripcion,
                df.cantidad_facturada   AS cantidad,
                df.precio_artic         AS precio,
                df.subtotal             AS importe,
                df.tasa_iva,
                df.importe_iva,
                a.satclave_artic        AS cve_sat,
                um.sat_medida,
                um.descrip_medida       AS desc_medida,
                COALESCE(NULLIF(a.cod_barr_artic, ''), a.cod_int_artic::text) AS cod
            FROM detalle_factura df
            LEFT JOIN articulo     a  ON a.id_artic   = df.id_articulo
            LEFT JOIN unidadmedida um ON um.id_medida = a.unidmedi_artic
            WHERE df.id_factura = :id_factura
            ORDER BY df.descripcion_articulo
        `, { replacements: { id_factura }, type: QueryTypes.SELECT });
        if (!filas.length) throw new Error('Este egreso no tiene renglones de artículos registrados.');

        const cfdi = parseCfdiXml(fs.readFileSync(factura.xml_url, 'utf-8'));
        const base = cfdi.conceptos[0];
        cfdi.conceptos = filas.map(f => {
            const descripcion = f.descripcion ?? '';
            return {
                claveProdServ: f.cve_sat ?? base?.claveProdServ ?? '84111506',
                noIdentificacion: f.cod ?? '001',
                cantidad: Number(f.cantidad) || 0,
                claveUnidad: f.sat_medida ?? base?.claveUnidad ?? 'ACT',
                unidad: f.desc_medida ?? base?.unidad ?? '',
                descripcion,
                descripcionLimpia: descripcion,
                lotesRaw: '',
                lote: '',
                fechaCad: '',
                pzas: '',
                valorUnitario: Number(f.precio) || 0,
                importe: Number(f.importe) || 0,
                ivaBase: Number(f.importe) || 0,
                ivaImporte: Number(f.importe_iva) || 0,
                tasaIva: Number(f.tasa_iva) || 0,
            };
        });

        const pdfPath = require('path').join(RUTA_PDFS, `${cfdi.serie}${cfdi.folio}_${cfdi.uuid}_DEV.pdf`);
        await generarPdfDesdeCfdi(cfdi, pdfPath, process.env.LOGO_EMPRESA_PATH ?? undefined, undefined, 'detalle_sat');

        return { buffer: fs.readFileSync(pdfPath), nombre: `${cfdi.serie}${cfdi.folio}_DEV.pdf` };
    },
};

// ── Genera el TXT de ingreso para una factura de Público General cuando ya se pagó total ──
export async function timbrarIngresoPublicoGeneral(id_factura: string): Promise<{ ok: boolean; ruta_txt?: string; error?: string }> {
    try {
        const factura = await Facturas.findByPk(id_factura);
        if (!factura) return { ok: false, error: 'Factura no encontrada' };
        if (!factura.id_pedido_alm) return { ok: false, error: 'Factura sin pedido asociado' };
        if (factura.estatus_factura !== 'PEN') return { ok: false, error: `Factura ya en estatus ${factura.estatus_factura}` };

        const [cab, conceptos, formaPagoReal, foliosRemision] = await Promise.all([
            FacturacionRepository.getCabecera(factura.id_pedido_alm, factura.id_empresa_facturas ?? undefined),
            FacturacionRepository.getConceptos(factura.id_pedido_alm),
            FacturacionRepository.getFormaPagoRealPorFactura(id_factura),
            FacturacionRepository.getFoliosRemisionPorFactura(id_factura),
        ]);

        const folio = Number(factura.folio_factura);
        const leyenda = foliosRemision.length
            ? `Factura Generada de Remision(es) ${foliosRemision.join(', ')}`
            : (cab.leyenda_factura_empre ?? `Numero de Pedido: ${cab.cod_int_pedido_alm} Agente: ${cab.nombre_agente ?? ''}`);

        const emisor: EmisorTxt = {
            nom_empre: nomEmisorTxt(cab.nom_empre, cab.nom_empre_facturacion),
            rfc_empre: cab.rfc_empre,
            regimen_fiscal_empre: cab.regimen_fiscal_empre,
            serie_ingreso: cab.serie_facturacion_empre,
            lugar_expedicion: cab.lugar_expedicion,
        };
        const conceptosTxt: ConceptoTxt[] = conceptos.map(c => ({
            cve_sat: c.cve_sat,
            sat_medida: c.sat_medida,
            desc_medida: c.desc_medida,
            cod_barras: c.cod_barras,
            cantidad: c.cantidad,
            descripcion: c.descripcion,
            precio_unitario: c.precio_unitario,
            descuento: c.descuento,
            subtotal_linea: c.subtotal_linea,
            tasa_iva: c.tasa_iva,
            impuesto_sat: c.impuesto_sat,
            tipo_factor: c.tipo_factor,
            lotes: c.lotes?.map(l => ({ lote: l.lote, fecha_venci: l.fecha_venci, cantidad: l.cantidad })),
        }));

        const { ruta } = generarTxtIngresoPublicoGeneral({
            emisor, folio,
            forma_pago: formaPagoReal ?? cab.forma_pago,
            conceptos: conceptosTxt,
            leyenda,
            nombreArchivo: `FactDig${cab.serie_facturacion_empre}${folio}-Ingresos.txt`,
        });

        return { ok: true, ruta_txt: ruta };
    } catch (err: any) {
        console.error('[timbrarIngresoPublicoGeneral] Error:', err.message);
        return { ok: false, error: err.message };
    }
}

// ── Público General: genera UNA Factura de Ingreso NUEVA por los abonos indicados ──────
// (folio, UUID y .txt propios), por el monto de CADA abono con su base e IVA prorateados contra el total de su
// venta — no se espera a que el CxC quede liquidado. Los abonos de un mismo recibo (mismo cliente y forma de pago)
// se juntan en una sola factura; con un solo abono es la factura de siempre.
export interface AbonoPublicoGeneral {
    id_pedido_alm: string;
    id_cliente_alm: string;
    monto_total_venta: number;   // cxc.monto_total — base para la proporción
    monto_pago: number;          // este abono
    id_forma_pago: string;       // código SAT real del recibo (pago_cxc.id_forma_pago)
    folio_remision: number;
}

export async function generarFacturaAbonosPublicoGeneral(abonos: AbonoPublicoGeneral[], id_empresa_opt?: string): Promise<{ ok: boolean; id_factura?: string; folio?: number; ruta_txt?: string; error?: string }> {
    try {
        if (!abonos.length) return { ok: false, error: 'No hay abonos que facturar.' };
        const { id_cliente_alm, id_forma_pago } = abonos[0];
        if (abonos.some(a => a.id_cliente_alm !== id_cliente_alm || a.id_forma_pago !== id_forma_pago)) {
            return { ok: false, error: 'Los abonos de una misma factura deben ser del mismo cliente y forma de pago.' };
        }

        // Igual que _getEmisor en CxC.service.ts: si no viene explícita, se asume la
        // única/primera empresa (despliegue de una sola sucursal facturadora).
        const id_empresa = id_empresa_opt ?? (await EmpresaSucursal.findOne({ raw: true }) as any)?.id_empre;
        if (!id_empresa) return { ok: false, error: 'No se encontró la empresa emisora.' };

        // La factura queda ligada al pedido del abono más grande
        const principal = [...abonos].sort((a, b) => b.monto_pago - a.monto_pago)[0];
        const cab = await FacturacionRepository.getCabecera(principal.id_pedido_alm, id_empresa);

        // Cada renglón real se reduce a la proporción de su abono — se conserva el artículo/lote de origen
        // en detalle_factura; el .txt (abajo) sí se consolida por tasa de IVA, que es el formato de Público General.
        const conceptosProrateados: any[] = [];
        const errores: string[] = [];
        for (const abono of abonos) {
            const conceptos = await FacturacionRepository.getConceptos(abono.id_pedido_alm);
            if (!conceptos.length) { errores.push(`La remisión ${abono.folio_remision} no tiene conceptos registrados.`); continue; }

            // Lo que ya se devolvió de esta remisión (devoluciones aprobadas) no se factura: se descuenta de los conceptos,
            // para que la venta neta que se prorratea coincida con lo que el cliente de verdad debe pagar.
            const devueltos = await dbLocal.query<any>(`
                SELECT d.id_articulo, SUM(d.cantidad_devolucion)::float AS cantidad
                FROM devolucion_cliente_detalle d
                JOIN devolucion_cliente dc ON dc.id_devolucion_cliente = d.id_devolucion_cliente
                JOIN remision r ON r.id_remision = dc.id_remision
                WHERE r.folio_remision = :folio AND dc.estatus = 'APROBADA' AND d.id_articulo IS NOT NULL
                GROUP BY d.id_articulo
            `, { replacements: { folio: abono.folio_remision }, type: QueryTypes.SELECT });
            const porDevolver = new Map<string, number>(devueltos.map((x: any) => [String(x.id_articulo), Number(x.cantidad) || 0]));
            const conceptosNetos = conceptos
                .map(c => {
                    const pendiente = porDevolver.get(String(c.id_articulo)) ?? 0;
                    if (pendiente <= 0 || !(c.cantidad > 0)) return c;
                    const quitar = Math.min(pendiente, c.cantidad);
                    porDevolver.set(String(c.id_articulo), pendiente - quitar);
                    const factor = (c.cantidad - quitar) / c.cantidad;
                    return { ...c, cantidad: +(c.cantidad - quitar).toFixed(4), subtotal_linea: +(c.subtotal_linea * factor).toFixed(2) };
                })
                .filter(c => c.cantidad > 0);
            if (!conceptosNetos.length) { errores.push(`Toda la mercancía de la remisión ${abono.folio_remision} fue devuelta: no hay nada que facturar.`); continue; }

            const proporcion = abono.monto_total_venta > 0 ? abono.monto_pago / abono.monto_total_venta : 1;
            conceptosNetos.forEach(c => conceptosProrateados.push({
                ...c,
                cantidad: +(c.cantidad * proporcion).toFixed(4),
                subtotal_linea: +(c.subtotal_linea * proporcion).toFixed(2),
            }));
        }
        if (!conceptosProrateados.length) return { ok: false, error: errores.join(' ') || 'No hay nada que facturar.' };

        const totalesAbono = calcularTotales(conceptosProrateados);
        const folios = [...new Set(abonos.map(a => a.folio_remision))].sort((a, b) => a - b);

        const folio = await FacturacionRepository.getSiguienteFolio();

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        let facturaCreada;
        try {
            facturaCreada = await FacturacionRepository.registrarFactura({
                folio,
                tipo_cfdi: 'I',
                origen_factura: 'PED',
                id_pedido_alm: principal.id_pedido_alm,
                id_cliente_alm,
                id_empresa_facturas: id_empresa ?? undefined,
                id_metodo_pago: 'PUE',
                id_forma_pago,
                uso_cfdi: 'S01',
                subtotal: totalesAbono.subtotal,
                iva: totalesAbono.iva,
                total: totalesAbono.total,
                conceptos: conceptosProrateados.map(c => ({
                    id_articulo: c.id_articulo,
                    descripcion: c.descripcion,
                    cantidad: c.cantidad,
                    precio_unitario: c.precio_unitario,
                    subtotal_linea: c.subtotal_linea,
                    tasa_iva: c.tasa_iva,
                })),
            }, t);
            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        const emisor: EmisorTxt = {
            nom_empre: nomEmisorTxt(cab.nom_empre, cab.nom_empre_facturacion),
            rfc_empre: cab.rfc_empre,
            regimen_fiscal_empre: cab.regimen_fiscal_empre,
            serie_ingreso: cab.serie_facturacion_empre,
            lugar_expedicion: cab.lugar_expedicion,
        };
        const conceptosTxt: ConceptoTxt[] = conceptosProrateados.map(c => ({
            cve_sat: c.cve_sat, sat_medida: c.sat_medida, desc_medida: c.desc_medida,
            cod_barras: c.cod_barras, cantidad: c.cantidad, descripcion: c.descripcion,
            precio_unitario: c.precio_unitario, descuento: c.descuento,
            subtotal_linea: c.subtotal_linea, tasa_iva: c.tasa_iva,
            impuesto_sat: c.impuesto_sat, tipo_factor: c.tipo_factor,
        }));

        const { ruta } = generarTxtIngresoPublicoGeneral({
            emisor, folio,
            forma_pago: id_forma_pago,
            conceptos: conceptosTxt,
            leyenda: `Factura Generada de Remision(es) ${folios.join(', ')}`,
            nombreArchivo: `FactDig${cab.serie_facturacion_empre}${folio}-Ingresos.txt`,
        });

        return { ok: true, id_factura: facturaCreada.id_factura, folio, ruta_txt: ruta };
    } catch (err: any) {
        console.error('[generarFacturaAbonosPublicoGeneral] Error:', err.message);
        return { ok: false, error: err.message };
    }
}

// Un solo abono (cobro individual): misma factura de siempre
export async function generarFacturaAbonoPublicoGeneral(opts: AbonoPublicoGeneral & { id_empresa?: string }) {
    return generarFacturaAbonosPublicoGeneral([opts], opts.id_empresa);
}

// ── Público General sobre una factura MIGRADA sin timbrar ────────────────────
// Los clientes de mostrador (abarrotes / RFC genérico) con una factura del sistema viejo que nunca se timbró:
// cada abono genera una Factura de Ingreso de Público General NUEVA (folio, UUID y .txt propios) por el monto
// de ESE abono, igual que ya se hace con las remisiones. La factura migrada NO se timbra: queda como referencia
// del saldo. No necesita pedido ni renglones: el .txt va resumido, un concepto por tasa de IVA, y la repartición
// entre tasas sale de la propia factura (sus renglones si los tiene; si no, de su subtotal e IVA).
export async function generarFacturaAbonoPublicoGeneralDeFactura(opts: {
    id_factura_origen: string;
    id_cliente_alm: string;
    id_empresa?: string;
    monto_pago: number;          // este abono
    id_forma_pago: string;       // código SAT real del recibo (pago_cxc.id_forma_pago)
}): Promise<{ ok: boolean; id_factura?: string; folio?: number; ruta_txt?: string; error?: string }> {
    try {
        const { id_factura_origen, id_cliente_alm, monto_pago, id_forma_pago } = opts;
        const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
        if (!(monto_pago > 0)) return { ok: false, error: 'El monto del abono debe ser mayor a cero.' };

        const origen = await Facturas.findByPk(id_factura_origen, { raw: true }) as any;
        if (!origen) return { ok: false, error: 'No se encontró la factura origen del abono.' };

        const id_empresa = opts.id_empresa ?? (await EmpresaSucursal.findOne({ raw: true }) as any)?.id_empre;
        if (!id_empresa) return { ok: false, error: 'No se encontró la empresa emisora.' };
        const emisor = await obtenerEmisor(id_empresa);
        if (!emisor) return { ok: false, error: 'No se encontró la empresa emisora.' };
        // Lugar de expedición: CP de la colonia de la empresa (igual que el resto de las facturas de ingreso)
        const [cp] = await dbLocal.query<{ cp_colonia: string | null }>(
            `SELECT co.cp_colonia FROM empresa_sucursal es JOIN colonia co ON co.id_colonia = es.id_colonia_empre WHERE es.id_empre = :id_empresa`,
            { replacements: { id_empresa }, type: QueryTypes.SELECT });
        emisor.lugar_expedicion = cp?.cp_colonia?.trim() || emisor.lugar_expedicion;

        // ── Cómo se reparte la factura entre tasas de IVA (monto bruto = base + IVA de cada tasa) ──
        const grupos = await Detalle_Factura.findAll({
            where: { id_factura: id_factura_origen },
            attributes: ['tasa_iva', [dbLocal.fn('SUM', dbLocal.col('subtotal')), 'base']],
            group: ['tasa_iva'],
            raw: true,
        }) as unknown as { tasa_iva: string; base: string }[];

        let porTasa: { tasa: number; bruto: number }[] = grupos
            .map(g => ({ tasa: Number(g.tasa_iva), bruto: Number(g.base) * (1 + Number(g.tasa_iva)) }))
            .filter(g => g.bruto > 0);
        if (!porTasa.length) {
            // Factura migrada sin renglones: se deriva de sus agregados (16 % + 0 %)
            const subtotal = Number(origen.subtotal_factura) || 0;
            const iva = Number(origen.iva_factura) || 0;
            const base16 = iva > 0 ? iva / 0.16 : 0;
            let base0 = Math.max(subtotal - base16, 0);
            if (base0 < 0.05) base0 = 0;            // diferencia de redondeo, no es base exenta
            if (base16 > 0) porTasa.push({ tasa: 0.16, bruto: base16 * 1.16 });
            if (base0 > 0) porTasa.push({ tasa: 0, bruto: base0 });
            if (!porTasa.length) porTasa = [{ tasa: 0, bruto: Number(origen.total_factura) || monto_pago }];
        }
        const brutoTotal = porTasa.reduce((s, g) => s + g.bruto, 0);

        // ── Bases del abono: lo gravado sale de dividir su parte entre (1 + tasa); la tasa 0 % absorbe el centavo que sobre ──
        const lineas = porTasa
            .sort((a, b) => b.tasa - a.tasa)
            .map(g => {
                if (g.tasa <= 0) return { tasa: 0, base: 0 };
                return { tasa: g.tasa, base: round2((monto_pago * g.bruto / brutoTotal) / (1 + g.tasa)) };
            });
        const gravadoTotal = () => lineas.reduce((s, l) => s + l.base + round2(l.base * l.tasa), 0);
        const l0 = lineas.find(l => l.tasa === 0);
        if (l0) {
            l0.base = Math.max(round2(monto_pago - gravadoTotal()), 0);
        } else {
            const mayor = lineas.reduce((m, l) => (l.base > m.base ? l : m), lineas[0]);
            const diff = round2(monto_pago - gravadoTotal());
            if (Math.abs(diff) >= 0.01) mayor.base = round2(mayor.base + diff / (1 + mayor.tasa));
        }
        const conceptos = lineas.filter(l => l.base > 0);
        if (!conceptos.length) return { ok: false, error: 'No hay importe que facturar en este abono.' };

        const subtotal = round2(conceptos.reduce((s, c) => s + c.base, 0));
        const iva = round2(conceptos.reduce((s, c) => s + round2(c.base * c.tasa), 0));
        const total = round2(subtotal + iva);

        const folio = await FacturacionRepository.getSiguienteFolio();
        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        let facturaCreada;
        try {
            facturaCreada = await FacturacionRepository.registrarFactura({
                folio,
                tipo_cfdi: 'I',
                origen_factura: 'PED',
                id_pedido_alm: origen.id_pedido_alm ?? undefined,
                id_cliente_alm,
                id_empresa_facturas: id_empresa,
                id_metodo_pago: 'PUE',
                id_forma_pago,
                uso_cfdi: 'S01',
                subtotal, iva, total,
                conceptos: conceptos.map(c => ({
                    id_articulo: null,
                    descripcion: `PRODUCTOS O SERVICIOS GRAVADOS TASA ${Math.round(c.tasa * 100)}%`,
                    cantidad: 1,
                    precio_unitario: c.base,
                    subtotal_linea: c.base,
                    tasa_iva: c.tasa,
                })),
            }, t);
            await t.commit();
        } catch (err) {
            await t.rollback();
            throw err;
        }

        const conceptosTxt: ConceptoTxt[] = conceptos.map(c => ({
            cve_sat: '01010101', sat_medida: 'ACT', desc_medida: 'Actividad', cod_barras: '.',
            cantidad: 1, descripcion: `PRODUCTOS O SERVICIOS GRAVADOS TASA ${Math.round(c.tasa * 100)}%`,
            precio_unitario: c.base, descuento: 0, subtotal_linea: c.base,
            tasa_iva: c.tasa, impuesto_sat: '002', tipo_factor: 'Tasa',
        }));
        const { ruta } = generarTxtIngresoPublicoGeneral({
            emisor, folio,
            forma_pago: id_forma_pago,
            conceptos: conceptosTxt,
            leyenda: `Factura Generada del abono a la factura ${origen.folio_factura}`,
            nombreArchivo: `FactDig${emisor.serie_ingreso}${folio}-Ingresos.txt`,
        });

        return { ok: true, id_factura: facturaCreada.id_factura, folio, ruta_txt: ruta };
    } catch (err: any) {
        console.error('[generarFacturaAbonoPublicoGeneralDeFactura] Error:', err.message);
        return { ok: false, error: err.message };
    }
}
