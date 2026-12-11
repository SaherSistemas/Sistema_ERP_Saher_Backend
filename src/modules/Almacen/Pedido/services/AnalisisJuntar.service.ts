import { QueryTypes } from 'sequelize';
import { dbLocal } from '../../../../config/db';
import { Pedido_AlmacenService } from './Pedido_Almacen.service';

/*
 * ¿Conviene surtir juntos algunos pedidos? Solo consulta: no une ni cambia nada.
 * Una "vuelta" = ir por un artículo. Juntando pedidos, los artículos repetidos se van a buscar una sola vez.
 */

const MAX_POR_GRUPO = 4;        // más pedidos revueltos ya cuesta separarlos
const MIN_COMUNES = 2;          // artículos repetidos mínimos para proponer
const MIN_AHORRO_PAR = 0.20;    // vueltas que se ahorran al juntar los dos primeros
const MIN_PARECIDO_EXTRA = 0.40; // parte de un pedido adicional que ya está en el grupo
// En pedidos grandes el porcentaje es menor pero se ahorran muchas búsquedas
const MUCHOS_COMUNES = 5;
const MIN_AHORRO_GRANDE = 0.10;
const MIN_PARECIDO_GRANDE = 0.25;
const AHORRO_ALTO = 0.35;

interface Pedido {
    id_pedido_alm: string;
    folio: string;
    cliente: string;
    entrega_max: string | null;
    articulos: Map<string, number>;
}

const comunesCon = (p: Pedido, union: Set<string>) => [...p.articulos.keys()].filter(a => union.has(a)).length;

function agrupar(pedidos: Pedido[]): Pedido[][] {
    const libres = new Set(pedidos);
    const grupos: Pedido[][] = [];

    while (libres.size >= 2) {
        const lista = [...libres];
        let mejor: { par: Pedido[]; ahorro: number; comunes: number } | null = null;
        for (let i = 0; i < lista.length; i++) {
            for (let j = i + 1; j < lista.length; j++) {
                const comunes = comunesCon(lista[j], new Set(lista[i].articulos.keys()));
                const ahorro = comunes / (lista[i].articulos.size + lista[j].articulos.size);
                const sirve = (comunes >= MIN_COMUNES && ahorro >= MIN_AHORRO_PAR) || (comunes >= MUCHOS_COMUNES && ahorro >= MIN_AHORRO_GRANDE);
                if (!sirve) continue;
                if (!mejor || ahorro > mejor.ahorro || (ahorro === mejor.ahorro && comunes > mejor.comunes)) {
                    mejor = { par: [lista[i], lista[j]], ahorro, comunes };
                }
            }
        }
        if (!mejor) break;

        const grupo = mejor.par;
        grupo.forEach(p => libres.delete(p));
        const union = new Set(grupo.flatMap(p => [...p.articulos.keys()]));

        while (grupo.length < MAX_POR_GRUPO) {
            const extra = [...libres]
                .map(p => ({ p, comunes: comunesCon(p, union) }))
                .filter(x => (x.comunes >= MIN_COMUNES && x.comunes / x.p.articulos.size >= MIN_PARECIDO_EXTRA)
                    || (x.comunes >= MUCHOS_COMUNES && x.comunes / x.p.articulos.size >= MIN_PARECIDO_GRANDE))
                .sort((a, b) => b.comunes - a.comunes)[0];
            if (!extra) break;
            grupo.push(extra.p);
            libres.delete(extra.p);
            extra.p.articulos.forEach((_, a) => union.add(a));
        }
        grupos.push(grupo);
    }
    return grupos;
}

