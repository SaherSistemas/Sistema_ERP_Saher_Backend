import { Op, QueryTypes } from 'sequelize';
import { dbLocal } from '../../../../config/db';
import ClienteAlmacen from '../../../../models/Clientes/Cliente_Almacen/Cliente_Almacen';
import Agente_de_Venta from '../../../Comercial/Agente_Venta/model/Agente_De_Venta';
import DetalleListaPrecio from '../../../Comercial/Precios/model/Detalle_Lista_Precio';
import Pedido_Almacen from '../model/Pedido_Almacen';
import { Pedido_AlmacenRepository } from '../repositories/Pedido_Almacen.repository';
import { Detalle_Pedido_AlmacenRepository } from '../repositories/Detalle_Pedido_Almacen.repository';

// ─────────────────────────────────────────────────────────────────────────────
// PEDIDOS RECOMENDADOS PARA LAS EMPRESAS PROPIAS
//   Lo que NO se les pudo surtir a las sucursales propias (clientes con id_empresa_sys_anterior) en los últimos días y que
//   todavía no vuelven a pedir ni se les recuperó, limitado a lo que hoy hay disponible en el almacén. Solo recomienda:
//   la persona decide qué crear. Crear deja un pedido NUEVO en captura (EC) para revisarlo, igual que el de reabasto.
//   El servidor vuelve a calcular todo al crear: no confía en cantidades de la pantalla.
// ─────────────────────────────────────────────────────────────────────────────

export const DIAS_RECOMENDADOS = 14;

export interface ILineaRecomendada {
    id_articulo: string;
    cod_int_artic: number | null;
    des_artic: string;
    negado: number;          // lo negado en esos días (sin pasar de lo que se pidió en cada renglón)
    ya_pedido: number;       // lo que ya volvió a pedir después (pedidos que no están cancelados ni negados)
    disponible: number;      // existencia menos apartada en el almacén
    recomendado: number;     // lo que se recomienda pedir: pendiente, sin pasar de lo disponible
    pedidos: string[];       // folios de los pedidos donde se negó
    motivos: string[];
    ultima_fecha: string;
}
export interface IClienteRecomendado {
    id_cliente_alm: string;
    nombre: string;
    en_captura: string | null;   // folio del pedido que ya tiene en captura (no se puede crear otro hasta terminarlo)
    lineas: ILineaRecomendada[];
    piezas_recomendadas: number;
}

const num = (v: any) => Number(v ?? 0) || 0;

const MOTIVOS: Record<string, string> = {
    SIN_EXISTENCIA: 'Sin existencia', NO_ENCONTRADO: 'No encontrado', INSUFICIENTE: 'Cantidad insuficiente',
    DAÑADO: 'Dañado', CADUCADO: 'Caducado / próximo a vencer', DIFERENCIA_CHEQUEO: 'Diferencia en chequeo', NO_SURTIDO: 'No se surtió completo',
};

