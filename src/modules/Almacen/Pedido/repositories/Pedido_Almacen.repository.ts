import { v4 as uuidv4 } from 'uuid';
import { literal, Op, QueryTypes, Transaction } from 'sequelize';
import Pedido_Almacen from '../model/Pedido_Almacen';
import { dbLocal } from '../../../../config/db';
import Prioridad_Agente_Reglas from '../../../Comercial/Agente_Venta/model/Prioridad_Agente_Regla';
import { ActualizarDetallesPedidoRequest, ICreatePedidoAlmacen } from '../interface/Pedido_Almacen';

import Cliente_Almacen from '../../../../models/Clientes/Cliente_Almacen/Cliente_Almacen';
import Empleado from '../../../RRHH/model/Empleado';
import Agente_de_Venta from '../../../Comercial/Agente_Venta/model/Agente_De_Venta';
import { isUUID } from '../../../../utils/validaciones';

// Imports extra para el resumen completo
import Detalle_Pedido_Almacen from '../model/Detalle_Pedido_Almacen';
import Detalle_Pedido_Almacen_Asignacion from '../model/Detalle_Pedido_Almacen_Asignacion';
import Detalle_Pedido_Almacen_Chequeo from '../model/Detalle_Pedido_Almacen_Chequeo';
import Detalle_Pedido_Almacen_Lote from '../model/Detalle_Pedido_Almacen_Lote';
import Lote_Articulo_Sucursal from '../../../Inventario/Lotes/model/Lote_Articulo_Sucursal';
import Articulo from '../../../Catalogos/Articulos/model/Articulo';
import Pedido_Almacen_Empaque from '../../Empaque/model/Pedido_Almacen_Empaque';
import { Bulto_Pedido } from '../../Empaque/model/Bulto_Pedido';
import { Entrega_Pedido } from '../../Empaque/model/Entrega_Pedido';
import { Entrega_Pedido_Detalle } from '../../Empaque/model/Entrega_Pedido_Detalle';
import { ConfiguracionService } from '../../../Configuracion/services/Configuracion.service';

// Orden de los pedidos por surtir (la lista y el pedido que asigna "Tomar Pedido").
// Con la regla "surtido_prioridad_agentes" activa: primero los de agente (AGE), como era antes, y luego por fecha.
// Apagada: primero lo vencido (entrega máxima ya pasada) y dentro de cada grupo los de agente primero, luego por fecha.
async function ordenPorSurtir(): Promise<any[]> {
  const regla = await ConfiguracionService.getByClave('surtido_prioridad_agentes').catch(() => ({ valor: 'false' }));
  const agentesPrimero = String(regla.valor).toLowerCase() === 'true';
  return [
    ...(agentesPrimero
      ? []
      : [[literal(`CASE WHEN "Pedido_Almacen"."fecha_max_entrega_alm" < NOW() THEN 0 ELSE 1 END`), 'ASC']]),
    [literal(`CASE WHEN "Pedido_Almacen"."tipo_pedido_alm" = 'AGE' THEN 0 ELSE 1 END`), 'ASC'],
    ['fecha_max_entrega_alm', 'ASC'],
    ['cod_int_pedido_alm', 'ASC'],
  ];
}

