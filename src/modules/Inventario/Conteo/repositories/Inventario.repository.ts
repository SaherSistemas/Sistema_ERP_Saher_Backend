import { Op, QueryTypes } from 'sequelize';
import Inventario, { StatusInventario, TipoInventario, esSoloSeguimiento } from '../model/Inventario';
import Detalle_Inventario from '../model/Detalle_Inventario';
import Articulo from '../../../Catalogos/Articulos/model/Articulo';
import Ubicacion_Sucursal from '../../../Almacen/Ubicaciones/model/Ubicacion_Sucursal';
import LoteArticuloSucursal from '../../Lotes/model/Lote_Articulo_Sucursal';
import Stock_Ubicacion_Lote from '../../Stock/model/Stock_Ubicacion_Lote';
import Movimiento_Articulo from '../../../Almacen/Movimientos/model/Movimiento_Articulo';
import { dbLocal } from '../../../../config/db';
import { Transaction } from 'sequelize';

// Lo que debería haber físicamente en el anaquel en este momento: la existencia menos lo que el
// surtidor ya sacó para pedidos (apartada) — esas piezas siguen en el stock hasta que se factura
// el pedido, pero ya no están en la ubicación. Sin restarlas, contar durante el surtido descuadra.
const esperadoEnAnaquel = (stock: { cantidad: any; cantidad_apartada?: any }): number =>
    Math.max(0, (Number(stock.cantidad) || 0) - (Number(stock.cantidad_apartada) || 0));

// Explica en el Kardex un cambio de lote: una baja en un lote suele ser lo que sobró en OTRO lote del mismo artículo en este mismo
// conteo (se acomodó o se surtió con otro lote), y viceversa. Devuelve el texto para anexar a la nota del movimiento ('' si no aplica).
async function notaCambioDeLote(id_inventario: string, id_articulo: string, id_lote: string | null, buscarSobrantes: boolean, tx: Transaction): Promise<string> {
    if (!id_lote) return '';
    const filas = await Detalle_Inventario.findAll({
        where: { id_inventario, id_articulo, contado: true, id_lote: { [Op.ne]: id_lote } },
        attributes: ['id_lote', 'cant_contada', 'cant_sistema'], raw: true, transaction: tx,
    }) as any[];
    const netoPorLote = new Map<string, number>();
    for (const f of filas) netoPorLote.set(f.id_lote, (netoPorLote.get(f.id_lote) ?? 0) + (Number(f.cant_contada) || 0) - (Number(f.cant_sistema) || 0));
    const ids = Array.from(netoPorLote.entries()).filter(([, n]) => (buscarSobrantes ? n > 0 : n < 0)).map(([id]) => id);
    if (!ids.length) return '';
    const lotes = await LoteArticuloSucursal.findAll({ where: { id_lote_sucursal: { [Op.in]: ids } }, attributes: ['id_lote_sucursal', 'numero_lote_sucursal'], raw: true, transaction: tx }) as any[];
    const lista = ids.map(id => {
        const n = netoPorLote.get(id) as number;
        return `${String(lotes.find(l => l.id_lote_sucursal === id)?.numero_lote_sucursal ?? '').trim()} (${n > 0 ? '+' : ''}${n})`;
    }).join(', ');
    return buscarSobrantes
        ? ` — posible cambio de lote: en este conteo sobraron piezas de este artículo en el lote ${lista}`
        : ` — posible cambio de lote: en este conteo faltaron piezas de este artículo en el lote ${lista}`;
}

