import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { Empresa_SucursalController } from "../../modules/Organizacion/controllers/Empresa_SucursalController";

const router = Router();
router.get('/', Empresa_SucursalController.getAllEmpresas)
router.get('/:id_empresaSucursal', Empresa_SucursalController.getEmpresaSucursalByID)
router.get('/paraheader/:id_empresaSucursal', Empresa_SucursalController.getEmpresaSucursalHeader)
router.post('/', Empresa_SucursalController.crearEmpresaSucursal)
router.put('/:id_empresaSucursal', Empresa_SucursalController.actualizarSucursal)
router.get('/:id_empresaSucursal/clabe', authMiddleware, Empresa_SucursalController.getClabe)
router.put('/:id_empresaSucursal/clabe', authMiddleware, Empresa_SucursalController.guardarClabe)
router.delete('/cambiarStatus/:id_empresaSucursal', Empresa_SucursalController.cambiarStatus)
export default router;