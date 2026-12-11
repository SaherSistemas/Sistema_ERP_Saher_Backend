import { QueryTypes } from "sequelize";
import { dbLocal } from "../../../config/db";
import { Detalle_Factura_Compra_ProveedorService } from "../../Finanzas/Cuentas_Por_Pagar/services/Detalle_Factura_Compra_Proveedor.service";
import { Factura_Compra_ProveedorService } from "../../Finanzas/Cuentas_Por_Pagar/services/Factura_Compra_Proveedor.service";
import { CompraDirectaService, ICompraDirectaDTO } from "../CompraDirecta/service/CompraDirecta.service";

// Entrada de mercancía en la sucursal (POS).
// Son las MISMAS facturas por recibir de compras. Cada sucursal ve lo suyo:
//   · traslados dirigidos a ella  · compras hechas para ella (incluye las compras directas que captura la propia sucursal)
// "Aplicar" = se da por recibida COMPLETA: cada renglón entra con los lotes y caducidades que trae la factura, usando la
// misma lógica del chequeo del almacén (costo promedio, inventario, kardex, estados), sin contar pieza por pieza.

const err = (status: number, message: string, extra?: Record<string, unknown>) =>
  Object.assign(new Error(message), { status, ...extra });

const ESTADOS_RECIBIBLES = ["C", "R"];

/** Condición: la factura es de esta sucursal (traslado dirigido a ella o compra hecha para ella). */
const SQL_ES_DE_LA_SUCURSAL = `(
  (f.tipo_origen = 'TRASLADO' AND f.id_empresa_receptora = :emp)
  OR (f.tipo_origen = 'COMPRA' AND cg.id_empresa_sucursal = :emp)
)`;

const SQL_BASE = `
  FROM factura_compra_proveedor f
  LEFT JOIN compra_proveedor cp ON cp.id_comp = f.id_compra_prove_factura
  LEFT JOIN compra_general cg ON cg.id_compra_general = cp.id_compra_general
  LEFT JOIN proveedor prov ON prov.id_prove = cp.idprove_comp
  LEFT JOIN empresa_sucursal eo ON eo.id_empre = f.id_empresa_emisora
`;

export interface RenglonEntrada {
  id_factura_proveedor_detalle: string;
  id_artic: string | null;
  articulo: string;
  cantidad_facturada: number;
  precio: number;
  descuento_pct: number;
  iva_pct: number;
  lotes: { id_lote: string; numero_lote: string | null; fecha_caducidad: string | null; cantidad: number }[];
  suma_lotes: number;
  problema: string | null;
}

const hoyISO = () => new Date().toISOString().slice(0, 10);

function problemaDe(r: Omit<RenglonEntrada, "problema">): string | null {
  if (!r.id_artic) return "No tiene artículo asignado.";
  if (r.lotes.length === 0) return "No tiene lote ni caducidad.";
  if (r.lotes.some((l) => !String(l.numero_lote ?? "").trim())) return "Falta el número de lote.";
  if (r.lotes.some((l) => !l.fecha_caducidad)) return "Falta la fecha de caducidad.";
  if (r.lotes.some((l) => l.fecha_caducidad && l.fecha_caducidad.slice(0, 10) < hoyISO())) return "Hay un lote ya caducado.";
  if (r.suma_lotes !== r.cantidad_facturada) return `Los lotes suman ${r.suma_lotes} y la factura dice ${r.cantidad_facturada}.`;
  return null;
}

