import fs from 'fs';
import path from 'path';
import Facturas from '../model/Facturas.model';
import EmpresaSucursal from '../../../models/Empresa_Sucursal/Empresa_Sucursal';
import Cliente_Almacen from '../../../models/Clientes/Cliente_Almacen/Cliente_Almacen';
import Pedido_Almacen from '../../Almacen/Pedido/model/Pedido_Almacen';
import { parseCfdiXml, generarPdfDesdeCfdi, PdfExtras } from '../helpers/cfdi-xml-to-pdf.helper';
import { RUTA_PDFS } from '../helpers/pdf.helper';
import { getDomicilio } from './XmlWatcher.service';
import { validarLotes, LoteImpreso, CambioLotes } from '../helpers/lotes_impresos';

/*
 * PDF de una factura ya timbrada con OTRO lote impreso (llegó un lote distinto al facturado).
 * Solo cambia el PDF: el XML, el folio fiscal, los importes, la existencia y el PDF original no se tocan.
 */

// En la descripción del CFDI los lotes vienen como "L:xxx CAD:m/aaaa PZAS:n / L:... " y a veces después el "IVA:$..."
function separarLotes(lotesRaw: string): { lotes: LoteImpreso[]; resto: string } {
    const resto = lotesRaw.match(/\s*(\|\s*)?IVA:.*$/)?.[0] ?? '';
    const parte = lotesRaw.slice(0, lotesRaw.length - resto.length);
    const lotes = [...parte.matchAll(/L:\s*(.*?)\s*CAD:\s*([\d/-]*)\s*PZAS:\s*([\d.]+)/g)]
        .map(m => ({ lote: m[1], caducidad: m[2], piezas: Number(m[3]) }));
    return { lotes, resto };
}

const armarLotes = (lotes: LoteImpreso[], resto: string) =>
    lotes.map(l => `L:${l.lote} CAD:${l.caducidad} PZAS:${l.piezas}`).join(' / ') + resto;

async function leerFactura(id_factura: string) {
    const factura = await Facturas.findByPk(id_factura);
    if (!factura) throw new Error('Factura no encontrada.');
    if (factura.tipo_cfdi !== 'I') throw new Error('Solo aplica a facturas de ingreso.');
    if (!factura.xml_url || !fs.existsSync(factura.xml_url)) {
        throw new Error('Esta factura no tiene su XML timbrado guardado.');
    }
    return { factura, cfdi: parseCfdiXml(fs.readFileSync(factura.xml_url, 'utf-8')) };
}

// Los mismos datos que lleva el PDF original (ver XmlWatcher)
async function datosDelPdf(factura: Facturas): Promise<PdfExtras> {
    const extras: PdfExtras = {};
    if (factura.id_empresa_facturas) {
        const empresa = await EmpresaSucursal.findByPk(factura.id_empresa_facturas) as any;
        if (empresa) extras.emisorDomicilio = await getDomicilio(empresa.calle_empre, empresa.id_colonia_empre ?? null);
    }
    if (factura.id_pedido_alm) {
        const pedido = await Pedido_Almacen.findByPk(factura.id_pedido_alm, { attributes: ['cod_int_pedido_alm'] });
        if (pedido?.cod_int_pedido_alm) extras.pedido = pedido.cod_int_pedido_alm;
    }
    if (factura.id_cliente_alm) {
        const cliente = await Cliente_Almacen.findByPk(factura.id_cliente_alm) as any;
        if (cliente) {
            extras.receptorDomicilio = await getDomicilio(cliente.calle_cliente_alm, cliente.id_colonia_cliente_alm ?? null);
            extras.receptorNomComercial = cliente.nom_corto_cliente_alm ?? undefined;
            extras.direccionEntrega = cliente.direccion_entrega_cliente_alm ?? undefined;
        }
    }
    return extras;
}

export const PdfLotesFacturaService = {
    getRenglones: async (id_factura: string) => {
        const { cfdi } = await leerFactura(id_factura);
        return cfdi.conceptos
            .map((c, indice) => ({
                indice,
                codigo: String(c.noIdentificacion ?? ''),
                descripcion: c.descripcionLimpia,
                cantidad: c.cantidad,
                lotes: separarLotes(c.lotesRaw).lotes,
            }))
            .filter(r => r.lotes.length > 0);
    },

    generar: async (id_factura: string, cambios: CambioLotes[], usuario: string): Promise<{ buffer: Buffer; nombre: string }> => {
        if (!Array.isArray(cambios) || !cambios.length) throw new Error('No hay ningún lote cambiado.');
        const { factura, cfdi } = await leerFactura(id_factura);
        const bitacora: string[] = [];

        for (const cambio of cambios) {
            const concepto = cfdi.conceptos[Number(cambio?.indice)];
            if (!concepto) throw new Error('Un renglón ya no coincide con la factura; vuelve a abrir la ventana.');
            const { lotes: originales, resto } = separarLotes(concepto.lotesRaw);
            if (!originales.length) throw new Error(`"${concepto.descripcionLimpia}" no lleva lote en la factura.`);

            const nombre = concepto.descripcionLimpia;
            const nuevos = validarLotes(nombre, originales, cambio.lotes);

            bitacora.push(`${nombre}: ${armarLotes(originales, '')} -> ${armarLotes(nuevos, '')}`);
            concepto.lotesRaw = armarLotes(nuevos, resto);
        }

        if (!fs.existsSync(RUTA_PDFS)) fs.mkdirSync(RUTA_PDFS, { recursive: true });
        const pdfPath = path.join(RUTA_PDFS, `${cfdi.serie}${cfdi.folio}_${cfdi.uuid}_LOTE.pdf`);
        await generarPdfDesdeCfdi(cfdi, pdfPath, process.env.LOGO_EMPRESA_PATH ?? undefined, await datosDelPdf(factura), 'detalle_sat');
        console.warn(`[PdfLotesFactura] ${usuario} generó PDF de ${factura.folio_factura} con otro lote. ${bitacora.join(' | ')}`);

        return { buffer: fs.readFileSync(pdfPath), nombre: `${cfdi.serie}${cfdi.folio}_LOTE.pdf` };
    },
};
