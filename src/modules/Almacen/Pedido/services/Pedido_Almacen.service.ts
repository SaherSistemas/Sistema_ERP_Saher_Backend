import { v4 as uuidv4 } from 'uuid';
import { fn, col, literal, Op, QueryTypes, Transaction } from 'sequelize';
import fs from 'fs';
import path from 'path';

import Empleado from '../../../RRHH/model/Empleado';
import { AgenteRepository } from '../../../Comercial/Agente_Venta/repositories/Agente.repository';
import { dbLocal, dbPoly } from '../../../../config/db';
import Articulo from '../../../Catalogos/Articulos/model/Articulo';
import ClienteAlmacen from '../../../../models/Clientes/Cliente_Almacen/Cliente_Almacen';
import { ActualizarDetallesPedidoRequest, ICreatePedidoAlmacenCompleto } from '../interface/Pedido_Almacen';
import { Pedido_AlmacenRepository } from '../repositories/Pedido_Almacen.repository';
import { Detalle_Pedido_AlmacenRepository } from '../repositories/Detalle_Pedido_Almacen.repository';
import { Detalle_Pedido_Almacen_LoteRepository } from '../repositories/Detalle_Pedido_Almacen_Lote.repository';
import { Detalle_Pedido_Almacen_AsignacionRepository } from '../repositories/Detalle_Pedido_Almacen_AsignacionRepository';
import { Articulo_Ubicacion_DefaultServices } from '../../../Catalogos/Articulos/feature/Articulo_Ubicacion_Default/Articulo_Ubicacion_Default.service';
import { Stock_Ubicacion_LoteRepository } from '../../../Inventario/Stock/repositories/Stock_Ubicacion_Lote.repository';
import Stock_Ubicacion_Lote from '../../../Inventario/Stock/model/Stock_Ubicacion_Lote';
import Ubicacion_Sucursal from '../../Ubicaciones/model/Ubicacion_Sucursal';
import { ICreateDetallePedidoAlmacenLote } from '../interface/Detalle_Pedido_Almacen_Lote.interface';
import { Detalle_Pedido_Almacen_ChequeoRepository } from '../repositories/Detalle_Pedido_Almacen_ChequeoRepository';
import { Detalle_Pedido_NegadoRepository } from '../repositories/Detalle_Pedido_Negado.repository';
import Pedido_Almacen from '../model/Pedido_Almacen';
import Detalle_Pedido_Almacen from '../model/Detalle_Pedido_Almacen';
import Cuenta_Por_Cobrar from '../../../Finanzas/Cuentas_Por_Cobrar/model/Cuenta_Por_Cobrar.model';
import Usuario from '../../../Seguridad/model/Usuario';
import { ConfiguracionService } from '../../../Configuracion/services/Configuracion.service';
import DetalleListaPrecio from '../../../Comercial/Precios/model/Detalle_Lista_Precio';
import ListaPrecio from '../../../Comercial/Precios/model/Lista_Precio';
import { generarTraspasoCompletoPDFBuffer, TraspasoItem } from '../../../Facturas/helpers/traspaso.pdf';
import { RUTA_PDFS } from '../../../Facturas/helpers/pdf.helper';
import Impresora from '../../../Impresiones/model/Impresora';
import Trabajo_Impresion from '../../../Impresiones/model/Trabajo_Impresion';
import Detalle_Pedido_Almacen_ChequeoModel from '../model/Detalle_Pedido_Almacen_Chequeo';
import Detalle_Pedido_Almacen_LoteModel from '../model/Detalle_Pedido_Almacen_Lote';
import Detalle_Pedido_Almacen_AsignacionModel from '../model/Detalle_Pedido_Almacen_Asignacion';
import { Kardex_Movimiento_ArticuloRepository } from '../../Kardex/repositories/Kardex_Movimiento_Articulo.repository';
import { registrarTrasladoInterno } from '../../Kardex/helpers/trasladoInterno';
import { etiquetaUbicacion } from '../../Existencias/services/Existencias.service';
import { FacturacionService } from '../../../Facturas/services/Facturacion.service';
import { compararUbicacionesSurtido } from '../helpers/ordenSurtido';


// Diferencia mínima (en pesos, por pieza) para que un aumento de precio requiera autorización de un administrador
const UMBRAL_CAMBIO_PRECIO = 2;

// ── Helper: compara el precio de cada línea del pedido contra una lista de precios ──
// Solo lee. Estados: CAMBIA (precio distinto), IGUAL, OFERTA (conserva su precio promocional)
// y SIN_PRECIO (el artículo no tiene precio en esa lista; queda como estaba).
async function calcularCambiosListaPrecio(id_pedido_alm: string, id_lista_precio: string) {
  const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, {
    attributes: ['id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm'],
  }) as any;
  if (!pedido) throw { status: 404, message: 'Pedido no encontrado.' };
  if (pedido.fecha_facturado_pedido_alm || !['EC', 'CO', 'CA', 'SU', 'CH', 'EM'].includes(pedido.status_pedido_alm)) {
    throw { status: 409, message: 'El precio solo se puede cambiar antes de facturar el pedido.' };
  }

  const lista = await ListaPrecio.findByPk(id_lista_precio, { attributes: ['id_lista_precio', 'nombre_lista_precio'] }) as any;
  if (!lista) throw { status: 404, message: 'Lista de precios no encontrada.' };

  // toJSON(): la asociación "articulo" solo se lee bien desde el objeto plano (igual que getCambiosPrecioChequeo)
  const detalles = (await Detalle_Pedido_Almacen.findAll({
    where: { id_pedido_almacen: id_pedido_alm },
    attributes: ['id_detalle_pedido_almacen', 'id_articulo', 'cant_pedida', 'precio_venta', 'es_oferta'],
    include: [{ model: Articulo, as: 'articulo', attributes: ['id_artic', 'des_artic', 'cod_barr_artic'], required: false }],
  }) as any[]).map(d => (d.toJSON ? d.toJSON() : d));

  const precios = await DetalleListaPrecio.findAll({
    where: { id_lista_precio, id_artic: { [Op.in]: detalles.map(d => d.id_articulo) } },
    attributes: ['id_artic', 'precios'],
    raw: true,
  }) as any[];
  // Menos de 1 centavo se trata como "sin precio" (igual que el catálogo comercial)
  const mapa = new Map<string, number>(
    precios.filter(p => Number(p.precios) >= 0.01).map(p => [p.id_artic, Number(p.precios)] as [string, number]),
  );

  const r2 = (n: number) => +n.toFixed(2);
  let anterior = 0;
  let nuevo = 0;
  const lineas = detalles.map(d => {
    const cantidad = Number(d.cant_pedida);
    const precio_actual = Number(d.precio_venta);
    let precio_nuevo = precio_actual;
    let estado: 'CAMBIA' | 'IGUAL' | 'OFERTA' | 'SIN_PRECIO';
    if (d.es_oferta) estado = 'OFERTA';
    else if (!mapa.has(d.id_articulo)) estado = 'SIN_PRECIO';
    else {
      precio_nuevo = mapa.get(d.id_articulo)!;
      estado = precio_nuevo !== precio_actual ? 'CAMBIA' : 'IGUAL';
    }
    const subtotal_actual = r2(cantidad * precio_actual);
    const subtotal_nuevo = r2(cantidad * precio_nuevo);
    anterior += subtotal_actual;
    nuevo += subtotal_nuevo;
    return {
      id_detalle_pedido_almacen: d.id_detalle_pedido_almacen as string,
      des_artic: (d.articulo?.des_artic ?? d.id_articulo) as string,
      cod_barr_artic: (d.articulo?.cod_barr_artic ?? '') as string,
      cantidad,
      precio_actual,
      precio_nuevo,
      subtotal_actual,
      subtotal_nuevo,
      diferencia: r2(subtotal_nuevo - subtotal_actual),
      estado,
    };
  });

  return {
    cod_pedido: pedido.cod_int_pedido_alm as string,
    lista: lista.nombre_lista_precio as string,
    lineas,
    totales: { anterior: r2(anterior), nuevo: r2(nuevo), diferencia: r2(nuevo - anterior) },
  };
}

// ── Regla de caducidad mínima del agente del pedido (0 = sin regla) ──
// Algunos agentes solo reciben mercancía que caduque dentro de N meses o más (ej. 12). Se guarda en su propia
// tabla (agente_regla_caducidad). Si la tabla aún no existe (servidor sin reiniciar tras actualizar), no se aplica regla.
export async function mesesMinCaducidadDelPedido(id_pedido_alm: string): Promise<number> {
  try {
    const [r] = await dbLocal.query<{ meses: number | null }>(`
      SELECT arc.meses_min_caducidad AS meses
      FROM pedido_almacen pa
      JOIN agente_regla_caducidad arc ON arc.id_agente = pa.id_agente_pedido_alm
      WHERE pa.id_pedido_alm = :id_pedido_alm`,
      { type: QueryTypes.SELECT, replacements: { id_pedido_alm } });
    return Math.max(0, Number(r?.meses ?? 0) || 0);
  } catch {
    return 0;
  }
}

// ── Helper: genera e imprime el traspaso de medicamentos ──
export async function _generarTraspasoCheckeado(id_pedido_alm: string): Promise<void> {
  const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, { raw: true }) as any;
  if (!pedido || pedido.tipo_pedido_alm !== 'TRA') return;

  // Datos del pedido + cliente
  const [cab] = await dbLocal.query<any>(`
        SELECT
            pa.id_pedido_alm,
            pa.cod_int_pedido_alm,
            pa.tipo_pedido_alm,
            ca.razon_social_cliente_alm    AS razon_social,
            ca.nom_corto_cliente_alm       AS nom_empre_receptor,
            ca.rfc_cliente_alm             AS rfc_receptor,
            ca.calle_cliente_alm           AS calle_receptor,
            COALESCE(col.nom_colonia, '')   AS colonia_receptor,
            COALESCE(mun.nombre_municipio, '') AS municipio_receptor,
            COALESCE(est.nombre_estado, '')    AS estado_receptor,
            COALESCE(col.cp_colonia, '')       AS cp_receptor,
            ca.num_telefono_cliente_alm        AS telefono_receptor,
            ca.id_interno_cliente_alm
        FROM pedido_almacen pa
        JOIN cliente_almacen ca ON ca.id_cliente_alm = pa.id_cliente_pedido_alm
        LEFT JOIN colonia col ON col.id_colonia = ca.id_colonia_cliente_alm
        LEFT JOIN municipio mun ON mun.id_municipio = col.id_municipio
        LEFT JOIN estado est ON est.id_estado = mun.id_estado
        WHERE pa.id_pedido_alm = :id_pedido_alm
        LIMIT 1
    `, { type: QueryTypes.SELECT, replacements: { id_pedido_alm } });

  // Empresa remitente (matriz)
  const [empresa] = await dbLocal.query<any>(`
        SELECT es.nom_empre, es.rfc_empre, es.calle_empre,
               col.nom_colonia, col.cp_colonia,
               mun.nombre_municipio, est.nombre_estado
        FROM empresa_sucursal es
        LEFT JOIN colonia col ON col.id_colonia = es.id_colonia_empre
        LEFT JOIN municipio mun ON mun.id_municipio = col.id_municipio
        LEFT JOIN estado est ON est.id_estado = mun.id_estado
        WHERE es.tipo_empre = 'M'
        ORDER BY es."createdAt" ASC
        LIMIT 1
    `, { type: QueryTypes.SELECT });

  if (!cab) { console.error('[TRASPASO] No se encontró cabecera para pedido', id_pedido_alm); return; }

  // Items: artículo + lotes con folio factura proveedor y nombre proveedor
  const filas = await dbLocal.query<any>(`
        SELECT
            dp.id_detalle_pedido_almacen,
            a.cod_int_artic,
            a.cod_barr_artic        AS cod_barras,
            a.des_artic             AS descripcion,
            a.necesita_receta,
            dpl.id_lote_sucursal,
            dpl.cantidad            AS cantidad_lote,
            las.numero_lote_sucursal AS numero_lote,
            las.migracion,
            TO_CHAR(las.fecha_venci_lote_sucursal, 'MM/YYYY') AS fecha_venci,
            fp.folio_factura_compra_proveedor AS folio_factura,
            p.nom_prove             AS nom_proveedor
        FROM detalle_pedido_almacen dp
        JOIN articulo a ON a.id_artic = dp.id_articulo
        LEFT JOIN detalle_pedido_almacen_lote dpl
            ON dpl.id_detalle_pedido_almacen = dp.id_detalle_pedido_almacen
        LEFT JOIN lote_articulo_sucursal las
            ON las.id_lote_sucursal = dpl.id_lote_sucursal
        LEFT JOIN detalle_factura_compra_proveedor dfp
            ON dfp.id_artic = a.id_artic
            AND dfp.id_lote_sucursal = las.id_lote_sucursal
            AND las.migracion = false
        LEFT JOIN factura_compra_proveedor fp
            ON fp.id_factura_compra_proveedor = dfp.id_factura_compra_proveedor
        LEFT JOIN proveedor p ON p.id_prove = fp.id_prove
        WHERE dp.id_pedido_almacen = :id_pedido_alm
        ORDER BY dp.id_detalle_pedido_almacen, dpl.id_detalle_pedido_almacen_lote
    `, { type: QueryTypes.SELECT, replacements: { id_pedido_alm } });

  // Agrupar por artículo — recolectar lotes de migración para enriquecer desde PolyDB
  const artMap = new Map<string, TraspasoItem>();
  // { loteKey: { cod_int_artic, fecha_venci } } para buscar en PolyDB por artículo + mes de caducidad
  const lotesMigracion: { detKey: string; loteIdx: number; cod_int_artic: number; fecha_venci: string }[] = [];

  for (const row of filas) {
    const key = row.id_detalle_pedido_almacen;
    if (!artMap.has(key)) {
      artMap.set(key, {
        descripcion: row.descripcion,
        cantidad: 0,
        cod_int_artic: Number(row.cod_int_artic),
        cod_barras: row.cod_barras ?? '',
        necesita_receta: Boolean(row.necesita_receta),
        lotes: [],
      });
    }
    if (row.id_lote_sucursal) {
      const item = artMap.get(key)!;
      const cant = Number(row.cantidad_lote ?? 0);
      item.cantidad += cant;
      const loteIdx = item.lotes.length;
      item.lotes.push({
        lote: row.numero_lote ?? '',
        fecha_venci: row.fecha_venci ?? '',
        cantidad: cant,
        folio_factura_proveedor: row.folio_factura ?? null,
        nom_proveedor: row.nom_proveedor ?? null,
      });
      // Si el lote no tiene factura local, intentar PolyDB como fallback
      if (!row.folio_factura && row.fecha_venci) {
        lotesMigracion.push({
          detKey: key,
          loteIdx,
          cod_int_artic: Number(row.cod_int_artic),
          fecha_venci: row.fecha_venci,   // formato 'MM/YYYY'
        });
      }
    }
  }

  // Para lotes de migración: buscar factura y proveedor en PolyDB (RME00102)
  // Se busca por artículo + empresa 20 + rango del mes de caducidad ('MM/YYYY' → fecha_inicio/fecha_fin)
  if (lotesMigracion.length) {
    for (const m of lotesMigracion) {
      try {
        // Convertir 'MM/YYYY' → rango '[YYYY-MM-01, YYYY-MM+1-01)'
        const [mm, yyyy] = m.fecha_venci.split('/');
        const mes  = parseInt(mm,  10);
        const anio = parseInt(yyyy, 10);
        const fecha_inicio = `${anio}-${String(mes).padStart(2, '0')}-01`;
        const mesNext = mes === 12 ? 1  : mes + 1;
        const anioNext = mes === 12 ? anio + 1 : anio;
        const fecha_fin = `${anioNext}-${String(mesNext).padStart(2, '0')}-01`;

        // Usar valores inline para evitar problemas de dialecto con replacements
        const sql = `
            SELECT rm.rmenufacc AS folio_factura, pr.prvrazonc AS razon_proveedor
            FROM rme00102 rm
            LEFT JOIN proveedores pr ON pr.prvcdprvn = rm.prvcdprvn
            WHERE rm.artcdartn = ${m.cod_int_artic}
              AND rm.empcdempn = 20
              AND rm.rmefecadd >= '${fecha_inicio}'
              AND rm.rmefecadd <  '${fecha_fin}'
            LIMIT 1`;
        console.log('[TRASPASO] PolyDB query:', sql.replace(/\s+/g, ' ').trim());
        const polyRows = await dbPoly.query<any>(sql, { type: QueryTypes.SELECT });
        const polyRow = polyRows[0];
        console.log('[TRASPASO] PolyDB result:', polyRow ?? 'SIN RESULTADO');

        if (polyRow) {
          const item = artMap.get(m.detKey)!;
          item.lotes[m.loteIdx].folio_factura_proveedor = polyRow.folio_factura   ? String(polyRow.folio_factura).trim()   : null;
          item.lotes[m.loteIdx].nom_proveedor           = polyRow.razon_proveedor ? String(polyRow.razon_proveedor).trim() : null;
        }
      } catch (polyErr) {
        console.error('[TRASPASO] PolyDB RME00102 ERROR lote', m.fecha_venci, polyErr);
      }
    }
  }

  const items = [...artMap.values()].filter(i => i.lotes.length > 0);
  if (!items.length) { console.warn('[TRASPASO] Pedido sin lotes para PDF', id_pedido_alm); return; }

  const hoy = new Date();
  const fecha = `${String(hoy.getDate()).padStart(2, '0')}/${String(hoy.getMonth() + 1).padStart(2, '0')}/${String(hoy.getFullYear()).slice(-2)}`;

  const pdfBuffer = await generarTraspasoCompletoPDFBuffer({
    folio: Number(cab.id_interno_cliente_alm ?? 0),
    folio_interno: Number(cab.id_interno_cliente_alm ?? 0),
    fecha,
    cod_int_pedido: cab.cod_int_pedido_alm,
    ruta: null,
    razon_social: cab.razon_social,
    rfc_receptor: cab.rfc_receptor,
    calle_receptor: cab.calle_receptor ?? '',
    colonia_receptor: cab.colonia_receptor ?? '',
    municipio_receptor: cab.municipio_receptor ?? '',
    estado_receptor: cab.estado_receptor ?? '',
    cp_receptor: cab.cp_receptor ?? '',
    telefono_receptor:   cab.telefono_receptor    ?? null,
    nom_empre_receptor:  cab.nom_empre_receptor   ?? null,
    nom_empre: empresa?.nom_empre ?? 'FARMACIAS SAHER',
    rfc_empre: empresa?.rfc_empre ?? '',
    calle_empre: empresa?.calle_empre ?? null,
    colonia_empre: empresa?.nom_colonia ?? null,
    municipio_empre: empresa?.nombre_municipio ?? null,
    estado_empre: empresa?.nombre_estado ?? null,
    cp_empre: empresa?.cp_colonia ?? null,
  }, items);

  if (!fs.existsSync(RUTA_PDFS)) fs.mkdirSync(RUTA_PDFS, { recursive: true });
  const rutaPDF = path.join(RUTA_PDFS, `TRASPASO_CHK_${cab.cod_int_pedido_alm}_${Date.now()}.pdf`);
  fs.writeFileSync(rutaPDF, pdfBuffer);

  try {
    const impresora = await Impresora.findOne({
      where: { tipo_impresora: 'LASER', activa: true },
      order: [['createdAt', 'ASC']],
    });
    await Trabajo_Impresion.create({
      cod_interno_pedido: cab.cod_int_pedido_alm,
      id_impresora: impresora?.id_impresora ?? null,
      tipo_documento: 'TRASPASO',
      referencia_codigo: `TRASPASO-CHK-${cab.cod_int_pedido_alm}`,
      payload: { tipo: 'pdf', ruta_archivo: rutaPDF },
      estado: 'PENDIENTE',
      solicitado_por: null,
    });
    console.log('[TRASPASO] PDF de chequeo generado e impresión encolada:', rutaPDF);
  } catch (errImp) {
    console.error('[TRASPASO] Error al encolar impresión:', errImp);
  }
}

const ID_ROL_SURTIDOR = 3; // Surtidor/Acomodador

// ─── Pedidos ESPECIALES de PolyDB ────────────────────────────────────────────
//  Un pedido de PolyDB con el campo pedido.pdifolpec VACÍO es un pedido especial; con algún valor es un pedido normal.
const _folpecVacio = (v: unknown): boolean => v === null || v === undefined || String(v).trim() === '';

// Folio con el que el pedido de PolyDB queda en este sistema
const _folioPoly = (num: string | number, especial: boolean) => (especial ? `POLY-ESPECIAL-${num}` : `POLY-${num}`);

