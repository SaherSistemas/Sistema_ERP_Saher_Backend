import fs from 'fs';
import type { Request, Response } from 'express';
import Cuenta_Por_Cobrar from '../model/Cuenta_Por_Cobrar.model';
import Comentario_CxC from '../model/Comentario_CxC.model';
import Empleado from '../../../RRHH/model/Empleado';
import { RemisionService } from '../../Remisiones/services/Remision.service';
import { FacturacionService } from '../../../Facturas/services/Facturacion.service';
import { CxCService } from '../services/CxC.service';
import { CxCRepository } from '../repositories/CxC.repository';
import { Pago_CxCRepository } from '../repositories/Pago_CxC.repository';
import { AuthedRequest } from '../../../../middleware/auth';
import { generarPDFSaldos, generarXLSXSaldos } from '../../helpers/reporte_saldos.helper';
import Facturas from '../../../Facturas/model/Facturas.model';
import FacturaPagoCFDI from '../../../Facturas/model/Factura_Pago_CFDI.model';

export class CxCController {

    // ─── CLIENTES CON SALDO PENDIENTE + SUS CxC ───────────────────────────────
    // Devuelve todos los clientes que tienen CxC en PEN/PAR/VEN,
    // con el listado de facturas/remisiones pendientes listo para el formulario de pago.

    static getClientesDeudores = async (req: AuthedRequest, res: Response) => {
        try {
            const id_empleado = req.user!.id_referencia_persona;
            const clientes = await CxCService.getClientesDeudores(id_empleado);
            res.status(200).json({ clientes });
        } catch (error: any) {
            console.error(error);
            const status = /no se encontró un agente/i.test(error.message) ? 404 : 500;
            res.status(status).json({ message: error.message ?? 'Error al obtener clientes con saldo pendiente.' });
        }
    };

    // ─── REGISTRAR PAGO DE RECIBO (multi-CxC) ────────────────────────────────
    // Un solo recibo físico puede abonar a varias facturas del mismo cliente.
    // Body: { numero_recibo, fecha_deposito, id_metodo_pago, id_forma_pago,
    //         referencia_pago?, id_empleado_captura, notas?,
    //         abonos: [{ id_cxc, monto_abono }] }

    // GET /mi-folio-recibo → { folio_automatico, prefijo } del agente que está capturando
    static getMiFolioRecibo = async (req: AuthedRequest, res: Response) => {
        try {
            res.json(await CxCService.getConfigFolioRecibo(req.user?.id_referencia_persona));
        } catch (error: any) {
            res.status(500).json({ message: error.message ?? 'Error al consultar el folio del recibo.' });
        }
    };

    static capturarPagoCliente = async (req: Request, res: Response) => {
        try {
            const { id_cliente_alm } = req.params;
            // La app manda el banco como id_banco_transferencia (nombre anterior); se acepta también id_banco
            const id_banco = (req.body?.id_banco ?? req.body?.id_banco_transferencia ?? null) || null;
            if (req.body?.id_forma_pago === '02' && !id_banco) {
                res.status(400).json({ message: 'Selecciona el banco del cheque.' });
                return;
            }
            const resultado = await CxCService.capturarPagoCliente({ ...req.body, id_banco, id_cliente_alm });
            res.status(201).json(resultado);
        } catch (error: any) {
            console.error(error);
            const status = /no encontrada|no pertenece|pagada|cancelada|excede|mayor a 0|al menos un/i.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al registrar el pago.' });
        }
    };

    // ─── RECIBOS DESDE UNA SELECCIÓN DE CxC (ERP) ─────────────────────────────
    // POST /recibos-seleccion/previa   Body: { ids_cxc: string[] }
    //   → datos frescos de cada cuenta y cuánto se puede abonar (saldo − en revisión)
    static previaReciboSeleccion = async (req: AuthedRequest, res: Response) => {
        try {
            const ids: string[] = Array.isArray(req.body?.ids_cxc) ? req.body.ids_cxc : [];
            if (!ids.length) { res.status(400).json({ message: 'Selecciona al menos una cuenta.' }); return; }
            const cuentas = await CxCService.getCuentasParaRecibo(ids);
            res.status(200).json({ cuentas });
        } catch (error: any) {
            console.error('[previaReciboSeleccion]', error);
            res.status(500).json({ message: error.message ?? 'Error al preparar el recibo.' });
        }
    };