export const EntradaSucursalService = {
  /** Facturas pendientes de recibir de la sucursal. */
  pendientes: async (id_empresa: string) => {
    if (!id_empresa) throw err(400, "Falta la sucursal.");
    const filas = await dbLocal.query<any>(
      `SELECT f.id_factura_proveedor, f.folio_factura_proveedor AS folio, f.estado_factura_proveedor AS estado, f.tipo_origen,
              f.fecha_emision::text AS fecha_emision, f.fecha_vencimiento::text AS fecha_vencimiento,
              f.estatus_pago_factura AS pago,
              COALESCE(prov.nomcort_prove, eo.nom_empre, 'Almacén') AS origen,
              (cg.tipo_compra = 'DIRECTA') AS es_directa,
              f.total_factura_proveedor AS subtotal, f.total_iva_factura AS iva,
              (SELECT COUNT(*) FROM detalle_factura_compra_proveedor d WHERE d.id_factura_compra_proveedor = f.id_factura_proveedor)::int AS renglones,
              (SELECT COALESCE(SUM(d.cantidad_articulo_facturada), 0) FROM detalle_factura_compra_proveedor d WHERE d.id_factura_compra_proveedor = f.id_factura_proveedor)::int AS total_articulos
       ${SQL_BASE}
       WHERE f.estado_factura_proveedor IN ('C', 'R') AND ${SQL_ES_DE_LA_SUCURSAL}
       ORDER BY f.fecha_emision DESC NULLS LAST, f."createdAt" DESC
       LIMIT 200`,
      { type: QueryTypes.SELECT, replacements: { emp: id_empresa } }
    );
    return filas;
  },

  /** Factura con sus renglones y lotes, y qué le falta para poder aplicarse. */
  detalle: async (id_factura: string, id_empresa: string) => {
    const [f] = await dbLocal.query<any>(
      `SELECT f.id_factura_proveedor, f.folio_factura_proveedor AS folio, f.estado_factura_proveedor AS estado, f.tipo_origen,
              f.fecha_emision::text AS fecha_emision, f.fecha_vencimiento::text AS fecha_vencimiento,
              COALESCE(prov.nomcort_prove, eo.nom_empre, 'Almacén') AS origen, cp.idprove_comp AS id_proveedor,
              (cg.tipo_compra = 'DIRECTA') AS es_directa, f.total_factura_proveedor AS subtotal, f.total_iva_factura AS iva
       ${SQL_BASE}
       WHERE f.id_factura_proveedor = :id AND ${SQL_ES_DE_LA_SUCURSAL}`,
      { type: QueryTypes.SELECT, replacements: { id: id_factura, emp: id_empresa } }
    );
    if (!f) throw err(404, "Factura no encontrada en esta sucursal.");

    const dets = await dbLocal.query<any>(
      `SELECT d.id_factura_proveedor_detalle, d.id_artic, TRIM(a.des_artic) AS articulo,
              d.cantidad_articulo_facturada AS cantidad, d.precio_articulo_factura AS precio,
              d.descuento_articulo_factura AS descuento, d.iva_articulo_factura AS iva
       FROM detalle_factura_compra_proveedor d
       LEFT JOIN articulo a ON a.id_artic = d.id_artic
       WHERE d.id_factura_compra_proveedor = :id
       ORDER BY a.des_artic`,
      { type: QueryTypes.SELECT, replacements: { id: id_factura } }
    );
    const lotes = await dbLocal.query<any>(
      `SELECT l.id_lote_factura_compra_proveedor AS id_lote, l.id_det_factura_proveedor AS id_det, TRIM(l.numero_lote) AS numero_lote,
              to_char(l.fecha_caducidad, 'YYYY-MM-DD') AS fecha_caducidad, l.cantidad_lote AS cantidad
       FROM lote_factura_compra_proveedor l
       JOIN detalle_factura_compra_proveedor d ON d.id_factura_proveedor_detalle = l.id_det_factura_proveedor
       WHERE d.id_factura_compra_proveedor = :id`,
      { type: QueryTypes.SELECT, replacements: { id: id_factura } }
    );

    const renglones: RenglonEntrada[] = dets.map((d: any) => {
      const ls = lotes
        .filter((l: any) => l.id_det === d.id_factura_proveedor_detalle)
        .map((l: any) => ({ id_lote: l.id_lote, numero_lote: l.numero_lote, fecha_caducidad: l.fecha_caducidad, cantidad: Number(l.cantidad) }));
      const base = {
        id_factura_proveedor_detalle: d.id_factura_proveedor_detalle,
        id_artic: d.id_artic,
        articulo: d.articulo ?? "(artículo sin catálogo)",
        cantidad_facturada: Number(d.cantidad),
        precio: Number(d.precio ?? 0),
        descuento_pct: Number(d.descuento ?? 0),
        iva_pct: Number(d.iva ?? 0),
        lotes: ls,
        suma_lotes: ls.reduce((s: number, l: { cantidad: number }) => s + l.cantidad, 0),
      };
      return { ...base, problema: problemaDe(base) };
    });

    return {
      ...f,
      renglones,
      se_puede_aplicar: ESTADOS_RECIBIBLES.includes(f.estado) && renglones.length > 0 && renglones.every((r) => !r.problema),
      se_puede_editar: !!f.es_directa && f.estado === "R",
    };
  },

  /** Aplica la entrada: todo se toma como recibido completo, con los lotes que trae la factura. */
  aplicar: async (id_factura: string, user: { id_empresa: string; id_referencia_persona: string; username: string }) => {
    const d = await EntradaSucursalService.detalle(id_factura, user.id_empresa);
    if (!ESTADOS_RECIBIBLES.includes(d.estado)) throw err(409, "Esta factura ya no está pendiente de recibir.");
    if (d.renglones.length === 0) throw err(409, "La factura no tiene renglones.");

    const malos = d.renglones.filter((r: RenglonEntrada) => r.problema);
    if (malos.length > 0) {
      throw err(409, "Hay renglones a los que les falta información; corrígelos antes de aplicar.", {
        renglones: malos.map((r: RenglonEntrada) => ({ articulo: r.articulo, problema: r.problema })),
      });
    }

    // Cada renglón se da por recibido igual que en el chequeo del almacén (cantidad = lo facturado)
    for (const r of d.renglones as RenglonEntrada[]) {
      await Detalle_Factura_Compra_ProveedorService.modificarLotesYDetallesRecibidosFacturaProveedor(
        {
          id_factura_proveedor_detalle: r.id_factura_proveedor_detalle,
          id_empresa: user.id_empresa,
          id_empleado: user.id_referencia_persona,
          lotes: r.lotes.map((l) => ({
            id_lote_factura_compra_proveedor: l.id_lote,
            numero_lote: String(l.numero_lote).trim(),
            fecha_caducidad: String(l.fecha_caducidad),
            cantidad_lote: l.cantidad,
            observacion_lote: null,
            __local_id: l.id_lote,
          })),
        } as any,
        user.username
      );
    }

    await Factura_Compra_ProveedorService.finalizarChequeoFacturaProveedor(id_factura, user.id_referencia_persona, user.id_empresa);
    return { ok: true, renglones: d.renglones.length, piezas: d.renglones.reduce((s: number, r: RenglonEntrada) => s + r.cantidad_facturada, 0) };
  },

  // ── Compras directas: la sucursal las captura y las puede modificar mientras no se apliquen ──
  proveedores: async (q: string) => {
    const t = String(q ?? "").trim();
    return dbLocal.query<any>(
      `SELECT id_prove, nomcort_prove, razsoc_prove FROM proveedor
       WHERE COALESCE(activo_prove, true) = true
         AND (:q = '' OR nomcort_prove ILIKE '%' || :q || '%' OR razsoc_prove ILIKE '%' || :q || '%')
       ORDER BY nomcort_prove LIMIT 30`,
      { type: QueryTypes.SELECT, replacements: { q: t } }
    );
  },

  registrarDirecta: async (data: any, user: { id_empresa: string; id_referencia_persona: string }) => {
    const dto = validarDirecta(data, user);
    return CompraDirectaService.registrar(dto);
  },

  actualizarDirecta: async (id_factura: string, data: any, user: { id_empresa: string; id_referencia_persona: string }) => {
    const dto = validarDirecta(data, user);
    const actual = await EntradaSucursalService.detalle(id_factura, user.id_empresa);
    if (!actual.es_directa) throw err(409, "Solo se pueden modificar las compras directas de la sucursal.");
    if (!actual.se_puede_editar) throw err(409, "Esta compra ya se aplicó o no se puede modificar.");
    return CompraDirectaService.reemplazar(id_factura, dto);
  },
};

