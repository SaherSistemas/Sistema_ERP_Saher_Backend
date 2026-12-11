import { Router, Response, NextFunction } from "express";
import { authMiddleware, AuthedRequest } from "../../../middleware/auth";
import { AuthService } from "../../Seguridad/auth/Auth.service";
import { esAdminToken } from "../../Facturas/helpers/autorizacion.helper";
import { EntradaSucursalService } from "./EntradaSucursal.service";

const router = Router();
router.use(authMiddleware);

// Solo entra quien tenga el permiso "entrada_mercancia" (o un administrador)
async function soloEntradaMercancia(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    if (esAdminToken(req.user)) return next();
    const permisos: Record<string, string[]> = await AuthService.getMisPermisosMenu(req.user!.id_user);
    if ((permisos?.entrada_mercancia ?? []).length > 0) return next();
    res.status(403).json({ message: "No tienes permiso para la entrada de mercancía." });
  } catch (e: any) {
    res.status(500).json({ message: e?.message ?? "No se pudieron revisar los permisos." });
  }
}
router.use(soloEntradaMercancia);

const usuario = (req: AuthedRequest) => ({
  id_empresa: String(req.user?.id_empresa ?? ""),
  id_referencia_persona: String(req.user?.id_referencia_persona ?? ""),
  username: String(req.user?.username ?? ""),
});

const responder = (res: Response, e: any, etiqueta: string) => {
  if (!e.status) console.error(`[EntradaSucursal] ${etiqueta}:`, e);
  res.status(e.status || 500).json({ message: e.message || "Error en la entrada de mercancía.", renglones: e.renglones });
};

// Facturas pendientes de recibir de la sucursal del usuario
router.get("/pendientes", async (req: AuthedRequest, res: Response) => {
  try { res.json(await EntradaSucursalService.pendientes(usuario(req).id_empresa)); } catch (e) { responder(res, e, "pendientes"); }
});

router.get("/proveedores", async (req: AuthedRequest, res: Response) => {
  try { res.json(await EntradaSucursalService.proveedores(String(req.query.q ?? ""))); } catch (e) { responder(res, e, "proveedores"); }
});

// Compra directa: registrar y modificar (mientras no se aplique)
router.post("/directa", async (req: AuthedRequest, res: Response) => {
  try { res.status(201).json(await EntradaSucursalService.registrarDirecta(req.body, usuario(req))); } catch (e) { responder(res, e, "registrar directa"); }
});
router.put("/directa/:id", async (req: AuthedRequest, res: Response) => {
  try { res.json(await EntradaSucursalService.actualizarDirecta(req.params.id, req.body, usuario(req))); } catch (e) { responder(res, e, "actualizar directa"); }
});

router.get("/:id", async (req: AuthedRequest, res: Response) => {
  try { res.json(await EntradaSucursalService.detalle(req.params.id, usuario(req).id_empresa)); } catch (e) { responder(res, e, "detalle"); }
});

// Aplicar = se recibe completa, con los lotes de la factura
router.post("/:id/aplicar", async (req: AuthedRequest, res: Response) => {
  try { res.json(await EntradaSucursalService.aplicar(req.params.id, usuario(req))); } catch (e) { responder(res, e, "aplicar"); }
});

export default router;
