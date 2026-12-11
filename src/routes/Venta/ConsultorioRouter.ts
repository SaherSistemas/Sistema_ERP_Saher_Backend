import { Router, Response, NextFunction } from "express";
import { authMiddleware, AuthedRequest } from "../../middleware/auth";
import { AuthService } from "../../modules/Seguridad/auth/Auth.service";
import { esAdminToken } from "../../modules/Facturas/helpers/autorizacion.helper";
import { ConsultorioService, QuienAtiende } from "../../services/Venta/Consultorio.service";

const router = Router();
router.use(authMiddleware);

// Solo entra quien tenga el permiso del módulo "consultorio" (o un administrador)
async function soloConsultorio(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    if (esAdminToken(req.user)) return next();
    const permisos: Record<string, string[]> = await AuthService.getMisPermisosMenu(req.user!.id_user);
    if ((permisos?.consultorio ?? []).length > 0) return next();
    res.status(403).json({ message: "No tienes permiso para el consultorio." });
  } catch (e: any) {
    res.status(500).json({ message: e?.message ?? "No se pudieron revisar los permisos." });
  }
}
router.use(soloConsultorio);

const doctor = (req: AuthedRequest): QuienAtiende => ({
  id_user: req.user!.id_user,
  nombre: (req.user!.nombre_completo || req.user!.username || "Doctor").toString(),
});

const responder = (res: Response, e: any, etiqueta: string) => {
  if (!e.status) console.error(`[Consultorio] ${etiqueta}:`, e);
  res.status(e.status || 500).json({ message: e.message || "Error en el consultorio." });
};

// GET /consultorio/cola?id_empre=
router.get("/cola", async (req: AuthedRequest, res: Response) => {
  try {
    const id_empre = String(req.query.id_empre ?? req.user?.id_empresa ?? "");
    res.json(await ConsultorioService.cola(id_empre));
  } catch (e) { responder(res, e, "cola"); }
});

router.get("/turno/:id", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.detalle(req.params.id)); } catch (e) { responder(res, e, "detalle"); }
});

router.post("/turno/:id/iniciar", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.iniciar(req.params.id, doctor(req))); } catch (e) { responder(res, e, "iniciar"); }
});

router.post("/turno/:id/liberar", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.liberar(req.params.id, doctor(req))); } catch (e) { responder(res, e, "liberar"); }
});

router.post("/turno/:id/ausente", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.marcarAusente(req.params.id, req.body?.volver === true)); } catch (e) { responder(res, e, "ausente"); }
});

// PUT guarda el borrador · POST /finalizar cierra la consulta
router.put("/turno/:id/consulta", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.guardar(req.params.id, doctor(req), req.body, false)); } catch (e) { responder(res, e, "guardar"); }
});
router.post("/turno/:id/finalizar", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.guardar(req.params.id, doctor(req), req.body, true)); } catch (e) { responder(res, e, "finalizar"); }
});

router.get("/paciente/:id/historial", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.historial(req.params.id, Number(req.query.limite) || 20)); } catch (e) { responder(res, e, "historial"); }
});

// GET /consultorio/articulos?id_empre=&q=&todos=1 — existencia con lote y caducidad para recetar
router.get("/articulos", async (req: AuthedRequest, res: Response) => {
  try {
    const id_empre = String(req.query.id_empre ?? req.user?.id_empresa ?? "");
    res.json(await ConsultorioService.articulosConExistencia(id_empre, String(req.query.q ?? ""), req.query.todos !== "1"));
  } catch (e) { responder(res, e, "articulos"); }
});

router.get("/perfil", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.perfil(req.user!.id_user)); } catch (e) { responder(res, e, "perfil"); }
});
router.put("/perfil", async (req: AuthedRequest, res: Response) => {
  try { res.json(await ConsultorioService.guardarPerfil(req.user!.id_user, req.body)); } catch (e) { responder(res, e, "guardar perfil"); }
});

export default router;