async function calcular(id_empresa: string, dias: number, id_cliente_alm?: string): Promise<IClienteRecomendado[]> {
    const reng = await dbLocal.query<any>(`
        SELECT p.id_cliente_pedido_alm AS id_cliente, COALESCE(NULLIF(TRIM(ca.nom_corto_cliente_alm), ''), TRIM(ca.razon_social_cliente_alm)) AS cliente,
               dpa.id_articulo, a.cod_int_artic, TRIM(a.des_artic) AS des_artic,
               p.id_pedido_alm, p.cod_int_pedido_alm AS folio, COALESCE(p."fecha_capturado_alm", p."createdAt") AS f_pedido,
               LEAST(SUM(n.cantidad_negada), dpa.cant_pedida) AS negado, MAX(n.fecha) AS ultima,
               STRING_AGG(DISTINCT n.motivo, ',') AS motivos
        FROM detalle_pedido_negado n
        JOIN detalle_pedido_almacen dpa ON dpa.id_detalle_pedido_almacen = n.id_detalle_pedido_almacen
        JOIN pedido_almacen p ON p.id_pedido_alm = dpa.id_pedido_almacen
        JOIN cliente_almacen ca ON ca.id_cliente_alm = p.id_cliente_pedido_alm
        JOIN articulo a ON a.id_artic = dpa.id_articulo
        WHERE n.recuperado = false
          AND n.fecha >= NOW() - (:dias * INTERVAL '1 day')
          AND ca.id_empresa_sys_anterior IS NOT NULL
          AND p.status_pedido_alm <> 'CN'
          ${id_cliente_alm ? 'AND p.id_cliente_pedido_alm = :cli' : ''}
        GROUP BY p.id_cliente_pedido_alm, ca.nom_corto_cliente_alm, ca.razon_social_cliente_alm, dpa.id_articulo, a.cod_int_artic, a.des_artic,
                 dpa.id_detalle_pedido_almacen, dpa.cant_pedida, p.id_pedido_alm, p.cod_int_pedido_alm, p."fecha_capturado_alm", p."createdAt"
    `, { replacements: { dias, cli: id_cliente_alm ?? null }, type: QueryTypes.SELECT }) as any[];
    if (!reng.length) return [];

    // Agrupa por cliente + artículo
    type Par = { id_cliente: string; cliente: string; id_articulo: string; cod: number | null; des: string; negado: number; desde: Date; ultima: Date; folios: Set<string>; origenes: Set<string>; motivos: Set<string> };
    const pares = new Map<string, Par>();
    for (const r of reng) {
        const k = `${r.id_cliente}|${r.id_articulo}`;
        let p = pares.get(k);
        const fPed = new Date(r.f_pedido);
        if (!p) {
            p = { id_cliente: r.id_cliente, cliente: r.cliente, id_articulo: r.id_articulo, cod: r.cod_int_artic ?? null, des: r.des_artic, negado: 0, desde: fPed, ultima: new Date(r.ultima), folios: new Set(), origenes: new Set(), motivos: new Set() };
            pares.set(k, p);
        }
        p.negado += num(r.negado);
        if (fPed < p.desde) p.desde = fPed;
        if (new Date(r.ultima) > p.ultima) p.ultima = new Date(r.ultima);
        p.folios.add(r.folio); p.origenes.add(r.id_pedido_alm);
        for (const m of String(r.motivos ?? '').split(',').filter(Boolean)) p.motivos.add(MOTIVOS[m] ?? m);
    }

    const idsCli = [...new Set([...pares.values()].map(p => p.id_cliente))];
    const idsArt = [...new Set([...pares.values()].map(p => p.id_articulo))];
    const desdeGlobal = new Date(Math.min(...[...pares.values()].map(p => p.desde.getTime())));

    // Lo que ya volvieron a pedir después (en pedidos que no son los de origen)
    const posteriores: any[] = [];
    for (let i = 0; i < idsArt.length; i += 1000) {
        posteriores.push(...await dbLocal.query<any>(`
            SELECT p.id_cliente_pedido_alm AS id_cliente, d.id_articulo, p.id_pedido_alm, d.cant_pedida AS cant, COALESCE(p."fecha_capturado_alm", p."createdAt") AS f
            FROM detalle_pedido_almacen d JOIN pedido_almacen p ON p.id_pedido_alm = d.id_pedido_almacen
            WHERE p.id_cliente_pedido_alm IN (:clis) AND d.id_articulo IN (:arts)
              AND p.status_pedido_alm NOT IN ('CN', 'NE') AND COALESCE(p."fecha_capturado_alm", p."createdAt") >= :desde
        `, { replacements: { clis: idsCli, arts: idsArt.slice(i, i + 1000), desde: desdeGlobal }, type: QueryTypes.SELECT }) as any[]);
    }

    // Disponible en el almacén (existencia menos apartada, de la empresa y su grupo)
    const disp = new Map<string, number>();
    for (let i = 0; i < idsArt.length; i += 1000) {
        const filas = await dbLocal.query<any>(`
            SELECT id_articulo, COALESCE(SUM(GREATEST(cantidad - COALESCE(cantidad_apartada, 0), 0)), 0) AS disponible
            FROM stock_ubicacion_lote
            WHERE id_empresa_sucursal IN (
                SELECT e.id_empre FROM empresa_sucursal e
                WHERE e.idgrup_empre = (SELECT idgrup_empre FROM empresa_sucursal WHERE id_empre = :emp) OR e.id_empre = :emp
            ) AND id_articulo IN (:ids)
            GROUP BY id_articulo
        `, { replacements: { emp: id_empresa, ids: idsArt.slice(i, i + 1000) }, type: QueryTypes.SELECT }) as any[];
        for (const f of filas) disp.set(f.id_articulo, num(f.disponible));
    }

    const enCaptura = await Pedido_Almacen.findAll({
        where: { id_cliente_pedido_alm: { [Op.in]: idsCli }, status_pedido_alm: 'EC' },
        attributes: ['id_cliente_pedido_alm', 'cod_int_pedido_alm'], raw: true,
    }) as any[];
    const ecDe = new Map<string, string>(enCaptura.map(e => [e.id_cliente_pedido_alm as string, e.cod_int_pedido_alm as string]));

    const porCliente = new Map<string, IClienteRecomendado>();
    for (const p of pares.values()) {
        const yaPedido = posteriores
            .filter(x => x.id_cliente === p.id_cliente && x.id_articulo === p.id_articulo && !p.origenes.has(x.id_pedido_alm) && new Date(x.f) >= p.desde)
            .reduce((n, x) => n + num(x.cant), 0);
        const pendiente = Math.max(0, p.negado - yaPedido);
        if (pendiente <= 0) continue;
        const disponible = disp.get(p.id_articulo) ?? 0;
        const linea: ILineaRecomendada = {
            id_articulo: p.id_articulo, cod_int_artic: p.cod, des_artic: p.des,
            negado: p.negado, ya_pedido: yaPedido, disponible,
            recomendado: Math.min(pendiente, disponible),
            pedidos: [...p.folios].sort(), motivos: [...p.motivos], ultima_fecha: p.ultima.toISOString(),
        };
        let c = porCliente.get(p.id_cliente);
        if (!c) {
            c = { id_cliente_alm: p.id_cliente, nombre: p.cliente, en_captura: ecDe.get(p.id_cliente) ?? null, lineas: [], piezas_recomendadas: 0 };
            porCliente.set(p.id_cliente, c);
        }
        c.lineas.push(linea);
    }
    const res = [...porCliente.values()];
    for (const c of res) {
        c.lineas.sort((a, b) => (Number(b.recomendado > 0) - Number(a.recomendado > 0)) || ((a.cod_int_artic ?? 0) - (b.cod_int_artic ?? 0)));
        c.piezas_recomendadas = c.lineas.reduce((n, l) => n + l.recomendado, 0);
    }
    return res.sort((a, b) => b.piezas_recomendadas - a.piezas_recomendadas);
}

