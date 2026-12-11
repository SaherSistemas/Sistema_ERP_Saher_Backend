import { Router, Response } from "express";
import { authMiddleware, AuthedRequest } from "../../middleware/auth";
import { PacienteService } from "../../services/Venta/Paciente.service";

const router = Router();
router.use(authMiddleware);

const responder = (res: Response, e: any, etiqueta: string) => {
  if (!e.status) console.error(`[Paciente] ${etiqueta}:`, e);
  res.status(e.status || 500).json({ message: e.message || "Error con el paciente." });
};

// GET /paciente/buscar?q=nombre o teléfono
router.get("/buscar", async (req: AuthedRequest, res: Response) => {
  try {
    res.json(await PacienteService.buscar(String(req.query.q ?? "")));
  } catch (e: any) {
    responder(res, e, "buscar");
  }
});

// POST /paciente  body: { nombre, apellido_pat, apellido_mat?, telefono?, fecha_nacimiento? (YYYY-MM-DD) }
router.post("/", async (req: AuthedRequest, res: Response) => {
  try {
    res.status(201).json(await PacienteService.crear(req.body ?? {}));
  } catch (e: any) {
    responder(res, e, "crear");
  }
});

export default router;