export const Pedido_AlmacenRepository = {
  /*EMPACADO */
  pedidoListoParaEmpacar: async (codigo: string) => {
    const where: any = {
      status_pedido_alm: {
        [Op.in]: ['CH', 'FA']
      }
    };

    if (isUUID(codigo)) {
      where.id_pedido_alm = codigo;
    } else {
      where.cod_int_pedido_alm = codigo;
    }

    const pedido = await Pedido_Almacen.findOne({
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm'],
      where
    });
    if (pedido || isUUID(codigo)) return pedido;

    // No coincidió el código exacto: se acepta con otras mayúsculas/minúsculas o solo con los últimos números
    // ("57310" para EVC_211026_142357310), siempre que lo encontrado sea UN solo pedido (si hay varios, no se adivina).
    const texto = String(codigo ?? '').trim();
    if (texto.length < 4) return null;
    const candidatos = await Pedido_Almacen.findAll({
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm'],
      where: {
        status_pedido_alm: { [Op.in]: ['CH', 'FA'] },
        cod_int_pedido_alm: { [Op.iLike]: `%${texto.replace(/[%_]/g, '')}` },
      },
      limit: 2,
    });
    return candidatos.length === 1 ? candidatos[0] : null;
  },
  cambiarStatusAEmpacado: async (id_pedido_alm: string) => {
    return await Pedido_Almacen.update(
      { status_pedido_alm: 'EM' },
      { where: { id_pedido_alm } }
    )
  },

  /*FIN EMPACADO */
  /*CHEQUEO */
  pedidoChecado: async (id_pedido_alm: string) => {
    return await Pedido_Almacen.update(
      { status_pedido_alm: 'CH' },
      { where: { id_pedido_alm } }
    )
  },

  pedidosPorChecar: async () => {
    // console.log("ENTRO A REPO PEDIDOS POR CHECAR")
    const pedidos = await Pedido_Almacen.findAll({
      where: {
        status_pedido_alm: { [Op.in]: ['SU', 'CH'] },
        fin_surtido: { [Op.ne]: null },
      },
      include: [
        {
          model: Cliente_Almacen,
          attributes: ['id_interno_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm'],
        },
        {
          model: Agente_de_Venta,
          attributes: ['id_agente', 'id_empleado'],
          include: [
            {
              model: Empleado,        // Relación Agente -> Empleado
              attributes: ['id_empleado', 'ap_pat_empleado', 'nombre_empleado']
            }
          ]
        }
      ],
      order: [
        // 1) Prioridad: AGE primero
        [literal(`CASE WHEN "Pedido_Almacen"."tipo_pedido_alm" = 'AGE' THEN 0 ELSE 1 END`), 'ASC'],

        // 2) Dentro de cada grupo, por fecha máxima
        ['fecha_max_entrega_alm', 'ASC'],

        // 3) Desempate opcional (por si hay mismas fechas)
        ['cod_int_pedido_alm', 'ASC'],
      ],
    });
    // console.log("PEDIDOS POR CHECAR EN REPO:", pedidos)

    // Para los VALE: saber si ya terminaron su chequeo (todas sus filas
    // en detalle_pedido_almacen_chequeo son TERMINADO/CANCELADO), para poder
    // ofrecer "Entregar Vale" directo en el tablero sin reabrir el chequeo.
    const idsVale = pedidos
      .filter((p: any) => (p.tipo_pedido_alm || '').trim() === 'VAL' || p.origen_pedido === 'VALE')
      .map((p: any) => p.id_pedido_alm);

    let completos = new Set<string>();
    if (idsVale.length) {
      const filas = await dbLocal.query<{ id_pedido_almacen: string; pendientes: string; total: string }>(`
        SELECT dpa.id_pedido_almacen,
               COUNT(*) FILTER (WHERE dpac.estado IN ('ASIGNADO','EN_PROCESO')) AS pendientes,
               COUNT(*) AS total
        FROM detalle_pedido_almacen_chequeo dpac
        JOIN detalle_pedido_almacen dpa ON dpa.id_detalle_pedido_almacen = dpac.id_detalle_pedido_almacen
        WHERE dpa.id_pedido_almacen IN (:ids)
        GROUP BY dpa.id_pedido_almacen
      `, { replacements: { ids: idsVale }, type: QueryTypes.SELECT });

      completos = new Set(
        filas.filter(f => Number(f.total) > 0 && Number(f.pendientes) === 0).map(f => f.id_pedido_almacen)
      );
    }

    return pedidos.map((p: any) => {
      const json = p.toJSON ? p.toJSON() : p;
      return { ...json, chequeo_completo: completos.has(p.id_pedido_alm) };
    });
  },


  asignarPedidoChequeo: async (id_empleado: string, id_pedido_alm: string, t: Transaction) => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, { transaction: t });
    if (!pedido) throw new Error('Pedido no encontrado');
    pedido.status_pedido_alm = 'CH';
    await pedido.save({ transaction: t });
    return { mensaje: 'Pedido asignado a chequeo.' };
  },
  /*FIN CHEQUEO  */
  /*SURTIDO */
  marcarPedidoComoSurtido: async (id_pedido_alm: string, t?: Transaction) => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, { transaction: t });
    if (!pedido) throw new Error('Pedido no encontrado');
    pedido.status_pedido_alm = 'CH';
    pedido.fin_surtido = new Date();
    await pedido.save({ transaction: t });
  },
  iniciarSurtido: async (id_pedido_alm: string, t?: Transaction) => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm);
    if (!pedido) throw new Error('Pedido no encontrado');
    pedido.inicio_surtido = new Date();
    await pedido.save({ transaction: t });
  },
  getAllDiaAgente: async (fecha: string, id_agente: string) => {
    const inicioDia = new Date(`${fecha}T00:00:00.000`);
    const finDia = new Date(`${fecha}T23:59:59.999`);

    const pedidos = await Pedido_Almacen.findAll({
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm', 'id_cliente_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm', 'fecha_capturado_alm', 'inicio_surtido', 'createdAt'],
      where: {
        id_agente_pedido_alm: id_agente,
        // Los del día: creados ese día, o emitidos (pasaron a Capturado) ese día aunque se hayan empezado a crear antes
        [Op.or]: [
          { createdAt: { [Op.between]: [inicioDia, finDia] } },
          { fecha_capturado_alm: { [Op.between]: [inicioDia, finDia] } },
        ],
      },
      include: [
        {
          model: Cliente_Almacen,
          attributes: ['razon_social_cliente_alm', 'nom_corto_cliente_alm'],
        }
      ],
      order: [['createdAt', 'ASC']]
    });
    if (!pedidos.length) return pedidos;

    // Resumen de cada pedido para la lista: total, renglones, lo negado (solo cuando ya se surtió) y su factura
    const ids = pedidos.map(p => p.id_pedido_alm);
    const resumen = await dbLocal.query<any>(`
      SELECT d.id_pedido_almacen AS id,
             COUNT(*)::int AS renglones,
             COALESCE(SUM(d.precio_venta * d.cant_pedida), 0) AS total,
             COALESCE(SUM(d.precio_venta * GREATEST(0, d.cant_pedida - COALESCE(ch.chequeada, 0))), 0) AS monto_negado,
             COUNT(*) FILTER (WHERE d.cant_pedida - COALESCE(ch.chequeada, 0) > 0)::int AS renglones_negados
      FROM detalle_pedido_almacen d
      LEFT JOIN LATERAL (
        SELECT SUM(c.cant_chequeada) AS chequeada FROM detalle_pedido_almacen_chequeo c
        WHERE c.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen AND c.estado <> 'CANCELADO'
      ) ch ON true
      WHERE d.id_pedido_almacen IN (:ids)
      GROUP BY d.id_pedido_almacen
    `, { replacements: { ids }, type: QueryTypes.SELECT });
    const facturas = await dbLocal.query<any>(`
      SELECT DISTINCT ON (f.id_pedido_alm) f.id_pedido_alm AS id, f.folio_factura
      FROM facturas f WHERE f.id_pedido_alm IN (:ids) AND COALESCE(f.estatus_factura, '') <> 'CAN'
      ORDER BY f.id_pedido_alm, f.fecha_emision DESC
    `, { replacements: { ids }, type: QueryTypes.SELECT });
    const porId = new Map<string, any>(resumen.map((r: any) => [r.id, r]));

    // ── Hora estimada de "Listo" para lo que sigue en proceso ──
    // Tiempos históricos del almacén: ≈0.7 min por renglón al surtir y ≈0.13 min por renglón al chequear.
    // En fila: el trabajo de los pedidos que van antes se reparte entre los surtidores (SURTIDORES).
    const MIN_SURTIR_RENGLON = 0.7;
    const MIN_CHEQUEO_RENGLON = 0.13;
    const SURTIDORES = 3;
    const enFilaOrden = await Pedido_Almacen.findAll({
      attributes: ['id_pedido_alm'],
      where: { status_pedido_alm: 'CA', inicio_surtido: null },
      order: await ordenPorSurtir(),
      raw: true,
    }) as any[];
    const idsFila = enFilaOrden.map(x => x.id_pedido_alm);
    const renglonesFila = new Map<string, number>();
    if (idsFila.length) {
      const rf = await dbLocal.query<any>(
        `SELECT id_pedido_almacen AS id, COUNT(*)::int AS renglones FROM detalle_pedido_almacen WHERE id_pedido_almacen IN (:ids) GROUP BY id_pedido_almacen`,
        { replacements: { ids: idsFila }, type: QueryTypes.SELECT });
      rf.forEach((x: any) => renglonesFila.set(x.id, Number(x.renglones)));
    }
    // Fila de chequeo: un solo checador va revisando los pedidos en el orden en que terminaron de surtirse
    const enChequeo = await Pedido_Almacen.findAll({
      attributes: ['id_pedido_alm'],
      where: { status_pedido_alm: 'CH' },
      order: [[literal(`"Pedido_Almacen"."fin_surtido"`), 'ASC NULLS LAST'], ['updatedAt', 'ASC']],
      raw: true,
    }) as any[];
    const idsChequeo = enChequeo.map(x => x.id_pedido_alm);
    const renglonesChequeo = new Map<string, number>();
    if (idsChequeo.length) {
      const rc = await dbLocal.query<any>(
        `SELECT id_pedido_almacen AS id, COUNT(*)::int AS renglones FROM detalle_pedido_almacen WHERE id_pedido_almacen IN (:ids) GROUP BY id_pedido_almacen`,
        { replacements: { ids: idsChequeo }, type: QueryTypes.SELECT });
      rc.forEach((x: any) => renglonesChequeo.set(x.id, Number(x.renglones)));
    }
    // Minutos de chequeo que ya hay acumulados en la fila (lo que alguien nuevo tendría que esperar)
    const minutosChequeoPendientes = idsChequeo.reduce((t, id) => t + (renglonesChequeo.get(id) ?? 0) * MIN_CHEQUEO_RENGLON, 0);
    const redondear5 = (m: number) => Math.max(5, Math.ceil(m / 5) * 5);
    const estimar = (p: any, reng: number): { minutos: number | null; lugar: number | null } => {
      const st = p.status_pedido_alm;
      if (st === 'CH') {
        const idx = idsChequeo.indexOf(p.id_pedido_alm);
        const antes = idx > 0 ? idsChequeo.slice(0, idx).reduce((t, id) => t + (renglonesChequeo.get(id) ?? 0), 0) : 0;
        return { minutos: redondear5((antes + reng) * MIN_CHEQUEO_RENGLON), lugar: idx >= 0 ? idx + 1 : null };
      }
      if (st === 'SU' || (st === 'CA' && p.inicio_surtido)) {
        const transcurrido = p.inicio_surtido ? (Date.now() - new Date(p.inicio_surtido).getTime()) / 60000 : 0;
        const surtido = Math.max(0, reng * MIN_SURTIR_RENGLON - transcurrido);
        const esperaChequeo = Math.max(0, minutosChequeoPendientes - surtido);
        return { minutos: redondear5(surtido + esperaChequeo + reng * MIN_CHEQUEO_RENGLON), lugar: null };
      }
      if (st === 'CA') {
        const idx = idsFila.indexOf(p.id_pedido_alm);
        if (idx < 0) return { minutos: null, lugar: null };
        const antes = idsFila.slice(0, idx).reduce((t, id) => t + (renglonesFila.get(id) ?? 0), 0);
        const espera = (antes * MIN_SURTIR_RENGLON) / SURTIDORES;
        const surtido = espera + reng * MIN_SURTIR_RENGLON;
        const esperaChequeo = Math.max(0, minutosChequeoPendientes - surtido);
        return { minutos: redondear5(surtido + esperaChequeo + reng * MIN_CHEQUEO_RENGLON), lugar: idx + 1 };
      }
      return { minutos: null, lugar: null };
    };
    const folioPorId = new Map<string, any>(facturas.map((f: any) => [f.id, f.folio_factura]));
    // Lo negado solo se conoce cuando el pedido ya se surtió/chequeó (igual que en el detalle)
    const SURTIDO_TERMINADO = ['FA', 'EM', 'EN', 'TR', 'NE'];

    return pedidos.map(p => {
      const r = porId.get(p.id_pedido_alm);
      const terminado = SURTIDO_TERMINADO.includes(p.status_pedido_alm);
      const est = estimar(p, Number(r?.renglones ?? 0));
      return {
        ...(p.toJSON() as any),
        total_pedido: Number(r?.total ?? 0),
        renglones: Number(r?.renglones ?? 0),
        monto_negado: terminado ? Number(r?.monto_negado ?? 0) : 0,
        renglones_negados: terminado ? Number(r?.renglones_negados ?? 0) : 0,
        folio_factura: folioPorId.get(p.id_pedido_alm) ?? null,
        minutos_para_listo: est.minutos,
        lugar_en_fila: est.lugar,
      };
    });
  },
  getPedidoMasUrgentePorSurtir: async () => {
    const row = await Pedido_Almacen.findOne({
      // Solo pedidos que nadie ha empezado a surtir (igual que la lista de pendientes): si no, una segunda petición
      // volvía a elegir el mismo pedido y lo asignaba otra vez
      where: { status_pedido_alm: 'CA', inicio_surtido: null },
      attributes: ['id_pedido_alm'],
      order: await ordenPorSurtir(),
      raw: true
    });

    return row?.id_pedido_alm ?? null;
  },
  porSurtir: async () => {
    return await Pedido_Almacen.findAll({
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'fecha_max_entrega_alm', 'id_agente_pedido_alm'],
      where: { status_pedido_alm: 'CA', inicio_surtido: null },
      include: [
        {
          model: Cliente_Almacen,
          attributes: ['id_interno_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm'],
        },
        {
          model: Agente_de_Venta,
          attributes: ['id_agente', 'id_empleado'],
          include: [
            {
              model: Empleado,        // Relación Agente -> Empleado
              attributes: ['id_empleado', 'ap_pat_empleado', 'nombre_empleado']
            }
          ]
        }
      ],
      order: await ordenPorSurtir(),

    });
  },
  getPedidosByClienteFacturados: async (id_cliente: string) => {
    return await Pedido_Almacen.findAll({
      attributes: ['id_pedido_alm'],
      where: {
        id_cliente_pedido_alm: id_cliente,
        status_pedido_alm: { [Op.in]: ['FA', 'CA'] }
      },
      order: [['createdAt', 'DESC']],
      limit: 3,
      raw: true
    });
  },
  pedidosEnCaptura: async (id_cliente_alm: string, id_agente?: string) => {
    const where: any = { id_cliente_pedido_alm: id_cliente_alm, status_pedido_alm: 'EC' };
    if (id_agente) where.id_agente_pedido_alm = id_agente;
    return await Pedido_Almacen.findAll({
      where,
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'createdAt'],
      order: [['createdAt', 'DESC']],
    });
  },
  // Entrega máxima de un pedido según el horario del agente. Un día puede tener varios turnos (mañana y tarde): cada uno
  // tiene su hora de recibo máx. y de entrega máx. El pedido cae en el primer turno de HOY cuyo recibo máx. todavía no
  // pasó; si ya pasaron todos (o hoy no hay horario), va al primer turno del siguiente día con horario.
  getFechaMaxEntrega: async (id_agente: string): Promise<Date> => {
    const fechaPedido = new Date();
    const diaSemana = fechaPedido.getDay(); // 0=domingo
    const horaActual = fechaPedido.toTimeString().substring(0, 8); // HH:MM:SS

    const conHora = (base: Date, hora: string) => {
      const f = new Date(base);
      const [hh, mm, ss] = String(hora).split(':').map(Number);
      f.setHours(hh || 0, mm || 0, ss || 0, 0);
      return f;
    };

    // 1. Turnos de HOY, del más temprano al más tarde
    const reglasHoy = await Prioridad_Agente_Reglas.findAll({
      where: { id_agente, dia_semana: diaSemana, activa: true },
      order: [['hora_recibo_max', 'ASC']]
    });
    const turnoHoy = reglasHoy.find(r => horaActual <= r.hora_recibo_max);
    if (turnoHoy) return conHora(fechaPedido, turnoHoy.hora_entrega_max);

    // 2. No hay turno hoy o ya pasaron todos: primer turno del siguiente día con horario
    const reglas = await Prioridad_Agente_Reglas.findAll({
      where: { id_agente, activa: true },
      order: [['dia_semana', 'ASC'], ['hora_recibo_max', 'ASC']]
    });
    if (reglas.length === 0) throw new Error('El agente no tiene reglas activas');
    const reglaSiguiente = reglas.find(r => r.dia_semana > diaSemana) || reglas[0];

    // 3. Armar la fecha de ese día a la hora de entrega del turno
    const saltoDias =
      reglaSiguiente.dia_semana > diaSemana
        ? reglaSiguiente.dia_semana - diaSemana
        : 7 - diaSemana + reglaSiguiente.dia_semana;
    const fechaEntrega = new Date(fechaPedido);
    fechaEntrega.setDate(fechaEntrega.getDate() + saltoDias);
    return conHora(fechaEntrega, reglaSiguiente.hora_entrega_max);
  },
  // Deja anotado cuándo el pedido pasó a Capturado (si ya había fecha, la reemplaza: se volvió a capturar)
  registrarCaptura: async (id_pedido_alm: string, transaction?: Transaction) => {
    await Pedido_Almacen.update(
      { fecha_capturado_alm: new Date() },
      { where: { id_pedido_alm }, transaction },
    );
  },

  actualizarFinCapturado: async (id_pedido: string, transaction?: Transaction) => {
    const pedido = await Pedido_AlmacenRepository.getByID(id_pedido)
    if (!pedido) return null
    await Pedido_AlmacenRepository.registrarCaptura(id_pedido, transaction)


    //OBTENER FECHA MAXIMA DE ENTRAGA ALMACEN 
    const fechaMaxEntrega = await Pedido_AlmacenRepository.getFechaMaxEntrega(pedido.id_agente_pedido_alm)

    return await pedido.update({
      fecha_max_entrega_alm: fechaMaxEntrega,
      status_pedido_alm: 'CA',
      createdAt: new Date(),
    },
      { transaction })
  },

  pedidosEnCotizacion: async (id_cliente_alm: string) => {
    return await Pedido_Almacen.findAll({
      where: {
        id_cliente_pedido_alm: id_cliente_alm,
        status_pedido_alm: 'CO'
      }
    });
  },
  getByID: async (id_pedido_alm: string) => {
    return await Pedido_Almacen.findOne({
      where: { id_pedido_alm }, include: [
        {
          model: Cliente_Almacen,
          attributes: ['id_interno_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm'],
        },
        {
          model: Agente_de_Venta,
          attributes: ['id_agente', 'id_empleado'],
          include: [
            {
              model: Empleado,        // Relación Agente -> Empleado
              attributes: ['id_empleado', 'ap_pat_empleado', 'nombre_empleado']
            }
          ]
        }
      ],
    });
  },

  getByCodInterno: async (cod_int_pedido_alm: string, t?: Transaction) => {
    return await Pedido_Almacen.findOne({
      where: { cod_int_pedido_alm },
      transaction: t,
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm'],
    });
  },

  getFolioPedido: async (codigoAgente: string) => {
    const now = new Date();

    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const aa = String(now.getFullYear()).slice(2);

    const hh = String(now.getHours()).padStart(2, '0');
    const min = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const ms = String(now.getMilliseconds()).padStart(3, '0');

    const fecha = `${dd}${mm}${aa}`;
    const hora = `${hh}${min}${ss}${ms}`;
    return `${codigoAgente}_${fecha}_${hora}`;
  },
  create: async (data: ICreatePedidoAlmacen, options?: { transaction?: Transaction }) => {
    return await Pedido_Almacen.create(
      {
        id_pedido_alm: uuidv4(),
        ...data
      },
      options
    );
  },

  actualizarDetallesPedidoRepo: async (data: ActualizarDetallesPedidoRequest) => {
    console.log("DATA DESDE REPO:", data)
    return true;
  },

  // PROVISIONAL — buscar un artículo (código de barras, código interno o nombre) para ver en qué pedidos salió
  buscarArticulosParaPedidos: async (q: string) => {
    const t = (q ?? '').trim();
    if (t.length < 2) return [];
    return await dbLocal.query<any>(`
      SELECT id_artic, cod_int_artic, TRIM(cod_barr_artic) AS cod_barr_artic, des_artic
      FROM articulo
      WHERE TRIM(cod_barr_artic) = :t OR cod_int_artic::text = :t OR des_artic ILIKE :q
      ORDER BY des_artic ASC
      LIMIT 20`,
      { replacements: { t, q: `%${t.replace(/\s+/g, '%')}%` }, type: QueryTypes.SELECT });
  },

  // PROVISIONAL — pedidos en los que va un artículo, con lo pedido, surtido (lotes), chequeado y la salida del kardex
  getPedidosDeArticulo: async (params: {
    id_articulo: string; fecha_inicio?: string; fecha_fin?: string; status?: string; solo_salidos?: boolean;
  }) => {
    const filtros: string[] = ['d.id_articulo = :id_articulo'];
    const replacements: any = { id_articulo: params.id_articulo };
    if (params.fecha_inicio && params.fecha_fin) {
      filtros.push('p."createdAt" BETWEEN :ini AND :fin');
      replacements.ini = new Date(`${params.fecha_inicio}T00:00:00.000`);
      replacements.fin = new Date(`${params.fecha_fin}T23:59:59.999`);
    }
    if (params.status) { filtros.push('p.status_pedido_alm = :status'); replacements.status = params.status; }
    if (params.solo_salidos) filtros.push('(COALESCE(c.chequeada, 0) > 0 OR COALESCE(k.salida, 0) > 0)');

    const filas = await dbLocal.query<any>(`
      SELECT p.id_pedido_alm, p.cod_int_pedido_alm, p.status_pedido_alm, p."createdAt" AS fecha,
             p.fecha_facturado_pedido_alm AS fecha_facturado,
             COALESCE(ca.nom_corto_cliente_alm, ca.razon_social_cliente_alm) AS cliente,
             d.cant_pedida,
             COALESCE(l.surtida, 0)   AS surtidas,
             COALESCE(c.chequeada, 0) AS chequeadas,
             COALESCE(k.salida, 0)    AS kardex,
             l.lotes
      FROM detalle_pedido_almacen d
      JOIN pedido_almacen p ON p.id_pedido_alm = d.id_pedido_almacen
      LEFT JOIN cliente_almacen ca ON ca.id_cliente_alm = p.id_cliente_pedido_alm
      LEFT JOIN LATERAL (
        SELECT SUM(x.cantidad) AS surtida,
               STRING_AGG(TRIM(las.numero_lote_sucursal) || ' ×' || x.cantidad, ', ') AS lotes
        FROM detalle_pedido_almacen_lote x
        LEFT JOIN lote_articulo_sucursal las ON las.id_lote_sucursal = x.id_lote_sucursal
        WHERE x.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen) l ON true
      LEFT JOIN LATERAL (SELECT SUM(x.cant_chequeada) AS chequeada FROM detalle_pedido_almacen_chequeo x
                         WHERE x.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen AND x.estado <> 'CANCELADO') c ON true
      LEFT JOIN LATERAL (SELECT SUM(kx.cantidad_movimiento) AS salida FROM kardex_movimientos_articulos kx
                         WHERE kx.id_pedido = d.id_pedido_almacen AND kx.id_articulo = d.id_articulo
                           AND kx.tipo_movimiento = 'VENTA') k ON true
      WHERE ${filtros.join(' AND ')}
      ORDER BY p."createdAt" DESC
      LIMIT 500`,
      { replacements, type: QueryTypes.SELECT });

    return filas.map(f => ({
      id_pedido_alm: f.id_pedido_alm,
      cod_int_pedido_alm: f.cod_int_pedido_alm,
      status: f.status_pedido_alm,
      fecha: f.fecha,
      fecha_facturado: f.fecha_facturado ?? null,
      cliente: String(f.cliente ?? '').trim(),
      pedidas: Number(f.cant_pedida) || 0,
      surtidas: Number(f.surtidas) || 0,
      chequeadas: Number(f.chequeadas) || 0,
      kardex: Number(f.kardex) || 0,
      lotes: f.lotes ?? '',
    }));
  },

  // GESTIÓN — lista con rango de fechas, status y búsqueda
  // ══════════════════════════════════════════════════════════════════════════
  getListaGestion: async (params: {
    fecha_inicio?: string;
    fecha_fin?: string;
    status?: string;
    busqueda?: string;
    page?: number;
    limit?: number;
    excluir_finalizados?: boolean;
    id_agente?: string;
  }) => {
    const { page = 1, limit = 50 } = params;
    // Con un término de búsqueda (folio o cliente) se busca en TODA la tabla: no aplica la vista por defecto de
    // "solo Capturado y Surtiendo". Las fechas, el estatus y el agente solo cuentan si se eligieron a propósito.
    const busqueda = (params.busqueda ?? '').trim();
    const modoBusqueda = busqueda.length > 0;
    const fecha_inicio = params.fecha_inicio;
    const fecha_fin = params.fecha_fin;
    const status = params.status;
    const excluir_finalizados = modoBusqueda ? undefined : params.excluir_finalizados;
    const id_agente = params.id_agente;
    const offset = (page - 1) * limit;
    const porAtender = status === 'CA' || status === 'SU' || (!status && !!excluir_finalizados);

    const where: any = {};
    if (fecha_inicio && fecha_fin) {
      where.createdAt = {
        [Op.between]: [
          new Date(`${fecha_inicio}T00:00:00.000`),
          new Date(`${fecha_fin}T23:59:59.999`),
        ],
      };
    }
    if (status) {
      where.status_pedido_alm = status;
    } else if (excluir_finalizados) {
      // Vista por defecto de Gestión de Pedidos ("Todos los estatus"): solo lo que está en
      // surtido — Capturado y Surtiendo. Los demás se ven eligiendo su estatus en el filtro.
      where.status_pedido_alm = { [Op.in]: ['CA', 'SU'] };
    }
    if (id_agente) {
      where.id_agente_pedido_alm = id_agente;
    }
    if (busqueda) {
      const q = busqueda.replace(/'/g, "''");
      where[Op.or] = [
        literal(`"Pedido_Almacen"."cod_int_pedido_alm" ILIKE '%${q}%'`),
        literal(`EXISTS (SELECT 1 FROM cliente_almacen ca WHERE ca.id_cliente_alm = "Pedido_Almacen".id_cliente_pedido_alm AND (ca.nom_corto_cliente_alm ILIKE '%${q}%' OR ca.razon_social_cliente_alm ILIKE '%${q}%'))`),
      ];
    }

    // Cuántos pedidos tiene cada agente con los MISMOS filtros (fechas, estatus, búsqueda), sin contar el agente elegido,
    // para que las tarjetas de los demás agentes sigan visibles. Solo salen los agentes que tienen pedidos.
    const { id_agente_pedido_alm: _sinAgente, ...whereSinAgente } = where;
    const porAgente = await Pedido_Almacen.findAll({
      where: whereSinAgente,
      attributes: ['id_agente_pedido_alm', [literal('COUNT(*)'), 'n']],
      group: ['id_agente_pedido_alm'],
      raw: true,
    }) as any[];
    const idsAgentes = porAgente.map(g => g.id_agente_pedido_alm).filter(Boolean);
    const agentesInfo = idsAgentes.length
      ? await Agente_de_Venta.findAll({
          where: { id_agente: { [Op.in]: idsAgentes } },
          attributes: ['id_agente', 'cod_identi_agente'],
          include: [{ model: Empleado, as: 'empleado', attributes: ['nombre_empleado', 'ap_pat_empleado'] }],
        })
      : [];
    const conteo_agentes = porAgente
      .filter(g => g.id_agente_pedido_alm)
      .map(g => {
        const a: any = agentesInfo.find((x: any) => x.id_agente === g.id_agente_pedido_alm);
        const nombre = a?.empleado ? `${a.empleado.nombre_empleado} ${a.empleado.ap_pat_empleado}`.trim() : (a?.cod_identi_agente ?? 'Agente');
        return { id_agente: g.id_agente_pedido_alm as string, nombre, total: Number(g.n) || 0 };
      })
      .sort((x, y) => y.total - x.total || x.nombre.localeCompare(y.nombre));

    const { count, rows } = await Pedido_Almacen.findAndCountAll({
      where,
      attributes: [
        'id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'tipo_pedido_alm',
        'origen_pedido', 'vale_pagado', 'comentario_vale', 'createdAt', 'inicio_surtido', 'fecha_max_entrega_alm', 'fecha_entrega_al_cliente',
        'fecha_facturado_pedido_alm',
        // Cuándo pasó a Capturado (null en pedidos anteriores a este campo: ahí se usa createdAt)
        ['fecha_capturado_alm', 'fecha_capturado'],
      ],
      include: [
        {
          model: Cliente_Almacen,
          as: 'cliente',
          required: false,
          attributes: ['id_cliente_alm', 'id_interno_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm', 'rfc_cliente_alm', 'id_lista_precio_cliente_alm'],
        },
        {
          model: Agente_de_Venta,
          as: 'agente',
          required: false,
          attributes: ['cod_identi_agente'],
          include: [{ model: Empleado, as: 'empleado', attributes: ['nombre_empleado', 'ap_pat_empleado'] }],
        },
        {
          model: Empleado,
          as: 'empleado_vale',
          required: false,
          attributes: ['id_empleado', 'nombre_empleado', 'ap_pat_empleado'],
        },
        {
          model: Detalle_Pedido_Almacen,
          attributes: ['id_detalle_pedido_almacen', 'cant_pedida', 'precio_venta', 'es_oferta'],
          include: [{ model: Articulo, attributes: ['id_artic', 'cod_int_artic', 'des_artic', 'cod_barr_artic'] }],
        },
      ],
      order: (modoBusqueda
        // Búsqueda: lo más reciente primero
        ? [['createdAt', 'DESC']]
        : [
          // Pedidos por atender (Capturado / Surtiendo): los de agente (AGE) siempre arriba, como en la cola de surtido.
          // En el historial de otros estatus no se aplica.
          ...(porAtender ? [[literal(`CASE WHEN "Pedido_Almacen".tipo_pedido_alm = 'AGE' THEN 0 ELSE 1 END`), 'ASC'] as any] : []),
          [literal(`CASE WHEN "Pedido_Almacen".fecha_max_entrega_alm IS NULL THEN 1 ELSE 0 END`), 'ASC'],
          ['fecha_max_entrega_alm', 'ASC'],
          ['createdAt', 'DESC'],
        ]) as any,
      limit,
      offset,
      distinct: true,
    });

    return { total: count, pagina: page, porPagina: limit, data: rows, conteo_agentes };
  },

  // ══════════════════════════════════════════════════════════════════════════
  // RESUMEN por status en rango de fechas
  // ══════════════════════════════════════════════════════════════════════════
  getResumenPorStatus: async (fecha_inicio: string, fecha_fin: string) => {
    const rows = await Pedido_Almacen.findAll({
      where: {
        createdAt: {
          [Op.between]: [
            new Date(`${fecha_inicio}T00:00:00.000`),
            new Date(`${fecha_fin}T23:59:59.999`),
          ],
        },
      },
      attributes: ['status_pedido_alm', [dbLocal.fn('COUNT', dbLocal.col('id_pedido_alm')), 'total']],
      group: ['status_pedido_alm'],
      raw: true,
    }) as any[];

    const resumen: Record<string, number> = {};
    for (const r of rows) resumen[r.status_pedido_alm] = Number(r.total);
    return resumen;
  },

  // ══════════════════════════════════════════════════════════════════════════
  // HISTORIAL POR FECHA — todos los pedidos de un día específico
  // ══════════════════════════════════════════════════════════════════════════
  getAllByFecha: async (fecha: string) => {
    const inicio = new Date(`${fecha}T00:00:00.000`);
    const fin = new Date(`${fecha}T23:59:59.999`);

    return await Pedido_Almacen.findAll({
      where: {
        createdAt: { [Op.between]: [inicio, fin] },
      },
      attributes: [
        'id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'tipo_pedido_alm',
        'createdAt', 'inicio_surtido', 'fecha_max_entrega_alm', 'fecha_entrega_al_cliente',
      ],
      include: [
        {
          model: Cliente_Almacen,
          attributes: ['id_interno_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm'],
        },
        {
          model: Agente_de_Venta,
          attributes: ['cod_identi_agente'],
          include: [{ model: Empleado, attributes: ['nombre_empleado', 'ap_pat_empleado'] }],
        },
      ],
      order: [['createdAt', 'DESC']],
    });
  },

  // ══════════════════════════════════════════════════════════════════════════
  // RESUMEN COMPLETO del pedido:
  //   cabecera + detalles (surtido/chequeo/lotes) + empaque (bultos) + entrega
  // ══════════════════════════════════════════════════════════════════════════
  getResumenCompleto: async (id_pedido_alm: string) => {
    // 1. Cabecera
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, {
      include: [
        {
          model: Cliente_Almacen,
          attributes: ['id_interno_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm'],
        },
        {
          model: Agente_de_Venta,
          attributes: ['id_agente', 'cod_identi_agente'],
          include: [{ model: Empleado, attributes: ['nombre_empleado', 'ap_pat_empleado', 'ap_mat_empleado'] }],
        },
      ],
    });
    if (!pedido) return null;

    // 2. Detalles con artículo + asignaciones(surtidor) + chequeos(chequeador) + lotes
    const detalles = await Detalle_Pedido_Almacen.findAll({
      where: { id_pedido_almacen: id_pedido_alm },
      include: [
        {
          model: Articulo,
          attributes: ['cod_int_artic', 'des_artic', 'cod_barr_artic'],
        },
        {
          model: Detalle_Pedido_Almacen_Asignacion,
          as: 'asignaciones',
          required: false,
          include: [{
            model: Empleado,
            as: 'surtidor',
            attributes: ['nombre_empleado', 'ap_pat_empleado'],
          }],
        },
        {
          model: Detalle_Pedido_Almacen_Chequeo,
          as: 'chequeos',
          required: false,
          include: [{
            model: Empleado,
            attributes: ['nombre_empleado', 'ap_pat_empleado'],
          }],
        },
        {
          model: Detalle_Pedido_Almacen_Lote,
          as: 'lotes',
          required: false,
          include: [{
            model: Lote_Articulo_Sucursal,
            as: 'lote_articulo_sucursal',
            attributes: ['numero_lote_sucursal', 'fecha_venci_lote_sucursal'],
          }],
        },
      ],
    });

    // 3. Empaque + bultos
    const empaque = await Pedido_Almacen_Empaque.findOne({
      where: { id_pedido_almacen: id_pedido_alm },
      include: [
        {
          model: Empleado,
          as: 'empleado_empaco',
          attributes: ['nombre_empleado', 'ap_pat_empleado'],
        },
        {
          model: Bulto_Pedido,
          as: 'bultos',
          attributes: ['id_bulto', 'cod_bulto', 'tipo_bulto', 'num_bulto', 'total_bulto', 'escaneado'],
          order: [['num_bulto', 'ASC']],
        },
      ],
    });

    // 4. Entrega (llegar vía bultos → entrega_pedido_detalle → entrega_pedido)
    let entrega: Entrega_Pedido | null = null;
    if (empaque) {
      const bultoIds = (empaque.bultos ?? []).map(b => b.id_bulto);
      if (bultoIds.length > 0) {
        const detEnt = await Entrega_Pedido_Detalle.findOne({
          where: { id_bulto: bultoIds[0] },
          include: [{
            model: Entrega_Pedido,
            as: 'entrega',
            include: [
              {
                model: Agente_de_Venta,
                as: 'agente',
                attributes: ['id_agente'],
                include: [{ model: Empleado, attributes: ['nombre_empleado', 'ap_pat_empleado'] }],
              },
              {
                model: Cliente_Almacen,
                as: 'cliente',
                attributes: ['razon_social_cliente_alm', 'nom_corto_cliente_alm'],
              },
            ],
          }],
        });
        entrega = (detEnt as any)?.entrega ?? null;
      }
    }

    return { pedido, detalles, empaque, entrega };
  },

  // ══════════════════════════════════════════════════════════════════════════
  // HOJA DE SURTIDO — datos completos para imprimir la hoja de picking
  // ══════════════════════════════════════════════════════════════════════════
  getHojaSurtido: async (id_pedido_alm: string, id_empresa: string) => {
    // Cabecera del pedido
    const cabecera = await dbLocal.query<any>(`
      SELECT
        pa.id_pedido_alm,
        pa.cod_int_pedido_alm,
        pa.status_pedido_alm,
        pa.origen_pedido,
        pa."createdAt" AS fecha_pedido,
        pa.inicio_surtido,
        pa.fin_surtido,
        ca.id_interno_cliente_alm,
        ca.razon_social_cliente_alm,
        ca.nom_corto_cliente_alm,
        CONCAT(ea.nombre_empleado, ' ', ea.ap_pat_empleado) AS nombre_agente,
        CONCAT(es.nombre_empleado, ' ', es.ap_pat_empleado) AS nombre_surtidor,
        CONCAT(ev.nombre_empleado, ' ', ev.ap_pat_empleado) AS nombre_empleado_vale
      FROM pedido_almacen pa
      LEFT JOIN cliente_almacen ca ON ca.id_cliente_alm = pa.id_cliente_pedido_alm
      LEFT JOIN agente_de_venta av ON av.id_agente = pa.id_agente_pedido_alm
      LEFT JOIN empleado ea ON ea.id_empleado = av.id_empleado
      LEFT JOIN empleado ev ON ev.id_empleado = pa.id_empleado_vale
      LEFT JOIN (
        SELECT DISTINCT ON (dpa2.id_pedido_almacen) dpa2.id_pedido_almacen, adpa.id_usuario
        FROM detalle_pedido_almacen dpa2
        JOIN detalle_pedido_almacen_asignacion adpa ON adpa.id_detalle_pedido_almacen = dpa2.id_detalle_pedido_almacen
        ORDER BY dpa2.id_pedido_almacen, adpa.created_at ASC
      ) asig ON asig.id_pedido_almacen = pa.id_pedido_alm
      LEFT JOIN empleado es ON es.id_empleado = asig.id_usuario
      WHERE pa.id_pedido_alm = :id_pedido_alm
      LIMIT 1
    `, { type: QueryTypes.SELECT, replacements: { id_pedido_alm } });

    if (!cabecera.length) return null;

    // Items ordenados por ubicación (1 fila por detalle, JOIN de ubicación con DISTINCT ON para evitar duplicados)
    const items = await dbLocal.query<any>(`
      SELECT
        dpa.id_detalle_pedido_almacen,
        dpa.cant_pedida,
        a.id_artic,
        a.cod_int_artic,
        a.cod_barr_artic,
        a.des_artic,
        CONCAT_WS('-', us.pasillo_ub, us.anaquel_ub, us.nivel_ub, us.posicion_ub) AS ubicacion,
        us.tarima_ub,
        us.tipo_ubicacion,
        COALESCE(
          (SELECT SUM(sul.cantidad) FROM stock_ubicacion_lote sul
           WHERE sul.id_articulo = a.id_artic AND sul.id_empresa_sucursal = :id_empresa),
          0
        ) AS existencia_total
      FROM detalle_pedido_almacen dpa
      JOIN articulo a ON a.id_artic = dpa.id_articulo
      LEFT JOIN (
        SELECT DISTINCT ON (id_articulo, id_empresa_sucursal) id_articulo, id_empresa_sucursal, id_ubicacion_default
        FROM articulo_ubicacion_default
        ORDER BY id_articulo, id_empresa_sucursal
      ) aud ON aud.id_articulo = a.id_artic AND aud.id_empresa_sucursal = :id_empresa
      LEFT JOIN ubicacion_sucursal us ON us.id_ubicacion_sucursal = aud.id_ubicacion_default
      WHERE dpa.id_pedido_almacen = :id_pedido_alm
      -- Orden natural: anaquel/nivel/posición como número (1, 2, 9, 10 y no 1, 10, 2, 9)
      ORDER BY us.pasillo_ub NULLS LAST, NULLIF(regexp_replace(us.anaquel_ub, '[^0-9]', '', 'g'), '')::int NULLS LAST, us.anaquel_ub NULLS LAST, NULLIF(regexp_replace(us.nivel_ub, '[^0-9]', '', 'g'), '')::int NULLS LAST, us.nivel_ub NULLS LAST, NULLIF(regexp_replace(us.posicion_ub, '[^0-9]', '', 'g'), '')::int NULLS LAST, us.posicion_ub NULLS LAST
    `, { type: QueryTypes.SELECT, replacements: { id_pedido_alm, id_empresa } });

    // Lotes asignados por detalle
    const lotes = await dbLocal.query<any>(`
      SELECT
        dpal.id_detalle_pedido_almacen,
        dpal.cantidad,
        las.id_lote_sucursal,
        las.numero_lote_sucursal,
        las.fecha_venci_lote_sucursal,
        las.migracion,
        dpal.lote_factura_numero,
        dpal.lote_factura_fecha,
        COALESCE(
          (SELECT SUM(sul.cantidad) FROM stock_ubicacion_lote sul
           WHERE sul.id_lote = las.id_lote_sucursal),
          0
        ) AS existencia_lote
      FROM detalle_pedido_almacen_lote dpal
      JOIN lote_articulo_sucursal las ON las.id_lote_sucursal = dpal.id_lote_sucursal
      WHERE dpal.id_detalle_pedido_almacen IN (
        SELECT id_detalle_pedido_almacen FROM detalle_pedido_almacen WHERE id_pedido_almacen = :id_pedido_alm
      )
    `, { type: QueryTypes.SELECT, replacements: { id_pedido_alm } });

    // Agrupar lotes por detalle
    const lotesPorDetalle = new Map<string, any[]>();
    for (const l of lotes) {
      if (!lotesPorDetalle.has(l.id_detalle_pedido_almacen)) {
        lotesPorDetalle.set(l.id_detalle_pedido_almacen, []);
      }
      lotesPorDetalle.get(l.id_detalle_pedido_almacen)!.push(l);
    }

    const itemsConLotes = items.map((item: any) => ({
      ...item,
      lotes: lotesPorDetalle.get(item.id_detalle_pedido_almacen) ?? [],
    }));

    return { cabecera: cabecera[0], items: itemsConLotes };
  },
};
