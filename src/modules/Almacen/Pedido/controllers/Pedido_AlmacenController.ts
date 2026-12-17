import { AnalisisJuntarService } from '../services/AnalisisJuntar.service';
import { AcumularPedidosService } from '../services/AcumularPedidos.service';
import { PedidosRecomendadosService } from '../services/PedidosRecomendados.service';
import type { Request, Response } from 'express';
import fs from 'fs';
import { Op } from 'sequelize';
import Facturas from '../../../Facturas/model/Facturas.model';
import { FacturacionService } from '../../../Facturas/services/Facturacion.service';
import { Pedido_AlmacenService, _generarTraspasoCheckeado } from '../services/Pedido_Almacen.service';
import { ActualizarDetallesPedidoRequest } from '../interface/Pedido_Almacen';
import { io } from '../../../../server_ws';
import { AuthedRequest } from '../../../../middleware/auth';
import Pedido_Almacen from '../model/Pedido_Almacen';
import Detalle_Pedido_Almacen from '../model/Detalle_Pedido_Almacen';
import { Detalle_Pedido_AlmacenRepository } from '../repositories/Detalle_Pedido_Almacen.repository';
import { AgenteRepository } from '../../../Comercial/Agente_Venta/repositories/Agente.repository';
import Autorizacion_Credito from '../../../Facturas/model/Autorizacion_Credito.model';
import { Pedido_AlmacenRepository } from '../repositories/Pedido_Almacen.repository';
import { CalculoNecesariosService } from '../services/CalculoNecesarios.service';
import { ReabastoSucursalService } from '../services/ReabastoSucursal.service';


// Juntar, acumular y pedidos recomendados: solo administradores (prioridad <= 2), igual que en el resto del sistema
const soloAdmin = (req: AuthedRequest, res: Response): boolean => {
  if (req.user?.prioridad == null || Number(req.user.prioridad) > 2) {
    res.status(403).json({ message: 'Solo un administrador puede hacer esto.' });
    return false;
  }
  return true;
};

