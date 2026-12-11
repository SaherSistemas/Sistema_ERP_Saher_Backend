import fs from 'fs';
import nodemailer, { Transporter } from 'nodemailer';
import { QueryTypes } from 'sequelize';
import { dbLocal } from '../../../config/db';
import Facturas from '../model/Facturas.model';
import Cliente_Almacen from '../../../models/Clientes/Cliente_Almacen/Cliente_Almacen';
import EmpresaSucursal from '../../../models/Empresa_Sucursal/Empresa_Sucursal';
import { detectarPublicoGeneral } from '../helpers/factura.helper';

// ─────────────────────────────────────────────────────────────────────────────
// Envío de la factura timbrada (XML + PDF) al correo del cliente.
//
// Se configura con variables de entorno (ver cerebro/sql_envio_correo_facturas.sql y la nota 04):
//   CORREO_FACTURAS_ACTIVO=true            → enciende el envío automático al timbrar (apagado por default)
//   CORREO_SMTP_HOST / CORREO_SMTP_PORT    → servidor de salida (587 por default)
//   CORREO_SMTP_SEGURO=true                → solo para el puerto 465 (SSL directo)
//   CORREO_SMTP_USUARIO / CORREO_SMTP_CLAVE
//   CORREO_REMITENTE="Facturación <facturacion@dominio.com>"   (si no, se usa el usuario)
//   CORREO_CCO=copia@dominio.com           → copia oculta opcional (varias separadas por coma)
//   CORREO_FACTURAS_INCLUIR_PUBLICO_GENERAL=true → por default NO se mandan las de Público General / abarrotes
//
// El envío NUNCA debe tumbar el timbrado: todo error se registra y se devuelve como resultado, no se lanza.
// ─────────────────────────────────────────────────────────────────────────────

export type EstadoEnvio = 'ENVIADO' | 'ERROR' | 'OMITIDO';

export interface ResultadoEnvio {
    estado: EstadoEnvio;
    destinatarios: string[];
    motivo?: string;
}

const REGEX_CORREO = /^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/;

/** "a@x.com; b@y.com, c@z.com" → lista sin repetidos y solo con correos válidos (máximo 5) */
export function separarCorreos(texto: string | null | undefined): string[] {
    const vistos = new Set<string>();
    for (const parte of String(texto ?? '').split(/[;,\s]+/)) {
        const c = parte.trim().toLowerCase();
        if (c && REGEX_CORREO.test(c)) vistos.add(c);
    }
    return Array.from(vistos).slice(0, 5);
}

const smtpConfigurado = (): boolean =>
    !!(process.env.CORREO_SMTP_HOST && process.env.CORREO_SMTP_USUARIO && process.env.CORREO_SMTP_CLAVE);

let transporte: Transporter | null = null;
function getTransporte(): Transporter {
    if (!transporte) {
        const puerto = Number(process.env.CORREO_SMTP_PORT) || 587;
        transporte = nodemailer.createTransport({
            host: process.env.CORREO_SMTP_HOST,
            port: puerto,
            secure: process.env.CORREO_SMTP_SEGURO === 'true' || puerto === 465,
            auth: { user: process.env.CORREO_SMTP_USUARIO, pass: process.env.CORREO_SMTP_CLAVE },
        });
    }
    return transporte;
}

const esc = (t: string): string => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
const dinero = (n: number): string => Number(n || 0).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });

// Bitácora de envíos. Si la tabla aún no existe (falta correr el SQL) solo se avisa en consola: el envío no se detiene por eso.
async function registrar(id_factura: string, destinatarios: string[], asunto: string, estado: EstadoEnvio, error?: string | null, enviadoPor?: string | null) {
    try {
        await dbLocal.query(
            `INSERT INTO factura_envio_correo (id_factura, destinatarios, asunto, estado, error, enviado_por)
             VALUES (:id_factura, :dest, :asunto, :estado, :error, :por)`,
            { type: QueryTypes.INSERT, replacements: { id_factura, dest: destinatarios.join('; '), asunto, estado, error: error ?? null, por: enviadoPor ?? null } },
        );
    } catch (e: any) {
        console.warn(`[CorreoFactura] No se pudo guardar la bitácora (¿corriste sql_envio_correo_facturas.sql?): ${e.message}`);
    }
}

