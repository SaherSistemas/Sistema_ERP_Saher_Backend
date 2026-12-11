import { ICreateOrUpdateArticulo } from "../interface/Articulo.interface";
import { ArticuloRepository } from "../repositories/Articulo.repository";
export const ArticuloService = {
  getAllPaginado: async (
    page: number = 1,
    limit: number,
    query: string = "",
    id_empresa_sucursal?: string
  ) => {
    return await ArticuloRepository.getAllPag(page, limit, query, id_empresa_sucursal);
  },
  getBycodBarroNombre: async (query: string) => {
    return await ArticuloRepository.getBycodBarroNombre(query);
  },
  buscarConExistencia: async (query: string, id_empresa: string) => {
    return await ArticuloRepository.buscarConExistencia(query, id_empresa);
  },
  getByCodigoBarras: async (cod_barr_artic: string) => {
    return await ArticuloRepository.getByCodigoBarras(cod_barr_artic);
  },
  getAllParaVenta: async (
    id_empresa: string,
    cantidad: number,
    cod_barr_artic: string
  ) => {
    return await ArticuloRepository.getAllParaVenta(
      id_empresa,
      cantidad,
      cod_barr_artic
    );
  },

  getAllPagProductosParaCompra: async (page: number = 1, limit: number, id_empresasucursal: string, q: string = '', id_proveedor?: string, diasInventario?: number, soloVigiladas = false) => {
    return await ArticuloRepository.getAllPagProductosParaCompra(page, limit, id_empresasucursal, q, id_proveedor, diasInventario, soloVigiladas);
  },
  getAllArticulosNegadosParaCompra: async (
    id_empresa_sucursal: string,
    page: number = 1,
    limit: number,
    soloSinComprar = false
  ) => {
    return await ArticuloRepository.getArticulosNegadosParaCompra(
      id_empresa_sucursal,
      page,
      limit,
      soloSinComprar
    );
  },
  obtenerPaginaDeArticulo: async (id_artic: string, limit: number) => {
    const codigos = await ArticuloRepository.getAll(); // retorna [{ id_artic: '...' }, ...]
    const ids = codigos.map((art) => art.id_artic);
    const index = ids.findIndex((codigo) => codigo === id_artic);
    if (index === -1) {
      throw new Error("Artículo no encontrado");
    }
    const pagina = Math.floor(index / limit) + 1;

    return pagina;
  },
  getByID: async (id: string) => {
    return await ArticuloRepository.getByIDFlexible(id);
  },

  createArticulo: async (data: ICreateOrUpdateArticulo) => {
    return await ArticuloRepository.createArticulo(data);
  },

  updateByID: async (id_articulo: string, data: ICreateOrUpdateArticulo) => {
    return await ArticuloRepository.updateArticulo(id_articulo, data);
  },
};