function validarDirecta(data: any, user: { id_empresa: string; id_referencia_persona: string }): ICompraDirectaDTO {
  const folio = String(data?.folio_factura ?? "").trim();
  if (!data?.id_proveedor) throw err(400, "Elige el proveedor.");
  if (!folio) throw err(400, "Escribe el folio de la factura.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data?.fecha_emision ?? ""))) throw err(400, "La fecha de la factura no es válida.");
  const items = Array.isArray(data?.items) ? data.items : [];
  if (items.length === 0) throw err(400, "Agrega al menos un artículo.");

  const hoy = hoyISO();
  const limpios = items.map((it: any, n: number) => {
    const fila = `Renglón ${n + 1}`;
    if (!it?.id_artic) throw err(400, `${fila}: falta el artículo.`);
    const precio = Number(it.precio_unitario);
    if (!Number.isFinite(precio) || precio < 0) throw err(400, `${fila}: el costo no es válido.`);
    const lotes = Array.isArray(it.lotes) ? it.lotes : [];
    if (lotes.length === 0) throw err(400, `${fila}: captura el lote y la caducidad.`);
    const lotesLimpios = lotes.map((l: any) => {
      const numero = String(l?.numero_lote ?? "").trim();
      const cad = String(l?.fecha_caducidad ?? "");
      const cant = Number(l?.cantidad);
      if (!numero) throw err(400, `${fila}: falta el número de lote.`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cad)) throw err(400, `${fila}: falta la fecha de caducidad.`);
      if (cad < hoy) throw err(400, `${fila}: el lote ${numero} ya está caducado.`);
      if (!Number.isInteger(cant) || cant <= 0) throw err(400, `${fila}: la cantidad del lote ${numero} no es válida.`);
      return { numero_lote: numero, fecha_caducidad: cad, cantidad: cant };
    });
    const cantidad = lotesLimpios.reduce((s: number, l: { cantidad: number }) => s + l.cantidad, 0);
    return {
      id_artic: String(it.id_artic),
      cantidad, // siempre = suma de los lotes
      precio_unitario: precio,
      descuento_pct: Math.min(Math.max(Number(it.descuento_pct) || 0, 0), 100),
      iva_pct: Math.min(Math.max(Number(it.iva_pct) || 0, 0), 100),
      lotes: lotesLimpios,
    };
  });

  return {
    id_proveedor: String(data.id_proveedor),
    id_empresa_sucursal: user.id_empresa,
    folio_factura: folio,
    fecha_emision: String(data.fecha_emision),
    items: limpios,
    id_empleado_registra: user.id_referencia_persona,
  };
}