export const EnvioCorreoFacturaService = {
    /** ¿Está encendido el envío automático al timbrar? */
    automaticoActivo: (): boolean => process.env.CORREO_FACTURAS_ACTIVO === 'true',

    /**
     * Manda el XML y el PDF de una factura ya timbrada al correo del cliente.
     * - Automático (al timbrar): respeta el interruptor, omite Público General / abarrotes y las facturas ya enviadas.
     * - Manual (`forzar`): reenvía aunque ya se haya mandado y deja elegir el correo (`correo`).
     */
    enviar: async (id_factura: string, opts: { forzar?: boolean; correo?: string; enviadoPor?: string | null } = {}): Promise<ResultadoEnvio> => {
        const forzar = !!opts.forzar;
        const omitir = (motivo: string, destinatarios: string[] = []): ResultadoEnvio => {
            if (forzar) console.warn(`[CorreoFactura] ${id_factura}: ${motivo}`);
            return { estado: 'OMITIDO', destinatarios, motivo };
        };

        try {
            if (!forzar && !EnvioCorreoFacturaService.automaticoActivo()) return omitir('El envío automático está apagado (CORREO_FACTURAS_ACTIVO).');
            if (!smtpConfigurado()) return omitir('Falta configurar el servidor de correo (CORREO_SMTP_*).');

            const factura = await Facturas.findByPk(id_factura);
            if (!factura) return omitir('Factura no encontrada.');
            if (factura.estatus_factura !== 'TIM' || !factura.uuid_sat) return omitir('La factura todavía no está timbrada.');
            if (!['I', 'E'].includes(factura.tipo_cfdi)) return omitir('Solo se mandan facturas de ingreso y notas de crédito.');

            const cliente = factura.id_cliente_alm ? await Cliente_Almacen.findByPk(factura.id_cliente_alm) : null;
            if (!cliente) return omitir('La factura no tiene cliente.');

            const esPG = detectarPublicoGeneral(cliente.rfc_cliente_alm, cliente.nom_corto_cliente_alm);
            if (!forzar && esPG && process.env.CORREO_FACTURAS_INCLUIR_PUBLICO_GENERAL !== 'true') {
                return omitir('Cliente de Público General / abarrotes: no se manda por correo.');
            }

            if (!forzar) {
                const previos = await dbLocal.query<{ n: string }>(
                    `SELECT COUNT(*)::text AS n FROM factura_envio_correo WHERE id_factura = :id AND estado = 'ENVIADO'`,
                    { type: QueryTypes.SELECT, replacements: { id: id_factura } },
                ).catch(() => [{ n: '0' }]);
                if (Number(previos[0]?.n) > 0) return omitir('Esta factura ya se mandó antes.');
            }

            const destinatarios = separarCorreos(opts.correo ?? cliente.email_cliente_alm);
            if (!destinatarios.length) return omitir('El cliente no tiene un correo válido capturado.');

            const archivos: { filename: string; path: string }[] = [];
            const base = String(factura.folio_factura ?? factura.uuid_sat).replace(/[^\w.-]+/g, '_');
            if (factura.xml_url && fs.existsSync(factura.xml_url)) archivos.push({ filename: `${base}.xml`, path: factura.xml_url });
            if (factura.pdf_url && fs.existsSync(factura.pdf_url)) archivos.push({ filename: `${base}.pdf`, path: factura.pdf_url });
            if (archivos.length < 2) return omitir('No se encontró el XML o el PDF de la factura en el servidor.', destinatarios);

            const empresa = factura.id_empresa_facturas ? await EmpresaSucursal.findByPk(factura.id_empresa_facturas) : null;
            const emisor = empresa?.nom_empre_facturacion || empresa?.nom_empre || 'Farmacias Unisin';
            const esNota = factura.tipo_cfdi === 'E';
            const tipoTxt = esNota ? 'Nota de crédito' : 'Factura';
            const asunto = `${tipoTxt} ${factura.folio_factura} · ${emisor}`;
            const nombre = cliente.razon_social_cliente_alm || cliente.nom_corto_cliente_alm || 'cliente';

            const html = `
              <div style="font-family:Arial,Helvetica,sans-serif;color:#0f172a;max-width:560px">
                <p>Hola <b>${esc(nombre)}</b>,</p>
                <p>Te enviamos tu ${tipoTxt.toLowerCase()} <b>${esc(String(factura.folio_factura))}</b> por <b>${dinero(Number(factura.total_factura))}</b>.
                Va adjunto el <b>XML</b> y el <b>PDF</b>.</p>
                <p style="color:#64748b;font-size:13px">UUID: ${esc(String(factura.uuid_sat))}<br>Emitida por ${esc(emisor)}.</p>
                <p style="color:#94a3b8;font-size:12px">Este correo se envía automáticamente; si tienes dudas, contacta a tu agente.</p>
              </div>`;

            const cco = separarCorreos(process.env.CORREO_CCO);
            try {
                await getTransporte().sendMail({
                    from: process.env.CORREO_REMITENTE || process.env.CORREO_SMTP_USUARIO,
                    to: destinatarios,
                    bcc: cco.length ? cco : undefined,
                    subject: asunto,
                    html,
                    text: `${tipoTxt} ${factura.folio_factura} por ${dinero(Number(factura.total_factura))}. Se adjuntan el XML y el PDF.`,
                    attachments: archivos,
                });
            } catch (e: any) {
                const msg = String(e?.message ?? e).slice(0, 500);
                console.error(`[CorreoFactura] Falló ${factura.folio_factura} → ${destinatarios.join(', ')}: ${msg}`);
                await registrar(id_factura, destinatarios, asunto, 'ERROR', msg, opts.enviadoPor);
                return { estado: 'ERROR', destinatarios, motivo: msg };
            }

            console.log(`[CorreoFactura] ✓ ${factura.folio_factura} enviada a ${destinatarios.join(', ')}`);
            await registrar(id_factura, destinatarios, asunto, 'ENVIADO', null, opts.enviadoPor);
            return { estado: 'ENVIADO', destinatarios };
        } catch (e: any) {
            const msg = String(e?.message ?? e);
            console.error(`[CorreoFactura] Error inesperado con ${id_factura}: ${msg}`);
            return { estado: 'ERROR', destinatarios: [], motivo: msg };
        }
    },

    /**
     * Manda VARIAS facturas timbradas en un mismo correo (XML + PDF de cada una), un correo por cliente.
     * - Sin `correo`: cada cliente recibe en el suyo registrado. Con `correo`: todo va a ese correo (un correo por cliente).
     * - Si los adjuntos de un cliente pasan de ~18 MB se parten en varios correos.
     * - Las que no se pueden mandar (sin timbrar, sin archivos, sin correo) se informan, no detienen las demás.
     */
    enviarVarias: async (ids: string[], opts: { correo?: string; enviadoPor?: string | null } = {}): Promise<{
        envios: { cliente: string; folios: string[]; estado: EstadoEnvio; destinatarios: string[]; motivo?: string }[];
        omitidas: { folio: string; motivo: string }[];
    }> => {
        const MAX_FACTURAS = 40;
        const MAX_BYTES = 18 * 1024 * 1024;
        const unicos = Array.from(new Set((ids ?? []).filter(Boolean)));
        if (!unicos.length) throw new Error('Selecciona al menos una factura.');
        if (unicos.length > MAX_FACTURAS) throw new Error(`Máximo ${MAX_FACTURAS} facturas por envío.`);
        if (!smtpConfigurado()) throw new Error('Falta configurar el servidor de correo (CORREO_SMTP_*).');
        const correoManual = opts.correo ? separarCorreos(opts.correo) : [];
        if (opts.correo && !correoManual.length) throw new Error('El correo escrito no es válido.');

        const omitidas: { folio: string; motivo: string }[] = [];
        type Item = { factura: Facturas; base: string; archivos: { filename: string; path: string }[]; bytes: number };
        const porCliente = new Map<string, Item[]>();

        for (const id of unicos) {
            if (!/^[0-9a-f-]{36}$/i.test(id)) { omitidas.push({ folio: id, motivo: 'Factura no encontrada.' }); continue; }
            const factura = await Facturas.findByPk(id);
            if (!factura) { omitidas.push({ folio: id, motivo: 'Factura no encontrada.' }); continue; }
            const folio = String(factura.folio_factura ?? id);
            if (factura.estatus_factura !== 'TIM' || !factura.uuid_sat) { omitidas.push({ folio, motivo: 'Todavía no está timbrada.' }); continue; }
            if (!['I', 'E'].includes(factura.tipo_cfdi)) { omitidas.push({ folio, motivo: 'Solo se mandan facturas de ingreso y notas de crédito.' }); continue; }
            if (!factura.id_cliente_alm) { omitidas.push({ folio, motivo: 'No tiene cliente.' }); continue; }
            if (!(factura.xml_url && fs.existsSync(factura.xml_url) && factura.pdf_url && fs.existsSync(factura.pdf_url))) {
                omitidas.push({ folio, motivo: 'No se encontró el XML o el PDF en el servidor.' }); continue;
            }
            const base = folio.replace(/[^\w.-]+/g, '_');
            const bytes = fs.statSync(factura.xml_url).size + fs.statSync(factura.pdf_url).size;
            const item: Item = { factura, base, bytes, archivos: [
                { filename: `${base}.xml`, path: factura.xml_url },
                { filename: `${base}.pdf`, path: factura.pdf_url },
            ] };
            const lista = porCliente.get(factura.id_cliente_alm) ?? [];
            lista.push(item);
            porCliente.set(factura.id_cliente_alm, lista);
        }

        const envios: { cliente: string; folios: string[]; estado: EstadoEnvio; destinatarios: string[]; motivo?: string }[] = [];
        const cco = separarCorreos(process.env.CORREO_CCO);

        for (const [id_cliente, items] of porCliente) {
            const cliente = await Cliente_Almacen.findByPk(id_cliente);
            const nombre = cliente?.razon_social_cliente_alm || cliente?.nom_corto_cliente_alm || 'cliente';
            const destinatarios = correoManual.length ? correoManual : separarCorreos(cliente?.email_cliente_alm);
            if (!destinatarios.length) {
                items.forEach(i => omitidas.push({ folio: String(i.factura.folio_factura), motivo: `${nombre} no tiene un correo válido capturado.` }));
                continue;
            }

            // Partir en correos de hasta ~18 MB
            const lotes: Item[][] = [];
            let actual: Item[] = []; let peso = 0;
            for (const it of items) {
                if (actual.length && peso + it.bytes > MAX_BYTES) { lotes.push(actual); actual = []; peso = 0; }
                actual.push(it); peso += it.bytes;
            }
            if (actual.length) lotes.push(actual);

            for (const lote of lotes) {
                const folios = lote.map(i => String(i.factura.folio_factura));
                const primera = lote[0].factura;
                const empresa = primera.id_empresa_facturas ? await EmpresaSucursal.findByPk(primera.id_empresa_facturas) : null;
                const emisor = empresa?.nom_empre_facturacion || empresa?.nom_empre || 'Farmacias Unisin';
                const asunto = lote.length === 1
                    ? `${primera.tipo_cfdi === 'E' ? 'Nota de crédito' : 'Factura'} ${folios[0]} · ${emisor}`
                    : `Facturas ${folios.slice(0, 6).join(', ')}${folios.length > 6 ? ` y ${folios.length - 6} más` : ''} · ${emisor}`;
                const total = lote.reduce((n, i) => n + (i.factura.tipo_cfdi === 'E' ? -1 : 1) * Number(i.factura.total_factura || 0), 0);
                const filas = lote.map(i => `<tr>
                    <td style="padding:4px 10px;border-bottom:1px solid #e2e8f0">${i.factura.tipo_cfdi === 'E' ? 'Nota de crédito' : 'Factura'} <b>${esc(String(i.factura.folio_factura))}</b></td>
                    <td style="padding:4px 10px;border-bottom:1px solid #e2e8f0;text-align:right">${dinero(Number(i.factura.total_factura))}</td></tr>`).join('');
                const html = `
                  <div style="font-family:Arial,Helvetica,sans-serif;color:#0f172a;max-width:560px">
                    <p>Hola <b>${esc(nombre)}</b>,</p>
                    <p>Te enviamos ${lote.length === 1 ? 'tu comprobante' : `tus <b>${lote.length}</b> comprobantes`}. Van adjuntos el <b>XML</b> y el <b>PDF</b> de cada uno.</p>
                    <table style="border-collapse:collapse;font-size:14px;width:100%">${filas}
                      ${lote.length > 1 ? `<tr><td style="padding:6px 10px;text-align:right"><b>Total</b></td><td style="padding:6px 10px;text-align:right"><b>${dinero(total)}</b></td></tr>` : ''}
                    </table>
                    <p style="color:#64748b;font-size:13px">Emitido por ${esc(emisor)}.</p>
                    <p style="color:#94a3b8;font-size:12px">Si tienes dudas, contacta a tu agente.</p>
                  </div>`;
                try {
                    await getTransporte().sendMail({
                        from: process.env.CORREO_REMITENTE || process.env.CORREO_SMTP_USUARIO,
                        to: destinatarios,
                        bcc: cco.length ? cco : undefined,
                        subject: asunto,
                        html,
                        text: `${asunto}. Se adjuntan el XML y el PDF de cada comprobante.`,
                        attachments: lote.flatMap(i => i.archivos),
                    });
                } catch (e: any) {
                    const msg = String(e?.message ?? e).slice(0, 500);
                    console.error(`[CorreoFactura] Falló envío múltiple ${folios.join(',')} → ${destinatarios.join(', ')}: ${msg}`);
                    for (const i of lote) await registrar(i.factura.id_factura, destinatarios, asunto, 'ERROR', msg, opts.enviadoPor);
                    envios.push({ cliente: nombre, folios, estado: 'ERROR', destinatarios, motivo: msg });
                    continue;
                }
                console.log(`[CorreoFactura] ✓ ${folios.join(', ')} enviadas a ${destinatarios.join(', ')}`);
                for (const i of lote) await registrar(i.factura.id_factura, destinatarios, asunto, 'ENVIADO', null, opts.enviadoPor);
                envios.push({ cliente: nombre, folios, estado: 'ENVIADO', destinatarios });
            }
        }
        return { envios, omitidas };
    },

    /** Historial de envíos de una factura (más reciente primero) */
    historial: async (id_factura: string) =>
        dbLocal.query(
            `SELECT estado, destinatarios, asunto, error, "createdAt" FROM factura_envio_correo WHERE id_factura = :id ORDER BY "createdAt" DESC LIMIT 20`,
            { type: QueryTypes.SELECT, replacements: { id: id_factura } },
        ),
};
