import { Response } from 'express';
import { AuthedRequest } from '../../../../middleware/auth';
import { InventarioService } from '../services/Inventario.service';
import { io } from '../../../../server_ws';

export const InventarioController = {

    getLista: async (req: AuthedRequest, res: Response) => {
        try {
            const id_empresa = req.user.id_empresa;
            const { status, tipo, fecha_inicio, fecha_fin, solo_practica } = req.query as Record<string, string>;
            const data = await InventarioService.getLista(id_empresa, { status: status as any, tipo: tipo as any, fecha_inicio, fecha_fin, solo_practica: solo_practica === '1' || solo_practica === 'true' });
            res.json(data);
        } catch (e: any) {
            res.status(500).json({ mensaje: e.message });
        }
    },

    getById: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.getByIdConApartadas(req.params.id);
            if (!data) { res.status(404).json({ mensaje: 'No encontrado' }); return; }
            res.json(data);
        } catch (e: any) {
            res.status(500).json({ mensaje: e.message });
        }
    },

    // GET /inventario/conteo/:id/cuenta — cuenta por artículo con tarima y demás ubicaciones (diferencia real)
    cuenta: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.cuentaPorArticulo(req.params.id);
            if (!data) { res.status(404).json({ mensaje: 'No encontrado' }); return; }
            res.json(data);
        } catch (e: any) {
            res.status(500).json({ mensaje: e.message });
        }
    },

    crear: async (req: AuthedRequest, res: Response) => {
        try {
            const { tipo_inventario, filtro, notas } = req.body;
            if (!tipo_inventario) { res.status(400).json({ mensaje: 'tipo_inventario requerido' }); return; }
            const data = await InventarioService.crear({
                id_empresa_sucursal: req.user.id_empresa,
                tipo_inventario,
                filtro,
                creado_por: req.user.id_referencia_persona,
                notas,
            });
            res.status(201).json(data);
        } catch (e: any) {
            res.status(500).json({ mensaje: e.message });
        }
    },

    actualizarConteo: async (req: AuthedRequest, res: Response) => {
        try {
            const { id_detalle } = req.params;
            const { cant_contada, comentario, ajustar } = req.body;
            if (cant_contada === undefined || cant_contada === null) {
                res.status(400).json({ mensaje: 'cant_contada requerida' }); return;
            }
            const data = await InventarioService.actualizarConteo(id_detalle, { cant_contada: Number(cant_contada), comentario, ajustar });

            // Notificar a todos los surtidores en el mismo inventario
            const id_inventario = (data as any)?.id_inventario;
            if (id_inventario) {
                io.to(`inventario:${id_inventario}`).emit('conteo_actualizado', {
                    id_detalle_inventario: id_detalle,
                    cant_contada: Number(cant_contada),
                    contado: true,
                    actualizado_por: req.user?.username ?? 'Surtidor',
                });
            }

            res.json(data);
        } catch (e: any) {
            res.status(500).json({ mensaje: e.message });
        }
    },

    ajustarRenglon: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.ajustarRenglon(req.params.id_detalle, !!req.body?.ajustar);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    ignorarFaltantesApartados: async (req: AuthedRequest, res: Response) => {
        try {
            res.json(await InventarioService.ignorarFaltantesApartados(req.params.id));
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    agregarManual: async (req: AuthedRequest, res: Response) => {
        try {
            const { id } = req.params;
            const { id_articulo, id_lote, numero_lote_nuevo, fecha_vencimiento_nueva, cant_contada, comentario, id_ubicacion_sucursal } = req.body;
            if (!id_articulo) { res.status(400).json({ mensaje: 'id_articulo requerido' }); return; }
            if (cant_contada === undefined || cant_contada === null) {
                res.status(400).json({ mensaje: 'cant_contada requerida' }); return;
            }
            const data = await InventarioService.agregarManual(id, {
                id_articulo,
                id_lote: id_lote || null,
                numero_lote_nuevo,
                fecha_vencimiento_nueva,
                cant_contada: Number(cant_contada),
                comentario,
                id_ubicacion_sucursal: id_ubicacion_sucursal !== undefined ? (id_ubicacion_sucursal || null) : undefined,
            });
            res.status(201).json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    crearRandom: async (req: AuthedRequest, res: Response) => {
        try {
            const { cantidad, notas, aplicar_cambios } = req.body;
            if (!cantidad || isNaN(Number(cantidad))) {
                res.status(400).json({ mensaje: 'cantidad requerida (número)' }); return;
            }
            const data = await InventarioService.crearRandom({
                id_empresa_sucursal: req.user.id_empresa,
                cantidad:            Number(cantidad),
                aplicar_cambios:     aplicar_cambios === false ? false : undefined,
                creado_por:          req.user.id_referencia_persona,
                notas,
            });
            res.status(201).json(data);
        } catch (e: any) {
            res.status(500).json({ mensaje: e.message });
        }
    },

    iniciar: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.iniciar(req.params.id);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    terminar: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.terminar(req.params.id);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    reabrir: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.reabrir(req.params.id);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    revertirRenglones: async (req: AuthedRequest, res: Response) => {
        try {
            const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(String) : [];
            const data = await InventarioService.revertirRenglones(req.params.id, ids, req.user.id_referencia_persona);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    revertirAplicacion: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.revertirAplicacion(req.params.id, req.user.id_referencia_persona);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    terminarForzado: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.terminarForzado(req.params.id);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    aplicar: async (req: AuthedRequest, res: Response) => {
        try {
            const marcarInicial = req.body?.marcar_inicial === true;
            const base = req.body?.base === 'AHORA' || req.body?.base === 'CONTEO' ? (req.body.base as 'AHORA' | 'CONTEO') : undefined;
            const data = await InventarioService.aplicar(req.params.id, req.user.id_referencia_persona, marcarInicial, base);
            res.json(data);
        } catch (e: any) {
            // Hay renglones cuyo stock cambió desde que se contaron: no se aplicó nada, se pide decidir contra qué comparar
            if (e?.requiere_decision) {
                res.status(409).json({ requiere_decision: true, mensaje: e.message, cambiados: e.cambiados });
                return;
            }
            res.status(400).json({ mensaje: e.message });
        }
    },

    // POST /inventario/conteo/resumen  { ids: string[] } — detalle consolidado de los inventarios seleccionados
    resumen: async (req: AuthedRequest, res: Response) => {
        try {
            const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(String) : [];
            if (!ids.length) { res.status(400).json({ mensaje: 'Selecciona al menos un inventario' }); return; }
            const data = await InventarioService.resumenSeleccion(ids, req.user.id_empresa);
            res.json(data);
        } catch (e: any) {
            res.status(500).json({ mensaje: e.message });
        }
    },

    // PATCH /inventario/conteo/:id/dar-de-baja  { ids?: string[] }
    // Deja en 0 los renglones que quedaron sin contar (solo los que se manden, si se manda la lista)
    darDeBaja: async (req: AuthedRequest, res: Response) => {
        try {
            const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(String) : undefined;
            const data = await InventarioService.darDeBajaSinContar(req.params.id, req.user.id_referencia_persona, ids);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },

    cancelar: async (req: AuthedRequest, res: Response) => {
        try {
            const data = await InventarioService.cancelar(req.params.id);
            res.json(data);
        } catch (e: any) {
            res.status(400).json({ mensaje: e.message });
        }
    },
};
