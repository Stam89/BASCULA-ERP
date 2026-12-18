import { Router } from "express";
import { advancesRouter } from "./modules/advances.js";
import { authRouter } from "./modules/auth.js";
import { cashRouter } from "./modules/cash.js";
import { cajaDiaRouter } from "./modules/caja-dia.js";
import { catalogsRouter } from "./modules/catalogs.js";
import { dashboardRouter } from "./modules/dashboard.js";
import { documentsRouter } from "./modules/documents.js";
import { expensesRouter } from "./modules/expenses.js";
import { farmersRouter } from "./modules/farmers.js";
import { inventoryRouter } from "./modules/inventory.js";
import { liquidationsRouter } from "./modules/liquidations.js";
import { lotsRouter } from "./modules/lots.js";
import { mobileTicketsRouter } from "./modules/mobile-tickets.js";
import { processFlowRouter } from "./modules/process-flow.js";
import { processingRouter } from "./modules/processing.js";
import { salesRouter } from "./modules/sales.js";
import { cortesiasRouter } from "./modules/cortesias.js";
import { ventaSocioRouter } from "./modules/venta-socio.js";
import { ordersRouter } from "./modules/orders.js";
import { entreSociosRouter } from "./modules/entre-socios.js";
import { guiasRouter } from "./modules/guias.js";
import { impresionRouter } from "./modules/impresion.js";
import { financeRouter } from "./modules/finance.js";
import { weighingRouter } from "./modules/weighing-tickets.js";
import { fomentosRouter } from "./modules/fomentos.js";
import { fomentoInsumosRouter } from "./modules/fomento-insumos.js";
import { sacksRouter } from "./modules/sacks.js";
import { repuestosRouter } from "./modules/repuestos.js";
import { customersRouter } from "./modules/customers.js";
import { productsRouter } from "./modules/products.js";
import { receivableRouter } from "./modules/receivable.js";
import { equipmentRouter } from "./modules/equipment.js";
import { enforceModulePermissions, requireAuth, resolveAccionista } from "../auth/require-auth.js";
import { settingsRouter } from "./modules/settings.js";
import { pesayaRouter } from "./modules/pesaya.js";
import { correccionRouter } from "./modules/correccion.js";
import { auditRouter } from "./modules/audit.js";
import { auditMiddleware } from "../audit/audit.js";
import { envioUnicoMiddleware } from "../http/envio-unico.js";
import { reportsRouter } from "./modules/reports.js";
import { laborRouter } from "./modules/labor.js";
import { nominaSemanalRouter } from "./modules/nomina-semanal.js";
import { busquedaRouter } from "./modules/busqueda.js";
import { resumenDiarioRouter } from "./modules/resumen-diario.js";
import { integridadRouter } from "./modules/integridad.js";
import { deudasManualesRouter } from "./modules/deudas-manuales.js";
import { estadoCuentaRouter } from "./modules/estado-cuenta.js";
import { adminPayrollRouter } from "./modules/admin-payroll.js";
import { cuadrillaRouter } from "./modules/cuadrilla.js";
import { piladoRouter } from "./modules/pilado.js";
import { selectionRouter } from "./modules/selection.js";
import { suppliersRouter } from "./modules/suppliers.js";
import { purchasesRouter } from "./modules/purchases.js";
import { costosRouter } from "./modules/costos.js";
import { cobrosRouter } from "./modules/cobros.js";
import { campoRouter } from "./modules/campo.js";
import { notificacionesRouter } from "./modules/notificaciones.js";
import { chequesPagarRouter } from "./modules/cheques-pagar.js";
import { historialRouter } from "./modules/historial.js";
import { resultadoMensualRouter } from "./modules/resultado-mensual.js";
import { prestamosRouter } from "./modules/prestamos.js";
import { saldosInicialesRouter } from "./modules/saldos-iniciales.js";
import { externalRouter } from "./modules/external.js";
import { sriRouter } from "./modules/sri.js";

export const routes = Router();

// Registra cada escritura exitosa con el usuario que la hizo (lee req.user si
// ya fue autenticado más abajo). Va primero para cubrir también /auth (usuarios).
routes.use(auditMiddleware);

// Rutas públicas: login/bootstrap y sincronización de la app Android (no envía token)
routes.use("/auth", authRouter);
routes.use("/tickets", mobileTicketsRouter);
// API para la app EXTERNA de báscula: protegida por API Key propia (no por sesión).
routes.use("/external", externalRouter);

// Todo lo demás requiere sesión (Bearer token). Las escrituras además
// exigen permiso del módulo correspondiente (los administradores no tienen límite).
routes.use(requireAuth);
// Consulta SRI (cédula/RUC): solo necesita sesión, NO un accionista activo ni
// permiso de módulo (es apoyo para llenar formularios). Va antes de resolveAccionista.
routes.use("/sri", sriRouter);
// Resolver el accionista ANTES de validar permisos: los permisos ahora son por
// accionista, así que la validación necesita saber cuál está activo.
routes.use(resolveAccionista);
routes.use(enforceModulePermissions);
// Si la respuesta se perdió y la persona repite el mismo envío, no se ejecuta dos veces (ver http/envio-unico.ts).
routes.use(envioUnicoMiddleware);

