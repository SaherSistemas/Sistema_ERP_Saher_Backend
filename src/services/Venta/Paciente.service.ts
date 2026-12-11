import { QueryTypes } from "sequelize";
import { dbLocal } from "../../config/db";

// Pacientes del consultorio: NO son clientes de la farmacia (otra tabla, otros datos).
// Un paciente es de toda la empresa: puede atenderse en cualquier sucursal.
// SQL directo (sin modelo): solo depende de la tabla `paciente`.

export interface Paciente {
  id_paciente: string;
  nombre: string;
  apellido_pat: string;
  apellido_mat: string | null;
  telefono: string | null;
  fecha_nacimiento: string | null;
}

const err = (status: number, message: string) => Object.assign(new Error(message), { status });

const limpiar = (v: unknown, max: number) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);

export const PacienteService = {
  /** Busca por nombre/apellidos (cada palabra debe aparecer) o por teléfono. */
  buscar: async (q: string): Promise<Paciente[]> => {
    const texto = limpiar(q, 80);
    if (texto.length < 2) return [];

    const digitos = texto.replace(/\D/g, "");
    const palabras = texto.split(" ").filter(Boolean).slice(0, 5);

    // Cada palabra se busca dentro del nombre completo (sin importar mayúsculas)
    const condiciones = palabras.map((_, i) => `(nombre || ' ' || apellido_pat || ' ' || COALESCE(apellido_mat, '')) ILIKE :p${i}`);
    const replacements: Record<string, any> = {};
    palabras.forEach((p, i) => (replacements[`p${i}`] = `%${p}%`));

    const porTelefono = digitos.length >= 4 ? `OR regexp_replace(COALESCE(telefono, ''), '\\D', '', 'g') LIKE :tel` : "";
    if (porTelefono) replacements.tel = `%${digitos}%`;

    return dbLocal.query<Paciente>(
      `SELECT id_paciente, nombre, apellido_pat, apellido_mat, telefono, fecha_nacimiento::text AS fecha_nacimiento
       FROM paciente
       WHERE (${condiciones.join(" AND ")}) ${porTelefono}
       ORDER BY nombre, apellido_pat
       LIMIT 20`,
      { type: QueryTypes.SELECT, replacements }
    );
  },

  /** Da de alta un paciente. Si ya existe uno igual (mismo nombre completo y teléfono) regresa ese. */
  crear: async (d: {
    nombre?: string;
    apellido_pat?: string;
    apellido_mat?: string | null;
    telefono?: string | null;
    fecha_nacimiento?: string | null;
  }): Promise<Paciente & { ya_existia: boolean }> => {
    const nombre = limpiar(d.nombre, 80);
    const apellido_pat = limpiar(d.apellido_pat, 80);
    const apellido_mat = limpiar(d.apellido_mat, 80) || null;
    const telefono = String(d.telefono ?? "").replace(/\D/g, "").slice(0, 15) || null;
    const fecha = limpiar(d.fecha_nacimiento, 10) || null;

    if (!nombre) throw err(400, "El nombre del paciente es obligatorio.");
    if (!apellido_pat) throw err(400, "El apellido paterno es obligatorio.");
    if (fecha && !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw err(400, "La fecha de nacimiento no es válida.");

    const [igual] = await dbLocal.query<Paciente>(
      `SELECT id_paciente, nombre, apellido_pat, apellido_mat, telefono, fecha_nacimiento::text AS fecha_nacimiento
       FROM paciente
       WHERE lower(nombre) = lower(:nombre) AND lower(apellido_pat) = lower(:ap)
         AND lower(COALESCE(apellido_mat, '')) = lower(COALESCE(:am, ''))
         AND COALESCE(telefono, '') = COALESCE(:tel, '')
       LIMIT 1`,
      { type: QueryTypes.SELECT, replacements: { nombre, ap: apellido_pat, am: apellido_mat, tel: telefono } }
    );
    if (igual) return { ...igual, ya_existia: true };

    const [nuevo] = await dbLocal.query<Paciente>(
      `INSERT INTO paciente (nombre, apellido_pat, apellido_mat, telefono, fecha_nacimiento)
       VALUES (:nombre, :ap, :am, :tel, :fecha::date)
       RETURNING id_paciente, nombre, apellido_pat, apellido_mat, telefono, fecha_nacimiento::text AS fecha_nacimiento`,
      { type: QueryTypes.SELECT, replacements: { nombre, ap: apellido_pat, am: apellido_mat, tel: telefono, fecha } }
    );
    return { ...nuevo, ya_existia: false };
  },
};