// ─── Helper privado: preview de UN pedido PolyDB por su número ───────────────
//  Aísla los items de ese pedido específico.
//  Esto corrige el bug original donde previewPolyDB mezclaba artículos de TODOS
//  los pedidos con pdistatuc='P' y solo marcaba como importado al pedido N.
async function _previewPedidoPoly(pdicdpdin: string) {
  const [cabecera, rows] = await Promise.all([
    dbPoly.query<{ clicdclic: string; pdicdpdin: string; pdifolpec: unknown }>(`
            SELECT clicdclic, pdicdpdin, pdifolpec
            FROM pedido
            WHERE empcdempn = 20
              AND pdicdpdin = :pdicdpdin
              AND pdistatuc = 'P'
            LIMIT 1
        `, { type: QueryTypes.SELECT, replacements: { pdicdpdin } }),

    dbPoly.query<{ artcdartn: string; pdicntpdn: string; pdiprevtn: string }>(`
            SELECT DISTINCT p1.artcdartn, p1.pdicntpdn, p1.pdiprevtn
            FROM pedido1 p1
            WHERE p1.empcdempn = 20
              AND p1.pdicdpdin = :pdicdpdin
            ORDER BY p1.artcdartn
        `, { type: QueryTypes.SELECT, replacements: { pdicdpdin } }),
  ]);

  if (!cabecera.length) return null;

  const es_especial = _folpecVacio(cabecera[0].pdifolpec);
  const clicdclic = cabecera[0].clicdclic?.trim() ?? null;

  let cliente_nuevo: { id_cliente_alm: string; razon_social: string; nom_corto: string; id_agente_cliente_alm: string | null } | null = null;
  if (clicdclic) {
    const codigoInt = parseInt(clicdclic, 10);
    if (!isNaN(codigoInt)) {
      const cli = await ClienteAlmacen.findOne({
        where: { id_interno_cliente_alm: codigoInt },
        attributes: ['id_cliente_alm', 'razon_social_cliente_alm', 'nom_corto_cliente_alm', 'id_agente_cliente_alm'],
        raw: true,
      }) as any;
      if (cli) {
        cliente_nuevo = {
          id_cliente_alm: cli.id_cliente_alm,
          razon_social: cli.razon_social_cliente_alm,
          nom_corto: cli.nom_corto_cliente_alm,
          id_agente_cliente_alm: cli.id_agente_cliente_alm ?? null,
        };
      }
    }
  }

  const codigosPoly = rows.map(r => Number(r.artcdartn));
  const articulos = codigosPoly.length > 0
    ? await Articulo.findAll({
      where: { cod_int_artic: { [Op.in]: codigosPoly } },
      attributes: ['id_artic', 'cod_int_artic', 'des_artic', 'cod_barr_artic'],
      raw: true,
    }) as any[]
    : [];

  const mapaArticulos = new Map(articulos.map((a: any) => [Number(a.cod_int_artic), a]));

  const items = rows.map(r => {
    const cod = Number(r.artcdartn);
    const art = mapaArticulos.get(cod);
    return {
      artcdartn: cod,
      cantidad: Number(r.pdicntpdn),
      precio: Number(r.pdiprevtn) || 0,
      id_artic: art?.id_artic ?? null,
      des_artic: art?.des_artic ?? null,
      cod_barras: art?.cod_barr_artic ?? null,
      encontrado: !!art,
    };
  });

  return {
    clicdclic,
    pdicdpdin: cabecera[0].pdicdpdin?.trim() ?? pdicdpdin,
    es_especial,
    cliente_nuevo,
    items,
    total: items.length,
    encontrados: items.filter(i => i.encontrado).length,
    no_encontrados: items.filter(i => !i.encontrado).length,
  };
}

