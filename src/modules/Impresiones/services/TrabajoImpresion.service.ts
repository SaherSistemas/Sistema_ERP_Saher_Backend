import { Pedido_AlmacenRepository } from "../../Almacen/Pedido/repositories/Pedido_Almacen.repository";
import { ImpresoraRepository } from "../repositories/ImpresoraRepository";
import { TrabajoImpresionRepository } from "../repositories/TrabajoImpresionRepository";
import { ICreateTrabajoImpresion } from "../interface/TrabajoImpresion.interface";
import { Bulto_PedidoRepository } from "../../Almacen/Empaque/repositories/Bulto_Pedido.repository";
import Facturas from "../../Facturas/model/Facturas.model";
import Remision from "../../Finanzas/Remisiones/model/Remision.model";
import { RemisionService } from "../../Finanzas/Remisiones/services/Remision.service";
import { guardarRemisionPdf } from "../../Finanzas/Remisiones/helpers/remision-storage.helper";
import { generarPdfEtiquetasTarima, DatosEtiquetaTarima } from "../helpers/etiqueta-tarima.helper";
import { generarPdfBulto } from "../helpers/bulto-label.helper";
import { generarPdfPedido } from "../helpers/pedido-label.helper";
import { dbLocal } from "../../../config/db";
import { QueryTypes } from "sequelize";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Convierte la ruta local del servidor a la ruta que ve el agente de impresión (UNC o unidad mapeada).
// Si RUTA_PDFS_AGENTE no está configurado, devuelve la ruta original (agente en la misma máquina).
export function toAgentPath(localPath: string): string {
    const guardar = process.env.RUTA_PDFS_GUARDAR;
    const agente = process.env.RUTA_PDFS_AGENTE;
    if (guardar && agente && localPath.startsWith(guardar)) {
        return agente + localPath.slice(guardar.length);
    }
    return localPath;
}

// Mientras no haya impresora de tickets para la estación PEDIDOS, la hoja del pedido sale como etiqueta PDF en la
// impresora de bultos. Poner en false para volver al ticket ESC/POS en la estación PEDIDOS.
const PEDIDO_ALMACEN_EN_IMPRESORA_BULTOS = false;

