import { Response } from 'express';
import { AuthedRequest } from '../../../../middleware/auth';
import { KardexService } from '../services/Kardex.service';
import { Usuario_SucursalRepository } from '../../../Seguridad/repositories/Usuario_Sucursal.repository';

const MASTER_ID = '00000000-0000-0000-0000-000000000000';

// Sucursales cuyo kardex puede ver el usuario: las que tiene asignadas (el usuario maestro, todas) y siempre la de su sesión.
async function empresasDelUsuario(req: AuthedRequest): Promise<{ id_empre: string; nom_empre: string }[]> {
    const mapa = new Map<string, { id_empre: string; nom_empre: string }>();
    const agregar = (e: any) => { if (e?.id_empre) mapa.set(String(e.id_empre), { id_empre: String(e.id_empre), nom_empre: String(e.nom_empre ?? '').trim() }); };
    const id_user = String(req.user?.id_user ?? '');
    if (id_user === MASTER_ID) {
        (await Usuario_SucursalRepository.getAllEmpresas()).forEach(agregar);
    } else if (id_user) {
        (await Usuario_SucursalRepository.getEmpresasPermitidasUsuario(id_user))
            .filter((r: any) => r.status_acceso !== false)
            .forEach((r: any) => agregar(r.empresa ?? r.Empresa_Sucursal ?? r));
    }
    return [...mapa.values()].sort((a, b) => a.nom_empre.localeCompare(b.nom_empre));
}

// Empresa sobre la que se consulta: la que pide el selector (?id_empresa=) si el usuario tiene acceso; si no, la de su sesión.
async function empresaDeConsulta(req: AuthedRequest): Promise<string> {
    const deSesion = String(req.user?.id_empresa || '').trim();
    const pedida = String(req.query.id_empresa || '').trim();
    if (!pedida || pedida === deSesion) return deSesion;
    const permitidas = await empresasDelUsuario(req);
    if (!permitidas.some(e => e.id_empre === pedida)) {
        throw Object.assign(new Error('No tienes acceso al kardex de esa sucursal.'), { status: 403 });
    }
    return pedida;
}

