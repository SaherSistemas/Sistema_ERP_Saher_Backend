import { QueryTypes, Transaction } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';
import { dbLocal } from '../../../../config/db';
import Cat_Status_Pedido_Almacen from '../model/Cat_Status_Pedido_Almacen';
import { foliosAcumulados, notaAcumula } from '../helpers/acumulados';

/*
 * Acumular pedidos: varios pedidos CAPTURADOS del mismo cliente pasan a ser uno solo.
 * Al que queda (el de entrega más urgente) se le suman las cantidades; los demás quedan Cancelados, con sus
 * renglones intactos como historial y una nota que dice en cuál se acumularon.
 */

const MAX_A_ACUMULAR = 10;
const RENGLONES_CHICO = 30;    // artículos para considerar chico un pedido
const RENGLONES_MUY_CHICO = 10; // así de chicos conviene juntarlos aunque no repitan artículos
const MAX_RESULTADO = 60;      // más artículos en un solo pedido ya no es manejable

// Solo se acumulan pedidos que coinciden en todo esto (un POLY especial no se mezcla con uno normal)
const SELECT_PEDIDOS = `
    SELECT pa.id_pedido_alm, pa.cod_int_pedido_alm AS folio, pa.status_pedido_alm AS status, pa.comentario_vale AS nota,
           pa.fecha_max_entrega_alm AS entrega_max, pa."createdAt" AS creado,
           CASE WHEN pa.cod_int_pedido_alm LIKE 'POLY-ESPECIAL-%' THEN 'ESPECIAL'
                WHEN pa.cod_int_pedido_alm LIKE 'POLY-%' THEN 'POLY' ELSE '' END AS clase,
           CONCAT_WS('|', pa.id_cliente_pedido_alm, pa.id_agente_pedido_alm, COALESCE(pa.origen_pedido, ''), TRIM(COALESCE(pa.tipo_pedido_alm, '')),
               CASE WHEN pa.cod_int_pedido_alm LIKE 'POLY-ESPECIAL-%' THEN 'ESPECIAL'
                    WHEN pa.cod_int_pedido_alm LIKE 'POLY-%' THEN 'POLY' ELSE '' END) AS llave,
           COALESCE(NULLIF(TRIM(c.nom_corto_cliente_alm), ''), c.razon_social_cliente_alm) AS cliente
    FROM pedido_almacen pa
    LEFT JOIN cliente_almacen c ON c.id_cliente_alm = pa.id_cliente_pedido_alm
    WHERE COALESCE(pa.origen_pedido, '') <> 'VALE' AND pa.id_cliente_pedido_alm IS NOT NULL`;

interface Renglon {
    id_detalle_pedido_almacen: string;
    id_pedido_almacen: string;
    id_articulo: string;
    cant_pedida: number;
    precio_venta: string | null;
    es_oferta: boolean | null;
}

// ¿Conviene acumular? Se proponen los chicos del cliente, mientras el pedido que quede siga siendo manejable
function evaluar(pedidos: { id_pedido_alm: string; articulos: string[]; entrega_max: string | null }[]) {
    const union = new Set<string>();
    const elegidos: typeof pedidos = [];
    const chicos = pedidos.filter(p => p.articulos.length <= RENGLONES_CHICO).sort((a, b) => a.articulos.length - b.articulos.length);
    for (const p of chicos) {
        const nuevos = p.articulos.filter(a => !union.has(a));
        if (elegidos.length >= MAX_A_ACUMULAR || union.size + new Set(nuevos).size > MAX_RESULTADO) continue;
        nuevos.forEach(a => union.add(a));
        elegidos.push(p);
    }
    const no = (motivo: string) => ({ conviene: false, motivo, sugeridos: [] as string[] });
    if (elegidos.length < 2) {
        return no(chicos.length === 0 ? `ningún pedido es chico (todos pasan de ${RENGLONES_CHICO} artículos).`
            : `solo un pedido es chico; los demás pasan de ${RENGLONES_CHICO} artículos.`);
    }
    const repetidos = elegidos.reduce((s, p) => s + p.articulos.length, 0) - union.size;
    const muyChicos = elegidos.every(p => p.articulos.length <= RENGLONES_MUY_CHICO);
    if (!repetidos && !muyChicos) return no('los pedidos chicos no repiten ningún artículo.');

    const dias = new Set(elegidos.map(p => (p.entrega_max ? new Date(p.entrega_max).toLocaleDateString('es-MX') : '')));
    const motivo = (repetidos ? `${elegidos.length} pedidos chicos con ${repetidos} artículo(s) repetido(s)` : `${elegidos.length} pedidos muy chicos`)
        + `: quedaría uno de ${union.size} artículos.`
        + (dias.size > 1 ? ' Ojo: tienen fechas de entrega distintas y saldrían todos en la más próxima.' : '');
    return { conviene: true, motivo, sugeridos: elegidos.map(p => p.id_pedido_alm) };
}

