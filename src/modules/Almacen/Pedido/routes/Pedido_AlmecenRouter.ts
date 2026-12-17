import { Router } from 'express';
import { Pedido_AlmacenController } from '../controllers/Pedido_AlmacenController';
import { authMiddleware } from '../../../../middleware/auth';

const router = Router();

router.get('/dia/agente', Pedido_AlmacenController.getAllPorDiaAgente)
router.get('/enCaptura', Pedido_AlmacenController.pedidosEnCaptura);
router.get('/enCotizacion', Pedido_AlmacenController.pedidosEnCotizacion);
router.get('/surtir', Pedido_AlmacenController.porSurtir);
router.put('/actualizar_detalles', Pedido_AlmacenController.actualizarDetalles)
router.put('/finalizar_pedido', Pedido_AlmacenController.finalizarCaptura)
router.put('/cambiar-cotizacion', Pedido_AlmacenController.cambiarACotizacion)
router.put('/cambiar-captura', Pedido_AlmacenController.cambiarACaptura)
router.put('/cancelar-cotizacion', Pedido_AlmacenController.cancelarCotizacion)
router.post('/verificar-credito', Pedido_AlmacenController.verificarCredito)
router.post('/calcular-necesarios', Pedido_AlmacenController.calcularNecesarios)
router.get('/sucursales-reabasto', Pedido_AlmacenController.sucursalesReabasto)
router.post('/calcular-reabasto', Pedido_AlmacenController.calcularReabasto)
router.post('/calcular-sobreexistencia', Pedido_AlmacenController.calcularSobreexistencia)
router.post('/crear-reabasto', Pedido_AlmacenController.crearReabasto)
router.get('/pedidos-recomendados', Pedido_AlmacenController.getPedidosRecomendados)
router.post('/crear-pedido-recomendado', Pedido_AlmacenController.crearPedidoRecomendado)
router.post('/asignar_pedido_surtidor', Pedido_AlmacenController.asignarPedidoSurtidor)

router.get('/:id_pedido_alm/detalle_asignado', Pedido_AlmacenController.getDetallesAsignado);
//DETALLE SURTIDO 
router.patch(`/detalle_asignacion/:id/estado`, Pedido_AlmacenController.surtidoArticuloAsignado)


//CHEQUEO 
router.get('/chequeo', Pedido_AlmacenController.pedidosEnChequeo)
router.post('/asignar_pedido_chequeo/:id_pedido_alm', Pedido_AlmacenController.asignarPedidoChequeo);
router.get('/:id_pedido_alm/detalle_asignado_chequeo', Pedido_AlmacenController.getDetallesAsignadoChequeo);
router.post('/:id_pedido_alm/chequeo_articulo', Pedido_AlmacenController.checarArticulo)

// ── Importar desde PolyDB ─────────────────────────────────────────────────────
// GET  /preview-polydb/lote → todos los pendientes (para import en lote)
// GET  /preview-polydb      → primer pendiente (compatibilidad)
// POST /importar-polydb     → crea pedido_almacen + detalles (uno a la vez)
router.get('/preview-polydb/lote', Pedido_AlmacenController.previewPolyDBLote);
router.get('/preview-polydb', Pedido_AlmacenController.previewPolyDB);
router.post('/importar-polydb', Pedido_AlmacenController.importarDePolyDB);

// ── Gestión de pedidos (desktop admin) ───────────────────────────────────────
router.get('/lista-gestion', Pedido_AlmacenController.getListaGestion);
router.get('/articulos-buscar', Pedido_AlmacenController.buscarArticulosParaPedidos);
router.get('/pedidos-de-articulo', Pedido_AlmacenController.getPedidosDeArticulo);
router.get('/resumen-gestion', Pedido_AlmacenController.getResumenGestion);
router.get('/factura-pdf/:id_pedido_alm', authMiddleware, Pedido_AlmacenController.getFacturaPdfPedido);
router.get('/credito-cliente/:id_cliente', Pedido_AlmacenController.getCreditoCliente);
router.get('/analisis-juntar', Pedido_AlmacenController.getAnalisisJuntar);
router.get('/analisis-juntar/manual', Pedido_AlmacenController.getAnalisisJuntarManual);
router.post('/surtir-juntos', Pedido_AlmacenController.surtirJuntos);
router.get('/acumulables', Pedido_AlmacenController.getAcumulables);
router.post('/acumular', Pedido_AlmacenController.acumularPedidos);
router.post('/ordenar-por-horario', Pedido_AlmacenController.ordenarPorHorario);
router.get('/:id_pedido_alm/estado-surtido', Pedido_AlmacenController.getEstadoSurtido);
router.get('/:id_pedido_alm/hoja-surtido', Pedido_AlmacenController.getHojaSurtido);
router.patch('/:id_pedido_alm/iniciar-surtido', Pedido_AlmacenController.iniciarSurtido);
router.post('/:id_pedido_alm/asignar-surtidor-cod', Pedido_AlmacenController.asignarSurtidorPorCodigo);
router.post('/:id_pedido_alm/finalizar-surtido-papel', Pedido_AlmacenController.finalizarSurtidoPapel);

