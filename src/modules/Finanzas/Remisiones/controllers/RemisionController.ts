import fs from 'fs';
import path from 'path';
import type { Request, Response } from 'express';
import type { AuthedRequest } from '../../../../middleware/auth';
import { RemisionService } from '../services/Remision.service';

export class RemisionController {

    // Cambiar precios de la remisión y su deuda a otra lista: solo administradores (prioridad <= 2)
    private static adminONo = (req: AuthedRequest, res: Response): boolean => {
        if (req.user?.prioridad == null || Number(req.user.prioridad) > 2) {
            res.status(403).json({ message: 'Solo un administrador puede cambiar los precios de una remisión.' });
            return false;
        }
        return true;
    };

    // GET /finanzas/remisiones/:id_remision/previsualizar-lista-precio?id_lista_precio=...
    static previsualizarListaPrecio = async (req: AuthedRequest, res: Response) => {
        try {
            if (!RemisionController.adminONo(req, res)) return;
            const id_lista = String(req.query.id_lista_precio || '');
            if (!id_lista) { res.status(400).json({ message: 'Falta la lista de precios.' }); return; }
            res.json(await RemisionService.previsualizarCambioLista(req.params.id_remision, id_lista));
        } catch (error: any) {
            if (error?.status) { res.status(error.status).json({ message: error.message }); return; }
            console.error('[previsualizarListaPrecio remisión]', error);
            res.status(500).json({ message: error?.message ?? 'No se pudo calcular el cambio.' });
        }
    };

    // PATCH /finanzas/remisiones/:id_remision/aplicar-lista-precio  body: { id_lista_precio }
    static aplicarListaPrecio = async (req: AuthedRequest, res: Response) => {
        try {
            if (!RemisionController.adminONo(req, res)) return;
            const id_lista = String(req.body?.id_lista_precio || '');
            if (!id_lista) { res.status(400).json({ message: 'Falta la lista de precios.' }); return; }
            res.json(await RemisionService.aplicarCambioLista(req.params.id_remision, id_lista, req.user?.username ?? ''));
        } catch (error: any) {
            if (error?.status) { res.status(error.status).json({ message: error.message }); return; }
            console.error('[aplicarListaPrecio remisión]', error);
            res.status(500).json({ message: error?.message ?? 'No se pudo cambiar el precio.' });
        }
    };


    static getAll = async (req: Request, res: Response) => {
        try {
            const remisiones = await RemisionService.getAll();
            res.status(200).json({ remisiones });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener las remisiones.' });
        }
    };

    static getByCliente = async (req: Request, res: Response) => {
        try {
            const { id_cliente } = req.params;
            const remisiones = await RemisionService.getByCliente(id_cliente);
            res.status(200).json({ remisiones });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener las remisiones del cliente.' });
        }
    };

    static getByIdConDetalles = async (req: Request, res: Response) => {
        try {
            const { id_remision } = req.params;
            const remision = await RemisionService.getByIdConDetalles(id_remision);
            res.status(200).json({ remision });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al obtener el detalle de la remisión.' });
        }
    };

    static vistaPreviaDesdePedido = async (req: Request, res: Response) => {
        try {
            const { id_pedido_alm } = req.params;
            const pdf = await RemisionService.vistaPreviaDesdePedido(id_pedido_alm);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', 'inline; filename="remision-vista-previa.pdf"');
            res.setHeader('Content-Length', pdf.length);
            res.send(pdf);
        } catch (error: any) {
            console.error(error);
            const status = /no encontrado|no tiene|ya fue facturado/i.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al generar la vista previa.' });
        }
    };

    static crearDesdePedido = async (req: Request, res: Response) => {
        try {
            const { id_pedido_alm } = req.params;
            const dias_credito = req.body?.dias_credito !== undefined ? Number(req.body.dias_credito) : undefined;
            const { remision, pdf } = await RemisionService.crearDesdePedido(id_pedido_alm, dias_credito);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `inline; filename="remision-${remision.folio_remision}.pdf"`);
            res.setHeader('Content-Length', pdf.length);
            res.setHeader('X-Remision-Id', remision.id_remision);
            res.setHeader('X-Remision-Folio', String(remision.folio_remision));
            res.send(pdf);
        } catch (error: any) {
            console.error(error);
            const status = /no encontrado|no tiene/i.test(error.message) ? 400 : 500;
            res.status(status).json({ message: error.message ?? 'Error al crear la remisión.' });
        }
    };

    static create = async (req: Request, res: Response) => {
        try {
            const data = req.body;
            const remision = await RemisionService.create(data);
            res.status(201).json({ message: 'Remisión creada correctamente.', remision });
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Error al crear la remisión.' });
        }
    };

    static getPDF = async (req: Request, res: Response) => {
        try {
            const { id_remision } = req.params;
            const id_lista_precio = typeof req.query.id_lista_precio === 'string' && req.query.id_lista_precio
                ? req.query.id_lista_precio : undefined;
            if (id_lista_precio) {
                // Ver una remisión con los precios de otra lista es solo para administradores (prioridad del rol <= 2)
                const prioridad = (req as any).user?.prioridad;
                if (prioridad == null || Number(prioridad) > 2) {
                    res.status(403).json({ message: 'Solo un administrador puede ver la remisión con otra lista de precios.' });
                    return;
                }
            }
            const buffer = await RemisionService.generarPdf(id_remision, id_lista_precio);
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `inline; filename="remision-${id_remision}.pdf"`);
            res.setHeader('Content-Length', buffer.length);
            res.send(buffer);
        } catch (error: any) {
            console.error(error);
            const status = /no encontrada/i.test(error.message) ? 404 : 500;
            res.status(status).json({ message: error.message ?? 'Error al generar el PDF.' });
        }
    };
}