// Libera el stock apartado por los renglones de lote de UN detalle del pedido (se usa antes de reemplazar o borrar
// esos renglones). Primero la fila de stock con la que se apartó; si ya no existe, otra fila del mismo lote.
export async function liberarApartadoDeLotesDetalle(id_detalle_pedido_almacen: string, t: Transaction): Promise<number> {
  const renglones = await Detalle_Pedido_Almacen_LoteModel.findAll({
    where: { id_detalle_pedido_almacen },
    transaction: t,
  });
  let liberadas = 0;
  for (const l of renglones) {
    let por = Number(l.cantidad) || 0;
    if (por <= 0) continue;

    const candidatas: Stock_Ubicacion_Lote[] = [];
    const exacta = (l as any).id_stock_ubicacion_lote
      ? await Stock_Ubicacion_Lote.findByPk((l as any).id_stock_ubicacion_lote, { transaction: t, lock: t.LOCK.UPDATE })
      : null;
    if (exacta) candidatas.push(exacta);
    const otras = await Stock_Ubicacion_Lote.findAll({
      where: {
        id_lote: l.id_lote_sucursal,
        cantidad_apartada: { [Op.gt]: 0 },
        ...(exacta ? { id_stock_ubicacion_lote: { [Op.ne]: exacta.id_stock_ubicacion_lote } } : {}),
      },
      order: [['cantidad_apartada', 'DESC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    candidatas.push(...otras);

    for (const f of candidatas) {
      if (por <= 0) break;
      const ap = Number(f.cantidad_apartada) || 0;
      const liberar = Math.min(ap, por);
      if (liberar <= 0) continue;
      await f.update({ cantidad_apartada: ap - liberar }, { transaction: t });
      por -= liberar;
      liberadas += liberar;
    }
  }
  return liberadas;
}

// El stock de un pedido queda apartado desde que se imprime la hoja y se mantiene así durante surtido y chequeo.
// Al finalizar el surtido NO se libera para volver a apartar: se compara lo apartado al inicio contra lo que de
// verdad se surtió, por lote, y solo se mueve la diferencia (menos piezas surtidas → se libera esa parte; más
// piezas o un lote distinto → se aparta esa parte). Después se reemplazan los renglones de lote sin tocar el apartado.
async function ajustarLotesApartadosDetalle(
  id_detalle_pedido_almacen: string,
  previos: Detalle_Pedido_Almacen_LoteModel[],
  nuevos: Array<{
    id_lote_sucursal: string;
    id_stock_ubicacion_lote?: string | null;
    id_ubicacion_sucursal?: string | null;
    cantidad: number;
    lote_factura?: { numero_lote: string | null; fecha_caducidad: string | null } | null;
  }>,
  t: Transaction,
): Promise<void> {
  const viejo = new Map<string, number>();
  for (const l of previos) viejo.set(l.id_lote_sucursal, (viejo.get(l.id_lote_sucursal) ?? 0) + (Number(l.cantidad) || 0));
  const nuevo = new Map<string, number>();
  for (const n of nuevos) nuevo.set(n.id_lote_sucursal, (nuevo.get(n.id_lote_sucursal) ?? 0) + (Number(n.cantidad) || 0));

  const lotes = new Set<string>([...Array.from(viejo.keys()), ...Array.from(nuevo.keys())]);
  for (const id_lote of Array.from(lotes)) {
    const diff = (nuevo.get(id_lote) ?? 0) - (viejo.get(id_lote) ?? 0);
    if (diff === 0) continue;

    const filas = await Stock_Ubicacion_Lote.findAll({
      where: { id_lote },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const libre = (f: Stock_Ubicacion_Lote) => (Number(f.cantidad) || 0) - (Number(f.cantidad_apartada) || 0);

    if (diff > 0) {
      // Más piezas de las apartadas: la fila que se eligió en la hoja primero, luego la que tenga más libre
      const preferida = nuevos.find(n => n.id_lote_sucursal === id_lote && n.id_stock_ubicacion_lote)?.id_stock_ubicacion_lote;
      const orden = [...filas].sort((a, b) =>
        (b.id_stock_ubicacion_lote === preferida ? 1 : 0) - (a.id_stock_ubicacion_lote === preferida ? 1 : 0)
        || libre(b) - libre(a));
      let por = diff;
      for (const f of orden) {
        if (por <= 0) break;
        const tomar = Math.min(Math.max(libre(f), 0), por);
        if (tomar <= 0) continue;
        await f.update({ cantidad_apartada: (Number(f.cantidad_apartada) || 0) + tomar }, { transaction: t });
        por -= tomar;
      }
      // Lo que no alcanzó libre se aparta igual en la fila con más existencia (el surtidor ya sacó esas piezas)
      if (por > 0 && orden.length) {
        const f = orden[0];
        await f.update({ cantidad_apartada: (Number(f.cantidad_apartada) || 0) + por }, { transaction: t });
      }
    } else {
      // Se surtió menos de lo apartado (o se cambió de lote): se libera solo esa diferencia
      let por = -diff;
      const orden = [...filas].sort((a, b) => (Number(b.cantidad_apartada) || 0) - (Number(a.cantidad_apartada) || 0));
      for (const f of orden) {
        if (por <= 0) break;
        const ap = Number(f.cantidad_apartada) || 0;
        const liberar = Math.min(ap, por);
        if (liberar <= 0) continue;
        await f.update({ cantidad_apartada: ap - liberar }, { transaction: t });
        por -= liberar;
      }
    }
  }

  // Los renglones de lote se reemplazan por lo surtido (con los datos de factura si es lote migrado)
  await Detalle_Pedido_Almacen_LoteModel.destroy({ where: { id_detalle_pedido_almacen }, transaction: t });
  const validos = nuevos.filter(n => Number(n.cantidad) > 0);
  if (validos.length) {
    await Detalle_Pedido_Almacen_LoteModel.bulkCreate(validos.map(n => ({
      id_detalle_pedido_almacen_lote: uuidv4(),
      id_detalle_pedido_almacen,
      id_stock_ubicacion_lote: n.id_stock_ubicacion_lote || null,
      id_lote_sucursal: n.id_lote_sucursal,
      id_ubicacion_sucursal: n.id_ubicacion_sucursal ?? null,
      cantidad: Number(n.cantidad),
      lote_factura_numero: n.lote_factura?.numero_lote ?? null,
      lote_factura_fecha: n.lote_factura?.fecha_caducidad ? new Date(n.lote_factura.fecha_caducidad) : null,
    })) as any[], { transaction: t });
  }
}

// Asignaciones de "Tomar Pedido" en curso por usuario (evita asignar dos veces con un doble clic)
const asignacionesEnCurso = new Map<string, Promise<any>>();

// Deja las filas de chequeo de un renglón EXACTAMENTE con lo que dicen sus líneas de lote: surtida = cantidad de la línea y
// chequeada nunca mayor a la surtida. La pantalla de chequeo lee de estas filas, y varias acciones del pedido (asignar lote,
// cambiar lote, cantidad) las movían "a sumas y restas": si una quedaba desfasada (ej. la línea bajó de 7 a 1 pero el chequeo
// seguía en 7), la siguiente suma la dejaba inflada (7 + 6 = 13 surtidas de un renglón de 7). Con esto se corrige sola.
async function sincronizarChequeoConLineas(id_detalle_pedido_almacen: string, t: Transaction) {
  const [lineas, chequeos] = await Promise.all([
    Detalle_Pedido_Almacen_LoteModel.findAll({ where: { id_detalle_pedido_almacen }, transaction: t }),
    Detalle_Pedido_Almacen_ChequeoModel.findAll({ where: { id_detalle_pedido_almacen }, transaction: t, lock: t.LOCK.UPDATE }),
  ]);
  const cantidadDe = new Map(lineas.map(l => [l.id_detalle_pedido_almacen_lote, Number(l.cantidad) || 0]));
  for (const c of chequeos) {
    if (!c.id_detalle_pedido_almacen_lote || c.estado === 'CANCELADO') continue;   // las filas "sin lote" no dependen de una línea
    const surtida = cantidadDe.get(c.id_detalle_pedido_almacen_lote);
    if (surtida === undefined) continue;
    const chequeada = Math.min(Number(c.cant_chequeada) || 0, surtida);
    if (Number(c.cant_surtida_lote) === surtida && Number(c.cant_chequeada) === chequeada) continue;
    const completa = surtida > 0 && chequeada >= surtida;
    await c.update({
      cant_surtida_lote: surtida,
      cant_chequeada: chequeada,
      estado: completa ? 'TERMINADO' : chequeada > 0 ? 'EN_PROCESO' : 'ASIGNADO',
      fin: completa ? (c.fin ?? new Date()) : null,
    }, { transaction: t });
  }
}

// Cuerpo de Pedido_AlmacenService.cambiarStatus (ver las reglas allá). Todo recibe la transacción `t`.
async function cambiarStatusEnTransaccion(id_pedido_alm: string, nuevo_status: string, t: Transaction) {
  // El pedido queda bloqueado hasta el commit: nadie lo factura ni lo cambia a la vez
  const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, { transaction: t, lock: t.LOCK.UPDATE });
  if (!pedido) throw { status: 404, message: 'Pedido no encontrado' };
  const status_anterior = pedido.status_pedido_alm;

  if (status_anterior === nuevo_status) {
    return { ok: true, status_anterior, nuevo_status, limpieza: 'ninguna', piezas_liberadas: 0 };
  }

  // Ya salió del almacén: el stock está descontado y no se regresa desde aquí
  if (['FA', 'EN', 'PF'].includes(status_anterior) || (pedido as any).fecha_facturado_pedido_alm) {
    throw {
      status: 409,
      message: `El pedido ya salió del almacén (status ${status_anterior}) y su existencia ya se descontó, así que no se puede regresar de status. ` +
        (pedido.origen_pedido === 'VALE'
          ? 'Para revertirlo cancela el vale.'
          : 'Para revertirlo cancela la factura (la mercancía regresa al cancelar).'),
    };
  }

  const idsDetalles = await Detalle_Pedido_Almacen.findAll({
    where: { id_pedido_almacen: id_pedido_alm },
    attributes: ['id_detalle_pedido_almacen'],
    raw: true,
    transaction: t,
  });
  const ids = idsDetalles.map((d: any) => d.id_detalle_pedido_almacen);

  if (['EC', 'CO', 'CA', 'SU', 'NE', 'CN'].includes(nuevo_status)) {
    // Revertir a capturado/re-surtir, o negar/cancelar definitivamente: en ambos casos
    // hay que liberar el stock apartado y borrar el trabajo de surtido y chequeo.
    let piezas_liberadas = 0;
    if (ids.length) {
      // Lo surtido de un pedido aún sin facturar está apartado en stock_ubicacion_lote: se libera junto con los lotes.
      if (['SU', 'CH', 'EM'].includes(status_anterior)) {
        const lotes = await Detalle_Pedido_Almacen_LoteModel.findAll({
          where: { id_detalle_pedido_almacen: { [Op.in]: ids } }, transaction: t,
        });
        const porLote = new Map<string, number>();
        for (const l of lotes) porLote.set(l.id_lote_sucursal, (porLote.get(l.id_lote_sucursal) ?? 0) + (Number(l.cantidad) || 0));
        for (const [id_lote, cant] of porLote) {
          let por = cant;
          const filas = await Stock_Ubicacion_Lote.findAll({
            where: { id_lote, cantidad_apartada: { [Op.gt]: 0 } },
            order: [['cantidad_apartada', 'DESC']],
            transaction: t, lock: t.LOCK.UPDATE,
          });
          for (const f of filas) {
            if (por <= 0) break;
            const ap = Number(f.cantidad_apartada) || 0;
            const liberar = Math.min(ap, por);
            await f.update({ cantidad_apartada: ap - liberar }, { transaction: t });
            por -= liberar;
            piezas_liberadas += liberar;
          }
        }
      }
      await Detalle_Pedido_Almacen_ChequeoModel.destroy({ where: { id_detalle_pedido_almacen: { [Op.in]: ids } }, transaction: t });
      await Detalle_Pedido_Almacen_LoteModel.destroy({ where: { id_detalle_pedido_almacen: { [Op.in]: ids } }, transaction: t });
      await Detalle_Pedido_Almacen_AsignacionModel.destroy({ where: { id_detalle_pedido_almacen: { [Op.in]: ids } }, transaction: t });
    }
    // Al reiniciar surtido (CA/SU) se resetean los tiempos; al negar/cancelar se conservan como bitácora.
    const updatePayload: any = { status_pedido_alm: nuevo_status };
    if (['EC', 'CO', 'CA', 'SU'].includes(nuevo_status)) {
      updatePayload.inicio_surtido = null;
      updatePayload.fin_surtido = null;
    }
    await (pedido as any).update(updatePayload, { transaction: t });
    // Regresarlo a Capturado cuenta como una nueva captura
    if (nuevo_status === 'CA') await Pedido_AlmacenRepository.registrarCaptura(id_pedido_alm, t);
    return { ok: true, status_anterior, nuevo_status, limpieza: 'lotes+asignaciones+chequeos', piezas_liberadas };
  }

  if (nuevo_status === 'CH') {
    // Revertir chequeo: borrar solo registros de chequeo; lotes surtidos se conservan
    if (ids.length) {
      await Detalle_Pedido_Almacen_ChequeoModel.destroy({ where: { id_detalle_pedido_almacen: { [Op.in]: ids } }, transaction: t });
    }
    // fin_surtido must be non-null for pedidosPorChecar query to return this pedido
    const updatePayload: any = { status_pedido_alm: nuevo_status };
    if (!(pedido as any).fin_surtido) updatePayload.fin_surtido = new Date();
    await (pedido as any).update(updatePayload, { transaction: t });
    return { ok: true, status_anterior, nuevo_status, limpieza: 'chequeos' };
  }

  // EM
  await pedido.update({ status_pedido_alm: nuevo_status }, { transaction: t });
  return { ok: true, status_anterior, nuevo_status, limpieza: 'ninguna' };
}

export const Pedido_AlmacenService = {
  /**CHEQUEO */

  checarArticulo: async (id_pedido_alm: string, cod_barras: string, cantidad: number, id_empleado: string) => {

    const resultado = await Detalle_Pedido_Almacen_ChequeoRepository.checarArticulo(id_pedido_alm, cod_barras, cantidad, id_empleado);

    const detallesPorChecar = await Detalle_Pedido_Almacen_ChequeoRepository.detallesPorChecar(id_pedido_alm);
    const pedidoTerminado = detallesPorChecar.length === 0;

    if (pedidoTerminado) {
      await Pedido_AlmacenRepository.pedidoChecado(id_pedido_alm);
      // Generar e imprimir traspaso si el pedido es de tipo TRA (no bloquea la respuesta)
      _generarTraspasoCheckeado(id_pedido_alm).catch(e =>
        console.error('[TRASPASO] Error generando PDF de chequeo:', e)
      );
    }

    return {
      articulo: resultado,   // contiene cod_barras, cant_chequeada, filas[]
      pedidoTerminado,
    };
  },
  getPedidoEnChequeo: async (id_empleado: string) => {

    let algunoActivoParaMiUsuario = await Detalle_Pedido_Almacen_ChequeoRepository.algunPedidoAsignadoChequeo(id_empleado);
    const pedidosPorChecar = await Pedido_AlmacenRepository.pedidosPorChecar();

    // Si el pedido "activo" ya no está en la lista de pedidos por checar, limpiar registros huérfanos
    if (algunoActivoParaMiUsuario) {
      const pedidoSigueActivo = pedidosPorChecar.some(
        (p: any) => p.id_pedido_alm === algunoActivoParaMiUsuario
      );
      if (!pedidoSigueActivo) {
        await Detalle_Pedido_Almacen_ChequeoRepository.cancelarHuerfanos(id_empleado, algunoActivoParaMiUsuario);
        algunoActivoParaMiUsuario = null;
      }
    }

    return {
      algunoActivoParaMiUsuario,
      pedidosPorChecar
    };
  },
  asignarPedidoChequeo: async (id_empleado: string, id_pedido_alm: string) => {
    //const t0 = Date.now();
    const t = await dbLocal.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED
    });
    //   console.log('transaction open:', Date.now() - t0, 'ms');

    try {
      // const t1 = Date.now();
      const pedido = await Pedido_AlmacenRepository.getByCodInterno(id_pedido_alm, t);
      // console.log('getByCodInterno:', Date.now() - t1, 'ms');
      if (!pedido) throw new Error('Pedido no encontrado');

      // Guard: si ya existe una asignación activa para este pedido+empleado, no duplicar
      const yaAsignado = await Detalle_Pedido_Almacen_ChequeoRepository.existeAsignacionActiva(id_empleado, pedido.id_pedido_alm, t);
      if (yaAsignado) {
        await t.commit();
        return;
      }

      // const t2 = Date.now();
      await Detalle_Pedido_Almacen_ChequeoRepository.asignarDetallesPedidoAChequeo(id_empleado, pedido.id_pedido_alm, t);
      //  console.log('asignarDetalles total:', Date.now() - t2, 'ms');

      //  const t3 = Date.now();
      await t.commit();
      // console.log('commit:', Date.now() - t3, 'ms');

      // console.log('TOTAL:', Date.now() - t0, 'ms');
      return;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  },

  getDetalleAsignadoChequeo: async (id_empleado: string, id_pedido_alm?: string) => {
    const filas = await Detalle_Pedido_Almacen_ChequeoRepository.getDetallesAsignados(id_empleado, id_pedido_alm);

    // Collect unique article IDs to fetch stock + ubicacion in one query
    const articuloIds = [...new Set(
      filas
        .map((f: any) => {
          const id = f?.detalle_pedido?.articulo?.id_artic
            ?? (f as any).getDataValue?.('detalle_pedido')?.articulo?.id_artic
            ?? f?.toJSON()?.detalle_pedido?.articulo?.id_artic;
          return id;
        })
        .filter(Boolean)
    )];
    let stockMap: Map<string, { existencias: number; ubicacion: string | null }> = new Map();

    if (articuloIds.length > 0) {
      const stockRows = await Stock_Ubicacion_Lote.findAll({
        where: { id_articulo: articuloIds },
        attributes: ['id_articulo', 'id_lote', 'cantidad', 'cantidad_apartada', 'id_ubicacion_sucursal'],
        include: [{
          model: Ubicacion_Sucursal,
          as: 'ubicacion',
          attributes: ['pasillo_ub', 'anaquel_ub', 'nivel_ub', 'posicion_ub'],
          required: false,
        }],
      });

      // Group by id_articulo: sum existencias, pick first ubicacion with value
      for (const rawRow of stockRows as any[]) {
        const row = rawRow.toJSON ? rawRow.toJSON() : rawRow;
        const artId = row.id_articulo;
        const existing = stockMap.get(artId);
        const parts = [row.ubicacion?.pasillo_ub, row.ubicacion?.anaquel_ub, row.ubicacion?.nivel_ub, row.ubicacion?.posicion_ub]
          .filter(Boolean).join('-');
        const ubi = parts || null;
        const disponible = Math.max(0, Number(row.cantidad ?? 0) - Number(row.cantidad_apartada ?? 0));
        if (existing) {
          existing.existencias += disponible;
          if (!existing.ubicacion && ubi) existing.ubicacion = ubi;
        } else {
          stockMap.set(artId, { existencias: disponible, ubicacion: ubi });
        }
      }
    }

    // Attach existencias/ubicacion to each fila
    return filas.map((f: any) => {
      const plain = f.toJSON();
      const artId = plain?.detalle_pedido?.articulo?.id_artic;
      const stock = artId ? stockMap.get(artId) : undefined;
      return {
        ...plain,
        existencias: stock?.existencias ?? 0,
        ubicacion: stock?.ubicacion ?? null,
      };
    });
  },

  /*FIN CHEQUEO  */
  surtidoArticuloAsignado: async (id_detalle_asignacion: string, reqs: ICreateDetallePedidoAlmacenLote) => {
    const t = await dbLocal.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED
    });

    try {
      const actualizado = await Detalle_Pedido_Almacen_AsignacionRepository.marcarSurtido(id_detalle_asignacion, t);
      if (!actualizado) throw new Error('No se pudo actualizar el estado del artículo asignado.');

      const id_detalle_pedido = actualizado.id_detalle_pedido_almacen;

      const reqsConIdDetalle = { ...reqs, id_detalle_pedido };

      if (Array.isArray(reqs.lotes) && reqs.lotes.length > 0) {
        await Detalle_Pedido_Almacen_LoteRepository.create(reqsConIdDetalle, t);

        // Queda en "Movimientos de artículos": de qué ubicación se tomó cada lote para este pedido y quién lo surtió
        const [ctxMov] = await dbLocal.query<any>(`
          SELECT d.id_articulo, d.id_pedido_almacen, p.cod_int_pedido_alm
          FROM detalle_pedido_almacen d JOIN pedido_almacen p ON p.id_pedido_alm = d.id_pedido_almacen
          WHERE d.id_detalle_pedido_almacen = :id`,
          { replacements: { id: id_detalle_pedido }, type: QueryTypes.SELECT, transaction: t });
        for (const l of reqs.lotes as any[]) {
          if (!l?.id_stock_ubicacion_lote || !(Number(l.cantidad) > 0) || !ctxMov) continue;
          const [stock] = await dbLocal.query<any>(
            `SELECT id_empresa_sucursal FROM stock_ubicacion_lote WHERE id_stock_ubicacion_lote = :id`,
            { replacements: { id: l.id_stock_ubicacion_lote }, type: QueryTypes.SELECT, transaction: t });
          if (!stock?.id_empresa_sucursal) continue;
          await registrarTrasladoInterno(t, {
            id_empresa: stock.id_empresa_sucursal, id_articulo: ctxMov.id_articulo, id_lote: l.id_lote_sucursal ?? null,
            id_origen_ubicacion: l.id_ubicacion_sucursal ?? null, id_destino_ubicacion: null,
            cantidad: Number(l.cantidad), id_empleado: (actualizado as any).id_usuario ?? null,
            id_pedido: ctxMov.id_pedido_almacen, accion: 'Surtido', via: 'app', destino_texto: `Pedido ${String(ctxMov.cod_int_pedido_alm).trim()}`,
          });
        }
      }

      if (reqs.negacion && reqs.negacion.cantidad_negada > 0) {
        await Detalle_Pedido_NegadoRepository.reemplazarDeSurtido(
          {
            id_detalle_pedido_almacen: id_detalle_pedido,
            cantidad_negada: reqs.negacion.cantidad_negada,
            motivo: reqs.negacion.motivo,
            comentario: reqs.negacion.comentario ?? null,
          },
          t
        );
      } else {
        // Lo pedido que no quedó cubierto por lotes (sin existencia, o existencia fuera de la caducidad del agente) se niega
        // solo: si no, el renglón se daba por surtido sin lote ni negación, y más adelante podía chequearse y facturarse
        // sin descontar existencia ni kardex.
        const lotesSurtidos = (Array.isArray(reqs.lotes) ? reqs.lotes : []).reduce((s: number, l: any) => s + (Number(l?.cantidad) || 0), 0);
        const [det] = await dbLocal.query<any>(
          `SELECT cant_pedida FROM detalle_pedido_almacen WHERE id_detalle_pedido_almacen = :id`,
          { replacements: { id: id_detalle_pedido }, type: QueryTypes.SELECT, transaction: t });
        const faltante = (Number(det?.cant_pedida) || 0) - lotesSurtidos;
        if (faltante > 0) {
          await Detalle_Pedido_NegadoRepository.reemplazarDeSurtido(
            {
              id_detalle_pedido_almacen: id_detalle_pedido,
              cantidad_negada: faltante,
              motivo: 'SIN_EXISTENCIA',
              comentario: 'Negado automáticamente: sin existencia (o sin lote que cumpla) al surtir',
            },
            t
          );
        }
      }

      await t.commit();
      return { mensaje: 'Artículo marcado como surtido.' };
    } catch (error) {
      await t.rollback();
      throw error;
    }
  },
  getAllDiaAgente: async (fecha: string, id_agente: string) => {
    const agente = await AgenteRepository.getByIdEmpleado(id_agente)

    return await Pedido_AlmacenRepository.getAllDiaAgente(fecha, agente.id_agente);
  },
  getDetalleAsignado: async (
    id_usuario: string,
    id_empresa: string,
    id_pedido_alm: string,
  ) => {
    const asignacion =
      await Detalle_Pedido_Almacen_AsignacionRepository.getDetalleAsignado(
        id_usuario,
        id_pedido_alm,
      );
    // console.log("ASIGNACIÓN OBTENIDA EN SERVICIO:", asignacion);
    if (!asignacion) {
      const pendientes =
        await Detalle_Pedido_Almacen_AsignacionRepository.countPendientesByPedido(
          id_pedido_alm,
        );

      if (pendientes === 0) {
        await Pedido_AlmacenRepository.marcarPedidoComoSurtido(
          id_pedido_alm
        );
      }

      return null;
    }

    const planSurtidoFefo =
      await Stock_Ubicacion_LoteRepository.getLotesMinimosConUbicaciones(
        asignacion.detalle.id_articulo,
        id_empresa,
        asignacion.detalle.cant_pedida,
        { mesesMinCaducidad: await mesesMinCaducidadDelPedido(id_pedido_alm) },
      );

    // Encabezado para el surtidor: código del pedido, cliente y agente
    const [pedido_info] = await dbLocal.query<any>(`
      SELECT pa.cod_int_pedido_alm,
             ca.razon_social_cliente_alm,
             ca.nom_corto_cliente_alm,
             CONCAT(e_ag.nombre_empleado, ' ', e_ag.ap_pat_empleado) AS agente
        FROM pedido_almacen pa
        LEFT JOIN cliente_almacen ca ON ca.id_cliente_alm = pa.id_cliente_pedido_alm
        LEFT JOIN agente_de_venta av ON av.id_agente = pa.id_agente_pedido_alm
        LEFT JOIN empleado e_ag ON e_ag.id_empleado = av.id_empleado
       WHERE pa.id_pedido_alm = :id`,
      { replacements: { id: asignacion.detalle.id_pedido_almacen ?? id_pedido_alm }, type: QueryTypes.SELECT });

    return {
      asignacion,
      planSurtidoFefo,
      pedido_info: pedido_info
        ? {
          cod_int_pedido_alm: pedido_info.cod_int_pedido_alm,
          razon_social: String(pedido_info.razon_social_cliente_alm ?? '').trim(),
          nombre_comercial: String(pedido_info.nom_corto_cliente_alm ?? '').trim(),
          agente: String(pedido_info.agente ?? '').trim(),
        }
        : null,
    };
  },

  // Un doble clic (o dos peticiones seguidas del mismo usuario) no debe asignar dos veces: la segunda espera y recibe el
  // mismo resultado que la primera.
  // id_pedido_elegido (opcional): el surtidor escoge cuál pedido surtir; si no viene, se le da el más urgente.
  asignarPedidoSurtidor: async (id_usuario: string, id_empresa: string, id_pedido_elegido?: string): Promise<any> => {
    const enCurso = asignacionesEnCurso.get(id_usuario);
    if (enCurso) return enCurso;
    const trabajo = Pedido_AlmacenService.asignarPedidoSurtidorUnico(id_usuario, id_empresa, id_pedido_elegido);
    asignacionesEnCurso.set(id_usuario, trabajo);
    try { return await trabajo; } finally { asignacionesEnCurso.delete(id_usuario); }
  },

  asignarPedidoSurtidorUnico: async (id_usuario: string, id_empresa: string, id_pedido_elegido?: string): Promise<any> => {
    // Si el usuario ya tiene un pedido asignado, se le regresa ese (no se le da otro)
    const previo = await Detalle_Pedido_Almacen_AsignacionRepository.algunPedidoAsignado(id_usuario);
    if (previo) return { mensaje: 'Ya tienes un pedido asignado.', id_pedido_alm: previo };

    let pedidoMasUrgente: string | null;
    if (id_pedido_elegido) {
      // Pedido escogido por el surtidor: debe seguir en la lista de por surtir (nadie lo ha empezado)
      const elegido = await Pedido_Almacen.findOne({
        where: { id_pedido_alm: id_pedido_elegido, status_pedido_alm: 'CA', inicio_surtido: null },
        attributes: ['id_pedido_alm'], raw: true,
      });
      if (!elegido) throw { status: 409, message: 'Ese pedido ya no está disponible (otro surtidor lo tomó o cambió de estado).' };
      pedidoMasUrgente = id_pedido_elegido;
    } else {
      pedidoMasUrgente = await Pedido_AlmacenRepository.getPedidoMasUrgentePorSurtir();
    }
    if (!pedidoMasUrgente) {
      return { mensaje: 'No hay pedidos por surtir en este momento.' };
    }

    // Obtener artículos del pedido con su cantidad
    const detalles = await Detalle_Pedido_AlmacenRepository.getDetallesConArticuloPorPedido(pedidoMasUrgente);

    // Para cada artículo, obtener su primera ubicación FEFO (respetando la caducidad mínima del agente)
    const mesesMinUrgente = await mesesMinCaducidadDelPedido(pedidoMasUrgente);
    const detallesConUbicacion = await Promise.all(
      detalles.map(async (d) => {
        const plan = await Stock_Ubicacion_LoteRepository.getLotesMinimosConUbicaciones(
          d.id_articulo,
          id_empresa,
          d.cant_pedida,
          { mesesMinCaducidad: mesesMinUrgente },
        );
        // Si ningún lote cumple la caducidad del agente, se ordena por donde está el mejor lote que hay (se le consulta al agente)
        return { ...d, ubicacion: plan.detalles[0]?.ubicacion ?? (plan as any).mejor_lote_fuera_de_regla?.ubicacion_obj ?? null };
      })
    );

    // Ordenar como se recorre el almacén: pasillos 1A, A, B, C, D, E, F, G, H, R; sin ubicación; tarimas (ver helpers/ordenSurtido)
    detallesConUbicacion.sort((a, b) => compararUbicacionesSurtido(a.ubicacion, b.ubicacion));

    const detallesOrdenados = detallesConUbicacion.map((d, i) => ({
      id_detalle_pedido_almacen: d.id_detalle_pedido_almacen,
      orden: i + 1,
    }));

    const t = await dbLocal.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED
    });
    try {
      // Candado: si otro surtidor lo tomó mientras se calculaba el orden, no se vuelve a asignar
      const candado = await Pedido_Almacen.findByPk(pedidoMasUrgente, {
        attributes: ['id_pedido_alm', 'inicio_surtido'], transaction: t, lock: t.LOCK.UPDATE,
      });
      if (!candado || candado.inicio_surtido) {
        await t.rollback();
        throw { status: 409, message: 'Ese pedido ya lo tomó otro surtidor. Vuelve a intentarlo.' };
      }
      await Pedido_AlmacenRepository.iniciarSurtido(pedidoMasUrgente, t);
      await Detalle_Pedido_Almacen_AsignacionRepository.asignarDetallesPedidoASurtidor(id_usuario, detallesOrdenados, t);
      await t.commit();
    } catch (err: any) {
      if (err?.status !== 409) await t.rollback().catch(() => undefined);
      throw err;
    }

    return { mensaje: 'Pedido asignado al surtidor.', id_pedido_alm: pedidoMasUrgente };
  },
  getDetallesPedido: async (id_pedido_alm: string) => {

    return await Detalle_Pedido_AlmacenRepository.findByIDPedido(id_pedido_alm);
  },

  porSurtir: async (id_usuario: string) => {
    const algunoActivoParaMiUsuario = await Detalle_Pedido_Almacen_AsignacionRepository.algunPedidoAsignado(id_usuario);
    const pedidosPorSurtir = await Pedido_AlmacenRepository.porSurtir();


    return {
      algunoActivoParaMiUsuario,
      pedidosPorSurtir
    };
  },



  pedidosEnCaptura: async (id_cliente_alm: string, id_agente?: string) => {
    return await Pedido_AlmacenRepository.pedidosEnCaptura(id_cliente_alm, id_agente);
  },
  pedidosEnCotizacion: async (id_cliente_alm: string) => {
    return await Pedido_AlmacenRepository.pedidosEnCotizacion(id_cliente_alm);
  },
  getByID: async (id: string) => {
    return await Pedido_AlmacenRepository.getByID(id);
  },

  getByCodInterno: async (cod: string) => {
    return await Pedido_AlmacenRepository.getByCodInterno(cod);
  },

  create: async (data: ICreatePedidoAlmacenCompleto) => {
    // Un artículo sin precio (menos de 1 centavo) no se puede pedir: se rechaza todo el pedido antes de crear nada
    const sinPrecio = (data.detalle ?? []).filter((i: any) => !(Number(i.precio_unitario) >= 0.01));
    if (sinPrecio.length > 0) {
      const nombres = sinPrecio.map((i: any) => i.descripcion ?? i.codigo_interno ?? i.id_articulo);
      throw { status: 400, message: `Hay artículos sin precio asignado, no se pueden pedir: ${nombres.join(', ')}. Quítalos del pedido.` };
    }

    const t = await dbLocal.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED
    });

    try {
      // 1. Validar agente
      const agente = await AgenteRepository.getByIdEmpleado(data.encabezado.id_agente_pedido_alm);
      if (!agente) throw new Error('Agente no encontrado.');

      // Deduplicación: si ya existe un pedido EC del mismo agente+cliente creado en los últimos 120s,
      // devolver ese en lugar de crear uno nuevo (evita duplicados por doble envío del frontend).
      const hace120s = new Date(Date.now() - 120_000);
      const pedidoReciente = await Pedido_Almacen.findOne({
        where: {
          id_agente_pedido_alm: agente.id_agente,
          id_cliente_pedido_alm: data.encabezado.id_cliente_pedido_alm,
          status_pedido_alm: 'EC',
          createdAt: { [Op.gte]: hace120s },
        },
        order: [['createdAt', 'DESC']],
      });
      if (pedidoReciente) {
        await t.rollback();
        return { id_pedido_alm: pedidoReciente.id_pedido_alm, solo_negados: false, _duplicado: true };
      }

      // 2. Generar folio interno
      const folioPedido = await Pedido_AlmacenRepository.getFolioPedido(agente.cod_identi_agente);
      //CAMBIAR ID_AGENTE
      const encabezado = data.encabezado;
      encabezado.id_agente_pedido_alm = agente.id_agente;


      // 3. Crear pedido
      const nuevoPedido = await Pedido_AlmacenRepository.create(
        {
          ...encabezado,
          cod_int_pedido_alm: folioPedido,

        },
        { transaction: t }
      );



      // 5. Separar ítems con y sin existencia
      const normales = data.detalle.filter((i: any) => Number(i.existencia_disponible ?? 1) > 0);
      const negados = data.detalle.filter((i: any) => Number(i.existencia_disponible ?? 1) <= 0);

      const soloNegados = normales.length === 0;

      // Si TODOS son negados: marcar pedido como 'NE' para que compras lo identifique
      if (soloNegados) {
        await nuevoPedido.update({ status_pedido_alm: 'NE' }, { transaction: t });
      }

      // Crear detalles de ítems con existencia (o todos si solo hay negados)
      const itemsNormalesACrear = soloNegados ? [] : normales;
      for (const item of itemsNormalesACrear) {
        await Detalle_Pedido_AlmacenRepository.addOrAccumulate(
          { ...item, id_pedido_almacen: nuevoPedido.id_pedido_alm },
          t
        );
      }

      // Registrar negados (en ambos casos: mixto o solo-negados)
      const itemsNegadosARegistrar = soloNegados ? data.detalle : negados;
      console.log('[NEGADOS] items a registrar:', itemsNegadosARegistrar.length, JSON.stringify(itemsNegadosARegistrar.map((i: any) => ({ id_articulo: i.id_articulo, existencia: i.existencia_disponible }))));
      for (const item of itemsNegadosARegistrar) {
        console.log('[NEGADOS] creando detalle para:', item.id_articulo);
        const detalle = await Detalle_Pedido_AlmacenRepository.addOrAccumulate(
          { ...item, id_pedido_almacen: nuevoPedido.id_pedido_alm },
          t
        );
        console.log('[NEGADOS] detalle creado id:', detalle.id_detalle_pedido_almacen);
        await Detalle_Pedido_NegadoRepository.create(
          {
            id_detalle_pedido_almacen: detalle.id_detalle_pedido_almacen,
            cantidad_negada: item.cantidad,
            motivo: 'SIN_EXISTENCIA',
            comentario: 'Artículo enviado a compras por el agente — sin existencia disponible',
          },
          t
        );
        console.log('[NEGADOS] detalle_pedido_negado creado OK');
      }

      // 6. Commit final
      await t.commit();

      return { ...nuevoPedido.toJSON(), negados_count: negados.length, solo_negados: soloNegados };
    } catch (error) {
      // 5. Rollback
      await t.rollback();
      throw error;
    }
  },

  actualizarDetallesPedidoServ: async (data: ActualizarDetallesPedidoRequest) => {
    return await Detalle_Pedido_AlmacenRepository.sincronizarCarrito(data);
  },

  cambiarStatusPedido: async (id_pedido: string, status: string) => {
    return await Pedido_Almacen.update(
      { status_pedido_alm: status },
      { where: { id_pedido_alm: id_pedido } }
    );
  },

  getClienteDelPedido: async (id_pedido: string): Promise<string | null> => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido, {
      attributes: ['id_cliente_pedido_alm'],
      raw: true,
    }) as any;
    return pedido?.id_cliente_pedido_alm ?? null;
  },

  verificarCredito: async (id_pedido: string): Promise<{
    excede: boolean;
    tiene_facturas_vencidas: boolean;
    limite: number;
    deuda_cxc: number;
    total_pedidos_activos: number;
    total_comprometido: number;
    id_pedido?: string;
    bloqueado: boolean; // true si excede límite O tiene facturas vencidas
  }> => {
    // 1. Obtener pedido y cliente
    const pedido = await Pedido_Almacen.findByPk(id_pedido, {
      attributes: ['id_pedido_alm', 'id_cliente_pedido_alm', 'status_pedido_alm'],
    });
    if (!pedido) throw new Error('Pedido no encontrado');

    const cliente = await ClienteAlmacen.findByPk(pedido.id_cliente_pedido_alm, {
      attributes: ['id_cliente_alm', 'limite_credito_cliente_alm'],
    });
    if (!cliente) throw new Error('Cliente no encontrado');

    const limite = Number(cliente.limite_credito_cliente_alm ?? 0);

    // 2. Verificar facturas vencidas (independiente del límite).
    // OJO: el estatus 'VEN' no se asigna solo al pasar la fecha (las cuentas se quedan en PEN/PAR),
    // así que se calcula por fecha. Hay un margen: se bloquea hasta el día 11 después del vencimiento.
    const DIAS_VENCIDA_PARA_BLOQUEAR = 11;
    const facturasVencidas = await Cuenta_Por_Cobrar.count({
      where: {
        id_cliente_alm: pedido.id_cliente_pedido_alm,
        estatus_cxc: { [Op.in]: ['PEN', 'PAR', 'VEN'] },
        saldo_pendiente: { [Op.gt]: 0 },
        fecha_vencimiento: { [Op.lte]: literal(`CURRENT_DATE - ${DIAS_VENCIDA_PARA_BLOQUEAR}`) },
      },
    });
    const tiene_facturas_vencidas = facturasVencidas > 0;

    // 3. Deuda CxC (pendientes + parciales + vencidas)
    const cxcResult = await Cuenta_Por_Cobrar.findOne({
      attributes: [[fn('COALESCE', fn('SUM', col('saldo_pendiente')), 0), 'total']],
      where: {
        id_cliente_alm: pedido.id_cliente_pedido_alm,
        estatus_cxc: { [Op.in]: ['PEN', 'PAR', 'VEN'] },
      },
      raw: true,
    }) as any;
    const deuda_cxc = Number(cxcResult?.total ?? 0);

    // Sin límite configurado → solo bloquea por facturas vencidas
    if (limite === 0) {
      const bloqueado = tiene_facturas_vencidas;
      if (bloqueado && pedido.status_pedido_alm === 'EC') {
        await Pedido_Almacen.update(
          { status_pedido_alm: 'CO' },
          { where: { id_pedido_alm: id_pedido } }
        );
      }
      return { excede: false, tiene_facturas_vencidas, limite: 0, deuda_cxc, total_pedidos_activos: 0, total_comprometido: deuda_cxc, id_pedido, bloqueado };
    }

    // 4. Total comprometido en pedidos EC/CA del cliente — excluyendo el pedido actual
    const detalles = await Detalle_Pedido_Almacen.findAll({
      attributes: ['precio_venta', 'cant_pedida'],
      include: [{
        model: Pedido_Almacen,
        as: 'pedido',
        attributes: [],
        where: {
          id_cliente_pedido_alm: pedido.id_cliente_pedido_alm,
          status_pedido_alm: { [Op.in]: ['EC', 'CA'] },
          id_pedido_alm: { [Op.ne]: id_pedido },
        },
        required: true,
      }],
      raw: true,
    }) as any[];
    const total_pedidos_activos = detalles.reduce(
      (acc, d) => acc + Number(d.precio_venta) * Number(d.cant_pedida), 0
    );

    // 5. Total del pedido actual
    const detallesPedidoActual = await Detalle_Pedido_Almacen.findAll({
      attributes: ['precio_venta', 'cant_pedida'],
      include: [{
        model: Pedido_Almacen,
        as: 'pedido',
        attributes: [],
        where: { id_pedido_alm: id_pedido },
        required: true,
      }],
      raw: true,
    }) as any[];
    const total_pedido_actual = detallesPedidoActual.reduce(
      (acc, d) => acc + Number(d.precio_venta) * Number(d.cant_pedida), 0
    );

    const total_comprometido = deuda_cxc + total_pedidos_activos + total_pedido_actual;
    const excede = total_comprometido > limite;
    const bloqueado = excede || tiene_facturas_vencidas;

    // 6. Si bloqueado y el pedido está en EC → moverlo a CO (cotización)
    if (bloqueado && pedido.status_pedido_alm === 'EC') {
      await Pedido_Almacen.update(
        { status_pedido_alm: 'CO' },
        { where: { id_pedido_alm: id_pedido } }
      );
    }

    return { excede, tiene_facturas_vencidas, limite, deuda_cxc, total_pedidos_activos, total_comprometido, id_pedido, bloqueado };
  },

  // Solo lectura: por qué un pedido está en Cotización y cómo está el cliente (para autorizarlo).
  // Crédito de un cliente mientras se arma un pedido: límite, lo que ya debe y lo que tiene en otros pedidos
  // capturados (EC/CA). `excluir` = el pedido que se está armando, para no contarlo dos veces.
  getCreditoCliente: async (id_cliente: string, excluir?: string) => {
    const [cli] = await dbLocal.query<any>(
      `SELECT COALESCE(limite_credito_cliente_alm, 0) AS limite FROM cliente_almacen WHERE id_cliente_alm = :id_cliente`,
      { replacements: { id_cliente }, type: QueryTypes.SELECT });
    if (!cli) throw { status: 404, message: 'Cliente no encontrado.' };
    const [saldo] = await dbLocal.query<any>(
      `SELECT COALESCE(SUM(saldo_pendiente), 0) AS total FROM cuenta_por_cobrar
       WHERE id_cliente_alm = :id_cliente AND estatus_cxc IN ('PEN','PAR','VEN') AND saldo_pendiente > 0`,
      { replacements: { id_cliente }, type: QueryTypes.SELECT });
    const [otros] = await dbLocal.query<any>(
      `SELECT COALESCE(SUM(d.precio_venta * d.cant_pedida), 0) AS total
       FROM detalle_pedido_almacen d JOIN pedido_almacen p ON p.id_pedido_alm = d.id_pedido_almacen
       WHERE p.id_cliente_pedido_alm = :id_cliente AND p.status_pedido_alm IN ('EC', 'CA')
         ${excluir ? 'AND p.id_pedido_alm <> :excluir' : ''}`,
      { replacements: { id_cliente, excluir: excluir ?? null }, type: QueryTypes.SELECT });
    const limite = Number(cli.limite);
    const saldo_total = Number(saldo?.total ?? 0);
    const pedidos_capturados = Number(otros?.total ?? 0);
    return { limite, saldo_total, pedidos_capturados, disponible_antes: limite - saldo_total - pedidos_capturados };
  },

  getAnalisisCredito: async (id_pedido: string) => {
    const DIAS_BLOQUEO = 11; // mismo margen que verificarCredito

    const [cab] = await dbLocal.query<any>(`
      SELECT pa.id_pedido_alm, pa.cod_int_pedido_alm, pa.status_pedido_alm, pa.id_cliente_pedido_alm,
             ca.razon_social_cliente_alm, ca.nom_corto_cliente_alm, ca.rfc_cliente_alm,
             COALESCE(ca.limite_credito_cliente_alm, 0) AS limite,
             COALESCE((SELECT SUM(d.precio_venta * d.cant_pedida)
                       FROM detalle_pedido_almacen d WHERE d.id_pedido_almacen = pa.id_pedido_alm), 0) AS total_pedido
      FROM pedido_almacen pa
      JOIN cliente_almacen ca ON ca.id_cliente_alm = pa.id_cliente_pedido_alm
      WHERE pa.id_pedido_alm = :id_pedido
    `, { replacements: { id_pedido }, type: QueryTypes.SELECT });
    if (!cab) throw { status: 404, message: 'Pedido no encontrado.' };

    const facturas = await dbLocal.query<any>(`
      SELECT cxc.id_cxc,
             COALESCE(f.folio_factura::text, r.folio_remision::text) AS folio,
             TO_CHAR(cxc."createdAt"::date, 'YYYY-MM-DD')       AS fecha_emision,
             TO_CHAR(cxc.fecha_vencimiento, 'YYYY-MM-DD')       AS fecha_vencimiento,
             cxc.monto_total, cxc.monto_pagado, cxc.saldo_pendiente, cxc.estatus_cxc,
             (CURRENT_DATE - cxc.fecha_vencimiento)::int        AS dias_vencida
      FROM cuenta_por_cobrar cxc
      LEFT JOIN facturas f ON f.id_factura  = cxc.id_factura
      LEFT JOIN remision r ON r.id_remision = cxc.id_remision
      WHERE cxc.id_cliente_alm = :cli
        AND cxc.estatus_cxc IN ('PEN', 'PAR', 'VEN')
        AND cxc.saldo_pendiente > 0
      ORDER BY cxc.fecha_vencimiento ASC
    `, { replacements: { cli: cab.id_cliente_pedido_alm }, type: QueryTypes.SELECT });

    const [otros] = await dbLocal.query<any>(`
      SELECT COALESCE(SUM(d.precio_venta * d.cant_pedida), 0) AS total
      FROM detalle_pedido_almacen d
      JOIN pedido_almacen p ON p.id_pedido_alm = d.id_pedido_almacen
      WHERE p.id_cliente_pedido_alm = :cli
        AND p.status_pedido_alm IN ('EC', 'CA')
        AND p.id_pedido_alm <> :id_pedido
    `, { replacements: { cli: cab.id_cliente_pedido_alm, id_pedido }, type: QueryTypes.SELECT });

    const facturasNum = facturas.map((f: any) => ({
      id_cxc: f.id_cxc,
      folio: f.folio,
      fecha_emision: f.fecha_emision,
      fecha_vencimiento: f.fecha_vencimiento,
      total: Number(f.monto_total),
      pagado: Number(f.monto_pagado),
      saldo: Number(f.saldo_pendiente),
      dias_vencida: Number(f.dias_vencida),
    }));

    const limite = Number(cab.limite);
    const total_pedido = Number(cab.total_pedido);
    const total_pedidos_activos = Number(otros?.total ?? 0);
    const saldo_total = facturasNum.reduce((s: number, f: any) => s + f.saldo, 0);
    const saldo_vencido = facturasNum.filter((f: any) => f.dias_vencida > 0).reduce((s: number, f: any) => s + f.saldo, 0);
    const facturas_bloqueantes = facturasNum.filter((f: any) => f.dias_vencida >= DIAS_BLOQUEO);
    const total_comprometido = saldo_total + total_pedidos_activos + total_pedido;
    const excede_limite = limite > 0 && total_comprometido > limite;

    return {
      pedido: {
        id_pedido_alm: cab.id_pedido_alm,
        cod_int_pedido_alm: cab.cod_int_pedido_alm,
        status_pedido_alm: cab.status_pedido_alm,
        total: total_pedido,
      },
      cliente: {
        id_cliente_alm: cab.id_cliente_pedido_alm,
        razon_social: cab.razon_social_cliente_alm,
        nom_corto: cab.nom_corto_cliente_alm,
        rfc: cab.rfc_cliente_alm,
      },
      resumen: {
        limite,
        saldo_total,
        saldo_vencido,
        total_pedidos_activos,
        total_pedido,
        total_comprometido,
        excede_limite,
        excedente: excede_limite ? total_comprometido - limite : 0,
        dias_para_bloquear: DIAS_BLOQUEO,
        facturas_bloqueantes: facturas_bloqueantes.length,
        motivos: [
          ...(excede_limite ? ['Excede el límite de crédito'] : []),
          ...(facturas_bloqueantes.length ? [`Tiene ${facturas_bloqueantes.length} factura(s) con ${DIAS_BLOQUEO} días o más de vencida`] : []),
        ],
      },
      facturas: facturasNum,
    };
  },

  // Cuánto tarda el cliente en pagar las facturas que ya liquidó (más recientes primero).
  getHistorialPagosCliente: async (id_cliente_alm: string) => {
    const filas = await dbLocal.query<any>(`
      SELECT cxc.id_cxc,
             COALESCE(f.folio_factura::text, r.folio_remision::text) AS folio,
             TO_CHAR(cxc."createdAt"::date, 'YYYY-MM-DD')   AS fecha_emision,
             TO_CHAR(cxc.fecha_vencimiento, 'YYYY-MM-DD')   AS fecha_vencimiento,
             TO_CHAR(MAX(p.fecha_pago), 'YYYY-MM-DD')       AS fecha_pago,
             cxc.monto_total,
             (MAX(p.fecha_pago) - cxc."createdAt"::date)::int AS dias_desde_emision,
             (MAX(p.fecha_pago) - cxc.fecha_vencimiento)::int AS dias_vs_vencimiento
      FROM cuenta_por_cobrar cxc
      JOIN pago_cxc p ON p.id_cxc = cxc.id_cxc AND p.estatus_pago = 'APL'
      LEFT JOIN facturas f ON f.id_factura  = cxc.id_factura
      LEFT JOIN remision r ON r.id_remision = cxc.id_remision
      WHERE cxc.id_cliente_alm = :id_cliente_alm AND cxc.estatus_cxc = 'PAG'
      GROUP BY cxc.id_cxc, f.folio_factura, r.folio_remision, cxc."createdAt", cxc.fecha_vencimiento, cxc.monto_total
      ORDER BY MAX(p.fecha_pago) DESC
      LIMIT 60
    `, { replacements: { id_cliente_alm }, type: QueryTypes.SELECT });

    const pagos = filas.map((f: any) => ({
      id_cxc: f.id_cxc,
      folio: f.folio,
      fecha_emision: f.fecha_emision,
      fecha_vencimiento: f.fecha_vencimiento,
      fecha_pago: f.fecha_pago,
      total: Number(f.monto_total),
      dias_desde_emision: Number(f.dias_desde_emision),
      dias_vs_vencimiento: Number(f.dias_vs_vencimiento), // positivo = pagó tarde
    }));
    const n = pagos.length;
    const prom = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);
    return {
      pagos,
      resumen: {
        facturas_pagadas: n,
        promedio_dias_pago: prom(pagos.map(p => p.dias_desde_emision)),
        promedio_dias_retraso: prom(pagos.map(p => p.dias_vs_vencimiento)),
        pagadas_con_retraso: pagos.filter(p => p.dias_vs_vencimiento > 0).length,
      },
    };
  },




  getCambiosPrecioChequeo: async (id_pedido_alm: string) => {


    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, {
      attributes: ['id_pedido_alm', 'id_cliente_pedido_alm'],
    });
    if (!pedido) throw new Error('Pedido no encontrado');

    const cliente = await ClienteAlmacen.findByPk(pedido.id_cliente_pedido_alm, {
      attributes: ['id_lista_precio_cliente_alm', 'id_empresa_sys_anterior'],
    }) as any;
    // Las empresas propias (traspasos entre nuestras sucursales) no llevan cambio de precio por autorizar
    if (cliente?.id_empresa_sys_anterior != null) return [];
    const idLista = cliente?.id_lista_precio_cliente_alm;
    if (!idLista) return [];

    const detalles = await Detalle_Pedido_Almacen.findAll({
      where: { id_pedido_almacen: id_pedido_alm },
      attributes: ['id_detalle_pedido_almacen', 'precio_venta', 'id_articulo', 'cant_pedida', 'es_oferta'],
      include: [{
        model: Articulo,
        as: 'articulo',
        attributes: ['id_artic', 'des_artic', 'cod_barr_artic'],
        required: false,
      }],
    }) as any[];

    const idsArticulos = [...new Set(
      detalles
        .map(det => (det.toJSON ? det.toJSON() : det))
        .map((plain: any) => plain.articulo?.id_artic ?? plain.id_articulo)
        .filter(Boolean)
    )];

    const precios = idsArticulos.length
      ? await DetalleListaPrecio.findAll({
          where: { id_lista_precio: idLista, id_artic: { [Op.in]: idsArticulos } },
          attributes: ['id_artic', 'precios'],
          raw: true,
        }) as any[]
      : [];
    const mapaPrecios = new Map(precios.map((p: any) => [p.id_artic, Number(p.precios)]));

    const resultado: any[] = [];
    for (const det of detalles) {
      const plain = det.toJSON ? det.toJSON() : det;
      const idArticulo = plain.articulo?.id_artic ?? plain.id_articulo;
      if (!idArticulo) continue;
      // Una oferta conserva su precio promocional: no es un "cambio de precio" por autorizar
      if (plain.es_oferta) continue;

      const pActual = mapaPrecios.get(idArticulo);
      if (pActual === undefined) continue;

      const pVenta = Number(plain.precio_venta);
      // Solo cuenta si el precio subió MÁS de $2 por pieza (aunque sea en un solo renglón). Diferencias de
      // $2 o menos se facturan con el precio capturado, sin pedir autorización.
      if (+(pActual - pVenta).toFixed(2) > UMBRAL_CAMBIO_PRECIO) {
        resultado.push({
          id_detalle_pedido_almacen: plain.id_detalle_pedido_almacen,
          des_artic: plain.articulo?.des_artic ?? '',
          cod_barr_artic: plain.articulo?.cod_barr_artic ?? '',
          precio_pedido: pVenta,
          precio_actual: pActual,
          diferencia: +(pActual - pVenta).toFixed(2),
          cant_pedida: plain.cant_pedida,
        });
      }
    }
    return resultado;
  },

  // Muestra, línea por línea, cómo quedaría el pedido con una lista de precios SIN guardar nada.
  previsualizarListaPrecioPedido: async (id_pedido_alm: string, id_lista_precio: string) => {
    const r = await calcularCambiosListaPrecio(id_pedido_alm, id_lista_precio);
    return { lista: r.lista, lineas: r.lineas, totales: r.totales };
  },

  // Aplica una lista de precios a TODAS las líneas del pedido (solo antes de facturar).
  // Solo cambia detalle_pedido_almacen.precio_venta: no toca lotes, surtido ni chequeo, y la remisión/CxC
  // se crean después, al facturar, con estos precios. Las líneas de oferta conservan su precio promocional
  // y las que no tienen precio en la lista quedan como estaban; ambas se reportan.
  aplicarListaPrecioPedido: async (id_pedido_alm: string, id_lista_precio: string, usuario: string) => {
    const r = await calcularCambiosListaPrecio(id_pedido_alm, id_lista_precio);
    const cambios = r.lineas.filter(l => l.estado === 'CAMBIA');

    const t = await dbLocal.transaction();
    try {
      for (const c of cambios) {
        await Detalle_Pedido_Almacen.update(
          { precio_venta: c.precio_nuevo },
          { where: { id_detalle_pedido_almacen: c.id_detalle_pedido_almacen }, transaction: t },
        );
      }
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }

    console.log(`[Pedido ${r.cod_pedido}] ${usuario} aplicó la lista "${r.lista}": `
      + `${cambios.length} líneas, total ${r.totales.anterior.toFixed(2)} → ${r.totales.nuevo.toFixed(2)}`);

    return {
      lista: r.lista,
      actualizados: cambios.length,
      sin_precio: r.lineas.filter(l => l.estado === 'SIN_PRECIO').map(l => l.des_artic),
      ofertas_omitidas: r.lineas.filter(l => l.estado === 'OFERTA').map(l => l.des_artic),
      total_anterior: r.totales.anterior,
      total_nuevo: r.totales.nuevo,
    };
  },

  // Cambia el cliente de un pedido (solo antes de facturar). No toca artículos, precios, lotes ni surtido: la factura, la
  // remisión y la CxC se crean después con el cliente nuevo. Con cambiar_agente, el pedido pasa al agente del cliente nuevo.
  cambiarClientePedido: async (id_pedido_alm: string, id_cliente_alm: string, cambiar_agente: boolean, usuario: string) => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, {
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm', 'id_cliente_pedido_alm', 'id_agente_pedido_alm'],
    }) as any;
    if (!pedido) throw { status: 404, message: 'Pedido no encontrado.' };
    if (pedido.fecha_facturado_pedido_alm || !['EC', 'CO', 'CA', 'SU', 'CH', 'EM'].includes(pedido.status_pedido_alm)) {
      throw { status: 409, message: 'El cliente solo se puede cambiar antes de facturar el pedido.' };
    }
    if (pedido.id_cliente_pedido_alm === id_cliente_alm) throw { status: 400, message: 'El pedido ya es de ese cliente.' };

    const [cliente] = await dbLocal.query<any>(`
      SELECT id_cliente_alm, nom_corto_cliente_alm, razon_social_cliente_alm, rfc_cliente_alm,
             id_lista_precio_cliente_alm, id_agente_cliente_alm, id_interno_cliente_alm, activo_cliente_alm
        FROM cliente_almacen WHERE id_cliente_alm = :id`,
      { replacements: { id: id_cliente_alm }, type: QueryTypes.SELECT });
    if (!cliente) throw { status: 404, message: 'Cliente no encontrado.' };
    if (cliente.activo_cliente_alm === false) throw { status: 409, message: 'Ese cliente está desactivado.' };

    const cambios: any = { id_cliente_pedido_alm: id_cliente_alm };
    if (cambiar_agente && cliente.id_agente_cliente_alm) cambios.id_agente_pedido_alm = cliente.id_agente_cliente_alm;
    await Pedido_Almacen.update(cambios, { where: { id_pedido_alm } });

    const [agente] = await dbLocal.query<any>(`
      SELECT av.cod_identi_agente, e.nombre_empleado, e.ap_pat_empleado
        FROM agente_de_venta av LEFT JOIN empleado e ON e.id_empleado = av.id_empleado
       WHERE av.id_agente = :id`,
      { replacements: { id: cambios.id_agente_pedido_alm ?? pedido.id_agente_pedido_alm }, type: QueryTypes.SELECT });

    console.log(`[Pedido ${pedido.cod_int_pedido_alm}] ${usuario} cambió el cliente ${pedido.id_cliente_pedido_alm} → ${id_cliente_alm}`
      + `${cambios.id_agente_pedido_alm ? ' (y el agente)' : ''}`);

    return {
      cliente: {
        id_cliente_alm: cliente.id_cliente_alm,
        id_interno_cliente_alm: cliente.id_interno_cliente_alm,
        razon_social_cliente_alm: cliente.razon_social_cliente_alm,
        nom_corto_cliente_alm: cliente.nom_corto_cliente_alm,
        rfc_cliente_alm: cliente.rfc_cliente_alm,
        id_lista_precio_cliente_alm: cliente.id_lista_precio_cliente_alm,
      },
      agente: agente
        ? {
          cod_identi_agente: agente.cod_identi_agente,
          empleado: { nombre_empleado: agente.nombre_empleado, ap_pat_empleado: agente.ap_pat_empleado },
        }
        : null,
      agente_cambiado: !!cambios.id_agente_pedido_alm,
    };
  },

  // Cambia el precio de UN artículo (renglón) del pedido, solo antes de facturar. Igual que el cambio por lista, solo toca
  // detalle_pedido_almacen.precio_venta: la remisión/CxC se crean al facturar con este precio.
  cambiarPrecioDetallePedido: async (id_pedido_alm: string, id_detalle_pedido_almacen: string, precio: number, usuario: string) => {
    if (!Number.isFinite(precio) || precio < 0) throw { status: 400, message: 'Indica un precio válido (0 o mayor).' };

    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, {
      attributes: ['id_pedido_alm', 'cod_int_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm'],
    }) as any;
    if (!pedido) throw { status: 404, message: 'Pedido no encontrado.' };
    if (pedido.fecha_facturado_pedido_alm || !['EC', 'CO', 'CA', 'SU', 'CH', 'EM'].includes(pedido.status_pedido_alm)) {
      throw { status: 409, message: 'El precio solo se puede cambiar antes de facturar el pedido.' };
    }

    const det = await Detalle_Pedido_Almacen.findOne({
      where: { id_detalle_pedido_almacen, id_pedido_almacen: id_pedido_alm },
      attributes: ['id_detalle_pedido_almacen', 'id_articulo', 'cant_pedida', 'precio_venta'],
      include: [{ model: Articulo, as: 'articulo', attributes: ['des_artic'], required: false }],
    }) as any;
    if (!det) throw { status: 404, message: 'El artículo no pertenece a este pedido.' };

    const anterior = Number(det.precio_venta) || 0;
    const nuevo = +Number(precio).toFixed(2);
    await Detalle_Pedido_Almacen.update({ precio_venta: nuevo }, { where: { id_detalle_pedido_almacen } });

    const nombre = String((det.toJSON ? det.toJSON() : det).articulo?.des_artic ?? '').trim();
    console.log(`[Pedido ${pedido.cod_int_pedido_alm}] ${usuario} cambió el precio de "${nombre}": ${anterior.toFixed(2)} → ${nuevo.toFixed(2)}`);

    return {
      id_detalle_pedido_almacen,
      des_artic: nombre,
      cantidad: Number(det.cant_pedida) || 0,
      precio_anterior: anterior,
      precio_nuevo: nuevo,
    };
  },

  // Negar lo que se surtió pero no se pudo chequear (no estaba físicamente).
  // Esto NO debe facturarse ni descontarse como si se hubiera vendido: hay que
  // reducir el lote-detalle reservado y liberar su apartada de inmediato, o al
  // facturar se descuenta la cantidad ORIGINAL surtida (incluyendo lo negado)
  // en vez de solo lo realmente entregado.
  // Cambia el lote de una línea surtida (antes de facturar): libera lo apartado del lote anterior y aparta
  // la misma cantidad del lote nuevo. El chequeo y los precios no se tocan; solo el lote.
  // cantidadMover (opcional): pasa solo esas piezas al lote nuevo y deja el resto de la línea en el lote actual.
  cambiarLoteDetalle: async (
    id_detalle_pedido_almacen_lote: string,
    id_lote_nuevo: string,
    id_empresa: string,
    cantidadMover?: number,
  ) => {
    const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    try {
      const linea = await Detalle_Pedido_Almacen_LoteModel.findByPk(id_detalle_pedido_almacen_lote, {
        transaction: t, lock: t.LOCK.UPDATE,
      });
      if (!linea) throw new Error('La línea de lote no existe.');

      const [info] = await dbLocal.query<any>(`
        SELECT dpa.id_articulo, pa.cod_int_pedido_alm, pa.status_pedido_alm
        FROM detalle_pedido_almacen dpa
        JOIN pedido_almacen pa ON pa.id_pedido_alm = dpa.id_pedido_almacen
        WHERE dpa.id_detalle_pedido_almacen = :id`,
        { replacements: { id: linea.id_detalle_pedido_almacen }, type: QueryTypes.SELECT, transaction: t });
      if (!info) throw new Error('No se encontró el pedido de esta línea.');
      if (!['SU', 'CH', 'EM'].includes(info.status_pedido_alm)) {
        throw new Error('Solo se puede cambiar el lote mientras el pedido no esté facturado (Surtiendo, Chequeado o Empacado).');
      }
      if (linea.id_lote_sucursal === id_lote_nuevo) throw new Error('Ese ya es el lote de la línea.');

      const [lote] = await dbLocal.query<any>(
        `SELECT id_lote_sucursal, numero_lote_sucursal FROM lote_articulo_sucursal
         WHERE id_lote_sucursal = :l AND id_artic = :a AND id_empre = :e`,
        { replacements: { l: id_lote_nuevo, a: info.id_articulo, e: id_empresa }, type: QueryTypes.SELECT, transaction: t });
      if (!lote) throw new Error('El lote elegido no es de este artículo o no pertenece a esta sucursal.');

      const cantidadLinea = Number(linea.cantidad) || 0;
      const cantidad = cantidadMover === undefined ? cantidadLinea : Number(cantidadMover);
      if (!Number.isInteger(cantidad) || cantidad <= 0 || cantidad > cantidadLinea) {
        throw new Error(`La cantidad a pasar debe ser un entero de 1 a ${cantidadLinea}.`);
      }
      const loteAnterior = linea.id_lote_sucursal;

      // 1) Liberar lo apartado del lote anterior
      let porLiberar = cantidad;
      const filasAnt = await Stock_Ubicacion_Lote.findAll({
        where: { id_lote: loteAnterior, id_empresa_sucursal: id_empresa, cantidad_apartada: { [Op.gt]: 0 } },
        order: [['cantidad_apartada', 'DESC']], transaction: t, lock: t.LOCK.UPDATE,
      });
      for (const f of filasAnt) {
        if (porLiberar <= 0) break;
        const apartada = Number(f.cantidad_apartada) || 0;
        const liberar = Math.min(porLiberar, apartada);
        await f.update({ cantidad_apartada: apartada - liberar }, { transaction: t });
        porLiberar -= liberar;
      }

      // 2) Apartar en el lote nuevo (solo lo disponible)
      const filasNuevo = await Stock_Ubicacion_Lote.findAll({
        where: { id_lote: id_lote_nuevo, id_empresa_sucursal: id_empresa },
        transaction: t, lock: t.LOCK.UPDATE,
      });
      const disponible = filasNuevo.reduce((s, f) => s + Math.max(0, (Number(f.cantidad) || 0) - (Number(f.cantidad_apartada) || 0)), 0);
      if (disponible < cantidad) {
        throw new Error(`El lote ${String(lote.numero_lote_sucursal).trim()} solo tiene ${disponible} pz disponibles y la línea necesita ${cantidad}.`);
      }
      let porApartar = cantidad;
      // Primero lo que está en una UBICACIÓN de estantería, después la tarima y al final lo que no tiene ubicación;
      // dentro de cada grupo, la fila con más piezas libres.
      const idsUbic = filasNuevo.map(f => f.id_ubicacion_sucursal).filter(Boolean) as string[];
      const tipoDe = new Map<string, string>();
      if (idsUbic.length) {
        const us = await dbLocal.query<any>(
          `SELECT id_ubicacion_sucursal, tipo_ubicacion FROM ubicacion_sucursal WHERE id_ubicacion_sucursal IN (:ids)`,
          { replacements: { ids: idsUbic }, type: QueryTypes.SELECT, transaction: t });
        for (const u of us) tipoDe.set(u.id_ubicacion_sucursal, String(u.tipo_ubicacion ?? ''));
      }
      const rango = (f: Stock_Ubicacion_Lote) => (!f.id_ubicacion_sucursal ? 2 : tipoDe.get(f.id_ubicacion_sucursal) === 'TARIMA' ? 1 : 0);
      const ordenadas = [...filasNuevo].sort((a, b) =>
        rango(a) - rango(b)
        || ((Number(b.cantidad) || 0) - (Number(b.cantidad_apartada) || 0)) - ((Number(a.cantidad) || 0) - (Number(a.cantidad_apartada) || 0)));
      for (const f of ordenadas) {
        if (porApartar <= 0) break;
        const libre = Math.max(0, (Number(f.cantidad) || 0) - (Number(f.cantidad_apartada) || 0));
        const tomar = Math.min(libre, porApartar);
        if (tomar <= 0) continue;
        await f.update({ cantidad_apartada: (Number(f.cantidad_apartada) || 0) + tomar }, { transaction: t });
        porApartar -= tomar;
      }

      // 3) La línea queda con el lote nuevo (el lote "de factura" capturado a mano era del anterior)
      if (cantidad === cantidadLinea) {
        await linea.update({ id_lote_sucursal: id_lote_nuevo, lote_factura_numero: null, lote_factura_fecha: null }, { transaction: t });
      } else {
        // Solo una parte: la línea conserva el resto en el lote actual y las piezas que pasan van en una línea nueva
        await linea.update({ cantidad: cantidadLinea - cantidad }, { transaction: t });
        await Detalle_Pedido_Almacen_LoteModel.create({
          id_detalle_pedido_almacen_lote: uuidv4(),
          id_detalle_pedido_almacen: linea.id_detalle_pedido_almacen,
          id_lote_sucursal: id_lote_nuevo,
          cantidad,
          lote_factura_numero: null,
          lote_factura_fecha: null,
        } as any, { transaction: t });
      }

      await sincronizarChequeoConLineas(linea.id_detalle_pedido_almacen, t);
      await t.commit();
      return { cod_pedido: info.cod_int_pedido_alm, cantidad, lote_nuevo: String(lote.numero_lote_sucursal).trim() };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  // Asigna lote a piezas de un renglón que quedaron sin lote (pedido > suma de lotes). Aparta el stock del lote
  // elegido y agrega la línea de lote (o suma a la que ya exista de ese lote). Solo antes de facturar.
  asignarLoteFaltante: async (
    id_detalle_pedido_almacen: string,
    id_lote: string,
    cantidad: number,
    id_empresa: string,
    loteFactura?: { numero?: string | null; fecha?: string | null },
  ) => {
    const cant = Number(cantidad);
    if (!Number.isInteger(cant) || cant <= 0) throw new Error('La cantidad debe ser un entero mayor a 0.');
    // Lote que se imprime en la factura para estas piezas (opcional). Con él se crea una línea aparte.
    const numFact = (loteFactura?.numero ?? '').trim();
    let fechaFact: Date | null = null;
    if (numFact) {
      if (numFact.length > 60) throw new Error('El número de lote de factura es demasiado largo.');
      if (!loteFactura?.fecha || !/^\d{4}-\d{2}-\d{2}$/.test(loteFactura.fecha)) throw new Error('Captura la caducidad del lote de factura.');
      fechaFact = new Date(`${loteFactura.fecha}T12:00:00.000Z`);
      if (isNaN(fechaFact.getTime())) throw new Error('La caducidad del lote de factura no es válida.');
    }
    const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    try {
      const [info] = await dbLocal.query<any>(`
        SELECT dpa.id_articulo, dpa.cant_pedida, pa.id_pedido_alm, pa.cod_int_pedido_alm, pa.status_pedido_alm
        FROM detalle_pedido_almacen dpa
        JOIN pedido_almacen pa ON pa.id_pedido_alm = dpa.id_pedido_almacen
        WHERE dpa.id_detalle_pedido_almacen = :id`,
        { replacements: { id: id_detalle_pedido_almacen }, type: QueryTypes.SELECT, transaction: t });
      if (!info) throw new Error('No se encontró el renglón del pedido.');
      if (!['SU', 'CH', 'EM'].includes(info.status_pedido_alm)) {
        throw new Error('Solo se puede asignar lote mientras el pedido no esté facturado (Surtiendo, Chequeado o Empacado).');
      }

      const lineas = await Detalle_Pedido_Almacen_LoteModel.findAll({
        where: { id_detalle_pedido_almacen }, transaction: t, lock: t.LOCK.UPDATE,
      });
      const surtidas = lineas.reduce((n, l) => n + (Number(l.cantidad) || 0), 0);
      const faltan = Number(info.cant_pedida) - surtidas;
      if (faltan <= 0) throw new Error('Este renglón ya tiene lote en todas sus piezas.');
      if (cant > faltan) throw new Error(`Solo faltan ${faltan} pz por asignar lote.`);

      const [lote] = await dbLocal.query<any>(
        `SELECT id_lote_sucursal, numero_lote_sucursal FROM lote_articulo_sucursal
         WHERE id_lote_sucursal = :l AND id_artic = :a AND id_empre = :e`,
        { replacements: { l: id_lote, a: info.id_articulo, e: id_empresa }, type: QueryTypes.SELECT, transaction: t });
      if (!lote) throw new Error('El lote elegido no es de este artículo o no pertenece a esta sucursal.');

      const filas = await Stock_Ubicacion_Lote.findAll({
        where: { id_lote, id_empresa_sucursal: id_empresa }, transaction: t, lock: t.LOCK.UPDATE,
      });
      const libre = (f: any) => Math.max(0, (Number(f.cantidad) || 0) - (Number(f.cantidad_apartada) || 0));
      const disponible = filas.reduce((s, f) => s + libre(f), 0);
      if (disponible < cant) {
        throw new Error(`El lote ${String(lote.numero_lote_sucursal).trim()} solo tiene ${disponible} pz disponibles.`);
      }
      let porApartar = cant;
      for (const f of [...filas].sort((a, b) => libre(b) - libre(a))) {
        if (porApartar <= 0) break;
        const tomar = Math.min(libre(f), porApartar);
        if (tomar <= 0) continue;
        await f.update({ cantidad_apartada: (Number(f.cantidad_apartada) || 0) + tomar }, { transaction: t });
        porApartar -= tomar;
      }

      const misma = numFact ? undefined : lineas.find(l => l.id_lote_sucursal === id_lote && !l.lote_factura_numero);
      let lineaLote: any;
      if (misma) {
        await misma.update({ cantidad: (Number(misma.cantidad) || 0) + cant }, { transaction: t });
        lineaLote = misma;
      } else {
        lineaLote = await Detalle_Pedido_Almacen_LoteModel.create(
          {
            id_detalle_pedido_almacen_lote: uuidv4(), id_detalle_pedido_almacen, id_lote_sucursal: id_lote, cantidad: cant,
            ...(numFact ? { lote_factura_numero: numFact, lote_factura_fecha: fechaFact } : {}),
          } as any, { transaction: t });
      }

      // Si el renglón ya está en chequeo, la pantalla de chequeo lee sus cantidades de detalle_pedido_almacen_chequeo
      // (una fila por lote): se actualiza la de este lote o se agrega una nueva para el chequeador ya asignado.
      const chequeos = await Detalle_Pedido_Almacen_ChequeoModel.findAll({
        where: { id_detalle_pedido_almacen }, transaction: t, lock: t.LOCK.UPDATE,
      });
      if (chequeos.length > 0) {
        const delLote = chequeos.find(c => c.id_detalle_pedido_almacen_lote === lineaLote.id_detalle_pedido_almacen_lote);
        // Fila de chequeo "sin lote" (el renglón se chequeó antes de tener lote): sus piezas, y lo que ya se chequeó de
        // ellas, pasan a la fila de este lote. Así el objetivo del chequeo no se duplica y la factura/traslado ya lleva lote.
        const sinLote = chequeos.find(c => !c.id_detalle_pedido_almacen_lote && c.estado !== 'CANCELADO' && (Number(c.cant_surtida_lote) || 0) > 0);
        if (sinLote) {
          const mover = Math.min(cant, Number(sinLote.cant_surtida_lote) || 0);
          const chequeadas = Math.min(Number(sinLote.cant_chequeada) || 0, mover);
          if (delLote) {
            const surtidaNueva = (Number(delLote.cant_surtida_lote) || 0) + mover;
            const chequeadaNueva = (Number(delLote.cant_chequeada) || 0) + chequeadas;
            await delLote.update(
              { cant_surtida_lote: surtidaNueva, cant_chequeada: chequeadaNueva, ...(delLote.estado === 'TERMINADO' && chequeadaNueva < surtidaNueva ? { estado: 'ASIGNADO', fin: null } : {}) },
              { transaction: t },
            );
          } else {
            const completa = chequeadas >= mover;
            await Detalle_Pedido_Almacen_ChequeoModel.create({
              id_detalle_pedido_almacen,
              id_detalle_pedido_almacen_lote: lineaLote.id_detalle_pedido_almacen_lote,
              cant_surtida_lote: mover,
              cant_chequeada: chequeadas,
              id_empleado: sinLote.id_empleado,
              estado: completa ? 'TERMINADO' : (chequeadas > 0 ? 'EN_PROCESO' : 'ASIGNADO'),
              fecha_asignado: sinLote.fecha_asignado ?? new Date(),
              inicio: chequeadas > 0 ? (sinLote.inicio ?? new Date()) : null,
              fin: completa ? (sinLote.fin ?? new Date()) : null,
              nota: sinLote.nota ?? null,
            } as any, { transaction: t });
          }
          const restoSurtida = (Number(sinLote.cant_surtida_lote) || 0) - mover;
          if (restoSurtida <= 0) {
            await sinLote.update({ estado: 'CANCELADO', cant_surtida_lote: 0, cant_chequeada: 0 }, { transaction: t });
          } else {
            await sinLote.update(
              { cant_surtida_lote: restoSurtida, cant_chequeada: Math.max(0, (Number(sinLote.cant_chequeada) || 0) - chequeadas) },
              { transaction: t },
            );
          }
        } else if (delLote) {
          await delLote.update(
            { cant_surtida_lote: (Number(delLote.cant_surtida_lote) || 0) + cant, ...(delLote.estado === 'TERMINADO' ? { estado: 'ASIGNADO', fin: null } : {}) },
            { transaction: t },
          );
        } else {
          const base = chequeos[0];
          await Detalle_Pedido_Almacen_ChequeoModel.create({
            id_detalle_pedido_almacen,
            id_detalle_pedido_almacen_lote: lineaLote.id_detalle_pedido_almacen_lote,
            cant_surtida_lote: cant,
            cant_chequeada: 0,
            id_empleado: base.id_empleado,
            estado: 'ASIGNADO',
            fecha_asignado: new Date(),
            inicio: null,
            fin: null,
            nota: null,
          } as any, { transaction: t });
        }
      }

      // Renglón sin ninguna fila de chequeo (ej. estaba todo negado cuando el pedido se asignó a chequeo, así que no se
      // generó nada) pero el pedido YA está en chequeo: sin esta fila el lote recién asignado nunca aparece en la
      // pantalla de chequeo. Se crea para el chequeador que ya tiene el pedido.
      if (chequeos.length === 0 && info.status_pedido_alm === 'CH') {
        const [otro] = await dbLocal.query<any>(`
          SELECT c.id_empleado FROM detalle_pedido_almacen_chequeo c
          JOIN detalle_pedido_almacen d ON d.id_detalle_pedido_almacen = c.id_detalle_pedido_almacen
          WHERE d.id_pedido_almacen = :p AND c.estado <> 'CANCELADO'
          ORDER BY c.fecha_asignado DESC LIMIT 1`,
          { replacements: { p: info.id_pedido_alm }, type: QueryTypes.SELECT, transaction: t });
        if (otro?.id_empleado) {
          await Detalle_Pedido_Almacen_ChequeoModel.create({
            id_detalle_pedido_almacen,
            id_detalle_pedido_almacen_lote: lineaLote.id_detalle_pedido_almacen_lote,
            cant_surtida_lote: cant,
            cant_chequeada: 0,
            id_empleado: otro.id_empleado,
            estado: 'ASIGNADO',
            fecha_asignado: new Date(),
            inicio: null,
            fin: null,
            nota: null,
          } as any, { transaction: t });
        }
      }

      await sincronizarChequeoConLineas(id_detalle_pedido_almacen, t);
      await t.commit();
      return { cod_pedido: info.cod_int_pedido_alm, cantidad: cant, lote: String(lote.numero_lote_sucursal).trim() };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  // Corrige cuántas piezas se surtieron de un lote en un renglón (0 = quitar ese lote). Ajusta lo apartado del lote
  // y deja sincronizada la fila de chequeo de ese lote (la pantalla de chequeo lee de ahí). Solo antes de facturar.
  cambiarCantidadLoteDetalle: async (
    id_detalle_pedido_almacen_lote: string,
    nueva_cantidad: number,
    id_empresa: string,
  ) => {
    const nueva = Number(nueva_cantidad);
    if (!Number.isInteger(nueva) || nueva < 0) throw new Error('La cantidad debe ser un entero de 0 o más.');
    const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    try {
      const linea = await Detalle_Pedido_Almacen_LoteModel.findByPk(id_detalle_pedido_almacen_lote, {
        transaction: t, lock: t.LOCK.UPDATE,
      });
      if (!linea) throw new Error('La línea de lote no existe.');

      const [info] = await dbLocal.query<any>(`
        SELECT dpa.cant_pedida, pa.cod_int_pedido_alm, pa.status_pedido_alm
        FROM detalle_pedido_almacen dpa
        JOIN pedido_almacen pa ON pa.id_pedido_alm = dpa.id_pedido_almacen
        WHERE dpa.id_detalle_pedido_almacen = :id`,
        { replacements: { id: linea.id_detalle_pedido_almacen }, type: QueryTypes.SELECT, transaction: t });
      if (!info) throw new Error('No se encontró el pedido de esta línea.');
      if (!['SU', 'CH', 'EM'].includes(info.status_pedido_alm)) {
        throw new Error('Solo se puede cambiar lo surtido mientras el pedido no esté facturado (Surtiendo, Chequeado o Empacado).');
      }

      const lineas = await Detalle_Pedido_Almacen_LoteModel.findAll({
        where: { id_detalle_pedido_almacen: linea.id_detalle_pedido_almacen }, transaction: t,
      });
      const otras = lineas.filter(l => l.id_detalle_pedido_almacen_lote !== linea.id_detalle_pedido_almacen_lote)
        .reduce((n, l) => n + (Number(l.cantidad) || 0), 0);
      if (otras + nueva > Number(info.cant_pedida)) {
        throw new Error(`Se pidieron ${info.cant_pedida} pz; con los otros lotes (${otras}) solo puedes dejar hasta ${Number(info.cant_pedida) - otras} en este.`);
      }

      const actual = Number(linea.cantidad) || 0;
      const delta = nueva - actual;
      const filas = await Stock_Ubicacion_Lote.findAll({
        where: { id_lote: linea.id_lote_sucursal, id_empresa_sucursal: id_empresa }, transaction: t, lock: t.LOCK.UPDATE,
      });
      if (delta > 0) {
        const libre = (f: any) => Math.max(0, (Number(f.cantidad) || 0) - (Number(f.cantidad_apartada) || 0));
        const disponible = filas.reduce((s, f) => s + libre(f), 0);
        if (disponible < delta) throw new Error(`El lote solo tiene ${disponible} pz disponibles y faltan ${delta}.`);
        let por = delta;
        for (const f of [...filas].sort((a, b) => libre(b) - libre(a))) {
          if (por <= 0) break;
          const tomar = Math.min(libre(f), por);
          if (tomar <= 0) continue;
          await f.update({ cantidad_apartada: (Number(f.cantidad_apartada) || 0) + tomar }, { transaction: t });
          por -= tomar;
        }
      } else if (delta < 0) {
        let por = -delta;
        for (const f of [...filas].sort((a, b) => (Number(b.cantidad_apartada) || 0) - (Number(a.cantidad_apartada) || 0))) {
          if (por <= 0) break;
          const ap = Number(f.cantidad_apartada) || 0;
          const liberar = Math.min(ap, por);
          if (liberar <= 0) continue;
          await f.update({ cantidad_apartada: ap - liberar }, { transaction: t });
          por -= liberar;
        }
      }

      const chequeos = await Detalle_Pedido_Almacen_ChequeoModel.findAll({
        where: { id_detalle_pedido_almacen: linea.id_detalle_pedido_almacen }, transaction: t, lock: t.LOCK.UPDATE,
      });
      const delLote = chequeos.filter(c => c.id_detalle_pedido_almacen_lote === linea.id_detalle_pedido_almacen_lote);

      if (nueva === 0) {
        for (const c of delLote) await c.destroy({ transaction: t });
        await linea.destroy({ transaction: t });
      } else {
        await linea.update({ cantidad: nueva }, { transaction: t });
        if (delLote.length > 0) {
          const c = delLote[0];
          await c.update({
            cant_surtida_lote: nueva,
            cant_chequeada: Math.min(Number(c.cant_chequeada) || 0, nueva),
          }, { transaction: t });
        } else if (chequeos.length > 0) {
          await Detalle_Pedido_Almacen_ChequeoModel.create({
            id_detalle_pedido_almacen: linea.id_detalle_pedido_almacen,
            id_detalle_pedido_almacen_lote: linea.id_detalle_pedido_almacen_lote,
            cant_surtida_lote: nueva,
            cant_chequeada: 0,
            id_empleado: chequeos[0].id_empleado,
            estado: 'ASIGNADO',
            fecha_asignado: new Date(),
            inicio: null,
            fin: null,
            nota: null,
          } as any, { transaction: t });
        }
      }

      await t.commit();
      return { cod_pedido: info.cod_int_pedido_alm, anterior: actual, nueva };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  // Lote que se IMPRIME en la factura, escrito a mano (como en una migración). Solo afecta a la factura:
  // el lote físico, el stock y lo apartado no cambian. Sin número ni fecha se quita y vuelve el lote real.
  fijarLoteFactura: async (
    id_detalle_pedido_almacen_lote: string,
    numero_lote: string | null,
    fecha_caducidad: string | null,
  ) => {
    const linea = await Detalle_Pedido_Almacen_LoteModel.findByPk(id_detalle_pedido_almacen_lote);
    if (!linea) throw new Error('La línea de lote no existe.');

    const [info] = await dbLocal.query<any>(`
      SELECT pa.cod_int_pedido_alm, pa.status_pedido_alm
      FROM detalle_pedido_almacen dpa JOIN pedido_almacen pa ON pa.id_pedido_alm = dpa.id_pedido_almacen
      WHERE dpa.id_detalle_pedido_almacen = :id`,
      { replacements: { id: linea.id_detalle_pedido_almacen }, type: QueryTypes.SELECT });
    if (!info) throw new Error('No se encontró el pedido de esta línea.');
    if (!['SU', 'CH', 'EM'].includes(info.status_pedido_alm)) {
      throw new Error('Solo se puede cambiar el lote de la factura mientras el pedido no esté facturado.');
    }

    const numero = (numero_lote ?? '').trim();
    if (!numero) {
      await linea.update({ lote_factura_numero: null, lote_factura_fecha: null });
      return { cod_pedido: info.cod_int_pedido_alm, quitado: true };
    }
    if (numero.length > 60) throw new Error('El número de lote es demasiado largo.');
    if (!fecha_caducidad || !/^\d{4}-\d{2}-\d{2}$/.test(fecha_caducidad)) {
      throw new Error('Captura la caducidad del lote.');
    }
    // A mediodía UTC para que la zona horaria no mueva el día (ni el mes que sale en la factura)
    const fecha = new Date(`${fecha_caducidad}T12:00:00.000Z`);
    if (isNaN(fecha.getTime())) throw new Error('La caducidad no es una fecha válida.');

    await linea.update({ lote_factura_numero: numero, lote_factura_fecha: fecha });
    return { cod_pedido: info.cod_int_pedido_alm, quitado: false, numero_lote: numero };
  },

  // Regresa a 0 lo chequeado de un renglón para que se vuelva a checar (el chequeador conserva su asignación)
  reiniciarChequeoDetalle: async (id_detalle_pedido_almacen: string) => {
    const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    try {
      const [info] = await dbLocal.query<any>(`
        SELECT pa.cod_int_pedido_alm, pa.status_pedido_alm, pa.fecha_facturado_pedido_alm
        FROM detalle_pedido_almacen dpa
        JOIN pedido_almacen pa ON pa.id_pedido_alm = dpa.id_pedido_almacen
        WHERE dpa.id_detalle_pedido_almacen = :id
        FOR UPDATE OF pa`,
        { replacements: { id: id_detalle_pedido_almacen }, type: QueryTypes.SELECT, transaction: t });
      if (!info) throw new Error('No se encontró el renglón del pedido.');
      if (info.fecha_facturado_pedido_alm || !['SU', 'CH'].includes(info.status_pedido_alm)) {
        throw new Error('Solo se puede reiniciar el chequeo antes de empacar o facturar el pedido.');
      }

      const [filas] = await dbLocal.query(`
        WITH previas AS (
          SELECT id_detalle_chequeo, COALESCE(cant_chequeada, 0) AS cant
          FROM detalle_pedido_almacen_chequeo
          WHERE id_detalle_pedido_almacen = :id AND estado <> 'CANCELADO' AND COALESCE(cant_chequeada, 0) > 0
          FOR UPDATE
        )
        UPDATE detalle_pedido_almacen_chequeo c
        SET cant_chequeada = 0, estado = 'ASIGNADO', inicio = NULL, fin = NULL
        FROM previas p
        WHERE c.id_detalle_chequeo = p.id_detalle_chequeo
        RETURNING p.cant`,
        { replacements: { id: id_detalle_pedido_almacen }, transaction: t });
      if (!filas.length) throw new Error('Este artículo no tiene piezas chequeadas.');

      await t.commit();
      return {
        cod_pedido: info.cod_int_pedido_alm as string,
        anterior: (filas as any[]).reduce((n, f) => n + Number(f.cant || 0), 0),
      };
    } catch (error) {
      await t.rollback();
      throw error;
    }
  },

  negarDiferenciasChequeo: async (id_pedido_alm: string) => {
    const filasIncompletas = await Detalle_Pedido_Almacen_ChequeoRepository.getIncompletasPorPedido(id_pedido_alm);

    if (!filasIncompletas.length) return { negados: 0 };

    const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    try {
      let negados = 0;
      const cubierto = new Map<string, number>();   // por renglón: lo que aún falta por negar (pedido - ya negado)
      for (const fila of filasIncompletas as any[]) {
        const cantSurtida = Number(fila.cant_surtida_lote) || 0;
        const cantChecada = Number(fila.cant_chequeada) || 0;
        const diferencia = cantSurtida - cantChecada;
        if (diferencia <= 0) continue;

        if (fila.id_detalle_pedido_almacen_lote) {
          const loteDetalle = await Detalle_Pedido_Almacen_LoteModel.findByPk(
            fila.id_detalle_pedido_almacen_lote,
            { transaction: t, lock: t.LOCK.UPDATE },
          );
          if (loteDetalle) {
            const nuevaCantidad = Math.max(0, Number((loteDetalle as any).cantidad) - diferencia);
            await loteDetalle.update({ cantidad: nuevaCantidad }, { transaction: t });

            // detalle_pedido_almacen_lote solo guarda el lote (no la ubicación exacta), así que
            // la apartada se libera de las filas de stock de ESE lote que tengan apartada.
            let porLiberar = diferencia;
            const filasStock = await Stock_Ubicacion_Lote.findAll({
              where: { id_lote: (loteDetalle as any).id_lote_sucursal, cantidad_apartada: { [Op.gt]: 0 } },
              order: [['cantidad_apartada', 'DESC']],
              transaction: t,
              lock: t.LOCK.UPDATE,
            });
            for (const stock of filasStock) {
              if (porLiberar <= 0) break;
              const apartada = Number((stock as any).cantidad_apartada);
              const liberar = Math.min(porLiberar, apartada);
              await stock.update({ cantidad_apartada: apartada - liberar }, { transaction: t });
              porLiberar -= liberar;
            }
          }
        }

        // No negar dos veces lo mismo: si el surtidor ya negó piezas de este renglón (sin existencia, etc.), solo se niega
        // lo que falte hasta completar lo pedido. Antes un renglón negado "sin existencia" se negaba otra vez al cerrar el chequeo.
        if (!cubierto.has(fila.id_detalle_pedido_almacen)) {
          const [r] = await dbLocal.query<{ pedida: string; negada: string }>(
            `SELECT d.cant_pedida AS pedida,
                    COALESCE((SELECT SUM(n.cantidad_negada) FROM detalle_pedido_negado n
                              WHERE n.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen AND n.recuperado = false), 0) AS negada
             FROM detalle_pedido_almacen d WHERE d.id_detalle_pedido_almacen = :id`,
            { replacements: { id: fila.id_detalle_pedido_almacen }, type: QueryTypes.SELECT, transaction: t });
          cubierto.set(fila.id_detalle_pedido_almacen, Math.max(0, Number(r?.pedida || 0) - Number(r?.negada || 0)));
        }
        const porNegar = Math.min(diferencia, cubierto.get(fila.id_detalle_pedido_almacen) || 0);
        if (porNegar <= 0) continue;
        cubierto.set(fila.id_detalle_pedido_almacen, (cubierto.get(fila.id_detalle_pedido_almacen) || 0) - porNegar);

        await Detalle_Pedido_NegadoRepository.create({
          id_detalle_pedido_almacen: fila.id_detalle_pedido_almacen,
          cantidad_negada: porNegar,
          motivo: 'DIFERENCIA_CHEQUEO',
        }, t);
        negados++;
      }
      await t.commit();
      return { negados };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  finalizarCaptura: async (id_pedido: string) => {
    // Solo se puede "procesar" un pedido que sigue en captura (EC) o en cotización autorizada (CO), o uno ya Capturado que
    // almacén todavía no empieza a surtir. Si ya está en surtido, chequeo, etc., una pantalla vieja del agente lo regresaba
    // a Capturado sin borrar el surtido y el pedido quedaba trabado.
    const actual = await Pedido_Almacen.findByPk(id_pedido, { attributes: ['id_pedido_alm', 'status_pedido_alm', 'inicio_surtido'] });
    if (!actual) throw { status: 404, message: 'Pedido no encontrado.' };
    const st = String(actual.status_pedido_alm);
    const yaEnAlmacen = !['EC', 'CO', 'CA'].includes(st) || (st === 'CA' && !!(actual as any).inicio_surtido);
    if (yaEnAlmacen) {
      const nombres: Record<string, string> = {
        SU: 'Surtiendo', CH: 'Por checar', EM: 'Empacado', FA: 'Facturado', EN: 'Entregado', NE: 'Negado', CN: 'Cancelado', CA: 'Capturado (ya en surtido)',
      };
      throw {
        status: 409,
        message: `Este pedido ya fue enviado a almacén (estatus: ${nombres[st] ?? st}) y no se puede volver a procesar. Actualiza la lista de pedidos.`,
      };
    }

    const t = await dbLocal.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED
    });
    try {
      //CAMBIAR A CA= CAPTURADO
      const capturado = await Pedido_AlmacenRepository.actualizarFinCapturado(id_pedido, t)
      if (!capturado) throw new Error('No se pudo actualizar el pedido');

      const pedidoFull = await Pedido_AlmacenRepository.getByID(id_pedido);
      if (!pedidoFull) throw new Error("No se pudo recargar el pedido")
      await t.commit();
      return pedidoFull
    } catch (err) {
      await t.rollback().catch(() => undefined);
      throw err;
    }
  },

  getListaGestion: async (params: { fecha_inicio?: string; fecha_fin?: string; status?: string; busqueda?: string; page?: number; limit?: number; excluir_finalizados?: boolean; id_agente?: string }) => {
    return await Pedido_AlmacenRepository.getListaGestion(params);
  },

  // Ordena la cola de surtido: a los pedidos Capturados (que aún no empiezan a surtirse) les pone una "Entrega máx."
  // con 1 minuto de diferencia, en el orden recibido (el primero se surte antes). Almacén surte por esa fecha y hora
  // (primero los de agente). Empieza desde la entrega máx. más temprana que ya tenían, para no mover los días de entrega.
  ordenarPorHorario: async (ids: string[]) => {
    const unicos = Array.from(new Set((ids ?? []).filter(i => typeof i === 'string' && i)));
    if (unicos.length < 2) throw { status: 400, message: 'Elige al menos dos pedidos para ordenar.' };
    if (unicos.length > 500) throw { status: 400, message: 'Máximo 500 pedidos a la vez.' };

    const filas = await dbLocal.query<{ id_pedido_alm: string; fecha_max_entrega_alm: Date | null }>(`
      SELECT id_pedido_alm, fecha_max_entrega_alm FROM pedido_almacen
      WHERE id_pedido_alm IN (:ids) AND status_pedido_alm = 'CA' AND inicio_surtido IS NULL
    `, { replacements: { ids: unicos }, type: QueryTypes.SELECT });

    const validos = new Set(filas.map(f => f.id_pedido_alm));
    const orden = unicos.filter(id => validos.has(id));
    if (orden.length < 2) throw { status: 400, message: 'Solo se pueden ordenar pedidos Capturados que todavía no empiezan a surtirse.' };

    const fechas = filas.map(f => (f.fecha_max_entrega_alm ? new Date(f.fecha_max_entrega_alm).getTime() : NaN)).filter(n => Number.isFinite(n));
    const base = Math.floor((fechas.length ? Math.min(...fechas) : Date.now()) / 60_000) * 60_000;

    const t = await dbLocal.transaction();
    try {
      for (let i = 0; i < orden.length; i++) {
        await dbLocal.query(
          `UPDATE pedido_almacen SET fecha_max_entrega_alm = :f WHERE id_pedido_alm = :id AND status_pedido_alm = 'CA' AND inicio_surtido IS NULL`,
          { replacements: { f: new Date(base + i * 60_000), id: orden[i] }, type: QueryTypes.UPDATE, transaction: t });
      }
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
    return {
      ordenados: orden.length,
      omitidos: unicos.length - orden.length,
      desde: new Date(base).toISOString(),
      hasta: new Date(base + (orden.length - 1) * 60_000).toISOString(),
    };
  },

  getResumenPorStatus: async (fecha_inicio: string, fecha_fin: string) => {
    return await Pedido_AlmacenRepository.getResumenPorStatus(fecha_inicio, fecha_fin);
  },

  // ══════════════════════════════════════════════════════════════════════
  // HISTORIAL POR FECHA
  // ══════════════════════════════════════════════════════════════════════
  getAllByFecha: async (fecha: string) => {
    return await Pedido_AlmacenRepository.getAllByFecha(fecha);
  },

  // ══════════════════════════════════════════════════════════════════════
  // RESUMEN COMPLETO — todo el ciclo de vida de un pedido
  // ══════════════════════════════════════════════════════════════════════
  getResumenCompleto: async (id_pedido_alm: string) => {
    const resumen = await Pedido_AlmacenRepository.getResumenCompleto(id_pedido_alm);
    if (!resumen) throw { status: 404, message: 'Pedido no encontrado.' };
    return resumen;
  },

  iniciarSurtido: async (id_pedido_alm: string) => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm);
    if (!pedido) throw { status: 404, message: 'Pedido no encontrado.' };
    // Solo avanza CA → SU. Si ya está más adelante (CH, EM, FA, EN) no se debe
    // regresar a "Surtiendo" solo por abrir/consultar el pedido.
    if (pedido.status_pedido_alm === 'CA') {
      await Pedido_Almacen.update(
        { status_pedido_alm: 'SU', inicio_surtido: new Date() },
        { where: { id_pedido_alm } }
      );
    }
    return { ok: true };
  },

  // ══════════════════════════════════════════════════════════════════════
  // HOJA DE SURTIDO
  // ══════════════════════════════════════════════════════════════════════
  getHojaSurtido: async (id_pedido_alm: string, id_empresa: string) => {
    const data = await Pedido_AlmacenRepository.getHojaSurtido(id_pedido_alm, id_empresa);
    if (!data) throw { status: 404, message: 'Pedido no encontrado.' };

    // Marcar en surtido al abrir la hoja por primera vez — solo si de verdad
    // apenas va a empezar (CA). Si ya está más adelante (CH, EM, FA, EN),
    // abrir/imprimir la hoja o el borrador NO debe regresarlo a "Surtiendo".
    if (data.cabecera.status_pedido_alm === 'CA') {
      await Pedido_Almacen.update(
        { status_pedido_alm: 'SU', inicio_surtido: new Date() },
        { where: { id_pedido_alm } }
      );
      data.cabecera.status_pedido_alm = 'SU';
    }

    // Regla del agente: solo lotes que caduquen dentro de N meses o más. Se informa en la cabecera de la hoja.
    const mesesMin = await mesesMinCaducidadDelPedido(id_pedido_alm);
    (data.cabecera as any).meses_min_caducidad = mesesMin;

    // Para ítems sin lotes asignados, calcular recomendación FEFO (igual que el móvil)
    const itemsConFefo = await Promise.all(
      data.items.map(async (item: any) => {
        if (item.lotes.length > 0) return item;
        try {
          const plan = await Stock_Ubicacion_LoteRepository.getLotesMinimosConUbicaciones(
            item.id_artic, id_empresa, Number(item.cant_pedida), { mesesMinCaducidad: mesesMin }
          );
          const lotesFefo = plan.detalles
            .filter((d: any) => d.lote)
            .map((d: any) => ({
              id_detalle_pedido_almacen: item.id_detalle_pedido_almacen,
              id_lote_sucursal: d.lote.id_lote_sucursal,
              id_stock_ubicacion_lote: d.id_stock_ubicacion_lote,
              id_ubicacion_sucursal: d.ubicacion?.id_ubicacion_sucursal ?? null,
              cantidad: d.cantidad_a_tomar,
              numero_lote_sucursal: d.lote.numero_lote_sucursal,
              fecha_venci_lote_sucursal: d.lote.fecha_venci_lote_sucursal ?? null,
              migracion: d.lote.migracion ?? false,
              existencia_lote: d.cantidad_disponible,
              lote_factura_numero: null,
              lote_factura_fecha: null,
              es_recomendado: true,
            }));
          // Hay existencia pero ninguna con la caducidad que pide el agente → el surtidor NO debe surtirlo
          const fuera = Number((plan as any).existencia_fuera_de_regla ?? 0);
          const faltaPorCaducidad = mesesMin > 0 ? Math.min(Number(plan.faltante ?? 0), fuera) : 0;
          return {
            ...item,
            lotes: lotesFefo,
            sin_caducidad_para_agente: mesesMin > 0 && lotesFefo.length === 0 && fuera > 0,
            falta_por_caducidad: faltaPorCaducidad,
            // El mejor lote que hay pero que no cumple: con él se le consulta al agente
            mejor_lote_fuera_de_regla: (plan as any).mejor_lote_fuera_de_regla ?? null,
          };
        } catch {
          return item;
        }
      })
    );

    // Ubicación de CADA lote (donde está físicamente), no la ubicación por defecto del artículo
    const idsLote = Array.from(new Set(itemsConFefo.flatMap((i: any) => i.lotes.map((l: any) => l.id_lote_sucursal).filter(Boolean))));
    if (idsLote.length) {
      const stock = await dbLocal.query<any>(`
        SELECT s.id_stock_ubicacion_lote, s.id_lote, s.id_ubicacion_sucursal, s.cantidad,
               u.tipo_ubicacion, u.tarima_ub, u.pasillo_ub, u.anaquel_ub, u.nivel_ub, u.posicion_ub
        FROM stock_ubicacion_lote s
        LEFT JOIN ubicacion_sucursal u ON u.id_ubicacion_sucursal = s.id_ubicacion_sucursal
        WHERE s.id_empresa_sucursal = :id_empresa AND s.id_lote IN (:ids) AND COALESCE(s.cantidad, 0) > 0`,
        { replacements: { id_empresa, ids: idsLote }, type: QueryTypes.SELECT });
      const etiqueta = (r: any) => (r.id_ubicacion_sucursal ? etiquetaUbicacion(r) : 'Sin ubicación');
      // Prioridad cuando el lote está en varias ubicaciones: primero la ubicación de estantería,
      // después la tarima y al final "sin ubicación". Solo se muestra el nivel de mayor prioridad.
      const prioridad = (r: any) => (!r.id_ubicacion_sucursal ? 2 : r.tarima_ub ? 1 : 0);
      const porLote = new Map<string, any[]>();
      for (const r of stock) {
        const l = porLote.get(r.id_lote) ?? [];
        l.push(r);
        porLote.set(r.id_lote, l);
      }
      const ubicacionDeLote = (id_lote: string) => {
        const filas = porLote.get(id_lote) ?? [];
        if (!filas.length) return '';
        const mejor = Math.min(...filas.map(prioridad));
        // Filas duplicadas de la misma ubicación se suman: es una sola ubicación
        const porEtiqueta = new Map<string, number>();
        for (const r of filas.filter(x => prioridad(x) === mejor)) {
          porEtiqueta.set(etiqueta(r), (porEtiqueta.get(etiqueta(r)) ?? 0) + (Number(r.cantidad) || 0));
        }
        return porEtiqueta.size > 1
          ? Array.from(porEtiqueta.entries()).map(([e, c]) => `${e} (${c})`).join(', ')
          : Array.from(porEtiqueta.keys())[0];
      };
      for (const item of itemsConFefo as any[]) {
        for (const l of item.lotes) l.ubicacion_lote = ubicacionDeLote(l.id_lote_sucursal);
      }

      // Ruta de surtido: se ordena por la ubicación real de los lotes (estantería antes que tarima, y
      // anaquel/nivel/posición como número: 1, 2, 9, 10). Los artículos sin ubicación de lote quedan al final.
      const enteros = (v: any) => { const n = parseInt(String(v ?? '').replace(/[^0-9]/g, ''), 10); return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n; };
      const llave = (r: any) => [prioridad(r), String(r.pasillo_ub ?? r.tarima_ub ?? ''), enteros(r.anaquel_ub), enteros(r.nivel_ub), enteros(r.posicion_ub)];
      const comparar = (a: any[], b: any[]) => {
        for (let i = 0; i < a.length; i++) {
          if (a[i] < b[i]) return -1;
          if (a[i] > b[i]) return 1;
        }
        return 0;
      };
      const mejorLlave = (item: any): any[] | null => {
        const llaves = item.lotes
          .flatMap((l: any) => porLote.get(l.id_lote_sucursal) ?? [])
          .map(llave)
          .sort(comparar);
        return llaves[0] ?? null;
      };
      const conLlave = (itemsConFefo as any[]).map((item, idx) => ({ item, idx, k: mejorLlave(item) }));
      conLlave.sort((x, y) => {
        if (x.k && y.k) return comparar(x.k, y.k) || x.idx - y.idx;
        if (x.k) return -1;
        if (y.k) return 1;
        return x.idx - y.idx;
      });
      itemsConFefo.splice(0, itemsConFefo.length, ...conLlave.map(c => c.item));
    }

    // Otras ubicaciones con existencia de cada artículo (las que NO salen ya en sus renglones de lote), para que
    // el surtidor sepa dónde más hay si la sugerida no alcanza o no está. Respeta la caducidad mínima del agente.
    try {
      const idsArt = Array.from(new Set((itemsConFefo as any[]).map(i => i.id_artic).filter(Boolean)));
      if (idsArt.length) {
        const filasOtras = await dbLocal.query<any>(`
          SELECT s.id_articulo, s.id_ubicacion_sucursal, SUM(s.cantidad) AS pz,
                 u.tipo_ubicacion, u.tarima_ub, u.pasillo_ub, u.anaquel_ub, u.nivel_ub, u.posicion_ub
          FROM stock_ubicacion_lote s
          LEFT JOIN ubicacion_sucursal u ON u.id_ubicacion_sucursal = s.id_ubicacion_sucursal
          LEFT JOIN lote_articulo_sucursal l ON l.id_lote_sucursal = s.id_lote
          WHERE s.id_empresa_sucursal = :id_empresa AND s.id_articulo IN (:ids) AND COALESCE(s.cantidad, 0) > 0
            AND (:meses = 0 OR l.fecha_venci_lote_sucursal IS NULL
                 OR l.fecha_venci_lote_sucursal >= (CURRENT_DATE + (:meses * INTERVAL '1 month')))
          GROUP BY s.id_articulo, s.id_ubicacion_sucursal, u.tipo_ubicacion, u.tarima_ub,
                   u.pasillo_ub, u.anaquel_ub, u.nivel_ub, u.posicion_ub`,
          { replacements: { id_empresa, ids: idsArt, meses: Number(mesesMin) || 0 }, type: QueryTypes.SELECT });
        const porArt = new Map<string, Array<{ ubicacion: string; pz: number }>>();
        for (const r of filasOtras) {
          const lista = porArt.get(String(r.id_articulo)) ?? [];
          lista.push({ ubicacion: r.id_ubicacion_sucursal ? etiquetaUbicacion(r) : 'Sin ubicación', pz: Number(r.pz) || 0 });
          porArt.set(String(r.id_articulo), lista);
        }
        for (const item of itemsConFefo as any[]) {
          // Las que ya aparecen en los renglones de lote (ubicacion_lote puede traer "A-1-2 (5), B-2-1 (3)")
          const yaSalen = new Set<string>(
            item.lotes.flatMap((l: any) =>
              String(l.ubicacion_lote ?? '').split(', ').map((x: string) => x.replace(/\s*\([\d.]+\)$/, '').trim()).filter(Boolean)),
          );
          item.otras_ubicaciones = (porArt.get(String(item.id_artic)) ?? [])
            .filter(o => !yaSalen.has(o.ubicacion))
            .sort((a, b) => b.pz - a.pz);
        }
      }
    } catch (e) {
      console.warn('[getHojaSurtido] No se pudieron calcular las otras ubicaciones:', (e as any)?.message);
    }

    // Inventario virtual del agente: las piezas que el agente ya tiene (devoluciones sin llegar al almacén) no se
    // surten del almacén. Se informa por artículo cuánto NO se surte y cuánto sí.
    try {
      const [ped] = await dbLocal.query<any>(
        `SELECT id_agente_pedido_alm FROM pedido_almacen WHERE id_pedido_alm = :id`,
        { replacements: { id: id_pedido_alm }, type: QueryTypes.SELECT });
      if (ped?.id_agente_pedido_alm) {
        const virt = await dbLocal.query<any>(`
          SELECT v.id_articulo, v.cantidad, v.folio_factura, v."createdAt" AS fecha,
                 l.numero_lote_sucursal, l.fecha_venci_lote_sucursal
          FROM agente_inventario_virtual v
          LEFT JOIN lote_articulo_sucursal l ON l.id_lote_sucursal = v.id_lote
          WHERE v.id_agente = :ag AND v.estatus = 'EN_AGENTE' AND v.id_articulo IS NOT NULL AND v.cantidad > 0
          ORDER BY v."createdAt" ASC`,
          { replacements: { ag: ped.id_agente_pedido_alm }, type: QueryTypes.SELECT });
        if (virt.length) {
          const porArt = new Map<string, any[]>();
          for (const v of virt) {
            const l = porArt.get(String(v.id_articulo)) ?? [];
            l.push(v);
            porArt.set(String(v.id_articulo), l);
          }
          for (const item of itemsConFefo as any[]) {
            const filas = porArt.get(String(item.id_artic));
            if (!filas?.length) continue;
            const pz = filas.reduce((s, f) => s + (Number(f.cantidad) || 0), 0);
            const pedida = Number(item.cant_pedida) || 0;
            const noSurtir = Math.min(pedida, pz);
            item.virtual_agente = {
              pz,
              no_surtir: noSurtir,
              surtir: Math.max(0, pedida - noSurtir),
              detalle: filas.map(f => ({
                cantidad: Number(f.cantidad) || 0,
                folio_factura: f.folio_factura ?? null,
                numero_lote: f.numero_lote_sucursal ? String(f.numero_lote_sucursal).trim() : null,
                fecha_vencimiento: f.fecha_venci_lote_sucursal ?? null,
              })),
            };
          }
        }
      }
    } catch (e) {
      console.warn('[getHojaSurtido] No se pudo consultar el inventario virtual del agente:', (e as any)?.message);
    }

    return { cabecera: data.cabecera, items: itemsConFefo };
  },

  // Estado ACTUAL del surtido de un pedido. Solo lectura (no marca nada como "en surtido"): sirve para avisar, al
  // abrir o reimprimir la hoja, que el pedido ya se está surtiendo aunque el tablero no se haya actualizado.
  getEstadoSurtido: async (id_pedido_alm: string) => {
    const [r] = await dbLocal.query<any>(`
      SELECT pa.cod_int_pedido_alm, pa.status_pedido_alm, pa.inicio_surtido, pa.fin_surtido,
             (SELECT NULLIF(TRIM(CONCAT_WS(' ', e.nombre_empleado, e.ap_pat_empleado)), '')
                FROM detalle_pedido_almacen d
                JOIN detalle_pedido_almacen_asignacion a ON a.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen
                JOIN empleado e ON e.id_empleado = a.id_usuario
               WHERE d.id_pedido_almacen = pa.id_pedido_alm
               ORDER BY a.created_at ASC
               LIMIT 1) AS surtidor,
             EXISTS (SELECT 1
                       FROM detalle_pedido_almacen d
                       JOIN detalle_pedido_almacen_asignacion a ON a.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen
                      WHERE d.id_pedido_almacen = pa.id_pedido_alm) AS asignado
        FROM pedido_almacen pa
       WHERE pa.id_pedido_alm = :id_pedido_alm`,
      { replacements: { id_pedido_alm }, type: QueryTypes.SELECT });
    if (!r) throw { status: 404, message: 'Pedido no encontrado.' };
    return {
      cod_int_pedido_alm: r.cod_int_pedido_alm,
      status_pedido_alm: r.status_pedido_alm,
      inicio_surtido: r.inicio_surtido ?? null,
      fin_surtido: r.fin_surtido ?? null,
      surtidor: r.surtidor ?? null,
      asignado: !!r.asignado,
    };
  },

  // Finalizar surtido en papel: guarda lotes, cierra asignaciones, manda a chequeo
  finalizarSurtidoPapel: async (
    id_pedido_alm: string,
    detalles: Array<{
      id_detalle_pedido_almacen: string;
      lotes: Array<{
        id_lote_sucursal: string;
        id_stock_ubicacion_lote: string | null;
        id_ubicacion_sucursal: string | null;
        cantidad: number;
        lote_factura?: { numero_lote: string | null; fecha_caducidad: string | null } | null;
      }>;
      negacion?: { cantidad_negada: number; motivo: string; comentario?: string | null } | null;
    }>
  ) => {
    const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    try {
      // Guard con FOR UPDATE: si el pedido ya fue finalizado, no duplicar
      const pedidoLock = await Pedido_Almacen.findByPk(id_pedido_alm, {
        attributes: ['id_pedido_alm', 'status_pedido_alm'],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!pedidoLock) throw { status: 404, message: 'Pedido no encontrado.' };
      if ((pedidoLock as any).status_pedido_alm === 'CH') {
        await t.commit();
        return { mensaje: 'Pedido ya finalizado.' };
      }

      for (const detalle of detalles) {
        const lotesValidos = detalle.lotes.filter(l => Number(l.cantidad) > 0);
        const previos = await Detalle_Pedido_Almacen_LoteModel.findAll({
          where: { id_detalle_pedido_almacen: detalle.id_detalle_pedido_almacen },
          transaction: t,
        });
        if (previos.length > 0) {
          // El stock ya está apartado desde que se imprimió la hoja (y sigue apartado en surtido y chequeo): no se
          // libera ni se vuelve a apartar. Solo se ajusta la diferencia contra lo que realmente se surtió.
          await ajustarLotesApartadosDetalle(detalle.id_detalle_pedido_almacen, previos, lotesValidos.map(l => ({
            id_lote_sucursal: l.id_lote_sucursal,
            id_stock_ubicacion_lote: l.id_stock_ubicacion_lote ?? null,
            id_ubicacion_sucursal: l.id_ubicacion_sucursal ?? null,
            cantidad: Number(l.cantidad),
            lote_factura: l.lote_factura ?? null,
          })), t);
        } else if (lotesValidos.length > 0) {
          // Pedido asignado antes de apartar al inicio: se aparta ahora con lo surtido, como antes
          await Detalle_Pedido_Almacen_LoteRepository.create({
            id_detalle_pedido: detalle.id_detalle_pedido_almacen,
            estado: 'SURTIDO',
            lotes: lotesValidos.map(l => ({
              id_stock_ubicacion_lote: l.id_stock_ubicacion_lote ?? '',
              id_lote_sucursal: l.id_lote_sucursal,
              id_ubicacion_sucursal: l.id_ubicacion_sucursal ?? null,
              cantidad: Number(l.cantidad),
              lote_factura: l.lote_factura ?? null,
            })),
          }, t);
        }
        if (detalle.negacion && detalle.negacion.cantidad_negada > 0) {
          await Detalle_Pedido_NegadoRepository.reemplazarDeSurtido({
            id_detalle_pedido_almacen: detalle.id_detalle_pedido_almacen,
            cantidad_negada: detalle.negacion.cantidad_negada,
            motivo: detalle.negacion.motivo,
            comentario: detalle.negacion.comentario ?? null,
          }, t);
        }

        // Queda en "Movimientos de artículos": de qué ubicación se tomó cada lote para este pedido (igual que el surtido con app)
        if (lotesValidos.length > 0) {
          const [ctxMov] = await dbLocal.query<any>(`
            SELECT d.id_articulo, p.cod_int_pedido_alm
            FROM detalle_pedido_almacen d JOIN pedido_almacen p ON p.id_pedido_alm = d.id_pedido_almacen
            WHERE d.id_detalle_pedido_almacen = :id`,
            { replacements: { id: detalle.id_detalle_pedido_almacen }, type: QueryTypes.SELECT, transaction: t });
          const [asg] = await dbLocal.query<any>(
            `SELECT id_usuario FROM detalle_pedido_almacen_asignacion WHERE id_detalle_pedido_almacen = :id LIMIT 1`,
            { replacements: { id: detalle.id_detalle_pedido_almacen }, type: QueryTypes.SELECT, transaction: t });
          for (const l of lotesValidos) {
            if (!ctxMov) break;
            const [lote] = await dbLocal.query<any>(
              `SELECT id_empre FROM lote_articulo_sucursal WHERE id_lote_sucursal = :id`,
              { replacements: { id: l.id_lote_sucursal }, type: QueryTypes.SELECT, transaction: t });
            if (!lote?.id_empre) continue;
            await registrarTrasladoInterno(t, {
              id_empresa: lote.id_empre, id_articulo: ctxMov.id_articulo, id_lote: l.id_lote_sucursal,
              id_origen_ubicacion: l.id_ubicacion_sucursal ?? null, id_destino_ubicacion: null,
              cantidad: Number(l.cantidad), id_empleado: asg?.id_usuario ?? null,
              id_pedido: id_pedido_alm, accion: 'Surtido', via: 'hoja', destino_texto: `Pedido ${String(ctxMov.cod_int_pedido_alm).trim()}`,
            });
          }
        }
      }

      // Renglones del pedido que no vinieron en lo finalizado: sus lotes apartados al inicio no se surtieron
      const enviados = new Set(detalles.map(d => d.id_detalle_pedido_almacen));
      const todos = await Detalle_Pedido_Almacen.findAll({
        where: { id_pedido_almacen: id_pedido_alm },
        attributes: ['id_detalle_pedido_almacen'],
        raw: true,
        transaction: t,
      }) as any[];
      for (const d of todos) {
        if (enviados.has(d.id_detalle_pedido_almacen)) continue;
        await liberarApartadoDeLotesDetalle(d.id_detalle_pedido_almacen, t);
        await Detalle_Pedido_Almacen_LoteModel.destroy({
          where: { id_detalle_pedido_almacen: d.id_detalle_pedido_almacen },
          transaction: t,
        });
      }

      await Detalle_Pedido_Almacen_AsignacionRepository.marcarTodosSurtidos(id_pedido_alm, t);
      await Pedido_Almacen.update({ status_pedido_alm: 'CH', fin_surtido: new Date() }, { where: { id_pedido_alm }, transaction: t });
      await t.commit();
      return { mensaje: 'Pedido finalizado y enviado a chequeo.' };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  // Lotes disponibles para un artículo del pedido (para agregar lote extra en surtido papel)
  getLotesDisponiblesDetalle: async (id_pedido_alm: string, id_detalle_pedido_almacen: string, id_empresa: string) => {
    const detalle = await Detalle_Pedido_Almacen.findByPk(id_detalle_pedido_almacen, { attributes: ['id_articulo'] });
    if (!detalle) throw { status: 404, message: 'Detalle no encontrado.' };

    // Se ofrecen TODOS los lotes, también los que no cumplen la caducidad mínima del agente: si el agente aceptó
    // recibir ese lote, el almacén debe poder asignárselo. Los que no cumplen se marcan con fuera_de_regla.
    const mesesMin = await mesesMinCaducidadDelPedido(id_pedido_alm);
    const plan = await Stock_Ubicacion_LoteRepository.getLotesMinimosConUbicaciones(
      detalle.id_articulo,
      id_empresa,
      9999,
    );
    const limite = new Date();
    limite.setHours(0, 0, 0, 0);
    limite.setMonth(limite.getMonth() + mesesMin);

    return plan.detalles
      .filter((d: any) => d.lote && Number(d.cantidad_disponible) > 0)
      .map((d: any) => ({
        fuera_de_regla: mesesMin > 0 && !!d.lote.fecha_venci_lote_sucursal
          && new Date(d.lote.fecha_venci_lote_sucursal).getTime() < limite.getTime(),
        meses_min_caducidad: mesesMin,
        id_stock_ubicacion_lote: d.id_stock_ubicacion_lote,
        id_lote_sucursal: d.lote.id_lote_sucursal,
        id_ubicacion_sucursal: d.ubicacion?.id_ubicacion_sucursal ?? null,
        numero_lote_sucursal: d.lote.numero_lote_sucursal,
        fecha_venci_lote_sucursal: d.lote.fecha_venci_lote_sucursal ?? null,
        migracion: d.lote.migracion ?? false,
        existencia_lote: d.cantidad_disponible,
        ubicacion: d.ubicacion
          ? (String(d.ubicacion.tarima ?? '').trim()
              ? `Tarima ${String(d.ubicacion.tarima).trim()}`
              : `${d.ubicacion.pasillo}-${d.ubicacion.anaquel}-${d.ubicacion.nivel}-${d.ubicacion.posicion}`)
          : 'Sin ubicación',
      }));
  },

  // Asignar un pedido específico a un surtidor por código interno
  asignarSurtidorPorCodigo: async (id_pedido_alm: string, cod_interno: number, id_empresa: string, grupo: string[] = []) => {
    const empleado = await Empleado.findOne({ where: { idinterno_empleado: cod_interno } });
    if (!empleado) throw { status: 404, message: `No se encontró empleado con código interno ${cod_interno}.` };

    // Verificar que el empleado tenga rol Surtidor/Acomodador. Con la regla "surtido_cualquier_usuario_empresa" activa basta con que
    // sea un usuario activo de la misma empresa de quien asigna.
    const usuario = await Usuario.findOne({ where: { id_referencia_persona: empleado.id_empleado } });
    const nombreEmp = `${empleado.nombre_empleado} ${empleado.ap_pat_empleado}`;
    if (!usuario) {
      throw { status: 403, message: `El empleado ${nombreEmp} no tiene usuario en el sistema.` };
    }
    if (Number(usuario.idrol_user) !== ID_ROL_SURTIDOR) {
      const regla = await ConfiguracionService.getByClave('surtido_cualquier_usuario_empresa').catch(() => ({ valor: 'false' }));
      if (String(regla.valor).toLowerCase() !== 'true') {
        throw { status: 403, message: `El empleado ${nombreEmp} no tiene el rol de Surtidor/Acomodador.` };
      }
      if (!usuario.status_user) {
        throw { status: 403, message: `El usuario de ${nombreEmp} está inactivo.` };
      }
      const [mismaEmpresa] = await dbLocal.query<{ n: number }>(
        `SELECT 1 AS n FROM asignacion_empleado_sucursal WHERE id_empleado = :emp AND id_empre = :empresa AND activo = true LIMIT 1`,
        { replacements: { emp: empleado.id_empleado, empresa: id_empresa }, type: QueryTypes.SELECT });
      if (!mismaEmpresa) {
        throw { status: 403, message: `El empleado ${nombreEmp} no pertenece a la misma empresa.` };
      }
    }

    // Verificar que no tenga ya un pedido en surtido (en "Surtir juntos", los del mismo grupo no cuentan)
    const [pedidoEnCurso] = await dbLocal.query<{ cod_int_pedido_alm: string }>(`
      SELECT pa.cod_int_pedido_alm
      FROM pedido_almacen pa
      INNER JOIN detalle_pedido_almacen dp ON dp.id_pedido_almacen = pa.id_pedido_alm
      INNER JOIN detalle_pedido_almacen_asignacion dpa ON dpa.id_detalle_pedido_almacen = dp.id_detalle_pedido_almacen
      WHERE dpa.id_usuario = :id_empleado
        AND pa.status_pedido_alm = 'SU'
        AND pa.fin_surtido IS NULL
        ${grupo.length ? 'AND pa.id_pedido_alm NOT IN (:grupo)' : ''}
      LIMIT 1
    `, { replacements: { id_empleado: empleado.id_empleado, grupo }, type: QueryTypes.SELECT });

    if (pedidoEnCurso) {
      throw { status: 409, message: `${empleado.nombre_empleado} ${empleado.ap_pat_empleado} ya está surtiendo el pedido ${pedidoEnCurso.cod_int_pedido_alm}. Debe finalizarlo primero.` };
    }

    const detalles = await Detalle_Pedido_AlmacenRepository.getDetallesConArticuloPorPedido(id_pedido_alm);

    const mesesMinAsignar = await mesesMinCaducidadDelPedido(id_pedido_alm);
    const detallesConUbicacion = await Promise.all(
      detalles.map(async (d: any) => {
        const plan = await Stock_Ubicacion_LoteRepository.getLotesMinimosConUbicaciones(d.id_articulo, id_empresa, d.cant_pedida, { mesesMinCaducidad: mesesMinAsignar });
        return { ...d, ubicacion: plan.detalles[0]?.ubicacion ?? (plan as any).mejor_lote_fuera_de_regla?.ubicacion_obj ?? null };
      })
    );

    // Mismo orden de recorrido que al asignar el pedido más urgente (ver helpers/ordenSurtido)
    detallesConUbicacion.sort((a: any, b: any) => compararUbicacionesSurtido(a.ubicacion, b.ubicacion));

    const detallesOrdenados = detallesConUbicacion.map((d: any, i: number) => ({
      id_detalle_pedido_almacen: d.id_detalle_pedido_almacen,
      orden: i + 1,
    }));

    const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    try {
      // Lock del pedido: evita que dos llamadas concurrentes (doble Enter, doble clic)
      // pasen ambas la validación y dupliquen las asignaciones/lotes.
      const pedidoLock = await Pedido_Almacen.findByPk(id_pedido_alm, {
        attributes: ['id_pedido_alm'],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!pedidoLock) throw { status: 404, message: 'Pedido no encontrado.' };

      const [{ existe }] = await dbLocal.query<{ existe: boolean }>(`
        SELECT EXISTS (
          SELECT 1
          FROM detalle_pedido_almacen_asignacion dpa
          JOIN detalle_pedido_almacen dp ON dp.id_detalle_pedido_almacen = dpa.id_detalle_pedido_almacen
          WHERE dp.id_pedido_almacen = :id_pedido_alm
        ) AS existe
      `, { replacements: { id_pedido_alm }, type: QueryTypes.SELECT, transaction: t });

      if (existe) {
        throw { status: 409, message: 'Este pedido ya fue asignado a un surtidor. Refresca la lista.' };
      }

      await Pedido_AlmacenRepository.iniciarSurtido(id_pedido_alm, t);
      await Detalle_Pedido_Almacen_AsignacionRepository.asignarDetallesPedidoASurtidor(empleado.id_empleado, detallesOrdenados, t);

      // APARTAR AL INICIO: al imprimir la hoja las piezas ya se separan (lotes por FEFO, respetando la caducidad
      // mínima del agente). Antes se apartaban hasta "Finalizar surtido". Al finalizar, lo apartado aquí se libera
      // y se vuelve a apartar con lo que realmente se surtió.
      for (const d of detalles as any[]) {
        const cantidad = Number(d.cant_pedida) || 0;
        if (cantidad <= 0) continue;
        const plan = await Stock_Ubicacion_LoteRepository.getLotesMinimosConUbicaciones(
          d.id_articulo, id_empresa, cantidad, { mesesMinCaducidad: mesesMinAsignar },
        );
        const lotes = (plan.detalles ?? [])
          .filter((x: any) => x.lote?.id_lote_sucursal && x.id_stock_ubicacion_lote && Number(x.cantidad_a_tomar) > 0)
          .map((x: any) => ({
            id_stock_ubicacion_lote: x.id_stock_ubicacion_lote as string,
            id_lote_sucursal: x.lote.id_lote_sucursal as string,
            id_ubicacion_sucursal: (x.ubicacion?.id_ubicacion_sucursal ?? null) as string | null,
            cantidad: Number(x.cantidad_a_tomar),
          }));
        if (lotes.length === 0) continue;   // sin existencia: el surtidor lo niega al finalizar
        await Detalle_Pedido_Almacen_LoteRepository.create({
          id_detalle_pedido: d.id_detalle_pedido_almacen,
          estado: 'APARTADO',
          lotes,
        }, t);
      }

      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }

    return {
      mensaje: 'Pedido asignado al surtidor.',
      id_pedido_alm,
      empleado: { id_empleado: empleado.id_empleado, nombre: `${empleado.nombre_empleado} ${empleado.ap_pat_empleado}` },
    };
  },

  // ── Preview de UN pedido en PolyDB (el primero pendiente) ──────────────────
  previewPolyDB: async () => {
    const [primera] = await dbPoly.query<{ pdicdpdin: string }>(`
        SELECT pdicdpdin FROM pedido
        WHERE empcdempn = 20 AND pdistatuc = 'P'
        ORDER BY pdicdpdin LIMIT 1
    `, { type: QueryTypes.SELECT });

    if (!primera) throw { status: 404, message: 'No hay pedidos pendientes en PolyDB.' };

    const preview = await _previewPedidoPoly(primera.pdicdpdin);
    if (!preview) throw { status: 404, message: 'No se pudo obtener el preview del pedido.' };
    return preview;
  },

  // ── Preview de TODOS los pedidos pendientes en PolyDB ──────────────────────
  //  Devuelve un resumen por pedido (sin el detalle de artículos) listo para
  //  mostrarlos en la tabla de importación en lote del frontend.
  previewPolyDBLote: async () => {
    const pedidosPoly = await dbPoly.query<{ pdicdpdin: string }>(`
        SELECT DISTINCT pdicdpdin
        FROM pedido
        WHERE empcdempn = 20 AND pdistatuc = 'P'
        ORDER BY pdicdpdin
    `, { type: QueryTypes.SELECT });

    if (!pedidosPoly.length) return [];

    const previews = await Promise.all(
      pedidosPoly.map(async p => {
        const preview = await _previewPedidoPoly(p.pdicdpdin);
        if (!preview) return null;
        return {
          pdicdpdin: Number(p.pdicdpdin),
          es_especial: preview.es_especial,
          folio_sistema: _folioPoly(p.pdicdpdin, preview.es_especial),
          clicdclic: preview.clicdclic,
          cliente_nuevo: preview.cliente_nuevo,
          id_agente_cliente_alm: preview.cliente_nuevo?.id_agente_cliente_alm ?? null,
          total_articulos: preview.total,
          encontrados: preview.encontrados,
          no_encontrados: preview.no_encontrados,
          puede_importar: preview.encontrados > 0 && !!preview.cliente_nuevo,
        };
      })
    );

    return previews.filter((p): p is NonNullable<typeof p> => p !== null);
  },

  // ── Importar pedido desde PolyDB ────────────────────────────────────
  //  Crea pedido_almacen + detalles usando solo los artículos encontrados.
  importarDePolyDB: async (params: {
    num_pedido: number;
    tipo_pedido: string;
    id_empleado: string;
  }) => {
    const { num_pedido, tipo_pedido } = params;

    // Obtener preview ESPECÍFICO de este pedido (evita mezclar artículos de otros pedidos 'P')
    const preview = await _previewPedidoPoly(String(num_pedido));
    if (!preview) throw { status: 404, message: `No se encontró el pedido ${num_pedido} en PolyDB con estatus P.` };

    const itemsOk = preview.items.filter(i => i.encontrado && i.cantidad > 0);

    if (!itemsOk.length) throw { status: 400, message: 'Ningún artículo del pedido PolyDB está en el catálogo del nuevo sistema.' };
    if (!preview.cliente_nuevo) throw { status: 400, message: `No se encontró el cliente con código PolyDB "${preview.clicdclic}" en el nuevo sistema.` };

    const id_cliente_alm = preview.cliente_nuevo.id_cliente_alm;

    // Obtener id_agente desde el cliente (campo id_agente_cliente_alm)
    const clienteRecord = await ClienteAlmacen.findByPk(id_cliente_alm, {
      attributes: ['id_agente_cliente_alm'],
    });
    if (!clienteRecord || !(clienteRecord as any).id_agente_cliente_alm) {
      throw { status: 400, message: 'El cliente no tiene agente asignado en el nuevo sistema.' };
    }
    const id_agente_alm = (clienteRecord as any).id_agente_cliente_alm as string;

    const t = await dbLocal.transaction();
    const tPoly = await dbPoly.transaction();
    //FALTA SACAR LA FECHA DE ENTREGA 
    // Al importarlo, el pedido queda en PolyDB como C (capturado). Pasa a B (cancelado) hasta que se inserte su recibo de mercancía.
    const [rowsAffected] = await dbPoly.query(`
      UPDATE pedido
      SET pdistatuc = 'C'
      WHERE pdicdpdin = :num_pedido
        AND empcdempn = 20
        AND pdistatuc = 'P'
    `, {
      replacements: { num_pedido },
      type: QueryTypes.UPDATE,
      transaction: tPoly,
    });

    //OBTENER FECHA MAXIMA DE ENTRAGA ALMACEN 
    const fecha_max_entrega_alm = await Pedido_AlmacenRepository.getFechaMaxEntrega(clienteRecord.id_agente_cliente_alm);

    try {
      // Crear cabecera del pedido
      const pedido = await Pedido_AlmacenRepository.create({
        // Pedido especial (pdifolpec vacío en PolyDB) → POLY-ESPECIAL-folio; normal → POLY-folio
        cod_int_pedido_alm: _folioPoly(num_pedido, preview.es_especial),
        status_pedido_alm: 'CA',
        tipo_pedido_alm: tipo_pedido || 'AUT',
        id_cliente_pedido_alm: id_cliente_alm,
        id_agente_pedido_alm: id_agente_alm,
        fecha_max_entrega_alm: fecha_max_entrega_alm,
      }, { transaction: t });
      await Pedido_AlmacenRepository.registrarCaptura(pedido.id_pedido_alm, t);

      // Crear detalles
      await Detalle_Pedido_AlmacenRepository.bulkCreateDetalles(
        itemsOk.map(i => ({
          id_pedido_almacen: pedido.id_pedido_alm,
          id_articulo: i.id_artic!,
          cantidad: i.cantidad,
          precio_unitario: i.precio,
          es_oferta: false,
        })),
        t
      );

      await t.commit();
      await tPoly.commit();
      return {
        id_pedido_alm: pedido.id_pedido_alm,
        cod_int_pedido_alm: pedido.cod_int_pedido_alm,
        articulos_importados: itemsOk.length,
        articulos_omitidos: preview.no_encontrados,
      };

    } catch (err) {
      await t.rollback();
      await tPoly.rollback();
      throw err;
    }
  },

  // ── Cambiar status de un pedido (admin) ────────────────────────────────────
  // Borra el trabajo de etapas posteriores al nuevo status:
  //   CA/SU → elimina lotes + asignaciones + chequeos + resetea fechas surtido
  //   CH    → elimina solo chequeos (lotes se conservan, se re-asigna chequeo)
  //   otros → solo cambia el campo
  //
  // Reglas que protegen la existencia (todo corre en UNA transacción: o se aplica completo o no se toca nada):
  //   · FA / EN / PF no se pueden poner a mano: son el resultado de facturar o entregar el vale, que son los que
  //     descuentan el stock y escriben el kardex. Ponerlos a mano dejaba el pedido "salido" sin descontar nada.
  //   · Un pedido que ya salió del almacén (facturado, entregado o pendiente de facturar) no se puede regresar:
  //     el stock ya se descontó y aquí se borrarían sus lotes/chequeos, que son lo único que permite devolver la
  //     mercancía al cancelar. Para revertirlo se cancela la factura o el vale.
  cambiarStatus: async (id_pedido_alm: string, nuevo_status: string) => {
    const STATUSES_VALIDOS = ['EC', 'CO', 'CA', 'SU', 'CH', 'EM', 'FA', 'EN', 'NE', 'CN'];
    if (!STATUSES_VALIDOS.includes(nuevo_status)) {
      throw { status: 400, message: `Status inválido: ${nuevo_status}. Válidos: ${STATUSES_VALIDOS.join(', ')}` };
    }
    if (['FA', 'EN'].includes(nuevo_status)) {
      throw {
        status: 400,
        message: nuevo_status === 'FA'
          ? 'No se puede marcar un pedido como Facturado a mano: se factura desde Chequeo/Facturar, que es lo que descuenta la existencia.'
          : 'No se puede marcar un pedido como Entregado a mano: un vale se entrega con "Entregar vale", que es lo que descuenta la existencia.',
      };
    }

    const t = await dbLocal.transaction();
    try {
      const resultado = await cambiarStatusEnTransaccion(id_pedido_alm, nuevo_status, t);
      await t.commit();
      return resultado;
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  // ══════════════════════════════════════════════════════════════════════
  // ENTREGAR VALE — descuenta stock + kardex + cambia status a EN
  // ══════════════════════════════════════════════════════════════════════
  entregarVale: async (id_pedido_alm: string, id_empresa: string, id_empleado: string) => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm);
    if (!pedido) throw { status: 404, message: 'Pedido no encontrado.' };
    if (pedido.origen_pedido !== 'VALE') throw { status: 400, message: 'Solo se pueden entregar pedidos de tipo VALE.' };
    if (pedido.status_pedido_alm !== 'EM') throw { status: 400, message: `El pedido debe estar en Empaque para entregarse. Status actual: ${pedido.status_pedido_alm}` };

    const t = await dbLocal.transaction();
    try {
      await Stock_Ubicacion_LoteRepository.descontarStockPorPedido(id_pedido_alm, t);
      await Kardex_Movimiento_ArticuloRepository.registrarSalidaPorFactura({
        id_pedido_alm,
        id_empresa,
        id_empleado,
        id_factura: id_pedido_alm, // no hay factura; usamos el id del pedido como referencia
        cod_pedido: pedido.cod_int_pedido_alm,
        t,
      });
      // Vale pagado por el empleado: ya no hay nada que descontarle en nómina, así que al entregarse
      // pasa directo a Pendiente de Facturar (PF) en vez de quedar como entregado con deuda.
      const statusFinal = (pedido as any).vale_pagado ? 'PF' : 'EN';
      await pedido.update({ status_pedido_alm: statusFinal }, { transaction: t });
      await t.commit();
      return { ok: true, status: statusFinal };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  // ══════════════════════════════════════════════════════════════════════
  // FACTURAR SIN SURTIDO — para pedidos capturados (ej. importados de
  // PolyDB) que se quieren facturar directo, sin pasar por Asignar
  // Surtidor / Finalizar Surtido / Chequeo. Reserva el stock vía FEFO
  // (igual que haría un surtidor) y timbra la factura de una vez.
  // ══════════════════════════════════════════════════════════════════════
  facturarSinSurtido: async (id_pedido_alm: string, id_empresa: string, id_empleado: string) => {
    const pedido = await Pedido_Almacen.findByPk(id_pedido_alm, {
      attributes: ['id_pedido_alm', 'status_pedido_alm', 'fecha_facturado_pedido_alm', 'origen_pedido'],
    });
    if (!pedido) throw { status: 404, message: 'Pedido no encontrado.' };
    if ((pedido as any).origen_pedido === 'VALE') {
      throw { status: 400, message: 'Los pedidos VALE se entregan desde "Entregar Vale", no se facturan aquí.' };
    }
    if ((pedido as any).status_pedido_alm === 'FA' || (pedido as any).fecha_facturado_pedido_alm) {
      throw { status: 400, message: 'Este pedido ya fue facturado.' };
    }

    const detalles = await Detalle_Pedido_AlmacenRepository.getDetallesConArticuloPorPedido(id_pedido_alm);
    if (!detalles.length) throw { status: 400, message: 'El pedido no tiene artículos.' };

    // No volver a reservar lo que ya tenga lote asignado (idempotencia ante reintentos)
    const idsDetalle = detalles.map(d => d.id_detalle_pedido_almacen);
    const lotesExistentes = await Detalle_Pedido_Almacen_LoteModel.findAll({
      where: { id_detalle_pedido_almacen: { [Op.in]: idsDetalle } },
      attributes: ['id_detalle_pedido_almacen_lote', 'id_detalle_pedido_almacen', 'cantidad'],
      raw: true,
    });
    const idsConLote = new Set(lotesExistentes.map((r: any) => r.id_detalle_pedido_almacen));
    const pendientes = detalles.filter(d => !idsConLote.has(d.id_detalle_pedido_almacen));

    // Si un intento previo reservó lotes pero falló antes de crear su chequeo
    // (p. ej. porque timbrarIngreso truena después), hay que rellenar esas
    // filas de chequeo faltantes en vez de saltarlas por completo.
    const idsLoteExistentes = lotesExistentes.map((r: any) => r.id_detalle_pedido_almacen_lote);
    const chequeosExistentes = idsLoteExistentes.length
      ? await Detalle_Pedido_Almacen_ChequeoModel.findAll({
          where: { id_detalle_pedido_almacen_lote: { [Op.in]: idsLoteExistentes } },
          attributes: ['id_detalle_pedido_almacen_lote'],
          raw: true,
        })
      : [];
    const idsLoteConChequeo = new Set(chequeosExistentes.map((r: any) => r.id_detalle_pedido_almacen_lote));
    const lotesSinChequeo = lotesExistentes.filter((r: any) => !idsLoteConChequeo.has(r.id_detalle_pedido_almacen_lote));

    // Calcular plan FEFO por cada detalle pendiente (respetando la caducidad mínima del agente)
    const mesesMinFacturar = await mesesMinCaducidadDelPedido(id_pedido_alm);
    const planes = await Promise.all(
      pendientes.map(async d => {
        const plan = await Stock_Ubicacion_LoteRepository.getLotesMinimosConUbicaciones(
          d.id_articulo, id_empresa, d.cant_pedida, { mesesMinCaducidad: mesesMinFacturar },
        );
        return { detalle: d, plan };
      })
    );

    const sinStock = planes.filter(p => p.plan.faltante > 0);
    if (sinStock.length > 0) {
      const arts = await Articulo.findAll({
        where: { id_artic: { [Op.in]: sinStock.map(p => p.detalle.id_articulo) } },
        attributes: ['id_artic', 'des_artic'],
        raw: true,
      });
      const nombreArt = new Map(arts.map((a: any) => [a.id_artic, a.des_artic]));
      const detalleTexto = sinStock
        .map(p => `${nombreArt.get(p.detalle.id_articulo) ?? p.detalle.id_articulo} (faltan ${p.plan.faltante})`)
        .join(', ');
      throw {
        status: 409,
        message: `No hay existencia suficiente para: ${detalleTexto}. Ajusta el inventario antes de facturar.`,
      };
    }

    if (planes.length > 0 || lotesSinChequeo.length > 0) {
      const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
      try {
        const ahora = new Date();

        if (lotesSinChequeo.length > 0) {
          await Detalle_Pedido_Almacen_ChequeoModel.bulkCreate(
            lotesSinChequeo.map((lc: any) => ({
              id_detalle_pedido_almacen: lc.id_detalle_pedido_almacen,
              id_detalle_pedido_almacen_lote: lc.id_detalle_pedido_almacen_lote,
              cant_surtida_lote: lc.cantidad,
              cant_chequeada: lc.cantidad,
              id_empleado,
              estado: 'TERMINADO',
              fecha_asignado: ahora,
              inicio: ahora,
              fin: ahora,
              nota: 'Facturado directo sin surtido/chequeo manual',
            })),
            { transaction: t },
          );
        }

        for (const { detalle, plan } of planes) {
          const lotesValidos = (plan.detalles as any[]).filter(l => Number(l.cantidad_a_tomar) > 0);
          if (!lotesValidos.length) continue;

          const lotesCreados = await Detalle_Pedido_Almacen_LoteRepository.create({
            id_detalle_pedido: detalle.id_detalle_pedido_almacen,
            estado: 'SURTIDO',
            lotes: lotesValidos.map(l => ({
              id_stock_ubicacion_lote: l.id_stock_ubicacion_lote,
              id_lote_sucursal: l.lote?.id_lote_sucursal,
              id_ubicacion_sucursal: l.ubicacion?.id_ubicacion_sucursal ?? null,
              cantidad: l.cantidad_a_tomar,
            })),
          }, t);

          // Facturación lee cantidades de detalle_pedido_almacen_chequeo, no de
          // detalle_pedido_almacen_lote — al saltarnos el Chequeo manual hay que
          // crear aquí esas filas ya confirmadas (TERMINADO), una por lote.
          await Detalle_Pedido_Almacen_ChequeoModel.bulkCreate(
            (lotesCreados as any[]).map(lc => ({
              id_detalle_pedido_almacen: detalle.id_detalle_pedido_almacen,
              id_detalle_pedido_almacen_lote: lc.id_detalle_pedido_almacen_lote,
              cant_surtida_lote: lc.cantidad,
              cant_chequeada: lc.cantidad,
              id_empleado,
              estado: 'TERMINADO',
              fecha_asignado: ahora,
              inicio: ahora,
              fin: ahora,
              nota: 'Facturado directo sin surtido/chequeo manual',
            })),
            { transaction: t },
          );
        }
        await t.commit();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    }

    return FacturacionService.timbrarIngreso({ id_pedido_alm, id_empresa, id_empleado } as any);
  },

};