export const AnalisisJuntarService = {
    // Pone el grupo en Surtiendo con un mismo surtidor; luego cada pedido se finaliza por separado
    surtirJuntos: async (ids: string[], cod_interno: number, id_empresa: string) => {
        const grupo = [...new Set(ids)];
        if (grupo.length < 2 || grupo.length > MAX_POR_GRUPO) {
            throw { status: 400, message: `Se surten juntos de 2 a ${MAX_POR_GRUPO} pedidos.` };
        }
        const pedidos = await dbLocal.query<{ id_pedido_alm: string; folio: string; status: string }>(
            `SELECT id_pedido_alm, cod_int_pedido_alm AS folio, status_pedido_alm AS status FROM pedido_almacen WHERE id_pedido_alm IN (:grupo)`,
            { replacements: { grupo }, type: QueryTypes.SELECT });
        if (pedidos.length !== grupo.length || pedidos.some(p => p.status !== 'CA')) {
            throw { status: 409, message: 'Alguno de los pedidos ya no está Capturado. Vuelve a abrir "¿Juntar pedidos?".' };
        }

        const listos: string[] = [];
        for (const id of grupo) {
            try {
                await Pedido_AlmacenService.asignarSurtidorPorCodigo(id, cod_interno, id_empresa, grupo);
                listos.push(pedidos.find(p => p.id_pedido_alm === id)!.folio);
            } catch (e: any) {
                if (!listos.length) throw e;
                throw { status: e?.status ?? 500, message: `${e?.message} Ya quedaron en Surtiendo: ${listos.join(', ')} (usa "Ver hoja" en cada uno).` };
            }
        }
        return { asignados: listos.length };
    },

    analizar: async () => {
        // Solo capturados: nadie los ha empezado a surtir
        const filas = await dbLocal.query<any>(`
            SELECT pa.id_pedido_alm, pa.cod_int_pedido_alm AS folio,
                   COALESCE(NULLIF(TRIM(c.nom_corto_cliente_alm), ''), c.razon_social_cliente_alm) AS cliente,
                   pa.fecha_max_entrega_alm AS entrega_max,
                   a.id_artic AS id_articulo, a.cod_int_artic AS codigo, TRIM(a.des_artic) AS descripcion,
                   SUM(d.cant_pedida) AS cantidad
            FROM pedido_almacen pa
            JOIN detalle_pedido_almacen d ON d.id_pedido_almacen = pa.id_pedido_alm
            JOIN articulo a ON a.id_artic = d.id_articulo
            LEFT JOIN cliente_almacen c ON c.id_cliente_alm = pa.id_cliente_pedido_alm
            WHERE pa.status_pedido_alm = 'CA'
              AND COALESCE(pa.origen_pedido, '') <> 'VALE'
              AND d.cant_pedida > 0
            GROUP BY pa.id_pedido_alm, c.id_cliente_alm, a.id_artic
        `, { type: QueryTypes.SELECT }) as any[];

        const pedidos = new Map<string, Pedido>();
        const articulos = new Map<string, { codigo: number; descripcion: string }>();
        for (const f of filas) {
            articulos.set(f.id_articulo, { codigo: f.codigo, descripcion: f.descripcion });
            const p = pedidos.get(f.id_pedido_alm) ?? {
                id_pedido_alm: f.id_pedido_alm, folio: f.folio, cliente: f.cliente ?? '',
                entrega_max: f.entrega_max ?? null, articulos: new Map<string, number>(),
            };
            p.articulos.set(f.id_articulo, Number(f.cantidad));
            pedidos.set(f.id_pedido_alm, p);
        }

        const grupos = agrupar([...pedidos.values()]).map(grupo => {
            const ids = [...new Set(grupo.flatMap(p => [...p.articulos.keys()]))];
            const separado = grupo.reduce((s, p) => s + p.articulos.size, 0);
            const ahorro = separado - ids.length;
            return {
                nivel: (ahorro / separado >= AHORRO_ALTO ? 'alto' : ahorro / separado >= MIN_AHORRO_PAR ? 'medio' : 'bajo') as 'alto' | 'medio' | 'bajo',
                vueltas_separado: separado,
                vueltas_juntos: ids.length,
                porcentaje_ahorro: Math.round((ahorro / separado) * 100),
                pedidos: grupo.map(p => ({
                    id_pedido_alm: p.id_pedido_alm, folio: p.folio, cliente: p.cliente,
                    entrega_max: p.entrega_max, renglones: p.articulos.size,
                })),
                articulos: ids.map(id => {
                    const cantidades = grupo.map(p => p.articulos.get(id) ?? 0);
                    return {
                        ...articulos.get(id)!,
                        cantidades,
                        total: cantidades.reduce((s, c) => s + c, 0),
                        en_pedidos: cantidades.filter(c => c > 0).length,
                    };
                }).sort((a, b) => b.en_pedidos - a.en_pedidos || a.descripcion.localeCompare(b.descripcion)),
            };
        }).sort((a, b) => (b.vueltas_separado - b.vueltas_juntos) - (a.vueltas_separado - a.vueltas_juntos));

        return { pedidos_revisados: pedidos.size, grupos };
    },
};
