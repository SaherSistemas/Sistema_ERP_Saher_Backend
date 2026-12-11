import { Router } from "express";
import { VentaController } from "../../controllers/Venta/VentaController";
import { authMiddleware } from "../../middleware/auth";

const router = Router();

router.get("/", VentaController.getAll);
router.get("/resumen/:id_corte", VentaController.getResumenCorte);
router.patch("/cancelar/:id", VentaController.cancelar)
router.get("/devoluciones/buscar", authMiddleware, VentaController.buscarDevoluciones);
router.post("/:id_venta/devolucion/solicitar", authMiddleware, VentaController.solicitarDevolucion);
router.post("/:id_venta/devolucion/ejecutar", authMiddleware, VentaController.ejecutarDevolucion);
router.get("/:id", VentaController.getByID);
router.post("/", VentaController.create);

export default router;
