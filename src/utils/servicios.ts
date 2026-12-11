// Servicios de la farmacia (consulta médica, aplicación de inyección, toma de presión…): se venden pero NO tienen lotes, existencia
// ni kardex. Hoy se reconocen por el genérico "Servicios", que es como ya están capturados en el catálogo.
// Si algún día se agrega una casilla "es servicio" en el artículo, solo hay que cambiar estas dos definiciones.
import { QueryTypes, Transaction } from 'sequelize';
import { dbLocal } from '../config/db';

/** Condición SQL: el artículo (con ese alias de tabla) es un servicio */
export const sqlEsServicio = (alias = 'a') => `TRIM(COALESCE(${alias}.des_gener_artic, '')) ILIKE 'servicios'`;

/** ¿Este artículo (registro del modelo) es un servicio? */
export const esServicioArticulo = (a: { des_gener_artic?: string | null } | null | undefined): boolean =>
    String(a?.des_gener_artic ?? '').trim().toLowerCase() === 'servicios';

/** De una lista de ids de artículo, cuáles son servicios */
export async function idsDeServicios(ids: string[], t?: Transaction): Promise<Set<string>> {
    const unicos = [...new Set(ids.filter(Boolean))];
    if (!unicos.length) return new Set();
    const filas = await dbLocal.query<{ id_artic: string }>(
        `SELECT a.id_artic FROM articulo a WHERE a.id_artic IN (:ids) AND ${sqlEsServicio('a')}`,
        { type: QueryTypes.SELECT, replacements: { ids: unicos }, transaction: t },
    );
    return new Set(filas.map(f => String(f.id_artic)));
}