// Filas de stock (existencia > 0) que corresponden al filtro de un inventario: la misma consulta sirve para generar
// los renglones al crearlo y para agregarle después lo que se asignó a esa ubicación mientras se contaba.
type FiltroStock = {
    tipo: TipoInventario;
    pasillo?: string;
    tarima?: string;
    id_ubicacion_sucursal?: string;
    ids_ubicaciones?: string[];
    id_articulo?: string;
    id_articulos?: string[];
    // Por pasillo / ubicación: además de lo que hay en esas ubicaciones, incluye las demás ubicaciones (tarimas, otros pasillos)
    // donde están esos mismos artículos, para cuadrar cada artículo completo en un solo inventario
    incluir_otras_ubicaciones?: boolean;
};
async function stockDelFiltro(id_empresa_sucursal: string, filtro: FiltroStock, tx?: Transaction): Promise<any[]> {
        // Construir where para stock — solo renglones con existencia > 0: si el
        // sistema ya sabe que ahí hay 0, no tiene caso pedirle al surtidor que lo
        // confirme (si encuentra algo que el sistema no esperaba, se agrega con
        // "Agregar artículo no listado / otro lote").
        const whereStock: any = { id_empresa_sucursal, cantidad: { [Op.gt]: 0 } };
        const whereUbicacion: any = {};

        // GENERAL: todo lo que está en una ubicación (estantería o tarima). Lo que aún no tiene ubicación (mercancía que
        // va llegando sin ubicación por defecto) no se cuenta: se acomoda después.
        if (filtro.tipo === 'GENERAL') {
            whereStock.id_ubicacion_sucursal = { [Op.ne]: null };
        }
        // POR UBICAR: solo lo que está sin ubicación (mercancía recibida que aún no se acomoda)
        if (filtro.tipo === 'SIN_UBICACION') {
            whereStock.id_ubicacion_sucursal = null;
        }
        if (filtro.tipo === 'UBICACION' && filtro.ids_ubicaciones?.length) {
            whereStock.id_ubicacion_sucursal = { [Op.in]: filtro.ids_ubicaciones };
        } else if (filtro.tipo === 'UBICACION' && filtro.id_ubicacion_sucursal) {
            whereStock.id_ubicacion_sucursal = filtro.id_ubicacion_sucursal;
        }
        if (filtro.tipo === 'PASILLO' && filtro.pasillo) {
            whereUbicacion.pasillo_ub = filtro.pasillo;
        }
        if (filtro.tipo === 'TARIMA' && filtro.tarima) {
            whereUbicacion.tipo_ubicacion = 'TARIMA';
            whereUbicacion.tarima_ub = filtro.tarima;
        }
        if (filtro.tipo === 'ARTICULO') {
            const ids = filtro.id_articulos?.length ? filtro.id_articulos
                      : filtro.id_articulo        ? [filtro.id_articulo]
                      : null;
            if (ids) whereStock.id_articulo = { [Op.in]: ids };
        }
        // Por movimiento / varios lotes: los artículos se eligieron al crear y quedan guardados en el filtro
        if (filtro.tipo === 'ROTACION' || filtro.tipo === 'MULTILOTE') {
            if (!filtro.id_articulos?.length) return [];
            whereStock.id_articulo = { [Op.in]: filtro.id_articulos };
        }

        const rows = await Stock_Ubicacion_Lote.findAll({
            where: whereStock,
            include: [
                {
                    model: Ubicacion_Sucursal,
                    required: filtro.tipo === 'PASILLO' || filtro.tipo === 'TARIMA',
                    where: Object.keys(whereUbicacion).length ? whereUbicacion : undefined,
                    attributes: ['id_ubicacion_sucursal'],
                },
            ],
            attributes: ['id_articulo', 'id_ubicacion_sucursal', 'id_lote', 'cantidad'],
            transaction: tx,
        }) as any[];

    // Las demás ubicaciones (con ubicación asignada) de los artículos que ya trae el inventario
    if (filtro.incluir_otras_ubicaciones && (filtro.tipo === 'UBICACION' || filtro.tipo === 'PASILLO')) {
        const idsArt = Array.from(new Set(rows.map(r => r.id_articulo)));
        if (idsArt.length) {
            const llave = (r: any) => `${r.id_articulo}|${r.id_ubicacion_sucursal ?? ''}|${r.id_lote ?? ''}`;
            const ya = new Set(rows.map(llave));
            const otras = await Stock_Ubicacion_Lote.findAll({
                where: {
                    id_empresa_sucursal, cantidad: { [Op.gt]: 0 },
                    id_articulo: { [Op.in]: idsArt }, id_ubicacion_sucursal: { [Op.ne]: null },
                },
                attributes: ['id_articulo', 'id_ubicacion_sucursal', 'id_lote', 'cantidad'],
                transaction: tx,
            }) as any[];
            for (const r of otras) if (!ya.has(llave(r))) rows.push(r);
        }
    }
    return rows;
}

// Deshace en el stock el ajuste que un inventario hizo en un renglón y deja el renglón sin ajustar. Devuelve las piezas movidas.
//  · lo aplicado = contado menos el sistema con el que se comparó (queda guardado en cant_sistema)
//  · volverAContar: el renglón queda pendiente de contar (sin cantidad ni comentario); si no, conserva lo capturado
async function revertirDetalleAplicado(inv: any, d: any, por: string, tx: Transaction, volverAContar: boolean): Promise<number> {
    const diff = (Number(d.cant_contada) || 0) - (Number(d.cant_sistema) || 0);
    let piezas = 0;
    if (d.contado && diff !== 0) {
        const where: any = { id_empresa_sucursal: inv.id_empresa_sucursal, id_articulo: d.id_articulo, id_ubicacion_sucursal: d.id_ubicacion_sucursal ?? null };
        if (d.id_lote) where.id_lote = d.id_lote;
        const stock = await Stock_Ubicacion_Lote.findOne({ where, transaction: tx, lock: tx.LOCK.UPDATE });
        if (stock) {
            await stock.update({ cantidad: Math.max(0, Number(stock.cantidad) - diff) }, { transaction: tx });
        } else if (diff < 0 && d.id_lote) {
            // La fila ya no existe y hay que devolver piezas: se vuelve a dar de alta
            await Stock_Ubicacion_Lote.create({
                id_empresa_sucursal: inv.id_empresa_sucursal, id_articulo: d.id_articulo,
                id_ubicacion_sucursal: d.id_ubicacion_sucursal, id_lote: d.id_lote,
                cantidad: -diff, cantidad_apartada: 0,
            }, { transaction: tx });
        }
        await Movimiento_Articulo.create({
            id_empresa: inv.id_empresa_sucursal,
            id_articulo: d.id_articulo,
            tipo_movimiento: diff > 0 ? 'SALIDA_MERMA' : 'AJUSTE_ENTRADA',
            cantidad: Math.abs(diff),
            fecha: new Date(),
            id_lote: d.id_lote,
            notas: 'Reversa de inventario aplicado (regresado a conteo)',
            id_empleado: por,
        } as any, { transaction: tx });
        piezas = Math.abs(diff);
    }
    if (volverAContar) await d.update({ ajustado: false, contado: false, cant_contada: null, comentario: null }, { transaction: tx });
    else await d.update({ ajustado: false }, { transaction: tx });
    return piezas;
}

