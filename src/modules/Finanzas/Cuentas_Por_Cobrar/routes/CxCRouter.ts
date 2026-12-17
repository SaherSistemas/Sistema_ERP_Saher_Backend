import { Router } from 'express';
import { CxCController } from '../controllers/CxCController';
import { authMiddleware } from '../../../../middleware/auth';

const router = Router();

// ─── DASHBOARD / RESUMEN ──────────────────────────────────────────────────────
// GET /api/cxc/resumen
router.get('/resumen', CxCController.getResumenGeneral);
// GET /api/cxc/dashboard/cobros-diarios?fecha_inicio=&fecha_fin=
router.get('/dashboard/cobros-diarios', CxCController.getCobrosDiarios);

// ─── CLIENTES CON SALDO + PAGO POR RECIBO ────────────────────────────────────
// GET  /api/cxc/clientes-deudores
//   → todos los clientes con CxC pendientes y sus facturas (para el formulario de pago)
// POST /api/cxc/cliente/:id_cliente_alm/pago
//   → registrar un recibo de pago con abonos a múltiples CxC del cliente
router.get('/clientes-deudores', authMiddleware, CxCController.getClientesDeudores);
// GET /api/cxc/mi-folio-recibo → si al agente se le asigna siempre el folio automático (no escribe el número a mano)
router.get('/mi-folio-recibo', authMiddleware, CxCController.getMiFolioRecibo);
router.post('/cliente/:id_cliente_alm/pago', CxCController.capturarPagoCliente);

// ─── RECIBOS DESDE UNA SELECCIÓN DE CxC (pantalla del ERP) ───────────────────
// POST /api/cxc/recibos-seleccion/previa → cuentas frescas + cuánto se puede abonar
// POST /api/cxc/recibos-seleccion        → un recibo por cliente, quedan en CAP (por aplicar)
router.post('/recibos-seleccion/previa', authMiddleware, CxCController.previaReciboSeleccion);
router.post('/recibos-seleccion', authMiddleware, CxCController.capturarRecibosSeleccion);

// ─── ANTIGÜEDAD DE SALDOS ────────────────────────────────────────────────────
// GET /api/cxc/antiguedad-saldos                     → todos los clientes
// GET /api/cxc/antiguedad-saldos/:id_cliente_alm     → un cliente
router.get('/antiguedad-saldos', CxCController.getAntiguedadSaldos);
router.get('/antiguedad-saldos/:id_cliente_alm', CxCController.getAntiguedadByCliente);

// ─── COMENTARIOS DE SEGUIMIENTO DE UNA CxC ───────────────────────────────────
// GET  /api/cxc/comentarios/:id_cxc
// POST /api/cxc/comentarios/:id_cxc   body: { texto }
router.get('/comentarios/:id_cxc', authMiddleware, CxCController.getComentarios);
router.post('/comentarios/:id_cxc', authMiddleware, CxCController.agregarComentario);

// ─── PDF DE LA FACTURA/REMISIÓN DE UNA CxC ───────────────────────────────────
// GET /api/cxc/documento-pdf/:id_cxc
router.get('/documento-pdf/:id_cxc', authMiddleware, CxCController.getDocumentoPDF);

// ─── ESTADO DE CUENTA ────────────────────────────────────────────────────────
// GET /api/cxc/estado-cuenta/:id_cliente_alm
// Query params opcionales: ?fecha_inicio=YYYY-MM-DD&fecha_fin=YYYY-MM-DD
router.get('/estado-cuenta/:id_cliente_alm', CxCController.getEstadoCuenta);

// ─── CONSULTAS (sin parámetro wildcard) ───────────────────────────────────────
router.get('/', CxCController.getAll);
router.get('/vencidas', CxCController.getVencidas);
router.get('/cliente/:id_cliente_alm', CxCController.getByCliente);
router.get('/cliente/:id_cliente_alm/deuda', authMiddleware, CxCController.getDeudaCliente);

// ─── PAGOS ────────────────────────────────────────────────────────────────────
router.get('/pagos/pendientes', CxCController.getPagosParaAplicar);
router.get('/pagos/aplicados', CxCController.getPagosAplicados);
router.get('/pagos/por-rango', CxCController.getPagosPorRango);
router.get('/pagos/historial/:id_cxc', CxCController.getHistorialCxC);
router.get('/pagos/mis-recibos', authMiddleware, CxCController.getMisRecibos);
router.post('/:id_cxc/pago', CxCController.capturarPago);
router.patch('/pago/:id_pago_cxc/aplicar', CxCController.aplicarPago);
router.patch('/recibo/:numero_recibo/aplicar', authMiddleware, CxCController.aplicarRecibo);
router.patch('/pago/:id_pago_cxc/editar', CxCController.editarPago);
router.patch('/pago/:id_pago_cxc/cancelar', CxCController.cancelarPago);
router.patch('/recibo/:numero_recibo/cancelar', authMiddleware, CxCController.cancelarRecibo);
router.patch('/recibo/:numero_recibo/deshacer', authMiddleware, CxCController.cancelarReciboAplicado);

// ─── TIMBRADO ─────────────────────────────────────────────────────────────────
router.get('/cfdi-por-timbrar', CxCController.getCFDIPorTimbrar);
router.get('/pagos/sin-cfdi', CxCController.getPagosAplicadosSinCFDI);
router.post('/timbrar-pagos', CxCController.timbrarPagosPendientes);
router.post('/pago/:id_pago_cxc/timbrar-manual', CxCController.timbrarManual);
router.post('/pago-cfdi/:id_pago_cfdi/regenerar-txt', CxCController.regenerarTxtPagoCFDI);

// ─── RECIBO DE COBRANZA PDF ───────────────────────────────────────────────────
// GET /api/cxc/recibo/:numero_recibo/pdf
router.get('/recibo/:numero_recibo/pdf', authMiddleware, CxCController.getReciboPDF);

// ─── JOBS ─────────────────────────────────────────────────────────────────────
router.patch('/marcar-vencidas', CxCController.marcarVencidas);

// ─── SALDO HISTÓRICO ─────────────────────────────────────────────────────────
// GET /api/finanzas/cxc/saldo-historico/:id_cliente_alm?fecha_corte=YYYY-MM-DD
router.get('/saldo-historico/:id_cliente_alm', CxCController.getSaldoHistorico);
// GET /api/finanzas/cxc/reporte-saldos?fecha_corte=YYYY-MM-DD&formato=pdf|xlsx
router.get('/reporte-saldos', CxCController.reporteSaldosClientes);

// ─── WILDCARD (debe ir al final para no capturar rutas nombradas) ─────────────
router.get('/:id_cxc', CxCController.getById);

export default router;
