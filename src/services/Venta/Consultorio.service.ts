import { QueryTypes } from "sequelize";
import { dbLocal } from "../../config/db";
import { sqlEsServicio } from "../../utils/servicios";

// Consultorio: cola de turnos del día, consulta del doctor (signos vitales, diagnóstico, receta) e historial del paciente.
// SQL directo (sin modelos). Tablas: turno_consulta, consulta_medica, doctor_perfil, paciente.
//
// Estados del turno: ESPERA → EN_CONSULTA → ATENDIDO  ·  ESPERA → AUSENTE (no se presentó)

const ZONA = "America/Mazatlan";

const err = (status: number, message: string) => Object.assign(new Error(message), { status });

export interface QuienAtiende {
  id_user: string;
  nombre: string;
}

const texto = (v: unknown, max: number): string | null => {
  const t = String(v ?? "").trim();
  return t ? t.slice(0, max) : null;
};

/** Número opcional dentro de un rango; fuera de rango o vacío = null */
const numero = (v: unknown, min: number, max: number, decimales = 1): number | null => {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  const f = 10 ** decimales;
  return Math.round(n * f) / f;
};

export interface ItemReceta {
  medicamento: string;
  dosis: string | null;
  indicaciones: string | null;
}

const limpiarReceta = (v: unknown): ItemReceta[] => {
  if (!Array.isArray(v)) return [];
  return v
    .slice(0, 30)
    .map((i: any) => ({
      medicamento: texto(i?.medicamento, 200) ?? "",
      dosis: texto(i?.dosis, 200),
      indicaciones: texto(i?.indicaciones, 400),
    }))
    .filter((i) => i.medicamento);
};

const SQL_FECHA_HOY = `(now() AT TIME ZONE '${ZONA}')::date`;