export class Pedido_AlmacenController {
  /*CHECARRR */
  static checarArticulo = async (req: AuthedRequest, res: Response) => {
    try {
      const { cod_barras, cantidad } = req.body
      const { id_pedido_alm } = req.params
      const resultado = await Pedido_AlmacenService.checarArticulo(id_pedido_alm, cod_barras, cantidad, req.user.id_referencia_persona)
      res.status(200).json(resultado)
    } catch (error) {
      const msg = error.message ?? "Error desconocido";

      if (msg.includes("no encontrado")) {
        res.status(404).json({ message: msg });
        return;
      }

      if (msg.includes("excede")) {
        res.status(422).json({ message: msg });
        return;
      }

      res.status(500).json({ message: msg });
    }
  }
  static asignarPedidoChequeo = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const resultado = await Pedido_AlmacenService.asignarPedidoChequeo(req.user.id_referencia_persona, id_pedido_alm);
      res.status(200).json(resultado);
    }
    catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al asignar pedido a chequeo.' });
    }
  }

  static getDetallesAsignadoChequeo = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const resultado = await Pedido_AlmacenService.getDetalleAsignadoChequeo(req.user.id_referencia_persona, id_pedido_alm);
      //console.log(resultado)
      res.status(200).json(resultado);
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al obtener detalles asignados a chequeo.' });
    }
  }

  static pedidosEnChequeo = async (req: AuthedRequest, res: Response) => {
    try {
      const { algunoActivoParaMiUsuario, pedidosPorChecar } = await Pedido_AlmacenService.getPedidoEnChequeo(req.user.id_referencia_persona);
      // console.log("ALGUNO ACTIVO PARA MI USUARIO:", algunoActivoParaMiUsuario);
      // console.log("PEDIDOS POR SURTIR:", pedidosPorChecar);
      res.status(200).json({ algunoActivoParaMiUsuario, pedidosPorChecar });
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al obtener detalles asignados a chequeo.' });
    }

  }
  static getCambiosPrecioChequeo = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const data = await Pedido_AlmacenService.getCambiosPrecioChequeo(id_pedido_alm);
      res.status(200).json(data);
    } catch (error: any) {
      console.log(error);
      res.status(500).json({ mensaje: error.message || 'Error al obtener cambios de precio.' });
    }
  };

  // PATCH /almacen/pedido/lote/:id_detalle_pedido_almacen_lote/cantidad  body: { cantidad }
  static cambiarCantidadLoteDetalle = async (req: AuthedRequest, res: Response) => {
    try {
      const r = await Pedido_AlmacenService.cambiarCantidadLoteDetalle(
        req.params.id_detalle_pedido_almacen_lote, Number(req.body?.cantidad), req.user?.id_empresa as string,
      );
      console.warn(`[cambiarCantidadLoteDetalle] Pedido ${r.cod_pedido}: ${r.anterior} → ${r.nueva} pz por ${req.user?.username}`);
      res.status(200).json(r);
    } catch (error: any) {
      console.error('[cambiarCantidadLoteDetalle]', error);
      res.status(400).json({ message: error?.message ?? 'No se pudo cambiar la cantidad.' });
    }
  };

  // POST /almacen/pedido/detalle/:id_detalle_pedido_almacen/reiniciar-chequeo
  static reiniciarChequeoDetalle = async (req: AuthedRequest, res: Response) => {
    try {
      const r = await Pedido_AlmacenService.reiniciarChequeoDetalle(req.params.id_detalle_pedido_almacen);
      console.warn(`[reiniciarChequeoDetalle] Pedido ${r.cod_pedido}: ${r.anterior} → 0 chequeadas por ${req.user?.username}`);
      res.status(200).json(r);
    } catch (error: any) {
      console.error('[reiniciarChequeoDetalle]', error);
      res.status(400).json({ message: error?.message ?? 'No se pudo reiniciar el chequeo.' });
    }
  };

  // POST /almacen/pedido/detalle/:id_detalle_pedido_almacen/asignar-lote  body: { id_lote, cantidad }
  static asignarLoteFaltante = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_detalle_pedido_almacen } = req.params;
      const { id_lote, cantidad, lote_factura_numero, lote_factura_fecha } = req.body ?? {};
      if (!id_lote) { res.status(400).json({ message: 'id_lote requerido' }); return; }
      const r = await Pedido_AlmacenService.asignarLoteFaltante(
        id_detalle_pedido_almacen, id_lote, Number(cantidad), req.user?.id_empresa as string,
        { numero: lote_factura_numero, fecha: lote_factura_fecha },
      );
      console.warn(`[asignarLoteFaltante] Pedido ${r.cod_pedido}: +${r.cantidad} pz del lote ${r.lote} por ${req.user?.username}`);
      res.status(200).json(r);
    } catch (error: any) {
      console.error('[asignarLoteFaltante]', error);
      res.status(400).json({ message: error?.message ?? 'No se pudo asignar el lote.' });
    }
  };

  // GET /almacen/pedido/sucursales-reabasto — sucursales para las que se puede calcular un reabasto
  static sucursalesReabasto = async (_req: AuthedRequest, res: Response) => {
    try {
      res.json(await CalculoNecesariosService.sucursales());
    } catch (error: any) {
      console.error('[sucursalesReabasto]', error);
      res.status(500).json({ message: error?.message ?? 'No se pudieron cargar las sucursales.' });
    }
  };

  // POST /almacen/pedido/calcular-reabasto  body: { ids_clientes: string[], dia_envio?: 1|3|5, nivel_servicio?: number }
  // Lo que cada sucursal debería pedir, sin partir de ningún pedido (solo calcula)
  static calcularReabasto = async (req: AuthedRequest, res: Response) => {
    try {
      const id_empresa = String(req.user?.id_empresa || '').trim();
      if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
      const b = req.body ?? {};
      const r = await CalculoNecesariosService.reabasto(id_empresa, {
        ids_clientes: Array.isArray(b.ids_clientes) ? b.ids_clientes : [],
        dia_envio: b.dia_envio === undefined || b.dia_envio === null || b.dia_envio === '' ? undefined : Number(b.dia_envio),
        nivel_servicio: b.nivel_servicio === undefined || b.nivel_servicio === null || b.nivel_servicio === '' ? undefined : Number(b.nivel_servicio),
        incluir_no_manejados: b.incluir_no_manejados === true,
      });
      res.status(200).json(r);
    } catch (error: any) {
      if (error?.status) { res.status(error.status).json({ message: error.message }); return; }
      console.error('[calcularReabasto]', error);
      res.status(500).json({ message: error?.message ?? 'No se pudo calcular el reabasto.' });
    }
  };

  // POST /almacen/pedido/calcular-sobreexistencia  body: { ids_clientes: string[], dias_limite?: number }
  // Lo que cada sucursal tiene de más (existencia que cubre más de N días de venta, o sin ventas). Solo calcula.
  static calcularSobreexistencia = async (req: AuthedRequest, res: Response) => {
    try {
      const id_empresa = String(req.user?.id_empresa || '').trim();
      if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
      const b = req.body ?? {};
      const r = await CalculoNecesariosService.sobreexistencia(id_empresa, {
        ids_clientes: Array.isArray(b.ids_clientes) ? b.ids_clientes : [],
        dias_limite: b.dias_limite === undefined || b.dias_limite === null || b.dias_limite === '' ? undefined : Number(b.dias_limite),
        incluir_no_manejados: b.incluir_no_manejados === true,
      });
      res.status(200).json(r);
    } catch (error: any) {
      if (error?.status) { res.status(error.status).json({ message: error.message }); return; }
      console.error('[calcularSobreexistencia]', error);
      res.status(500).json({ message: error?.message ?? 'No se pudo calcular la sobreexistencia.' });
    }
  };

  // POST /almacen/pedido/crear-reabasto  body: { id_cliente_alm: string, dia_envio?: 1|3|5, nivel_servicio?: number }
  // Crea un pedido nuevo EN CAPTURA con lo que la sucursal debería pedir según el reabasto (no parte de ningún pedido)
  static crearReabasto = async (req: AuthedRequest, res: Response) => {
    try {
      const id_empresa = String(req.user?.id_empresa || '').trim();
      if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
      const b = req.body ?? {};
      if (!b.id_cliente_alm) { res.status(400).json({ message: 'id_cliente_alm requerido.' }); return; }
      const r = await ReabastoSucursalService.crear(id_empresa, {
        id_cliente_alm: String(b.id_cliente_alm),
        dia_envio: b.dia_envio === undefined || b.dia_envio === null || b.dia_envio === '' ? undefined : Number(b.dia_envio),
        nivel_servicio: b.nivel_servicio === undefined || b.nivel_servicio === null || b.nivel_servicio === '' ? undefined : Number(b.nivel_servicio),
      });
      res.status(201).json(r);
    } catch (error: any) {
      if (error?.status) { res.status(error.status).json({ message: error.message, mensaje: error.message }); return; }
      console.error('[crearReabasto]', error);
      res.status(500).json({ message: error?.message ?? 'No se pudo crear el pedido de reabasto.' });
    }
  };

  // GET /almacen/pedido/pedidos-recomendados?dias=14 — lo negado a las empresas propias que conviene volver a pedir (solo consulta)
  static getPedidosRecomendados = async (req: AuthedRequest, res: Response) => {
    try {
      if (!soloAdmin(req, res)) return;
      const id_empresa = String(req.user?.id_empresa || '').trim();
      if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
      res.json(await PedidosRecomendadosService.listar(id_empresa, Number(req.query.dias) || undefined));
    } catch (error: any) {
      if (error?.status) { res.status(error.status).json({ message: error.message }); return; }
      console.error('[getPedidosRecomendados]', error);
      res.status(500).json({ message: error?.message ?? 'No se pudieron calcular los pedidos recomendados.' });
    }
  };

  // POST /almacen/pedido/crear-pedido-recomendado  body: { id_cliente_alm, lineas: [{ id_articulo, cantidad }] }
  static crearPedidoRecomendado = async (req: AuthedRequest, res: Response) => {
    try {
      if (!soloAdmin(req, res)) return;
      const id_empresa = String(req.user?.id_empresa || '').trim();
      if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
      const b = req.body ?? {};
      const r = await PedidosRecomendadosService.crear(id_empresa, { id_cliente_alm: String(b.id_cliente_alm || ''), lineas: Array.isArray(b.lineas) ? b.lineas : [] });
      res.status(201).json(r);
    } catch (error: any) {
      if (error?.status) { res.status(error.status).json({ message: error.message }); return; }
      console.error('[crearPedidoRecomendado]', error);
      res.status(500).json({ message: error?.message ?? 'No se pudo crear el pedido.' });
    }
  };

  // POST /almacen/pedido/calcular-necesarios  body: { ids_pedidos: string[], dia_envio?: 1|3|5, nivel_servicio?: number }
  // Calcula cuánto necesita cada sucursal por artículo (solo calcula: no modifica pedidos ni existencias)
  static calcularNecesarios = async (req: AuthedRequest, res: Response) => {
    try {
      const id_empresa = String(req.user?.id_empresa || '').trim();
      if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
      const b = req.body ?? {};
      const r = await CalculoNecesariosService.calcular(id_empresa, {
        ids_pedidos: Array.isArray(b.ids_pedidos) ? b.ids_pedidos : [],
        dia_envio: b.dia_envio === undefined || b.dia_envio === null || b.dia_envio === '' ? undefined : Number(b.dia_envio),
        nivel_servicio: b.nivel_servicio === undefined || b.nivel_servicio === null || b.nivel_servicio === '' ? undefined : Number(b.nivel_servicio),
        incluir_no_manejados: b.incluir_no_manejados === true,
      });
      res.status(200).json(r);
    } catch (error: any) {
      if (error?.status) { res.status(error.status).json({ message: error.message }); return; }
      console.error('[calcularNecesarios]', error);
      res.status(500).json({ message: error?.message ?? 'No se pudieron calcular los necesarios.' });
    }
  };

  // PATCH /almacen/pedido/lote/:id_detalle_pedido_almacen_lote/cambiar  body: { id_lote_nuevo, cantidad? }  (sin cantidad = toda la línea)
  static cambiarLoteDetalle = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_detalle_pedido_almacen_lote } = req.params;
      const { id_lote_nuevo, cantidad } = req.body ?? {};
      if (!id_lote_nuevo) { res.status(400).json({ message: 'id_lote_nuevo requerido' }); return; }
      const r = await Pedido_AlmacenService.cambiarLoteDetalle(
        id_detalle_pedido_almacen_lote, id_lote_nuevo, req.user?.id_empresa as string,
        cantidad === undefined || cantidad === null || cantidad === '' ? undefined : Number(cantidad),
      );
      console.warn(`[cambiarLoteDetalle] Pedido ${r.cod_pedido}: lote → ${r.lote_nuevo} (${r.cantidad} pz) por ${req.user?.username}`);
      res.status(200).json(r);
    } catch (error: any) {
      console.error('[cambiarLoteDetalle]', error);
      res.status(400).json({ message: error?.message ?? 'No se pudo cambiar el lote.' });
    }
  };

  // PATCH /almacen/pedido/lote/:id_detalle_pedido_almacen_lote/lote-factura  body: { numero_lote, fecha_caducidad } (vacío = quitar)
  static fijarLoteFactura = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_detalle_pedido_almacen_lote } = req.params;
      const { numero_lote, fecha_caducidad } = req.body ?? {};
      const r = await Pedido_AlmacenService.fijarLoteFactura(id_detalle_pedido_almacen_lote, numero_lote ?? null, fecha_caducidad ?? null);
      console.warn(`[fijarLoteFactura] Pedido ${r.cod_pedido}: ${r.quitado ? 'lote de factura quitado' : 'lote de factura = ' + r.numero_lote} por ${req.user?.username}`);
      res.status(200).json(r);
    } catch (error: any) {
      console.error('[fijarLoteFactura]', error);
      res.status(400).json({ message: error?.message ?? 'No se pudo cambiar el lote de la factura.' });
    }
  };

  static negarDiferenciasChequeo = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const resultado = await Pedido_AlmacenService.negarDiferenciasChequeo(id_pedido_alm);
      res.status(200).json(resultado);
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al registrar diferencias de chequeo.' });
    }
  };

  /*FIN CHEQUEO  */
  static surtidoArticuloAsignado = async (req: AuthedRequest, res: Response) => {
    try {
      const { id } = req.params;
      const reqs = req.body;
      // console.log(reqs)
      const resultado = await Pedido_AlmacenService.surtidoArticuloAsignado(id, reqs);
      res.status(200).json(resultado);
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al actualizar estado del artículo.' });
    }
  }
  // GET paginado (si lo necesitas)
  // PDF de la factura de un pedido (para que el agente la vea desde su lista de pedidos)
  static getFacturaPdfPedido = async (req: Request, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const factura = await Facturas.findOne({
        where: { id_pedido_alm, estatus_factura: { [Op.ne]: 'CAN' } } as any,
        order: [['fecha_emision', 'DESC']],
      });
      if (!factura) { res.status(404).json({ message: 'Este pedido todavía no tiene factura.' }); return; }
      const nombre = `factura-${factura.folio_factura}.pdf`;
      if (factura.pdf_url && fs.existsSync(factura.pdf_url)) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${nombre}"`);
        fs.createReadStream(factura.pdf_url).pipe(res);
        return;
      }
      if (factura.xml_url && fs.existsSync(factura.xml_url)) {
        const { buffer } = await FacturacionService.generarPdfDetalleSAT(factura.id_factura);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${nombre}"`);
        res.setHeader('Content-Length', buffer.length);
        res.send(buffer);
        return;
      }
      res.status(404).json({ message: 'Esta factura todavía no tiene PDF generado.' });
    } catch (error: any) {
      console.log(error);
      res.status(500).json({ message: error?.message ?? 'Error al obtener la factura.' });
    }
  };
  static getAllPorDiaAgente = async (req: Request, res: Response) => {
    try {
      const { fecha, id_user } = req.query as {
        fecha: string;
        id_user: string;
      };
      const data = await Pedido_AlmacenService.getAllDiaAgente(fecha, id_user);
      res.status(200).json(data);
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al obtener pedidos.' });
    }
  };
  static asignarPedidoSurtidor = async (req: AuthedRequest, res: Response) => {
    try {
      const resultado = await Pedido_AlmacenService.asignarPedidoSurtidor(req.user.id_referencia_persona, req.user.id_empresa, req.body?.id_pedido_alm || undefined);
      res.status(200).json(resultado);
    } catch (error: any) {
      console.log(error);
      res.status(error?.status ?? 500).json({ mensaje: error?.message ?? 'Error al obtener pedidos.' });
    }
  };
  static getDetallesAsignado = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      //console.log("ID PEDIDO ALMACEN:", id_pedido_alm);
      const resultado = await Pedido_AlmacenService.getDetalleAsignado(req.user.id_referencia_persona, req.user.id_empresa, id_pedido_alm);
      // console.log("DETALLES ASIGNADOS:", JSON.stringify(resultado, null, 2));
      res.status(200).json(resultado);
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al obtener pedidos.' });
    }
  };

  //GET PEDIDOS EN CAPUTRA
  static pedidosEnCaptura = async (req: AuthedRequest, res: Response) => {
    try {
      const id_cliente_alm = req.query.id_cliente_alm?.toString() || '';
      // Busca el agente por el empleado logueado (token) para filtrar correctamente
      let id_agente: string | undefined;
      if (req.user?.id_referencia_persona) {
        const agente = await AgenteRepository.getByIdEmpleado(req.user.id_referencia_persona);
        if (agente) id_agente = agente.id_agente;
      }
      const data = await Pedido_AlmacenService.pedidosEnCaptura(id_cliente_alm, id_agente);

      res.status(200).json(data);
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al obtener pedidos.' });
    }
  };

  //GET PEDIDOS EN CAPUTRA
  static pedidosEnCotizacion = async (req: Request, res: Response) => {
    try {
      const id_cliente_alm = req.query.id_cliente_alm?.toString() || '';
      const data = await Pedido_AlmacenService.pedidosEnCotizacion(id_cliente_alm);
      // console.log("PEDIDOS EN COTIZACION:", data);
      res.status(200).json(data);
    } catch (error) {
      // console.log(error);
      res.status(500).json({ mensaje: 'Error al obtener pedidos.' });
    }
  };

  static porSurtir = async (req: AuthedRequest, res: Response) => {
    try {
      const { algunoActivoParaMiUsuario, pedidosPorSurtir } = await Pedido_AlmacenService.porSurtir(req.user.id_referencia_persona);
      //  console.log("ALGUNO ACTIVO PARA MI USUARIO:", algunoActivoParaMiUsuario);
      //console.log("PEDIDOS POR SURTIR:", pedidosPorSurtir);
      res.status(200).json({ algunoActivoParaMiUsuario, pedidosPorSurtir });
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al obtener pedidos.' });
    }


  }
  static actualizarDetalles = async (req: Request, res: Response) => {
    const data: ActualizarDetallesPedidoRequest = req.body;

    try {
      await Pedido_AlmacenService.actualizarDetallesPedidoServ(data);
      res.status(200).json("HOLA");
    } catch (error: any) {
      if (error?.status) {
        res.status(error.status).json({ mensaje: error.message, message: error.message });
        return;
      }
      console.error(error);
      res.status(500).json({ mensaje: 'Error al actualizar el pedido.' });
    }
  }



  static cambiarACotizacion = async (req: Request, res: Response): Promise<void> => {
    try {
      const { id_pedido } = req.body;
      const [updated] = await Pedido_AlmacenService.cambiarStatusPedido(id_pedido, 'CO');
      if (!updated) {
        res.status(404).json({ mensaje: 'Pedido no encontrado o ya está en cotización.' });
        return;
      }
      res.status(200).json({ mensaje: 'Pedido cambiado a cotización.' });
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ mensaje: error.message || 'Error al cambiar a cotización.' });
    }
  };

  static cambiarACaptura = async (req: Request, res: Response): Promise<void> => {
    try {
      const { id_pedido } = req.body;
      // Solo se reactiva un pedido que está en cotización. Si ya lo autorizaron o está en almacén, una pantalla vieja del
      // agente lo regresaba a "En captura" aunque ya estuviera en Capturado o más adelante.
      const actual = await Pedido_Almacen.findByPk(id_pedido, { attributes: ['id_pedido_alm', 'status_pedido_alm'] });
      if (!actual) {
        res.status(404).json({ mensaje: 'Pedido no encontrado.' });
        return;
      }
      if (actual.status_pedido_alm === 'EC') {
        res.status(200).json({ mensaje: 'El pedido ya está en captura.' });
        return;
      }
      if (actual.status_pedido_alm !== 'CO') {
        res.status(409).json({ mensaje: 'Este pedido ya no está en cotización (ya fue autorizado o enviado a almacén). Actualiza la lista de pedidos.' });
        return;
      }
      // Verifica que no tenga ya otro pedido en EC
      const enCaptura = await Pedido_AlmacenService.pedidosEnCaptura(
        (await Pedido_AlmacenService.getClienteDelPedido(id_pedido)) ?? ''
      );
      if (enCaptura.length > 0) {
        res.status(409).json({ mensaje: 'El cliente ya tiene un pedido en captura. Termínalo antes de reactivar este.' });
        return;
      }
      await Pedido_AlmacenService.cambiarStatusPedido(id_pedido, 'EC');
      res.status(200).json({ mensaje: 'Pedido reactivado a captura.' });
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ mensaje: error.message || 'Error al cambiar a captura.' });
    }
  };

  // PUT /cancelar-cotizacion  { id_pedido } — manda una cotización a Cancelado (solo si sigue en cotización)
  static cancelarCotizacion = async (req: Request, res: Response): Promise<void> => {
    try {
      const { id_pedido } = req.body;
      const actual = await Pedido_Almacen.findByPk(id_pedido, { attributes: ['id_pedido_alm', 'status_pedido_alm'] });
      if (!actual) { res.status(404).json({ mensaje: 'Pedido no encontrado.' }); return; }
      if (actual.status_pedido_alm === 'CN') { res.status(200).json({ mensaje: 'La cotización ya estaba cancelada.' }); return; }
      if (actual.status_pedido_alm !== 'CO') {
        res.status(409).json({ mensaje: 'Este pedido ya no está en cotización (ya fue autorizado o enviado a almacén). Actualiza la lista de pedidos.' });
        return;
      }
      await Pedido_AlmacenService.cambiarStatus(id_pedido, 'CN');
      res.status(200).json({ mensaje: 'Cotización cancelada.' });
    } catch (error: any) {
      console.error(error);
      res.status(Number(error?.status) || 500).json({ mensaje: error.message || 'Error al cancelar la cotización.' });
    }
  };

  static verificarCredito = async (req: Request, res: Response) => {
    try {
      const { id_pedido } = req.body;
      const resultado = await Pedido_AlmacenService.verificarCredito(id_pedido);
      res.status(200).json(resultado);
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ mensaje: error.message || 'Error al verificar crédito.' });
    }
  };

  // GET /almacen/pedido/credito-cliente/:id_cliente?excluir=id_pedido
  static getCreditoCliente = async (req: Request, res: Response) => {
    try {
      const excluir = typeof req.query.excluir === 'string' && req.query.excluir ? req.query.excluir : undefined;
      res.json(await Pedido_AlmacenService.getCreditoCliente(req.params.id_cliente, excluir));
    } catch (error: any) {
      res.status(error?.status ?? 500).json({ mensaje: error?.message ?? 'Error al consultar el crédito.' });
    }
  };

  // GET /almacen/pedido/:id_pedido_alm/analisis-credito
  static getAnalisisCredito = async (req: Request, res: Response) => {
    try {
      const data = await Pedido_AlmacenService.getAnalisisCredito(req.params.id_pedido_alm);
      res.status(200).json(data);
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'Error al analizar el crédito.' });
    }
  };

  // GET /almacen/pedido/cliente/:id_cliente_alm/historial-pagos
  static getHistorialPagosCliente = async (req: Request, res: Response) => {
    try {
      const data = await Pedido_AlmacenService.getHistorialPagosCliente(req.params.id_cliente_alm);
      res.status(200).json(data);
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ message: error?.message ?? 'Error al obtener el historial de pagos.' });
    }
  };

  // POST /almacen/pedido/:id_pedido_alm/autorizar-cotizacion
  // Un administrador libera un pedido que cayó a Cotización por crédito/facturas vencidas:
  // pasa a Capturado (como si se hubiera finalizado la captura) y queda en la bitácora de créditos autorizados.
  static autorizarCotizacion = async (req: AuthedRequest, res: Response) => {
    try {
      // Misma regla que usa la pantalla para mostrar acciones de administrador (prioridad del rol <= 2)
      const prioridad = (req.user as any)?.prioridad;
      if (prioridad == null || Number(prioridad) > 2) {
        res.status(403).json({ message: 'Solo un administrador puede autorizar pedidos en cotización.' });
        return;
      }

      const { id_pedido_alm } = req.params;
      const analisis = await Pedido_AlmacenService.getAnalisisCredito(id_pedido_alm);
      if (analisis.pedido.status_pedido_alm !== 'CO') {
        res.status(409).json({ message: `El pedido ya no está en Cotización (status ${analisis.pedido.status_pedido_alm}).` });
        return;
      }

      // La Entrega Máx. se calcula con las reglas del agente al autorizar; si no se puede,
      // se avisa antes de dejar registrada la autorización.
      const ped = await Pedido_Almacen.findByPk(id_pedido_alm, { attributes: ['id_agente_pedido_alm'] });
      try {
        await Pedido_AlmacenRepository.getFechaMaxEntrega(ped!.id_agente_pedido_alm);
      } catch (e: any) {
        res.status(409).json({ message: `No se pudo calcular la Entrega Máx.: ${e?.message ?? 'revisa las reglas de entrega del agente'}.` });
        return;
      }

      await Autorizacion_Credito.create({
        id_pedido_alm,
        id_factura: null,
        id_cxc: null,
        id_cliente_alm: analisis.cliente.id_cliente_alm,
        usuario_autoriza: req.user?.username ?? 'desconocido',
        id_usuario_autoriza: req.user?.id_user ?? null,
        id_empleado_solicita: null,
        limite_credito: analisis.resumen.limite,
        adeudo_previo: analisis.resumen.saldo_total,
        monto_documento: analisis.resumen.total_pedido,
        excedente: analisis.resumen.excedente,
      });

      const pedido = await Pedido_AlmacenService.finalizarCaptura(id_pedido_alm);
      io.emit('pedido_nuevo_surtir', pedido);
      res.status(200).json({ ok: true, pedido });
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'Error al autorizar el pedido.' });
    }
  };

  // GET /almacen/pedido/:id_pedido_alm/previsualizar-lista-precio?id_lista_precio=…
  // Cómo quedaría cada línea con esa lista (precio actual, nuevo y diferencia). No guarda nada.
  static previsualizarListaPrecio = async (req: AuthedRequest, res: Response) => {
    try {
      const prioridad = (req.user as any)?.prioridad;
      if (prioridad == null || Number(prioridad) > 2) {
        res.status(403).json({ message: 'Solo un administrador puede cambiar los precios de un pedido.' });
        return;
      }
      const { id_pedido_alm } = req.params;
      const id_lista_precio = String(req.query.id_lista_precio ?? '');
      if (!id_lista_precio) {
        res.status(400).json({ message: 'Indica la lista de precios.' });
        return;
      }
      res.status(200).json(await Pedido_AlmacenService.previsualizarListaPrecioPedido(id_pedido_alm, id_lista_precio));
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'Error al calcular la vista previa de precios.' });
    }
  };

  // PATCH /almacen/pedido/:id_pedido_alm/aplicar-lista-precio  { id_lista_precio }
  // Un administrador recalcula el precio de TODAS las líneas con otra lista, antes de facturar.
  static aplicarListaPrecio = async (req: AuthedRequest, res: Response) => {
    try {
      const prioridad = (req.user as any)?.prioridad;
      if (prioridad == null || Number(prioridad) > 2) {
        res.status(403).json({ message: 'Solo un administrador puede cambiar los precios de un pedido.' });
        return;
      }
      const { id_pedido_alm } = req.params;
      const { id_lista_precio } = req.body ?? {};
      if (!id_lista_precio) {
        res.status(400).json({ message: 'Indica la lista de precios.' });
        return;
      }
      const resultado = await Pedido_AlmacenService.aplicarListaPrecioPedido(
        id_pedido_alm, String(id_lista_precio), req.user?.username ?? 'desconocido',
      );
      res.status(200).json(resultado);
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'Error al aplicar la lista de precios.' });
    }
  };

  // PATCH /almacen/pedido/:id_pedido_alm/cambiar-cliente  { id_cliente_alm, cambiar_agente }
  // Un administrador cambia el cliente del pedido, antes de facturar.
  static cambiarCliente = async (req: AuthedRequest, res: Response) => {
    try {
      const prioridad = (req.user as any)?.prioridad;
      if (prioridad == null || Number(prioridad) > 2) {
        res.status(403).json({ message: 'Solo un administrador puede cambiar el cliente de un pedido.' });
        return;
      }
      const { id_pedido_alm } = req.params;
      const { id_cliente_alm, cambiar_agente } = req.body ?? {};
      if (!id_cliente_alm) {
        res.status(400).json({ message: 'Indica el cliente.' });
        return;
      }
      const resultado = await Pedido_AlmacenService.cambiarClientePedido(
        id_pedido_alm, String(id_cliente_alm), !!cambiar_agente, req.user?.username ?? 'desconocido',
      );
      res.status(200).json(resultado);
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'Error al cambiar el cliente.' });
    }
  };

  // PATCH /almacen/pedido/:id_pedido_alm/detalle/:id_detalle/precio  { precio_venta }
  // Un administrador cambia el precio de UN artículo del pedido, antes de facturar.
  static cambiarPrecioDetalle = async (req: AuthedRequest, res: Response) => {
    try {
      const prioridad = (req.user as any)?.prioridad;
      if (prioridad == null || Number(prioridad) > 2) {
        res.status(403).json({ message: 'Solo un administrador puede cambiar los precios de un pedido.' });
        return;
      }
      const { id_pedido_alm, id_detalle } = req.params;
      const precio = Number(req.body?.precio_venta);
      const resultado = await Pedido_AlmacenService.cambiarPrecioDetallePedido(
        id_pedido_alm, id_detalle, precio, req.user?.username ?? 'desconocido',
      );
      res.status(200).json(resultado);
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'Error al cambiar el precio.' });
    }
  };

  //FINALIZAR CAPUTRA
  static finalizarCaptura = async (req: Request, res: Response) => {
    try {
      const { id_pedido } = req.body

      const finalizarPedido = await Pedido_AlmacenService.finalizarCaptura(id_pedido);
      // Emitir el pedido a todos los surtidores conectados
      io.emit('pedido_nuevo_surtir', finalizarPedido);
      res.status(200).json(finalizarPedido);
    } catch (error: any) {
      console.log(error);
      const status = error?.status ?? 500;
      res.status(status).json({ message: error?.message ?? 'Error al finalizar pedidos.', mensaje: error?.message });
    }
  }

  // GET por ID
  static getByID = async (req: Request, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const data = await Pedido_AlmacenService.getByID(id_pedido_alm);
      res.status(200).json(data);
    } catch (error) {
      res.status(500).json({ mensaje: 'Error al obtener pedido.' });
    }
  };

  // GET por código interno
  static getByCodInterno = async (req: Request, res: Response) => {
    try {
      const { cod_int } = req.params;
      const data = await Pedido_AlmacenService.getByCodInterno(cod_int);
      res.status(200).json(data);
    } catch (error) {
      res.status(500).json({ mensaje: 'Error al obtener pedido.' });
    }
  };

  // POST crear
  static create = async (req: Request, res: Response) => {
    try {
      const data = req.body;
      // console.log(data);
      const nuevo = await Pedido_AlmacenService.create(data);

      res.status(201).json(nuevo);
    } catch (error: any) {
      console.log(error);
      if (error?.status === 400) {
        res.status(400).json({ mensaje: error.message, message: error.message });
        return;
      }
      res.status(500).json({ mensaje: 'Error al crear pedido.' });
    }
  };





  static getDetalles = async (req: Request, res: Response) => {
    try {
      const { id_pedido } = req.params;
      const detalles = await Pedido_AlmacenService.getDetallesPedido(id_pedido);
      //console.log(detalles);
      res.status(200).json(detalles);
    } catch (error) {
      console.log(error);
      res.status(500).json({ mensaje: 'Error al eliminar pedido.' });
    }
  };

  // PATCH /pedido/:id/fecha-entrega
  static actualizarFechaEntrega = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { fecha_max_entrega_alm } = req.body as { fecha_max_entrega_alm: string };
      if (!fecha_max_entrega_alm) { res.status(400).json({ mensaje: 'fecha_max_entrega_alm requerida' }); return; }
      await Pedido_Almacen.update({ fecha_max_entrega_alm: new Date(fecha_max_entrega_alm) }, { where: { id_pedido_alm: id } });
      res.json({ ok: true });
    } catch (error: any) {
      res.status(500).json({ mensaje: error.message });
    }
  };

  // PATCH /pedido/:id_pedido_alm/iniciar-surtido
  static iniciarSurtido = async (req: AuthedRequest, res: Response) => {
    try {
      const result = await Pedido_AlmacenService.iniciarSurtido(req.params.id_pedido_alm);
      res.json(result);
    } catch (error: any) {
      res.status(error.status || 500).json({ message: error.message || 'Error al iniciar surtido.' });
    }
  };

  // GET /pedido/:id_pedido_alm/estado-surtido
  static getEstadoSurtido = async (req: AuthedRequest, res: Response) => {
    try {
      res.json(await Pedido_AlmacenService.getEstadoSurtido(req.params.id_pedido_alm));
    } catch (error: any) {
      res.status(error.status || 500).json({ message: error.message || 'Error al consultar el estado del surtido.' });
    }
  };

  // GET /pedido/:id_pedido_alm/hoja-surtido
  static getHojaSurtido = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const id_empresa = req.user?.id_empresa;
      const data = await Pedido_AlmacenService.getHojaSurtido(id_pedido_alm, id_empresa);
      res.json(data);
    } catch (error: any) {
      res.status(error.status || 500).json({ message: error.message || 'Error al obtener hoja de surtido.' });
    }
  };

  // POST /pedido/:id_pedido_alm/asignar-surtidor-cod
  // Body: { cod_interno: number }
  static asignarSurtidorPorCodigo = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const { cod_interno } = req.body as { cod_interno: number };
      if (!cod_interno) { res.status(400).json({ message: 'cod_interno requerido' }); return; }
      const id_empresa = req.user?.id_empresa;
      const resultado = await Pedido_AlmacenService.asignarSurtidorPorCodigo(id_pedido_alm, Number(cod_interno), id_empresa);
      res.json(resultado);
    } catch (error: any) {
      res.status(error.status || 500).json({ message: error.message || 'Error al asignar surtidor.' });
    }
  };

  // POST /pedido/:id_pedido_alm/finalizar-surtido-papel
  static finalizarSurtidoPapel = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const { detalles } = req.body as { detalles: any[] };
      if (!Array.isArray(detalles) || detalles.length === 0) {
        res.status(400).json({ message: 'Se requiere al menos un detalle.' });
        return;
      }
      const resultado = await Pedido_AlmacenService.finalizarSurtidoPapel(id_pedido_alm, detalles);
      res.json(resultado);
    } catch (error: any) {
      res.status(error.status || 500).json({ message: error.message || 'Error al finalizar surtido.' });
    }
  };

  // GET /pedido/:id_pedido_alm/lotes-disponibles/:id_detalle
  static getLotesDisponiblesDetalle = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm, id_detalle } = req.params;
      const id_empresa = req.user?.id_empresa;
      const lotes = await Pedido_AlmacenService.getLotesDisponiblesDetalle(id_pedido_alm, id_detalle, id_empresa);
      res.json(lotes);
    } catch (error: any) {
      res.status(error.status || 500).json({ message: error.message || 'Error al obtener lotes.' });
    }
  };

  // GET /pedido/resumen-gestion?fecha_inicio=&fecha_fin=
  static getResumenGestion = async (req: Request, res: Response) => {
    try {
      const { fecha_inicio, fecha_fin } = req.query as Record<string, string>;
      if (!fecha_inicio || !fecha_fin) {
        res.status(400).json({ mensaje: 'fecha_inicio y fecha_fin son requeridos' });
        return;
      }
      const data = await Pedido_AlmacenService.getResumenPorStatus(fecha_inicio, fecha_fin);
      res.json(data);
    } catch (error: any) {
      res.status(500).json({ mensaje: error.message || 'Error al obtener resumen.' });
    }
  };

  // GET /pedido/lista-gestion?fecha_inicio=&fecha_fin=&status=&busqueda=
  static getListaGestion = async (req: Request, res: Response) => {
    try {
      const { fecha_inicio, fecha_fin, status, busqueda, id_agente } = req.query as Record<string, string>;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const excluir_finalizados = req.query.excluir_finalizados === 'true';
      const data = await Pedido_AlmacenService.getListaGestion({ fecha_inicio: fecha_inicio || undefined, fecha_fin: fecha_fin || undefined, status, busqueda, page, limit, excluir_finalizados: excluir_finalizados || undefined, id_agente: id_agente || undefined });
      res.json(data);
    } catch (error: any) {
      console.log(error);
      res.status(500).json({ mensaje: error.message || 'Error al obtener pedidos.' });
    }
  };

  // GET /pedido/analisis-juntar — qué pedidos capturados conviene surtir juntos (solo consulta)
  static getAnalisisJuntar = async (req: AuthedRequest, res: Response) => {
    try {
      if (!soloAdmin(req, res)) return;
      res.json(await AnalisisJuntarService.analizar());
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ mensaje: error.message || 'Error al revisar los pedidos.' });
    }
  };

  // GET /pedido/analisis-juntar/manual?ids=a,b — análisis de dos pedidos elegidos a mano (solo consulta)
  static getAnalisisJuntarManual = async (req: AuthedRequest, res: Response) => {
    try {
      if (!soloAdmin(req, res)) return;
      const ids = String(req.query.ids ?? '').split(',').map(x => x.trim()).filter(Boolean);
      res.json(await AnalisisJuntarService.analizarManual(ids));
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ mensaje: error?.message ?? 'Error al revisar los pedidos.' });
    }
  };

  // POST /pedido/surtir-juntos  { ids: [...], cod_interno }
  static surtirJuntos = async (req: AuthedRequest, res: Response) => {
    try {
      if (!soloAdmin(req, res)) return;
      const { ids, cod_interno } = req.body as { ids?: string[]; cod_interno?: number };
      if (!cod_interno) { res.status(400).json({ message: 'cod_interno requerido' }); return; }
      res.json(await AnalisisJuntarService.surtirJuntos(ids ?? [], Number(cod_interno), req.user?.id_empresa));
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'No se pudo surtir juntos.' });
    }
  };

  // GET /pedido/acumulables — clientes con varios pedidos capturados
  static getAcumulables = async (req: AuthedRequest, res: Response) => {
    try {
      if (!soloAdmin(req, res)) return;
      res.json(await AcumularPedidosService.listar());
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ message: error?.message ?? 'Error al revisar los pedidos.' });
    }
  };

  // POST /pedido/acumular  { ids: [...] }
  static acumularPedidos = async (req: AuthedRequest, res: Response) => {
    try {
      if (!soloAdmin(req, res)) return;
      const { ids } = req.body as { ids?: string[] };
      res.json(await AcumularPedidosService.acumular(ids ?? [], req.user?.username));
    } catch (error: any) {
      console.error(error);
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'No se pudo acumular.' });
    }
  };

  // GET /pedido/articulos-buscar?q= — PROVISIONAL: artículos que coinciden (para elegir uno)
  static buscarArticulosParaPedidos = async (req: Request, res: Response) => {
    try {
      res.json(await Pedido_AlmacenRepository.buscarArticulosParaPedidos(String(req.query.q ?? '')));
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ mensaje: error.message || 'Error al buscar artículos.' });
    }
  };

  // GET /pedido/pedidos-de-articulo?id_articulo=&fecha_inicio=&fecha_fin=&status=&solo_salidos= — PROVISIONAL
  static getPedidosDeArticulo = async (req: Request, res: Response) => {
    try {
      const { id_articulo, fecha_inicio, fecha_fin, status } = req.query as Record<string, string>;
      if (!id_articulo) { res.status(400).json({ mensaje: 'id_articulo requerido' }); return; }
      res.json(await Pedido_AlmacenRepository.getPedidosDeArticulo({
        id_articulo, fecha_inicio: fecha_inicio || undefined, fecha_fin: fecha_fin || undefined,
        status: status || undefined, solo_salidos: req.query.solo_salidos === 'true',
      }));
    } catch (error: any) {
      console.error(error);
      res.status(500).json({ mensaje: error.message || 'Error al obtener los pedidos del artículo.' });
    }
  };

  // POST /pedido/ordenar-por-horario  { ids: [...] } — Entrega máx. con 1 minuto de diferencia en el orden dado
  static ordenarPorHorario = async (req: Request, res: Response) => {
    try {
      const { ids } = req.body as { ids?: string[] };
      res.json(await Pedido_AlmacenService.ordenarPorHorario(ids ?? []));
    } catch (error: any) {
      res.status(error?.status ?? 500).json({ message: error?.message ?? 'Error al ordenar los pedidos.' });
    }
  };

  // GET /pedido/historial?fecha=YYYY-MM-DD
  static getHistorialPorFecha = async (req: Request, res: Response) => {
    try {
      const { fecha } = req.query as { fecha?: string };
      if (!fecha) { res.status(400).json({ mensaje: 'Parámetro fecha requerido (YYYY-MM-DD).' }); return; }
      const data = await Pedido_AlmacenService.getAllByFecha(fecha);
      res.status(200).json(data);
    } catch (error: any) {
      res.status(500).json({ mensaje: error.message || 'Error al obtener el historial.' });
    }
  };

  // GET /pedido/:id_pedido_alm/resumen-completo
  static getResumenCompleto = async (req: Request, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const data = await Pedido_AlmacenService.getResumenCompleto(id_pedido_alm);
      res.status(200).json(data);
    } catch (error: any) {
      console.log(error);
      res.status(error.status || 500).json({ mensaje: error.message || 'Error al obtener el resumen del pedido.' });
    }
  };

  // ── GET /pedido/preview-polydb/lote ──────────────────────────────────
  // Devuelve TODOS los pedidos pendientes en PolyDB como lista de resúmenes.
  static previewPolyDBLote = async (req: Request, res: Response) => {
    try {
      const data = await Pedido_AlmacenService.previewPolyDBLote();
      res.status(200).json(data);
    } catch (error: any) {
      res.status(error.status || 500).json({ mensaje: error.message || 'Error al consultar PolyDB.' });
    }
  };

  // ── GET /pedido/preview-polydb ────────────────────────────────────────
  // Devuelve el primer pedido pendiente en PolyDB (compatibilidad).
  static previewPolyDB = async (req: Request, res: Response) => {
    try {

      const data = await Pedido_AlmacenService.previewPolyDB();
      res.status(200).json(data);
    } catch (error: any) {
      res.status(error.status || 500).json({ mensaje: error.message || 'Error al consultar PolyDB.' });
    }
  };

  // ── POST /pedido/importar-polydb ──────────────────────────────────────────
  // Body: { num_pedido, fecha_max_entrega, tipo_pedido? }
  // Cliente y agente se resuelven desde clicdclic de PolyDB automáticamente
  static importarDePolyDB = async (req: AuthedRequest, res: Response) => {
    try {
      const { num_pedido, tipo_pedido } = req.body;
      if (!num_pedido) {
        res.status(400).json({ mensaje: 'Faltan campos: num_pedido.' });
        return;
      }
      const data = await Pedido_AlmacenService.importarDePolyDB({
        num_pedido: parseInt(num_pedido, 10),
        // Los pedidos que vienen de PolyDB son automáticos (AUT), no de agente: así no se surten antes que los demás.
        // Se ignora el tipo que mande el cliente.
        tipo_pedido: 'AUT',
        id_empleado: req.user!.id_referencia_persona,
      });
      res.status(201).json(data);
    } catch (error: any) {
      console.log(error);
      res.status(error.status || 500).json({ mensaje: error.message || 'Error al importar pedido de PolyDB.' });
    }
  };

  // POST /pedido/:id/detalle  — agrega un renglón al pedido (solo admin)
  static agregarDetalle = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { id_articulo, cant_pedida, precio_venta } = req.body as {
        id_articulo: string; cant_pedida: number; precio_venta: number;
      };
      if (!id_articulo || !cant_pedida) {
        res.status(400).json({ mensaje: 'id_articulo y cant_pedida son requeridos' }); return;
      }
      const pedido = await Pedido_Almacen.findByPk(id, { attributes: ['id_pedido_alm', 'status_pedido_alm'] });
      if (!pedido) { res.status(404).json({ mensaje: 'Pedido no encontrado' }); return; }
      // Un artículo es un solo renglón: si el pedido ya lo trae, se suman las piezas en vez de crear otro renglón igual
      const detalle = await Detalle_Pedido_AlmacenRepository.addOrAccumulate({
        id_pedido_almacen: id,
        id_articulo,
        cantidad: Number(cant_pedida),
        precio_unitario: Number(precio_venta ?? 0),
        es_oferta: false,
      } as any);
      res.status(201).json(detalle);
    } catch (error: any) {
      res.status(500).json({ mensaje: error.message });
    }
  };

  // PATCH /:id_pedido_alm/cambiar-status — cambia el status del pedido (admin)
  static cambiarStatus = async (req: Request, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const { nuevo_status } = req.body as { nuevo_status: string };
      if (!nuevo_status) { res.status(400).json({ message: 'nuevo_status es requerido' }); return; }
      const resultado = await Pedido_AlmacenService.cambiarStatus(id_pedido_alm, nuevo_status);
      res.json(resultado);
    } catch (error: any) {
      // Las reglas (400/404/409) llegan con su status; antes todo salía como 500
      res.status(Number(error?.status) || 500).json({ message: error.message });
    }
  };

  // POST /:id_pedido_alm/entregar-vale — descuenta stock y cierra el vale
  static entregarVale = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const id_empresa = req.user?.id_empresa;
      const id_empleado = req.user?.id_referencia_persona;
      const resultado = await Pedido_AlmacenService.entregarVale(id_pedido_alm, id_empresa, id_empleado);
      res.json(resultado);
    } catch (error: any) {
      res.status(error.status || 500).json({ message: error.message || 'Error al entregar vale.' });
    }
  };

  // PATCH /:id_pedido_alm/facturar-sin-surtido — reserva stock (FEFO) y timbra directo, sin Surtido/Chequeo
  static facturarSinSurtido = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      const id_empresa = req.user?.id_empresa;
      const id_empleado = req.user?.id_referencia_persona;
      const resultado = await Pedido_AlmacenService.facturarSinSurtido(id_pedido_alm, id_empresa, id_empleado);
      res.json(resultado);
    } catch (error: any) {
      console.error(error);
      res.status(error.status || 500).json({ message: error.message || 'Error al facturar el pedido.' });
    }
  };

  // DELETE /pedido/:id/detalle/:id_detalle  — elimina un renglón (solo admin)
  static eliminarDetalle = async (req: Request, res: Response) => {
    try {
      const { id, id_detalle } = req.params;
      const deleted = await Detalle_Pedido_Almacen.destroy({
        where: { id_detalle_pedido_almacen: id_detalle, id_pedido_almacen: id },
      });
      if (!deleted) { res.status(404).json({ mensaje: 'Detalle no encontrado' }); return; }
      res.json({ ok: true });
    } catch (error: any) {
      res.status(500).json({ mensaje: error.message });
    }
  };

  static reimprimirTraspaso = async (req: Request, res: Response) => {
    try {
      const { id_pedido_alm } = req.params;
      await _generarTraspasoCheckeado(id_pedido_alm);
      res.status(200).json({ mensaje: 'Traspaso generado y encolado para impresión' });
    } catch (error: any) {
      res.status(500).json({ mensaje: error.message });
    }
  };

}
