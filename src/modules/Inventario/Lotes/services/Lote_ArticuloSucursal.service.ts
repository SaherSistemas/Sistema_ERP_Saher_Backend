import { ordenarLotes } from '../../../../utils/ordenLotes';
import {
  ILotesArticuloSucursal,
  ICreaterOrUdateLotesArticuloSucursal
} from '../../../../interface/LotesYCaducidad/Lote_ArticuloSucursal.interface';
import { fn, col, Op, QueryTypes } from 'sequelize';
import { dbLocal } from '../../../../config/db';
import { LotesArticuloSucursalRepository } from '../repository/Lote_ArticuloSucursal.repository';
import Stock_Ubicacion_Lote from '../../Stock/model/Stock_Ubicacion_Lote';

export const LotesArticuloSucursalService = {
  getAll: async (): Promise<ILotesArticuloSucursal[]> => {
    return await LotesArticuloSucursalRepository.getAll();
  },
  getExistencia: async (id_artic: string, id_sucursal: string) => {
    return await LotesArticuloSucursalRepository.getExistencia(id_artic, id_sucursal);
  },
  getById: async (id: string): Promise<ILotesArticuloSucursal> => {
    const loteartic = await LotesArticuloSucursalRepository.getById(id);
    if (!loteartic) throw new Error('Lote Articulo Sucursal no enocontrado');
    return loteartic;
  },
  getLotesPorCodigoBarra: async (id_empresa: string, cod_barr_artic: string) => {
    return await LotesArticuloSucursalRepository.getLotesPorCodigoBarra(id_empresa, cod_barr_artic);
  },


  getAllByEmpresaArticulo: async (
    id_empre: string,
    id_artic: string,
    opts?: {
      conStock?: boolean;
      estado?: string;
      noVencidos?: boolean;
      ordenar?: 'fefo' | 'fifo' | 'recientes';
    }
  ) => {
    if (!id_empre || !id_artic) {
      throw new Error('Faltan id_empre o id_artic');
    }

    const where: any = { id_empre, id_artic };

    if (opts?.estado) {
      where.estado_lote_sucursal = opts.estado;
    }
    if (opts?.conStock) {
      where.cantidad_entrada_lote = { [Op.gt]: 0 };
    }
    if (opts?.noVencidos) {
      where.fecha_venci_lote_sucursal = { [Op.gte]: new Date() };
    }

    let order: any[] = [['fecha_venci_lote_sucursal', 'ASC']];
    if (opts?.ordenar === 'fifo') order = [['createdAt', 'ASC']];
    if (opts?.ordenar === 'recientes') order = [['createdAt', 'DESC']];

    const lotesBase = await LotesArticuloSucursalRepository.listByEmpresaArticulo(id_empre, id_artic, {
      where,
      order
    });
    // Por default (sin pedir fifo / recientes) se ordena con la regla compartida: caducidad → número de lote → entrada
    const lotes = opts?.ordenar
      ? lotesBase
      : ordenarLotes(lotesBase, l => ({
        numero: l.numero_lote_sucursal,
        caducidad: l.fecha_venci_lote_sucursal as any,
        entrada: (l as any).createdAt,
      }));

    if (!lotes.length) return [];

    // Suma el stock real de stock_ubicacion_lote por lote
    const loteIds = lotes.map(l => l.id_lote_sucursal);
    const stockRows = await Stock_Ubicacion_Lote.findAll({
      where: { id_lote: loteIds, id_empresa_sucursal: id_empre },
      attributes: ['id_lote', [fn('SUM', col('cantidad')), 'cantidad_total'], [fn('SUM', fn('COALESCE', col('cantidad_apartada'), 0)), 'apartada_total']],
      group: ['id_lote'],
      raw: true,
    }) as any[];

    const stockMap = new Map<string, { total: number; apartada: number }>(
      stockRows.map(s => [s.id_lote, { total: Number(s.cantidad_total ?? 0), apartada: Number(s.apartada_total ?? 0) }])
    );

    const resultado = lotes.map(l => {
      const json = l.toJSON() as any;
      const st = stockMap.get(l.id_lote_sucursal) ?? { total: 0, apartada: 0 };
      json.cantidad_apartada = st.apartada;
      // Con conStock (lo pide el punto de venta) la cantidad que se muestra y valida es la VENDIBLE: stock real menos lo apartado
      // para pedidos. Sin conStock queda el stock físico del lote.
      json.cantidad_lote_sucursal = opts?.conStock ? Math.max(0, st.total - st.apartada) : st.total;
      return json;
    });

    // conStock = "solo lotes con existencia": antes se filtraba por lo que ENTRÓ al lote (cantidad_entrada_lote), así que
    // salían lotes ya agotados con "0 pza". Ahora se descartan los que no tienen nada vendible.
    return opts?.conStock ? resultado.filter(l => Number(l.cantidad_lote_sucursal) > 0) : resultado;
  },
  // Existencia que SE PUEDE VENDER hoy: stock real por ubicación menos lo apartado para pedidos, solo de lotes no vencidos.
  // Antes sumaba cantidad_entrada_lote (lo que ENTRÓ al lote, no lo que queda): un lote que entró con 15 y tiene 8 dejaba vender 15.
  getExistenciaTotal: async (id_empre: string, id_artic: string): Promise<number> => {
    const [r] = await dbLocal.query<{ total: string }>(`
      SELECT COALESCE(SUM(GREATEST(s.cantidad - COALESCE(s.cantidad_apartada, 0), 0)), 0) AS total
      FROM stock_ubicacion_lote s
      JOIN lote_articulo_sucursal l ON l.id_lote_sucursal = s.id_lote
      WHERE s.id_empresa_sucursal = :id_empre AND s.id_articulo = :id_artic AND s.cantidad > 0
        AND (l.fecha_venci_lote_sucursal IS NULL OR l.fecha_venci_lote_sucursal >= CURRENT_DATE)
    `, { type: QueryTypes.SELECT, replacements: { id_empre, id_artic } });
    return Number(r?.total ?? 0);
  },

  /** Suma existencias no vencidas y con stock de un artículo en varias empresas */
  getExistenciaTotalPorEmpresas: async (id_artic: string, ids_empresas: string[]): Promise<number> => {
    const resultados = await Promise.all(
      ids_empresas.map(id_empre =>
        LotesArticuloSucursalService.getExistenciaTotal(id_empre, id_artic).catch(() => 0)
      )
    );
    return resultados.reduce((acc, n) => acc + n, 0);
  },


  getResumen: async (filters: {
    nombre: string;
    id_sucursal: string;
    grupoPrecio: string;
    page: number;
    limit: number;
  }) => {
    return await LotesArticuloSucursalRepository.getResumen(filters);
  },
  /*
    getResumenPromocion: async (filters: {
      id_cliente: string;
      id_sucursal: string;
      grupoPrecio: string;
      page: number;
      limit: number;
    }) => {
      return //await LotesArticuloSucursalRepository.getResumenPromocionados(filters);
    },*/
  create: async (data: ICreaterOrUdateLotesArticuloSucursal) => {
    return LotesArticuloSucursalRepository.create(data);
  },

  getHistorialEntradas: async (id_artic: string, id_empresa?: string) => {
    return LotesArticuloSucursalRepository.getHistorialEntradas(id_artic, id_empresa);
  },
};
