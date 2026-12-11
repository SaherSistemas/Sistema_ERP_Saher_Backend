// Nota que queda en un pedido que acumuló otros: "Acumula: POLY-39354, POLY-39383"
const PREFIJO = 'Acumula: ';

export const notaAcumula = (folios: string[]) => PREFIJO + folios.join(', ');

export const foliosAcumulados = (nota?: string | null): string[] =>
    String(nota ?? '').startsWith(PREFIJO) ? String(nota).slice(PREFIJO.length).split(',').map(f => f.trim()).filter(Boolean) : [];
