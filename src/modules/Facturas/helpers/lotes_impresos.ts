// Cambio del lote que se IMPRIME en un documento (factura, traslado o traspaso). No mueve existencia.

export interface LoteImpreso { lote: string; caducidad: string; piezas: number }
export interface CambioLotes { indice: number; lotes: LoteImpreso[] }

export function validarLotes(nombre: string, originales: LoteImpreso[], capturados: LoteImpreso[]): LoteImpreso[] {
    const nuevos = (capturados ?? []).map(l => ({
        lote: String(l?.lote ?? '').trim(),
        caducidad: String(l?.caducidad ?? '').trim(),
        piezas: Number(l?.piezas),
    }));
    if (!nuevos.length) throw new Error(`"${nombre}": debe quedar al menos un lote.`);
    for (const l of nuevos) {
        if (!l.lote || l.lote.length > 60) throw new Error(`"${nombre}": captura el número de lote.`);
        if (!/^(0?[1-9]|1[0-2])\/\d{4}$/.test(l.caducidad)) throw new Error(`"${nombre}": la caducidad va como mes/año, por ejemplo 8/2028.`);
        if (!(l.piezas > 0)) throw new Error(`"${nombre}": captura las piezas de cada lote.`);
    }
    const total = (ls: LoteImpreso[]) => ls.reduce((s, l) => s + l.piezas, 0);
    if (total(nuevos) !== total(originales)) {
        throw new Error(`"${nombre}": las piezas deben sumar ${total(originales)}, igual que en el documento.`);
    }
    return nuevos;
}
