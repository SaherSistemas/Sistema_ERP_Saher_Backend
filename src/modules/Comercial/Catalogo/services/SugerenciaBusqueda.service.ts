import { QueryTypes } from 'sequelize';
import { dbLocal } from '../../../../config/db';

/*
 * "¿Quisiste decir…?" para la búsqueda de artículos. Cuando una búsqueda no encuentra nada, se compara lo escrito
 * contra las palabras que sí existen en los nombres de los artículos (descripción y descripción genérica) y se
 * proponen las más parecidas. Las palabras se guardan en memoria y se refrescan cada 30 minutos.
 */

const VIGENCIA_MS = 30 * 60 * 1000;
const MAX_SUGERENCIAS = 3;

interface Palabra { texto: string; veces: number }
let vocabulario: Map<string, Palabra> | null = null;   // clave: palabra sin acentos y en minúsculas
let cargadoEn = 0;

const normalizar = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const separar = (s: string) => normalizar(s).split(/[^a-z0-9ñ]+/).filter(Boolean);

async function cargarVocabulario(): Promise<Map<string, Palabra>> {
    if (vocabulario && Date.now() - cargadoEn < VIGENCIA_MS) return vocabulario;
    const filas = await dbLocal.query<any>('SELECT des_artic, des_gener_artic FROM articulo', { type: QueryTypes.SELECT });
    const mapa = new Map<string, Palabra>();
    for (const f of filas) {
        for (const texto of [f.des_artic, f.des_gener_artic]) {
            if (!texto) continue;
            for (const original of String(texto).toLowerCase().split(/[^a-z0-9ñáéíóúü]+/).filter(Boolean)) {
                const clave = normalizar(original);
                if (clave.length < 4 || /^\d+$/.test(clave)) continue;
                const p = mapa.get(clave);
                if (p) p.veces++; else mapa.set(clave, { texto: original, veces: 1 });
            }
        }
    }
    vocabulario = mapa;
    cargadoEn = Date.now();
    return mapa;
}

// Distancia de edición con intercambio de letras vecinas (paracetmaol → paracetamol cuenta 1). Corta al pasar `max`.
function distancia(a: string, b: string, max: number): number {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    const prev2: number[] = [];
    let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const cur: number[] = [i];
        let minFila = i;
        for (let j = 1; j <= b.length; j++) {
            const costo = a[i - 1] === b[j - 1] ? 0 : 1;
            let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + costo);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
            cur[j] = v;
            if (v < minFila) minFila = v;
        }
        if (minFila > max) return max + 1;
        prev2.splice(0, prev2.length, ...prev);
        prev = cur;
    }
    return prev[b.length];
}

const maxErrores = (largo: number) => (largo <= 4 ? 1 : largo <= 8 ? 2 : 3);

export const SugerenciaBusquedaService = {
    sugerir: async (busqueda: string): Promise<string[]> => {
        try {
            const palabras = (await cargarVocabulario());
            const tokens = String(busqueda ?? '').trim().split(/\s+/).filter(Boolean);
            if (!tokens.length) return [];

            // Para cada palabra mal escrita: sus mejores candidatas (la primera es la mejor)
            const correcciones: { indice: number; candidatas: string[] }[] = [];
            tokens.forEach((token, indice) => {
                const t = normalizar(token);
                if (t.length < 4 || /^\d+$/.test(t)) return;                       // números y palabras cortas no se corrigen
                if (palabras.has(t)) return;                                        // existe tal cual
                for (const clave of palabras.keys()) if (clave.startsWith(t)) return; // la está escribiendo todavía
                const max = maxErrores(t.length);
                const encontradas: { texto: string; dist: number; veces: number }[] = [];
                for (const [clave, p] of palabras) {
                    const d = distancia(t, clave, max);
                    if (d <= max) encontradas.push({ texto: p.texto, dist: d, veces: p.veces });
                }
                if (!encontradas.length) return;
                encontradas.sort((x, y) => x.dist - y.dist || y.veces - x.veces);
                correcciones.push({ indice, candidatas: encontradas.slice(0, MAX_SUGERENCIAS).map(e => e.texto) });
            });
            if (!correcciones.length) return [];

            // La primera palabra mal escrita ofrece sus alternativas; las demás se corrigen con su mejor candidata
            const frases: string[] = [];
            const [primera, ...otras] = correcciones;
            for (const candidata of primera.candidatas) {
                const nuevos = [...tokens];
                nuevos[primera.indice] = candidata;
                otras.forEach(o => { nuevos[o.indice] = o.candidatas[0]; });
                const frase = nuevos.join(' ');
                if (!frases.includes(frase)) frases.push(frase);
            }
            return frases.slice(0, MAX_SUGERENCIAS);
        } catch (e) {
            console.error('[SugerenciaBusqueda]', e);
            return [];
        }
    },
};