routes.use("/dashboard", dashboardRouter);
routes.use("/process-flow", processFlowRouter);
routes.use("/catalogs", catalogsRouter);
routes.use("/farmers", farmersRouter);
routes.use("/advances", advancesRouter);
routes.use("/weighing-tickets", weighingRouter);
routes.use("/lots", lotsRouter);
routes.use("/inventory", inventoryRouter);
routes.use("/processing-batches", processingRouter);
routes.use("/liquidations", liquidationsRouter);
// 📒 Caja del día (antes que /cash: comparte su prefijo y sus permisos).
routes.use("/cash/dia", cajaDiaRouter);
// 🧾 Cheques a proveedores (Por Pagar): avisos por fecha de cobro; se descuentan al cobrarse. Antes que /cash (mismos permisos).
routes.use("/cash/payables/cheques", chequesPagarRouter);
routes.use("/cash", cashRouter);
// 🎁 Cortesías: arroz regalado (baja stock, sin caja, gasto «Cortesías» del dueño). Antes que /sales (mismo permiso).
routes.use("/sales/cortesias", cortesiasRouter);
// 🤝 Venta a otro socio: sale del stock del que vende, entra al del que compra; deuda entre los dos y, si pagó, las dos cajas.
routes.use("/sales/a-socio", ventaSocioRouter);
routes.use("/sales", salesRouter);
routes.use("/orders", ordersRouter);
routes.use("/guias-remision", guiasRouter);
routes.use("/finance", financeRouter);
routes.use("/expenses", expensesRouter);
routes.use("/documents", documentsRouter);
// 🧪 Stock de insumos de fomento por nombre (compra sin caja → Por Pagar; entrega resta stock). Antes que /fomentos (mismos permisos).
routes.use("/fomentos/insumos-stock", fomentoInsumosRouter);
routes.use("/fomentos", fomentosRouter);
routes.use("/sacks", sacksRouter);
routes.use("/repuestos", repuestosRouter);
routes.use("/customers", customersRouter);
routes.use("/products", productsRouter);
routes.use("/productos", productsRouter);
routes.use("/receivable", receivableRouter);
// 🤝 Cuentas entre socios: quién le debe a quién, dinero entre socios (abono o préstamo) e historial.
routes.use("/entre-socios", entreSociosRouter);
// ✍️ Deuda manual: préstamo o deuda antigua fuera de Ventas, Fomentos y socios (Por Cobrar / Por Pagar).
routes.use("/deudas-manuales", deudasManualesRouter);
routes.use("/estado-cuenta", estadoCuentaRouter);
routes.use("/equipment", equipmentRouter);
routes.use("/settings", settingsRouter);
// 📟 Licencias de PesaYa (app de báscula para vender): solo administrador.
routes.use("/pesaya", pesayaRouter);
// 🔒 Clave para corregir: abrir la corrección con la clave del administrador (cualquier sesión) y ponerla (administrador).
routes.use("/correccion", correccionRouter);
// 🖨️ Impresión directa a las impresoras de la PC del servidor (cualquier usuario con sesión).
routes.use("/impresion", impresionRouter);
routes.use("/audit", auditRouter);
routes.use("/reports", reportsRouter);
routes.use("/labor", laborRouter);
routes.use("/nomina-semanal", nominaSemanalRouter);
routes.use("/busqueda", busquedaRouter);
routes.use("/resumen-diario", resumenDiarioRouter);
routes.use("/integridad", integridadRouter);
routes.use("/admin-payroll", adminPayrollRouter);
routes.use("/cuadrilla", cuadrillaRouter);
routes.use("/pilado", piladoRouter);
routes.use("/selection", selectionRouter);
routes.use("/suppliers", suppliersRouter);
routes.use("/purchases", purchasesRouter);
routes.use("/costos", costosRouter);
routes.use("/cobros", cobrosRouter);
// Módulo INDEPENDIENTE de campo (cosechadora, transporte, caja de campo).
routes.use("/campo", campoRouter);
// Campanita: avisos de cobros/pagos entre socios, Matriz y Transporte.
routes.use("/notificaciones", notificacionesRouter);
// 🔎 «¿Cuándo se hizo?»: reparaciones/cambios/compras (Matriz y Transporte, por separado).
routes.use("/historial", historialRouter);
// 📊 Resultado mensual de CEYRO: costos por QQ vs estimado, ingresos adicionales y neto.
routes.use("/resultado-mensual", resultadoMensualRouter);
routes.use("/prestamos", prestamosRouter);
// 📥 Saldos iniciales al corte de fin de mes (CxC, CxP, inventario, anticipos). Solo administradores.
routes.use("/saldos-iniciales", saldosInicialesRouter);
