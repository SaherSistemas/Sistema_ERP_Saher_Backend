import type { Request, Response } from "express";
import { AuthedRequest, authMiddleware as _authMw } from "../../middleware/auth";
import { DevolucionVentaService } from "../../services/Venta/Devolucion_Venta.service";
import { VentaService } from "../../services/Venta/Venta.service";
import Venta from "../../models/Venta/Venta";

export class VentaController {
  static getAll = async (req: Request, res: Response) => {
    try {
      const ventas = await VentaService.getAll();
      res.status(200).json(ventas);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error al encontrar todas las Ventas." });
    }
  };

  static getResumenCorte = async (req: Request, res: Response) => {
    try {
      const { id_corte } = req.params;
      const resumen = await VentaService.getResumenCorte(id_corte);
      res.status(200).json(resumen);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        mensaje: "Error al obtener el resumen del corte."
      });
    }
  };

  static cancelar = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { id_empleado, motivo } = req.body;

      if (!id_empleado) {
        res.status(400).json({ mensaje: "id_empleado es requerido para cancelar la venta." });
        return;
      }

      if (!motivo || motivo.trim() === "") {
        res.status(400).json({ mensaje: "Debes enviar un motivo de cancelación." });
        return;
      }

      const result = await VentaService.cancelarVenta({
        id_venta: id,
        motivo,
        id_empleado
      });

      res.status(200).json({
        mensaje: "Venta cancelada exitosamente.",
        venta: result
      });

    } catch (error: any) {
      console.error("Error cancelando venta:", error);

      res.status(error.status || 500).json({
        mensaje: error.message || "Error al cancelar la venta."
      });
    }
  };


  static getByID = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const venta = await VentaService.getById(id);
      res.status(200).json(venta);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error al encontrar la Venta." });
    }
  };

  static create = async (req: Request, res: Response) => {
    try {
      const data = req.body;
      const result = await VentaService.create(data);
      res.status(201).json(result);
    } catch (e: any) {
      console.error("Error al crear venta:", e);

      if (e.status === 404) {
        res.status(404).json({ message: e.message || "Empleado no encontrado" });
      }

      if (e.status === 400) {
        res.status(400).json({ message: e.message || "Datos inválidos" });
      }

      res.status(500).json({ message: "Error interno del servidor" });
    }
  };

  static update = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const data = req.body;
      const actualizado = await VentaService.update(id, data);
      res.status(200).json(actualizado);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error al actualizar la Venta." });
    }
  };

  // ── Devoluciones de ventas de cortes cerrados ──
  static buscarDevoluciones = async (req: AuthedRequest, res: Response) => {
    try {
      const id_empre = String(req.query.id_empre ?? req.user?.id_empresa ?? "");
      if (!id_empre) { res.status(400).json({ message: "id_empre es requerido." }); return; }
      res.status(200).json(await DevolucionVentaService.buscar({
        id_empre, q: String(req.query.q ?? ""), dias: Number(req.query.dias) || 30,
      }));
    } catch (error: any) {
      console.error("Error buscando ventas para devolución:", error);
      res.status(error.status || 500).json({ message: error.message || "Error al buscar ventas." });
    }
  };

  static solicitarDevolucion = async (req: AuthedRequest, res: Response) => {
    try {
      const { motivo, id_empleado } = req.body ?? {};
      res.status(201).json(await DevolucionVentaService.solicitar({
        id_venta: req.params.id_venta, motivo, id_empleado, user: req.user,
      }));
    } catch (error: any) {
      if (!error.status) console.error("Error solicitando devolución:", error);
      res.status(error.status || 500).json({ message: error.message || "Error al solicitar la devolución." });
    }
  };

  static ejecutarDevolucion = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_solicitud, id_empleado, id_corte } = req.body ?? {};
      res.status(200).json(await DevolucionVentaService.ejecutar({
        id_venta: req.params.id_venta, id_solicitud, id_empleado, id_corte,
      }));
    } catch (error: any) {
      if (!error.status) console.error("Error ejecutando devolución:", error);
      res.status(error.status || 500).json({ message: error.message || "Error al registrar la devolución." });
    }
  };
}