export const ConsultorioService = {
  /** Turnos de hoy de la sucursal: primero el que está en consulta, luego los que esperan por orden de llegada. */
  cola: async (id_empre: string) => {
    if (!id_empre) throw err(400, "Falta la sucursal.");
    const turnos = await dbLocal.query<any>(
      `SELECT t.id_turno, t.numero, t.status, t.nombre_paciente, t.servicio, t.id_paciente, t.id_venta,
              t.id_doctor, t.doctor_nombre,
              to_char(t."createdAt" AT TIME ZONE '${ZONA}', 'HH24:MI') AS hora_llegada,
              to_char(t.inicio_consulta AT TIME ZONE '${ZONA}', 'HH24:MI') AS hora_inicio,
              to_char(t.fin_consulta AT TIME ZONE '${ZONA}', 'HH24:MI') AS hora_fin,
              p.telefono, p.fecha_nacimiento::text AS fecha_nacimiento,
              CASE WHEN p.fecha_nacimiento IS NULL THEN NULL
                   ELSE date_part('year', age(${SQL_FECHA_HOY}, p.fecha_nacimiento))::int END AS edad
       FROM turno_consulta t
       LEFT JOIN paciente p ON p.id_paciente = t.id_paciente
       WHERE t.id_empre = :id_empre AND t.fecha = ${SQL_FECHA_HOY}
       ORDER BY CASE t.status WHEN 'EN_CONSULTA' THEN 0 WHEN 'ESPERA' THEN 1 WHEN 'ATENDIDO' THEN 2 ELSE 3 END, t.numero`,
      { type: QueryTypes.SELECT, replacements: { id_empre } }
    );
    return turnos;
  },

  /** El doctor toma el turno. Si ya lo tenía, retoma. Un doctor atiende un paciente a la vez. */
  iniciar: async (id_turno: string, doc: QuienAtiende) => {
    const t = await dbLocal.transaction();
    try {
      const [turno] = await dbLocal.query<any>(
        `SELECT id_turno, id_empre, id_paciente, numero, status, id_doctor FROM turno_consulta WHERE id_turno = :id FOR UPDATE`,
        { type: QueryTypes.SELECT, replacements: { id: id_turno }, transaction: t }
      );
      if (!turno) throw err(404, "Turno no encontrado.");

      if (turno.status === "EN_CONSULTA" && turno.id_doctor && turno.id_doctor !== doc.id_user) {
        throw err(409, "Otro doctor ya está atendiendo este turno.");
      }
      if (turno.status === "ATENDIDO") throw err(409, "Este turno ya fue atendido.");
      if (turno.status === "AUSENTE") throw err(409, "Este turno está marcado como no presentado. Regrésalo a espera primero.");

      if (turno.status === "ESPERA") {
        const [otro] = await dbLocal.query<any>(
          `SELECT numero FROM turno_consulta
           WHERE id_doctor = :doc AND status = 'EN_CONSULTA' AND id_turno <> :id LIMIT 1`,
          { type: QueryTypes.SELECT, replacements: { doc: doc.id_user, id: id_turno }, transaction: t }
        );
        if (otro) throw err(409, `Termina primero la consulta del turno ${otro.numero}.`);

        await dbLocal.query(
          `UPDATE turno_consulta
           SET status = 'EN_CONSULTA', id_doctor = :doc, doctor_nombre = :nombre, inicio_consulta = now(), "updatedAt" = now()
           WHERE id_turno = :id`,
          { replacements: { doc: doc.id_user, nombre: doc.nombre.slice(0, 150), id: id_turno }, transaction: t }
        );
      }

      await dbLocal.query(
        `INSERT INTO consulta_medica (id_turno, id_paciente, id_empre, id_doctor, doctor_nombre)
         VALUES (:id, :pac, :emp, :doc, :nombre)
         ON CONFLICT (id_turno) DO NOTHING`,
        {
          replacements: { id: id_turno, pac: turno.id_paciente, emp: turno.id_empre, doc: doc.id_user, nombre: doc.nombre.slice(0, 150) },
          transaction: t,
        }
      );

      await t.commit();
      return ConsultorioService.detalle(id_turno);
    } catch (e) {
      await t.rollback();
      throw e;
    }
  },

  /** El doctor suelta el turno (regresa a espera) sin atenderlo. Lo capturado queda guardado. */
  liberar: async (id_turno: string, doc: QuienAtiende) => {
    const [r] = await dbLocal.query<any>(
      `UPDATE turno_consulta
       SET status = 'ESPERA', id_doctor = NULL, doctor_nombre = NULL, inicio_consulta = NULL, "updatedAt" = now()
       WHERE id_turno = :id AND status = 'EN_CONSULTA' AND id_doctor = :doc
       RETURNING id_turno`,
      { type: QueryTypes.SELECT, replacements: { id: id_turno, doc: doc.id_user } }
    );
    if (!r) throw err(409, "Solo puedes soltar un turno que tú estés atendiendo.");
    return { ok: true };
  },

  /** No se presentó (desde espera). Con `volver` regresa a espera. */
  marcarAusente: async (id_turno: string, volver = false) => {
    const [r] = await dbLocal.query<any>(
      volver
        ? `UPDATE turno_consulta SET status = 'ESPERA', "updatedAt" = now() WHERE id_turno = :id AND status = 'AUSENTE' RETURNING id_turno`
        : `UPDATE turno_consulta SET status = 'AUSENTE', "updatedAt" = now() WHERE id_turno = :id AND status = 'ESPERA' RETURNING id_turno`,
      { type: QueryTypes.SELECT, replacements: { id: id_turno } }
    );
    if (!r) throw err(409, volver ? "El turno no estaba marcado como no presentado." : "Solo se puede marcar a quien está en espera.");
    return { ok: true };
  },

  /** Turno + paciente + lo capturado de la consulta. */
  detalle: async (id_turno: string) => {
    const [d] = await dbLocal.query<any>(
      `SELECT t.id_turno, t.id_empre, t.numero, t.status, t.nombre_paciente, t.servicio, t.id_paciente, t.id_doctor, t.doctor_nombre,
              to_char(t.inicio_consulta AT TIME ZONE '${ZONA}', 'HH24:MI') AS hora_inicio,
              to_char(t."createdAt" AT TIME ZONE '${ZONA}', 'HH24:MI') AS hora_llegada,
              p.nombre, p.apellido_pat, p.apellido_mat, p.telefono, p.fecha_nacimiento::text AS fecha_nacimiento,
              CASE WHEN p.fecha_nacimiento IS NULL THEN NULL
                   ELSE date_part('year', age(${SQL_FECHA_HOY}, p.fecha_nacimiento))::int END AS edad,
              c.peso, c.talla, c.temperatura, c.presion_sistolica, c.presion_diastolica, c.frecuencia_cardiaca,
              c.saturacion, c.glucosa, c.motivo, c.diagnostico, c.notas, c.receta, c.indicaciones_generales, c.finalizada,
              e.nom_empre AS sucursal
       FROM turno_consulta t
       LEFT JOIN paciente p ON p.id_paciente = t.id_paciente
       LEFT JOIN consulta_medica c ON c.id_turno = t.id_turno
       LEFT JOIN empresa_sucursal e ON e.id_empre = t.id_empre
       WHERE t.id_turno = :id`,
      { type: QueryTypes.SELECT, replacements: { id: id_turno } }
    );
    if (!d) throw err(404, "Turno no encontrado.");
    return { ...d, receta: Array.isArray(d.receta) ? d.receta : [] };
  },

  /** Guarda lo capturado (borrador) o, con `finalizar`, cierra la consulta y el turno pasa a ATENDIDO. */
  guardar: async (id_turno: string, doc: QuienAtiende, datos: any, finalizar: boolean) => {
    const t = await dbLocal.transaction();
    try {
      const [turno] = await dbLocal.query<any>(
        `SELECT id_turno, status, id_doctor FROM turno_consulta WHERE id_turno = :id FOR UPDATE`,
        { type: QueryTypes.SELECT, replacements: { id: id_turno }, transaction: t }
      );
      if (!turno) throw err(404, "Turno no encontrado.");
      if (turno.status !== "EN_CONSULTA" || turno.id_doctor !== doc.id_user) {
        throw err(409, "Esta consulta no está en curso con tu usuario.");
      }

      const diagnostico = texto(datos?.diagnostico, 2000);
      const receta = limpiarReceta(datos?.receta);
      if (finalizar && !diagnostico) throw err(400, "Escribe el diagnóstico para terminar la consulta.");

      await dbLocal.query(
        `UPDATE consulta_medica SET
           peso = :peso, talla = :talla, temperatura = :temperatura,
           presion_sistolica = :sis, presion_diastolica = :dia, frecuencia_cardiaca = :fc, saturacion = :sat, glucosa = :glu,
           motivo = :motivo, diagnostico = :diagnostico, notas = :notas,
           receta = CAST(:receta AS jsonb), indicaciones_generales = :indic,
           finalizada = :fin, "updatedAt" = now()
         WHERE id_turno = :id`,
        {
          replacements: {
            id: id_turno,
            peso: numero(datos?.peso, 0.3, 400),
            talla: numero(datos?.talla, 20, 250),
            temperatura: numero(datos?.temperatura, 30, 45),
            sis: numero(datos?.presion_sistolica, 40, 300, 0),
            dia: numero(datos?.presion_diastolica, 20, 200, 0),
            fc: numero(datos?.frecuencia_cardiaca, 20, 260, 0),
            sat: numero(datos?.saturacion, 30, 100, 0),
            glu: numero(datos?.glucosa, 10, 900, 0),
            motivo: texto(datos?.motivo, 1000),
            diagnostico,
            notas: texto(datos?.notas, 4000),
            receta: JSON.stringify(receta),
            indic: texto(datos?.indicaciones_generales, 2000),
            fin: finalizar,
          },
          transaction: t,
        }
      );

      if (finalizar) {
        await dbLocal.query(
          `UPDATE turno_consulta SET status = 'ATENDIDO', fin_consulta = now(), "updatedAt" = now() WHERE id_turno = :id`,
          { replacements: { id: id_turno }, transaction: t }
        );
      }

      await t.commit();
      return ConsultorioService.detalle(id_turno);
    } catch (e) {
      await t.rollback();
      throw e;
    }
  },

  /** Consultas anteriores ya terminadas del paciente (las más recientes primero). */
  historial: async (id_paciente: string, limite = 20) => {
    return dbLocal.query<any>(
      `SELECT c.id_consulta, to_char(t.fecha, 'DD/MM/YYYY') AS fecha, t.numero, c.doctor_nombre,
              c.peso, c.talla, c.temperatura, c.presion_sistolica, c.presion_diastolica, c.frecuencia_cardiaca,
              c.saturacion, c.glucosa, c.motivo, c.diagnostico, c.notas, c.receta, c.indicaciones_generales
       FROM consulta_medica c
       JOIN turno_consulta t ON t.id_turno = c.id_turno
       WHERE c.id_paciente = :id AND c.finalizada = true
       ORDER BY t.fecha DESC, t."createdAt" DESC
       LIMIT :lim`,
      { type: QueryTypes.SELECT, replacements: { id: id_paciente, lim: Math.min(Math.max(limite, 1), 50) } }
    );
  },

  /**
   * Medicamentos y artículos con EXISTENCIA en la sucursal para que el doctor receté lo que sí hay:
   * artículo, total disponible y sus lotes con caducidad (lo que no está caducado ni apartado para pedidos).
   * Los servicios no aparecen.
   */
  articulosConExistencia: async (id_empre: string, q: string, soloConExistencia = true) => {
    if (!id_empre) throw err(400, "Falta la sucursal.");
    const palabras = String(q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 5);
    if (palabras.join("").length < 2) return [];

    const replacements: Record<string, any> = { id_empre };
    const condiciones = palabras.map((p, i) => {
      replacements[`p${i}`] = `%${p.replace(/[%_\\]/g, "")}%`;
      return `(a.des_artic || ' ' || COALESCE(a.des_gener_artic, '')) ILIKE :p${i}`;
    });

    const filas = await dbLocal.query<any>(
      `WITH lotes AS (
         SELECT s.id_articulo, l.id_lote_sucursal, l.numero_lote_sucursal, l.fecha_venci_lote_sucursal AS caduca,
                SUM(GREATEST(s.cantidad - COALESCE(s.cantidad_apartada, 0), 0)) AS libre
         FROM stock_ubicacion_lote s
         JOIN lote_articulo_sucursal l ON l.id_lote_sucursal = s.id_lote
         WHERE s.id_empresa_sucursal = :id_empre AND s.cantidad > 0
           AND (l.fecha_venci_lote_sucursal IS NULL OR l.fecha_venci_lote_sucursal >= CURRENT_DATE)
         GROUP BY s.id_articulo, l.id_lote_sucursal, l.numero_lote_sucursal, l.fecha_venci_lote_sucursal
         HAVING SUM(GREATEST(s.cantidad - COALESCE(s.cantidad_apartada, 0), 0)) > 0
       )
       SELECT a.id_artic, TRIM(a.des_artic) AS des_artic, NULLIF(TRIM(a.des_gener_artic), '') AS des_gener_artic,
              COALESCE(SUM(x.libre), 0)::int AS disponible,
              COALESCE(json_agg(json_build_object('lote', TRIM(x.numero_lote_sucursal), 'caduca', to_char(x.caduca, 'YYYY-MM-DD'), 'cantidad', x.libre::int)
                                ORDER BY x.caduca NULLS LAST) FILTER (WHERE x.id_lote_sucursal IS NOT NULL), '[]'::json) AS lotes,
              MAX(dlp.precios) AS precio
       FROM articulo a
       LEFT JOIN lotes x ON x.id_articulo = a.id_artic
       LEFT JOIN empresa_sucursal emp ON emp.id_empre = :id_empre
       LEFT JOIN detalle_lista_precio dlp ON dlp.id_artic = a.id_artic AND dlp.id_lista_precio = emp.id_listapreciodefault
       WHERE ${condiciones.join(" AND ")} AND NOT (${sqlEsServicio("a")})
       GROUP BY a.id_artic, a.des_artic, a.des_gener_artic
       ${soloConExistencia ? "HAVING COALESCE(SUM(x.libre), 0) > 0" : ""}
       ORDER BY (COALESCE(SUM(x.libre), 0) > 0) DESC, a.des_artic
       LIMIT 25`,
      { type: QueryTypes.SELECT, replacements }
    );
    return filas;
  },

  // ── Datos del doctor para la receta (cédula, especialidad…) ──
  perfil: async (id_user: string) => {
    const [p] = await dbLocal.query<any>(
      `SELECT cedula, especialidad, institucion, telefono FROM doctor_perfil WHERE id_user = :id`,
      { type: QueryTypes.SELECT, replacements: { id: id_user } }
    );
    return p ?? { cedula: null, especialidad: null, institucion: null, telefono: null };
  },

  guardarPerfil: async (id_user: string, d: any) => {
    await dbLocal.query(
      `INSERT INTO doctor_perfil (id_user, cedula, especialidad, institucion, telefono)
       VALUES (:id, :cedula, :esp, :inst, :tel)
       ON CONFLICT (id_user) DO UPDATE SET cedula = EXCLUDED.cedula, especialidad = EXCLUDED.especialidad,
         institucion = EXCLUDED.institucion, telefono = EXCLUDED.telefono, "updatedAt" = now()`,
      {
        replacements: {
          id: id_user,
          cedula: texto(d?.cedula, 20),
          esp: texto(d?.especialidad, 100),
          inst: texto(d?.institucion, 150),
          tel: texto(d?.telefono, 20),
        },
      }
    );
    return ConsultorioService.perfil(id_user);
  },
};