export const InventarioRepository = {

    // Artículos con existencia según lo que se han movido (salidas por venta y salidas del almacén) en los últimos `dias`:
    // los `topMas` que más piezas movieron y los `topMenos` que menos (los que no se movieron nada, primero los de más existencia).
    articulosPorMovimiento: async (id_empresa_sucursal: string, topMas: number, topMenos: number, dias: number) => {
        const filas = await dbLocal.query<any>(`
            SELECT s.id_articulo, SUM(s.cantidad)::float AS existencia, COALESCE(m.pz, 0)::float AS pz, COALESCE(m.movs, 0)::int AS movs
            FROM stock_ubicacion_lote s
            LEFT JOIN (
                SELECT id_articulo, SUM(ABS(cantidad_movimiento)) AS pz, COUNT(*) AS movs
                FROM kardex_movimientos_articulos
                WHERE id_empresa = :emp AND tipo_movimiento::text IN ('VENTA', 'SALIDA')
                  AND fecha >= NOW() - make_interval(days => CAST(:dias AS int))
                GROUP BY id_articulo
            ) m ON m.id_articulo = s.id_articulo
            WHERE s.id_empresa_sucursal = :emp AND s.cantidad > 0
            GROUP BY s.id_articulo, m.pz, m.movs
        `, { replacements: { emp: id_empresa_sucursal, dias }, type: QueryTypes.SELECT }) as any[];

        const mas = filas.filter(f => f.pz > 0).sort((a, b) => b.pz - a.pz || b.movs - a.movs).slice(0, topMas);
        const idsMas = new Set(mas.map(f => f.id_articulo));
        const menos = filas.filter(f => !idsMas.has(f.id_articulo)).sort((a, b) => a.pz - b.pz || b.existencia - a.existencia).slice(0, topMenos);
        return { mas, menos };
    },

    // Artículos con existencia en `minLotes` lotes distintos o más
    articulosMultilote: async (id_empresa_sucursal: string, minLotes: number) =>
        dbLocal.query<any>(`
            SELECT id_articulo, COUNT(DISTINCT id_lote)::int AS lotes, SUM(cantidad)::float AS existencia
            FROM stock_ubicacion_lote
            WHERE id_empresa_sucursal = :emp AND cantidad > 0 AND id_lote IS NOT NULL
            GROUP BY id_articulo
            HAVING COUNT(DISTINCT id_lote) >= :min
            ORDER BY COUNT(DISTINCT id_lote) DESC, SUM(cantidad) DESC
        `, { replacements: { emp: id_empresa_sucursal, min: minLotes }, type: QueryTypes.SELECT }) as Promise<any[]>,

    // ── Lista paginada ────────────────────────────────────────────────────────
    getLista: async (id_empresa_sucursal: string, params: {
        status?: StatusInventario;
        tipo?: TipoInventario;
        fecha_inicio?: string;
        fecha_fin?: string;
        solo_practica?: boolean;   // solo los de práctica (solo seguimiento): los que el POS puede crear y contar
    }) => {
        const where: any = { id_empresa_sucursal };
        if (params.status) where.status = params.status;
        if (params.tipo) where.tipo_inventario = params.tipo;
        if (params.fecha_inicio || params.fecha_fin) {
            where.createdAt = {};
            if (params.fecha_inicio) where.createdAt[Op.gte] = new Date(params.fecha_inicio);
            if (params.fecha_fin) {
                const fin = new Date(params.fecha_fin);
                fin.setHours(23, 59, 59, 999);
                where.createdAt[Op.lte] = fin;
            }
        }
        if (params.solo_practica) {
            const todos = await Inventario.findAll({ where, order: [['createdAt', 'DESC']] });
            return todos.filter((i) => esSoloSeguimiento(i as any)).map((i) => {
                const { filtro, ...resto } = i.toJSON() as any;
                return resto;
            });
        }
        return Inventario.findAll({
            where,
            order: [['createdAt', 'DESC']],
            attributes: { exclude: ['filtro'] },
        });
    },

    // ── Detalle completo de un inventario ─────────────────────────────────────
    getById: async (id_inventario: string) =>
        Inventario.findByPk(id_inventario, {
            include: [{
                model: Detalle_Inventario,
                include: [
                    { model: Articulo, attributes: ['id_artic', 'des_artic', 'cod_barr_artic', 'cod_int_artic'] },
                    { model: Ubicacion_Sucursal, attributes: ['id_ubicacion_sucursal', 'pasillo_ub', 'anaquel_ub', 'nivel_ub', 'posicion_ub', 'tarima_ub'] },
                    { model: LoteArticuloSucursal, attributes: ['id_lote_sucursal', 'numero_lote_sucursal', 'fecha_venci_lote_sucursal'] },
                ],
            }],
        }),

    // ── Crear encabezado ──────────────────────────────────────────────────────
    crearEncabezado: async (data: {
        id_empresa_sucursal: string;
        tipo_inventario: TipoInventario;
        filtro?: object;
        creado_por?: string;
        notas?: string;
    }, tx: Transaction) =>
        Inventario.create({
            id_empresa_sucursal: data.id_empresa_sucursal,
            tipo_inventario: data.tipo_inventario,
            status: 'BORRADOR',
            filtro: data.filtro ?? null,
            creado_por: data.creado_por ?? null,
            notas: data.notas ?? null,
        }, { transaction: tx }),

    // Agrega al inventario EN CONTEO lo que se asignó a esas ubicaciones después de crearlo (stock con existencia que
    // no tiene renglón todavía). Los renglones ya existentes no se tocan. Devuelve cuántos agregó.
    // Corre dentro de una transacción con candado por inventario: si la pantalla pide el inventario dos veces al mismo
    // tiempo, la segunda espera a la primera y ya no agrega lo mismo otra vez. También limpia renglones repetidos que
    // todavía no se cuentan ni se ajustan (queda uno por artículo + ubicación + lote).
    sincronizarNuevos: async (id_inventario: string): Promise<number> => {
        return dbLocal.transaction(async (tx) => {
            await dbLocal.query('SELECT pg_advisory_xact_lock(hashtext(:id))', { replacements: { id: id_inventario }, transaction: tx });

            const inv = await Inventario.findByPk(id_inventario, { transaction: tx });
            if (!inv || inv.status !== 'EN_CONTEO') return 0;

            // Renglones repetidos sin contar ni ajustar: se queda uno (de preferencia el que ya se contó, si lo hay)
            await dbLocal.query(`
                DELETE FROM detalle_inventario d USING (
                    SELECT id_detalle_inventario,
                           ROW_NUMBER() OVER (PARTITION BY id_articulo, id_ubicacion_sucursal, id_lote
                                              ORDER BY contado DESC, ajustado DESC, "createdAt" ASC) AS rn
                    FROM detalle_inventario WHERE id_inventario = :id
                ) x
                WHERE d.id_detalle_inventario = x.id_detalle_inventario AND x.rn > 1
                  AND d.contado = FALSE AND d.ajustado = FALSE
            `, { replacements: { id: id_inventario }, transaction: tx });

            const rows = await stockDelFiltro(inv.id_empresa_sucursal, { tipo: inv.tipo_inventario, ...((inv.filtro as any) ?? {}) }, tx);
            if (!rows.length) return 0;

            const existentes = await Detalle_Inventario.findAll({
                where: { id_inventario },
                attributes: ['id_articulo', 'id_ubicacion_sucursal', 'id_lote'],
                raw: true,
                transaction: tx,
            }) as any[];
            const clave = (a: any, u: any, l: any) => `${a}|${u ?? ''}|${l ?? ''}`;
            const vistos = new Set(existentes.map(d => clave(d.id_articulo, d.id_ubicacion_sucursal, d.id_lote)));

            const nuevos: any[] = [];
            for (const r of rows) {
                const k = clave(r.id_articulo, r.id_ubicacion_sucursal, r.id_lote);
                if (vistos.has(k)) continue;
                vistos.add(k);   // si el stock trae la misma combinación dos veces, solo un renglón
                nuevos.push({
                    id_inventario,
                    id_articulo: r.id_articulo,
                    id_ubicacion_sucursal: r.id_ubicacion_sucursal ?? null,
                    id_lote: r.id_lote ?? null,
                    cant_sistema: Number(r.cantidad) || 0,
                    cant_contada: null,
                    contado: false,
                    ajustar: true,
                    ajustado: false,
                });
            }
            if (nuevos.length) await Detalle_Inventario.bulkCreate(nuevos, { transaction: tx });
            return nuevos.length;
        });
    },

    // ── Generar renglones desde stock actual ──────────────────────────────────
    generarDetalles: async (
        id_inventario: string,
        id_empresa_sucursal: string,
        filtro: {
            tipo: TipoInventario;
            pasillo?: string;
            tarima?: string;
            id_ubicacion_sucursal?: string;
            ids_ubicaciones?: string[];
            id_articulo?: string;
            id_articulos?: string[];
            incluir_otras_ubicaciones?: boolean;
        },
        tx: Transaction,
    ) => {
        const rows = await stockDelFiltro(id_empresa_sucursal, filtro, tx);

        console.log(rows)
        if (!rows.length) return [];

        const detalles = rows.map(r => ({
            id_inventario,
            id_articulo: r.id_articulo,
            id_ubicacion_sucursal: r.id_ubicacion_sucursal ?? null,
            id_lote: r.id_lote ?? null,
            cant_sistema: Number(r.cantidad) || 0,
            cant_contada: null,
            contado: false,
            ajustar: true,
            ajustado: false,
        }));

        return Detalle_Inventario.bulkCreate(detalles, { transaction: tx });
    },

    // ── Agregar renglón manual (artículo/lote no generado automáticamente:
    //    lote distinto al esperado, o artículo que no estaba registrado aún
    //    en esta ubicación) — se marca contado de una vez con lo que se capturó.
    crearDetalleManual: async (dto: {
        id_inventario: string;
        id_empresa_sucursal: string;
        id_articulo: string;
        id_ubicacion_sucursal: string | null;
        id_lote: string | null;
        cant_contada: number;
        comentario?: string | null;
    }, tx?: Transaction) => {
        const whereStock: any = {
            id_empresa_sucursal: dto.id_empresa_sucursal,
            id_articulo: dto.id_articulo,
            id_ubicacion_sucursal: dto.id_ubicacion_sucursal,
        };
        if (dto.id_lote) whereStock.id_lote = dto.id_lote;

        const stockActual = await Stock_Ubicacion_Lote.findOne({ where: whereStock, transaction: tx });

        const detalle = await Detalle_Inventario.create({
            id_inventario: dto.id_inventario,
            id_articulo: dto.id_articulo,
            id_ubicacion_sucursal: dto.id_ubicacion_sucursal,
            id_lote: dto.id_lote,
            cant_sistema: stockActual ? esperadoEnAnaquel(stockActual) : 0,
            cant_contada: dto.cant_contada,
            contado: true,
            ajustar: true,
            ajustado: false,
            comentario: dto.comentario ?? null,
        }, { transaction: tx });

        return Detalle_Inventario.findByPk(detalle.id_detalle_inventario, {
            include: [
                { model: Articulo, attributes: ['id_artic', 'des_artic', 'cod_barr_artic', 'cod_int_artic'] },
                { model: Ubicacion_Sucursal, attributes: ['id_ubicacion_sucursal', 'pasillo_ub', 'anaquel_ub', 'nivel_ub', 'posicion_ub', 'tarima_ub'] },
                { model: LoteArticuloSucursal, attributes: ['id_lote_sucursal', 'numero_lote_sucursal', 'fecha_venci_lote_sucursal'] },
            ],
            transaction: tx,
        });
    },

    // OJO: se filtra también por id_ubicacion_sucursal — el mismo artículo+lote
    // puede existir en más de una ubicación dentro de un mismo inventario
    // (p.ej. tipo ARTICULO o GENERAL), así que sin este filtro se podía
    // encontrar/actualizar el renglón equivocado en vez de crear uno nuevo.
    buscarDetalleExistente: async (id_inventario: string, id_articulo: string, id_lote: string | null, id_ubicacion_sucursal: string | null) =>
        Detalle_Inventario.findOne({ where: { id_inventario, id_articulo, id_lote, id_ubicacion_sucursal } }),

    // Lo que el sistema espera AHORA en el anaquel (existencia menos apartada) de cada renglón con ubicación.
    // La columna "Sistema" del conteo se guarda como foto al contar, pero la existencia sigue cambiando (se saca de una
    // tarima, se surte, se factura…): al VER o APLICAR el conteo se usa este valor en vivo, para no ajustar dos veces.
    sistemaActual: async (id_empresa_sucursal: string, detalles: any[]): Promise<Map<string, number>> => {
        const mapa = new Map<string, number>();
        const conUbicacion = detalles.filter(d => d.id_ubicacion_sucursal);
        if (!conUbicacion.length) return mapa;
        const ids = Array.from(new Set(conUbicacion.map(d => d.id_articulo)));
        const stocks = await Stock_Ubicacion_Lote.findAll({
            where: { id_empresa_sucursal, id_articulo: { [Op.in]: ids } },
            attributes: ['id_articulo', 'id_ubicacion_sucursal', 'id_lote', 'cantidad', 'cantidad_apartada'],
            raw: true,
        }) as any[];
        for (const d of conUbicacion) {
            const filas = stocks.filter(s => s.id_articulo === d.id_articulo
                && s.id_ubicacion_sucursal === d.id_ubicacion_sucursal
                && (!d.id_lote || s.id_lote === d.id_lote));
            mapa.set(d.id_detalle_inventario, filas.reduce((a, s) => a + esperadoEnAnaquel(s), 0));
        }
        return mapa;
    },

    // ── Actualizar conteo de un renglón ───────────────────────────────────────
    actualizarConteo: async (id_detalle_inventario: string, data: {
        cant_contada: number;
        comentario?: string;
        ajustar?: boolean;
    }) => {
        // Se vuelve a tomar lo que el sistema espera en ESTE momento (no la foto de cuando se generó
        // el inventario), así se puede seguir surtiendo y facturando mientras se cuenta sin descuadrar.
        const cambios: any = {
            cant_contada: data.cant_contada,
            contado: true,
            comentario: data.comentario ?? null,
            ajustar: data.ajustar ?? true,
        };
        const detalle = await Detalle_Inventario.findByPk(id_detalle_inventario);
        const inv = detalle ? await Inventario.findByPk(detalle.id_inventario) : null;
        if (detalle && inv && detalle.id_ubicacion_sucursal) {
            const where: any = {
                id_empresa_sucursal: inv.id_empresa_sucursal,
                id_articulo: detalle.id_articulo,
                id_ubicacion_sucursal: detalle.id_ubicacion_sucursal,
            };
            if (detalle.id_lote) where.id_lote = detalle.id_lote;
            const stock = await Stock_Ubicacion_Lote.findOne({ where });
            cambios.cant_sistema = stock ? esperadoEnAnaquel(stock) : 0;
        }
        await Detalle_Inventario.update(cambios, { where: { id_detalle_inventario } });
        return Detalle_Inventario.findByPk(id_detalle_inventario, {
            include: [
                { model: Articulo, attributes: ['id_artic', 'des_artic', 'cod_barr_artic', 'cod_int_artic'] },
                { model: Ubicacion_Sucursal, attributes: ['id_ubicacion_sucursal', 'pasillo_ub', 'anaquel_ub', 'nivel_ub', 'posicion_ub', 'tarima_ub'] },
                { model: LoteArticuloSucursal, attributes: ['id_lote_sucursal', 'numero_lote_sucursal', 'fecha_venci_lote_sucursal'] },
            ],
        });
    },

    // ── Cambiar status ────────────────────────────────────────────────────────
    cambiarStatus: async (id_inventario: string, status: StatusInventario, extra?: Partial<Inventario>) =>
        Inventario.update(
            { status, ...extra },
            { where: { id_inventario } },
        ),

    // ── Aplicar ajustes al stock ──────────────────────────────────────────────
    // marcarInicial: si viene true, el movimiento que queda en el Kardex de
    // ajustes (movimiento_articulo) se registra con la cantidad CONTADA
    // completa y tipo 'INICIAL' (para que, si luego se limpia el historial
    // viejo del Kardex, este quede como el arranque). Si viene false, se
    // registra el ajuste normal (AJUSTE_ENTRADA/SALIDA_MERMA) solo por la
    // diferencia, como cualquier otra corrección.
    //
    // base: contra qué se compara lo contado cuando el stock cambió DESPUÉS de contar (se surtió, se vendió, se acomodó o
    // se movió mercancía): 'CONTEO' = lo que el sistema tenía al contar (la diferencia que se vio al contar) y 'AHORA' =
    // lo que tiene en este momento. Si hay renglones que cambiaron y no se indica, no se aplica nada y se devuelve la lista
    // para que se decida (error con requiere_decision).
    aplicar: async (id_inventario: string, aplicado_por: string, marcarInicial: boolean = false, base?: 'AHORA' | 'CONTEO') => {
        return dbLocal.transaction(async (tx) => {
            const inv = await Inventario.findByPk(id_inventario, { transaction: tx });
            if (!inv) throw new Error('Inventario no encontrado');
            if (esSoloSeguimiento(inv)) throw new Error('Este inventario es solo de seguimiento: no se aplica al stock.');
            if (inv.status !== 'TERMINADO') throw new Error('El inventario debe estar en status TERMINADO para aplicar');

            const detalles = await Detalle_Inventario.findAll({
                where: { id_inventario, ajustar: true, contado: true, ajustado: false },
                transaction: tx,
                lock: tx.LOCK.UPDATE,
            });

            // Lo que el sistema tiene AHORA en cada renglón con ubicación, y cuáles cambiaron desde que se contaron
            const ahoraPorDetalle = new Map<string, number>();
            for (const d of detalles) {
                if (!d.id_ubicacion_sucursal) continue;
                const w: any = { id_empresa_sucursal: inv.id_empresa_sucursal, id_articulo: d.id_articulo, id_ubicacion_sucursal: d.id_ubicacion_sucursal };
                if (d.id_lote) w.id_lote = d.id_lote;
                const filasStock = await Stock_Ubicacion_Lote.findAll({ where: w, transaction: tx });
                ahoraPorDetalle.set(d.id_detalle_inventario, filasStock.reduce((a, s) => a + esperadoEnAnaquel(s), 0));
            }
            const cambiados = detalles.filter(d => ahoraPorDetalle.has(d.id_detalle_inventario)
                && Math.abs((ahoraPorDetalle.get(d.id_detalle_inventario) as number) - Number(d.cant_sistema)) > 0.0001);

            if (cambiados.length && !base) {
                const arts = await Articulo.findAll({ where: { id_artic: { [Op.in]: Array.from(new Set(cambiados.map(d => d.id_articulo))) } }, attributes: ['id_artic', 'des_artic'], raw: true }) as any[];
                const lotesIds = Array.from(new Set(cambiados.map(d => d.id_lote).filter(Boolean))) as string[];
                const lotes = lotesIds.length
                    ? await LoteArticuloSucursal.findAll({ where: { id_lote_sucursal: { [Op.in]: lotesIds } }, attributes: ['id_lote_sucursal', 'numero_lote_sucursal'], raw: true }) as any[]
                    : [];
                const ubicIds = Array.from(new Set(cambiados.map(d => d.id_ubicacion_sucursal).filter(Boolean))) as string[];
                const ubics = ubicIds.length
                    ? await Ubicacion_Sucursal.findAll({ where: { id_ubicacion_sucursal: { [Op.in]: ubicIds } }, attributes: ['id_ubicacion_sucursal', 'pasillo_ub', 'anaquel_ub', 'nivel_ub', 'posicion_ub', 'tarima_ub'], raw: true }) as any[]
                    : [];
                const etiquetaUbic = (u: any) => !u ? '' : (u.tarima_ub ? `Tarima ${String(u.tarima_ub).trim()}`
                    : [u.pasillo_ub, u.anaquel_ub, u.nivel_ub, u.posicion_ub].map((p: any) => (p == null ? '' : String(p).trim())).filter(Boolean).join('-'));
                const err: any = new Error('Hay renglones cuyo stock cambió desde que se contaron.');
                err.requiere_decision = true;
                err.cambiados = cambiados.map(d => ({
                    articulo: String(arts.find(a => a.id_artic === d.id_articulo)?.des_artic ?? '').trim(),
                    lote: String(lotes.find(l => l.id_lote_sucursal === d.id_lote)?.numero_lote_sucursal ?? '').trim(),
                    ubicacion: etiquetaUbic(ubics.find(u => u.id_ubicacion_sucursal === d.id_ubicacion_sucursal)),
                    contado: Number(d.cant_contada),
                    sistema_al_contar: Number(d.cant_sistema),
                    sistema_ahora: ahoraPorDetalle.get(d.id_detalle_inventario) as number,
                }));
                throw err;
            }

            for (const d of detalles) {
                // Ajustar la fila de stock correspondiente (misma ubicacion + lote)
                const where: any = { id_empresa_sucursal: inv.id_empresa_sucursal, id_articulo: d.id_articulo };
                // Renglón "sin ubicación": se ajusta SOLO la fila sin ubicación, nunca otra del mismo artículo
                where.id_ubicacion_sucursal = d.id_ubicacion_sucursal ?? null;
                if (d.id_lote) where.id_lote = d.id_lote;

                // Contra qué se compara lo contado: lo que había al contar ('CONTEO') o lo que hay ahora ('AHORA').
                // Si el stock no cambió desde que se contó, son lo mismo.
                let sistema = Number(d.cant_sistema);
                if (base !== 'CONTEO' && ahoraPorDetalle.has(d.id_detalle_inventario)) {
                    sistema = ahoraPorDetalle.get(d.id_detalle_inventario) as number;
                }
                const diferencia = Number(d.cant_contada) - sistema;
                if (diferencia === 0 && !marcarInicial) { await d.update({ ajustado: true, cant_sistema: sistema }, { transaction: tx }); continue; }

                if (diferencia !== 0) {
                    const stock = await Stock_Ubicacion_Lote.findOne({ where, transaction: tx, lock: tx.LOCK.UPDATE });
                    if (stock) {
                        const nuevaCant = Math.max(0, Number(stock.cantidad) + diferencia);
                        await stock.update({ cantidad: nuevaCant }, { transaction: tx });
                    } else if (diferencia > 0 && d.id_lote) {
                        // Renglón nuevo (artículo/lote que no existía en esta ubicación): se da de alta.
                        await Stock_Ubicacion_Lote.create({
                            id_empresa_sucursal: inv.id_empresa_sucursal,
                            id_articulo: d.id_articulo,
                            id_ubicacion_sucursal: d.id_ubicacion_sucursal,
                            id_lote: d.id_lote,
                            cantidad: diferencia,
                            cantidad_apartada: 0,
                        }, { transaction: tx });
                    }
                }

                // Dejar rastro en el Kardex de ajustes (movimiento_articulo).
                if (marcarInicial) {
                    if (Number(d.cant_contada) > 0) {
                        await Movimiento_Articulo.create({
                            id_empresa: inv.id_empresa_sucursal,
                            id_articulo: d.id_articulo,
                            tipo_movimiento: 'INICIAL',
                            cantidad: Number(d.cant_contada),
                            fecha: new Date(),
                            id_lote: d.id_lote,
                            notas: 'Arranque de Kardex por conteo de inventario',
                            id_empleado: aplicado_por,
                        } as any, { transaction: tx });
                    }
                } else if (diferencia !== 0) {
                    const aclaracion = await notaCambioDeLote(id_inventario, d.id_articulo, d.id_lote, diferencia < 0, tx);
                    await Movimiento_Articulo.create({
                        id_empresa: inv.id_empresa_sucursal,
                        id_articulo: d.id_articulo,
                        tipo_movimiento: diferencia > 0 ? 'AJUSTE_ENTRADA' : 'SALIDA_MERMA',
                        cantidad: Math.abs(diferencia),
                        fecha: new Date(),
                        id_lote: d.id_lote,
                        notas: `Ajuste por conteo de inventario${aclaracion}`,
                        id_empleado: aplicado_por,
                    } as any, { transaction: tx });
                }

                await d.update({ ajustado: true, cant_sistema: sistema }, { transaction: tx });
            }

            await inv.update({
                status: 'APLICADO',
                fecha_aplicacion: new Date(),
                aplicado_por,
            }, { transaction: tx });

            return inv;
        });
    },

    // Regresa un inventario APLICADO a EN_CONTEO: deshace en el stock el ajuste de cada renglón (lo que se sumó se resta y lo que se
    // restó se suma, con su movimiento de reversa en el Kardex de ajustes) y deja los renglones sin ajustar para corregirlos y volver
    // a aplicar. Los renglones que se dieron de baja SIN CONTAR vuelven a quedar pendientes de contar. No toca lo que se vendió o
    // movió después de aplicar, ni las ubicaciones default que el aplicar haya asignado.
    revertirAplicacion: async (id_inventario: string, por: string) => {
        return dbLocal.transaction(async (tx) => {
            const inv = await Inventario.findByPk(id_inventario, { transaction: tx, lock: tx.LOCK.UPDATE });
            if (!inv) throw new Error('Inventario no encontrado');
            if (inv.status !== 'APLICADO') throw new Error('Solo se puede regresar a conteo un inventario que ya se aplicó.');

            const detalles = await Detalle_Inventario.findAll({
                where: { id_inventario, ajustado: true }, transaction: tx, lock: tx.LOCK.UPDATE,
            });
            let piezas = 0;
            for (const d of detalles) piezas += await revertirDetalleAplicado(inv, d, por, tx, String(d.comentario ?? '').startsWith('Dado de baja'));

            await inv.update({ status: 'EN_CONTEO', fecha_aplicacion: null, aplicado_por: null }, { transaction: tx });
            return { renglones: detalles.length, piezas };
        });
    },

    // Corrige SOLO algunos renglones de un inventario APLICADO: a cada uno le devuelve al stock lo que el inventario le ajustó y lo deja
    // pendiente de contar. Los demás renglones siguen aplicados. El inventario vuelve a EN_CONTEO para contar esos renglones y, al
    // terminar y aplicar de nuevo, solo se ajustan los corregidos.
    revertirRenglones: async (id_inventario: string, ids: string[], por: string) => {
        if (!ids.length) throw new Error('Elige al menos un renglón.');
        return dbLocal.transaction(async (tx) => {
            const inv = await Inventario.findByPk(id_inventario, { transaction: tx, lock: tx.LOCK.UPDATE });
            if (!inv) throw new Error('Inventario no encontrado');
            if (inv.status !== 'APLICADO') throw new Error('Solo se pueden corregir renglones de un inventario que ya se aplicó.');

            const detalles = await Detalle_Inventario.findAll({
                where: { id_inventario, ajustado: true, id_detalle_inventario: { [Op.in]: ids } }, transaction: tx, lock: tx.LOCK.UPDATE,
            });
            if (!detalles.length) throw new Error('Esos renglones no están ajustados en este inventario.');

            let piezas = 0;
            for (const d of detalles) piezas += await revertirDetalleAplicado(inv, d, por, tx, true);

            await inv.update({ status: 'EN_CONTEO', fecha_aplicacion: null, aplicado_por: null }, { transaction: tx });
            return { renglones: detalles.length, piezas };
        });
    },

    // Da de baja (deja en 0) los renglones que quedaron SIN CONTAR y siguen vivos en el sistema: por cada uno baja lo que
    // el sistema espera en el anaquel (existencia menos apartada) y deja una SALIDA_MERMA en el Kardex de ajustes.
    // Solo toca los renglones con ubicación y lote concretos, los que no estén ya ajustados y, si se mandan, los de `ids`.
    // Sirve con el inventario TERMINADO o ya APLICADO (en TERMINADO el aplicar normal los ignora porque no se contaron).
    darDeBajaSinContar: async (id_inventario: string, aplicado_por: string, ids?: string[]) => {
        return dbLocal.transaction(async (tx) => {
            const inv = await Inventario.findByPk(id_inventario, { transaction: tx });
            if (!inv) throw new Error('Inventario no encontrado');
            if (esSoloSeguimiento(inv)) throw new Error('Este inventario es solo de seguimiento: no se aplica al stock.');
            if (!['TERMINADO', 'APLICADO'].includes(inv.status)) {
                throw new Error('Solo se puede dar de baja con el inventario TERMINADO o APLICADO');
            }

            const where: any = { id_inventario, contado: false, ajustado: false };
            if (ids && ids.length) where.id_detalle_inventario = { [Op.in]: ids };
            const detalles = await Detalle_Inventario.findAll({ where, transaction: tx, lock: tx.LOCK.UPDATE });

            let renglones = 0;
            let piezas = 0;
            let omitidos = 0;

            for (const d of detalles) {
                if (!d.id_ubicacion_sucursal || !d.id_lote) { omitidos++; continue; }

                const stock = await Stock_Ubicacion_Lote.findOne({
                    where: {
                        id_empresa_sucursal: inv.id_empresa_sucursal,
                        id_articulo: d.id_articulo,
                        id_ubicacion_sucursal: d.id_ubicacion_sucursal,
                        id_lote: d.id_lote,
                    },
                    transaction: tx,
                    lock: tx.LOCK.UPDATE,
                });
                const esperado = stock ? esperadoEnAnaquel(stock) : 0;

                if (stock && esperado > 0) {
                    await stock.update({ cantidad: Math.max(0, Number(stock.cantidad) - esperado) }, { transaction: tx });
                    const aclaracion = await notaCambioDeLote(id_inventario, d.id_articulo, d.id_lote, true, tx);
                    await Movimiento_Articulo.create({
                        id_empresa: inv.id_empresa_sucursal,
                        id_articulo: d.id_articulo,
                        tipo_movimiento: 'SALIDA_MERMA',
                        cantidad: esperado,
                        fecha: new Date(),
                        id_lote: d.id_lote,
                        notas: `Baja por conteo de inventario (renglón sin contar)${aclaracion}`,
                        id_empleado: aplicado_por,
                    } as any, { transaction: tx });
                    piezas += esperado;
                }

                await d.update({
                    contado: true,
                    cant_contada: 0,
                    cant_sistema: esperado,
                    ajustar: true,
                    ajustado: true,
                    comentario: d.comentario ?? 'Dado de baja: no se encontró al contar',
                }, { transaction: tx });
                renglones++;
            }

            return { renglones, piezas, omitidos };
        });
    },
};