// 1. RUTAS ESPECÍFICAS PRIMERO
router.post('/:id_pedido_alm/reimprimir-traspaso', Pedido_AlmacenController.reimprimirTraspaso);
router.get('/:id_pedido_alm/lotes-disponibles/:id_detalle', Pedido_AlmacenController.getLotesDisponiblesDetalle);
router.post('/:id_pedido_alm/negar-diferencias-chequeo', Pedido_AlmacenController.negarDiferenciasChequeo);
router.patch('/lote/:id_detalle_pedido_almacen_lote/cambiar', Pedido_AlmacenController.cambiarLoteDetalle);
router.patch('/lote/:id_detalle_pedido_almacen_lote/cantidad', Pedido_AlmacenController.cambiarCantidadLoteDetalle);
router.post('/detalle/:id_detalle_pedido_almacen/reiniciar-chequeo', Pedido_AlmacenController.reiniciarChequeoDetalle);
router.post('/detalle/:id_detalle_pedido_almacen/asignar-lote', Pedido_AlmacenController.asignarLoteFaltante);
router.patch('/lote/:id_detalle_pedido_almacen_lote/lote-factura', Pedido_AlmacenController.fijarLoteFactura);
router.get('/:id_pedido_alm/cambios-precio-chequeo', Pedido_AlmacenController.getCambiosPrecioChequeo);
router.patch('/:id_pedido_alm/cambiar-status', Pedido_AlmacenController.cambiarStatus);
router.get('/:id_pedido_alm/analisis-credito', Pedido_AlmacenController.getAnalisisCredito);
router.post('/:id_pedido_alm/autorizar-cotizacion', Pedido_AlmacenController.autorizarCotizacion);
router.get('/:id_pedido_alm/previsualizar-lista-precio', Pedido_AlmacenController.previsualizarListaPrecio);
router.patch('/:id_pedido_alm/aplicar-lista-precio', Pedido_AlmacenController.aplicarListaPrecio);
router.patch('/:id_pedido_alm/cambiar-cliente', Pedido_AlmacenController.cambiarCliente);
router.patch('/:id_pedido_alm/detalle/:id_detalle/precio', Pedido_AlmacenController.cambiarPrecioDetalle);
router.get('/cliente/:id_cliente_alm/historial-pagos', Pedido_AlmacenController.getHistorialPagosCliente);
router.post('/:id_pedido_alm/entregar-vale', Pedido_AlmacenController.entregarVale);
router.patch('/:id_pedido_alm/facturar-sin-surtido', Pedido_AlmacenController.facturarSinSurtido);
router.patch('/:id/fecha-entrega', Pedido_AlmacenController.actualizarFechaEntrega);
router.post('/:id/detalle', Pedido_AlmacenController.agregarDetalle);
router.delete('/:id/detalle/:id_detalle', Pedido_AlmacenController.eliminarDetalle);
router.get('/historial', Pedido_AlmacenController.getHistorialPorFecha);
router.get('/cod/:cod', Pedido_AlmacenController.getByCodInterno);
router.get('/:id_pedido/detalles', Pedido_AlmacenController.getDetalles);
router.get('/:id_pedido_alm/resumen-completo', Pedido_AlmacenController.getResumenCompleto);

// 2. RUTA GENÉRICA AL FINAL
router.get('/:id', Pedido_AlmacenController.getByID);

// POST / PUT
router.post('/', Pedido_AlmacenController.create);
//router.put('/:id', Pedido_AlmacenController.update);

export default router;