    // POST /recibos-seleccion
    // Body: { fecha_deposito, id_metodo_pago?, id_forma_pago, referencia_pago?, notas?,
    //         numero_recibo_custom?, abonos: [{ id_cxc, monto_abono }] }
    // Crea un recibo por cliente (todos o ninguno); quedan pendientes de aplicar.
    static capturarRecibosSeleccion = async (req: AuthedRequest, res: Response) => {
        try {
            const id_empleado_captura = req.user?.id_referencia_persona;
            if (!id_empleado_captura) { res.status(401).json({ message: 'No se pudo identificar al usuario.' }); return; }
            const resultado = await CxCService.capturarRecibosPorSeleccion({
                ...req.body,
                id_metodo_pago: req.body?.id_metodo_pago || 'PUE',
                id_empleado_captura,
            });
            res.status(201).json(resultado);
        } catch (error: any) {
            console.error('[capturarRecibosSeleccion]', error);
            const status = /No se pudo generar|obligatori|Selecciona el banco|al menos un|repetidas|solo se puede usar|no encontrada|mayor a 0|excede/i.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al generar el recibo.' });
        }
    };

    // ─── CONSULTAS ────────────────────────────────────────────────────────────

    static getAll = async (req: Request, res: Response) => {
        try {
            const { estatus, fecha_inicio, fecha_fin, cliente, id_cliente_alm, agente, page, limit } = req.query as Record<string, string>;
            const resultado = await CxCService.getAll({ estatus, fecha_inicio, fecha_fin, cliente, id_cliente_alm, agente, page: Number(page ?? 1), limit: Number(limit ?? 50) });
            res.status(200).json(resultado);
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener las cuentas por cobrar.' });
        }
    };

    static getDeudaCliente = async (req: Request, res: Response) => {
        try {
            res.status(200).json(await CxCService.getDeudaCliente(req.params.id_cliente_alm));
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener la deuda del cliente.' });
        }
    };

    static getByCliente = async (req: Request, res: Response) => {
        try {
            const { id_cliente_alm } = req.params;
            const cuentas = await CxCService.getByCliente(id_cliente_alm);
            res.status(200).json({ cuentas });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener el estado de cuenta del cliente.' });
        }
    };

    static getVencidas = async (req: Request, res: Response) => {
        try {
            const cuentas = await CxCService.getVencidas();
            res.status(200).json({ cuentas });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener la cartera vencida.' });
        }
    };

    static getById = async (req: Request, res: Response) => {
        try {
            const { id_cxc } = req.params;
            const resultado = await CxCService.getById(id_cxc);
            res.status(200).json(resultado);
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener la cuenta por cobrar.' });
        }
    };

    // ─── PASO 1 — CAPTURAR PAGO ───────────────────────────────────────────────
    //  Cualquier empleado registra el pago → estatus CAP, no toca el saldo

    static capturarPago = async (req: Request, res: Response) => {
        try {
            const { id_cxc } = req.params;
            const pago = await CxCService.capturarPago({ ...req.body, id_cxc });
            res.status(201).json({
                message: 'Pago capturado. Pendiente de aplicar por el encargado.',
                pago,
            });
        } catch (error: any) {
            console.error(error);
            const status = /no encontrada|pagada|cancelada|excede/.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al capturar el pago.' });
        }
    };

    // ─── PASO 2 — APLICAR PAGO ────────────────────────────────────────────────
    //  El encargado aprueba → actualiza CxC + crea Factura_Pago_CFDI en PEN
    //  (sin timbrar aún — usar /timbrar-pagos para el timbrado en lote)

    static aplicarPago = async (req: Request, res: Response) => {
        try {
            const { id_pago_cxc } = req.params;
            const { id_empleado_aplica } = req.body;
            const resultado = await CxCService.aplicarPago({ id_pago_cxc, id_empleado_aplica });
            res.status(200).json(resultado);
        } catch (error: any) {
            console.error(error);
            const status = /no encontrado|ya fue aplicado|cancelado|no está timbrada|no están timbradas/.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al aplicar el pago.' });
        }
    };

