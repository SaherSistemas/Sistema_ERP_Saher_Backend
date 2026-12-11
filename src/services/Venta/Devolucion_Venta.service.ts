import { QueryTypes } from "sequelize";
import { dbLocal } from "../../config/db";
import { JwtPayloadCustom } from "../../middleware/auth";
import CorteCaja from "../../models/Caja/Corte_Caja";
import Solicitud_Autorizacion from "../../modules/Facturas/model/Solicitud_Autorizacion.model";
import { AutorizacionesService, AutorizacionError } from "../../modules/Facturas/services/Autorizaciones.service";
import { VentaService } from "./Venta.service";

// Devolución de una venta del mostrador cuyo corte YA se cerró.
// Reglas del negocio:
//  - La pide el empleado y la autoriza un administrador (misma bandeja de notificaciones que los cambios de precio).
//  - Si la venta ya se facturó, no se puede devolver.
//  - Todo se devuelve en EFECTIVO, aunque se haya pagado con tarjeta (el monedero no es efectivo y no se devuelve aquí).
//  - El corte cerrado NO se toca: el retiro de efectivo se anota en el corte abierto de hoy.

export const folioVenta = (id_venta: string) => String(id_venta).slice(0, 8).toUpperCase();

const err = (status: number, message: string) => new AutorizacionError(status, message);

type FilaVenta = {
  id_venta: string;
  id_empre: string;
  id_corte: string | null;
  status_venta: string;
  total_venta: string;
  fecha: Date;
  corte_cerrado: boolean | null;
  facturada: string | null; // 'true' | 'false' | null (null = la columna aún no existe)
};

async function cargarVenta(id_venta: string): Promise<FilaVenta | null> {
  const [v] = await dbLocal.query<FilaVenta>(
    `SELECT v.id_venta, v.id_empre, v.id_corte, v.status_venta::text AS status_venta, v.total_venta,
            v."createdAt" AS fecha, (c.status_corte = false) AS corte_cerrado,
            (to_jsonb(v)->>'facturada') AS facturada
     FROM venta v
     LEFT JOIN corte_caja c ON c.id_corte = v.id_corte
     WHERE v.id_venta = :id_venta`,
    { type: QueryTypes.SELECT, replacements: { id_venta } }
  );
  return v ?? null;
}

/** true si la venta ya se facturó (columna venta.facturada; mientras no exista, nada está facturado). */
export const ventaFacturada = (v: { facturada: string | null }) => v.facturada === "true";

/** Efectivo que se entrega al cliente: todo lo pagado menos lo que fue con monedero. */
async function efectivoADevolver(id_venta: string): Promise<number> {
  const [r] = await dbLocal.query<{ total: string }>(
    `SELECT COALESCE(SUM(vp.monto), 0) AS total
     FROM venta_pago vp JOIN metodo_de_pago mp ON mp.id_metodo_pago = vp.id_metodo_pago
     WHERE vp.id_venta = :id_venta AND mp.clave_metodo_pago <> 'MONEDERO'`,
    { type: QueryTypes.SELECT, replacements: { id_venta } }
  );
  return Math.round(Number(r?.total ?? 0) * 100) / 100;
}

export type EstadoDevolucion = "DISPONIBLE" | "PENDIENTE" | "AUTORIZADA" | "RECHAZADA" | "DEVUELTA" | "FACTURADA";

