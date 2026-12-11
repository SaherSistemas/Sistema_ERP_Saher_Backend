import type { Request, Response } from "express";
import { CorteCajaService } from "../../services/Caja/Corte_Caja.service";
import { AuthedRequest } from "../../middleware/auth";

export class CorteCajaController {
  static getAll = async (req: Request, res: Response) => {
    try {
      const cortes = await CorteCajaService.getAll();
      res.status(200).json(cortes);
    } catch (error) {
      console.error(error);
      res
        .status(500)
        .json({ mensaje: "Error al encontrar todos los cortes de caja." });
    }
  };

  static getAllByCaja = async (req: Request, res: Response) => {
    try {
      const { id_caja } = req.params;

      const cortes = await CorteCajaService.getAllByCaja(id_caja);

      res.status(200).json(cortes);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error obteniendo los cortes de la caja." });
    }
  };


  // GET /corte_caja/resumen/caja/:id_caja → cada corte con lo vendido, forma de pago y total en caja
  static getResumenPorCaja = async (req: Request, res: Response) => {
    try {
      const { id_caja } = req.params;
      res.status(200).json(await CorteCajaService.getResumenPorCaja(id_caja));
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error obteniendo el resumen de la caja." });
    }
  };

  static getResumenCierre = async (req: Request, res: Response) => {
    try {
      const { id_corte } = req.params;
      const resumen = await CorteCajaService.getResumenCierre(id_corte);
      if (!resumen) {
        res.status(404).json({ mensaje: "Corte no encontrado." });
        return;
      }
      res.status(200).json(resumen);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error obteniendo el resumen del cierre." });
    }
  };

  static getTotalCaja = async (req: Request, res: Response) => {
    try {
      const { id_corte } = req.params;

      if (!id_corte) {
        res.status(400).json({ mensaje: "id_corte es requerido." });
      }

      const total = await CorteCajaService.calcularTotalCaja(id_corte);

      res.status(200).json({ total });
    } catch (error: any) {
      console.error(error);
      res.status(500).json({
        mensaje: "Error al obtener el total de la caja",
        error: error.message,
      });
    }
  };


  static getByID = async (req: Request, res: Response) => {
    try {
      const { id_corte } = req.params;
      const corte = await CorteCajaService.getByIDFlexible(id_corte);
      res.status(200).json(corte);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error al encontrar el corte de caja." });
    }
  };

  static getCortesAbiertosporEmpresa = async (req: Request, res: Response) => {
    try {
      const { id_empresa } = req.params;
      const cortes = await CorteCajaService.getCortesAbiertosporEmpresa(id_empresa);
      res.status(200).json(cortes);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: 'Error al obtener cortes abiertos.' });
    }
  };

  static getCantidadCortesPorCaja = async (req: Request, res: Response) => {
    try {
      const { id_caja } = req.params;
      const cantidadCortes = await CorteCajaService.getCantidadCortesPorCaja(
        id_caja
      );
      res.status(200).json({ cantidad: cantidadCortes });
    } catch (error) {
      console.error(error);
      res
        .status(500)
        .json({ mensaje: "Error al obtener la cantidad de cortes de caja." });
    }
  };

  static create = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_caja } = req.params;
      const { monto_inicial } = req.body;
      const id_usuario_apertura = req.user!.id_referencia_persona;
      const nuevoCorte = await CorteCajaService.createCorteCaja({
        id_caja,
        id_usuario_apertura,
        monto_inicial
      }
      );
      res.status(200).json(nuevoCorte);
    } catch (error) {
      console.error(error);
      res.status(500).json({ mensaje: "Error al crear el corte de caja." });
    }
  };

  static update = async (req: AuthedRequest, res: Response) => {
    try {
      const { id_caja } = req.params;
      const { id_usuario_cierre, monto_declarado, id_corte } = req.body;
      // Quien cierra es el usuario con sesión; el valor del body solo se usa como respaldo (clientes viejos)
      const quienCierra = req.user?.id_referencia_persona ?? id_usuario_cierre;
      const corteActualizado = await CorteCajaService.updateCorteCaja(
        id_caja,
        quienCierra,
        monto_declarado ?? null,
        id_corte ?? null
      );
      res.status(200).json(corteActualizado);
    } catch (error) {
      console.error(error);
      res
        .status(500)
        .json({ mensaje: "Error al actualizar el corte de caja." });
    }
  };
}
