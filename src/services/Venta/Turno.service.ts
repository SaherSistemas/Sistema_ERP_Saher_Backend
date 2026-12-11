import { QueryTypes } from "sequelize";
import { dbLocal } from "../../config/db";

// Turnos de consulta: número consecutivo por sucursal y por día (empieza en 1 cada día).
// Se usa SQL directo (sin modelo) para no depender de nada más que de la tabla turno_consulta.

const ZONA = "America/Mazatlan"; // el "día" del turno es el día local de la sucursal

export interface TurnoCreado {
  id_turno: string;
  numero: number;
  fecha: string;
  hora: string;
  nombre_paciente: string | null;
  servicio: string | null;
  sucursal: string | null;
  reimpresion: boolean;
}

export const TurnoService = {
  /**
   * Saca el siguiente turno del día. Si la venta ya tiene turno, regresa ese mismo (reimpresión) en vez de gastar otro número.
   */
  crear: async (p: {
    id_empre: string;
    id_venta?: string | null;
    id_paciente?: string | null;
    nombre_paciente?: string | null;
    servicio?: string | null;
  }): Promise<TurnoCreado> => {
    if (!p.id_empre) {
      const e: any = new Error("Falta la sucursal.");
      e.status = 400;
      throw e;
    }
    const nombre = (p.nombre_paciente ?? "").trim().slice(0, 200) || null;
    const servicio = (p.servicio ?? "").trim().slice(0, 120) || null;

    const t = await dbLocal.transaction();
    try {
      const [sucursal] = await dbLocal.query<{ nom_empre: string }>(
        `SELECT nom_empre FROM empresa_sucursal WHERE id_empre = :id`,
        { type: QueryTypes.SELECT, replacements: { id: p.id_empre }, transaction: t }
      );

      if (p.id_venta) {
        const [existente] = await dbLocal.query<any>(
          `SELECT id_turno, numero, fecha::text AS fecha, to_char("createdAt" AT TIME ZONE :zona, 'HH24:MI') AS hora, nombre_paciente, servicio
           FROM turno_consulta WHERE id_venta = :id_venta ORDER BY "createdAt" LIMIT 1`,
          { type: QueryTypes.SELECT, replacements: { id_venta: p.id_venta, zona: ZONA }, transaction: t }
        );
        if (existente) {
          await t.commit();
          return { ...existente, sucursal: sucursal?.nom_empre ?? null, reimpresion: true };
        }
      }

      // Un candado por sucursal y día evita que dos cajas saquen el mismo número a la vez
      const [dia] = await dbLocal.query<{ fecha: string }>(
        `SELECT (now() AT TIME ZONE :zona)::date::text AS fecha`,
        { type: QueryTypes.SELECT, replacements: { zona: ZONA }, transaction: t }
      );
      await dbLocal.query(`SELECT pg_advisory_xact_lock(hashtext(:clave))`, {
        type: QueryTypes.SELECT,
        replacements: { clave: `turno:${p.id_empre}:${dia.fecha}` },
        transaction: t,
      });

      const [sig] = await dbLocal.query<{ numero: number }>(
        `SELECT COALESCE(MAX(numero), 0) + 1 AS numero FROM turno_consulta WHERE id_empre = :id AND fecha = :fecha::date`,
        { type: QueryTypes.SELECT, replacements: { id: p.id_empre, fecha: dia.fecha }, transaction: t }
      );

      const [nuevo] = await dbLocal.query<any>(
        `INSERT INTO turno_consulta (id_empre, fecha, numero, id_venta, id_paciente, nombre_paciente, servicio)
         VALUES (:id_empre, :fecha::date, :numero, :id_venta, :id_paciente, :nombre, :servicio)
         RETURNING id_turno, numero, fecha::text AS fecha,
                   to_char("createdAt" AT TIME ZONE :zona, 'HH24:MI') AS hora, nombre_paciente, servicio`,
        {
          type: QueryTypes.SELECT,
          replacements: {
            id_empre: p.id_empre,
            fecha: dia.fecha,
            numero: Number(sig.numero),
            id_venta: p.id_venta ?? null,
            id_paciente: p.id_paciente ?? null,
            nombre,
            servicio,
            zona: ZONA,
          },
          transaction: t,
        }
      );

      await t.commit();
      return { ...nuevo, sucursal: sucursal?.nom_empre ?? null, reimpresion: false };
    } catch (e) {
      await t.rollback();
      throw e;
    }
  },
};