export const DevolucionVentaService = {
  /** Ventas de cortes cerrados (últimos días) para elegir cuál devolver, con el estado de su solicitud. */
  buscar: async (p: { id_empre: string; q?: string; dias?: number }) => {
    const q = (p.q ?? "").trim();
    const dias = Math.min(Math.max(Number(p.dias) || 30, 1), 90);
    const filas = await dbLocal.query<any>(
      `SELECT v.id_venta, v.total_venta, v.status_venta::text AS status_venta, v."createdAt" AS fecha,
              (to_jsonb(v)->>'facturada') AS facturada,
              (SELECT string_agg(trim(a.des_artic) || ' x' || dv.cantidad, ', ')
                 FROM detalle_venta dv JOIN articulo a ON a.id_artic = dv.id_artic WHERE dv.id_venta = v.id_venta) AS articulos,
              (SELECT string_agg(DISTINCT mp.nombre_metodo_pago, ', ')
                 FROM venta_pago vp JOIN metodo_de_pago mp ON mp.id_metodo_pago = vp.id_metodo_pago WHERE vp.id_venta = v.id_venta) AS metodos,
              s.id_solicitud_autorizacion, s.estatus AS sol_estatus, s.motivo_resolucion, s.resuelto_por
       FROM venta v
       JOIN corte_caja c ON c.id_corte = v.id_corte AND c.status_corte = false
       LEFT JOIN LATERAL (
         SELECT id_solicitud_autorizacion, estatus, motivo_resolucion, resuelto_por
         FROM solicitud_autorizacion
         WHERE tipo = 'DEVOLUCION' AND datos->>'id_venta' = v.id_venta::text
         ORDER BY "createdAt" DESC LIMIT 1
       ) s ON TRUE
       WHERE v.id_empre = :id_empre
         AND v.status_venta::text IN ('CONFIRMADA', 'DEVUELTA')
         AND v."createdAt" >= now() - (:dias || ' days')::interval
         AND (:q = ''
              OR upper(left(v.id_venta::text, 8)) = upper(:q)
              OR EXISTS (SELECT 1 FROM detalle_venta dv JOIN articulo a ON a.id_artic = dv.id_artic
                         WHERE dv.id_venta = v.id_venta AND a.des_artic ILIKE '%' || :q || '%'))
       ORDER BY v."createdAt" DESC
       LIMIT 50`,
      { type: QueryTypes.SELECT, replacements: { id_empre: p.id_empre, q, dias: String(dias) } }
    );

    return filas.map((f: any) => {
      let estado: EstadoDevolucion = "DISPONIBLE";
      if (f.status_venta === "DEVUELTA") estado = "DEVUELTA";
      else if (ventaFacturada(f)) estado = "FACTURADA";
      else if (f.sol_estatus === "PEN") estado = "PENDIENTE";
      else if (f.sol_estatus === "AUT") estado = "AUTORIZADA";
      else if (f.sol_estatus === "REC") estado = "RECHAZADA";
      return {
        id_venta: f.id_venta,
        folio: folioVenta(f.id_venta),
        fecha: f.fecha,
        total_venta: Number(f.total_venta),
        articulos: f.articulos ?? "",
        metodos: f.metodos ?? "",
        estado,
        id_solicitud: f.id_solicitud_autorizacion ?? null,
        motivo_rechazo: estado === "RECHAZADA" ? f.motivo_resolucion ?? null : null,
        resuelto_por: f.resuelto_por ?? null,
      };
    });
  },

  /** El empleado pide la devolución: queda pendiente y les llega la alerta a los administradores. */
  solicitar: async (p: { id_venta: string; motivo: string; id_empleado: string; user?: JwtPayloadCustom }) => {
    const motivo = (p.motivo ?? "").trim();
    if (!motivo) throw err(400, "Escribe el motivo de la devolución.");
    if (!p.id_empleado) throw err(400, "Falta confirmar con el ID de empleado.");

    const v = await cargarVenta(p.id_venta);
    if (!v) throw err(404, "Venta no encontrada.");
    if (v.status_venta === "DEVUELTA") throw err(409, "Esta venta ya fue devuelta.");
    if (v.status_venta !== "CONFIRMADA") throw err(409, "Solo se pueden devolver ventas confirmadas.");
    if (!v.corte_cerrado) throw err(409, "Esa venta es de un corte abierto: cancélala desde Listado Ventas.");
    if (ventaFacturada(v)) throw err(409, "La venta ya se facturó: no se puede devolver.");

    const [abierta] = await dbLocal.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM solicitud_autorizacion
       WHERE tipo = 'DEVOLUCION' AND estatus IN ('PEN', 'AUT') AND datos->>'id_venta' = :id`,
      { type: QueryTypes.SELECT, replacements: { id: p.id_venta } }
    );
    if (abierta.n > 0) throw err(409, "Esta venta ya tiene una solicitud de devolución en curso.");

    const articulos = await dbLocal.query<{ articulo: string; cantidad: number; total_renglon: string }>(
      `SELECT trim(a.des_artic) AS articulo, dv.cantidad, dv.total_renglon
       FROM detalle_venta dv JOIN articulo a ON a.id_artic = dv.id_artic
       WHERE dv.id_venta = :id ORDER BY a.des_artic`,
      { type: QueryTypes.SELECT, replacements: { id: p.id_venta } }
    );
    const pagos = await dbLocal.query<{ metodo: string; monto: string }>(
      `SELECT mp.nombre_metodo_pago AS metodo, vp.monto
       FROM venta_pago vp JOIN metodo_de_pago mp ON mp.id_metodo_pago = vp.id_metodo_pago WHERE vp.id_venta = :id`,
      { type: QueryTypes.SELECT, replacements: { id: p.id_venta } }
    );

    const efectivo = await efectivoADevolver(p.id_venta);
    return AutorizacionesService.crearDevolucion({
      folio: folioVenta(p.id_venta),
      user: p.user,
      id_empleado: p.id_empleado,
      datos: {
        id_venta: p.id_venta,
        folio: folioVenta(p.id_venta),
        motivo,
        total_venta: Number(v.total_venta),
        efectivo_a_entregar: efectivo,
        fecha_venta: v.fecha,
        articulos: articulos.map((a) => ({ articulo: a.articulo, cantidad: Number(a.cantidad), total: Number(a.total_renglon) })),
        pagos: pagos.map((x) => ({ metodo: x.metodo, monto: Number(x.monto) })),
      },
    });
  },

  /** Ya autorizada: se entrega el efectivo, se regresa la mercancía y la venta queda "Devuelta". */
  ejecutar: async (p: { id_venta: string; id_solicitud: string; id_empleado: string; id_corte: string }) => {
    if (!p.id_empleado) throw err(400, "Falta confirmar con el ID de empleado.");
    if (!p.id_corte) throw err(400, "No hay un corte abierto: abre la caja para registrar la devolución.");

    const s = await Solicitud_Autorizacion.findByPk(p.id_solicitud);
    if (!s || s.tipo !== "DEVOLUCION" || s.datos?.id_venta !== p.id_venta) throw err(404, "Solicitud de devolución no encontrada.");
    if (s.estatus === "USA") throw err(409, "Esta devolución ya se realizó.");
    if (s.estatus !== "AUT") throw err(409, "La devolución todavía no está autorizada.");

    const corte = await CorteCaja.findByPk(p.id_corte);
    if (!corte || corte.status_corte !== true) throw err(409, "El corte de hoy no está abierto.");

    const v = await cargarVenta(p.id_venta);
    if (v && ventaFacturada(v)) throw err(409, "La venta ya se facturó: no se puede devolver.");

    const efectivo = await efectivoADevolver(p.id_venta);
    const r = await VentaService.cancelarVenta({
      id_venta: p.id_venta,
      motivo: String(s.datos?.motivo ?? "Devolución"),
      id_empleado: p.id_empleado,
      devolucion: { id_corte_actual: corte.id_corte, id_caja_actual: corte.id_caja, id_solicitud: s.id_solicitud_autorizacion, efectivo },
    });
    return { message: "Devolución registrada", efectivo_entregado: efectivo, venta: r.venta };
  },
};