export const TrabajoImpresionService = {
    /**CHEQUEO */
    createTrabajoImpresion: async (id_pedido_alm: string, tipo_documento: string, estacion: string, id_empresa: string, extraBody?: Record<string, any>) => {
        let data: ICreateTrabajoImpresion;

        const estacionEfectiva =
            tipo_documento === 'BULTO' || (tipo_documento === 'PEDIDO_ALMACEN' && PEDIDO_ALMACEN_EN_IMPRESORA_BULTOS) ? 'ETIQUETAS_BULTO' :
                tipo_documento === 'ETIQUETA_TARIMA' ? 'ETIQUETAS_TARIMA' :
                    estacion;

        const id_impresora = await ImpresoraRepository.getImpresora(id_empresa, estacionEfectiva);
        if (tipo_documento === 'PEDIDO_ALMACEN') {
            const pedido = UUID_REGEX.test(id_pedido_alm)
                ? await Pedido_AlmacenRepository.getByID(id_pedido_alm)
                : await Pedido_AlmacenRepository.getByCodInterno(id_pedido_alm);
            if (!pedido) throw new Error('Pedido no encontrado');

            // Obtener nombre del surtidor asignado a este pedido
            const [surtidor] = await dbLocal.query<{ nombre: string }>(`
                SELECT CONCAT(e.nombre_empleado, ' ', e.ap_pat_empleado) AS nombre
                FROM detalle_pedido_almacen dp
                INNER JOIN detalle_pedido_almacen_asignacion dpa ON dpa.id_detalle_pedido_almacen = dp.id_detalle_pedido_almacen
                INNER JOIN empleado e ON e.id_empleado = dpa.id_usuario
                WHERE dp.id_pedido_almacen = :id_pedido_alm
                LIMIT 1
            `, { replacements: { id_pedido_alm: pedido.id_pedido_alm }, type: QueryTypes.SELECT });

            const nombreSurtidor = surtidor?.nombre ?? 'Sin asignar';

            if (PEDIDO_ALMACEN_EN_IMPRESORA_BULTOS) {
                const rutaPdf = await generarPdfPedido({ cod_int_pedido_alm: pedido.cod_int_pedido_alm, surtidor: nombreSurtidor });
                data = {
                    cod_interno_pedido: pedido.cod_int_pedido_alm,
                    tipo_documento,
                    id_impresora,
                    max_intentos: 1,
                    payload: {
                        tipo: 'pdf',
                        ruta_archivo: toAgentPath(rutaPdf),
                    },
                };
            } else {
                data = {
                    cod_interno_pedido: pedido.cod_int_pedido_alm,
                    tipo_documento,
                    id_impresora,
                    payload: {
                        tipo: "escpos",
                        comandos: [
                            { type: "qr", value: pedido.cod_int_pedido_alm, size: 15, error: "L" },
                            { type: "feed", value: 1 },
                            { type: "align", value: "center" },
                            { type: "text", value: `COD PEDIDO: ${pedido.cod_int_pedido_alm}` },
                            { type: "text", value: `SURTIDOR: ${nombreSurtidor}` },
                            { type: "cut" }
                        ]
                    }
                };
            }
        }
        if (tipo_documento === 'BULTO') {
            const info = await Bulto_PedidoRepository.getInfoPedidoParaBulto(id_pedido_alm);
            const rutaPdf = await generarPdfBulto(info);

            data = {
                cod_interno_pedido: info.cod_int_pedido_alm,
                tipo_documento: 'BULTO',
                id_impresora,
                max_intentos: 1,
                payload: {
                    tipo: 'pdf',
                    ruta_archivo: toAgentPath(rutaPdf),
                },
            };
        }
        if (tipo_documento === 'FACTURA') {
            const pedido = UUID_REGEX.test(id_pedido_alm)
                ? await Pedido_AlmacenRepository.getByID(id_pedido_alm)
                : await Pedido_AlmacenRepository.getByCodInterno(id_pedido_alm);
            if (!pedido) throw new Error('Pedido no encontrado');

            const factura = await Facturas.findOne({
                where: { id_pedido_alm: pedido.id_pedido_alm },
                order: [['createdAt', 'DESC']],
            });
            if (!factura) throw new Error('No se encontró factura para este pedido');


            if (!factura.pdf_url) throw new Error('La factura aún no tiene PDF generado (puede estar pendiente de timbrado)');

            data = {
                cod_interno_pedido: pedido.cod_int_pedido_alm,
                tipo_documento: 'FACTURA',
                id_impresora,
                payload: {
                    tipo: 'pdf',
                    ruta_archivo: factura.pdf_url,
                }
            };
        }

        if (tipo_documento === 'REMISION') {
            // id_pedido_alm es el UUID o código del pedido (igual que en FACTURA).
            const pedido = UUID_REGEX.test(id_pedido_alm)
                ? await Pedido_AlmacenRepository.getByID(id_pedido_alm)
                : await Pedido_AlmacenRepository.getByCodInterno(id_pedido_alm);
            if (!pedido) throw new Error('Pedido no encontrado');

            // Un pedido puede tener varias remisiones (la factura se parte por límite): si se indica
            // cuál (id_remision), se imprime ESA con sus propios productos; si no, la más reciente.
            let remision = extraBody?.id_remision
                ? await Remision.findOne({
                    where: { id_remision: extraBody.id_remision, id_pedido_alm: pedido.id_pedido_alm },
                    attributes: ['id_remision', 'folio_remision'],
                })
                : await Remision.findOne({
                    where: { id_pedido_alm: pedido.id_pedido_alm },
                    order: [['fecha_remision', 'DESC']],
                    attributes: ['id_remision', 'folio_remision'],
                });
            if (extraBody?.id_remision && !remision) throw new Error('La remisión indicada no pertenece a este pedido.');

            // Si no existe, crearla automáticamente desde los datos del pedido
            if (!remision) {
                const { remision: rem } = await RemisionService.crearDesdePedido(pedido.id_pedido_alm);
                remision = rem;
            }

            // Generar PDF y guardarlo en disco
            const pdfBuffer = await RemisionService.generarPdf(remision.id_remision);
            const rutaPdf = guardarRemisionPdf(remision.id_remision, pdfBuffer);

            data = {
                cod_interno_pedido: `REM-${remision.folio_remision}`,
                tipo_documento: 'REMISION',
                id_impresora,
                payload: {
                    tipo: 'pdf',
                    ruta_archivo: rutaPdf,   // ruta local — remisiones se imprimen desde el mismo servidor
                },
            };
        }

        if (tipo_documento === 'ETIQUETA_TARIMA') {
            const { art, lote, lineas: lineasRaw, usuario } = extraBody ?? {};

            if (!art || !lineasRaw) throw new Error('Faltan datos: art y lineas son requeridos');

            const lineas: DatosEtiquetaTarima['lineas'] = Array.isArray(lineasRaw)
                ? lineasRaw
                : Object.values(lineasRaw);

            // Ubicación del artículo en anaquel: su ubicación por defecto (estantería antes que tarima)
            let ubicacion_anaquel: string | null = null;
            // La web manda solo nombre y código de barras: si no viene el id del artículo, se busca por código de barras
            if (!art.id_artic && String(art.cod_barr_artic ?? '').trim()) {
                const [a] = await dbLocal.query<any>(
                    `SELECT id_artic FROM articulo WHERE TRIM(cod_barr_artic) = :cod LIMIT 1`,
                    { replacements: { cod: String(art.cod_barr_artic).trim() }, type: QueryTypes.SELECT });
                if (a) art.id_artic = a.id_artic;
            }
            if (art.id_artic) {
                const [ub] = await dbLocal.query<any>(`
                    SELECT u.pasillo_ub, u.anaquel_ub, u.nivel_ub, u.posicion_ub, u.tarima_ub, u.tipo_ubicacion::text AS tipo_ubicacion
                    FROM articulo_ubicacion_default aud
                    JOIN ubicacion_sucursal u ON u.id_ubicacion_sucursal = aud.id_ubicacion_default
                    WHERE aud.id_articulo = :id_artic AND aud.id_empresa_sucursal = :id_empresa
                    ORDER BY (u.tipo_ubicacion::text = 'TARIMA')
                    LIMIT 1`,
                    { replacements: { id_artic: art.id_artic, id_empresa }, type: QueryTypes.SELECT });
                if (ub) {
                    ubicacion_anaquel = ub.tipo_ubicacion === 'TARIMA'
                        ? `Tarima ${String(ub.tarima_ub ?? '').trim()}`
                        : [ub.pasillo_ub, ub.anaquel_ub, ub.nivel_ub, ub.posicion_ub]
                            .map((p: any) => String(p ?? '').trim()).filter(Boolean).join('-') || null;
                }
            }

            const datos: DatosEtiquetaTarima = { art, lote: lote ?? {}, lineas, usuario, ubicacion_anaquel };
            const rutaPdf = await generarPdfEtiquetasTarima(datos);

            data = {
                cod_interno_pedido: `ETQ-${Date.now()}`,
                tipo_documento: 'ETIQUETA_TARIMA',
                id_impresora,
                max_intentos: 1,
                payload: {
                    tipo: 'pdf',
                    ruta_archivo: toAgentPath(rutaPdf),
                },
            };
        }

        // console.log(data);
        const trabajo = await TrabajoImpresionRepository.create(data);

        // Remisión al terminar el pedido: 2 copias (igual que la factura al timbrar). Cada copia es un trabajo
        // independiente. Las reimpresiones manuales no mandan `copias` y salen de una sola.
        if (tipo_documento === 'REMISION') {
            const copias = Math.min(Math.max(Number(extraBody?.copias) || 1, 1), 3);
            for (let copia = 2; copia <= copias; copia++) {
                try {
                    await TrabajoImpresionRepository.create({ ...data, referencia_codigo: `COPIA-${copia}` });
                } catch (e: any) {
                    console.warn(`[Impresion] No se pudo crear la copia ${copia} de ${data.cod_interno_pedido}: ${e.message}`);
                }
            }
        }
        return trabajo;
    },




};