export const KardexController = {

    // GET /almacen/kardex/empresas → sucursales que el usuario puede consultar (para el selector de la pantalla)
    obtenerEmpresas: async (req: AuthedRequest, res: Response) => {
        try {
            const deSesion = String(req.user?.id_empresa || '').trim();
            const lista = await empresasDelUsuario(req);
            res.status(200).json({ id_empresa_sesion: deSesion, empresas: lista });
        } catch (e: any) {
            console.error('[Kardex.empresas]', e);
            res.status(500).json({ message: e?.message ?? 'Error al consultar las sucursales.' });
        }
    },

    crearMovimiento: async (req: AuthedRequest, res: Response) => {
        try {
            const id_empresa = String(req.user?.id_empresa || req.body.id_empresa || '').trim();
            const id_empleado = String(req.user?.id_referencia_persona || req.body.id_empleado || '').trim();

            if (!id_empresa) {
                res.status(400).json({ ok: false, message: 'id_empresa requerido' });
                return;
            }
            if (!id_empleado) {
                res.status(400).json({ ok: false, message: 'id_empleado requerido' });
                return;
            }

            const data = { ...req.body, id_empresa, id_empleado };
            const resultado = await KardexService.crear(data);

            res.status(201).json({ ok: true, data: resultado });
        } catch (e: any) {
            console.error('[KardexController.crearMovimiento]', e);
            if (res.headersSent) return;
            res.status(400).json({ ok: false, message: e.message ?? 'Error al crear movimiento' });
        }
    },

    // GET /almacen/kardex/saldos-negativos
    obtenerSaldosNegativos: async (req: AuthedRequest, res: Response) => {
        try {
            const id_empresa = await empresaDeConsulta(req)
            if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return }
            res.status(200).json(await KardexService.getSaldosInicialesNegativos(id_empresa))
        } catch (e: any) {
            console.error('[Kardex.saldosNegativos]', e)
            res.status(500).json({ message: e?.message ?? 'Error al calcular los saldos iniciales.' })
        }
    },

    obtenerKardexArticulo: async (req: AuthedRequest, res: Response) => {
        try {
            const id_empresa = await empresaDeConsulta(req);
            if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
            const fecha_inicio = String(req.query.fecha_inicio || '').trim() || undefined;
            const fecha_fin = String(req.query.fecha_fin || '').trim() || undefined;
            const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
            const limit = Math.min(200, Math.max(5, Math.floor(Number(req.query.limit) || 50)));
            const orden = req.query.orden === 'asc' ? 'asc' : 'desc';
            const data = await KardexService.getKardexArticulo(id_empresa, req.params.id_articulo, fecha_inicio, fecha_fin, { page, limit, orden });
            res.status(200).json(data);
        } catch (e: any) {
            console.error('[KardexController.obtenerKardexArticulo]', e);
            res.status(e?.status === 403 ? 403 : 400).json({ message: e.message ?? 'Error al consultar el kardex.' });
        }
    },

    obtenerMovimientosInternos: async (req: AuthedRequest, res: Response) => {
        try {
            const id_empresa = await empresaDeConsulta(req);
            if (!id_empresa) { res.status(400).json({ message: 'No se pudo identificar la empresa del usuario.' }); return; }
            const fecha_inicio = String(req.query.fecha_inicio || '').trim() || undefined;
            const fecha_fin = String(req.query.fecha_fin || '').trim() || undefined;
            res.status(200).json(await KardexService.getMovimientosInternos(id_empresa, req.params.id_articulo, fecha_inicio, fecha_fin));
        } catch (e: any) {
            console.error('[KardexController.obtenerMovimientosInternos]', e);
            res.status(e?.status === 403 ? 403 : 400).json({ message: e.message ?? 'Error al consultar los movimientos.' });
        }
    },

    obtenerMovimientos: async (req: AuthedRequest, res: Response) => {
        try {
            const id_empresa = String(req.user?.id_empresa || req.query.id_empresa || '').trim();
            const id_articulo = String(req.query.id_articulo || '').trim() || undefined;
            const tipo_movimiento = String(req.query.tipo_movimiento || '').trim() || undefined;
            const categoria = String(req.query.categoria || '').trim() || undefined;
            const fecha_inicio = String(req.query.fecha_inicio || '').trim() || undefined;
            const fecha_fin = String(req.query.fecha_fin || '').trim() || undefined;
            const page = Math.max(1, Number(req.query.page) || 1);
            const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

            const resultado = await KardexService.obtenerMovimientos({
                id_empresa: id_empresa || undefined,
                id_articulo,
                tipo_movimiento,
                categoria,
                fecha_inicio,
                fecha_fin,
                page,
                limit,
            });
            // console.log(resultado)
            res.status(200).json(resultado);
        } catch (e: any) {
            console.error('[KardexController.obtenerMovimientos]', e);
            if (res.headersSent) return;
            res.status(400).json({ ok: false, message: e.message ?? 'Error al obtener movimientos' });
        }
    },

    obtenerProyecciones: async (req: AuthedRequest, res: Response) => {
        try {
            const id_empresa = String(req.user?.id_empresa || req.query.id_empresa || '').trim();
            const id_articulo = String(req.query.id_articulo || '').trim() || undefined;
            const dias = Number(req.query.dias) || 15;
            const today = String(req.query.today || '').trim() || undefined;

            // si viene id_empresa lo pasamos como array de empresas
            const empresas = id_empresa ? [id_empresa] : undefined;

            const resultado = await KardexService.obtenerProyecciones({
                empresas,
                id_articulo,
                dias,
                today,
            });

            res.status(200).json({ ok: true, data: resultado });
        } catch (e: any) {
            console.error('[KardexController.obtenerProyecciones]', e);
            if (res.headersSent) return;
            res.status(400).json({ ok: false, message: e.message ?? 'Error al obtener proyecciones' });
        }
    },
    /**      const stocks = await Stock_Ubicacion_Lote.findAll({
                where: {
                    id_empresa_sucursal: filters.id_sucursal,
                    id_articulo: { [Op.in]: idsArticulos },
                },
                attributes: [
                    'id_articulo',
                    [fn('COALESCE', fn('SUM', col('cantidad')), 0), 'existencia_total'],
                    [fn('COALESCE', fn('SUM', literal(`cantidad - COALESCE(cantidad_apartada, 0)`)), 0), 'existencia_disponible'],
                ],
                group: ['id_articulo'],
                raw: true,
            }); */


};
