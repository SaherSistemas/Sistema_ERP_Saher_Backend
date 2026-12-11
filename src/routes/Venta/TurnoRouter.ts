import { Router, Response } from "express";
import { authMiddleware, AuthedRequest } from "../../middleware/auth";
import { TurnoService } from "../../services/Venta/Turno.service";

const router = Router();
router.use(authMiddleware);

// POST /turno  body: { id_empre, id_venta?, id_paciente?, nombre_paciente?, servicio? }
router.post("/", async (req: AuthedRequest, res: Response) => {
  try {
    const { id_empre, id_venta, id_paciente, nombre_paciente, servicio } = req.body ?? {};
    res.status(201).json(
      await TurnoService.crear({ id_empre: id_empre ?? req.user?.id_empresa, id_venta, id_paciente, nombre_paciente, servicio })
    );
  } catch (e: any) {
    if (!e.status) console.error("[Turno] Error al sacar turno:", e);
    res.status(e.status || 500).json({ message: e.message || "No se pudo sacar el turno." });
  }
});

export default router;