    static aplicarRecibo = async (req: AuthedRequest, res: Response) => {
        try {
            const { numero_recibo } = req.params;
            const id_empleado_aplica = req.user?.id_referencia_persona ?? null;
            const resultado = await CxCService.aplicarRecibo(numero_recibo, id_empleado_aplica);
            res.status(200).json(resultado);
        } catch (error: any) {
            console.error(error);
            const status = /no encontrado|ya fueron aplicados|no está timbrada|no están timbradas/.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al aplicar el recibo.' });
        }
    };

    // ─── PAGOS PENDIENTES DE APLICAR ─────────────────────────────────────────
    //  Vista del encargado de pagos: todos los pagos en estatus CAP

    static getPagosParaAplicar = async (req: Request, res: Response) => {
        try {
            const pagos = await CxCService.getPagosParaAplicar();
            res.status(200).json({ pagos });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener los pagos pendientes.' });
        }
    };

    // ─── CFDI POR TIMBRAR ─────────────────────────────────────────────────────
    //  Lista los FacturaPagoCFDI en estatus PEN o ERR (listos para timbrar)

    static getCFDIPorTimbrar = async (req: Request, res: Response) => {
        try {
            const cfdis = await CxCService.getCFDIPorTimbrar();
            res.status(200).json({ cfdis });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener los CFDI pendientes de timbrar.' });
        }
    };

    // ─── MIS RECIBOS (web agente) ─────────────────────────────────────────────
    //  Devuelve los pagos registrados por el empleado autenticado

    static getMisRecibos = async (req: AuthedRequest, res: Response) => {
        try {
            const id_empleado = req.user!.id_referencia_persona;
            const pagos = await CxCService.getMisRecibos(id_empleado);
            res.status(200).json({ pagos });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener los recibos.' });
        }
    };

    // ─── PAGOS APLICADOS (comisiones) ─────────────────────────────────────────
    // GET /api/cxc/pagos/aplicados
    //   ?fecha_inicio=YYYY-MM-DD&fecha_fin=YYYY-MM-DD  (opcionales)
    // Devuelve todos los APL con fecha_vencimiento de la CxC incluida para que
    // el frontend pueda calcular comisiones por agente en tiempo real.