export const PedidosRecomendadosService = {

    listar: async (id_empresa: string, dias: number = DIAS_RECOMENDADOS) => {
        const d = Math.min(60, Math.max(1, Math.floor(dias || DIAS_RECOMENDADOS)));
        return { dias: d, clientes: await calcular(id_empresa, d) };
    },

    // Crea un pedido NUEVO en captura (EC) con las líneas elegidas, sin pasar de lo recomendado hoy
    crear: async (id_empresa: string, data: { id_cliente_alm: string; lineas: { id_articulo: string; cantidad: number }[] }) => {
        if (!data.id_cliente_alm) throw { status: 400, message: 'Falta la sucursal.' };
        if (!Array.isArray(data.lineas) || !data.lineas.length) throw { status: 400, message: 'No elegiste ningún artículo.' };

        const [cli] = await calcular(id_empresa, DIAS_RECOMENDADOS, data.id_cliente_alm);
        if (!cli) throw { status: 409, message: 'Ya no hay nada recomendado para esta sucursal (se actualizó). Vuelve a abrir la lista.' };
        if (cli.en_captura) throw { status: 409, message: `Esta sucursal ya tiene un pedido en captura (${cli.en_captura}). Termínalo o cámbialo antes de crear este.` };

        const pedir: { id_articulo: string; cantidad: number; des: string }[] = [];
        for (const l of data.lineas) {
            const rec = cli.lineas.find(x => x.id_articulo === l.id_articulo);
            if (!rec) continue;
            const cantidad = Math.min(Math.floor(Number(l.cantidad) || 0), rec.recomendado);
            if (cantidad > 0) pedir.push({ id_articulo: rec.id_articulo, cantidad, des: rec.des_artic });
        }
        if (!pedir.length) throw { status: 400, message: 'Ninguno de los artículos elegidos tiene existencia para pedirse ahora.' };

        const cliente = await ClienteAlmacen.findByPk(data.id_cliente_alm, {
            attributes: ['id_cliente_alm', 'id_agente_cliente_alm', 'id_lista_precio_cliente_alm'],
        }) as any;
        if (!cliente) throw { status: 404, message: 'Cliente no encontrado.' };
        if (!cliente.id_agente_cliente_alm) throw { status: 400, message: 'La sucursal no tiene agente asignado.' };
        if (!cliente.id_lista_precio_cliente_alm) throw { status: 400, message: 'La sucursal no tiene lista de precios asignada.' };

        const precios = await DetalleListaPrecio.findAll({
            where: { id_lista_precio: cliente.id_lista_precio_cliente_alm, id_artic: { [Op.in]: pedir.map(l => l.id_articulo) } },
            attributes: ['id_artic', 'precios'], raw: true,
        }) as any[];
        const precioDe = new Map<string, number>(precios.filter(x => Number(x.precios) >= 0.01).map(x => [x.id_artic as string, Number(x.precios)] as [string, number]));
        const items: { id_articulo: string; cantidad: number; precio: number }[] = [];
        const sin_precio: string[] = [];
        for (const l of pedir) {
            const precio = precioDe.get(l.id_articulo);
            if (precio === undefined) sin_precio.push(l.des); else items.push({ id_articulo: l.id_articulo, cantidad: l.cantidad, precio });
        }
        if (!items.length) throw { status: 400, message: `Ningún artículo tiene precio en la lista de la sucursal: ${sin_precio.join(', ')}.` };

        const agente = await Agente_de_Venta.findByPk(cliente.id_agente_cliente_alm, { attributes: ['id_agente', 'cod_identi_agente'] }) as any;
        if (!agente) throw { status: 400, message: 'El agente de la sucursal no existe.' };
        const folio = await Pedido_AlmacenRepository.getFolioPedido(agente.cod_identi_agente);
        let fecha_max_entrega_alm = new Date();
        try { fecha_max_entrega_alm = await Pedido_AlmacenRepository.getFechaMaxEntrega(agente.id_agente); } catch { /* sin reglas: queda hoy */ }

        const t = await dbLocal.transaction();
        try {
            const nuevo = await Pedido_AlmacenRepository.create({
                cod_int_pedido_alm: folio,
                status_pedido_alm: 'EC',
                tipo_pedido_alm: 'AUT',
                id_cliente_pedido_alm: data.id_cliente_alm,
                id_agente_pedido_alm: agente.id_agente,
                fecha_max_entrega_alm,
            }, { transaction: t });
            await Detalle_Pedido_AlmacenRepository.bulkCreateDetalles(
                items.map(i => ({ id_pedido_almacen: nuevo.id_pedido_alm, id_articulo: i.id_articulo, cantidad: i.cantidad, precio_unitario: i.precio, es_oferta: false })),
                t,
            );
            await t.commit();
            return {
                id_pedido_alm: nuevo.id_pedido_alm, cod_int_pedido_alm: nuevo.cod_int_pedido_alm,
                renglones: items.length, piezas: items.reduce((s, i) => s + i.cantidad, 0), sin_precio,
            };
        } catch (err) {
            await t.rollback();
            throw err;
        }
    },
};
