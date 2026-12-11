import { QueryTypes } from 'sequelize';
import { dbLocal } from '../../config/db';

// CLABE interbancaria de la empresa (columna empresa_sucursal.clabe_empre, ver cerebro/sql_clabe_empresa.sql).
// Se maneja con consultas directas y no en el modelo: así las empresas siguen funcionando aunque aún no se corra el SQL.

/** 18 dígitos con el dígito de control correcto (pesos 3,7,1): evita mandar pagos a una cuenta mal tecleada */
export function clabeValida(clabe: string): boolean {
    if (!/^\d{18}$/.test(clabe)) return false;
    const pesos = [3, 7, 1];
    let suma = 0;
    for (let i = 0; i < 17; i++) suma += (Number(clabe[i]) * pesos[i % 3]) % 10;
    return (10 - (suma % 10)) % 10 === Number(clabe[17]);
}

async function columnaLista(): Promise<boolean> {
    const r = await dbLocal.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'empresa_sucursal' AND column_name = 'clabe_empre'`,
        { type: QueryTypes.SELECT },
    );
    return r.length > 0;
}

export const EmpresaClabeRepository = {
    leer: async (id_empre: string): Promise<{ clabe: string; columnaLista: boolean }> => {
        const [fila] = await dbLocal.query<{ clabe: string | null }>(
            `SELECT to_jsonb(es)->>'clabe_empre' AS clabe FROM empresa_sucursal es WHERE es.id_empre = :id_empre`,
            { type: QueryTypes.SELECT, replacements: { id_empre } },
        );
        return { clabe: fila?.clabe?.trim() ?? '', columnaLista: await columnaLista() };
    },

    guardar: async (id_empre: string, valor: unknown): Promise<string> => {
        const clabe = String(valor ?? '').replace(/\s+/g, '');
        if (clabe && !clabeValida(clabe)) throw { status: 400, message: 'La CLABE no es válida: deben ser 18 dígitos y el último (de control) debe coincidir.' };
        if (!(await columnaLista())) throw { status: 409, message: 'Falta crear la columna en la base: corre cerebro/sql_clabe_empresa.sql.' };
        await dbLocal.query(
            `UPDATE empresa_sucursal SET clabe_empre = :clabe, "updatedAt" = now() WHERE id_empre = :id_empre`,
            { type: QueryTypes.UPDATE, replacements: { id_empre, clabe: clabe || null } },
        );
        return clabe;
    },
};
