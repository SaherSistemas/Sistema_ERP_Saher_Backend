import CorteCaja from "../../models/Caja/Corte_Caja";
import { isUUID } from "../../utils/validaciones";
import {
  ICreateOrUpdateCorteCaja,
} from "../../interface/Caja/Corte_Caja.interface";
import { v4 as uuidv4 } from "uuid";
import Venta from "../../models/Venta/Venta";
import Venta_Pago from "../../models/Venta/Venta_Pago";
import { QueryTypes, Transaction } from "sequelize";
import { dbLocal } from "../../config/db";
import Metodo_de_Pago from "../../models/Caja/Metodo_de_Pago";
import Movimiento_Caja from "../../models/Caja/Movimiento_Caja";
import Caja from "../../models/Caja/Caja";

export const CorteCajaRepository = {
  getAll: async () => {
    return await CorteCaja.findAll();
  },

  getAllByCaja: async (id_caja: string) => {
    return await CorteCaja.findAll({
      where: { id_caja },
      include: [
        {
          model: Caja,
          attributes: ["nombre_caja", "id_empre"],
        },
      ],
      order: [["fecha_cierre", "DESC"]],
    });
  },


  // Resumen de cada corte de una caja con lo VENDIDO (ventas no canceladas), cómo se pagó y el total en caja.
  // Los pagos guardan lo aplicado a la venta (no lo entregado), así que se pueden sumar sin que el cambio los distorsione.
  getResumenPorCaja: async (id_caja: string) => {
    return await dbLocal.query<any>(`
      SELECT c.id_corte, ca.nombre_caja, c.fecha_apertura, c.fecha_cierre, c.status_corte,
             c.monto_inicial, c.monto_final, c.monto_declarado,
             COALESCE(v.vendido, 0)        AS vendido,
             COALESCE(v.num_ventas, 0)     AS num_ventas,
             COALESCE(v.num_canceladas, 0) AS num_canceladas,
             COALESCE(v.monto_cancelado, 0) AS monto_cancelado,
             COALESCE(p.efectivo, 0)  AS efectivo,
             COALESCE(p.tarjeta, 0)   AS tarjeta,
             COALESCE(p.monedero, 0)  AS monedero,
             COALESCE(p.otros, 0)     AS otros,
             COALESCE(m.total, 0)     AS total_en_caja
      FROM corte_caja c
      JOIN caja ca ON ca.id_caja = c.id_caja
      LEFT JOIN LATERAL (
        SELECT SUM(ve.total_venta) FILTER (WHERE ve.status_venta <> 'CANCELADA')          AS vendido,
               COUNT(*)            FILTER (WHERE ve.status_venta <> 'CANCELADA')          AS num_ventas,
               COUNT(*)            FILTER (WHERE ve.status_venta = 'CANCELADA')           AS num_canceladas,
               SUM(ve.total_venta) FILTER (WHERE ve.status_venta = 'CANCELADA')           AS monto_cancelado
        FROM venta ve WHERE ve.id_corte = c.id_corte
      ) v ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(vp.monto) FILTER (WHERE mp.clave_metodo_pago = 'EFECTIVO')            AS efectivo,
               SUM(vp.monto) FILTER (WHERE mp.clave_metodo_pago LIKE 'TARJE%')           AS tarjeta,
               SUM(vp.monto) FILTER (WHERE mp.clave_metodo_pago = 'MONEDERO')            AS monedero,
               SUM(vp.monto) FILTER (WHERE mp.clave_metodo_pago NOT IN ('EFECTIVO', 'MONEDERO') AND mp.clave_metodo_pago NOT LIKE 'TARJE%') AS otros
        FROM venta_pago vp
        JOIN venta ve ON ve.id_venta = vp.id_venta AND ve.status_venta <> 'CANCELADA'
        JOIN metodo_de_pago mp ON mp.id_metodo_pago = vp.id_metodo_pago
        WHERE ve.id_corte = c.id_corte
      ) p ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(mc.monto_movimiento) AS total
        FROM movimiento_caja mc
        LEFT JOIN metodo_de_pago mpc ON mpc.id_metodo_pago = mc.id_metodo_pago
        WHERE mc.id_corte = c.id_corte AND (mc.id_metodo_pago IS NULL OR mpc.clave_metodo_pago = 'EFECTIVO')
      ) m ON TRUE
      WHERE c.id_caja = :id_caja
      ORDER BY c.fecha_apertura DESC
    `, { type: QueryTypes.SELECT, replacements: { id_caja } });
  },

  /**
   * Resumen para el ticket de cierre: lo que DEBE haber, sin importar cuántos retiros automáticos se hicieron.
   *  - ventas por método de pago (tarjeta separada por tipo y marca)
   *  - efectivo: fondo + ventas en efectivo − cancelaciones − retiros
   *  - total_efectivo_dia = ventas netas en efectivo del día (antes de retiros)
   *  - entregar_al_cerrar = lo que falta por retirar para dejar solo el fondo
   */
  getResumenCierre: async (id_corte: string) => {
    const [corte] = await dbLocal.query<any>(`
      SELECT c.id_corte, c.id_caja, c.fecha_apertura, c.fecha_cierre, c.status_corte, c.monto_inicial,
             ca.nombre_caja, e.nom_empre AS sucursal
      FROM corte_caja c
      JOIN caja ca ON ca.id_caja = c.id_caja
      LEFT JOIN empresa_sucursal e ON e.id_empre = ca.id_empre
      WHERE c.id_corte = :id_corte
    `, { type: QueryTypes.SELECT, replacements: { id_corte } });
    if (!corte) return null;

    const ventas = await dbLocal.query<any>(`
      SELECT COUNT(*) FILTER (WHERE status_venta <> 'CANCELADA')::int AS num_ventas,
             COALESCE(SUM(total_venta) FILTER (WHERE status_venta <> 'CANCELADA'), 0) AS total_vendido,
             COUNT(*) FILTER (WHERE status_venta = 'CANCELADA')::int AS num_canceladas,
             COALESCE(SUM(total_venta) FILTER (WHERE status_venta = 'CANCELADA'), 0) AS total_canceladas
      FROM venta WHERE id_corte = :id_corte
    `, { type: QueryTypes.SELECT, replacements: { id_corte } });

    const porMetodo = await dbLocal.query<any>(`
      SELECT mp.clave_metodo_pago AS clave, mp.nombre_metodo_pago AS nombre,
             vp.marca_tarjeta AS marca, COUNT(*)::int AS pagos, SUM(vp.monto) AS monto
      FROM venta_pago vp
      JOIN venta ve ON ve.id_venta = vp.id_venta AND ve.status_venta <> 'CANCELADA'
      JOIN metodo_de_pago mp ON mp.id_metodo_pago = vp.id_metodo_pago
      WHERE ve.id_corte = :id_corte
      GROUP BY mp.clave_metodo_pago, mp.nombre_metodo_pago, vp.marca_tarjeta
      ORDER BY mp.nombre_metodo_pago, vp.marca_tarjeta
    `, { type: QueryTypes.SELECT, replacements: { id_corte } });

    // Movimientos que tocan el cajón (efectivo o sin método = fondo inicial)
    const movs = await dbLocal.query<any>(`
      SELECT mc.tipo_movimiento, mc.concepto_movimiento, mc.monto_movimiento, mc.referencia, mc."createdAt" AS fecha
      FROM movimiento_caja mc
      LEFT JOIN metodo_de_pago mp ON mp.id_metodo_pago = mc.id_metodo_pago
      WHERE mc.id_corte = :id_corte AND (mc.id_metodo_pago IS NULL OR mp.clave_metodo_pago = 'EFECTIVO')
      ORDER BY mc."createdAt"
    `, { type: QueryTypes.SELECT, replacements: { id_corte } });

    const n = (v: any) => Math.round(Number(v ?? 0) * 100) / 100;
    const suma = (f: (m: any) => boolean) => n(movs.filter(f).reduce((a: number, m: any) => a + Number(m.monto_movimiento), 0));

    const esFondo = (m: any) => m.concepto_movimiento === 'FONDO INICIAL';
    const esVenta = (m: any) => m.concepto_movimiento === 'VENTA';
    const esCancel = (m: any) => m.concepto_movimiento === 'CANCELACION DE VENTA';
    // Retiro automático = el que genera el sistema al pasar el límite de la caja (su referencia empieza con RETIRO AUTOM)
    const esRetiroAuto = (m: any) =>
      m.concepto_movimiento === 'RETIRO PARCIAL' && String(m.referencia ?? '').toUpperCase().startsWith('RETIRO AUTOM');
    const esDevol = (m: any) => m.concepto_movimiento === 'DEVOLUCION DE VENTA';
    const esOtro = (m: any) => !esFondo(m) && !esVenta(m) && !esCancel(m) && !esRetiroAuto(m) && !esDevol(m);

    const fondo = n(corte.monto_inicial);
    const ventasEfectivo = suma(esVenta);
    const cancelaciones = suma(esCancel); // negativo
    const retirosAuto = suma(esRetiroAuto); // negativo
    const devoluciones = suma(esDevol); // negativo: ventas de cortes anteriores devueltas hoy
    const otros = suma(esOtro); // retiros/depósitos manuales (con signo)
    const efectivoEsperado = n(fondo + ventasEfectivo + cancelaciones + retirosAuto + devoluciones + otros);
    const totalEfectivoDia = n(ventasEfectivo + cancelaciones);

    const tarjeta = porMetodo.filter((m: any) => String(m.clave).startsWith('TARJE'));
    const totalTarjeta = n(tarjeta.reduce((a: number, m: any) => a + Number(m.monto), 0));
    const otrosMetodos = porMetodo.filter((m: any) => m.clave !== 'EFECTIVO' && !String(m.clave).startsWith('TARJE'));

    return {
      corte: {
        id_corte: corte.id_corte,
        caja: corte.nombre_caja,
        sucursal: corte.sucursal,
        fecha_apertura: corte.fecha_apertura,
        fecha_cierre: corte.fecha_cierre,
        abierto: corte.status_corte === true,
      },
      ventas: {
        num_ventas: ventas[0]?.num_ventas ?? 0,
        total_vendido: n(ventas[0]?.total_vendido),
        num_canceladas: ventas[0]?.num_canceladas ?? 0,
        total_canceladas: n(ventas[0]?.total_canceladas),
      },
      por_metodo: porMetodo.map((m: any) => ({ ...m, monto: n(m.monto) })),
      total_tarjeta: totalTarjeta,
      otros_metodos: otrosMetodos.map((m: any) => ({ nombre: m.nombre, monto: n(m.monto) })),
      efectivo: {
        fondo_inicial: fondo,
        ventas_efectivo: ventasEfectivo,
        cancelaciones,
        retiros_automaticos: retirosAuto,
        devoluciones,
        num_devoluciones: movs.filter(esDevol).length,
        num_retiros_automaticos: movs.filter(esRetiroAuto).length,
        otros_movimientos: otros,
        detalle_retiros_automaticos: movs
          .filter(esRetiroAuto)
          .map((m: any) => ({ monto: n(m.monto_movimiento), fecha: m.fecha })),
        // Retiros especiales: los que hace una persona (gastos, pagos, retiros manuales)
        retiros_especiales: suma((m: any) => esOtro(m) && Number(m.monto_movimiento) < 0),
        num_retiros_especiales: movs.filter((m: any) => esOtro(m) && Number(m.monto_movimiento) < 0).length,
        detalle_retiros_especiales: movs
          .filter((m: any) => esOtro(m) && Number(m.monto_movimiento) < 0)
          .map((m: any) => ({ concepto: m.concepto_movimiento, referencia: m.referencia, monto: n(m.monto_movimiento), fecha: m.fecha })),
        depositos: suma((m: any) => esOtro(m) && Number(m.monto_movimiento) > 0),
        detalle_depositos: movs
          .filter((m: any) => esOtro(m) && Number(m.monto_movimiento) > 0)
          .map((m: any) => ({ concepto: m.concepto_movimiento, referencia: m.referencia, monto: n(m.monto_movimiento), fecha: m.fecha })),
        total_efectivo_dia: totalEfectivoDia,
        efectivo_esperado_en_caja: efectivoEsperado,
        // Todo el efectivo del día menos lo ya retirado: lo que se entrega al cerrar dejando el fondo
        entregar_al_cerrar: n(Math.max(efectivoEsperado - fondo, 0)),
      },
    };
  },

  getCorteAbiertoByCaja: async (id_caja: string) => {
    return await CorteCaja.findOne({
      where: {
        id_caja,
        status_corte: true
      },
      order: [["fecha_apertura", "DESC"]],
    });
  },

  getCortesAbiertosporEmpresa: async (id_empre: string) => {
    return await CorteCaja.findAll({
      where: { status_corte: true },
      include: [{
        model: Caja,
        attributes: ['nombre_caja', 'id_empre'],
        where: { id_empre, activa: true },
        required: true,
      }],
      order: [['fecha_apertura', 'DESC']],
    });
  },

  getByIDFlexible: async (id_corte: string) => {
    if (isUUID(id_corte)) {
      return await CorteCaja.findByPk(id_corte);
    } else {
      return await CorteCaja.findOne({
        where: { id_caja: id_corte },
      });
    }
  },

  getCantidadCortesPorCaja: async (id_caja: string) => {
    return await CorteCaja.count({
      where: { id_caja },
    });
  },

  createCorteCaja: async (
    id_caja: string,
    id_usuario_apertura: string,
    monto_inicial: number,
    options?: { transaction?: Transaction }

  ) => {
    return await CorteCaja.create({
      id_corte: uuidv4(),
      fecha_apertura: new Date(),
      status_corte: true,
      id_caja: id_caja,
      id_usuario_apertura: id_usuario_apertura,
      monto_inicial: monto_inicial,
    });
  },

  updateCierreCorteCaja: async (
    id_corte: string,
    data: ICreateOrUpdateCorteCaja
  ) => {
    if (!id_corte) throw new Error("id_corte es undefined");

    const dataActualizada = {
      ...data,
      fecha_cierre: new Date(),
      status_corte: false,
    };

    return await CorteCaja.update(dataActualizada, {
      where: { id_corte },
    });
  },

  updateCorteCaja: async (
    id_caja: string,
    id_usuario_cierre: string,
    monto_declarado?: number | null,
    id_corte?: string | null
  ) => {
    const t = await dbLocal.transaction();

    try {
      const corte = await CorteCaja.findOne({
        where: id_corte ? { id_caja, status_corte: true, id_corte } : { id_caja, status_corte: true },
        order: [["fecha_apertura", "DESC"]], // si hay varios abiertos, el más reciente
        transaction: t
      });

      if (!corte) {
        throw new Error("No hay un corte abierto para esta caja.");
      }

      // Total vendido (ventas no canceladas, todos los métodos de pago)
      const [vend] = await dbLocal.query<{ total: string }>(
        `SELECT COALESCE(SUM(vp.monto), 0) AS total
         FROM venta_pago vp
         JOIN venta ve ON ve.id_venta = vp.id_venta AND ve.status_venta <> 'CANCELADA'
         WHERE ve.id_corte = :id_corte`,
        { type: QueryTypes.SELECT, replacements: { id_corte: corte.id_corte }, transaction: t }
      );
      const totalVendido = Number(vend?.total ?? 0);

      // Efectivo que debe haber en el cajón: fondo + ventas/cancelaciones/retiros/depósitos en efectivo
      const [caj] = await dbLocal.query<{ total: string }>(
        `SELECT COALESCE(SUM(m.monto_movimiento), 0) AS total
         FROM movimiento_caja m
         LEFT JOIN metodo_de_pago mp ON mp.id_metodo_pago = m.id_metodo_pago
         WHERE m.id_corte = :id_corte AND (m.id_metodo_pago IS NULL OR mp.clave_metodo_pago = 'EFECTIVO')`,
        { type: QueryTypes.SELECT, replacements: { id_corte: corte.id_corte }, transaction: t }
      );
      const montoFinal = Number(caj?.total ?? 0);

      // Movimientos manuales y retiros (sin ventas, cancelaciones ni fondo)
      const [mov] = await dbLocal.query<{ total: string }>(
        `SELECT COALESCE(SUM(m.monto_movimiento), 0) AS total
         FROM movimiento_caja m
         LEFT JOIN metodo_de_pago mp ON mp.id_metodo_pago = m.id_metodo_pago
         WHERE m.id_corte = :id_corte AND (m.id_metodo_pago IS NULL OR mp.clave_metodo_pago = 'EFECTIVO')
           AND m.concepto_movimiento NOT IN ('VENTA', 'CANCELACION DE VENTA', 'FONDO INICIAL', 'APERTURA DE CAJA', 'CIERRE DE CAJA')`,
        { type: QueryTypes.SELECT, replacements: { id_corte: corte.id_corte }, transaction: t }
      );
      const totalMovimientos = Number(mov?.total ?? 0);
      const totalVentasCaja = totalVendido;

      corte.id_usuario_cierre = id_usuario_cierre;
      // El cierre ya no cuenta billetes: el sistema indica lo que debe haber. Solo se guarda si alguien lo declara.
      corte.monto_declarado = (monto_declarado ?? null) as any;
      corte.total_venta = totalVentasCaja;
      corte.total_movimientos = totalMovimientos;
      corte.monto_final = montoFinal;
      corte.fecha_cierre = new Date();
      corte.status_corte = false;

      await corte.save({ transaction: t });
      await t.commit();

      return corte;

    } catch (e) {
      await t.rollback();
      throw e;
    }
  },



};