const leerRenglones = (ids: string[], transaction?: Transaction) => dbLocal.query<Renglon>(`
    SELECT id_detalle_pedido_almacen, id_pedido_almacen, id_articulo, cant_pedida, precio_venta, es_oferta
    FROM detalle_pedido_almacen WHERE id_pedido_almacen IN (:ids) AND cant_pedida > 0`,
    { replacements: { ids }, type: QueryTypes.SELECT, transaction });

export const AcumularPedidosService = {
    // Clientes con dos o más pedidos capturados que se pueden acumular
    listar: async () => {
        const pedidos = await dbLocal.query<any>(`${SELECT_PEDIDOS} AND pa.status_pedido_alm = 'CA' ORDER BY pa.fecha_max_entrega_alm, pa."createdAt"`,
            { type: QueryTypes.SELECT }) as any[];
        const porLlave = new Map<string, any[]>();
        for (const p of pedidos) porLlave.set(p.llave, [...(porLlave.get(p.llave) ?? []), p]);

        const repetidos = [...porLlave.values()].filter(g => g.length > 1);
        if (!repetidos.length) return [];
        const renglones = await leerRenglones(repetidos.flat().map(p => p.id_pedido_alm));

        return repetidos.map(g => {
            const lista = g.map(p => {
                const suyos = renglones.filter(r => r.id_pedido_almacen === p.id_pedido_alm);
                return {
                    id_pedido_alm: p.id_pedido_alm as string,
                    folio: p.folio as string,
                    entrega_max: (p.entrega_max ?? null) as string | null,
                    articulos: suyos.map(r => r.id_articulo),
                    piezas: suyos.reduce((s, r) => s + Number(r.cant_pedida), 0),
                };
            });
            return { cliente: g[0].cliente as string, especial: g[0].clase === 'ESPECIAL', ...evaluar(lista), pedidos: lista };
        }).sort((a, b) => Number(b.conviene) - Number(a.conviene) || a.cliente.localeCompare(b.cliente));
    },

    acumular: async (ids: string[], usuario: string) => {
        const unicos = [...new Set(ids)];
        if (unicos.length < 2 || unicos.length > MAX_A_ACUMULAR) {
            throw { status: 400, message: `Se acumulan de 2 a ${MAX_A_ACUMULAR} pedidos.` };
        }

        const t = await dbLocal.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
        try {
            // Candado: que nadie los empiece a surtir mientras se acumulan
            await dbLocal.query(`SELECT 1 FROM pedido_almacen WHERE id_pedido_alm IN (:unicos) FOR UPDATE`,
                { replacements: { unicos }, type: QueryTypes.SELECT, transaction: t });
            const pedidos = await dbLocal.query<any>(`${SELECT_PEDIDOS} AND pa.id_pedido_alm IN (:unicos)
                ORDER BY pa.fecha_max_entrega_alm NULLS LAST, pa."createdAt"`,
                { replacements: { unicos }, type: QueryTypes.SELECT, transaction: t }) as any[];

            if (pedidos.length !== unicos.length || pedidos.some(p => p.status !== 'CA')) {
                throw { status: 409, message: 'Alguno de los pedidos ya no está Capturado. Vuelve a abrir la ventana.' };
            }
            if (new Set(pedidos.map(p => p.llave)).size > 1) {
                throw { status: 400, message: 'Solo se acumulan pedidos del mismo cliente, agente y tipo.' };
            }
            const [trabajo] = await dbLocal.query<{ n: string }>(`
                SELECT COUNT(*) AS n FROM detalle_pedido_almacen d
                WHERE d.id_pedido_almacen IN (:unicos)
                  AND (EXISTS (SELECT 1 FROM detalle_pedido_almacen_lote l WHERE l.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen)
                    OR EXISTS (SELECT 1 FROM detalle_pedido_almacen_asignacion a WHERE a.id_detalle_pedido_almacen = d.id_detalle_pedido_almacen))`,
                { replacements: { unicos }, type: QueryTypes.SELECT, transaction: t });
            if (Number(trabajo.n) > 0) throw { status: 409, message: 'Alguno de los pedidos ya tiene surtido registrado; no se puede acumular.' };

            const [destino, ...otros] = pedidos;
            const renglones = await leerRenglones(unicos, t);
            const enDestino = renglones.filter(r => r.id_pedido_almacen === destino.id_pedido_alm);
            const mismo = (a: Renglon, b: Renglon) => a.id_articulo === b.id_articulo
                && Number(a.precio_venta) === Number(b.precio_venta) && !!a.es_oferta === !!b.es_oferta;

            for (const r of renglones.filter(x => x.id_pedido_almacen !== destino.id_pedido_alm)) {
                const ya = enDestino.find(d => mismo(d, r));
                if (ya) {
                    ya.cant_pedida = Number(ya.cant_pedida) + Number(r.cant_pedida);
                    await dbLocal.query(`UPDATE detalle_pedido_almacen SET cant_pedida = :cantidad WHERE id_detalle_pedido_almacen = :id`,
                        { replacements: { cantidad: ya.cant_pedida, id: ya.id_detalle_pedido_almacen }, transaction: t });
                } else {
                    // Artículo nuevo (o con otro precio): renglón propio en el pedido que queda
                    const nuevo = { ...r, id_detalle_pedido_almacen: uuidv4(), id_pedido_almacen: destino.id_pedido_alm };
                    await dbLocal.query(`
                        INSERT INTO detalle_pedido_almacen (id_detalle_pedido_almacen, id_pedido_almacen, id_articulo, cant_pedida, precio_venta, es_oferta)
                        VALUES (:id_detalle_pedido_almacen, :id_pedido_almacen, :id_articulo, :cant_pedida, :precio_venta, :es_oferta)`,
                        { replacements: { ...nuevo }, transaction: t });
                    enDestino.push(nuevo);
                }
            }

            await Cat_Status_Pedido_Almacen.findOrCreate({
                where: { id_status_pedido_almacen: 'CN' },
                defaults: { id_status_pedido_almacen: 'CN', descrip_almacen: 'CANCELADO', orden: 101, activo: true } as any,
                transaction: t,
            });
            for (const p of otros) {
                await dbLocal.query(`UPDATE pedido_almacen SET status_pedido_alm = 'CN', comentario_vale = :nota, "updatedAt" = NOW() WHERE id_pedido_alm = :id`,
                    { replacements: { id: p.id_pedido_alm, nota: `Acumulado en ${destino.folio}` }, transaction: t });
            }
            // La lista incluye lo que cada uno ya hubiera acumulado antes
            const lista = [...foliosAcumulados(destino.nota), ...otros.flatMap(p => [p.folio, ...foliosAcumulados(p.nota)])];
            await dbLocal.query(`UPDATE pedido_almacen SET comentario_vale = :nota, "updatedAt" = NOW() WHERE id_pedido_alm = :id`,
                { replacements: { id: destino.id_pedido_alm, nota: notaAcumula(lista) }, transaction: t });

            await t.commit();
            console.warn(`[AcumularPedidos] ${usuario} acumuló ${otros.map(p => p.folio).join(', ')} en ${destino.folio}`);
            return { destino: destino.folio as string, acumulados: otros.map(p => p.folio as string), renglones: enDestino.length };
        } catch (err) {
            await t.rollback();
            throw err;
        }
    },
};