    static getPagosAplicados = async (req: Request, res: Response) => {
        try {
            const { fecha_inicio, fecha_fin } = req.query as { fecha_inicio?: string; fecha_fin?: string };
            const pagos = await CxCService.getPagosAplicados({ fecha_inicio, fecha_fin });
            res.status(200).json({ pagos });
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error.message ?? 'Error al obtener los pagos aplicados.' });
        }
    };

    // GET /finanzas/cxc/pagos/por-rango?fecha_inicio=&fecha_fin=
    // Todos los recibos del rango, sin importar estatus (por aplicar, aplicado o cancelado)
    static getPagosPorRango = async (req: Request, res: Response) => {
        try {
            const { fecha_inicio, fecha_fin } = req.query as { fecha_inicio?: string; fecha_fin?: string };
            if (!fecha_inicio && !fecha_fin) {
                res.status(400).json({ message: 'Indica al menos una fecha (desde o hasta).' });
                return;
            }
            const pagos = await CxCService.getPagosPorRango({ fecha_inicio, fecha_fin });
            res.status(200).json({ pagos });
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error.message ?? 'Error al obtener los recibos del rango.' });
        }
    };

    // ─── PAGOS APL SIN CFDI ───────────────────────────────────────────────────
    static getPagosAplicadosSinCFDI = async (req: Request, res: Response) => {
        try {
            const pagos = await CxCService.getPagosAplicadosSinCFDI();
            res.status(200).json({ pagos });
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error.message ?? 'Error al obtener pagos sin CFDI.' });
        }
    };

    // ─── TIMBRAR MANUAL ───────────────────────────────────────────────────────
    static timbrarManual = async (req: Request, res: Response) => {
        try {
            const { id_pago_cxc } = req.params;
            const { uuid_sat } = req.body;
            const resultado = await CxCService.timbrarManual(id_pago_cxc, uuid_sat);
            res.status(resultado.timbrado?.ok ? 200 : 207).json(resultado);
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error.message ?? 'Error al timbrar el pago.' });
        }
    };

    // ─── TIMBRAR PAGOS EN LOTE ────────────────────────────────────────────────
    //  Toma TODOS los Factura_Pago_CFDI en PEN y los timbra con Facturapi.
    //  Devuelve resumen: cuántos se timbraron, cuántos fallaron y el detalle.

    static timbrarPagosPendientes = async (req: Request, res: Response) => {
        try {
            const resultado = await CxCService.timbrarPagosPendientes();
            const httpStatus = resultado.ok ? 200 : 207; // 207 Multi-Status si hubo errores parciales
            res.status(httpStatus).json(resultado);
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error.message ?? 'Error al timbrar los pagos.' });
        }
    };

    // ─── MARCAR VENCIDAS (job manual o automático) ────────────────────────────

    static marcarVencidas = async (req: Request, res: Response) => {
        try {
            await CxCService.marcarVencidas();
            res.status(200).json({ message: 'Cuentas vencidas actualizadas.' });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al marcar cuentas vencidas.' });
        }
    };

    // ─── RESUMEN GENERAL (Dashboard) ─────────────────────────────────────────
    // Cartera total, vencida, vigente, pagos pendientes de aplicar y timbrar

    static getResumenGeneral = async (req: Request, res: Response) => {
        try {
            const resumen = await CxCService.getResumenGeneral();
            res.status(200).json(resumen);
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener el resumen de cartera.' });
        }
    };

    // ─── ESTADO DE CUENTA POR CLIENTE ────────────────────────────────────────
    // ?fecha_inicio=YYYY-MM-DD&fecha_fin=YYYY-MM-DD  (opcionales)

    static getEstadoCuenta = async (req: Request, res: Response) => {
        try {
            const { id_cliente_alm } = req.params;
            const { fecha_inicio, fecha_fin } = req.query as { fecha_inicio?: string; fecha_fin?: string };
            const resultado = await CxCService.getEstadoCuenta(id_cliente_alm, { fecha_inicio, fecha_fin });
            res.status(200).json(resultado);
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error?.message ?? 'Error al obtener el estado de cuenta.' });
        }
    };

    // ─── ANTIGÜEDAD DE SALDOS GLOBAL ─────────────────────────────────────────

    static getAntiguedadSaldos = async (req: Request, res: Response) => {
        try {
            const resultado = await CxCService.getAntiguedadSaldos();
            res.status(200).json(resultado);
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener la antigüedad de saldos.' });
        }
    };

    // ─── ANTIGÜEDAD DE SALDOS POR CLIENTE ────────────────────────────────────

    static getAntiguedadByCliente = async (req: Request, res: Response) => {
        try {
            const { id_cliente_alm } = req.params;
            const resultado = await CxCService.getAntiguedadSaldos(id_cliente_alm);
            res.status(200).json(resultado);
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener la antigüedad de saldos del cliente.' });
        }
    };

    // ─── HISTORIAL DE PAGOS DE UNA CxC ───────────────────────────────────────
    // Incluye datos del CFDI de pago (uuid, PDF, estatus timbrado)

    static getHistorialCxC = async (req: Request, res: Response) => {
        try {
            const { id_cxc } = req.params;
            const resultado = await CxCService.getHistorialCxC(id_cxc);
            res.status(200).json(resultado);
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error?.message ?? 'Error al obtener el historial.' });
        }
    };

    // ─── EDITAR PAGO CAP ─────────────────────────────────────────────────────
    // Permite modificar monto, fecha, forma/método de pago, referencia y notas
    // mientras el pago no haya sido aplicado (estatus CAP)

    static editarPago = async (req: Request, res: Response) => {
        try {
            const { id_pago_cxc } = req.params;
            const resultado = await CxCService.editarPago(id_pago_cxc, req.body);
            res.status(200).json({ message: 'Pago actualizado correctamente.', pago: resultado });
        } catch (error: any) {
            console.error(error);
            const status = /no encontrado|no está en estatus CAP|excede|mayor a 0/.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al editar el pago.' });
        }
    };

    // ─── RECIBO DE COBRANZA PDF ───────────────────────────────────────────────
    // GET /api/cxc/recibo/:numero_recibo/pdf
    // Devuelve el PDF del recibo como stream inline (application/pdf).

    static getReciboPDF = async (req: Request, res: Response) => {
        try {
            const { numero_recibo } = req.params;
            const regenerar = ['1', 'true', 'si'].includes(String(req.query.regenerar ?? '').toLowerCase());
            // Si el PDF ya está en la carpeta de recibos se abre ese; si no, se genera, se guarda ahí y se abre
            const { buffer, desde_carpeta } = await CxCService.obtenerOGenerarReciboPDF(numero_recibo, regenerar);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `inline; filename="recibo-${numero_recibo}.pdf"`);
            res.setHeader('Content-Length', buffer.length);
            res.setHeader('X-Recibo-Origen', desde_carpeta ? 'carpeta' : 'generado');
            res.setHeader('Access-Control-Expose-Headers', 'X-Recibo-Origen');
            res.send(buffer);
        } catch (error: any) {
            console.error(error);
            const status = /no encontrado/i.test(error.message) ? 404 : 500;
            res.status(status).json({ message: error.message ?? 'Error al generar el recibo PDF.' });
        }
    };

    // ─── COMENTARIOS DE UNA CxC ───────────────────────────────────────────────
    // GET  /api/cxc/comentarios/:id_cxc  → más recientes primero
    // POST /api/cxc/comentarios/:id_cxc  body: { texto }
    static getComentarios = async (req: Request, res: Response) => {
        try {
            const comentarios = await Comentario_CxC.findAll({
                where: { id_cxc: req.params.id_cxc },
                order: [['createdAt', 'DESC']],
                attributes: ['id_comentario_cxc', 'nombre_autor', 'texto', 'createdAt'],
            });
            res.status(200).json({ comentarios });
        } catch (error: any) {
            console.error('[getComentarios]', error);
            res.status(500).json({ message: error?.message ?? 'Error al obtener los comentarios.' });
        }
    };

    static agregarComentario = async (req: AuthedRequest, res: Response) => {
        try {
            const { id_cxc } = req.params;
            const texto = String(req.body?.texto ?? '').trim();
            if (!texto) { res.status(400).json({ message: 'Escribe el comentario.' }); return; }
            if (texto.length > 1000) { res.status(400).json({ message: 'El comentario no puede pasar de 1000 caracteres.' }); return; }

            const cxc = await Cuenta_Por_Cobrar.findByPk(id_cxc, { attributes: ['id_cxc'] });
            if (!cxc) { res.status(404).json({ message: 'Cuenta por cobrar no encontrada.' }); return; }

            const id_empleado = req.user?.id_referencia_persona ?? null;
            const empleado = id_empleado
                ? await Empleado.findByPk(id_empleado, { attributes: ['nombre_empleado', 'ap_pat_empleado'] })
                : null;
            const nombre_autor = empleado
                ? `${empleado.nombre_empleado} ${empleado.ap_pat_empleado}`.trim()
                : (req.user?.username ?? 'Usuario');

            const comentario = await Comentario_CxC.create({ id_cxc, id_empleado, nombre_autor, texto });
            res.status(201).json({
                comentario: {
                    id_comentario_cxc: comentario.id_comentario_cxc,
                    nombre_autor: comentario.nombre_autor,
                    texto: comentario.texto,
                    createdAt: (comentario as any).createdAt,
                },
            });
        } catch (error: any) {
            console.error('[agregarComentario]', error);
            res.status(500).json({ message: error?.message ?? 'Error al guardar el comentario.' });
        }
    };

    // ─── PDF DE LA FACTURA (o remisión) DE UNA CxC ────────────────────────────
    // GET /api/cxc/documento-pdf/:id_cxc
    static getDocumentoPDF = async (req: Request, res: Response) => {
        try {
            const { id_cxc } = req.params;
            const cxc = await Cuenta_Por_Cobrar.findByPk(id_cxc, { attributes: ['id_cxc', 'id_factura', 'id_remision'] });
            if (!cxc) { res.status(404).json({ message: 'Cuenta por cobrar no encontrada.' }); return; }

            if (cxc.id_factura) {
                const factura = await Facturas.findByPk(cxc.id_factura);
                if (!factura) { res.status(404).json({ message: 'Factura no encontrada.' }); return; }
                const nombre = `factura-${factura.folio_factura}.pdf`;

                // 1) PDF ya generado al timbrar
                if (factura.pdf_url && fs.existsSync(factura.pdf_url)) {
                    res.setHeader('Content-Type', 'application/pdf');
                    res.setHeader('Content-Disposition', `inline; filename="${nombre}"`);
                    fs.createReadStream(factura.pdf_url).pipe(res);
                    return;
                }
                // 2) Si no está en disco pero sí el XML timbrado, se regenera desde el XML
                if (factura.xml_url && fs.existsSync(factura.xml_url)) {
                    const { buffer } = await FacturacionService.generarPdfDetalleSAT(cxc.id_factura);
                    res.setHeader('Content-Type', 'application/pdf');
                    res.setHeader('Content-Disposition', `inline; filename="${nombre}"`);
                    res.setHeader('Content-Length', buffer.length);
                    res.send(buffer);
                    return;
                }
                res.status(404).json({ message: 'Esta factura todavía no tiene PDF generado.' });
                return;
            }

            if (cxc.id_remision) {
                const buffer = await RemisionService.generarPdf(cxc.id_remision);
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', `inline; filename="remision-${cxc.id_remision}.pdf"`);
                res.setHeader('Content-Length', buffer.length);
                res.send(buffer);
                return;
            }

            res.status(404).json({ message: 'Esta cuenta no tiene factura ni remisión asociada.' });
        } catch (error: any) {
            console.error('[getDocumentoPDF]', error);
            res.status(500).json({ message: error?.message ?? 'Error al obtener el PDF.' });
        }
    };

    // ─── CANCELAR PAGO ────────────────────────────────────────────────────────
    // Solo aplica a pagos en estatus CAP (no aplicados aún)

    static cancelarPago = async (req: Request, res: Response) => {
        try {
            const { id_pago_cxc } = req.params;
            const pago = await CxCService.cancelarPago(id_pago_cxc);
            res.status(200).json({ message: 'Pago cancelado correctamente.', pago });
        } catch (error: any) {
            console.error(error);
            const status = /no encontrado|ya aplicado|ya cancelado/.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error?.message ?? 'Error al cancelar el pago.' });
        }
    };

    static cancelarRecibo = async (req: Request, res: Response) => {
        try {
            const { numero_recibo } = req.params;
            const resultado = await CxCService.cancelarRecibo(numero_recibo);
            res.status(200).json({ message: 'Recibo cancelado correctamente.', ...resultado });
        } catch (error: any) {
            console.error(error);
            const status = /no se encontraron|ya fueron aplicados/.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error?.message ?? 'Error al cancelar el recibo.' });
        }
    };

    // PATCH /api/finanzas/cxc/recibo/:numero_recibo/deshacer
    // Body: { usuario_admin, password_admin } — deshace un recibo YA APLICADO: regresa la deuda a
    // cada cuenta que pagó y cancela su complemento de pago. Acción destructiva, requiere admin.
    static cancelarReciboAplicado = async (req: AuthedRequest, res: Response) => {
        try {
            const { numero_recibo } = req.params;
            const { usuario_admin, password_admin } = req.body ?? {};
            const resultado = await CxCService.cancelarReciboAplicado(numero_recibo, {
                usuario_admin, password_admin, id_empleado: req.user?.id_referencia_persona,
            });
            res.status(200).json({ message: 'Recibo deshecho correctamente.', ...resultado });
        } catch (error: any) {
            console.error(error);
            const status = /credenciales|no autorizado|no se encontraron|no tiene pagos aplicados|se requieren/i.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error?.message ?? 'Error al deshacer el recibo.' });
        }
    };

    // GET /api/finanzas/cxc/reporte-saldos?fecha_corte=YYYY-MM-DD&formato=pdf|xlsx
    static reporteSaldosClientes = async (req: Request, res: Response) => {
        try {
            const fecha_corte = (req.query.fecha_corte as string) || new Date().toISOString().slice(0, 10);
            const formato     = (req.query.formato as string) || 'pdf';

            const rows = await CxCRepository.getSaldosGlobalesClientes(fecha_corte);
            const filas = rows.map(r => ({
                nombre:        r.nombre,
                rfc:           r.rfc,
                num_facturas:  Number(r.num_facturas),
                total_saldo:   Number(r.total_saldo),
                total_vencido: Number(r.total_vencido),
                total_vigente: Number(r.total_vigente),
            }));

            if (formato === 'xlsx') {
                return generarXLSXSaldos(res, 'Saldos de Clientes', fecha_corte, filas);
            }
            return generarPDFSaldos(res, 'Saldos Deudores de Clientes al Día X', fecha_corte, filas);
        } catch (err: any) {
            console.error(err);
            res.status(500).json({ message: err.message ?? 'Error al generar reporte.' });
        }
    };

    // ─── SALDO HISTÓRICO AL DÍA X ────────────────────────────────────────────
    // GET /api/finanzas/cxc/saldo-historico/:id_cliente_alm?fecha_corte=YYYY-MM-DD

    static getSaldoHistorico = async (req: Request, res: Response) => {
        try {
            const { id_cliente_alm } = req.params;
            const fecha_corte = String(req.query.fecha_corte ?? '');

            if (!fecha_corte || !/^\d{4}-\d{2}-\d{2}$/.test(fecha_corte)) {
                res.status(400).json({ message: 'Se requiere fecha_corte en formato YYYY-MM-DD.' });
                return;
            }
            if (!id_cliente_alm) {
                res.status(400).json({ message: 'Se requiere id_cliente_alm.' });
                return;
            }

            const resultado = await CxCService.getSaldoHistorico(id_cliente_alm, fecha_corte);
            res.status(200).json(resultado);
        } catch (error: any) {
            console.error(error);
            res.status(500).json({ message: error?.message ?? 'Error al calcular saldo histórico.' });
        }
    };

    // ── Dashboard ────────────────────────────────────────────────────────────────

    static getCobrosDiarios = async (req: Request, res: Response) => {
        try {
            const { fecha_inicio, fecha_fin } = req.query as Record<string, string>;
            if (!fecha_inicio || !fecha_fin) { res.status(400).json({ message: 'fecha_inicio y fecha_fin requeridos' }); return; }
            const data = await Pago_CxCRepository.cobrosDiarios(fecha_inicio, fecha_fin);
            res.json(data);
        } catch (error: any) {
            res.status(500).json({ message: error.message });
        }
    };

    // ─── REGENERAR TXT COMPLEMENTO DE PAGO ───────────────────────────────────
    // POST /api/cxc/pago-cfdi/:id_pago_cfdi/regenerar-txt
    // Regenera el archivo TXT para retimbrado sin consumir nuevo folio.
    // Limpia uuid_cfdi_pago y regresa estatus a PEN.
    // CxCService.regenerarTxtPagoCFDI trabaja sobre la fila "P" en `facturas`
    // (para poder reconstruir recibos multi-factura completos) — aquí primero
    // se resuelve esa fila a partir del id_pago_cfdi recibido.
    static regenerarTxtPagoCFDI = async (req: Request, res: Response) => {
        try {
            const { id_pago_cfdi } = req.params;
            const { id_empresa } = req.body as { id_empresa?: string };

            const cfdi = await FacturaPagoCFDI.findByPk(id_pago_cfdi);
            if (!cfdi) { res.status(404).json({ message: 'Complemento de pago no encontrado.' }); return; }

            const facturaP = await Facturas.findOne({
                where: { tipo_cfdi: 'P', id_factura_origen: (cfdi.dataValues ?? cfdi as any).id_factura },
            });
            if (!facturaP) { res.status(404).json({ message: 'No se encontró la factura de complemento de pago (P) asociada.' }); return; }

            const resultado = await CxCService.regenerarTxtPagoCFDI(facturaP.id_factura, id_empresa);
            res.json({ ok: true, ruta: resultado.ruta });
        } catch (error: any) {
            console.error('Error regenerarTxtPagoCFDI:', error);
            res.status(500).json({ message: error.message ?? 'Error al regenerar TXT.' });
        }
    };
}
