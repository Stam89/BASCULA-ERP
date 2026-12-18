# BASCULA-ERP - memoria compacta

Actualizado: 2026-12-18

## ▶ 18/12 tarde · datos reales corregidos por orden del dueño (con respaldo, copia e integridad igual)
- Ticket #000 621 MARGARO (17/12, 16.92 QQ, lote 00012-17-12-26) 0.11 → CORRIENTE (ticket, lote, inventario); liquidación $47/QQ sin tocar, preguntado. El secado de ese lote (Secadora 1 T1, 100.17 QQ) sigue IN_PROGRESS: por eso no sale en Producción hasta finalizarlo.
- OPERACION ROVINSON: cáscara 0.11 17.31 QQ (ticket MELANY JUANAZO 03/12 sin lote) → 0 con ajuste manual.
- Digitador STALYN MARIN (CEYRO): el pago de $140 del 05/12 era «2026-11 Fin de mes» (estaba «2026-12 Quincena»): ya sale la quincena de dic. Causa: `pagarSueldo` pone el período por la fecha de pago (día < 16 = Quincena del mes); pagar tarde el fin de mes anterior lo etiqueta mal.
  ARREGLADO (PUBLICADO): `periodosSueldo` (admin-payroll.ts, GET /admin-payroll/staff/:id/periodos) ofrece fin de mes anterior, quincena y fin de mes con pagado/vencido; por defecto el más viejo sin pagar (el mes anterior solo si ya estaba en nómina antes del día 1). La ventana «Pagar sueldo» trae «¿Qué paga?»; `pagarSueldo` sin período usa ese defecto; /pending muestra el fin de mes anterior sin pagar.
- LIBERATO (OPERACION STALYN): deuda manual $54 (179f9345) − cruce $46 «POR PAGO DE ARROZ» = saldo $8, SÍ está en Por Pagar (mes 2026-12 y por agricultor). El dueño dice que esos $8 los pagó en efectivo: falta registrar ese pago (preguntado de qué caja/fecha).
- Pendientes de respuesta: precio MARGARO; TINTON ajuste $9.32 o lo del ERP; CUCA $4 de arroz de STALYN; LIBERATO $8.

## ▶ 18/12 · 🟤 Polvillo aparte en la hoja impresa de Cuadrilla — PUBLICADO
- El llenado de polvillo de las piladas (cuadrilla_entries origen 'PILADA') sigue en la hoja de la cuadrilla y se paga junto (un solo pago). Al IMPRIMIR: el resumen (🖨️) trae columnas «Cuadrilla» y «Llenado de polvillo» antes del ganado; el recibo desglosado (🧾) trae dos cuadros con subtotal cada uno y un solo ganado/neto. `/cuadrilla/summary` devuelve `polvillo` por persona.
- Revisión CUCA/TINTON 14–18/12 (Excel actualizado: CUCA $77.37 / TINTON $106.05). QQ normales 187.27 y arrobas 211 cuadran. Diferencias: «APROX» 80 QQ del 18/12 aún no ingresado; arrocillo del ERP es el bueno (dueño: «lo agregué como en mi rendimiento»); en el Excel la fila PATILLUDO al estibador dice $15.85 y es $8.35 (+$7.50 de más).
- 🔁 REGLA NUEVA del dueño: en lo selectado aquí JACOBO, el pilador y el estibador cobran sobre el CORRIENTE QUE SALE (`qqBaseSelectadoAqui`: corriente/0.11 que sale; si no sale, lo que salió sin rechazo ni polvillo). SEL-…ZAAO (16/12) corregido con zaao-1812.mjs: JACOBO $36.75 → $28.13, CUCA $7.35 → $5.63, TINTON $5.93 → $4.78. Ahora ERP CUCA $65.38, TINTON $88.73. Control de integridad de Selección ajustado a esa base.

## ▶ 18/12 · 🔁 Selectar aquí en la piladora (rechazo u otro producto) — PUBLICADO
- Selección › «🔁 Selectar aquí» (`components/SelectarAqui.tsx`, `GET/POST /selection/aqui`): la selectora de JACOBO MACIAS está en la piladora; el pilador y el estibador de la planta pasan el rechazo (u otro: corriente, 0.11, arrocillos). Un solo paso, lote `selection_batches` COMPLETED con `en_piladora=true`.
- Entra (baja del socio activo, bodega producto terminado, sin negativo) → sale CORRIENTE (= rechazo limpio), arrocillo 3/4, fino, rechazo (también 0.11/polvillo).
- Cobros como en Producción: selectora tarifa vigente (`selectoraVigente`, hoy $0.75) × QQ que entran → AP `selectora_servicio` del socio + fila `selectora_cargos` (ahora con `selection_batch_id`, `processing_batch_id` puede ser NULL) para que su préstamo se descuente igual; pilador QQ×0.15, estibador QQ×0.10 + arrocillo×0.10 (`crearPagosSelectadoAqui` en labor.ts, `worker_payments.reference_type='selection_batch'`, el recibo dice «🔁 Selectado aquí · SEL-…»).
- Historial: «✕ Anular» con la clave (POST /batches/:id/cancel) devuelve todo, cancela la cuenta y quita la nómina; bloqueado si ya se pagó la nómina o la cuenta tiene abonos. No se reabre.
- Migración `20261181_selectar_aqui_piladora.sql`. Supuestos dichos al dueño: base = QQ que entran; la Matriz no cobra pilado extra.
- Dato real 18/12: ticket #000 609 JOSE PIZA (lote 00008-15-12-26, STALYN, 40.9 QQ) CORRIENTE → 0.11 en ticket, lote, secado e inventario de cáscara (piza-1812.mjs); la liquidación se queda a $40/QQ (confirmado por el dueño).

## ▶ 18/12 · ⚖️ Peso y precio de una deuda del Excel en Por Pagar — PUBLICADO
- Dueño: «no es 8.20 sino 8.21… habrá una forma para hacerlo uno mismo». En Por Pagar (mes a mes), las filas «Del Excel» (saldo inicial con «QQ × $precio = $bruto» en el detalle) tienen ✏️ en QQ y en precio, con la clave para corregir; la ventana «Corregir la deuda del Excel» trae ⚖️ Peso y 💲 Precio además de los descuentos.
- Servidor: `PUT /cash/payables/:id/rubros` acepta `qq` y `precio_qq` opcionales (`services/editar-rubros-cuenta.ts`, `brutoNuevoExcel`): bruto nuevo = QQ × precio; lo que se debía en el Excel (monto base) cambia por la diferencia; se reescribe el detalle de la cuenta y del `saldos_iniciales` (y `cxp_rubros.monto_base` si había descuentos). Bitácora con antes → después (`res.locals.auditCorreccion`). Ojo: `.replace` con función (el `$` del texto era patrón).
- Mismo día, a mano por orden del dueño: MELANY JUANAZO 16.6→16.68 y 8.2→8.21 QQ; caja STALYN banco = Excel $2,021.04; caja CEYRO = Excel hoja PILADORA ($678.04 al 18/12); secador ANIBAL 14–18/12 = $85 (quitados 5 días repetidos «ANIBA» puestos desde la cuenta de STALYN y los $20 de HUGO del 16/12). Pendiente: piladas que faltan (corriente x mezcla, PIZA, MARGARO) para CUCA/TINTON y arrocillo 44/19/25; Transporte espera respuestas (2×$200, cosechadas piladora, GRISELDA $78).

## ▶ 18/12 · 🤝 Venta a otro socio — PUBLICADO
- Dueño: «un socio quiere vender unos de sus productos a otro socio»: cualquier producto, entra al stock del que compra y sale del que vende, de todos los modos de pago, entre los socios del ERP. Va en Caja › Venta detalle › pestaña «🤝 A otro socio» (`components/VentaASocio.tsx`); vende el socio de la caja abierta.
- `POST /sales/a-socio` (`routes/modules/venta-socio.ts`): una venta normal del que vende (`crearVenta`, cliente «SOCIO» con el nombre del socio, `venta_a_cuenta = 'SOCIO'`, sin caja) → ingresos de inventario al que compra (`compra_producto_socio`, mismo producto, bodega y saco, costo = precio) → pareja Por Cobrar ↔ Por Pagar `compra_producto_socio` → si pagó algo: egreso `PAGO_ENTRE_SOCIOS` en la caja del que compra e ingreso `COBRO_ENTRE_SOCIOS` en la del que vende (efectivo o transferencia, un solo medio; lo demás se paga después desde Por Pagar). Fecha opcional (`pasarLoDeAhoraA`), mes cerrado de cualquiera de los dos no; aviso de sobregiro en la caja del que compra. Cáscara no (va por «🔄 Transferir lote»); la piladora puede quedar en negativo, lo de allá no.
- Anular: botón en la lista (con clave) o la fila `v:` de la hoja → `anularVentaCompleta` también anula lo pagado AL MOMENTO (misma hora) y saca la entrada del que compró (`quitarEntradaDelSocio`: no deja si ya vendió o usó lo que compró, salvo que ya lo tuviera en negativo). Un abono de otro día se anula primero. Corregir precio/cliente desde Ventas y ✏️ de la hoja = solo fecha y texto: se anula y se hace de nuevo.
- Hojas: la venta se ve sin sumar con lo que quedó debiendo (`venta_socio`), y la plata como «🤝 le vendió / le compró …» con el nombre del otro socio. La nota de la venta va entre «», no con « · 💬 » (esa marca es de lo corregido).
- Ojo: el Consolidado y los resultados cuentan esta venta como ingreso del que vende (es una venta).

## ▶ 17/12 · 🧾 Gasto a crédito = costo del mes en que se registra (devengado) — PUBLICADO
- Dueño: las facturas a crédito (KIN GAS 114501 $233.92 y 114520 $174.93) deben entrar a Costos Operativos y Estados Financieros el día que se registran, sin tocar la caja; al pagarlas no se vuelven a sumar.
- `services/gasto-credito.ts`: `costoDelEgreso("m")` = egreso de caja menos lo que pagó cuentas `gasto_credito` (usa el desglose `cash_movement_cuentas` o la referencia directa). El gasto entra por `accounts_payable` (monto completo, fecha de la cuenta, sin anuladas). Lo usan `resultado-mensual.ts`, `costos.ts` (Consolidado) y `finance.ts` (Estado de Resultados). Todo cálculo NUEVO de costos con egresos de caja debe usarlo. El flujo de caja, las hojas de Caja y Reportes › Gastos siguen siendo solo plata que se movió.
- Antes contaba recién al pagarse (en el mes del pago) y, si lo pagaba otro socio, nunca.
- Pantalla: columna «Estado» (`components/EstadoCosto.tsx`: ✅ Pagado / ⏳ A crédito · Pendiente / falta $X) por rubro y por factura, y resumen «Ya pagado / falta pagar» (también en impresión, CSV y Excel). El saldo por pagar es el de HOY, aunque se mire un mes pasado.
- Conocido: el «Consolidado Mensual» suma TODO egreso de la caja (pagos por socios, traspasos, fomentos…), no solo costos; el costo real de la Matriz es el «Resultado mensual». Pendiente de decisión del dueño.

## ▶ 17/12 · 📒 Saldos anteriores como su Excel · 🔁 servicio de un arroz ya seco · ⛽ combustible después — PUBLICADO
- Dueño: «no me están cuadrando los saldos anteriores». Un movimiento y su anulación en la misma caja, medio y MES no cuentan en ningún día (`BORRADO` en `caja-dia.ts`, como borrar la fila del Excel): Hoja del día y `/cash/resumen`. El original sale en «anulados» de su día (`marcarBorrados`). En otra caja u otro mes siguen en sus dos fechas. El saldo de hoy no cambia.
- «El lote de JOSE PIZA se va a poner como servicio de pilada»: `CambiarServicioSeco.tsx` (Secadoras y Producción, con clave) cambia compra ↔ servicio completo ↔ solo secado mientras no esté pilado, liquidado ni con «Proceso guardado». Todo pasa por `cambiarServicioDeLote` (`services/servicio-lote.ts`): saca o devuelve la cáscara del stock (`cambio_servicio`), y quita o deja en lo abonado el cobro del secado. Reemplaza a `SoloSecadoAServicioCompleto`. El selector de la secadora en proceso usa lo mismo (antes no movía la cáscara).
- «Si por error no compartí el combustible»: `CombustibleCorridas.tsx` (botón «⛽ Combustible de secados terminados») pone o corrige lecturas y secadoras de una corrida terminada, también las omitidas en $0 (45 días). `POST /process-flow/drying/motor-fuel/:id/corregir` con `probar` solo calcula. Solo mismo motor y horas que se cruzan; mes cerrado no.

## ▶ 17/12 · ✏️ Corregir con TODO lo que se puede corregir, en las 3 cajas y las 2 hojas — PUBLICADO
- Dueño: «solo me da pocas opciones para corregir, quiero que tenga todo lo que se pueda corregir en todas las cajas». `CorregirFila.tsx` (+ `CorregirVenta.tsx`, `cajaDiaComun.tsx` con los controles de la captura) reemplaza a `CorregirIngreso.tsx`: fecha, quién, qué se hizo, valor, 💵/🏦, ¿qué es? y sus selecciones; en ventas cliente, productos, dueño del arroz, cómo pagó, estiba y quién recibió la plata.
- Solo texto/fecha → `POST /cash/dia/filas/editar` en la misma fila. Lo demás → la ruta de siempre con `renglon.reemplaza` (`r:`/`m:`/`v:` + id): en UNA transacción se deshace la fila vieja (`caja-dia-anular.ts`) y la nueva queda en su lugar (hora, registro, fotos, interés del fomento). Motivo `MOTIVO_CORREGIDO`: no sale como anulada en la Hoja del día; la bitácora guarda antes → después.
- `GET /cash/dia/:caja/corregir/:clave` (`caja-dia-corregir.ts`) dice qué es la fila y lee cuentas/nómina COMO SI NO EXISTIERA (`simular` = siempre ROLLBACK). `solo` = por qué no se rehace (ya se usó después, o es plata entre Matriz y socio): solo fecha y texto.
- Nómina: anular el pago de UNA persona de «Pagar la semana» ya no devuelve a pendiente a las demás (`losDeEstePago`, por el texto: por eso el texto de nómina no se borra, lo nuevo va como « · 💬 …»). La Hoja del día paga a quien debe un anticipo: completo o descontándolo. Sueldo por otro valor = descuento/incentivo. Nuevos en la hoja: 👷 anticipo al personal y 💸 préstamo.
- Libro de Transporte y Cosechadora: ✏️ Corregir junto a ↩ Reversar (`POST /campo/movimientos/:id/corregir`, mismos movimientos que se pueden reversar): fecha, concepto, valor, cuenta, categoría, máquina y proveedor en el mismo renglón, con su hoja de vida. Con esa caja ya cerrada no cambian valor ni cuenta.
- Conocido: anular un «Abono por pilada» de un socio no baja el cobro único de la Matriz (hay que anular los dos).

## ▶ 15/12 · ⚠️ Secadoras: aviso de ingresos del otro tipo de arroz — PUBLICADO
- Dueño: «ingresé un arroz en cáscara para secarlo pero no me aparece» (JOSE PIZA #609, Corriente; la lista abre en 0.11). `components/AvisoOtroTipo.tsx` sale bajo «Tipo de arroz» en cada secadora y en el Tendal (hasta 3 tickets y «y N más»); «Ver Corriente / Ver 0.11» cambia el tipo y abre la lista. No sale con algo ya marcado o en el lote, ni en Recalentado. Solo pantalla. Un ingreso de COMPRA de otro socio sigue sin verse ni avisarse.

## ▶ 17/12 · 📅 Hoja del día: la FECHA se cambia en cualquier renglón — PUBLICADO
- Dueño: «y no me deja cambiar la fecha» (la quincena de LENIN). El lápiz de la hoja ahora pasa TODA la operación a ese día (`cambiarFechaDeRenglon` / `cambiarFechaDeMovimiento` en `services/fecha-movimiento.ts`): caja, Nómina, Fomentos, Cuentas, Transporte y la caja del otro socio.
- La lista de tablas es una sola (`TABLAS` + `OTRAS`) y también la usa lo que se escribe en la hoja de un día anterior (`pasarLoDeAhoraA` en `caja-renglon.ts`). Faltaban `admin_salary_payments.paid_at`, `worker_advances.applied_at`, `cuadrilla_advances.issued_at`, `prestamo_cuotas.pagada_at`, `campo_compensaciones`, `liquidations` y `cuenta_saldo_eventos.creado`. Si nace una tabla con la hora de un movimiento, agregarla ahí: `reabrirPagoNomina` reconoce los pagos por la hora exacta.

## ▶ 17/12 · 💼 Hoja del día: pagar SUELDO / QUINCENA — PUBLICADO
- Dueño: «quiero pagarle a LENIN la quincena del montacarga y me sale bajada de carro». Nuevo flujo `sueldo` en la hoja (`cajaDiaGuardar.ts`, `CajaDia.tsx`): «quincena», «15 NA», «fin de mes» o «sueldo» + alguien del personal paga con `POST /admin-payroll/pay`; sale de `GET /admin-payroll/por-pagar?fecha=` (primero quincena, luego fin de mes). Sin ficha ofrece «➕ agregarlo al personal» (Configuración). Monto distinto o fin de mes antes del 26: no guarda y manda a Nómina.
- Falla corregida en `/admin-payroll/pending`: una quincena pagada desde el 16 contaba también como fin de mes y ese sueldo ya no salía pendiente (ANGIE de ROVINSON, 16/12). Ahora manda el `periodo`; la fecha solo en pagos viejos sin período.

## ▶ 16/12 · Caja de CEYRO igualada a la hoja DICIEMBRE.xlsx (datos, orden del dueño)
- Cargados los 8 renglones que faltaban del 16/12: gaveta $1,340.45 → $1,251.29 = su hoja. «Pintura que lleva ANIBAL» $20 quedó como fondo POR_LIQUIDAR; RENE JHON FAJARDO $31.56 = anticipo en STALYN. El banco de CEYRO en el ERP está en −$1,751.99 (faltan ingresos por registrar), por eso los egresos piden confirmar SOBREGIRO aunque haya efectivo.

## ▶ 15/12 · 🔎 Historial de ventas: buscar por producto y saco — PUBLICADO
- `HistorialVentas.tsx`: el buscador acepta cliente, producto, saco, N°, pedido, guía, QQ o valor; botones con lo vendido por producto (y por saco) en las fechas; «Todo el 0.11» = Flor/Oso/Extra/Liras + suelto y «Todo el Corriente» = Conejo + suelto (es lo que baja del stock). Con un producto elegido, QQ y total son solo de ese producto. El límite de la ruta pasó de 500 a 5000 ventas. El dueño lo usa para cuadrar el stock con su Excel.

## ▶ 15/12 · 🏦 Nómina: efectivo o TRANSFERENCIA — PUBLICADO
- Pagos por persona, cuadrilla, bajada, sueldos y anticipos preguntan el medio (sin marcar por defecto) y mandan `medio_pago`; el disparador de cash_movements hace el resto. «Pagar la semana»: uno para todos y botón por persona; `POST /nomina-semanal/pagar` recibe `por_banco` (claves; «bajada» = toda la bajada, un solo egreso). El anticipo descontado vuelve por el medio del pago (primero efectivo). `elegirOpcion` nuevo en Dialogo.tsx. La nómina de Transporte ya elegía cuenta.
- Datos: caja CEYRO igualada a la hoja manual (`FALTANTE_CAJA` de 1 dólar con fecha 10/12): 1,305.35 al 15/12. ANGIE unida a ANGIE RUIZ (23 a CEYRO y 150 a STALYN, sin cruzar).

## ▶ 15/12 · 📈 Fomentos: saldo arrastrado FIJO / CORRE INTERÉS — PUBLICADO
- Migración 20261180: `fomento_entregas.corre_interes` (false = FIJO, como siempre) y `fecha_interes` = desde qué día corre (NULL = fecha de la fila; solo vale en saldo anterior). `fomento_interes_entregas` mete esas filas al cálculo por días (los abonos también las bajan). La fila SIGUE con `es_saldo_anterior` (informes, reabrir cosecha).
- `PATCH /fomentos/:id/entregas/:entregaId/corre-interes {corre, desde}` (permiso FOMENTO_GASTO_ADM / EDITAR_PRECIOS; 409 con la cuenta hecha). `interes-fijo` acepta 0 = FIJO sin interés en un saldo arrastrado. Pantalla: botón 🔒 FIJO / 📈 CORRE en la fila (`components/SaldoInteres.tsx`) y opción en ⚙️ Gasto adm. por entrega.
- `gasto_adm` sale con 2 decimales; filas del mismo día en orden fijo.
- Datos: sábado 12/12 y lunes 14/12 cargados a la caja de CEYRO desde las hojas del dueño (PAVO: $15 piladora + $35 Transporte). Gaveta $1,306.35 = su hoja ($1,305.35) + $1 anterior al viernes.

## ▶ 15/12 · 💵 Bajada de carro: solo se redondea el TOTAL — PUBLICADO
- `services/redondeo-bajada.ts` (y su espejo `web-admin/src/utils/redondeoBajada.ts`; una prueba los compara): total a 10 centavos; la diferencia va a quien más ganó. Reemplaza el redondeo por persona del 11/12. PagarSemana recalcula si se deja a alguien fuera (`exacto`). Recibos e historial muestran lo que de verdad salió de caja.
- Datos: el 15/12, por orden del dueño, caja y nómina del viernes 11/12 se igualaron a su Excel (notas «Excel PARA CLAUDE 11/12»).

## ▶ 11/12 · 💵 Bajada de carro redondeada — PUBLICADO (fb4bd66)
- `resumirBajadas` (cuadrilla.ts): el monto de cada persona = `redondeoBajada` (10 centavos); `total` = suma de los redondeados (lo que sale de caja), `total_exacto` aparte; los tickets guardan su subtotal exacto. Pantalla «Por pagar de la semana» y arrastre igual.

## ▶ 11/12 · 📦 Preparar y despachar aunque el arroz quede en negativo — PUBLICADO
- `descontarInventarioPreparacion` (orders.ts): la salida de la PILADORA siempre lleva `permitirNegativo` (antes solo con «se está pilando»); lo de allá nunca. Caso real: 2 pedidos de OPERACION STALYN frenados por «Stock insuficiente de Producto 0.11» (ya estaba en −26 QQ). Botón «⚙️ Preparar igual (queda en negativo)».
- Reclasificados por orden del dueño (respaldo en scratchpad `respaldo-categorias-*.json`): 3 botellones de CEYRO → ALIMENTACION›Agua; «POR ALQUILER DE CAMION» (ROVINSON) → FLETE. Después (dc355a4, migración 20261179) ALIMENTACION y GASTOS_FIAT pasan a AMBOS y se movieron los 3 de ROVINSON: agua nevera y comida → Alimentación; llantas plataforma → GASTOS_FIAT›Llantas.

## ▶ 11/12 · ✏️ Útiles de oficina + 🎄 Compras navideñas + 📎 en la Hoja del día — PUBLICADO
- Categorías nuevas (migración 20261178, AMBOS): `UTILES_OFICINA` «Útiles de oficina / papelería» (rubro Gastos No Deducible) y `COMPRAS_NAVIDENAS` (rubro Gastos varios / Donación), con subcategorías, palabras en `cajaHojaLeer.ts` (calculadora, esfero, resma… / navidad, canasta, regalo…), búsqueda F3 (`PALABRAS`), atajos ✏️/🎄 y en las listas de «tipo de egreso corregible».
- Hoja del día: botón 📎 en cada egreso guardado → `POST /cash/dia/filas/comprobante {k: r:|m:}`; la foto va al renglón, sus egresos y su CxP (`datos.refs`); `leerDia` devuelve `comprobante_url`.

## ▶ 11/12 · 🧾 Compra / Gasto con 📎 foto de la nota + Por Cobrar «también debe en otra carpeta» — PUBLICADO
- F3 Compra / Gasto: recuadro 📎 opcional (`utils/comprobante.ts` achica la foto). `submitCajaMovimiento` es una ENVOLTURA: si hay foto pide `GET /cash/comprobantes/marca` (txid), guarda por cualquier camino (`submitCajaMovimientoSinFoto`) y sube `POST /cash/registers/:id/comprobante {marca, archivo}` → `services/comprobantes-caja.ts` busca filas con `xmin >= marca` (última operación de esa caja; si no hubo movimiento, la CxP con `origen_cash_register_id`) → tabla `caja_comprobantes` (migración 20261177), `uploads/caja/`. OJO: muchos egresos tienen `created_by` NULL.
- «📎 Ver nota» en la hoja de siempre (movimientos y créditos), `/cash/payables` y el estado de cuenta (cargo = cuenta_id, abono = mov_id).
- Por Cobrar: si la persona debe en otra carpeta (p. ej. DANIELA $8 Anticipos + $93 Préstamos) la fila dice «➕ También debe … · en total …» (689b9dc). El cobro de $20 de DANIELA del 11/12 fue correcto (lo confirmó el dueño).

## ▶ 11/12 · 🚜 Transporte: «Un solo trabajo» a crédito + 📎 foto de la nota de venta — PUBLICADO
- Reparación «Un solo trabajo» ya permite 💳 A crédito y 👤 Lo pagó una persona: se guarda como nota de UN renglón (`/campo/mantenimientos/nota`, CxP sin tocar cuentas).
- 📎 Foto/PDF OPCIONAL de la nota o factura en el egreso de Transporte: el navegador achica la foto (1600 px JPG), se sube DESPUÉS de guardar a `POST /campo/comprobantes {refs[], archivo}` → `uploads/campo/` + tabla `campo_comprobantes (ref_id, archivo_url)` (migración 20261176). Listas `/campo/mantenimientos`, `/campo/caja/libro` y `/campo/cxp` traen `comprobante_url` firmada → «📎 Ver nota».

## ▶ 10/12 · 🧾 Caja pareja: lo que se puede en un lado se puede en todos — PUBLICADO
- Revisión de las formas de anotar ingresos/egresos. Arreglado: 📅 fecha de otro día en cobros de cuentas (Por Cobrar y hoja; `POST /receivable/pay-group` acepta `fecha`, solo si entra a esta caja) y en pagos de Por Pagar (`pay-group` ya la aceptaba; el modal `CuentaDetalleModal` tiene prop `fecha`); la hoja de siempre ya no bloquea cobro/pago con otra fecha; «👤 Lo pagó una persona de su plata» también en la Hoja del día (CajaDia, pago `PERSONA` → CREDITO con proveedor = Quién, sin_gaveta «credito»).
- Luego (mismo día): 📅 fecha también en Abono por pilada, Cuentas entre socios (las 3 formas), Traslado efectivo↔banco (modal y «Retiro del banco» de la hoja) y cobro/pago hecho por otro socio. Helper `fecharOperacionActual(client, fecha, hoy)` en services/fecha-movimiento.ts: pasa a ese día todo lo que la transacción creó (todas las cajas), con las reglas de «corregir fecha».
- 🏷️ Venta Detalle muestra la inicial y el nombre de la CAJA que registra (en la Caja usa el accionista activo, antes decía siempre la Matriz).

## ▶ 10/12 · 🧺 Plata para comprar sacos sin saber cuáles (fondo a rendir) — PUBLICADO
- F3 con categoría de sacos + «☑️ Rendir cuentas»: no pide la lista; sale como fondo con monto/responsable. Al «💸 Liquidar» el fondo aparece «🧺 ¿Qué sacos trajo?» (tipo, cantidad, precio); `/cash/movements/:id/liquidar` acepta `sacos[]` y los entra al inventario enlazados al egreso (registrarEntradaSacosDesdeCaja; anular el fondo los revierte). Probado en la copia: +30 sacos, vuelto $2.

## ▶ 10/12 · 👤 «Lo pagó una persona de su plata» (devolución de gasto) — PUBLICADO
- Pedido del dueño: CECILIA SUELDO paga gastos del FIAT con su plata. Opción nueva en Compra / Gasto (F3), Hoja del día (menú de pago «PERSONA») y gastos de Transporte (CampoModule, 3ª modalidad). Por dentro = a crédito con esa persona (CxP sin caja) y la descripción lleva «lo pagó de su plata · se le devuelve». Se le devuelve desde Por Pagar.

## ▶ 10/12 · 🖨️ Liquidación en hoja 15×21 + fomento de MARCELO MOTA descontado — PUBLICADO
- Impresión de la liquidación: `@page size:auto` y en hoja chica (`@media print and (max-width:640px)`) baja letra y relleno para que entren las 7 columnas.
- DATOS REALES (orden del dueño, respaldo `respaldo-mota-*.json` en el scratchpad): LIQ-20261210202647-7O8U (STALYN, neto $957.15) se había hecho con «No, dejarlo pendiente» en el fomento. Con `editarRubrosLiquidacion` fomento=957.15: neto 0, CxP del arroz anulada, fomento libreta 53 (ROVINSON) cerrado y renovado por $2,434.35, cruce STALYN→ROVINSON $957.15 (igual que VALENTIN). nota_fomento borrada. ⚠️ DESHECHO el mismo día: el dueño lo dejó pendiente A PROPÓSITO para hacerlo él a mano; todo volvió igual al respaldo (neto $957.15 en Por Pagar, libreta 53 ACTIVA, sin cruce).

## ▶ 10/12 · 🔠 Estado de cuenta del fomento más grande + 🧾 «A crédito (nos fiaron)» a la vista — PUBLICADO
- Impresión del estado de cuenta del fomento: letras más grandes (tabla 15px, total 42px), `@page size:auto` (usa el papel de la impresora) y en hoja chica 15×21/A5 (`@media print and (max-width:640px)`) baja la letra para que todo entre.
- Compra / Gasto: «¿Cómo se pagó?» ahora tiene «🧾 A crédito (nos fiaron)» directo (antes escondido en «No es efectivo»); «No es efectivo» pasó a «🤝 Lo pagó otro socio».

## ▶ 10/12 · 🧾 Estado de cuenta del fomento con lo que REALMENTE debe + 📅 sacos de otro día — PUBLICADO
- Imprimir estado de cuenta de un fomento: el recuadro final ya no dice solo «SALDADO $0.00»; usa `GET /fomentos/:id/posicion-agricultor` (sus otros fomentos abiertos de los socios visibles + Por Pagar a él: solo liquidaciones/saldo inicial, no las deudas entre socios con su nombre) y muestra «EL AGRICULTOR DEBE EN TOTAL / SE LE DEBE / SALDADO» con el detalle. Ej. VALENTIN: debe $743.33 (fomento renovado con ROVINSON).
- Compra de sacos desde Compra / Gasto: «📅 Fecha de la compra»; `/sacks/purchases` acepta `fecha` y pasa el egreso y la entrada de sacos a ese día (cambiarFechaDeMovimiento).

## ▶ 10/12 · 🚚 Flete con placa, saldo de fomento grande y aviso de Nómina — PUBLICADO
- Cuenta del flete/cosechadora de Transporte en una liquidación: notas y Por Pagar dicen el carro con su placa, la liquidación y los QQ (campo-cxc-liquidacion.ts). Flete de tercero sin nombre usa «placa XXX» del ingreso. En la liquidación la lista de vehículos muestra «CAMION · PRZ-780».
- DATOS REALES (orden del dueño, con respaldo en el scratchpad): el flete de VALENTIN BANCHON ($27.26, LIQ-20261210185325-YW53) era «chofer particular»; el CAMION PRZ-780 es de Transporte → se canceló esa CxP y se creó el cargo de Transporte a OPERACION STALYN. El abono de $20 a CAROLINA LIMPIEZA: se anuló el gasto «Cocinera» y se registró el abono (deuda $158).
- Impresión de liquidación: «Nuevo saldo pendiente de fomento» en recuadro grande.
- Sin permiso de Nómina ya no sale «No se pudo cargar el personal» al abonar (loadAdminStaff silencioso por permiso).

## ▶ 10/12 · 📅 Fecha y 💳 abono en «Compra / Gasto» + ventana de cuenta — PUBLICADO
- Compra / Gasto (F3, también ingreso) tiene **📅 Fecha** (hoy por defecto; si es otro día se marca). Se manda `fecha` a /cash/:id/movements, pago-estibada y transporte/gasto (ya la aceptaban); pagar agricultor, abono de CxC, sacos y repuestos piden hoy (luego ✏️ › 📅).
- Si «¿A quién se le paga?» es un proveedor con Por Pagar abierta (`supplier_id`), sale «💳 se le debe $X: Abono a esa deuda / Otro gasto» y hay que elegir; el abono va por `/cash/payables/pay-group` (ahora acepta `fecha` → cambiarFechaDeMovimiento de todo lo del pago).
- Caso real: el 10/12 13:37 se registró $20 «Cocinera · Limpieza» con CAROLINA LIMPIEZA como gasto suelto (su deuda de $178 no bajó). No se tocó: espera la orden del dueño.
- Ventana de cuenta (Por Cobrar/Pagar): «¿Quién recibió el dinero?/¿Quién pagó?» sale en «— Elige —» y bloquea pagar hasta elegir; «Abono parcial» abre en blanco.

## ▶ 10/12 · ✏️ Corregir con más opciones (sin anular) — PUBLICADO
Salieron de las anulaciones del último mes (services/corregir-mas.ts + cobro-otra-caja.ts; todas con clave). En la ventana solo aparece lo que sirve para ese movimiento:
- 💵/🏦 de cualquier movimiento en caja MIXTA (`POST /cash/movements/:id/medio`); no en pasos gaveta↔banco, fondos ni con movimientos enlazados; si viene de la Hoja del día ajusta `caja_renglones.sin_gaveta`.
- 🗂️ Tipo de egreso + sub de un gasto suelto (`/tipo`), solo entre carpetas de gasto (TIPOS_EGRESO_CORREGIBLES) y del mes en curso.
- Valor de una venta «Decidir después» sin asignar (`/valor-por-asignar`): cambia total, precio/QQ y el cobro.
- «La cobró el dueño»: un COBRO_POR_SOCIO pasa a la caja del dueño del arroz como VENTA suya, se cancelan la CxC/CxP del cobro (si no se tocaron) y la venta se sigue viendo sin plata en la hoja que la anotó (caja_origen_id, venta_a_cuenta DUENO).

## ▶ 10/12 · 💵 «La plata la recibió otra caja» + 📂 barra fija — PUBLICADO
- ✏️ Corregir el cobro de una venta detalle de contado (categoría VENTA) → «💵 ¿Quién recibió la plata?»: `POST /cash/movements/:id/la-cobro-otra-caja {accionista_id}` (services/cobro-otra-caja.ts, con clave). El ingreso pasa a la caja abierta del otro socio como COBRO_POR_SOCIO, la venta queda del dueño sin caja, y se crean CxC del dueño + CxP del otro (`cobro_por_socio`), igual que cuando CEYRO cobra arroz de un socio. Solo cobro de una sola vez y las dos cajas abiertas.
- Caso real: venta 0.11 de $20 del 10/12 en la caja de STALYN que cobró CEYRO — el dueño la corrige él con el botón (no se tocó).
- «📂 Trabajando en» queda fija debajo de la cabecera (sticky, `--alto-topbar` medido) y con nombres cortos (`nombreCortoAccionista`: sin «OPERACION »); en celular solo 📂 y en una línea.

## ▶ 10/12 · 🧵 Cambio de saco baja el saco NUEVO — PUBLICADO (migración 20261175)
- Pedido del dueño (prompt «centralizar sacos»). Revisado: Producción ya baja sacos una sola vez (Guardar/Finalizar, por deltas), el despacho solo baja lo que se ensaca en el momento (dueño: «sí, como hoy») y las alertas de mínimo ya existían (`sacos-alerta.ts`: cabecera X-Avisos-Sacos + campanita al cruzar el mínimo).
- Lo nuevo: Nómina › Cuadrilla «CAMBIO DE SACO» tiene «🧵 Marca del Saco Nuevo» (opcional). `ajustarSacoNuevoCuadrilla` (services/sacos.ts) deja bajada exactamente la cantidad del registro: editar = solo la diferencia, cambiar marca = devuelve una y baja otra, otra actividad o borrar = devuelve todo. Kárdex con `ref_cuadrilla`; avisa del mínimo. Columnas `cuadrilla_entries.saco_nuevo_id / marca_saco_nuevo`.

## ▶ 10/12 · 🚚 Flete al fomentado — PUBLICADO (sin migración)
- Carro de Transporte lleva insumos o semilla/arroz al agricultor: valor fijo por viaje, cada agricultor paga el suyo completo.
- `services/fomento-flete.ts`: una entrega en el fomento (concepto «🚚 Flete · …») + `campo_servicios` tipo flete, origen `fomento_flete` = la entrega (CxC de Transporte contra el socio dueño) + Por Pagar espejo `campo_servicio` + `cruzarMatrizConTransporte`. Sin caja. No cuenta como costo del socio en finance (se le cobra al agricultor).
- Entradas: `POST /fomentos/:id/flete` (detalle del fomento, «🚚 Flete», motivo SEMILLA/INSUMOS) y `fletes[]` en `POST /fomentos/informe-proveedor` (un valor por agricultor y un carro para todo el informe; no repite). Borrar la entrega quita el flete; cambiarle el valor se bloquea.
- En la base real hay 2 fletes viejos cargados como proveedor «FLETE DE INSUMO» (ROVINSON, $10 HARRY PLUAS 04/12 y $9 del 09/12): pasarlos a Transporte solo si el dueño lo pide.
- Préstamo hipotecario Pichincha 0563649100: el dueño espera la tabla nueva del banco; está cargado SOLO en la copia (script `_hipoteca.mjs` en el scratchpad).

## ▶ 10/12 · ⇄ Cruce a mano con la misma persona + 🔗 unir clientes — PUBLICADO (migración 20261174)
- Caso JACOBO MACIAS en OPERACION STALYN: le debe arroz (CxC) y STALYN le debe la selectora (CxP). Dueño: «descuentos manual, no automático».
- `services/cruce-persona.ts` + `/estado-cuenta/cruce` (GET, POST {nombre, monto, nota}, POST /:lote/anular con ANULAR). La persona = mismo nombre en Por Cobrar y Por Pagar (`filasDeLaCuenta`). Baja las DOS deudas en el monto escrito, de la más vieja a la más nueva, SIN caja; tabla `cruces_persona`. No entran cuentas entre socios, Transporte (`campo_cxp`) ni «por confirmar». El kardex los muestra como «⇄ Cruce» / «Cruce anulado».
- `POST /customers/:id/unir {destino_id}` (admin o clave): mueve todas las FK a customers (se leen de pg_constraint), completa cédula/teléfono/dirección, borra el que sobra y anota en `clientes_unidos`.
- Pantalla: en «Ver detalle y cobrar/pagar» sale el recuadro «⇄ X te debe … y tú le debes …» con «Descontar una deuda con la otra (a mano)» y la lista de descuentos con «deshacer». En Por Cobrar, «🔗 Es la misma persona que otro cliente» (solo con clave).

## ▶ 09/12 · 📒 Estado de cuenta en su propia ventana — PUBLICADO
- Dueño (celular): el historial largo hacía extenso y confuso registrar un abono. Las tarjetas de cada cuenta con saldo también: a la vista solo «Saldo total · N cuentas» + «💳 Ver las N cuentas» (ventana; ahí se marcan cuáles pagar y «✓ Listo»). `CuentaDetalleModal` (Por Cobrar y Por Pagar) abre ya en lo que debe + abono; «📒 Ver estado de cuenta (todo el historial)» abre el kardex en una ventana encima; «− Registrar abono» desde ahí la cierra y salta al abono.

## ▶ 09/12 · 🧾 Caja egreso: tipos en ventana + «Obra civil» ya no es el cajón — PUBLICADO (migración 20261173)
- Análisis real (desde 15/10): en «Obra civil / Gastos generales» solo había generador $20, cipermetrina $10, cinta+amarras $10 y foco $3 (+4 anticipos anulados). Ninguno era obra. Causa: era el cajón por defecto de la hoja.
- `GASTO_OPERATIVO` se llama ahora «Gastos generales (otros)»; nueva `OBRA_CIVIL` «Obra civil (construcción)» al mismo rubro del Resultado mensual. Subcategorías: fuera Diésel/Anticipo por cáscara/Mano de obra de generales; nuevas Materiales varios, Fumigación bodega y 3 de obra.
- Formulario completo · egreso: 22 botones agrupados (Planta, Personal y comida, Arroz y compras, Vehículos y fletes, Obra y otros); a la vista solo los 6 más usados en ese equipo (localStorage `bascula-erp:caja-atajos-uso`) + «▦ Todos los tipos» abre la ventana. Nuevos: Generador (GASOLINA), Gas, Luz/internet, Reparación, Materiales, Fumigación bodega, Sacos, Anticipo al personal (abre el de Por Cobrar), Obra civil, Varios, Otros generales.
- Hoja: generador→GASOLINA; cemento/bloques/arena/albañil→OBRA_CIVIL; fumigación/cipermetrina→generales (bodega); resma/útiles/oficina→Gastos No Deducible; cinta/amarras/focos→generales; «oficina» ya no fuerza categoría (lo que no reconoce lo pregunta).
- NO se reclasificaron los 4 gastos viejos: solo con orden del dueño y respaldo.

## ▶ 09/12 · 🌱 Venta detalle al fomento también «asignar después» — PUBLICADO (migración 20261172)
- Dueño: desde CEYRO la venta va a «asignar después» aunque sea a un fomentado. `por_asignar` + `a_cuenta: FOMENTO` ya se acepta (agricultor sigue pidiendo dueño). Al vender: una `fomento_entregas` por producto (helper `buscarOAbrirFomento`, sacado de ventaDetalleACuenta) y la fila por asignar guarda `fomento_id`/`fomento_entrega_id`; sin plata. Al asignar: venta del dueño (sale de su inventario) y, si el fomento es de otro socio, par compra_producto_socio. Anular quita la entrega. En la hoja: tipo POR_ASIGNAR_FO.

## ▶ 09/12 · 📋 Pedidos: siempre a Por Cobrar, sin forma de pago — PUBLICADO
- Dueño: «todos los pedidos vayan a CxC directamente; el que coge el pedido no tiene que poner si fue en efectivo o transferencia». `POST /orders/:id/deliver` fuerza CREDIT (ignora efectivo_ahora/pagado_ahora): la cuenta queda Por Cobrar normal, sin «por confirmar», y se cobra en Caja › Cobro de deuda. El formulario del pedido ya no muestra «Forma de pago» (siempre CREDIT) y la ventana de despacho no pregunta cobro.
- Las «⏳ por confirmar» de pedidos ya despachados antes siguen en su pantalla (confirmar o «📝 No pagó»).

## ▶ 09/12 · 💵 Venta detalle pagada entra a la caja al momento (se deshizo «por confirmar» SOLO en venta detalle) — PUBLICADO
- El dueño aclaró: «las ventas de caja si se pone efectivo entra en efectivo». Se revirtió el cambio de 6a0f083 en `sales.ts` (git apply -R): contado, en parte, «asignar después» (ingreso VENTA_DETALLE_POR_ASIGNAR), arroz de otro socio (COBRO_POR_SOCIO + cobro_por_socio) y «la recibió el dueño» vuelven a meter la plata a la caja al vender; transferencia = traspaso al banco de la misma caja.
- Los DESPACHOS de pedidos (orders.ts) siguen «⏳ por confirmar» (no se tocaron). La pantalla «Ventas por confirmar» sigue para esos y las viejas.

## ▶ 09/12 · 🛒 Venta detalle: «¿Efectivo o transferencia?» abajo — PUBLICADO
- Prop `medioPago` de VentaDetalleCard: el MedioPagoSelector (cajas mixtas) va dentro de «¿Cómo paga?» y solo con «Pagó todo»/«Pagó una parte»; con fiado, cuenta o fomento no aparece. Mostrador y Caja.

## ▶ 09/12 · 🛒 Venta detalle sin los cuadros de dueño y embarque — PUBLICADO
- Por orden del dueño ya NO se ven «🕒 El arroz se asigna al cierre» ni «🧺 Lo embarca». Por dentro: CEYRO → POR_ASIGNAR; caja de socio → ese socio; ≤ 2 QQ sin estibada, > 2 QQ cuadrilla. El selector de dueño solo aparece si se carga a cuenta/fomento.

## ▶ 09/12 · 📦 Estibada a mano: ya no va a la hoja de la cuadrilla — PUBLICADO
- `POST /cuadrilla/pago-estibada`: lo que el cajero paga por los bultos que contó ($0.10 por bulto) queda solo como egreso PAGO_MANO_OBRA; ya no crea la fila origen CAJA en `cuadrilla_entries`. Sigue pagando primero las estibadas de venta pendientes del estibador (si alguna venta lo eligió a mano). Al anular, no hay nada más que deshacer.

## ▶ 09/12 · 🛒 Venta detalle más simple: dueño y embarque en un renglón — PUBLICADO
- `VentaDetalleCard.tsx`: en la caja de la Matriz «¿De quién es el arroz?» queda cerrado en «🕒 Se asigna al cierre» (POR_ASIGNAR, como ya era por defecto) con «Es de un socio · cambiar»; se abre solo si elige cargar a cuenta/fomento. En cajas de socios no se pregunta (sale del socio, como antes).
- «¿Quién lo embarcó?» cerrado. Desde el 09/12, por orden del dueño: hasta 2 QQ NO se anota estibada (al estibador se le paga a mano en Caja › 📦 Estibada; él dice cuánto despachó); más de 2 QQ, la cuadrilla. Antes era < 10 QQ el estibador de turno y ≥ 10 la cuadrilla con «Cambiar». El estibador de turno se recuerda en el equipo (localStorage `bascula-erp:vd-estibador`). Se abre solo si falta el nombre del estibador.

## ▶ 09/12 · 🌾 Operador de cosechadora: día corto, causa mayor y día de mantenimiento — PUBLICADO
- Regla del dueño: tarifa por día $30; si ese día cosecha 20 QQ o menos → $20 (día corto); si fue corto por CAUSA MAYOR (botada lejos, máquina dañada, revisar/desarmar…) → se paga completo; DÍA DE MANTENIMIENTO (no cosechó) → $20.
- Migración `20261171_operador_dia_corto_mantenimiento.sql`: `campo_tarifas_operador.qq_minimo/tarifa_dia_corto/tarifa_mantenimiento` (null = sin regla; mantenimiento vacío usa el del día corto) y tabla `campo_dias_operador` (MANTENIMIENTO | CAUSA_MAYOR, uno por operador y fecha, con marcas de pago como los partes).
- Regla pura `pagoOperadorConDias` (utils/campo.ts, pruebas); carga en `services/nomina-dias-operador.ts`. `gruposNominaPendiente` y `/nomina-operadores/lote` calculan igual (QQ del día = suma de los partes del operador en esa máquina); el lote recibe `dia_ids` y los marca pagados (también las causas mayores de esos días); anular el pago los devuelve. Mantenimiento en un día con partes cuenta como causa mayor. Rutas GET/POST/DELETE `/campo/dias-operador` (GET trae «cortos» sin pagar).
- Pantallas: ⚙️ Tarifas de operadores (campos del día corto y mantenimiento, ✎ sube la tarifa al formulario); 📝 Partes diarios → pestaña «🔧 Mantenimiento y causa mayor» (día de mantenimiento, días cortos con «⚠️ Fue causa mayor», días marcados) y casilla «⚠️ causa mayor» en el parte de cosechadora; la nómina muestra el desglose. QA copia `_qa-dia-operador.mjs` (20 ✅).

## ▶ 09/12 · 🧪 Fomentos › Stock de insumos por nombre (compras con plata personal) — PUBLICADO
- Pestaña «🧪 Stock de insumos» en Fomentos (`web-admin/src/components/StockInsumosFomento.tsx`), rutas `/fomentos/insumos-stock` (`routes/modules/fomento-insumos.ts`, montada antes de /fomentos), lógica en `services/stock-insumos-fomento.ts`, migración `20261170_stock_insumos_fomento.sql` (`fomento_insumos` por socio+proveedor+nombre, `fomento_insumo_movs` COMPRA/ENTREGA/AJUSTE con cantidad con signo; stock = suma sin anulados).
- 🛒 Compra: suma al stock y crea UNA Por Pagar `reference_type='fomento_insumo_compra'` (categoría FOMENTO_ENTREGA al pagarla) a favor del proveedor, sin caja. 🌱 Entrega: solo a fomentos del mismo socio, valida stock y precio>0, crea `fomento_entregas` (se carga al agricultor) sin deuda nueva; borrar la entrega en el fomento borra su salida (FK ON DELETE CASCADE) y el stock vuelve. 🔢 Ajuste por conteo y anular compra (sin pagos y con stock suficiente) con ANULAR.
- Datos reales por orden del dueño: stock de su hoja cargado en OPERACION ROVINSON a nombre de «Rovinson Insumo Personal» (15 productos, Por Pagar $2,621; GREEN EDGE, CODAFOL y KENSHI sin precio; INTERFILK, SUPRAN N32 y «DDDDD» tenían stock 0 y no se cargaron; unidades quedaron «unidad»). Pruebas copia `_qa-stock-insumos.mjs` (11 ✅) y `_qa-stock-anular.mjs` (3 ✅).

## ▶ 09/12 · 🚜 Revisión de Transporte y Cosechadora: resumen claro en la Caja + 4 fallas — PUBLICADO
- Caja de Transporte: panel «📊 ¿Cómo está Transporte?» (`web-admin/src/campo/ResumenTransporte.tsx`, GET /campo/resumen): dinero (sin la cuenta puente CRUCE PILADORA), le deben (por cliente, días), debe (por acreedor), posición neta, cómo va el mes, lo que pagaron CEYRO/socios este mes y resultado por máquina. Se oculta con un botón (localStorage `campo:resumen-cerrado`).
- Libro: fechas dd/mm/aaaa, cuenta «🤝 Cruce»/«Gaveta»; los 39 cruces se esconden por defecto («Ver cruces con los socios»). Falla: el saldo corrido saltaba a negativo en un cruce (entrada y salida con el mismo created_at) → desempate `(signo='salida'), id` en la ventana y en el ORDER.
- Falla: Reportes › Por máquina salía de campo_movimientos y contaba los cruces como «SIN CATEGORÍA» ($1,539.50) e ignoraba lo pagado por CEYRO/socios. Ahora usa `porMaquinaDesdeLineas` (services/campo-resultados.ts) = mismas cuentas del Estado de resultados (prueba en campo-resultados.test.ts).
- Falla: Estado de resultados decía «entró a caja por cobros $1,539.50» contando los cruces; ahora separa cobrado en dinero / por cruce (`informativo.cobrado_cruce`) y «Pagado por CEYRO/socios» (`pagado_socios`) de «Compras a crédito» (antes las sumaba). Mes en curso: «va con» en vez de «cerró con».
- Falla: 📅 corregir la fecha de un movimiento no movía `campo_cxp.fecha`, `campo_servicios.fecha` ni la hoja de vida (`campo_mantenimientos`) → fecha-movimiento.ts los incluye. Datos reales: 4 gastos de CEYRO del 07/12 tenían el gasto en 08/12 → alineados (respaldo `respaldo-transporte-fechas-0712.json` + dump 20261209-0812). Prueba copia `_qa-transporte-fecha.mjs` (7 ✅).
- Vistos y sin falla: espejos servicios↔Por Pagar de socios y gastos pagados↔Por Cobrar de CEYRO cuadran; CxC STALYN $10,572.08, CEYRO $1,241.37; LOZANO $176.40 por pagar. Pendiente del dueño: matrícula PLATAFORMA vencida (09/06/2026); clientes con nombre mal escrito («OPERTACION ROVINSON», «Papa Jesus Gerrero»); Partes diarios y Nómina de operadores sin uso (los operadores se pagan como gasto «Opera» desde la caja de CEYRO).
- Jesús Guerrero (caja STALYN): deuda vieja $20 (deuda_manual), abonó $10 el 07/12, debe $10. Caja STALYN = Excel salvo 1¢.

## ▶ 08/12 · 🚜 Gasto de Transporte por 🏦 Banco en caja MIXTA — PUBLICADO
- Hoja del día › «🚜 Egreso transporte» (y anticipo a operador) acepta 🏦 Banco en cajas MIXTAS (socios): `medio_pago` en POST /equipment/transporte/gasto → `registrarGastoTransporte({ medio })` pone `cash_movements.medio`. Caja no MIXTA + BANCO = 400. Prueba: `_qa-transporte-banco.mjs` (copia, 3 ✅).
- Datos reales por orden del dueño (caja STALYN vs su Excel PICHINCHA CTA CTE): accesorios PLATAFORMA $300 (06/12) pasados a BANCO; cobro $10 de JESÚS GUERRERO el 07/12 (saldo 0). Respaldo `respaldo-stalyn-0712.json` en el scratchpad. Quedó banco $2,524.02 = Excel; efectivo $2,924.73 vs Excel $2,934.74 (faltan $10.01: Excel cobra $140 a Jesús y el sistema solo tenía $130 de deuda; pregunta abierta).

## ▶ 08/12 · 📥 Informe del agroquímico (retiros de fomentados) — pestaña propia en Fomentos — PUBLICADO
- Fomentos › «📥 Informe del agroquímico» (sub-pestaña `SUB:Fomentos:agroquimico`; el dueño la pidió aparte, ya NO está en Por Pagar): tabla rápida (fecha, agricultor·socio, producto, valor; Enter = otro renglón). Proveedor por defecto el que se llame exactamente INSUMO LISSETTE.
- Debajo «📋 Lo cargado a crédito»: `GET /fomentos/informe-proveedor/recientes` (entregas con CxP `fomento_credito` de los últimos 45 días + todo lo que aún se debe, con su saldo) y cuánto se le debe a cada agroquímico por socio. Se paga en Por Pagar como siempre.
- Pregunta abierta del dueño: subir la FOTO del informe para que el sistema la lea solo (IA). No hay nada configurado (ni SDK ni clave de Anthropic); se le explicó qué hace falta y se espera su respuesta.
- `POST /fomentos/informe-proveedor` (una transacción): cada renglón = entrega en el fomento + CxP `fomento_credito` al proveedor, del socio dueño del fomento, con la fecha del retiro. Sin caja. Renglón igual ya cargado (fomento+proveedor+fecha+valor+producto) se salta. Aviso LIMITE_FOMENTO una vez por informe. `GET /fomentos/para-informe` = fomentos abiertos de los socios visibles.
- Helper `porPagarDeCredito` compartido con la entrega a crédito de Fomentos. Prueba: `_qa-informe-agro.mjs` (copia, 9 ✅) y la pantalla probada en la copia.
- Todavía no hay «órdenes de retiro» con número (el dueño pidió por ahora solo cargar el informe).

## ▶ 08/12 · 🤝 Venta detalle «A su fomento»: elegir con qué socio es el fomento — PUBLICADO
- `fomento_socio_id` en POST /sales/retail (con `a_cuenta: FOMENTO`). Busca el fomento de esa persona con ese socio; si no tiene, se lo abre con ese socio. Si el arroz es de otro socio, queda la deuda entre ellos como antes (CxC del dueño del arroz ↔ CxP del socio del fomento).
- En la tarjeta: «🤝 ¿Con qué socio es el fomento?» (Automático / cada socio), solo en la caja de la Matriz. Prueba: `_qa-fomento-socio.mjs` (copia).

## ▶ 08/12 · 🏪 Fomento a crédito de proveedor + 🧾 Cheques por cobrar en Por Pagar — PUBLICADO
- Migración `20261169_cheques_y_fomento_credito.sql`: tabla `cheques_por_pagar` y `fomento_entregas.payable_id`.
- Fomentos › Registrar Entrega › «🏪 Crédito / Proveedor (Por Pagar)» (`credito_proveedor` en POST /fomentos/:id/entregas): suma al fomento SIN caja ni banco y crea la CxP al proveedor (reference_type `fomento_credito`, categoría FOMENTO_ENTREGA) del dueño del fomento; borrar la entrega cancela la CxP (409 si ya tiene pagos o un cheque pendiente).
- Por Pagar › detalle del acreedor › «🧾 Pagar con cheque» (`/cash/payables/cheques`): queda PENDIENTE con fecha de cobro, no baja la deuda. El aviso «Cheques por cobrar» sale arriba de Por Pagar (🔴 vencido / 🟠 hoy / 🟡 ≤3 días) y en la campanita (tipo CHEQUE, una sola vez por cheque). «✅ Cobrado: descontar» paga con `pagarCuentasEnGrupo` y medio BANCO (una sola vez, con FOR UPDATE); si se anula ese movimiento el cheque vuelve a PENDIENTE. No se puede comprometer en cheques más que la deuda.
- Prueba: `_qa-cheques.mjs` en la copia (22 ✅).

## ▶ 08/12 · 📦 Atajo «Estibada» de la Caja = pago al ESTIBADOR (ya no «Obra civil») — PUBLICADO
- Antes el atajo guardaba GASTO_OPERATIVO, que se llama «Obra civil / Gastos generales». Ahora (solo la Matriz) va por `POST /cuadrilla/pago-estibada`.
- Paga primero sus estibadas de venta pendientes (origen VENTA, de la más vieja a la más nueva, mientras alcance el monto).
- El resto se registra como estibada nueva suya (origen CAJA, a la tarifa de ESTIBADA). Todo sale en 1 egreso PAGO_MANO_OBRA.
- El campo «¿A quién se le paga?» pasa a ser «📦 ¿Qué estibador?», obligatorio.
- Al anular se borra la estibada CAJA y las de venta vuelven a pendiente (`nomina-reabrir.ts`). Probado en la copia con `_qa-estibada.mjs`.

## ▶ 08/12 · ✏️ Corregir en la hoja de la sesión: también egresos y 📅 la FECHA de cualquier movimiento — PUBLICADO
- Dueño: «a uno sí me sale corregir y a otro no; lo ingresé con fecha mal; que salga todo lo que se pueda corregir». En `CajaHoja.tsx` el ✏️ Corregir sale en ingresos y egresos (y 🔄 traslados); `CorregirIngreso.tsx` tiene 📅 Fecha. `corregirIngresoDeCaja` ya acepta egresos (detalle siempre, monto solo suelto).
- `services/fecha-movimiento.ts` + `POST /cash/movements/:id/fecha` (clave): mueve TODO lo que nació en la misma operación (mismo `created_at` exacto, comparado en TEXTO porque Date pierde microsegundos) en una lista de tablas de operaciones (+ `fecha` de fomento/campo/renglón y paid_at/issued_at), también en la caja del otro socio. Solo entre la apertura y el cierre de cada caja involucrada, nunca futura, sin meses cerrados. Probado en la copia: traslado (3 registros) y pago por socio CEYRO+STALYN (13 registros) ida y vuelta con la misma hora.
- Anticipo a un trabajador: ya existe en Caja › menú › «👷 Anticipo al personal» (y en Por Cobrar).

## ▶ 08/12 · ⏳ TODA venta va a Por Cobrar del dueño del arroz «por confirmar» — PUBLICADO
- Dueño: «que todas las ventas vayan directo a CxC del socio; el encargado le da de baja si ya pagó y a dónde entró». Respuestas: «Todas» y «Queda por confirmar».
- Al vender NO entra plata a ninguna caja: venta detalle (contado, en parte, «la recibió el dueño», arroz de otro socio), «Decidir después» (al asignar) y despacho de pedidos (efectivo, transferencia, cheque, tarjeta, parte). La venta nace CREDIT del dueño y su AR queda `por_confirmar` (EFECTIVO/TRANSFER/CHECK/MIXTO) con lo que dijo el cajero: `pc_efectivo`, `pc_banco`, `pc_caja_id`, `pc_dia` (migración 20261168). Fiado, a su cuenta y fomento siguen igual.
- `services/venta-por-confirmar.ts`: `dejarPorConfirmar`, `confirmarPagoDeVenta` (un `cobrarCuentasEnGrupo` por medio; caja del receptor —por defecto el socio de `pc_caja_id`—; si es otro socio = COBRO_POR_SOCIO + deuda entre socios; fecha = `pc_dia` si la caja ya estaba abierta, si no hoy con aviso). Rutas: `GET /receivable/por-confirmar` ({ventas, socios}), `POST /:id/confirmar-pago` {efectivo, banco, recibido_por?, fecha?}, `POST /:id/no-llego` (📝 No pagó). Anular venta sin caja: `POST /cash/dia/ventas/:id/anular` (clave; no si es de pedido o ya tiene cobros).
- Pantalla: `VentasPorConfirmar.tsx` en Caja (reemplaza «📲 Transferencias por confirmar») y arriba de Por Cobrar: ✅ Pagó (💵/🏦, ¿a qué caja entró?, día) · 📝 No pagó · 🗑️. Hoja del día: filas «⏳ por confirmar en Por Cobrar» (sin_gaveta `confirmar`), `por_confirmar {efectivo, banco, n}` para la pista del cuadre; el renglón de la hoja se guarda aunque no mueva la gaveta. Despacho ya no exige caja abierta.
- Probado en la copia: contado/banco/parte/de la Matriz/por asignar/3 pedidos → 0 movimientos de caja; confirmar 15 de 20 (queda 5 por cobrar), confirmar en caja de otro socio (2 COBRO_POR_SOCIO + CxP), no pagó, anular (venta/AR CANCELLED, inventario devuelto), anular ya cobrada → 409. vitest 319/319.

## ▶ 08/12 · 📒 Caja de cada socio igual a la de CEYRO + 💵/🏦/📊 y 🔄 Traslado — PUBLICADO (fases 1 y 2)
- Dueño: «la caja de ROVINSON igual a CEYRO». La «📒 Hoja del día» (`CajaDia.tsx`) se monta en TODAS las cajas (App.tsx: `cajaDelDia` ya no exige Matriz; el prop `matriz` = dueño de la caja). Saldos 100% aparte por caja.
- En caja de socio: nómina/máquina/socio (`SOLO_MATRIZ` en `cajaDiaGuardar.ts`) pasan a «otro»; la venta detalle sale del inventario del socio (sin «Decidir después»). 🚜 Egreso transporte desde un socio: `gasto-transporte.ts` acepta SOCIO (crea su `campo_clientes` tipo 'piladora') → Transporte le queda debiendo al socio. `caja-dia.ts` ruta: contexto transporte/operadores para todas.
- Pestañas 💵 Caja Efectivo / 🏦 Banco / 📊 Todo (se recuerda en localStorage `bascula-erp:caja-dia-medio`); al escribir 💵/🏦 (por defecto 💵). Cuadre solo contra la gaveta. Tipo «🔄 Traslado» (gaveta→banco o banco→gaveta) = `POST traspaso` de siempre; no cuenta como ingreso ni egreso: `totales.traslado_entra/sale`, `banco {anterior, entro, salio, traslado_*, disponible}` (null si la caja es solo efectivo), `FilaDia.banco/traslado`. Las dos patas del traspaso salen en UN renglón.
- Probado en la copia (qa_despacho): ROVINSON traslado $10 → gaveta 356.22→346.22, banco 0→10, «Salió $0 · 🔄 además $10 al banco»; Todo = 356.22 (💵 346.22 · 🏦 10). STALYN: gaveta 2,690.73 · banco 2,664.02. CEYRO sin cambios. vitest 304/304.
- Fase 3 PUBLICADA: botón ✏️ en cada fila r:/m: de la Hoja del día (con la clave, `puedeAnular`) → ventana Fecha / Descripción / Valor → `POST /cash/dia/filas/editar` (`services/editar-caja-dia.ts`, requirePermiso ANULAR). Descripción siempre (renglón: `detalle` + `replace` dentro del texto del movimiento). Valor y fecha solo si es suelto (sin reference_type, sin cuentas/socio/fondo) o un 🔄 traslado (las 2 patas), con la caja abierta y la fecha entre la apertura y hoy; la fecha mueve `created_at` (misma hora de Ecuador) y `caja_renglones.fecha`. Fomentos/ventas/cobros: «anúlalo y hazlo de nuevo». Bitácora: «✏️ Corrigió en la Hoja del día: fecha … · «…» → «…» · valor $ → $». Probado en la copia con el traslado de ROVINSON (10→15→07/12→08/12→10, saldos y descuadre 0 de vuelta).

## ▶ 08/12 · 📋 Paso 3 del arreglo de pedidos: «Plan del día», «Total para vender» con desglose y «🔁 Volver a ensacar» a mano — PUBLICADO
- Migración `20261167_reensacado_manual.sql` (tabla `reensacados_manuales`, aditiva). Servidor (`sacks.ts`, solo Matriz): `GET /sacks/reensacados` (últimos 40), `POST /sacks/reensacar` (`product_id`, `peso_lb`, `bultos`, `dueno_id?`, `destino_sack_id?`, `nota?`) y `POST /sacks/reensacar/:id/anular` (permiso ANULAR; se niega si los bultos nuevos o el suelto que dejó ya se usaron). Saca los bultos abiertos (FIFO, `reference_type='reensacado_manual'`), entra la marca destino en bultos enteros (floor(QQ×100/peso), misma calidad, no la misma marca+peso) y lo que sobra queda suelto en el arroz base; baja los sacos de la marca destino (con aviso de mínimo) y los sacos de ≥50 lb van a «Saco Usado (Arrocillo)» de la Matriz. Todo lleva `[reensacado-manual:<id>]` y el anular devuelve exacto. Kardex: «Reensacado a mano · bultos abiertos / entrada», «Reensacado anulado» (y «Reensacado · bultos abiertos / arroz suelto» para el del paso 1).
- `reensacado.ts`: el «Saco Usado» se busca solo en el catálogo de la Matriz (`accionista_id IS NULL`, SUBPRODUCTO).
- Inventario › 🧵 Sacos (solo Matriz): tarjeta «🔁 Volver a ensacar» (`VolverAEnsacar` en `SacosEmpacarConteo.tsx`): dueño, bultos llenos de la piladora (no los de allá), «Se llenan en» de la misma calidad o «Quedan sueltos», vista previa «= X QQ de 0.11 → N bultos de … · Y QQ sueltos · N sacos a «Saco Usado»», confirmación y «Últimos reensacados» con Anular.
- Cola de Despachos: «📋 Plan del día» (`PlanDelDia.tsx`, `calcularPlanDelDia`): con los pedidos sin preparar, por dueño (🏭/🤝) y por arroz, «el que llegue primero»: Ensacar (sacos), Abrir para reensacar, Traer de allá, Pilar (y qué pedidos esperan), Ya llenos · del suelto; al final «🧵 Sacos vacíos para ensacar» (⚠ si no alcanzan). Misma cascada que el servidor y la pantalla de crear.
- Inventario › «Total para vender»: por arroz «🍚 suelto · 🛍️ en bultos · 🚚 allá» y «🧾 N pedidos sin preparar: X QQ → ✅ libres Y QQ» o «⚠ faltan Z QQ (hay que pilar)» (`pedidosInv`: se carga `/orders` al abrir Inventario, porque `salesOrders` solo se refresca en Ventas).
- Probado en la copia (qa_despacho, STALYN): plan 0.11 = ensacar 98 Flor 100 lb, abrir 10 Oso 100 lb + 199 Flor 25 lb, ya llenos 52 Flor 100 + 200 Flor 25; Corriente = ensacar 160 Conejo 25. Total para vender 0.11 = 294.60 (38.10 suelto + 256.50 en bultos), 3 pedidos 200 → libres 94.60. A mano: 2 Oso 100 → 20 Flor 10 (sacos Flor 10 638→618, Saco Usado 100→102) y 1 Flor 25 → 2 Flor 10 + 0.05 suelto; los dos anulados volvieron exacto. vitest 302/302.

## ▶ 08/12 · 🧭 Paso 2 del arreglo de pedidos: al CREAR cada renglón dice de dónde sale — PUBLICADO
- Solo web-admin (App.tsx), el servidor no cambió. Nuevo `ventaEmpacado` (`GET /inventory/empacado` del socio que vende) y `planOrigenes(inventoryProductId, demandas)`: el mismo orden que al preparar, por pedido (`grupo`): primero TODOS los bultos listos de la marca+peso de cada renglón (piladora, luego allá) y después, renglón por renglón, suelto de la piladora → allá → 🔁 bultos de otra marca/peso (los que no piden los pedidos que siguen, los sacos más grandes, la misma marca) → 🌾 cáscara → «falta». Antes de este pedido se atienden los otros pedidos PENDING sin preparar del socio (`demandasOtrosPedidos`, por fecha de entrega y luego creación; «el que llegue primero»).
- Renglón de captura: «🧾 Otros pedidos sin preparar de este arroz: cliente N QQ … (= X QQ, van primero)», «🧭 Para Marca P lb, después de los otros pedidos: ✅ N bultos listos · 🧵 X QQ sueltos para ensacar (N sacos) · 🚚 X QQ allá · 🔁 X QQ en otros sacos (se reensacan) · 🌾 X QQ de cáscara por pilar» y «➜ Este renglón (q QQ, junto con lo que ya va en este pedido): …» (verde = listo, azul = reensacar, ámbar = pilar, rojo = falta). Subproductos: «📦 X QQ en bodega». Se quitó el «· comprometido» de la línea de cáscara (ahora lo dice la línea 🧾).
- Carrito: debajo del producto, `textoOrigen` del renglón («✅ … listos en bultos · 🧵 … se ensacan del suelto · 🚚 … de allá · 🔁 … reensacando otros sacos · 🌾 … hay que pilar»); la fila ámbar ahora es solo si de verdad sale de cáscara.
- Probado en la copia (qa_despacho, STALYN, sin guardar): Flor 100 lb 100 QQ → «🔁 64.60 · 🌾 35.40»; Flor 10 lb 30 QQ → «✅ 30.00»; Conejo 10 lb → «🧾 Gloria Medina 50 QQ», «✅ 0 bultos · 🧵 33.31 QQ (333 sacos) · 🔁 123.62», disponible 156.93; Polvillo → «📦 33.01 · 🚚 43.80 · 🌾 99.54», disponible 176.35. Números hechos a mano iguales.
- Paso 3 («Total para vender» con desglose, «🔁 Volver a ensacar» a mano y «Plan del día»): PUBLICADO, ver arriba.

## ▶ 08/12 · 🔁 Paso 1 del arreglo de pedidos: REENSACAR al preparar + la cola dice lo mismo que el servidor — PUBLICADO
- Dueño: «me está dando mucho problema, tanto al despachar o al crear… actúa tú como un profesional». Causa: al CREAR se cuenta todo el arroz base (cualquier marca/peso + cáscara), pero al PREPARAR solo servían los bultos de la misma marca+peso y el suelto; y cada tarjeta de la cola calculaba por su lado. Plan de 3 pasos aprobado; respuestas del dueño: turno «el que llegue primero» (sin reservas), «cuando está en otro saco y se necesita armar un pedido se reensaca», sacos abiertos «para ventas por libra o, si son grandes, para el arrocillo».
- Al preparar (`descontarInventarioPreparacion`, orders.ts), por arroz base: bultos llenos de la marca+peso pedidos (piladora, luego allá) → suelto de la piladora → lo de ALLÁ → **🔁 reensacar** lo que aun así falte → si falta, error de siempre (o negativo con «⚙️ Preparar igual», que nunca toca lo de allá). Lo de allá ahora se usa también a medias si con lo reensacado se cubre.
- `services/reensacado.ts`: `planReensacado` abre bultos ENTEROS del mismo arroz (otra marca u otro peso, solo la bodega de la piladora): 1.º los que no esperan otros pedidos pendientes sin preparar del mismo dueño, 2.º los sacos más grandes (menos bultos que abrir), 3.º la misma marca. `ejecutarReensacado`: OUT FIFO de la marca (`reference_type 'reensacado'`, `reference_id` = pedido, nota «🔁 Reensacado para el pedido X: N bultos de M P lb abiertos») + IN del arroz base suelto; sacos ≥ 50 lb → ENTRADA en «Saco Usado (Arrocillo)» (concepto con `[reensacado:<id>]`); los chicos no se cuentan (venta por libra). `deshacerReensacado` (dentro de `restaurarInventarioPreparacion`: revertir, cancelar, anular, despacho parcial) borra los movimientos y saca los sacos usados. Kárdex: «reensacado · PED-… · cliente».
- Cola (App.tsx, `planear(conAlla)`): mismo orden que el servidor; `SQL_LLENOS_DEL_DUENO` trae TODAS las marcas del dueño con `externo` (solo pedidos PENDING). La tarjeta dice «📦 Sale de bultos ya llenos», «🧵 Se ensaca del arroz suelto: N sacos de …», «🔁 Se reensaca: se abren N bultos de …», «⚠️ Otros pedidos esperan … entre todos piden X y hay Y: se despacha al que llegue primero» y, solo si de verdad falta, el cuadro ámbar con suelto/allá/reensacado/falta. «QQ disp.» = todo el arroz de la base (= Inventario: STALYN 294.60). Con «Sale de aquí» o «Preparar igual» calcula sin lo de allá. Toast «🔁 Se reensacó: …».
- Probado en la copia (copia nueva, usuario inventado qa_despacho, clave de corregir de prueba solo en la copia): EG03 → 10 bultos de Oso 100 lb, Saco Usado 100→110, 48 sacos Flor 100 lb, quedan 0.42 QQ sueltos; ↩ Revertir deja todo igual. QLB8 subido a 300 QQ (solo en la copia): reensaca 204.18 QQ de 4 marcas/pesos, «Preparar igual» deja −5.40 con la nota de negativo; revertir deja todo igual. 302 pruebas OK. El EG03 real NO se preparó.
- Falta (pasos 2 y 3): en la pantalla de CREAR, desglose por marca+peso (listos / suelto / otros sacos / cáscara y otros pedidos de ese arroz) con el renglón marcado por de dónde sale; «Total para vender» con desglose, «🔁 Volver a ensacar» a mano en Inventario › Sacos y «Plan del día» (qué ensacar y qué pilar).

## ▶ 08/12 · ⚙️ «Preparar igual (se está pilando)» cuando falta arroz — PUBLICADO
- Dueño (marcó «Despachar igual (EG03)»): si a un pedido le falta arroz pero ya se está pilando, que deje seguir. En la cola, la tarjeta muestra ahora el botón naranja «⚙️ Preparar igual (se está pilando)» en vez de «⏳ Pendiente de producción» bloqueado; pide confirmar («¿Preparar … aunque falten X QQ?», con hay/faltan por arroz base y de quién queda en negativo) y llama `PATCH /orders/:id/prepare` con `desde_piladora: true`, lo mismo que «⚙️ Sale de aquí» para lo de allá (2026-11-12). El servidor no cambió.
- Qué hace: primero salen los bultos llenos; del arroz base sale lo que hay y el resto queda NEGATIVO sin lote («Sin stock suficiente: queda en negativo (X QQ)») hasta registrar la producción; los sacos bajan como siempre; después «🚚 Despachar y entregar» como siempre. `prepararPedido(order, prepared, igual?)`: con `igual` no manda «ya llegó de allá».
- Probado en la copia con EG03 (usuario inventado qa_despacho): 50 QQ de 25 lb + 52.32 de 100 lb de llenos, 38.10 de Producto 0.11 y −9.58 en negativo; saldo del dueño −9.58. El EG03 real no se tocó. 302 pruebas OK.

## ▶ 08/12 06:19 · 📷 App v11.70: foto del camión con la cámara DENTRO de la app — PUBLICADA (OK explícito del dueño)
- Dueño: «tomo la foto del pedido y se me congela la app» (v11.69). Causa: la app de cámara de la CCIT TabS9+ (poca memoria) hace que Android cierre la báscula; al volver arranca de cero y se pierde lo escrito.
- Arreglo: `CamaraEnPantalla.java` (CameraX 1.4.2, ventana encima del panel, foto 4:3 guardada en un hilo aparte, Cancelar/ATRÁS, a los 10 s sin imagen ofrece «Usar la app de la cámara»), permiso CAMERA con aviso y «ABRIR AJUSTES». Va con lo de placas/nombre (a5f0486, 6f36cd9). Espejo `$S/bascula-app` **bb7add9**; los 8 archivos copiados a AndroidStudioProjects\BASCULA (respaldo de los de antes en `$S/respaldo-as-v11.69-1637`).
- Probado en el emulador a pedido del dueño («pruébalo ahorita»), SOLO contra la copia: `servidor-copia-emu.mjs` (clave de instalación inventada y `FOTOS_BASCULA_DIR` en el scratchpad: sin eso la copia escribe en C:\BASCULA-Fotos real), emulador reactivado solo en la copia, DNS cortado. Resultado: ~4 s por foto, lo escrito queda, salida S-000 001 de EG03 + 2 fotos llegaron a la copia, permiso negado 2 veces → ABRIR AJUSTES, foto derecha 960×1280, ~90–105 MB de memoria de la app. Arreglado en la prueba: título bajo la hora (tema Fullscreen → `Theme_Black_NoTitleBar`) y «entrega null» en la lista de pedidos.
- 19:50 (alarma 19:03, misma APK bb7add9, otra vez solo contra la copia): **foto del ticket principal** («Foto del camión (opcional)») → «1 foto lista ✓», cliente y placa siguen escritos; **girar** con la cámara abierta: la pantalla no gira, la app no se reinicia (mismo proceso) y la foto sale acostada 1280×960 y derecha (parada sale 960×1280); dar la vuelta completa con el formulario lleno no borra nada. El ticket de prueba NO se guardó (foto quitada y LIMPIAR): el emulador está unido al negocio «NEGOCIO DE PRUEBA» de Firebase y un ticket guardado quedaría en cola para subir. Detalle: en pantallas angostas el título de la cámara se corta sin «…» («…ticket que se está»).
- 08/12 (el dueño marcó «Publicar la v11.70» y «Arreglar el título»): título de la cámara en hasta dos renglones con «…» (espejo **56250bc**, visto en el emulador contra la copia). Compilada SIN `-PDEVICE_SYNC_KEY` (la clave de verdad está en el `gradle.properties` del espejo; por hash = la del ERP; la inventada no va dentro), firma 92da81b8… igual a v11.69, versionCode 261, sha256 642d502b…. Publicada 06:19: `backend/app-tablet/Bascula-v11.70.apk` + `bascula-update.json`; APKs viejas intactas; el ERP la ofrece (lee el json en cada pedido, sin reiniciar). `CamaraEnPantalla.java` copiado a AndroidStudioProjects.
- Falta: verla instalada en la tablet real (⋮ › Versión › «Buscar una versión nueva»; la 1.ª foto pide permiso de cámara) y la primera salida real con fotos en el ERP.

## ▶ 07/12 ~16:00 · 🚚 Cola de despacho cuenta los BULTOS YA LLENOS — PUBLICADO (4ae7fe0)
- Dueño: «estoy despachando una venta pero no me deja continuar y sí tengo producto». Pedido PED-20261207143805-EG03 (Daniel Zambrano, STALYN, 50 QQ Flor 25 lb + 100 QQ Flor 100 lb) decía «Faltan producir 111.90 QQ» y «⏳ Pendiente de producción»: la tarjeta solo miraba el arroz base suelto (Producto 0.11 = 38.10 QQ) y no los bultos de Flor ya llenos (`inventory_movements.sack_weight_lb`), que al preparar salen PRIMERO (`descontarInventarioPreparacion` + `services/empacado.ts`).
- Ahora `/orders` y `/orders/cola-global` mandan `llenos_dueno` (bultos llenos del dueño de las marcas del pedido, por peso, en FINISHED_GOODS o EXTERNO = las bodegas que mira `bultosLlenosDisponibles`) y en cada renglón `product_type` y `peso_saco`. La tarjeta (`pesoSacoDeLinea` = `pesoExplicito`) descuenta los llenos por marca+peso y solo el resto lo pide al arroz base; «QQ disp.» los suma; dice «📦 Sale de bultos ya llenos: …», cuánto falta por renglón, qué llenos sobran de otro peso («cambia el pedido con ✎ Editar») o «registra la producción».
- EG03 de verdad: 25 lb completo con llenos (sobran 78 QQ de 25 lb y 56.18 de 10 lb); 100 lb tiene 52.32 llenos + 38.10 suelto → **faltan 9.58 QQ** (el servidor también lo rechaza al preparar). Se le explicó al dueño las salidas: registrar la producción, o ✎ Editar ~10 QQ a 25 lb. «⚙️ Sale de aquí (se está pilando)» solo existe cuando parte está allá: extenderlo a cualquier faltante cambia su regla → preguntarle antes.
- Probado: SQL en solo lectura sobre la real (`$S/eg03-cola.mjs`) y pantalla en la copia (usuario inventado qa_despacho). 302 pruebas OK.

## ▶ 07/12 ~16:20 · 📅 Caja › Fomentos con el día en que se dio la plata — PUBLICADO (30d5d06)
- Dueño: «en la caja al ingresar un fomento no puedo colocarle la fecha que se le dio el dinero, fue unos días atrás». Antes `submitCajaFomento` mandaba siempre `fechaLocalIso()`.
- Ahora el formulario pregunta «📅 ¿Qué día se le dio la plata?» («¿Qué día pagó?» en el abono): `min` = día en que se abrió la caja, `max` = hoy, se pone naranja si es otro día, «Volver a hoy», y el botón dice «· del dd/mm». El servidor (`POST /fomentos/:id/entregas` y `/pagos` con caja) valida con `fechaValidaDeCaja` y pasa el movimiento a ese día con `fecharMovimientosDeCaja` (también la entrega de la Matriz por un socio y el banco espejo). La entrega corre gasto adm. desde ese día. La siguiente vuelve a hoy.
- Probado en la copia (`$S/qa-fomento-fecha-b.mjs`): entrega 03/12 y pago 04/12 quedan ese día en fomento y en caja; 28/11 (antes de abrir) y 20/12 (futuro) → 400; hoy igual que antes; Matriz→fomento de ROVINSON 02/12 OK.

## ▶ 07/12 tarde · ✏️ Corregir un ingreso mal hecho sin anularlo — PUBLICADO (9447b25)
- Dueño: «SI SON LA MISMA PERSONA (LENI y LENIN)… en los movimientos de la caja ¿se podría ser editable por algún ingreso mal hecho?». Antes solo se podía Anular y hacer de nuevo (motivos reales de anulación: «ESTA MAL LA DESCRIPCION», «PRECIO MAL COLOCADO», «SE ENVIO MAL AL BANCO»).
- Hoja de siempre: botón «✏️ Corregir» en cada ingreso vigente y en las fiadas / «la recibió el dueño» (no en POR_ASIGNAR, a cuenta de agricultor/fomento, traspasos, banco, arqueo ni anulaciones). Solo con la «🔒 Clave para corregir» abierta, como Anular (el backend usa `requirePermiso("ANULAR")`). Componente `components/CorregirIngreso.tsx`.
- Qué corrige (`services/corregir-ingreso.ts`): **cliente** de una venta detalle (`POST /sales/:id/cambiar-cliente`, mismo `resolverClienteVentaDetalle` del mostrador): venta + su CxC + textos que lo nombran (cobro en caja, abonos, «se lo debes» CxC/CxP), sin tocar nombres de socios; si el cliente viejo quedó sin nada en ninguna tabla con FK a customers y era RETAIL sin cédula/teléfono/dirección, se borra del directorio. No: ventas de pedido, a cuenta agricultor/fomento, CxC cruzada con socio, fiada → consumidor final. **Detalle** de cualquier ingreso y **monto** solo de ingreso suelto (sin reference_type, sin renglón de la Hoja del día, sin cuentas ligadas) con la caja ABIERTA (`POST /cash/movements/:id/corregir`; deja «✏️ monto corregido el dd/mm: $X → $Y»). La bitácora (audit_logs.summary) guarda antes → después.
- Al escribir un nombre que no está en la lista, avisa «¿Es LENIN?» (`parecidos`), para no crear otro repetido.
- Probado en la copia (`$S/prueba-corregir-a/b/c.mjs`, usuarios inventados qa_fiado/qa_cajero y clave de corregir de prueba solo en la copia): cajero sin clave 403; LENI→LENIN; nombre nuevo y de vuelta (se quita el sobrante); monto en venta 409; egreso 400; otra caja 404. 302 pruebas OK.
- Dato real, orden del dueño: venta VEN-20261207182756-SCGB y su CxC de $5 pasadas de LENI a LENIN (ahora debe $15 a STALYN) y LENI quitado del directorio (`$S/unir-leni-lenin.mjs`, respaldo 1512, bitácora «Claude (orden del dueño)»).
- Después, a pedido del dueño — PUBLICADO (b205086): el formulario de 🛒 Venta Detalle también avisa «⚠️ «LENI» no está en la lista. ¿Es LENIN?» (un toque lo elige; `components/nombresParecidos.ts`, compartido con ✏️ Corregir). Y la última columna de la Hoja de siempre ya no se sale («se sobresale la parte marcada»: con la clave abierta o Efectivo/Banco, «Anular»/«Guardar» quedaban afuera con barra de lado; el tema sube los botones a 14 px): columna 164 px y los botones bajan de línea dentro de la celda. Medido en la copia a 1366 y 900 px: sin desborde.
- Pendiente posible: ✏️ Corregir en la 📒 Hoja del día y en egresos (solo se pidió ingresos).

## ▶ 07/12 tarde · 📝 Ventas detalle FIADAS en la «Hoja de movimientos de la sesión» — PUBLICADO (ce3862a)
- Dueño: «no me aparecen los movimientos de las ventas a detalle». Eran LENIN $10 (polvillo) y LENI $5 (0.11), fiadas desde la caja de CEYRO con arroz de STALYN: una fiada sin abono no deja movimiento de caja y nada la ligaba a la sesión (solo las «a cuenta» de fomento/agricultor tenían `sales.caja_origen_id`).
- Ahora `verEnHojaDeCaja` (sales.ts) liga a la caja donde se anotó: fiada (`venta_a_cuenta` FIADO + `pagado_al_vender`), «La recibió el dueño» (DUENO) y la «Decidir después» fiada al asignarla. `GET /cash/registers/:id/sin-caja` las devuelve (fiada = lo que quedó debiendo; su abono sigue siendo su propia fila) y también las «Decidir después» fiadas sin dueño todavía (POR_ASIGNAR). La hoja las muestra sin mover el saldo con la nota de `components/ventaSinCaja.ts` («📝 Fiado: quedó debiendo $X a Y · no entra plata», «ya pagó todo» / «hoy debe»); el buscador de la hoja encuentra «fiado».
- Migración 20261166 (respaldo 1350): ligó las 5 fiadas que ya había — LENIN, LENI, JACOBO MACIAS $79.25 y MORA $45 (02/12, cargadas por script: se ligaron por el aviso «CEYRO vendió arroz tuyo fiado») en la caja de CEYRO; STALYN MARIN $46 (04/12) en la de STALYN. Probado en la copia por API y en pantalla (`$S/prueba-fiado-hoja-*.mjs`, usuario inventado qa_fiado solo en la copia).
- 📒 Hoja del día también, a pedido del dueño («SI PONLA») — PUBLICADO (1f8e998): `ventasSinPlata` (caja-dia.ts) trae las mismas ventas del día y `armarFilas` las agrega como «desde otro módulo», efecto 0, `sin_gaveta` fiado / dueno / cuenta, justo después de lo último registrado antes de su hora. Las escritas en la propia hoja ya son su renglón (refs `sales`/`por_asignar`, también después de asignarlas) y no se repiten. Probado en la copia: 07/12 LENIN y LENI; 02/12 JACOBO y MORA con la gaveta igual ($626.99, descuadre 0). Pruebas en `caja-dia.test.ts`.

## ▶ 07/12 · Revisión de la app de báscula (590 tickets) y 3 mejoras pedidas por el dueño
- Revisión con datos reales: Bajada X completa desde el corte #577; nombres = ERP en 56/68 tickets desde 15/11 (el resto los enlaza el ERP); placas de la flota propia exactas (GGR-149 72, GHK-553 95); 18 placas sin guion y 21 pares con una letra cambiada; calificación NO se autollena (59% de acierto con el mismo cliente y afecta el pago). Scripts `$S/uso-tablet*.mjs` (solo lectura).
- ARREGLADO y PUBLICADO (e48fd2f): `ensureBasculaDespachos` era bandera booleana → dos peticiones juntas (/orders y /orders/cola-global) chocaban en CREATE TABLE (23505 pg_type, 07/12 9:36, la cola dio error). Ahora promesa compartida por proceso que se reintenta si falla (prueba con base de mentira).
- PUBLICADO (d43b1b2): 🔔 aviso «🚚 Salió el camión del pedido PED-… · X QQ · ✓ cuadra / sobran / faltan» (todos los camiones del pedido vs lo pedido, ±0.5 QQ = `TOLERANCIA_QQ_SALIDA`) a la MATRIZ y al socio dueño del pedido, solo la 1.ª vez que la salida llega completa (reenvíos/correcciones/versión vieja no avisan); sin pedido avisa a la Matriz. Tipo SALIDA, referencia sales_orders (abre la Cola). `notificar` acepta cualquier cliente con query. Probado en la copia (`$S/prueba-aviso-salida.mjs`).
- App v11.70 (261) EN CÓDIGO, SIN COMPILAR (espejo `$S/bascula-app` a5f0486 + 6f36cd9; NO copiada a AndroidStudioProjects): `Placas.java` (guion LLL-DDD(D), «RBR-0905» = «RBR-905», «¿Es GSO-5128?» si cambia 1 letra de una con ≥2 pesajes; PlacasTest 5/5 con javac) + MainActivity: `placaParaGuardar`/`clienteParaGuardar` (alias del ERP → nombre oficial), aviso tocable `tvAvisoPlaca`, aviso «✔ Se guarda como …», advertencia al guardar, sugerencias con el nombre oficial, «Sus placas» por persona (`personaDe`). Solo cambia lo que se escribe: un ticket guardado cuya placa/nombre no se tocó queda igual (si no, el ERP lo marcaría «cambioPosterior»).
- 07/12 ~16:40: compilada, probada y copiada a la fuente junto con la cámara dentro de la app (ver arriba). Falta publicar SOLO con el OK del dueño.

## ▶ 05/12 · Caja del sábado cargada el 07/12 (`caja-0512.mjs`) — gaveta CEYRO $544.00 = hoja
- Ventas «por asignar» (orden del dueño): polvillo 14 lb a $0.50/lb $7, 5 QQ polvillo $70, conejo 40 lb a $0.25/lb $10 → falta adjudicarlas a quien tenga stock (CEYRO solo tiene 2.4 QQ de polvillo; conejo solo STALYN).
- Egresos: cinta+amarras $10 (GASTO_OPERATIVO), reflector/foco $15 (Planta · PILADORA/OTROS), comida $14 y merienda $12.50 (ALIMENTACION), internet $33.50 (SERVICIOS_BASICOS), bajada de carro JONATHAN $6 que faltaba (lo recibió VICTOR; PAGO_MANO_OBRA por SQL porque la categoría está desactivada para movimientos sueltos), fomento HARRY PLUAS $50 de ROVINSON (pasó el límite, confirmado).

## ▶ 04/12 noche · 🚚 Salida de pedidos en la báscula (app v11.68 + ERP) — ERP, v11.68 y **v11.69 PUBLICADOS** (app-tablet, misma firma)
- Fórmula del dueño: el camión que retira un pedido se pesa VACÍO al entrar (queda en espera) y LLENO al salir. QQ = (lleno − vacío) × 2.2046 ÷ 100. Serie aparte `S-000 001…`; elige el pedido del ERP (o «Sin pedido»).
- App: `SalidaPedidos.java` (guardado en prefs `salida_pedidos`, NO en Room ni en la nube) + pantallas en MainActivity (menú «🚚 Salida de pedidos») + rama `esSalida()` en las 4 impresoras y en la imagen de WhatsApp. Espejo `scratchpad/bascula-app` commit cd6306e; copiado a AndroidStudioProjects. Probado en emulador: 4500 → 6768 kg = 50.00 QQ, ticket e imagen bien.
- ERP: tabla `bascula_despachos` (`services/bascula-despachos.ts`), `GET /api/bascula/pedidos`, `POST /api/bascula/despachos` (credencial del equipo, idempotente por número; una versión vieja no pisa). Pedidos traen `bascula` y la web muestra «⚖️ Báscula: X QQ · pedido Y · ✓ cuadra / sobran / faltan» (±0.5 QQ) en la cola y el modal de despacho (`PesoBascula.tsx`).
- v11.69 (260, pedido del dueño): el camión VACÍO solo se guarda (sin imprimir; un solo ticket al salir lleno) y «📷 Foto del camión» opcional (hasta 4) en vacío, lleno y detalle. Fotos en filesDir/fotos_salida/<S000001>, se suben a `POST /api/bascula/despachos/fotos` después de la salida; ERP tabla `bascula_despacho_fotos` (misma carpeta C:\BASCULA-Fotos, la limpieza diaria las cuenta), web 📷 en PesoBascula vía `/orders/bascula-fotos/:numero` y `/orders/bascula-foto/:id`.
- 07/12 10:36 · **v11.69 PUBLICADA** con OK del dueño (`Bascula-v11.69.apk`, sha256 d3792877…, misma firma 92da81b8…; manifiesto anterior en `$S/bascula-update-11.68.json`). La APK se arma en el espejo `$S/bascula-app` (app/build/outputs/apk/ceyro/debug), no en AndroidStudioProjects. A esa hora la tablet real (CCIT TabS9+) tenía 11.68, sin pendientes, y `bascula_despachos` seguía vacío: todavía no se ha pesado ninguna salida real.
- 07/12 · El emulador de pruebas (`Google sdk_gphone64_x86_64`) se había registrado el 04/12 en el ERP REAL (solo leyó pedidos: 0 tickets/salidas/fotos). Desactivado a pedido del dueño (respaldo 1037; mismo UPDATE que «Configuración › Estado del sistema»). Para probar con el emulador hay que apuntarlo a un servidor de la COPIA y reactivarlo SOLO allí.
- Pendiente: ver la v11.69 instalada en la tablet real (⋮ › Versión › «Buscar una versión nueva») y el primer envío real (pesaje + foto) tablet→ERP.

## ▶ 04/12 · Órdenes del dueño
- **💵 Caja 04/12 CUADRADA con la hoja ($598.00) y semana pagada** (dueño: «haz todos los pagos y que la caja cuadre»; respaldo 1927, `pagos-0412.mjs`): anticipo TINTON $10 anulado (va dentro del pago de JOSE) con ajuste −$10 → TINTON neto $103.90; polvillo de la pilada 04/12 ($9.75) y bajada del ticket #900 001 ($1.73) quedan para la próxima semana; préstamo HUGO $20 como INGRESOS_VARIOS (sin cuenta: falta saber en qué sentido); fomento LEONEL $120 a ROVINSON URBANO LEONEL; quincena STALYN MARIN $140 + cobro por socio $46 de su CxC en OP STALYN (le quedan $2: venta $48 vs $46 de la hoja); JOSE cobró sin descontar su anticipo $3; redondeo $0.04 INGRESOS_VARIOS. **Correcciones del dueño** (respaldo 1944, `correc-0412.mjs`): anticipo JOSE $3 saldado sin caja (lo pagó por la cuadrilla); fomento LEONEL movido a MONO LEONEL; venta a STALYN MARIN a $46 (precio del día que compró) → su CxC en cero; HUGO $20 = pago de una deuda suya con CEYRO que no estaba en Por Cobrar.
- **🧺 Estibador cobra las ARROBAS a $0.25/QQ** (dueño 04/12, su Excel PILADORA: estibador = QQ 100 LB×0.10 + @×0.25 + arrocillo×0.10; pilador (QQ+@)×0.15 igual): `qqArroba` = QQ en sacos de 25 y 10 LB (processing.ts y datosNominaBorrador), tarifa `estibador_per_saca` (Config: «$ por QQ en arroba»). Semana 28/11–04/12 cuadrada con la caja (respaldo 1811, `planta-semana1.mjs`): CUCA $105.50, TINTON $116.90 − anticipos $13 = $103.90, JOSE $42.50 (ajuste_manual «Excel PILADORA 28/11–04/12»); LOTE 4 borrador TINTON 9.50→21.50; PROC-…TGED (91.18 QQ, piló después de la hoja) pasado a work_date 05/12. JOSE tiene anticipo $3: en «Pagar la semana» desmarcar su descuento para pagar $42.50. Caja 04/12: registrados poste batería, agua y 5 gastos de Transporte (respaldo 1721, `caja-0412.mjs`); faltan HUGO $20, LEONEL $120, quincena STALYN MARIN, bajada MELANY, polvillo 04/12 de la cuadrilla (esperan respuesta).
- **💸 Pago directo a un acreedor de Transporte** (dueño 04/12: STALYN paga a LOZANO lo que le debe a Transporte): en Por Pagar, grupo de Transporte (todas campo_servicio), «¿A quién se le entregó la plata?» → `a_acreedor_transporte` en /cash/payables/pay-group. Sale de la caja del socio; en Transporte, por CRUCE PILADORA: entrada al servicio + salida a la CxP del acreedor (cliente = el socio, neto 0), `referencia = cash_movements:<id>` (`services/pago-acreedor-transporte.ts`). No deja pagar más de lo que Transporte le debe al acreedor. Anular el pago en Caja borra los dos lados (la Por Pagar vuelve por el disparador). No reversar esos movimientos desde Transporte.
- **🟤 Llenado de polvillo → hoja de la CUADRILLA** (dueño 04/12 «ponlo junto a la hoja de cuadrilla como mi Excel»): Producción ya NO crea worker_payments POLVILLO (ROLES_PILADA = PILADOR, ESTIBADOR). `sincronizarPolvilloCuadrilla` (cuadrilla.ts) deja 1 fila sin pagar origen PILADA momento POLVILLO, labor LLENADO POLVILLO TUNEL, trabajador = cuadrilla por defecto, referencia = borrador (milling_draft) o proceso; al finalizar `moverPolvilloCuadrillaAProceso`; descartar/anular `quitarPolvilloCuadrilla` (bloquea si ya se cobró). Filas PILADA no se editan a mano. Campo «Encargado de llenar polvillo» reemplazado por aviso. Migrados 7 pagos pendientes ROBERTO/JOSE ($37.10) a la cuadrilla (respaldo 1652): polvillo semana $78.97 (01–03/12 = $69.22 = Excel; 04/12 $9.75); cuadrilla pendiente semana $361.59.
- **Anticipos de la cuadrilla 04/12** (dueño): ROBERTO $10 y LENIN $5 = comida; JOSE $13 = cuenta que le debía a CEYRO (no estaba registrada). cuadrilla_advances SIN movimiento de caja. Neto cuadrilla $361.59 − $48 (con VICTOR $20) = $313.59 = Excel $303.84 + polvillo 04/12 $9.75. Por confirmar: si el gasto «COMIDA · ALMUERZO» $15 del 01/12 fue esa comida.
- **CECILIA SUELDO** (Por Pagar saldo_inicial $8,757): ahora con `categoria = PAGO_MANO_OBRA`; `categoriaDePagoCxP` respeta el rubro también en saldo_inicial, así cada abono cuenta como «Sueldos» del mes en que se paga (respaldo 1349).
- **Pago al personal semana 27/11–04/12 cuadrado con el Excel ($351.84)**: polvillo faltante $41.87 cargado a la CUADRILLA (27, 28, 30/11 y diferencia 01–03/12); ROBERTO/JOSE siguen con su polvillo por pilada ($27.35). Anticipos: VICTOR $20 = cuadrilla_advances (CUADRILLA · VICTOR · zapatos) y TINTON $10 anticipo al personal, ambos de la caja CEYRO. Respaldo 1635.
- **Venta detalle «¿Quién lo embarcó?»** (dueño 04/12): CUADRILLA (sugerido desde 10 QQ, `QQ_CUADRILLA`), ESTIBADOR (nombre, sugiere TINTON) o «se lo llevó él»; crea cuadrilla_entries ESTIBADA origen VENTA momento DETALLE (referencia = venta). Se borra solo si la VENTA se anula (anular solo el cobro = vuelve a deber, la estibada queda). ANIBAL 04/12 +$5 (ajuste_manual, túnel 1 recalentado); los otros $5 llegan cuando el túnel 2 de LOZANO+ORTEGA tenga inicio 04/12. Túnel de LOZANO+ORTEGA queda en 2 (dueño).
- **Cuadrilla semana 27/11–04/12 cuadrada con «CUADRILLA DICIEMBRE.xlsx»** (respaldo 1542): 21 renglones manuales ($200.26, notas «Excel CUADRILLA DICIEMBRE (cargado 04/12/2026)»); total sin polvillo $282.62 = Excel. Polvillo se queda por persona (Producción). Bajada 587 con SN; anticipo «TINTO» → TINTON. Pendiente del dueño: QQ de polvillo por pilada, anticipos VICTOR $20 / TINTON $10 (no están en caja), $3 de JOSE y TINTO duplicados en caja (anticipo + gasto), túnel de LOZANO+ORTEGA (Excel 1, sistema 2), estibada automática en venta detalle.
- **Anticipo al personal**: la lista muestra también la gente de nómina (`GET /labor/nombres-nomina`: worker_payments 120 días + admin_staff activos) con «👷 en nómina»; el anticipo queda a nombre de un cliente con ese nombre y la nómina lo descuenta por nombre (TINTON = estibador).
- **Pilada a socios (04/12, Excel de STALYN)**: tarifa pareja $3.75/QQ (Tarifario PILADO de ambos socios 4.50→3.75), SIN recargo por saco (los sacos se cobran al despachar); se cobra lo MAYOR entre QQ en blanco y QQ de cáscara = kg ÷ 45.36 (`KG_POR_QQ_100LB`). Selectada $0.75 solo en 0.11, aparte (CxP del socio a JACOBO), ya no se resta de la pilada. Las 5 piladas de STALYN recalculadas: $1,301.24 → $1,276.47; $24.77 pagados de más volvieron a su saldo a favor (queda $1,129.72). Respaldo 1434. Clientes externos siguen con kg ÷ 100 + %.
- **Venta detalle a fomento sin fomento** (FELIPE SALTO): «🌱 Abrir fomento y cargar» abre un fomento con el DUEÑO del arroz (cuadras 0, renta 0.07, nota «completar cuadras») y la venta es su 1ª entrega; las siguientes se suman a ese mismo. «Cargar a su fomento» se apaga con «Decidir después» (hay que elegir de quién es el arroz).
- **Transporte ↔ Matriz:** `services/campo-compensar.ts` cruza solo (al nacer cada deuda Matriz↔Transporte) por CRUCE PILADORA; aplicado 04/12: $106 → CEYRO debe $1,687.37. Por Cobrar agrupa `campo_cxp` como «Transporte y Cosechadora». Deudas de socios NO se cruzan solas.
- **💈 Abono por pilada (socio)** (Caja › Más operaciones, solo Matriz): `services/abono-pilada.ts`; paga la pilada y el excedente queda en par `anticipo_pilado` (CxP Matriz / CxC socio, ref = movimiento de la Matriz); cada pilada nueva lo consume (processing.ts y pilado.ts). Anular solo si no se usó.
- **Pilada socio:** mínimo por rendimiento kg cáscara ÷ 100 (sin %). **Corriente** no paga selectora; corregidas 3 piladas de STALYN (+$138.47, selectora anulada).
- **Ventas a cuenta** (fomento/agricultor) se ven en la hoja de la sesión: `sales.caja_origen_id`, GET `/cash/registers/:id/sin-caja`.
- **✏️ Gasto real** (fila de egreso en Caja): corrige ESE gasto a lo realmente gastado (liquidar con `corregir: true`; vale sin referencia o con `equipment_maintenance`). La diferencia vuelve/sale de caja, sin otra fila. El 🔁 sigue creando uno NUEVO. Pendiente del dueño: «DANIELA · INYECCION» $10 + duplicado $3.60 (CEYRO, 04/12).
- **Venta detalle:** el comprador dice «Agricultor · Fomento con ROVINSON» y el aviso nombra a qué fomento va.
- Nómina › «Pagar la semana» descuenta los ANTICIPOS AL PERSONAL (Por Cobrar, de la Matriz) por NOMBRE igual al de la nómina: hasta lo que cobra, lo más viejo primero; casilla para no descontar; en el recibo. La gaveta mueve solo la diferencia (egreso de mano de obra completo + ingreso COBRO_CREDITO del anticipo). El «Pagar» suelto por persona NO descuenta.
- Socios: renombrar (Config › Accionistas registrados › Editar) usa `services/renombrar-socio.ts`: cambia campo_clientes/campo_cxp/campo_partes (Transporte reconoce al socio POR NOMBRE), tarifario, saldos iniciales y textos guardados; protege nombres de personas que lo contienen (STALYN MARIN). audit_logs no se toca. cajaDiaLeer.ts aún reconoce «op staly…/rovinson» escrito en la hoja.
- FELIPE SALTOS $360: categoría FOMENTOS (no es gasto) con respaldo `respaldo-bascula_erp-20261204-1103.dump`.
- Recalentado: a los socios NO se les cobra; al cliente externo lo mismo que una secada (tarifa Secado granel/saco según el empaque de salida). Ya no hay tarifa aparte en Config (la columna `recalentado_servicio_per_qq` queda sin uso). Probado en la copia 16/16.
- Sacos: mínimo 200 en todas las marcas (ISABELA mantiene 1000/500). Respaldo antes: `respaldo-bascula_erp-20261204-0833.dump`. Varias ya están debajo (Oso 10 LB, Lira Azul 25, Saco Negro, Saco Usado, etc.): avisarán en la próxima salida.
- ROVINSON polvillo −12.35: dejarlo así hasta que ROVINSON tenga arroz y devuelva ese polvillo.
- PesaYa: la APK firmada `Documentos\PesaYa\PesaYa-v1.0.apk` (2/12 22:22) tiene el mismo código que la última compilación; instalada en emulador limpio: bienvenida → «Prueba: 15 días» → ticket #000 001 guardado (83 QQ) y visto en Historial.

## ▶ 04/12 · 🩺 Control de integridad lleva a la pantalla del problema — PUBLICADO (9026db4)
- `web-admin/src/components/integridadDestino.ts`: módulo/regla → pestaña (sub `cfg:<tarjeta>` abre esa tarjeta de Config). Regla nueva en `consistencia.ts` ⇒ revisar que su `modulo` tenga destino.
- Tarea «Hoy» (sub `integridad`) → `irAProblemaIntegridad()`: abre el PRIMER control que falla y avisa cuántos más. En Estado del sistema cada falla tiene «Ir a corregir →» y el detalle en tabla.
- Revisión completa 04/12: tsc ok, 284 pruebas ok, base real solo con ROVINSON polvillo −12.35. Arreglado: el «Tipo de arroz» ya no queda en Recalentado después de guardar.

## ▶ 04/12 · 🔥 Recalentar arroz ya seco (tendal o túnel) — PUBLICADO
- SIN formulario aparte (el dueño: «llenarlo 2 veces como que no da»): los lotes secos sin pilar (secado terminado, saldo
  inicial o «solo pilada»; GET /process-flow/drying/recalentables) se eligen en «Tipo de arroz → 🔥 Recalentado» de cada túnel
  y del tendal (la lista muestra solo ese arroz; cada lote trae su tipo) como «🔥 Recalentar lote …» (id `REC:` en App.tsx, `entradasSecadoras`). Al guardar ese túnel/tendal, los tickets van por
  /drying/batch o /drying-tendal y el arroz seco por POST /drying/recalentar con la misma fecha, hora, secador y humedad.
  Puede entrar a un túnel que se está llenando en la corrida (assertTunnelCompartible).
- Es OTRO drying_tunnel_reports del MISMO lote (`recalentado = true`, `recalentado_de` = secado original o NULL; migración
  20261164). No crea lote ni toca inventario; conserva el peso (respuesta del dueño: no se vuelve a pesar). Lotes a mostrar = los
  del original (`COALESCE(recalentado_de, id)`), o el lote mismo si no hay.
- Túnel: entra al reparto de combustible del motor, hereda la corrida, secador por su día y cuadrilla llenado+botada (sí cobran
  otra vez). Tendal: la cuadrilla cobra «RECALENTADO TENDAL» ($1/QQ) con el día que se tendió. Se finaliza en «Secados guardados».
- Servicio: CxC `recalentado_service` (reference_id = id del recalentado) con la tarifa de planta `recalentado_servicio_per_qq`
  (Config › Tarifas, «🔥 Recalentado»). EN 0: el dueño todavía no la sabe → no se cobra hasta que la ponga.
- Mientras se recalienta, el lote no sale para pilar (`en_recalentado`; processing `assertSinRecalentar`); el registro del
  recalentado nunca se pila. «✕ Deshacer recalentado» (clave) si no se repartió combustible ni se pagó nada. Reabrir túnel ya
  no anula el cobro de secado del lote por un recalentado.

## ▶ 04/12 · 🧵 Sacos por acabarse — PUBLICADO (060353c; si no le gusta: `git revert 060353c` y CIERRA)
- Al BAJAR sacos (marca-produccion.moverSacosMarca, sacos.registrarSalida, /sacks/empacar sin «ya estaban llenos», salida manual)
  `services/sacos-alerta.ts revisarMinimoSaco`: si stock <= stock_minimo (>0) → cabecera `X-Avisos-Sacos` (http/avisos-sacos.ts,
  AsyncLocalStorage) que api.ts convierte en evento `avisos-sacos` → toast amarillo; campanita (tipo SACOS) solo al CRUZAR.
- El admin toca una presentación del tablero de Sacos para poner su mínimo (PATCH /sacks/:id stock_minimo). Hoy casi todas en 0 = sin aviso.

## ▶ 03/12 noche · 🏦 Cuota de préstamo del banco pagada por OTRO socio — PUBLICADO
- Por Pagar › Préstamos del banco › Pagar cuota: «¿Quién pagó?» (`pagado_por` en `/prestamos/:id/cuotas/:cuotaId/pagar`).
  Sale de la caja abierta de ese socio como PAGO_POR_SOCIO (por_cuenta_de = dueño, reference prestamo_cuota); el interés
  sigue en el resultado del dueño (se cuenta por la cuota). Baja lo que el socio le debía al dueño y el resto es deuda
  `pago_por_socio`. Anular el egreso en Caja: cuota PENDIENTE (revertirMovimientoDePrestamo) + anularPagoPorSocio.
- Inventarios de STALYN y CEYRO cuadrados con el Excel STOCK del 03/12 (JACOBO/MORA eran arroz de STALYN; GOYA = 1.58 QQ 3/4 + 0.27 fino).

## ▶ 03/12 noche · 👷 Anticipos al personal + caja CEYRO cuadrada con el Excel DICIEMBRE — PUBLICADO
- RESUELTO 04/12: FELIPE SALTOS $360 (3/12) fue DEVOLUCIÓN de un fomento viejo que se le cobró 2 veces (antes del sistema): queda como salida de la caja de CEYRO.
  persona» (`registrarPrestamoPersona` con `anticipo: true`): referencia `anticipo_personal`, categoría `ANTICIPO_PERSONAL` (no es
  gasto; migración 20261163). Se cobra o se da de baja en Por Cobrar; al anular el egreso en Caja se anula la cuenta.
- Datos reales (scripts `caja-0203.mjs` y `caja-0203b.mjs`, respaldos 18:38 y 22:22): gaveta de CEYRO 624.24 / 626.99 / 40.54 = Excel.
  ANGIE $43, JOSE $3, TINTO $3, DANIELA $8 en Anticipos al personal; JACOBO MACIAS $79.25 y MORA $45 fiados del 2/12 (Por Cobrar,
  arroz de CEYRO); 1.85 QQ de 3/4 de GOYA comprados al inventario de CEYRO; SLAITER $2 = DEVOLUCION_VENTA; MARGARO ya pagó.
- PENDIENTE: FELIPE SALTOS $360 (3/12) sigue como «gastos varios»: el dueño dice que es fomento, pero no tiene fomento creado
  (¿de qué socio, cuántas cuadras, es entrega o devolución?).

## ▶ 03/12 · Despacho: «💵 Pagó solo una parte» (efectivo parcial → resto Por Cobrar, `pagado_ahora`); flete de venta $1/QQ por defecto, aviso >$3/QQ, tope $10/QQ (`FLETE_MAX_POR_QQ`) — PUBLICADO (eeeba52). Flete real de Geovanny Cujilema corregido $2,500 → $50. Geovanny: cobro de $2,405 anulado y abono de $1,200 en efectivo registrado (debe $1,205).

## ▶ 03/12 · ✏️ Corregir precio de una venta en Historial de ventas (clave para corregir; ajusta venta, pedido y Por Cobrar) — PUBLICADO (5dc7181)

## ▶ 03/12 · Por Pagar por día de báscula, «Ya estaba pagado», pago en dos partes y «¿Quién recibió la plata?» — PUBLICADO (ce274e5)
- Por Pagar mes a mes: fecha/mes de la fila = día en que se PESÓ el ticket (raw_payload.fecha), nunca después de que nació la cuenta (`FECHA_FILA_CXP`).
- Liquidación única: «🧾 Ya estaba pagado (no mueve caja)» (clave para corregir + comentario, `/payables/ya-pagado` → `saldarSinCaja`) y
  «🤝 Otra parte la pagó otro socio» (`otra_parte` en `/payables/pay-group`; si la caja del que paga es solo efectivo y fue transferencia → pagado con banco).
- Venta detalle con arroz de otro socio: «💵 La recibió STALYN» (`cobra_dueno`) = venta en la caja del dueño. La fecha de la venta ya NO se queda puesta.
- Datos reales arreglados con orden del dueño (respaldo `respaldo-bascula_erp-20261203-1432.dump`, script `arreglo-0312.mjs`):
  JHANET pasó a la caja de STALYN; AYALA de 02/12 a 03/12; MARGARO $1,048.39 sin caja; LENIN del Excel anulada (repetida con ticket #586);
  MARGARO $3,015 = $1,000 banco STALYN + $2,015 transferencia CEYRO (se descontó de lo que CEYRO le debía a STALYN).

## ▶ 03/12 · Venta detalle sin stock, con fecha y total a mano + tendal por día — PUBLICADO (1a0f967, 068a002)
- /sales/retail: TODOS los caminos venden sin stock (crearVenta con permitirNegativo: true → movimiento «Sin stock
  suficiente: queda en negativo», que la regla de integridad ya exime). Por asignar no mueve inventario.
- VentaDetalleCard: «📅 Fecha de la venta» (vacío = hoy; min = apertura de la caja, max = hoy; queda puesta para la
  próxima y el botón dice «Registrar venta del dd/mm»). Manda `fecha` (el backend ya re-fechaba caja, venta e inventario).
- Total a mano: en Libra/QQ el «Total $» se puede escribir (totalTxt); manda sobre la tarifa y el precio por unidad sale
  de él (cada línea lleva su total → sale_items cuadra). En Dólares ya era a mano (monto + peso).
- Tendal: sin hora inicio/fin; «📅 Día que se tendió» → filled_at (y dry_start_at = ese día 00:00 si cambió). La
  cuadrilla del tendal se paga con filled_at primero (registrarPagoCuadrillaTendal, en crear y en finalizar). Fin = al finalizar.
- HECHO 04/12: recalentado de lotes ya secos (ver la sección de arriba).
- HECHO: la caja del 2/12 de CEYRO quedó cargada con el cuadre (11 movimientos, incluida la venta de polvillo a MARGARO).

## ▶ 03/12 · ⚡ Caja: atajos de un toque y «¿De quién es?» (tanda 3, fase 2) — PUBLICADO
- Debajo de la fila de captura (tr.cjh-atajos; OJO: la clase vieja .cjh-rapidos del CSS es de otra versión y choca):
  «⚡ Rápido» = 📥 Cobro de deuda · 🌾 Pago a agricultor · 🌱 Fomento · 🟤 Polvillo · ⚖️ Báscula · 🍽️ Comida ·
  💧 Agua / hielo · ⛽ Gasolina · 🔧 Reparación · 🧾 Gastos operativos (en socios: Gastos varios). Solo salen los que
  existen en esa caja. Cada atajo empieza una fila limpia (como Esc, sin cambiar la fecha) y deja el cursor donde falta.
  - Comida, agua, báscula y gastos fijan la categoría y QUIÉN (quienManual): «comida cuadrilla» sigue siendo comida.
  - Gasolina y reparación solo escriben el rubro: la hoja reconoce la máquina (planta o Transporte) y la categoría.
  - Polvillo = Op venta + «polvillo » (se escribe «1 qq», «20 lb» o «$10»). Fomento abre el panel de Fomentos (onFomentos).
- «6 · Cobro de deuda» es una Op nueva: el primer recuadro lista solo a los que deben (minimo 0) y va directo al monto;
  sin detalle queda «NOMBRE · Abono a su deuda». Usa el flujo de siempre (POST /receivable/pay-group, con espejo entre
  socios). La lista de cobros de la hoja ya NO trae lo que debe Transporte (campo_cxp: el servidor lo rechaza).
- «¿De quién es?» (solo en la caja de la Matriz, solo salidas): 🏭 Piladora · 🚜 Transporte · 🤝 ROVINSON · 🤝 STALYN.
  Es «¿Para qué?» más a la vista (asignar() = quienTxt + quienManual). Con 🚜 Transporte elegido, si lo escrito nombra
  una máquina de Transporte, pasa a esa máquina. La fila del socio ya no repite «Gasto de X:» (sale en la etiqueta 🤝).
- Probado en la copia: comida, polvillo 1 qq ($14 por asignar), cobro a ROVINSON (con su espejo), báscula, agua para
  ROVINSON (GASTO_POR_SOCIO), reparación MONTACARGA, gasolina de PLATAFORMA. Integridad de la copia: 63 reglas, solo el
  hallazgo conocido.

## ▶ 03/12 · 💵 Caja más clara (tanda 3, fase 1 del pedido del 03/12) — PUBLICADO
- Lo ANULADO (el original y su reverso de la misma sesión) ya no sale en la hoja ni cuenta en saldo ni totales. El
  botón «🗑 Ver anulados (N)» lo muestra en gris: «ANULADO el …: motivo · no cuenta en el saldo», saldo «—».
  Helpers en CajaHoja.tsx: anuladosDeLaSesion / traspasosDeLaSesion / neutrosDeLaSesion. App.tsx los usa en las
  tarjetas, el contador y la impresión «Movimientos de caja» (con su sección «Anulados»).
- Traspaso efectivo↔banco (reference_type traspaso_interno: EXPENSE de origen + INCOME de destino con reference_id = la
  salida) = UNA fila neutra «🏦→💵 / 💵→🏦 $X …», fuera de Entradas/Salidas. Anular esa fila anula las dos líneas.
- Resumen arriba (App.tsx, bloque .cjk): Gaveta · Banco (solo MIXTO) · Entradas de hoy · Salidas de hoy · Total
  disponible (solo MIXTO). Caja EFECTIVO (CEYRO): 3 tarjetas y «esta caja no lleva banco».
- «5 · Retiro del banco» es una Op de la fila de captura (sin botones sueltos); el monto va en Entradas. Caja MIXTA con
  banco suficiente en el sistema (bancoDisponible − lo que está en cola) → POST /cash/registers/:id/traspaso RETIRO
  (solo con fecha de hoy; el total no cambia). Si no alcanza, o la caja es EFECTIVO → INCOME RETIRO_BANCO «Retiro del
  banco a caja» (sube el total). El pie avisa ANTES de guardar cuál de los dos será.
- Etiquetas: categoryLabel (format.ts) traduce TRASPASO_INTERNO, RETIRO_BANCO, PAGO_FOMENTO y FOMENTO_ENTREGA; el
  detalle se acorta (detalleCorto) y el texto completo queda en el title; la máquina sale una sola vez.
- Sin backend ni migraciones. Dato REAL visto: ROVINSON (caja MIXTA) tiene el 1/12 «💳 Llegó al banco» $700 (fomento de
  CAFURINGA) de cuando su caja era EFECTIVO: salió de la gaveta pero el sistema no lo sumó al Banco. Se le avisó al
  dueño; corregir SOLO si lo ordena.
- Fase 2 «rubros claros»: PUBLICADA (ver arriba).

## ▶ 03/12 · 🧾 Por Pagar: UNA liquidación por agricultor (tanda 1 de 3 del pedido del 03/12)
- Pedido del dueño 03/12 (con foto del Excel de JONNY ORTEGA): en Por Pagar, al escoger una liquidación del cliente,
  todos sus lotes pendientes (mismo agricultor) en UNA sola hoja; y poder poner flete/cosechadora/báscula/fomento
  olvidados. Más un rediseño de Caja (anulados fuera del saldo, resumen arriba, etiquetas cortas, banco→gaveta, rubros).
- HECHO: GET /cash/payables/matriz-agricultor?farmer_id=&todas=1 (misma fila que el mes a mes, de cualquier mes; por
  defecto solo con saldo). La consulta del mes a mes quedó en filasPorPagarAgricultores() (cash.ts).
- Filas del Excel (saldo_inicial con «N QQ × $P = $B · abonado $A» en el detalle): salen con QQ, precio, bruto;
  neto = bruto y lo «abonado» del Excel va en «otros abonos» (campo abonado_excel). El saldo es el de la cuenta.
- Mes a mes: «💵 Pagar / abonar» y 🖨️ de una fila con saldo abren/imprimen la LIQUIDACIÓN del agricultor (todos sus
  lotes pendientes; se puede quitar el ✓ a un lote); el pago es un pay-group (del lote más viejo al más nuevo) y se
  imprime la hoja estilo Excel (components/hojaAgricultor.ts): lote, sus descuentos, los pagos (un renglón por
  movimiento aunque toque varios lotes) y el saldo corrido hasta TOTAL A PAGAR. Filtro por agricultor: «🧾 Liquidación de X».
- TANDA 2 HECHA (03/12): flete/cosechadora/báscula/fomento/otros A MANO en las filas del Excel, con la clave para
  corregir (PUT /cash/payables/:id/rubros · services/editar-rubros-cuenta.ts · migración 20261162). Tabla cxp_rubros
  (monto_base = lo que se debía en el Excel; cuenta = monto_base − descuentos; descontada entera = PAID, no anulada).
  Cruces: flete/cosecha → Transporte (campo_servicios origen 'cuenta_flete'/'cuenta_cosechadora', origen_id = la
  cuenta, fecha del lote) o de afuera ('flete_tercero'/'cosechadora_tercero' con reference_id = la cuenta y
  liquidation_id NULL); báscula → pareja 'retencion_matriz' con reference_id = la cuenta (en la Matriz no hay pareja);
  fomento → fomento_pagos.payable_id con la FECHA DEL LOTE (baja el gasto adm. desde ahí), LIFO entre los ACTIVOS del
  agricultor, tope = saldo a esa fecha; fomento de otro socio → 'fomento_cruce' con reference_id = el fomento_pago.
  Sin anticipos (esos van en liquidaciones). Candados: anular el saldo inicial pide quitar antes los descuentos; en
  Fomentos ese abono no se edita ni borra. Regla nueva de integridad (63): cuenta = base − descuentos y fomento =
  lo abonado. Probado en la copia (cruces, tope de fomento, deshacer a 0, hoja impresa).
- Tanda 3 (Caja): fases 1 y 2 PUBLICADAS (ver arriba). El pedido del 03/12 quedó completo.

## ▶ 02/12 23:45 · 🏷️ Marca del saco en PRODUCCIÓN (un solo registro de los sacos)
- Dueño: 10 y 25 LB van SIEMPRE en saco de marca (obligatoria); 100 LB y otros pesos, opcional.
- Renglón SACO del pilado: botones de las marcas de ese peso y calidad (Matriz + propias del dueño del arroz, GET
  /processing-batches/marcas-saco?dueno=); recuerda la última por peso en el equipo (localStorage
  bascula-erp:marca-pilado:<calidad>:<peso>); «= N bultos» bajo la cantidad; en la lista cada renglón tiene su select
  de marca (para borradores viejos). Finalizar se frena si un renglón 10/25 LB no tiene marca. Maquila: sin marca.
- Guardar Proceso (sincronizarInventarioBorrador, clave + peso del saco): renglón con marca → PROCESS_OUTPUT de la
  MARCA con sack_weight_lb (bultos llenos) y bajan sus sacos con sack_movements.ref_draft = túnel/lote
  (sincronizarSacosBorrador: solo diferencias; finalizar/descartar los devuelve).
- Finalizar (cerrarProcesoProduccion): retira el borrador y postea la marca con sack_weight_lb + SALIDA de sacos con
  ref_batch; processing_outputs guarda el arroz base + sack_id. Valida calidad, peso y dueño del saco (400 claro).
- Anular producción: el REVERSAL copia sack_weight_lb y revisa existencia por marca+peso; sacos vuelven por ref_batch.
- Ventas sin cambio: los bultos llenos salen primero y no gastan sacos; solo baja sacos lo que no estaba lleno.
- Sacos › «📦 Bultos llenos sin pedido»: «Se llenan ahora» (bajan sacos) o «Ya estaban llenos» (sin_sacos: pasan a
  llenos SIN bajar sacos; para los bultos que ya estaban llenos el día del conteo). Migración 20261161.
- Pendiente del dueño: anotar en «Ya estaban llenos» los bultos de marca que ya estaban llenos en bodega al 02/12.
- 02/12 23:50 el dueño dice que NO VE el cambio en Producción (el servidor sí sirve el bundle con millMarca). Revisar el
  03/12 a primera hora SIN que lo pida: caché/service worker del equipo; los botones salen solo con lote elegido + renglón
  Saco + peso con marcas de esa calidad (maquila no). Ya anuló y rehízo en QQ la cortesía del TANQUERO.
- 03/12 09:30 causa: el paso 3 se ve sin lote elegido y ahí no salían botones. Ahora, sin lote, el renglón Saco dice
  «🏷️ Marca del saco: elige primero el lote (paso 1)…» y al elegirlo salen las marcas (probado en la copia y publicado).

## ▶ 02/12 23:00 · Sacos: conteo físico cargado + «📦 Empacar adelantado» + «📋 Conteo de sacos»
- Conteo del papel del dueño cargado (con respaldo; movimientos «Conteo físico 02/12/2026» en el kárdex):
  Flor 100/25/10 = 5000/2000/200 · Conejo 100/25/10 = 500/200/0 · Oso 100/25/10 = 500/200/100 ·
  Lira Azul y Lira Verde 100 = 100, 25 = 50 (Lira Azul 10 = 0) · Saco Negro 200 · Saco Usado 100 ·
  ISABELA de STALYN 100 LB = 6000, 25 LB = 2000.
- Inventario › 🧵 Sacos: «📦 Empacar adelantado» (solo Matriz; arroz de la Matriz o de un socio): bultos de una marca sin
  pedido → bajan YA los sacos de la marca/peso y el arroz base (0.11/Corriente) pasa a bultos llenos (sack_weight_lb).
  Al preparar el pedido esos bultos salen primero y no se gastan sacos (lógica ya existente de bultos llenos).
  Tabla `empacados_adelantados` (migración 20261160); reference_type 'empacado_adelantado'; POST /sacks/empacar,
  GET /sacks/empacados, POST /sacks/empacar/:id/anular (solo si los bultos siguen llenos; clave para corregir).
- «📋 Conteo de sacos»: tabla con lo del sistema, se escribe lo contado (en blanco = no cambia) → POST /sacks/conteo,
  ajusta con movimiento por la diferencia y muestra «faltaban / sobraban».
- Pendiente para el dueño: poner los stock mínimos por saco (Configuración › Catálogo de sacos) para el aviso de compra.

## ▶ 02/12 22:10 · Saldos de Transporte y Cosechadora + cortesía en QQ
- Foto del dueño cargada como saldos de arranque de Transporte (como /campo/saldos-iniciales), con respaldo previo:
  le deben (cosecha, COS.10): CEYRO $1,843.87 (30/11); STALYN $971.24 (31/08), $5,147.87 (30/09), $3,312.00 (31/10),
  $1,977.97 (30/11) = $11,409.08, cada uno con su Por Pagar espejo `campo_servicio`. Transporte debe a REPUESTO LOZANO
  $637.00 (31/10) y $176.40 (30/11). No cuentan como ingreso/gasto del período (origen saldo_inicial).
- La 1ª cortesía real (STALYN, TANQUERO, «X AGUA POTABLE») se escribió 0.3 con «Libras» = 0.003 QQ: casi no bajó.
  La pantalla ahora arranca en QQ, pregunta si son menos de 5 libras y muestra QQ con 3 decimales. El dueño la anula y
  la vuelve a hacer en QQ (no se tocó su registro).

## ▶ 02/12 noche · 🎁 Cortesías (arroz regalado)
- Caja › Venta detalle tiene una 3ª pestaña «🎁 Cortesía» (junto a 🛒 Vender y 🕒 Por asignar; esta última solo en la Matriz).
- Se elige de quién es el arroz (la Matriz puede elegir un socio; un socio solo el suyo), producto, cantidad en libras o QQ,
  precio por libra (sale solo de la tarifa), a quién y por qué. Baja el stock del dueño (si no alcanza queda en negativo
  con aviso), NO toca la caja y queda como gasto «Cortesías» de ese dueño al valor de venta.
- Abajo, el reporte del mes (total y por dueño). «Anular» (clave para corregir) devuelve el arroz con movimientos REVERSAL.
- Tabla `cortesias` (migración 20261159); salida de inventario `reference_type='cortesia'`; rutas en /sales/cortesias
  (routes/modules/cortesias.ts, mismos permisos de Ventas/Caja). El kardex la muestra como «cortesía · a quién».
- PENDIENTE posible: sumar las cortesías al resultado mensual / Estados Financieros si el dueño lo pide.

## ▶ 02/12 noche · «🔒 Corregir» en la FRANJA DE ARRIBA + ajuste de cuentas entre socios
- El dueño aclaró que la quería en la franja de arriba, la que se queda fija; la barra lateral de 9c0a8f9 quedó descartada.
- `BarraCorregir` es ahora un botón en `.topbarRight`, junto a Actualizar, en la PC y en el celular. Clases `.corrTop` y `.corrTopForm`.
- Al escribir la clave se esconden la fecha y los textos de los otros botones. En el celular solo queda el cuadrito.
- Con pantalla de 1500 px o menos se oculta «Ctrl K» y el día de la semana.
- HECHO en datos reales, con respaldo previo:
  - A lo que STALYN le debe a ROVINSON se le bajaron $17,556.00 sin caja. Fueron los saldos iniciales más viejos primero, en las dos caras; quedan $2,118.83.
  - CEYRO le debe a STALYN $42,595.59 MÁS: un par AP/AR `saldo_inicial_socio` del 02/12. Total $43,865.09; neto $43,368.12.
- En «mes a mes» las casillas vacías de rubros muestran «—». Con la clave abierta salen editables (verificado en la copia).

## ▶ 02/12 noche · «Por pagar · mes a mes»: descuentos y abonos editables EN la tabla
- `web-admin/src/components/MatrizPorPagar.tsx`: con la clave para corregir, cada fila de liquidación tiene inputs en Flete, Cosechadora, Báscula, Fomento, Anticipos, Otros y Abono 1-3. Neto, saldo, totales y KPIs se recalculan al escribir; «✓ Guardar» (o Enter) y «↩︎». Orden al guardar: bajan abonos → PUT /liquidations/:id/rubros → suben abonos → abono nuevo (pay-group con la caja abierta, 💵/🏦). Flete o cosechadora NUEVOS abren la ventana ✏️ con lo escrito para elegir a quién se le debe. Sin clave: aviso 🔒 y la tabla como antes.
- Backend `POST /cash/payables/:id/corregir-abono` (PERM ANULAR): anula ese pago (mismo día) y lo vuelve a registrar por el monto nuevo, mismo medio, en su caja si sigue abierta y en el día original; 0 = anular. Un pago que cubrió varias cuentas no se toca (se corrige en Caja). La lista mensual manda `movimiento_id` y `solo` por abono.

## ▶ 02/12 tarde · Vista previa al imprimir en la PC + venta detalle con efectivo y transferencia
- Impresión (`web-admin/src/impresion.ts`, ajuste versión 3): en la PC (no Android/iPhone) «Al imprimir» queda por defecto en 👁️ «Ver antes de imprimir», y lo que estaba en «imprimir sin preguntar» pasó a vista previa una vez. En la tablet y el celular sigue igual. Se cambia por documento en 🖨️ Impresoras.
- Venta detalle: casilla «💵🏦 Pagó una parte en efectivo y otra por transferencia» (con «Pagó todo» o «Pagó una parte»). El backend (`pago_banco` en POST /sales/retail) registra lo cobrado en EFECTIVO y luego hace el traspaso interno EFECTIVO→BANCO enlazado («Parte por transferencia de la venta detalle VEN-…»). Una caja solo de efectivo pasa a MIXTA; una solo de banco la rechaza. El ticket muestra efectivo y transferencia. Si se anula la venta, el traspaso se anula aparte.
- Ventas: la parte en efectivo la anota QUIEN TOMA EL PEDIDO (campo «¿Da una parte en efectivo?» bajo la forma de pago; columna `sales_orders.efectivo_parte`, migración 20261158). Al despachar viene puesta sola; si el despacho no manda `efectivo_ahora`, usa la del pedido.
- Ventas (despacho de pedido con Transferencia o Cheque): casilla «💵🏦 Dio una parte en efectivo». `efectivo_ahora` en POST /orders/:id/deliver abona esa parte a la cuenta del pedido en la caja (EFECTIVO) y el resto sigue «por confirmar». Si el efectivo cubre todo, pide cambiar la forma de pago a Efectivo.
- HECHO 02/12 (orden del dueño, con respaldo): CxP de STALYN a JUAN RUGEL $127.75 (LIQ-20261202145046-2918) saldada sin caja ni inventario: se pagó el 30/11 con 2 QQ 0.11 × $47 = $94 (ya fuera de la foto del stock) + $33.75 efectivo de CEYRO (ya en saldos de arranque). Su saldo inicial de $489.86 sigue por pagar. Pendiente: el dueño no contestó si flete/cosechadora/báscula se editan SIN la clave.
- HECHO 02/12 (orden del dueño, con respaldo): venta VEN-20261202182313-ECVR de Alexis Saltos (STALYN) pasada de 36 QQ arrocillo 3/4 a ARROCILLO FINO al mismo $18.50 (sale_items, sales_order_items y las 2 salidas de bodega; el lote del 3/4 se quitó). Pagó $266 efectivo + $400 transferencia: traspaso interno EFECTIVO→BANCO de $400 en la caja de STALYN. El fino de STALYN quedó en −4.10 QQ (el dueño lo aceptó: falta fino en el Excel o sale del próximo pilado); el control de integridad lo marca hasta que se reponga.
- HECHO 02/12 (orden del dueño, con respaldo antes): stock inicial de STALYN al 30/11 corregido a la foto del cierre de noviembre: 0.11 61.43, corriente 51.61, 3/4 81.53, fino 25.90, polvillo 168.80, rechazo 23.50; donde Jara: 3/4 102.20, polvillo 43.80, envejecido 210.00. Se editaron sus filas de saldos_iniciales y los ADJUSTMENT enlazados.

## ▶ 02/12 · Liquidaciones y «Por pagar · mes a mes»: visto directo, abono al liquidar, imprimir, editar rubros
- Nueva liquidación: el ✓ del ticket (o tocar la fila de «Materia prima por liquidar») agrega o quita la línea al instante; ya no existe «+ Agregar seleccionados» (ni el estado `liqEntryMultiPick`). Helpers `alternarIngresoLiq` / `agregarIngresosLiq` / `filasNuevasLiq`.
- «💵 Abono al liquidar (opcional)»: monto + 💵 Caja / 🏦 Banco (+ de la caja de qué socio). En 0 el neto completo va a Por Pagar (antes había que elegir «¿Se le paga ahora?»). Si cubre el neto manda `todo`. `medio_pago` siempre viaja (caja de efectivo + Banco → la caja pasa sola a MIXTA, regla de 20261108).
- Botón principal «🖨️ Liquidar e imprimir» (+ «Liquidar sin imprimir»); en la pantalla de resultado, «🖨️ Imprimir comprobante» (`liqResultIds`, `imprimirLiquidacionesGuardadas`).
- Mes a mes (`MatrizPorPagar`): se quitó el bloque de arriba «Pagar o abonar a un agricultor». Cada fila: «💵 Pagar / abonar» abre `PagarFilaModal` (abona ESA cuenta por `/cash/payables/pay-group`, Caja/Banco, comentario, «🖨️ Imprimir el recibo con el saldo que queda», «📄 Estado de cuenta completo») y, con la clave para corregir, «✏️ Editar» abre `EditarRubrosModal`.
- `PUT /liquidations/:id/rubros` (requirePermiso ANULAR = clave) → `services/editar-rubros-liquidacion.ts`: flete/cosechadora ajustan su cuenta de Transporte (campo_servicios + espejo + `campo_sincronizar_cxp`) o de afuera, nunca bajo lo cobrado; si no tenían cuenta se elige destino. Báscula: pareja retencion_matriz CxP↔CxC. Fomento: revierte y re-abona a los MISMOS fomentos con saldo y fechas AL DÍA DE LA LIQUIDACIÓN (ajusta el traspaso de la renovación). Anticipos: devuelve o aplica la diferencia. Neto y CxP del agricultor = neto − ya abonado. Bloquea: varias cuentas en un rubro, saldo en contra, renovación con movimientos, cruce de fomento ya pagado, descuentos > bruto, neto < abonado.
- Probado en la copia (16 casos en transacción con ROLLBACK + pantalla en servidor de prueba :4004 con usuario inventado). `registrarLiquidacion` quedó exportada (para pruebas).

## ▶ 01/12 · Fomentos: el abono baja el gasto adm. + editar a mano (PUBLICADO, commit 5ee3e2c)
- Fórmula ÚNICA en la base (migración 20261157): `fomento_interes_entregas(id, corte)`, `fomento_gasto_adm(id, corte)` y `fomento_corte(status, liquidado_at)`. La usan SELECT_FOMENTO, el detalle, /intereses, liquidación, finanzas y resultado mensual. No volver a escribir la fórmula en línea.
- Desde la fecha del abono el gasto corre solo sobre lo que queda: el abono resta a la entrega más vieja (FIFO); lo que sobra es crédito para entregas siguientes. Pagos de liquidación y «Traspaso a fomento nuevo» no cuentan.
- A mano: casilla «baja el gasto adm.» por abono (`fomento_pagos.baja_interes`, viene marcada), «✋ Cambiar / ↺ Calculado» del gasto (`fomentos.gasto_adm_manual`) — ambos con permiso FOMENTO_GASTO_ADM o EDITAR_PRECIOS; ✏️ del abono (fecha/valor/detalle) con la clave o FOMENTO_ELIMINAR; si entró a Caja el valor no se cambia.
- Sin abonos da lo mismo que antes (49 fomentos reales comparados; BELEN PIZA subió 1 centavo porque la cuenta exacta es $34.125).

## ▶ 01/12 noche · Datos de arranque de STALYN y corregir entregas de fomento
- Fomentos: ✏️ por entrega (PATCH /fomentos/:id/entregas/:entregaId, clave o PERM:FOMENTO_ELIMINAR; valor bloqueado si movió caja). Commit 88e69d2.
- Import de fomentos: COALESCE($4::numeric,0) (límite con centavos daba 22P02). Commit 23528fa.
- Datos (orden del dueño, respaldo antes de cada carga): LUIS MACIAS entrega $60 del 17/11 repuesta (la de hoy por caja es real);
  CxP de STALYN 63 filas al 30/11 = $72,579.35 (23 socio ROVINSON $19,674.83 con CxC espejo) desde «x pAGAR STALYN.xlsx»;
  cáscara por pilar de STALYN 838.64 QQ al 30/11 en 11 lotes SI-301126-001…011 (un lote por color de la hoja, blancos solos;
  corriente 210.46, 0.11 628.18). JORGE CANCLON lo borró ANGIE y el dueño dijo dejarlo borrado.

## ▶ 01/12 · Stock inicial cargado y «🔒 Clave para corregir» (PUBLICADO, commit be801f7)
- **Stock inicial** (orden del dueño, fotos del Excel): 19 saldos iniciales de INVENTARIO al 30/11/2026, respaldo previo
  15:05. STALYN (0.11 88.43, corr 2.93, 3/4 45.53, fino 14.90, polvillo 95.60, rechazo 23.50) + «Allá: Victor Jara»
  (envejecido 155.60, 3/4 102.20, polvillo 43.80); ROVINSON (0.11 1.64, corr 0.50, 3/4 31.38, fino 1.11, polvillo
  **-6.19** = tomado de un servicio de pilada, rechazo 2.00); CEYRO (0.11 9, 3/4 11, fino 1, polvillo 6.75).
- **Clave para corregir**: el dueño quiere que SOLO él corrija/anule/elimine. Pone una clave de 4–8 números en
  Configuración › Respaldos y seguridad; arriba de cada pantalla sale «🔒 Clave para corregir» → pase de 10 min para
  ese usuario (cabecera X-Clave-Corregir, auth/clave-corregir.ts, web-admin/src/correccion.ts). `canAnular` y
  requirePermiso("ANULAR")/puedeAnular ya NO usan PERM:ANULAR (quitado de la matriz). Sin clave puesta: el admin como antes.
  Túnel de secadora terminado: «Corregir» también pide la clave. Falta (si lo pide): editar registros que hoy van por
  EDIT:<módulo> (editar pedido, agricultor…), y los simulacros permisos.mjs/solo_admin_anula.mjs todavía hablan de PERM:ANULAR.

## ▶ 30/11 · PesaYa: la app de báscula para VENDER (tanda 1 HECHA; NO publicada ni entregada a nadie)
- Pedido del dueño: vender SOLO la app de báscula; el nombre lo elegí yo: **PesaYa** («Pesa, imprime y listo»; naranja
  #FF6B00 + azul noche #10233F). Búsqueda web: no se vio otra app con ese nombre.
- Mismo código, dos «sabores» de Gradle en `AndroidStudioProjects\BASCULA\app\build.gradle.kts` (dimensión `marca`):
  `ceyro` (por defecto: MISMO paquete com.example.bascula, versión 11.67/258, misma firma, lleva DEVICE_SYNC_KEY) y `pesaya`
  (paquete `ec.pesaya.bascula`, 1.0/1, DEVICE_SYNC_KEY vacía). BuildConfig `VERSION_VENTA` y `MARCA`; `resValue nombre_app`
  (manifest usa `@string/nombre_app`). El google-services de CEYRO se apaga para pesaya (`tasks.configureEach`).
- **OJO compilar la de CEYRO ahora es `assembleCeyroDebug`** (y `testCeyroDebugUnitTest`); el APK sale en
  `app/build/outputs/apk/ceyro/debug/app-ceyro-debug.apk`. `assembleDebug` arma las dos (el doble de tiempo).
- En PesaYa: sin ERP (DEFAULT_BASE_URL/INTERNET_URL vacíos → no envía nada), sin página de actualizaciones de CEYRO, sin nube
  (Splash entra directo; `BasculaApplication.iniciarFirebaseSinNube` crea una app Firebase local de mentira para que el código
  común no se caiga; nunca inicia sesión), botón «Conectar nube» oculto salvo que conecte un ERP propio, encabezado por defecto
  «MI NEGOCIO», sin logo de CEYRO en el ticket de tinta ni en la imagen. Logo/ícono propios en `app/src/pesaya/res`
  (`drawable/logo_marca.png`; en main `logo_marca.xml` apunta a ceyro_logo). Generador del logo: `$S/logo_pesaya.py`.
- Probado 30/11 ~22:45 en emulador sin red: PesaYa abre (portada con su logo), guarda un ticket (55.54 QQ) sin ERP; la de
  CEYRO compilada del mismo código abre igual que antes (título, 570 tickets de prueba, botón del ERP). Commits del espejo
  `$S/bascula-app` rama `pesaya`; respaldo de los originales en `$S/app-respaldo-pre-pesaya`.
- Tanda 2 HECHA 30/11 ~23:20 (el dueño pidió seguir de una): **bienvenida** la primera vez que abre PesaYa
  (`mostrarBienvenidaPesaYa`, pref `pesaya_bienvenida_hecha`): nombre (obligatorio), RUC → subtítulo «RUC: …», dirección,
  teléfono → «TELF.: …», y **logo** elegido de la galería (`LogoNegocio.java`: copia ≤512 px en files/logo_negocio.png;
  `logoNegocioLauncher` GetContent; lo escrito se conserva al volver de la galería con `borradorBienvenida`). Menú › Encabezado
  del ticket tiene Elegir/Quitar logo en PesaYa. El logo sale en el ticket de tinta (`InkTicketPrinter.prepararLogo`) y en la
  imagen para WhatsApp (`TicketImagen`, ya sin deformar logos anchos). Dirección/teléfono de CEYRO ya no son los de por defecto
  en PesaYa. Probado en emulador: datos guardados, vista previa y la imagen del ticket con logo. Respaldo `$S/app-respaldo-pre-pesaya2`.
- Tanda 3 HECHA 30/11 ~23:40: colores de PesaYa en `app/src/pesaya/res/values/colors.xml` (brand_* naranja #E85D00/#FF8A1F,
  barra azul noche #10233F; éxito sigue verde); bordes del pesaje y del visor ahora son colores (`borde_bloque_peso`,
  `borde_visor`) que cada sabor pinta. En PesaYa recién instalada ya no sale «Se instaló bien» encima de la bienvenida
  (y el título usa la marca). Probado: PesaYa naranja, CEYRO sigue verde. Respaldo `$S/app-respaldo-pre-pesaya3`.
  23:48: el ícono ☰ (`ic_menu*.xml` → @color/brand_neon / brand_primary_dark) y la pista del visor (`visor_pista`) ya toman el
  color de cada marca; probado: CEYRO verde igual que antes, PesaYa naranja. Respaldo `$S/app-respaldo-pre-pesaya4`.
  OJO emulador: arranca con `-no-snapshot-save` desde la instantánea vieja, así que lo instalado se pierde al apagarlo: instalar siempre de nuevo.
- 1/12 mañana · **Licencias** (tanda 4):
  * ERP PUBLICADO (commit «Licencias de PesaYa…»): Configuración › Respaldos y seguridad › «📟 Licencias de PesaYa» (solo admin,
    `components/PesaYaLicencias.tsx`), rutas `/pesaya/licencias` (GET lista, POST crear, POST `:id/anular`), tabla
    `pesaya_licencias` (migración 20261155). `services/pesaya-licencias.ts` firma ECDSA P-256 (ieee-p1363) el texto
    `PESAYA1|<8 letras de la tablet>|AAAAMMDD` (00000000 = no vence); código = fecha + firma base32 en grupos de 5 (~23 grupos).
    Llave PRIVADA: `BASCULA-ERP\backend\.pesaya-licencias.pem` (gitignored) + copia `C:\BASCULA-Respaldos\pesaya-licencias.pem`.
    NUNCA regenerarla: las apps traen la pública. vitest 4/4.
  * App (espejo `$S/bascula-app` commit 1629e5d, **SIN COMPILAR y SIN copiar a AndroidStudioProjects**):
    `LicenciaPesaYa.java` (llave pública embebida; código de tablet = SHA-256("PESAYA|"+ANDROID_ID) en base32, 8 letras;
    prueba 15 días desde el primer uso; si atrasan el reloj se toma la última hora vista; base64 propio porque minSdk 24),
    JUnit `LicenciaPesaYaTest` 5/5 con javac (vector de llave de PRUEBA); cruce con la llave real del ERP OK (misma tablet acepta,
    otra rechaza). MainActivity: sin licencia, GUARDAR/IMPRIMIR/EN ESPERA abren la página de licencia (historial y reportes
    sí); Menú › Licencia (copiar/WhatsApp el código de la tablet, Pegar, Activar); punto del menú con ≤5 días; «· Prueba: N
    días» junto a la fecha. FALTA: compilar de noche, probar en emulador (prueba, vencer adelantando `primer_uso`, activar con un
    código real del ERP para el código de la tablet del emulador), copiar a la fuente real.
- 1/12 noche · **Licencias COMPILADAS y PROBADAS** en emulador sin red (espejo commit e8fb3c9): bienvenida → «Prueba: 15 días»;
  `primer_uso` atrasado 16 días → «Sin licencia» y GUARDAR abre la página de licencia; código firmado para la tablet del
  emulador (XPRE-6AO2, `$S/firmar-emu.mjs`, no toca la base) → «Licencia activada · hasta 31/12/2026» y guarda tickets.
  CEYRO compila igual (112 pruebas OK). 0/1/8 escritos a mano valen como O/I/B (app y ERP, commit 44ae60f).
  **COPIADO a AndroidStudioProjects** (respaldo del MainActivity original en `$S/app-respaldo-pre-licencia`).
  Debilidad conocida: desinstalar y reinstalar reinicia la prueba (se pierden también los tickets).
- 2/12 mañana · **Tanda 5 en código, SIN COMPILAR** (espejo commits 914eb4f y 6923230; NO copiado a AndroidStudioProjects salvo `firma-pesaya\`):
  * `Marca.java` (NOMBRE, ETIQUETA_BAJADA «DESCARGADO POR»/«BAJADA X», encabezadoPorDefecto, esColumnaBajada). FALLA ARREGLADA: las 3 impresoras
    rellenaban dirección/teléfono en blanco con los de CEYRO; ahora PesaYa usa «MI NEGOCIO» y no imprime renglones vacíos.
  * «Bajada X» → «Descargado por» en PesaYa (pantalla con @string/etiqueta_bajada, ticket, imagen, Excel; el Excel importa los dos nombres) y sin el aviso de campo vacío.
  * FALLA ARREGLADA: en PesaYa el cierre del día daba ERROR «N tickets todavía no llegan al ERP» (countPendingErpSync cuenta todo lo no enviado).
    `erpEnUso()` / `pendientesErpReales()` en MainActivity; `DailyClosingPolicy.Input.erpEnUso`; sin sección Red/ERP en «Revisar todo», sin aviso
    del ERP en «lo que hay que revisar», sin cuadros Conexión y Fotos en el menú, Versión dice que las da el vendedor. DailyClosingPolicyTest 7/7 (javac, las 2 marcas).
  * Firma de vendedor: `AndroidStudioProjects\BASCULA\firma-pesaya\crear-firma-pesaya.ps1` (keytool; la contraseña la escribe el dueño; guarda
    `C:\BASCULA-Respaldos\PesaYa\pesaya-vendedor.jks`, se niega a crear otra) y `firmar-pesaya.ps1` (zipalign + apksigner → Documentos\PesaYa\PesaYa-vX.apk).
    Venderla como RELEASE (`assemblePesayaRelease`): la debug deja entrar con run-as y saltarse la licencia. Para probar en emulador firmar con una llave de prueba del scratchpad.
  * FALTA (de noche): compilar CEYRO y PesaYa debug + PesaYa release, probar en emulador (ticket con dirección en blanco, cierre del día, menú), copiar a la fuente, manual con capturas.
- 2/12 noche · **Tanda 5 COMPILADA, PROBADA y COPIADA a AndroidStudioProjects** (espejo 5cee709 + b59b772; respaldo de los 11 archivos reemplazados en `$S/app-respaldo-pre-pesaya5`):
  * Probado en emulador sin red: bienvenida solo con nombre → ticket SIN renglones vacíos; «Descargado por»; menú sin ERP/nube/fotos; cierre del día «Cerrado y verificado».
  * Arreglado al probar: en PesaYa ya no sale «↑ Por enviar al ERP» (TarjetasTickets.marcaErp), ni el filtro «Por enviar» del historial, ni «ERP apagado» en el cierre/resumen, ni el ERP/nube en el panel de la Clave; la vista del ticket (generarVistaPrevia) no deja renglones vacíos.
  * 114/114 pruebas en cada marca. CEYRO debug sigue igual (570 tickets, estados del ERP).
  * RELEASE: `assemblePesayaRelease -x lintVitalAnalyzePesayaRelease -x lintVitalReportPesayaRelease -x lintVitalPesayaRelease` (offline el lint no está en caché). Ya compilada en la fuente real (mismo classes.dex que la probada): `app/build/outputs/apk/pesaya/release/app-pesaya-release-unsigned.apk`. Firmada con llave de PRUEBA del scratchpad: no es depurable (run-as rechazado), guarda e imprime.
  * El dueño YA creó `C:\BASCULA-Respaldos\PesaYa\pesaya-vendedor.jks`. Falta solo que ÉL corra `firma-pesayairmar-pesaya.ps1` (escribe la contraseña) → Documentos\PesaYa\PesaYa-v1.0.apk.
  * OJO: el código de tablet cambia según la firma (ANDROID_ID es por llave): códigos de activación hacerlos sobre la APK firmada de vendedor.
  * 2/12 21:02 el dueño FIRMÓ: `Documentos\PesaYa\PesaYa-v1.0.apk` (CN=PesaYa, O=PesaYa, C=EC; SHA-256 del certificado 3ffe089c…1988; alineada; mismo classes.dex que la probada). El .idsig de al lado no hace falta entregarlo.
  * 2/12 noche: probada en TAMAÑO CELULAR (emulador con `wm size 1080x2340`, `wm density 440`; ayudante `$S/ui_cel.py`). Bienvenida, pesaje, ticket, historial, menú, licencia y cierre del día se ven completos, sin cortes. Sirve en Android 7+ (minSdk 24); en iPhone no. Detalle de texto: dice «tablet» aunque sea un celular.
  * 2/12 21:35 «tablet» → «equipo» SOLO en PesaYa: `Marca.equipo(texto)` envuelve 73 textos (CEYRO devuelve igual; los mensajes del ERP no se tocan). Espejo ce9569f, MarcaEquipoTest; 115/115 cada marca; probado en tamaño celular. COPIADO a la fuente (respaldo `$S/app-respaldo-pre-pesaya6`) y release sin firmar rehecha en la fuente. **La PesaYa-v1.0.apk firmada antes quedó VIEJA: el dueño tiene que volver a correr firmar-pesaya.ps1.** Manual regenerado (tablet o celular, Android 7+).
- HECHO 2/12 21:30 (orden del dueño, respaldo antes): stock de ROVINSON igual a su Excel con cuadre manual (ADJUSTMENT, manual_adjustment) en Bodega Producto Terminado: 3/4 31.38→28.38 y polvillo −6.19→−12.35 (queda negativo a propósito; integ lo marca).
  * **Manual**: `Documentos\PesaYa\Manual-PesaYa.pdf` (7 págs., capturas del emulador; generador `$S/manual_pesaya.py` → Edge headless desde PowerShell).
- **Siguientes tandas** (por la tarde/noche, fuera del pesaje): 3) (licencias: hecho arriba, falta compilar) prueba 15 días + código
  de activación por tablet firmado (clave privada solo del dueño, la app con la pública) y un generador de códigos para él;
  4) firma de vendedor propia (keystore nuevo, guardarlo en 2 sitios; la contraseña la pone el dueño); 5) quitar los textos
  de piladora/CEYRO que queden (Bajada X, «Báscula vX» del aviso, menús de ERP/Firebase) y manual de PesaYa.

## ▶ 30/11 · Báscula: número #577 reusado (HECHO en el ERP; app 11.67 PUBLICADA)
- Caso: el #577 nació para LUIS LOZANO (PFB-722, 9,280 kg en espera, 27/11 15:57); lo borraron en la tablet (era el ÚLTIMO) y la
  sincronización con Firebase bajó el contador a máx+1 = 577; a las 16:28 el mismo número fue LIBERATO (GHK-553, 3,710). El ERP lo
  tomó como versión nueva (quitó la marca de quitado) y no quedó rastro. #572 (MARGARO, vacío, borrado 15:55) no se reusó porque
  había #573. Tablet ya en v11.64.
- ERP (commit 90c0385, publicado): tabla `bascula_ticket_cambios` (migración 20261154), `services/tablet-cambios.ts`: al importar,
  se compara con la versión guardada; completar 2º pesaje no cuenta; otro cliente/placa/peso con valor = «grave» → recuadro
  «✏️ La tablet cambió…» arriba en Báscula › Tickets (`BasculaCambiosTablet.tsx`, «Visto» con ANULAR) y ⚠️/✏️ junto al número
  (historial `HistorialTablet`). Rutas `/tickets/cambios-tablet`, `/tickets/:id/cambios-tablet`, `POST /tickets/cambios-tablet/:id/visto`.
  Simulacro `cambios_tablet`. El #577 real se cargó a mano el 30/11 por orden del dueño (respaldo respaldo-bascula_erp-20261130-1243.dump, `$S/cambio577.mjs`).
- App 11.65 (256) en `AndroidStudioProjects\BASCULA` + commit en `$S/bascula-app`: `TicketNumbering.nextAfterSync` (nunca menos que
  el contador local) en las dos sincronizaciones (Firestore y HTTPS); prueba JUnit OK con javac. **FALTA**: compilar el APK fuera del
  horario (a las 11:48 la PC tenía 1 GB libre), probar en emulador y publicar en backend/app-tablet. Respaldo de los 3 archivos en
  `$S/app-respaldo-1165`.
- App 11.66 (257, encima de 11.65; pedido del dueño 30/11 «pantalla nueva para la tablet»): con la tablet ACOSTADA
  (`esPantallaAncha`: ancho ≥720 dp y más ancho que alto, o ≥1000 dp) la tarjeta del ticket va en dos columnas: izquierda datos
  (cliente, placa, bajada, foto, arroz) + pago; derecha bruto/tara grandes (32 sp, a la derecha), calificación con sus opciones y
  un VISOR oscuro con NETO y TOTAL QUINTALES en verde neón (46 sp; neto negativo en rojo) + el resumen del día debajo.
  PRINCIPAL/PARTICULAR sube a la fila de pestañas. Parada: una columna como antes (pago al final). Solo mueve vistas
  (`aplicarDisposicion` en `enlazarPantallaNueva` y `onConfigurationChanged`), ningún id perdido. Tablet real: CCIT TabS9+.
  Acostada además: camiones en espera de dos en dos; neto y quintales negativos en rojo.
  Rendimiento: al abrir con 563 tickets la app daba «no responde» (ANR en el emulador): `masUsados`/`taraUsual`/
  `historialFiltrado` ordenaban leyendo el número con regex en CADA comparación (también en cada letra del cliente).
  Ahora `TicketNumbering.parse` sin regex y `sortHighestFirst` (lee cada número una vez; mismo orden estable). JUnit 9/9.
  Probada 30/11 ~22:00 en emulador Tab2 (800×1280) sin red: parada, acostada, girar con el ticket a medio llenar (se
  conserva), cuenta 5,680 kg / 225 = 55.54 QQ, tara mala en rojo, abre en 1.3 s sin ANR. Commits `$S/bascula-app`
  4079b9c y e5a72a1; respaldo `$S/app-respaldo-1166`. APK real (clave real, firma 92da81b8) en `$S/Bascula-v11.66.apk`
  sha256 deeb3dc7…918e, 11,222,736 bytes. PUBLICADA 30/11 ~22:10 con OK del dueño en backend/app-tablet
  (`appPublicada` → 257 | 11.66). La tablet real ya reportó 11.66 a las 23:39.
- App 11.67 (258) PUBLICADA 1/12 ~00:25 (pedido del dueño: imprimir más rápido + historial más claro):
  * Imprimir: al guardar, `guardarTicketEnHistorial` llama al callback ANTES de `cargarDatosRoom`; en
    `guardarEImprimirConfirmado` el trabajo de impresión sale antes de limpiar la pantalla; la cola de impresión
    (`crearTrabajoImpresion`, `marcarTrabajoEnviando`) usa su propio hilo `colaImpresionExecutor`. Medido en emulador
    con impresora falsa (`$S/impresora-falsa.mjs` puerto 9101 + `adb reverse`, `$S/medir.py`): de 3.1 s a 1.1 s desde
    el toque hasta que llegan los bytes (incluye ~0.3–0.5 s de adb). El resto (~15–17 s) es la Epson L455 (medido 24/11).
  * Historial: `TarjetasTickets.historial` con franja de color a la izquierda y etiqueta pintada (ámbar por enviar,
    azul en el ERP, verde ingresado/liquidado, rojo quitado, gris particular); acostada en dos columnas.
  * sha256 d5a22c93…96e2; commit `$S/bascula-app` 93296bf; respaldo de TarjetasTickets en `$S/app-respaldo-1166`.
- Visto en datos (para el dueño): #577 y #578 de LIBERATO en espera desde el 27/11; desde el 24/11 ningún ticket se ingresó como
  materia prima; nadie usa la foto del camión (0); nombres parecidos (LIBERATO/LIBERATO PLUAS, MELANY/MELANY JUANAZO, UFREDO SANTO/SANTOS).

## ▶ Resumen al cerrar el 2026-11-26
Hecho y publicado el 26/11 (todo en main, integridad sin hallazgos):
- Estado de cuenta (kardex) en Por Cobrar / Por Pagar, deuda manual, gasto a crédito, cuentas saldadas (detalle abajo).
- Por Pagar: tras pagar/abonar a un agricultor ofrece imprimir la hoja de liquidación.
- Por Pagar sin repetir: lo de agricultores va SIEMPRE abajo al «mes a mes» (sin excepción por permiso). El mes a mes sin columnas
  Detalle/Tipo (tooltip del nombre + fila desplegable; siguen en Excel), recuadro «💵 Pagar o abonar a un agricultor» (tarjetas en
  el celular) y botón «💵 Pagar / abonar» bajo el nombre en cada fila; abre `CuentaDetalleModal` (Pagar total / Abono / Con saldo / 🖨️).
- Ticket #561 «se reenviaba» cada ~20 min: la marca de Firebase (`firebase_sync_state.tickets`) quedó en el #561 (24/11) porque la
  tablet ya manda directo y Firebase no tiene nada más nuevo; cada vuelta incremental (`actualizadoEn > marca − 5 min`) lo traía y el
  upsert de `importBasculaTickets` lo regrababa (synced_at = now()). Arreglo: con `firebase-auto` y la MISMA versión
  (mobile_updated_at y en_espera iguales) no se toca. Simulacro `tablet_bascula` F8b/F8c.
27/11 (respuestas del dueño, HECHO y publicado; respaldo C:/BASCULA-Respaldos/respaldo-bascula_erp-20261127-0918.dump):
- ROVINSON: nombre comercial «CEYRO» y pie «GRACIAS POR SU PREFERENCIA» (app_settings, igual que STALYN).
- CECILIA: su sueldo es «Sueldo administrativo»; NO lo cobra mensual, lo deja acumular y lo cobra a poco. Cuenta por pagar con
  `categoria = PAGO_MANO_OBRA` (rubro de sueldo; esa categoría está inactiva en Caja a propósito, solo la usa la nómina):
  `categoriaDePagoCxP` → deuda_manual con categoria usa esa categoria; `tipoNomina` → PAGO_MANO_OBRA + reference_type
  accounts_payable = SUELDO_ADMIN, y va directo al rubro «Sueldos» (sin buscar por texto: «administrativo» caía en «Gastos No
  Deducible»). En «+ Aumentar deuda» → Gasto a crédito → «Sueldo administrativo» (lo propone solo si la cuenta ya es de sueldo,
  `estadoDeCuenta().rubro`). Gasto = cuando se ABONA (caja), no al cargar. Datos reales: AP 45c839a6 y deuda 12c60761 con
  categoria; el abono de $200 del 26/11 (d63a3dd7, «PAGO DE FARMASI HUGO») pasó de PAGO_SALDO_INICIAL a PAGO_MANO_OBRA.
  Simulacro `sueldo_acumulado`.
Pendiente del dueño:
1. Instalar la app de báscula v11.64 encima en la tablet (Menú › Preparar actualización).
2. Cada mes, cargar el sueldo de CECILIA con «+ Aumentar deuda» (no hay cargo automático: no se sabe el monto mensual).
Viejos aún abiertos: foto y WhatsApp de ticket en la tablet real; ventas pendientes de ROVINSON vs stock; #552 papel, #558 destino,
#512 MILTON; impresora térmica; adaptar indicador de peso.

## 2026-11-26 · Por Cobrar / Por Pagar: estado de cuenta con historial (kardex)
- «Ver detalle y pagar / cobrar» abre ahora en «📒 Estado de cuenta (historial)» (`EstadoCuenta.tsx`, prop `kardex` de `CuentaDetalleModal`); la pestaña «💳 Con saldo» es la tabla de antes con casillas. Debajo de cada tabla, «✓ Cuentas saldadas» (`CuentasSaldadas`).
- Sin tabla nueva de cuentas: una «cuenta» es la persona como se agrupa en pantalla (mismo nombre). `services/estado-cuenta.ts` arma el historial en cada consulta: cargos = cada AR/AP (también PAID; CANCELLED como renglón «Anulado» oculto por defecto); abonos = `cash_movement_cuentas` + movimiento directo (un pago repartido entre varios cargos sale en UN renglón); lo que bajó sin caja sale de la bitácora nueva `cuenta_saldo_eventos` (disparadores AFTER UPDATE en accounts_payable / accounts_receivable, migración 20261153), que se cruza con el pago de la misma transacción (`now()` igual). Lo anterior a la bitácora: renglón «Abono sin detalle en caja» con fecha aproximada (≈). Si el historial no da el saldo de las cuentas sale «Por cuadrar».
- `GET /estado-cuenta?lado=&nombre=` y `/estado-cuenta/saldadas?lado=` (solo leen; permiso Caja / Por Cobrar / Por Pagar). `listarPorPagar` / `listarPorCobrar` aceptan `{ todas: true }`.
- «+ Aumentar deuda» = deuda manual de la MISMA persona (contraparte de las filas; entre socios no: va por Cuentas entre socios) con comprobante; en Por Pagar a un proveedor puede ser «Gasto a crédito» (`gasto_credito` con `categoria`: cuenta en el mes cuando se paga). `PATCH /deudas-manuales/:id` corrige monto/fecha/concepto/comprobante (permiso «Anular», no por debajo de lo pagado, deja `editado_nota`). Anular un abono = anular el movimiento de caja de siempre.
- 🖨️ Hoja de liquidación desde Por Pagar: al pagar total, lo marcado o un abono, si tocó liquidaciones pregunta «¿Imprimir la hoja de liquidación?» (una por liquidación, con el saldo nuevo) y usa `printLiqBatch` de Liquidaciones (`armarLiqBatches` ahora es función; `ofrecerHojaTrasAbono`, `tocadasPorAbono` = el reparto FIFO del servidor). En el estado de cuenta, 🖨️ en el primer ticket de cada liquidación (`liquidation_batch`). `/liquidations` se puede leer con Por Pagar (solo lectura).
- Por Pagar sin repetir (pedido del dueño): SIEMPRE (el dueño quitó la excepción por permiso del sub-tab «matriz»; el mes a mes se ve con Por Pagar), lo de agricultores (`farmer_id`, no entre socios, no retencion_matriz/campo_servicio/fomento_cruce = lo mismo que lista el mes a mes) ya no sale en «Cuentas por Pagar» (sin chip «Agricultores»; caja «🌾 Agricultores (abajo)» y nota). En `MatrizPorPagar` columna «Acciones» con «📄 Ver detalle y pagar» (o «📒 Historial» si la fila está pagada) y botón con el agricultor elegido; abre `CuentaDetalleModal` con clave `AGR:<NOMBRE>` o `EstadoCuentaModal` si ya no debe. Prop `recarga`: tras pagar se actualiza sin perder mes ni filtros. El mes a mes ya no tiene columnas «Detalle» ni «Tipo» (ocupaban espacio): van en el tooltip del nombre y al desplegar la fila; siguen en el Excel. Arriba del mes a mes, recuadro «💵 Pagar o abonar a un agricultor» (tabla `cuentasTabla`: en el celular salen tarjetas) y botón «💵 Pagar / abonar» junto al nombre en cada fila; ya no hay columna Acciones a la derecha (en el celular no se alcanzaba).
- No hay rubro activo de sueldos (PAGO_MANO_OBRA está desactivado): preguntado al dueño cómo quiere que cuente el sueldo de CECILIA. Simulacro `estado_cuenta` (revisa además que TODAS las cuentas existentes cuadren).

## 2026-11-24 · Hoja de Caja con lo último arriba
- `CajaHoja.tsx`: lo más nuevo arriba, saldo inicial al fondo, captura fija bajo los títulos (thead sticky). El saldo de cada fila se calcula hacia adelante y luego se invierte.
  Orden «Como se registró» (por defecto) o «Por fecha» (se recuerda por equipo). Buscador, Todo/Entradas/Salidas y renglón por día.
- «Tipo de operación» (0 automático, 1 venta, 2 pago arroz, 3 compra, 4 gasto): fija el destino; arroz y compra calculan cantidad × precio. El tipo se queda para la siguiente fila.
- Migración 20261146: `cash_movements.registro` (orden de llegada; lo viejo tomó el de su fecha). Solo para ordenar.
- Hoja del día (`CajaDia.tsx`): vista «Lo último arriba» por defecto (una captura con tipo ⬇/⬆/🚜; ← → lo cambian con la celda vacía, porque Alt+número ya cambia de negocio) y «Por bloques (como el Excel)», intacta; se recuerda en `bascula-erp:caja-dia-vista`. Migración 20261147: `caja_renglones.registro`, misma numeración; `armarFilas` ordena por registro.

## 2026-11-26 · Por Pagar › Agricultores mes a mes
- `MatrizPorPagar.tsx`: pestañas por mes (`GET /cash/payables/matriz-meses`, siempre incluye el mes en curso), filtros agricultor / tipo (Compra, Lote, Liq, Deuda anterior, Préstamo) / estado que se quedan al cambiar de mes, «Liq N» por orden del mes, 3 abonos + «Otros abonos» (4.º en adelante y lo sin caja), detalle al tocar el agricultor.
- `matriz-mensual`: ordena por número de lote ascendente y luego fecha (lo sin lote al final) y trae a quién fue cada descuento: flete/cosecha de Transporte (`campo_servicios` origen liquidación + `campo_servicios_saldo`), de terceros (`flete_tercero`, `cosechadora_tercero`) y báscula a la Matriz (`retencion_matriz`), con lo que falta. Solo consulta. Simulacro `matriz_por_pagar`.

## 2026-11-26 · Por Cobrar / Por Pagar: «+ Registrar deuda manual»
- Préstamo o deuda antigua fuera de Ventas, Fomentos y socios. `routes/modules/deudas-manuales.ts` (`/deudas-manuales`, permiso Caja / Por Cobrar / Por Pagar; anular con «Anular» y solo sin cobros/pagos posteriores), tabla `deudas_manuales` (migración 20261152). La cuenta vive en accounts_receivable / accounts_payable con `reference_type 'deuda_manual'`: DEBE = monto, HABER = ya abonado (sin caja), fecha = la de la deuda. Persona escrita: se busca (cliente/agricultor o proveedor/agricultor) o se crea (cliente en CxC, proveedor en CxP); con un socio se rechaza (va por Cuentas entre socios). Pagarla = `PAGO_SALDO_INICIAL` (no es gasto del mes).
- `DeudaManual.tsx` (botón junto a «Cuentas entre socios» y «Cruzar»), filtro «💵 Préstamos y deudas» en las dos vistas. Regla de consistencia nueva. Simulacro `deuda_manual`.

## 2026-11-25 · App de la báscula v11.64 (255): menú nuevo
- Menú ⋮ = `PanelLateral.java` (panel por la derecha con páginas y flecha atrás; solo dibuja). Páginas en MainActivity (`paginaMenu`, `paginaReportes`, `paginaCierre`, `paginaImpresora`, `paginaWifi`, `paginaCola`, `paginaConexion`, `paginaNube`, `paginaExcel`, `paginaRespaldo`…). Arriba «lo que hay que revisar» (`cosasPorRevisar`, también pone un punto amarillo en el icono). De 27 opciones a 12 cuadros + Ayuda.
- Fallas arregladas: «Cerrar sesión» vaciaba la tablet con un toque (ahora: todo enviado + clave + escribir BORRAR + copia antes); «Restauración de fábrica» borraba Firebase, Drive y las copias y no vaciaba Room (se quitó: ahora «Volver a bajar los tickets del ERP», solo modo principal, con copia); restaurar una copia ya es todo o nada y después pide al ERP lo que falte; el cierre del día daba «NO CERRADO» si el ERP tenía más tickets que la tablet (`DailyClosingPolicy` ahora `<`); con Android 10+ la Epson de siempre se tomaba por «otra» (MAC ilegible); «RESTAURAR» de la impresora sin preguntar; la «Copias» de ajustes no se usaba (nueva `copias_por_ticket`, en Menú › Impresora).
- Pantalla: fecha y hora arriba, pestañas + botón del ERP en una fila, el resumen dice cuánto de 0.11 y de corriente, «Último» abre el ticket (reimprimir/WhatsApp/corregir), «Sus placas» al escribir un cliente conocido, filtros Todos/Hoy/Ayer/Por enviar con total de QQ en el historial; abajo solo se ve la impresora y lo que tenga problema. Reportes con fechas y por cliente/placa/día (`ReporteBascula.java` + prueba). 288 textos con tildes (nunca el ticket impreso ni claves).
- Publicada en `backend/app-tablet` (no se versiona) y en Documentos\BASCULA\INSTALAR-ESTE-Bascula-v11.64.apk. Fuente: `AndroidStudioProjects\BASCULA`; copia con git en el scratchpad (`bascula-app`, etiqueta v11.64).

## 2026-11-25 · Inicio y Configuración › Estado
- `/dashboard/panel`: las ventas se multiplicaban por los productos de cada venta (JOIN con sale_items) y lo «seco» se sumaba encima de la cáscara; el arroz de clientes de pilada salía como inventario de CEYRO. Corregido; ya no hay «utilidad» ni «alertas» (restaba solo lo liquidado). Simulacro `panel_inicio`.
- `PanelIntegral.tsx` + `panelIntegral.css` (antes dentro de App.tsx), `EstadoSistema.tsx` (pendientes primero, lista completa plegada). `btnPrimary` no existía: se usa `primary`.

## 2026-11-25 · Fotos del camión (tablet → ERP)
- `services/ticket-fotos.ts`, tabla `ticket_fotos` (migración 20261151), `POST /api/bascula/fotos` (JPG crudo, credencial de la tablet; 404 = el ticket aún no llega, la tablet reintenta). Archivos en `C:\BASCULA-Fotos` (env `FOTOS_BASCULA_DIR`; fuera de OneDrive y de los respaldos de la base), 6 meses, tope 4 por ticket. Báscula muestra 📷 (`FotosTicket.tsx`, `GET /tickets/:id/fotos`, `/tickets/fotos/:id`). Simulacro `ticket_fotos`.
- App 11.63 (254): `FotosTicket.java` (archivos, sin tocar Room), botón opcional en el pesaje, máximo 2, sello al enviar, Menú › Fotos del camión para apagarlo.

## 2026-11-25 · Liquidación: fomento pendiente y cosechadora sin parte
- «¿Se le descuenta de este arroz?» Sí / No: con «No» el fomento no se toca (se cobra después en Fomentos › Registrar Pago) y queda `liquidations.nota_fomento`.
- Cosechadora de Transporte sin parte: `services/cosecha-por-asignar.ts` crea el parte con la máquina «POR ASIGNAR» (`campo_activos.por_asignar`, inactiva y oculta en las listas). En Transporte › Partes Diarios se le pone máquina y operador, o se enlaza con un parte ya ingresado (`POST /campo/partes/:id/asignar`, `GET /campo/partes/por-asignar`); se puede corregir hasta que se le pague al operador. La cuenta por cobrar pasa a la máquina real. Anular la liquidación borra los no completados. Migración 20261149. Simulacro `liquidacion_fomento_cosecha`.
- Anticipos: misma pregunta (`sin_anticipos` por línea, `nota_anticipo`, `GET /liquidations/anticipos-agricultor`, migración 20261150); «Desc. anticipo» pide confirmación si se eligió no descontar. El «Estimado a pagar» ya resta los anticipos.
- `liquidaciones` K2/K3 y `modulos` D8 fallan por datos reales o de antes (no por esto).

## 2026-11-24 · Gana: precio de la cáscara a mano
- Partida sin liquidar: precio de compra escrito en el Gana (`processing_batch_drying_lots.precio_cascara_manual`; pilada sin partidas: `production_yields.precio_cascara_manual`; migración 20261148). Con la liquidación hecha vale la liquidada. Solo alimenta el cuadro (y el Resultado mensual, que usa `ganaCalc`). `PATCH /processing-batches/:id/precio-cascara` (EDITAR_PRECIOS). Simulacro `gana_precio_cascara`.

## 2026-11-24 · Producción: Secadoras y Stock en la misma pilada
- Las dos listas conviven («Entra a esta pilada» muestra todo). Principal = la secadora elegida; si no hay, el primer lote de Stock. Mismo socio, tipo de arroz y clase (propio/servicio).
- Proceso guardado: `report.juntos` (secados) y `report.juntos_lotes` (lotes sin secado); su cáscara también sale de bodega. Se guarda siempre con la clave con que se retomó (`borradorCargado`). Al cerrar, el servidor borra los borradores de todo lo que entró.
- `/lots/dry-in-storage`: `has_draft` también para secados guardados y lotes juntados; un lote con cierre a medias (IN_PROCESS) sigue recuperable. Simulacro `produccion_mixta`.

## 2026-11-24 · Las pantallas se ponen al día solas
- Lo que guarda otro equipo se ve en ~20 s: `services/cambios.ts` (marca en memoria, sube en `auditMiddleware`; `X-Equipo` evita contar lo propio) viaja en `GET /notificaciones`. En `App.tsx`, `revisarCambios` espera si se escribe o hay ventana abierta y solo corre en las pestañas de su lista (no nómina, liquidaciones ni ajustes).
- Saldos iniciales › cáscara: el lote SI-… nace «guardado» (`apartado_arianos`) y sale directo en Producción › Desde Stock; antes había que pasar por Reportes › Lotes guardados.
- «↻ Actualizar» también recarga lo propio de la pestaña (`recargarPestana`): antes en Producción no traía el historial ni los procesos guardados.

## 2026-11-24 · App de la báscula v11.58 (código 249) y su parte en el ERP
- App en `C:\Users\Usuario\AndroidStudioProjects\BASCULA` (fuera del repo, sin git). Copia de la 11.57: `C:\BASCULA-Respaldos\app-bascula-v11.57-antes-20261123`. Base Room sigue en v6.
  **Pendiente del dueño: instalarla ENCIMA en la tablet** (Menú › Preparar actualización, sin desinstalar). Se probó completa en una tablet virtual, no en la física.
- Envío: WiFi del local → buscar la PC en la red → `https://erp.ceyroerp.com`; sin exigir internet (antes, con WiFi sin internet no enviaba nada), reintento cada 30 s…, borrados
  avisados al ERP, rechazados con motivo, serie 900 001+ fuera de la numeración, tablet vacía no empieza en 000 001, credencial renovada sola.
- Servidor: `services/bascula-tablet.ts` (estados, nombres, borrados), `bascula-device-auth.ts` (tablet bloqueada no revive; versión y pendientes), rutas `/api/bascula/eliminados|estados|catalogo|app`,
  migración 20261145. Firebase ya no quita un pesaje en espera que no conoce. Panel «📱 Tablet» en Báscula. Simulacros `tablet_bascula`, `bascula_movil`, `ticket_quitado`.
- `utils/red-local.ts`: la clave de instalación (va dentro del APK, y el APK está en una página pública) solo sirve desde la red del local; por internet, solo la credencial propia de la tablet.
- **Versiones nuevas desde el ERP** (para 11.58 en adelante): poner en `backend/app-tablet/` (no se versiona) el APK y `bascula-update.json` `{versionCode, versionName, archivo, sha256, notes}`; la tablet lo
  ofrece sola (revisa cada 12 h o en Menú › Actualizaciones). Compilar SIN `-PDEVICE_SYNC_KEY` y firmar con la misma firma de siempre (`~/.android/debug.keystore`).
- v11.62 (253): ticket como imagen (`TicketImagen.java`, si falla comparte texto) y botón «Enviar por WhatsApp» en el ticket. Probado en emulador.
- v11.61 (252): pestañas PESAJE|HISTORIAL y aviso de versión nueva (revisa al abrir y cada hora). Sin letra ancha (la Epson la ignora).
- 2026-11-24: 11.58 instalada en la tablet real (557 tickets OK). v11.59 (250) publicada en backend/app-tablet: Epson directa sin conexion de prueba previa, copias en un envio, ticket sin renglones vacios y total en letra ancha (EpsonDirectPrinter + test). Falta ver el papel real.
- El emulador de pruebas usa clave inventada, DNS cortado y la base `bascula_erp_ensayo`: nunca la clave real ni el ERP real.

## 2026-11-23 · Caja del día (Matriz)
- Pantalla `components/CajaDia.tsx` + `cajaDiaLeer.ts` (lector por bloque) + `cajaDiaGuardar.ts` (qué es, qué falta y a qué ruta va; cabecera `X-Caja-Renglon`). Va junto a «Hoja de siempre» (botón, se recuerda por equipo: `bascula-erp:caja-vista`). Los socios siguen con su hoja.
- Servidor: `/cash/dia` (`caja-dia.ts`), `caja-renglon.ts`, `caja-contexto.ts`, migración 20261144. Simulacro `caja_dia`. El conteo se anota y NO ajusta el saldo.
- No se guardan desde aquí: sacos (formulario), préstamos, nómina con monto distinto al pendiente. Máquina y Transporte, solo efectivo.

## Último cambio: ➖ Quitar un peso de una secadora en proceso (2026-11-23)

- Secadoras › editar un secado en proceso: botón «Quitar» por peso (`quitarTicketDeSecado`, POST /process-flow/drying/:id/quitar-ticket), también con el
  motor encendido. Recalcula QQ/kg (suma de los pesos que quedan), informe y cuadrilla; el ticket queda libre. Frenos: único peso, cuadrilla
  pagada, finalizado o en Producción. Simulacro `quitar_peso_secado`.
- `services/secado-total.ts` (`recalcularTotalDeSecado`): al quitar un peso o al aplicar un cambio de la báscula se recalculan total del secado, informe y cuadrilla por pagar; lo pagado, el combustible repartido y el cobro de secado solo se avisan. Simulacro `cambio_bascula_secado`.

## Cambio anterior: 🌾 Fomentos iguales al Excel + datos corregidos (2026-11-23)

- **Datos (orden del dueño, con respaldo en `C:\BASCULA-Respaldos`)**: 29 trabajos del 10–18/11 ($1,625.25, caja CEYRO) pasaron de
  GASTO_OPERATIVO a su máquina con hoja de vida (máquinas nuevas: TURBINA POLVILLERA, VENTILADOR DE TAMO, CARACOL DE POLVILLO,
  ELEVADOR); quincena de Lenin ($40, 14/11) a PAGO_MANO_OBRA; fomento ROBERTO 13/11 de $8 a $80; GEOVANY $592.50 cobrado el 18/11
  en la caja de ROVINSON. Fomentos de ROVINSON = hoja del Excel (VALOR 79,492.21 + INVERSION 33,352.50): 48 renglones, 6 cuentas
  «(INVERSION)» con renta 0, 18 cuentas APROBADOS en cero y 11 ciclos cerrados (interés de noviembre $1,774.97 = hoja INTERES 26).
  Diferencias a propósito: PINILLO +150 (13/11) y NELSON +20 (06/11) están en la caja y no en la hoja; JORGE CANCLON 17.57 va al 7% en
  su hoja y al 4% aquí. ANIBAL FAJARDO conserva su pago por banco de 2,572.09 (incluye $57 que la hoja tiene en ROVINSON ANIBAL CHEGUEVARA).
- **Importador del mosaico** (`fomentoMosaico.ts`): sin «RENTA:» tomaba «CUADRAS: 0» como interés 0% (16 cuentas sin gasto adm.).
- El arroz de las cuentas ya hechas (ROBERTO 88.84 QQ, ISIDRO 20.04, LIBERATO) sigue sin liquidar: al liquidar NO descontar fomento otra vez.

## Cambio anterior: 🧰 Arreglos del 12/11 (compras, medio de pago, despacho, Transporte, liquidación)

- **Compras**: el tipo de pago ya no viene en «Contado»: hay que elegirlo. El pago de una compra (cash_movements
  reference_type 'purchase', COMPRA_GENERAL) ya no se anula suelto en Caja (409). Nuevo `POST /purchases/:id/a-credito`
  (admin, botón «💳 Pasar a crédito» en la lista): devuelve el pago a la caja (si sigue vigente) y crea la Por Pagar.
  Regla de integridad nueva «compra a contado vigente sin pago ni Por Pagar». Dato pendiente: COMP-20261112164302-ZCXH
  (STALYN, Adrián, 35.3 QQ, $1,412): su pago se anuló suelto y no hay deuda; se arregla con «Pasar a crédito».
- **Efectivo / banco sin marcar por defecto** (`medioElegido`, `elegirMedio`, `reiniciarMedio`, `exigirMedio` en App.tsx):
  Por Pagar, arroz en cáscara, venta detalle y fomentos no guardan hasta elegir (en cajas mixtas o donde aplica).
- **Transporte**: `espejarPagoATransporte(…, medio)` manda lo pagado por banco a la cuenta BANCO de Transporte (antes
  todo a CAJA). `medioDelPago` en cash.ts. Dato pendiente: 3 cobros del 11/11 (STALYN por banco: $50 + $6.35 + $904.95)
  quedaron en la CAJA de Transporte; gaveta ERP 1416.73 vs manual 376.74 (queda $78.69 sin explicar).
- **Despacho con fecha** (`services/fecha-despacho.ts`, `fecha` en POST /orders/:id/deliver, «📅 ¿Qué día salió el
  camión?»): venta, cobro, cuentas, flete y cuadrilla de ese día (≤30 días; la caja debe estar abierta ese día).
- **Preparar pedido** con arroz allá: tercera opción «⚙️ Sale de aquí (se está pilando)» (`desde_piladora`): todo de la
  piladora con `permitirNegativo`, sin tocar allá. Carros de Transporte se recargan al iniciar sesión y al abrir un despacho.
- **Liquidación**: «💵 ¿Se le paga ahora?» (No / Pagar todo / Abonar) → `pago` en POST /liquidations/lote, usa
  `pagarCuentasEnGrupo` en la misma transacción (fija `app.medio_pago`). Simulacro `arreglos_1112`.

## Cambio anterior: Ventas por asignar sin stock + bajada de tickets quitados (2026-11-10)

- Asignar «Decidir después» a un socio sin stock suficiente ya no se rechaza: `crearVenta(..., { permitirNegativo: true })` → `consumeInventoryFIFO.permitirNegativo` saca lo que hay y el faltante va sin lote con nota «Sin stock suficiente: queda en negativo…»; la regla de consistencia de existencias negativas lo acepta. Simulacro `venta_detalle_por_asignar` C actualizado.
- Bajada de carro: `TICKET_ELEGIBLE` (cuadrilla.ts) incluye tickets quitados que tengan `bajada_manual` (no `__NO__`). Datos: JOSE en #480/483/484/486 de Fredy Villamar.
- Datos: el cobro de Fausto Cayo ($1,492.42) se anuló en CEYRO y se cobró en el BANCO de la caja de STALYN (llegó a su cuenta).

## Cambio anterior: 🎨 Tema fosforescente + revisión general (2026-11-10)

- **Tema**: `styles.css` usa variables por ROL: `--c-brand`/`--c-brand-dark` = tinta (texto y bordes sobre claro), `--c-fill`/`-1`/`-2` + `--c-on-fill` = relleno y su texto, `--c-accent` = tintes y brillos, `--c-tint-1/2/3`. No escribir `#0f766e` ni `color:#fff` sobre relleno de marca: usar las variables. Por defecto verde neón (guía hecha en Canva, diseño `DAHafGlpToI`: #39FF14 / #128000 / #07130B); temas `neon-lima|naranja|rosa|celeste|clasico` en `<html data-tema>` (final de styles.css). En los neón, menú y barra superior van oscuros. `@media print` vuelve a los colores clásicos. Selector 🎨 en el pie del menú (`tema.ts`, localStorage `bascula-erp:tema`, por equipo). Ya no hay un segundo `:root` que pise la marca.
- **Revisión**: 60 reglas de consistencia OK en la base real; 272 pruebas; batería de 132 simulacros: 104 pasan con datos reales y los otros 28 chocan con datos del día o piden datos de partida (13 pasan en respaldo limpio 05/11, 5 más en respaldo 29/10; ninguno es falla de la app). `envejecido_alla` y `prestamos` ahora comparan contra el punto de partida. Siguen atados a datos viejos: cambiar_secadora, sumar_peso_secado, secador_cambio_fecha, secado_cuadrilla_fuera, secado_pasado, envejecido_saco_venta, servicio_pilada_minimo, venta_desde_alla (pide ROVINSON con 0.11 allá), contar_desde (no conoce `quitado_at` y compara contra el corte por fecha), selectora D1 (choca con la selectora real desde 06/11). Barrido de pantallas en copia (puerto 4002, usuario inventado, escrituras bloqueadas): CEYRO 79, STALYN 64, ROVINSON 52 vistas sin errores de red, consola ni textos rotos.

## Cambio anterior: 🏦 Transferencia de pedido que llegó a CEYRO (2026-11-09)

- Caja › Transferencias por confirmar (solo cuando el activo NO es la Matriz): botón «🏦 Llegó a CEYRO» (`llegoAMatriz`, `POST /receivable/:id/llego-a-matriz`). Quita el por confirmar y llama `cobrarCuentasEnGrupo` con `recibido_por` = Matriz y medio BANCO: el cliente deja de deber, entra a la caja abierta de la Matriz y nace cobro_por_socio (CxC socio ↔ CxP Matriz). Simulacro `transferencia_a_matriz`.
- Datos 09/11: la Caja Principal de CEYRO pasó a MIXTA (banco arranca en $0) a pedido del dueño, para que las transferencias no se sumen a la gaveta.

## Cambio anterior: 🧾 Selección › Historial: productos en un modal (2026-11-09)

- La columna «Productos resultantes» muestra un botón resumen (N productos · 📍 QQ allá); al tocarlo abre un modal (portal a body, `selProductosId`) con Producto / QQ / Quedó allá y total. Estilos `.selProdBtn`.

## Cambio anterior: 🧹 Selección: puede volver más de lo enviado (2026-11-09)

- Reporte/recepción de selección ya no se frena si lo recibido supera lo enviado (front `submitFinishBatch` y back `POST /selection/batches/:id/finish`): se guarda y la merma queda negativa. En pantalla el aviso pasó de ⛔ rojo a ⚠ amarillo. Pedido del dueño.

## Cambio anterior: 🔁 Solo secado ya seco → servicio completo (2026-11-09)

- Producción (solo admin): recuadro «🔁 Solo secado ya secos» (`components/SoloSecadoAServicioCompleto.tsx`) con los lotes `SECADO` con secado finalizado y sin pilar (`GET /process-flow/solo-secado/convertibles`). «Pasar a servicio completo» (`POST /process-flow/lots/:id/servicio-completo`, `requireAdmin`): borra el cobro `secado_service` sin abonos; con abonos lo deja en lo abonado (PAID) y `creditoSecadoDelLote` (processing.ts) lo descuenta del cobro de la pilada (AR, `pilado_services` y `maquila_orders` quedan en el valor descontado; la descripción dice «menos lo abonado al secado»). El lote pasa a `SECADO_PILADO` y aparece en Secadoras finalizadas. Mientras se seca sigue el selector de la tarjeta del túnel. Simulacro `solo_secado_a_completo`.
- Datos 09/11: tarifa `pilador_per_saca` = 0 (Matriz, ROVINSON, STALYN): el pilador cobra solo por QQ.

## Cambio anterior: 🚚 Cola de Despachos en lista (2026-11-07)

- Ventas › Cola de Despachos: cada pedido es una fila (punto verde/amarillo, cliente, fecha de retiro con Hoy/Mañana/atrasado). Al tocarla se abre la tarjeta de siempre en un modal (`colaAbierto`, `.colaModal`); Despachar, Editar, Cancelar y Compartir cierran ese modal antes de abrir el suyo. «Ir a Despachar» desde el modal de saldos la abre sola (`focusOrderId`). Estilos `.colaLista/.colaFila` en styles.css; en celular la fecha baja a la segunda línea.

## Cambio anterior: 🖨️ 15×21 con diseño de A4 (2026-11-06)

- `ajustarHtml`: el papel 15×21 ya no ajusta el documento a la hoja chica: lo arma como A4 y lo reduce (`html{zoom}` 150/210, margen 10 mm = 14 mm de A4). Letra más chica, a pedido del dueño. Los otros papeles chicos siguen igual.

## Cambio anterior: 🖨️ Impresión directa cortada: el driver debe saber el papel (2026-11-06)

- SumatraPDF `noscale` imprime sobre el papel predeterminado del driver (A4 en las Epson): un PDF de 15×21 queda corrido y se corta en la hoja real. `ajustesSumatra` manda `paper=` para A4, Carta y 10,5×15 (A6). La L3150 no trae 15×21 ni A5: ese tamaño debe quedar como predeterminado personalizado en Windows, lo hace el dueño (150 × 210 mm). El dueño ya lo guardó (DEVMODE: `dmPaperSize` 256, 150 × 210 mm; `Get-PrintConfiguration` sigue diciendo A4 y no sirve para esto). Sumatra recibe siempre `portrait` o `landscape`: el predeterminado quedó en horizontal.

## Cambio anterior: 👁️ Vista previa antes de imprimir (2026-11-06)

- `verAntesDeImprimir` (impresion.ts): capa con el documento en su tamaño de papel, en un iframe sin scripts; imprime solo con «🖨️ Imprimir». Es la opción VISTA de «Al imprimir», por documento o por grupo; también aplica a reimpresiones (`forzar`). El predeterminado sigue siendo IMPRIMIR. 🧪 Prueba siempre pasa por la vista previa: antes mandaba directo a la impresora.

## Cambio anterior: 🖨️ Orientación por documento (2026-11-06)

- `AjusteDocumento.orientacion` (VERTICAL por defecto; se guarda en cada equipo). `ajustarHtml` voltea el `@page`; vale para la ventana y para la impresión directa (el PDF sale horizontal y SumatraPDF sigue en su modo). Rollos y 10×10 no la muestran. En `ConfigImpresoras`: un recuadro por documento y otro para todo el grupo.

## Cambio anterior: 🖨️ Impresoras: los recuadros de grupo muestran lo elegido (2026-11-06)

- `ConfigImpresoras`: «Todos al papel», «al imprimir» y «a la impresora» volvían al texto inicial aunque el cambio sí se aplicaba, y parecía que no dejaba. Ahora muestran el valor común del grupo (o «distintos») y avisan. Se revisaron los 24 documentos: todos están enlazados con su ajuste. Se guarda en cada equipo (localStorage).

## Cambio anterior: 🏦 Caja con saldo en banco pasa a mixta (2026-11-06)

- `PUT /cash/registers/:id/opening-balance`: si la caja es de EFECTIVO y se le pone banco (o al revés) queda MIXTO y sus movimientos sin medio conservan el de antes. Antes guardaba el saldo y seguía sin separar gaveta y banco.
- `previous-balance` trae `tipo_anterior` y la pantalla de abrir caja propone ese tipo.
- Datos: la caja abierta de STALYN pasó a MIXTO a pedido del dueño ($121.10 gaveta, $201.86 banco). Simulacro `caja_saldo_banco`.

## Cambio anterior: ↩️ Regresar un ticket a Báscula (2026-11-06)

- Báscula › Todos › «↩️ Regresar a Báscula» (`POST /tickets/:id/regresar`, solo administrador, con motivo; `services/regresar-ticket.ts`): un ticket ingresado por error vuelve a pendiente. Borra el `weighing_tickets` (con estado CANCELLED habría que filtrarlo en 46 consultas), deja la entrada de cáscara y le suma una reversa `ticket_regresado` en el kárdex, y borra su flete interno por cobrar.
- Se frena con lote (incluye «Solo pilado», que nace con lote), secadora, pilada, liquidación vigente, ticket liquidado, o flete cobrado o ya pagado al operador. Una liquidación anulada pierde el enlace al ingreso.
- Simulacro `regresar_ticket`.
- El directorio (`GET /farmers` y `/farmers/search`) ya no muestra agricultores inactivos. No hay pantalla ni ruta para desactivar ni para unir fichas.
- Datos 06/11: cuentas por pagar de octubre de STALYN como saldo inicial al 03/11, 60 filas por $87,104.43 (7 son deuda con el socio ROVINSON, $5,078.57). JHONNY ORTEGA es la misma persona que JONNY ORTEGA: sus tickets #449 y #478 pasaron a JONNY con alias y la ficha quedó inactiva.

## Último cambio: 💵 Préstamo de Jacobo, se descuenta de a poco (2026-11-06)

- Por Pagar › JACOBO MACIAS (con la Matriz activa): «¿Cuánto descontar esta vez?», sin regla fija (`PrestamoSelectora`, `services/prestamo-selectora.ts`, `/cash/payables/prestamo-selectora`, tabla `prestamo_descuentos`, migración 20261141). Solo CxP `selectora_servicio` de la Matriz; lo que deben los socios no entra. Del más viejo al más nuevo, en cuentas y en fondos.
- Es un cruce: no mueve caja porque el dinero salió al entregar el préstamo (excepción a «saldar mueve caja»). Sin movimiento de caja, el rastro es `prestamo_descuentos`.
- El préstamo son los fondos POR_LIQUIDAR de la Matriz cuyo `responsable` es igual al nombre en `external_providers`. Cubierto = LIQUIDADO; parcial sigue POR_LIQUIDAR y `fondos_por_liquidar.monto` resta lo descontado. Con descuentos vigentes el fondo no se liquida ni se anula a mano. Anular el descuento: solo administrador, en ese mismo bloque o en el de la selectora (Tarifario), que queda aunque la cuenta se haya pagado.
- Categoría `PRESTAMO_TERCERO` (inactiva, no operativa): las 3 entregas a Jacobo pasaron a ella en la migración, así el Resultado no cuenta el préstamo como gasto. Un fondo nuevo a Jacobo registrado como gasto varios se descontaría igual, pero seguiría contando como gasto. El fondo de ROBERTO no se tocó.
- Simulacro `prestamo_selectora`.

## Cambio anterior: 🧹 Selectora de la piladora y tarifa real al socio (2026-11-06)

- La selectora es de una persona externa que cobra por QQ de arroz blanco pilado (los QQ reales, sin el mínimo del cliente). Configuración › Tarifas a clientes › Tarifario de Servicios: `TarifaClientesSelectora` (`GET /pilado/servicio-config`, `PUT /pilado/tarifa-clientes`, `POST /pilado/selectora`, solo administrador). `selectora_tarifas` (una por fecha; $0 deja de cobrarla) y `selectora_cargos` (migración 20261140).
- **Cobro al socio**: `cerrarProcesoProduccion` ahora usa el `tarifario_servicio` PILADO (antes `labor_rates.pilado_precio_qq`, fijo en $3.75 y sin pantalla: lo del tarifario no llegaba a la cuenta). La tarifa se lee a la fecha del pilado. `labor_rates` queda de respaldo si el socio no tiene tarifa.
- **Al finalizar**: socio = CxC/CxP con la Matriz por (tarifa − selectora) y CxP del socio al dueño de la selectora (`reference_type` `selectora_servicio`). Cliente o arroz propio = el cliente paga todo y la CxP queda a la Matriz. `pilado_services.total` y `service_amount` son lo que le queda a la Matriz; `tarifa_pilada_aplicada` conserva la tarifa completa (costo del socio en Gana).
- Pago: `PAGO_SELECCION`, sin espejo. Costo: socio en `servicios_recibidos` al nacer la deuda; Matriz en el rubro «Selectora» del Resultado mensual (`egresos` suma la CxP del mes, el pago no cuenta). Anular producción cancela la cuenta y frena si tiene abonos.
- El servicio manual `POST /pilado/services` no genera selectora. 
- Simulacro `selectora`. `servicio_pilada_minimo`, `fecha_pilado` y `produccion` D4 fallan por los datos de la copia (sin servicios a clientes, fecha fija anterior al arranque, stock negativo real).

## Cambio anterior: 🕒 Secado ya hecho, solo administrador (2026-11-05)

- Secadoras › «🕒 Secado ya hecho (omitir combustible)» (`SecadoPasadoModal`, `POST /process-flow/drying/secado-pasado`, `requireAdmin`): registra un secado terminado aunque el túnel hoy esté ocupado. Conserva sus fechas (`skipCorrida`, no hereda la corrida en marcha), genera cuadrilla y jornal del secador, y su combustible se omite: `motor_fuel_records` propio en $0 con `pendiente = false`. En ⛽ Combustible pendiente, «🚫 Omitir» (`POST /drying/motor-fuel/:id/omitir`, solo administrador) hace lo mismo con cualquier corrida. Rechaza horas cruzadas con otro secado del túnel. Simulacro `secado_pasado`.

## Cambio anterior: 💾 Guardar Proceso con lotes de Desde Stock (2026-11-05)

- `milling_drafts.lot_id` (migración 20261139): un borrador es de un túnel o de un lote sin secado (saldo inicial, solo pilada). La clave en `/processing-batches/drafts/:id` y `reference_id` de inventario y nómina es el id del lote. Solo un lote a la vez.
- `dry-in-storage` trae `has_draft`: el lote sale del selector y se retoma con Continuar en Procesos guardados.
- Datos: cáscara 0.11 de STALYN al 03/11, SI-031126-001 a -007 (662.24 QQ) en Lotes guardados. SI-031126-008 y -009 (piladas del 03 y 04-nov, 5 y 4 tulas por pesar) quedaron como proceso guardado; lo pilado ya estaba en el stock del 03/11, así que cada uno lleva saldos negativos que lo compensan (el neto no cambió). Al finalizarlos con el total real el stock queda bien: esos saldos NO se anulan. Faltan nombres de turno y N.º de tulas para el pago.
- Simulacro `borrador_lote`. `cascara_borrador` y `stock_varios_lotes` no corren en la copia actual: piden secadoras reales y la base no tiene.

## Cambio anterior: 🧾 Hoja de Caja con dos recuadros y Reglas de la Caja (2026-11-05)

- Como CLIENTE y CONCEPTO del Excel: `sujeto` («¿Quién o qué?») y `concepto` («¿Qué se hizo?»). Se leen juntos con `unir` y se guardan como `sujeto · concepto`.
- Quien escribe la línea entera en el primer recuadro («comida», «20 lb de 0,11») sigue igual: pasa sola al segundo. Vacío + Enter va al segundo.
- Orden de `categoriaDe`: regla con quién y qué → mismo texto antes → regla de quién → regla de palabra → palabras de lo que se hizo → lo más usado con ese sujeto → palabras del sujeto.
- Tabla `caja_reglas` (migración 20261138), `/cash/reglas` (crear y quitar solo administrador). Pantalla: Configuración → Contabilidad → Reglas de la Caja (`ReglasCajaConfig.tsx`), con botón de 7 sugeridas del Excel: NO se cargan solas.
- `detectarMaquina`: «Secadora 3» del Excel = TÚNEL 3. PLAN SISTER es máquina de la piladora, no proveedor.
- Trabajo que dice el área sin máquina («Montacarga · cambio de aceite»): va a su OTROS sin preguntar. Sin área: pregunta y con otro Enter PILADORA · OTROS.
- Medido en 1,720 gastos del Excel aprendiendo: acierta 77.7%, pregunta 13.9%, se equivoca 8.4%; con cliente escrito acierta 82% (antes 74%).

## Cambio anterior: 🏷️ La hoja pone sola la categoría, como el DETALLE del Excel (2026-11-04)

- Cadena: concepto → categoría → rubro del Resultado mensual. El rubro ya salía de la categoría (`clasificarMovimiento`); ahora también la categoría sale sola.
- `cajaHojaLeer.ts`: `PALABRAS_CATEGORIA` se ajustó con los 2,846 egresos con DETALLE del Excel; `TIENE_SU_FLUJO` no pone categoría a lo que tiene su propio camino (fomentos, abonos, nómina).
- Memoria: `GET /cash/conceptos-usados` da la última categoría de cada concepto escrito a mano (180 días, sin anulados ni fondos). Una corrección de la cajera queda aprendida.
- `guardar` y Enter en el concepto calculan la categoría al momento: si no, quien escribía rápido llegaba al monto antes de que la celda se llenara.
- Repuesto, mantenimiento o material sin máquina: se pregunta y con otro Enter queda en PILADORA · OTROS.
- `clasificarMovimiento`: cuadrilla sin rubro propio va al de bajada; polvillo al de pilador.
- Medido sobre 1,720 gastos normales del Excel, simulando que cada corrección se aprende: acierta 73%, pregunta 17%, se equivoca 9.9%.

## Cambio anterior: 🧭 Todo desde la hoja de Caja (2026-11-04)
- Pedido del dueño: «que todo se pueda hacer en la Hoja de movimientos». `components/cajaHojaLeer.ts` (pura) entiende lo escrito como en el Excel: `leerVenta` («20 lb de 0,11»), `leerCuadrilla` («cuadrilla embarque 315 x 0,20»), `leerPersona` (no adivina con dos candidatas), `leerResponsable`, `categoriaPorPalabras`.
- `CajaHoja`: «¿Para qué?» es el enrutador (tipos nuevos: venta, cuadrilla, fondo, agricultor, cobro, pago); lo que falte se pide en `.cjh-extra`, debajo de la fila. 💳 abre «¿Cómo se pagó?»: gaveta, banco, lo pagó un socio o a crédito. De Transporte con socio o crédito va a `/campo/mantenimientos/nota` o `/campo/movimientos` y se ve en la hoja como «no sale de caja» (`creditosTransporte`).
- **Cola**: Enter limpia la fila al instante y `procesarCola` guarda en orden; una sola relectura al final (`onRefrescar`). `guardarFilaHoja` ya no relee la caja. Lo que falla queda en rojo con Corregir, Reintentar y Quitar. Los inputs ya no se bloquean.
- Servidor: `POST /cuadrilla/pago-directo` (nace el registro con origen CAJA y se paga solo ese; al anular el pago el registro se borra en `reabrirPagoNomina`; tarifa = monto/cantidad, anotada si difiere del catálogo). `/advances`: `pagado_con_banco` y `fecha`. `/sales/retail`: `fecha`.
- Lo que no cabe en una fila (sacos, fomentos, mantenimiento, formulario completo, nómina semanal) abre `.cj-capa` sobre la hoja (`cajaEnCapa`); `cajaSubTab` «nomina» muestra `PagarSemana`. Las cajas de socios también tienen «¿Para qué?» (sin cuadrilla, Transporte ni máquinas).
- Sin imprimir: la venta desde la hoja no saca ticket; para ticket, Otros registros › Venta Detalle. Cobros y pagos de cuentas solo con fecha de hoy y solo cuentas de la caja activa (el cobro de un cliente de un socio sigue en Por Cobrar).
- Simulacro `hoja_todo` (30). `venta_detalle_por_asignar` A9 y D5 fallan en la copia por la venta real de polvillo $14 por asignar del 04/11 (ROVINSON con -18.10 QQ).

## Cambio anterior: 🔐 Revisión de permisos (2026-11-04)
- Pedido del dueño: revisar los permisos como profesional. Se cruzaron las 565 rutas del servidor con la matriz y se comparó, ruta por ruta, qué podía y qué puede cada una de las 14 cuentas reales antes de publicar.
- **Sesiones** (`require-auth.ts`): `sesionVigente` lee rol y activo de la base en cada petición (antes un admin degradado o desactivado seguía 12 h, y en `/auth` podía crear usuarios). `users.sesiones_desde` (migración 20261137): cambiar la clave o `POST /auth/users/:id/cerrar-sesiones` corta las sesiones; `PUT /auth/me/password` devuelve token nuevo. Un fallo de la base da 500, no 401 (si no, la web sacaría a todos). El motivo del cierre sale en la pantalla de entrada (`leerAvisoDeSesion`).
- **Cerrado por defecto**: escritura sin regla = 403 para operadores. Prefijos sin módulo a propósito en `ESCRITURA_SIN_MODULO`, lecturas libres en `LECTURA_SIN_MODULO`. `cobertura-permisos.test.ts` falla si se monta un prefijo sin clasificar. Decisiones puras en `rechazoDeEscritura` y `rechazoDeLectura`.
- **`LIMITE_DE_MODULO`**: un módulo abre solo lo que usa su pestaña (Por Pagar en `/cash` solo `/payables`, Caja en sacos y repuestos solo la compra, Gana precio y WhatsApp, Secadoras la guardia, Mostrador la venta). `inventory` solo Inventario; `selection` solo Selección; `labor` y `cuadrilla` ya no los abre Producción y sí Nómina (antes el servidor le negaba a Nómina la cuadrilla, y a Costos Operativos `/costos`). Así el «Solo ver» de Selección y Nómina ya no se salta con otro módulo.
- **Sub-pestañas**: el servidor exige VER también en Nómina (`exigeVer`): sin Pagos ni Sueldo Administrativo no se leen ni pagan sueldos. Lo que se paga desde Pagos (`verCon`, `alt`) sigue saliendo de ahí. Secciones nuevas en la matriz: Caja, Báscula, Secadoras, Inventario, Por Pagar, Liquidaciones y Fomentos. Sin ninguna marcada ve todo, como siempre; nadie real las tiene marcadas.
- **Anular solo administrador**: faltaban reversar en Transporte, quitar tarifa y documento de flota, eliminar equipo y categoría, borrar manual del resultado y deshacer cuota por fuera. Traspaso de lote o ingreso exige Báscula en los DOS accionistas (`exigirModuloEn`). `/documents` filtra por accionista.
- **Matriz**: fila «Dashboard» renombrada a Panel Integral (ve cifras de TODOS los accionistas; el Inicio lo ven todos sin ella). Ayuda en los permisos especiales. «CLAVES ANTIGUAS» al final de la tabla con Quitar (`Cuadrilla`, `Gestión de Cuadrilla`, `Servicio Pilado`, `EDIT:Dashboard`). Perfiles por columna (`PERFILES_PERMISOS`). Marcar todo ya no da permisos especiales, Panel Integral ni Mostrador. `permisosUtil.ts`.
- **Usuarios**: tabla compacta, último uso (`users.ultimo_ingreso_at`, se actualiza al entrar y al renovar), botón Cerrar sesiones, tarjeta «¿Quién puede qué?» con «Para revisar». Aviso general de Solo lectura en cada pestaña.
- **Actividad**: guarda ingresos, clave equivocada (solo usuarios que existen), intentos sin permiso (`DENEGADO`) y qué cambió en los permisos (`resumenCambioPermisos`, `res.locals.auditResumen`). `/auth/refresh` ya no se registra: era el 73 % de las filas. Filtro `GET /audit?tipo=accesos`.
- Simulacros: `permisos` ampliado; `sim_base` trae `operador()` porque el rol ya no sale del token (`apiComo(admin.id, …)` ahora ES administrador). Para comparar usuarios reales: `require-auth` viejo con `WRITE_MODULES_BY_PREFIX` exportado contra `rechazoDeEscritura`.
- Publicar con migración: correr la migración ANTES de reiniciar, `sesionVigente` lee `users.sesiones_desde`.

## Cambio anterior: 🔧 Trabajo en una máquina desde la hoja de Caja (2026-11-04)
- Pedido del dueño: la cajera se mareaba con el formulario. En la hoja de la Matriz: concepto + qué se hizo + monto, sin formulario. `cajaHojaMaquina.ts`: `detectarMaquina` reconoce la sección del catálogo por lo escrito («motor piladora» → PILADORA · MOTOR; solo «motor» no adivina) y llena «¿Para qué?» mientras se escribe; nombres cortos Reparación, Compra de repuesto y Materiales; «rodamiento»/«reparación» en el concepto llenan el qué se hizo.
- `POST /equipment/planta/gasto` {maquina_id, clase, monto, description, pagado_con_banco, fecha}: reparación y material = MANTENIMIENTO_EQUIPO con su hoja de vida; repuesto = compra de uso inmediato (REPUESTOS, no crea catálogo ni bodega). Sin máquina no guarda: pregunta cuál y ofrece el formulario para bodega o varios repuestos. Las cajas de socios siguen igual.
- «¿Cuándo se hizo?»: un repuesto instalado sale una vez, como mantenimiento. Simulacro `hoja_maquina` (30).
- Datos: stock de STALYN aquí corregido a pedido del dueño al corte 03/11/2026: 0.11 1,071.54; 3/4 -12.19; fino 6.30; polvillo 161.51 (Corriente, Rechazo, Envejecido y Victor Jara sin cambio).

## Cambio anterior: 🏦 Fomento por transferencia y compras a crédito en el buscador (2026-11-04)
- **Fomento**: la entrega se puede transferir también desde una caja de EFECTIVO (las dos reales lo son; antes no salía el selector y todo bajaba de la gaveta). `pagado_con_banco` y `transferido_a` en `POST /fomentos/:id/entregas`: suma a la deuda con el interés normal, va el egreso FOMENTO_ENTREGA y su RETIRO_BANCO enlazado (`registrarPagoConBanco`), sin aviso de sobregiro. Caja mixta: sale por su lado de banco. El concepto queda «Fangueada · Transferido a X» y también va en la descripción de Caja, así se encuentra en «¿Cuándo se hizo?». Anular el egreso anula las dos líneas. Pantalla: `EntregaFomentoMedio` en Caja › Fomentos y en el detalle del fomento.
- **Pago por transferencia**: `pagado_con_banco` en `POST /fomentos/:id/pagos`: baja la deuda y la gaveta no cambia (entra PAGO_FOMENTO y sale TRASPASO_INTERNO enlazado, `registrarCobroEnBanco`). Anular el ingreso anula las dos.
- **Permisos de Fomentos** (pedido del dueño): `PERM:FOMENTO_GASTO_ADM` (tasa, por entrega, cobrar hasta; también lo abre EDITAR_PRECIOS) y `PERM:FOMENTO_ELIMINAR` (fomento, entregas y pagos; excepción a «anular solo administrador», que sigue para todo lo demás). Por accionista, en Permisos especiales. Eliminar un fomento con movimientos de caja vigentes da 409, también al administrador.
- **«¿Cuándo se hizo?»**: las compras a crédito salen (fuente `CREDITO`, Matriz y Transporte) con el día de la compra, el total y lo que se debe. Sus pagos ya no salen como otra compra. Un mantenimiento a crédito sale una sola vez, como mantenimiento.
- Simulacro `fomento_transferencia` (48). El simulacro `campo` falla si la copia trae saldo en la CAJA de Transporte (asume 0): es por los datos.
- **Eliminar todos los fomentos** (Fomentos › Archivos, solo administrador; `POST /settings/eliminar-fomentos`): clave, llave maestra y BORRAR, con respaldo antes. No borra si hay movimientos de caja vigentes o pagos de liquidación ligados. Agricultores, caja e inventario se quedan. Simulacro `fomentos_eliminar_todos`.
- **Venta detalle por dólares**: las libras salen enteras hacia abajo ($10 a $0.48 = 20 lb, no 20.833) y el peso se puede cambiar a mano; así salen del inventario, pantalla y ticket (antes solo el ticket las redondeaba). Menos de 1 lb: exacto. El total sigue siendo el monto pedido.
- Datos: Lira Azul se reactivó a pedido del dueño. Stock de producto terminado de STALYN y ROVINSON cargado por Saldos iniciales al 03/11/2026 sin costo (Polvillo de ROVINSON en -18.10). STALYN además tiene Envejecido 55 QQ aquí y, en «Allá: Victor Jara», Envejecido 215.60, 3/4 102.20 y Polvillo 43.80 (el 3/4 y el polvillo se restaron de lo cargado aquí).

## Cambio anterior: 🔁 Reintentos sin duplicar y todo a la vista en celular y tablet (2026-11-04)
- **Envío único** (`http/envio-unico.ts`, tabla `envios_recibidos`, migración 20261135): la web manda `X-Envio-Id` en cada escritura (`api.ts`). Si la respuesta se pierde y se repite lo mismo, el servidor contesta lo de la primera vez. Lo que falla o pide confirmar libera el id. Sin id o si la tabla falla, todo sigue como antes. El id solo se reusa si no hubo respuesta (30 min). Espera máxima por envío: 90 s. Simulacro `envio_unico`; `SIM_ENVIO_ID=1` hace que todos los simulacros manden id.
- **Celular**: en todo el ERP la tabla que no cabe pasa sola a tarjetas (`tablasDelErp` y `noCabe` en `campo/tablasMovil.ts`, ≤ 700 px) y la que cabe se queda como tabla; también si crece después (el vigilante mira cambios, `<details>` abiertos y giro del teléfono). `enTarjetas` la fuerza. La primera celda es el título y la etiqueta junta las filas de encabezado («CASC 0.11»). Con dibujo propio, fuera de esto: `.cjh-tabla, .cuentasTabla, .basculaTicketsTable, .nomHist`. CSS ya no depende de `body.campoActivo`. Las pestañas (`cajaSubNav`, `ventasTabs`, `segmented`) bajan de línea.
- **Tablet y portátil**: hasta 1500 px la última columna con botones de un `.cajaTable` o `.tablaConAcciones` queda fija a la derecha (con el menú lateral, a 1280 px quedan menos de 1000 para la tabla); Hoja de Caja y líneas del pedido ajustan anchos.
- **Pedido para compartir**: `.pedidoLineas` en grilla con clase, sin «/ QQ». En el celular toda grilla con `grid-template-columns` en línea pasa a una sola columna y las tablas de un modal se dibujan como bloque: para columnas fijas, usar una clase.
- **Fechas**: Fomentos proponía la fecha UTC (de noche, mañana): ahora `hoyLocal()`. `useRecargaAlCambiarDia`: si cambió el día y nadie tocó la app hoy, recarga (con servidor arriba).
- **Índices**: migración 20261136 para cuando crezcan los datos.
- **Pedidos y sacos**: un saco en 0 nunca bloquea (al preparar queda en negativo y sale en Sacos por comprar; simulacro `pedido_saco_negativo`). El bloqueo real era la cobertura de la pantalla: `respaldoDeMarca` no contaba los bultos llenos de las marcas (`idsTerminado`), el servidor sí. Datos: Lira Verde no tiene sacos en el catálogo (`sin_saco`, no se descuentan).
- **Barrido de pantallas**: recorrer menú y pestañas midiendo controles fuera de la vista encontró todo lo de celular y tablet. Para probar con permisos limitados: usuarios inventados en una COPIA con clave propia; nunca firmar sesión de una persona real ni tocar el servidor real con eso.

## Cambio anterior: 🌾 Arranque conservando la cartera, fecha en la Caja y cobrar varios partes (2026-11-03)
- **Borrado**: casilla «Conservar agricultores, fomentos y préstamos» (`conservar_cartera`, `CARTERA` en datos-prueba.ts; marcada por defecto). Las cuotas ya vencidas quedan `pagada_fuera`; los préstamos ANULADO se borran.
- **Préstamos**: cuota pagada por fuera (`pagada_fuera`, migración 20261134): rutas `/cuotas/:id/pagada-fuera`, `/pagadas-fuera` (hasta una fecha) y `/cuotas/:id/deshacer-fuera`. Baja la deuda, no mueve caja, su interés no entra al resultado.
- **Caja**: fecha en la hoja (`fecha` en POST /cash/:id/movements y /equipment/transporte/gasto). `fechaValidaDeCaja`: desde que se abrió la caja hasta hoy y nunca en un mes cerrado; `fecharMovimientosDeCaja` mueve lo de la transacción (created_at = now()). La fecha se queda para pasar varios del mismo día; Esc vuelve a hoy.
- **Transporte**: marcar partes y «Cobrar marcados» (`/campo/partes/cobrar-varios`, un precio de cosecha y uno de flete, todo o nada; `cobrarParte` compartido).
- Simulacro `arranque_cartera` (52 comprobaciones).
- **Celular**: la primera celda de una tabla de Transporte es el título de la tarjeta (`tablasMovil.ts`), así que `.partesMarca` va en la esquina y la Fecha sigue de título; sin encabezado, «Marcar todos» es `.partesTodos` y la barra `.partesCobro` queda fija al fondo. En Préstamos los botones de la cuota bajan bajo el estado (`.prest__cuotaAcc`).
- **Ojo con el ✓ de la cuota**: el interés entra al Estado de Resultados solo por el movimiento de caja (`JOIN cash_movements`). Desde el arranque se paga con «Pagar cuota»; el ✓ es para lo anterior.

## Cambio anterior: 🔍 Arreglos de la auditoría, listos para empezar de cero (2026-11-03)
- Pedido del dueño: arreglar la app sin tocar los valores (van a arrancar de cero con «Borrar datos de prueba»). Simulacro `arreglos_auditoria`.
- **Balance**: suma `fomentos_por_cobrar` (capital de la cartera activa, sin interés) y avisa `inventario_detalle.qq_sin_costo` (QQ en $0 por falta de precio de referencia).
- **Estado de Resultados**: `ingresos.otros_ingresos` (categorías de tipo INGRESO hechas a mano, sobrante de arqueo y retención de báscula; fuera lo de `INGRESOS_NO_OPERATIVOS`) e `intereses_fomentos` (fomentos cerrados en el período). En la Matriz el combustible ya no se cuenta dos veces (está en sus gastos de Caja): `NO_ES_MATRIZ`.
- **Arranque**: ya no es fijo. `app_settings.corte_arranque` lo pone el borrado (día anterior); `leerCorteArranque`. `CORTE_ARRANQUE` queda como respaldo. El borrado también reinicia «Contar tickets desde» (`bascula_config`).
- **Transporte**: el parte de flete de báscula lleva el día del viaje (`fechaDeTicket`) y sugiere el último operador del carro (sin operador el viaje no llegaba a la nómina); «del grupo» en resultados = accionistas (los agricultores son terceros); las notas avisan partes sin facturar.
- **Otros**: la llave maestra se oculta en la auditoría (y la migración 20261133 tapa la que había); fechas de noche en hora de Ecuador (`toDateOnly`, despachos, lotes, reportes); la Por Cobrar del servicio de pilada queda con `farmer_id`; socios pueden usar RETIRO_BANCO; en la hoja, DEVOLUCION_FOMENTO y COBRO_MAQUILA abren el formulario (ahí se enlazan). Hoja de Caja en tarjetas en el celular.
- Protecciones para el arranque: el borrado hace un respaldo antes (`hacerRespaldo`; si falla no borra nada), «Hoy» avisa el cierre del mes pasado (`cierreMes`), Estado del sistema revisa el disco (`disco`, menos de 20 GB = aviso) y una pantalla que falla muestra `PantallaError` en vez de quedar en blanco.
- Sin cambiar a propósito: `npm audit fix` toca 138 paquetes de Firebase y no se puede probar sin la tablet real; zod pide cambio de versión mayor.
- Resultado: en base recién borrada pasan 100 de 116 simulacros (los otros piden datos previos); con copia de datos actuales, 97 y ninguna falla nueva; 13 de esas fallas son por datos y pasan en base limpia o con respaldo viejo. Pantallas vacías revisadas: sin errores.
- Para probar «desde cero»: restaurar copia, correr `vaciarDatosDePrueba`, reponer tickets y agricultores (lo que baja Firebase) y apuntar `DATABASE_URL` a esa base antes del simulacro.

## Cambio anterior: 💼 Nómina desde el proceso guardado (2026-11-03)
- «Guardar Proceso» ya crea el pago de pilador, estibador y polvillo: `sincronizarNominaBorrador` (labor.ts), filas `worker_payments` con reference_type `milling_draft` (reference_id = túnel). Los nombres van en `report.pilador_name / estibador_name / polvillo_worker_name`. Sin nombre no hay fila (la pantalla avisa).
- Cada guardado ACTUALIZA la fila PENDING (no suma otra). Lo PAID se resta por ROL: queda pendiente solo la diferencia. Bajar lo guardado por debajo de lo pagado no crea saldo negativo.
- Al finalizar, `createProductionWorkerPayments` borra lo pendiente del borrador (conserva nombre y descuento), pasa lo PAID a `processing_batch` (así anular lo frena) y crea solo lo que falta. Descartar con algo PAID = 409.
- Los 2 borradores que había no tienen nombres: su pago aparece al guardarlos otra vez o al finalizar. Un TULA sin N.º de tulas no da pago de estibador hasta que se ponga.
- Simulacro `nomina_proceso_guardado` TODO OK. `produccion_anular` D2 falla por -0.08 QQ de corriente de ROVINSON en datos reales (no es de este cambio).
- Caja: tabla `table-layout: fixed` (Concepto ancho). En celular (375 px) la hoja sigue con desplazamiento lateral (760 px).

## Cambio anterior: 💼 Caja simplificada en 3 zonas (2026-11-03)
- Aprobado por el dueño («Sí, aplica todo»): saldos (gaveta / entró hoy / salió hoy; sin la tarjeta de saldo inicial, que ya es la 1.ª fila), una fila de acciones (🧮 Cuadrar · ＋ Otros registros ▾ · «Más» arriba) y la hoja.
- «Otros registros» (`cajaMenu === "acciones"`): Arroz en cáscara, Venta detalle, Fomentos, Sacos, Mantenimiento de equipos, Cuentas entre socios, Pagar nómina, e Ingreso/Egreso con todos los datos (F2/F3). «Más»: Resumen global (F4), ¿Cuándo se hizo?, Excel, imprimir, cerrar.
- `CajaHoja`: columnas Fecha · Concepto · Entradas · Salidas · Saldo. Categoría y «¿De quién?» son etiquetas bajo el concepto (en la captura, dos combos chicos); código fijo 001 (`CODIGO`), se muestra solo si un movimiento viejo tiene otro. Sin «Conceptos rápidos». Concepto ya usado → Enter salta al monto. Lo de otros módulos se ve SIEMPRE (`is-externo`, gris); se quitó `cajaVerOtros`.

## Cambio anterior: 🚚 Bajada de carro parcial (2026-10-30)
- Volqueta (se vacía sola, «no se paga») en la que un chico ayudó a bajar una parte: en Nómina › Bajada de carro, «🤝 alguien ayudó a bajar una parte» (o ✂️ en un ticket con nombre) pide quién y cuántos QQ; se le paga solo esa parte (QQ × tarifa).
- `mobile_synced_tickets.bajada_qq` (migración 20261132; NULL = todo el ticket). `/cuadrilla/bajadas/asignar` acepta `qq` (null = todo; sin mandarlo no cambia; «no se paga» lo borra; no más que el ticket → 400). `sincronizarBajadas` usa la parte y lo anota «bajó X de Y QQ».
- Además: Cuadrilla › Registros del período y su recibo ya NO muestran la bajada de carro (`/cuadrilla/entries` la excluye salvo `?incluir_bajada=1`).
- Simulacro `bajada_parcial` TODO OK.

## Cambio anterior: ⚖️ Servicio de pilada a clientes: tarifa visible y cobro mínimo (2026-10-30)
- El cobro de pilada a CLIENTE (maquila) usa la tarifa de Configuración › Parámetros de planta (app_settings maestro
  tarifa_pilado_qq; antes leía labor_rates.pilado_precio_qq, sin pantalla). Recargos por saco siguen en labor_rates.
- Mínimo: QQ cobrados ≥ (kg de cáscara ÷ 100) + servicio_minimo_pct (migración 20261130, default 7). `services/servicio-pilada.ts`
  agrega la línea «mínimo por rendimiento» al detalle. A los socios no se aplica.
- POST /pilado/services/:id/aplicar-minimo (admin): recalcula con tarifa y mínimo vigentes; actualiza pilado_services,
  su CxC (saldo ± diferencia), CxP espejo, maquila_orders y production_yields. Botón «⚖️ Aplicar mínimo» en Servicio de Pilado.
- Caja limpia: hoja principal, formulario completo chico (F2/F3), sin duplicados. Simulacro servicio_pilada_minimo.

## Cambio anterior: 🧭 Caja hoja adaptada: «¿De quién?» y 💳 «No es efectivo» (2026-10-30)
- La fila rápida de `CajaHoja` (solo caja de la Matriz) tiene la celda «¿De quién?»: esta caja / 🚜 Transporte (general o máquina) /
  👷 Anticipo · operador / 🤝 socio. Se llena sola si el concepto nombra una máquina («cose 10,1» → COS.10.1, `claveMaq`) o
  «anticipo <operador>». App.guardarFilaHoja manda Transporte/anticipo a POST /equipment/transporte/gasto y socio a
  /cash/:id/movements con por_cuenta_de. Solo salidas. Ventas (VENTA_DETALLE/MAYOR) desde la hoja abren Venta al detalle.
- 💳 `pagado_con_banco` (POST /cash/:id/movements y /equipment/transporte/gasto; `services/pagado-con-banco.ts`): en la misma
  transacción entra RETIRO_BANCO con reference_type 'pagado_con_banco' → el gasto; la gaveta no cambia. Anular el gasto anula
  la entrada; la entrada sola no se anula (409). Solo cajas EFECTIVO (la MIXTA usa 🏦). Simulacro caja_hoja_destinos.
- Permiso especial PERM:SALDOS_INICIALES (tarjeta en el Inicio del usuario; anular solo admin). Simulacro permiso_saldos_iniciales.

## Cambio anterior: 📋 Caja Principal tipo hoja de cálculo (2026-10-30)
- Arriba 4 saldos (gaveta, entradas de HOY, salidas de HOY, saldo inicial) y 3 botones: ＋ Registrar ingreso (F2),
  － Registrar egreso (F3), 📊 Ver resumen global (F4). Atajos en un useEffect de App.tsx (solo en Caja con caja abierta y
  sin otro modal). «Otros registros» pasó a «Accesos directos».
- `components/CajaHoja.tsx` reemplaza la tabla de movimientos: FECHA · CONCEPTO · CATEGORÍA · CÓDIGO · ENTRADAS · SALIDAS ·
  SALDO acumulado (con TODOS los movimientos, aunque los de otros módulos estén escondidos; egresos a crédito en su hora sin
  mover el saldo). Fila de captura al final: Enter/Tab pasa de celda, Enter en el monto guarda (POST /cash/:id/movements),
  Esc limpia. Autocompletado propio `CeldaSugerida` (el datalist nativo se comía el Enter; lista en portal). Categorías
  guiadas (mantenimiento, repuestos, materiales, sacos, activo fijo) abren el formulario completo con lo escrito; sin
  PAGO_AGRICULTOR/FOMENTOS/PAGO_SERVICIO_PILADO. Conserva Anular, 🔁 Repetir y 💸 Liquidar fondo.
- Migración 20261129: `cash_movements.codigo` (NULL = 001) y categorías GASTOS_VARIOS (egreso, con rubro «Gastos varios /
  Donación» en Resultado mensual) e INGRESOS_VARIOS (ingreso), «… / Donación / Contribución económica», AMBOS.
- GET /cash/resumen?desde&hasta[&detalle=fecha] (cash.ts): por día en hora de Ecuador, todas las cajas del accionista;
  saldo al cierre = saldo inicial de la última caja abierta hasta ese momento + sus movimientos. `CajaResumenGlobal.tsx`:
  Por día (movimientos + últimos 30 días), Por fechas, Por mes; Excel (CSV) e Imprimir. Simulacro `caja_hoja`.

## Cambio anterior: 🚜 Transporte: operador visible, recibo de nómina y vista de celular (2026-10-29)
- Partes Diarios: sugiere el operador que manejó la máquina la última vez (GET /campo/activos trae `ultimo_operador`); sin aviso rojo de chofer; Observaciones muestra el agricultor (farmer del parte o del ticket por `origen_uid`).
- El operador (string_agg de campo_partes.servicio_id) sale en CxC (lista y Ver detalle + impresión), Servicios y Reportes › Por cobrar.
- Nómina: `detalle` por fila (fecha, agricultor, QQ) → 📄 Recibo en Ajustes y en «Pagar la semana» (por operador, todas sus máquinas, días distintos).
- Celular: `campo/tablasMovil.ts` (useTablasEnTarjetas en CampoWorkspace) etiqueta td con el th y pone body.campoActivo; CSS ≤700px convierte cajaTable/nomMatriz__tabla/er-tabla en tarjetas (oculta «—», textos largos debajo, tfoot etiquetado). Operadores › Editar sube al formulario.
- Datos: caja CEYRO 29/10 cargada ($482.55; tarjeta de débito de CEYRO = RETIRO_BANCO + gasto). Ventas por asignar viejas ocultas (anulado_at, plata queda). Saldos iniciales de producto de STALYN/ROVINSON BORRADOS a pedido (respaldo CSV en scratchpad de la sesión).

## Cambio anterior: 📦 Empacado por presentación + Total para vender (2026-10-29)
- `inventory_movements.sack_weight_lb` (migración 20261128, con relleno de saldos iniciales desde «N bultos de X lb»): bultos YA LLENOS de cada marca por peso.
- Saldo inicial manda `sack_weight_lb` (solo PACKAGED_GOOD); anular lo copia. `consumeInventoryFIFO` agrupa por (lote, peso), acepta `sackWeightLb` y devuelve los tramos; traer-allá conserva el peso.
- Preparar pedido (orders.ts `descontarInventarioPreparacion`): línea de marca con presentación explícita → primero bultos llenos de esa marca+peso (piladora, luego allá = retiro), el resto del arroz base. `planSacosPedido` descuenta sacos vacíos solo del resto (`services/empacado.ts`). El respaldo del pedido suma los bultos llenos de las marcas del arroz base.
- GET `/inventory/empacado`; el modal de marcas muestra 📦 bultos por peso. Inventario: «🧮 Total para vender» une marcas con su arroz base (Flor/Oso → 0.11); «Otros stocks» ya no repite marcas. Simulacro empacado_presentacion.

## Cambio anterior: 📍 Saldo inicial de arroz pilado con presentación y «Allá» (2026-10-29)

- Saldos iniciales › Inventario: «Presentación» (bultos × peso del saco; 25 lb = @ arroba) calcula los QQ y se anota en
  el detalle (el inventario sigue en QQ por producto, sin presentación). «¿Dónde está?»: piladora o «Allá: <proveedor>»
  de selección/envejecimiento (`external_provider_id` → `bodegaAlla`, exportada de selection.ts); la cáscara no puede
  quedar allá. /saldos-iniciales/contrapartes trae `presentaciones` y `externos`. Simulacro `saldo_inicial_alla`.

## Cambio anterior: 📦 Producción › Desde Stock = solo LOTES GUARDADOS, con varios lotes por pilada (2026-10-29)

- /lots/dry-in-storage devuelve SOLO lo guardado (Reportes › Lotes guardados): secados apartados (`stock_kind:
  'secado'`, drying_report_id, tunnel_number, ubicación, agricultores) y saldo inicial apartado (`'lote'`), más los
  servicios «Solo pilada» (PILADO, ya vienen secos). Lo que sale de secadoras sin guardar se pila «Desde Secadoras».
- POST /processing-batches acepta `lot_ids_extra` (lotes sin secado): valida mismo socio/tipo/clase, sin otra pilada;
  enlaza en processing_batch_drying_lots con drying_report_id NULL (migración 20261127 quita el NOT NULL), consume su
  cáscara (PROCESS_INPUT) y suma su entrada. Sin secado, el lote principal también queda enlazado. Al cerrar, todos
  los lotes enlazados quedan PROCESSED; anular los devuelve (ya usaba processing_batch_drying_lots).
- Frontend: Desde Stock con casillas (productionStockPick; los secados primero = principal, el resto como
  drying_report_ids_extra / lot_ids_extra). Simulacros `stock_varios_lotes` y `lotes_guardados_saldo` (regla nueva).

## Cambio anterior: 📦 Lotes guardados con la cáscara del saldo inicial (2026-10-29)

- Migración 20261126: lots.apartado_arianos / apartado_at / ubicacion_arianos. /reports/arianos agrega los lotes
  SI-… (saldo_inicial, WEIGHED, sin proceso) con `saldo_inicial: true` y `detalle` (notas); apartar/ubicación también
  actualizan lots. /lots/dry-in-storage excluye el saldo inicial apartado. Simulacro `lotes_guardados_saldo`.
- Datos: STALYN, cáscara 0.11 de saldo inicial al 14/10: SI-141026-001 (127.57), -002 (90.30), -003 (124.59) = los 3
  lotes de septiembre por pilar del Excel. Categoría de ingreso APORTE_SOCIO «Aporte del socio (de su bolsillo)»
  (AMBOS): dinero que un socio pone en su propia caja; no es venta ni deuda.
- Modal del fomento: «Cobrar hasta» en su propia fila a lo ancho (antes apretado en la primera columna).

## Cambio anterior: 🌾 Cáscara del Proceso guardado + Fomento «Cobrar hasta» (2026-10-29)

- Un «Proceso guardado» saca de bodega la cáscara de sus túneles (principal + report.juntos): movimientos PROCESS_INPUT
  reference_type 'milling_draft_input' (reference_id = túnel), objetivo = −existencia del lote sin ellos
  (`sincronizarCascaraBorrador`, services/borrador-pilado-inventario.ts). Se sincroniza al guardar/descartar el borrador,
  al crear el proceso (POST /processing-batches: el PROCESS_INPUT real la consume y lo apartado vuelve a 0) y al cerrar.
  assertStockNoNegativo no cuenta lo apartado. Un borrador cuyo túnel ya tiene proceso cerrado no aparta nada.
  Simulacro `cascara_borrador`.
- Fomento: el dueño quería «HASTA qué fecha se cobra», no «desde». Migración 20261125 `fomento_entregas.interes_hasta`
  (NULL = hasta hoy/la cuenta); días = LEAST(corte, COALESCE(interes_hasta, corte)) − fecha en los 9 cálculos.
  PATCH /fomentos/:id/entregas/:entregaId/interes-hasta (no antes de la entrega). `fecha_interes` (20261124) quedó
  sin uso. Modal: «Cobrar hasta» (vacío = hasta hoy) y ↺. Simulacro `fomento_fecha_interes`.
- Dato: lote 00007-29-10-26 de FRANCISCO ALVARADO pasó de 0.11 a CORRIENTE (secado, lote, ticket, informe y su
  movimiento de cáscara a CASCARA-CORRIENTE).

## Cambio anterior: 📅 Fomento: «Cobrar desde» por entrega + Procesos guardados con pilar juntos (2026-10-29)

- Migración 20261124: `fomento_entregas.fecha_interes` (NULL = desde la fecha de la entrega). Los 7 cálculos del gasto
  administrativo «por días» usan `COALESCE(fe.fecha_interes, fe.fecha)` (fomentos.ts listado/detalle/intereses/cartera,
  liquidations.ts, fomento-liquidacion.ts SALDO_FOMENTO_SQL, resultado-mensual.ts). PATCH
  /fomentos/:id/entregas/:entregaId/fecha-interes {fecha|null} (EDITAR_PRECIOS; no en meses fijos ni fomento ya
  liquidado). Modal «Gasto administrativo por entrega»: «Cobrar desde» (guarda al salir del campo) y ↺. Simulacro
  `fomento_fecha_interes`.
- /processing-batches/drafts suma los QQ de `report.juntos` y devuelve tuneles_juntos / lotes_juntos; la tabla los
  muestra y la secadora juntada no reaparece en el selector mientras esté en un borrador.

## Cambio anterior: 📅 Fecha de pilado en Producción + botón ⏻ Salir arriba (2026-10-29)

- Producción › «📅 ¿Qué día se piló?» (desde 15/10 hasta hoy; por defecto hoy, vuelve a hoy al finalizar; pide
  confirmación si no es hoy). finish-production acepta `fecha_pilado`; `services/fecha-pilado.ts` (fecharProcesoEn)
  pasa a ese día (hora actual): processing_batches (finished/started/created), inventory_movements del proceso y del
  «Proceso guardado» (milling_draft) de sus túneles, processing_batch_drying_lots, worker_payments PENDIENTES del proceso
  (work_date), pilado_services.service_date y las filas creadas en el cierre (created_at = now(): custodia, insumos,
  maquila, CxC/CxP, rendimiento, informes, sacos). Simulacro `fecha_pilado`.
- Barra superior: botón «⏻ Salir» (con confirmación). En el celular el de la barra lateral quedaba al final del menú.
- Datos 2026-10-29: FRANCISCO ALVARADO (#394, 2.30 QQ, STALYN) como tendal finalizado «ya venía seco» sin pago de
  cuadrilla; agricultor JOSE SALTOS → JOFRE SALTOS (ticket #457; los nombres de báscula no llegan a tickets ingresados).

## Cambio anterior: 🗓️ El secador se paga por el día de la HORA DE INICIO (2026-10-29)

- Regla del dueño: la FECHA DE LLENADO fecha el pago de la CUADRILLA (sin cambios) y la HORA DE INICIO el del SECADOR.
  `diaSecadorSql()` (utils/secador-workday.ts) = día de dry_start_at en hora de Ecuador, si no filled_at, si no created_at.
  Lo usan autoGenerarPagoSecador (día, conteo de túneles, huérfanas), /labor/secador-suggestions, el freno de «reabrir»
  y `recontarJornadasSecador`. Los pagos de cuadrilla siguen por filled_at.
- sync-run recuenta también el (secador, día) que la corrida deja y los días de jornadas pendientes que apuntan a ella.
- POST /process-flow/drying/secador/recalcular {from,to} (admin): recalcula las jornadas PENDIENTES del secador de ese
  rango con la regla vigente (un día sin túneles iniciados queda solo con guardianía). Caso real: HUGO 27/10 = 2 y
  28/10 = 3 (la secadora 3 se llenó el 27 y arrancó el 28). Simulacro `secador_cambio_fecha`.

## Cambio anterior: 🔀 Cambiar de secadora antes de encender el motor (2026-10-29)

- Tarjeta roja de un túnel ocupado sin hora de inicio: «→ Pasar a Secadora X» / «⇄ Intercambiar con Secadora X».
  POST /process-flow/drying/:id/cambiar-secadora {tunnel_number}: mueve TODO lo del túnel (y si el destino está lleno,
  intercambia). 409 si algún secado involucrado tiene hora de inicio/final, combustible o el llenado pagado, o si el motor
  de destino ya arrancó. Cambia tunnel_number, dryer_name, motor_number, lot_process_reports (stage TUNEL_n, título,
  report_data) y nota del lote; `moverCuadrillaLlenadoDeTunel` (cuadrilla.ts) pasa la labor a «RECEPCION A TUNEL n» y
  actualiza el pago pendiente. tunnels-status devuelve id y dry_start_at. Simulacro `cambiar_secadora` (liberarTuneles:false).

## Cambio anterior: ➕ Sumar un peso que faltó a una secadora ya llena (2026-10-29)

- Secadoras: la tarjeta de un túnel ocupado (sin hora final) ofrece «➕ Agregar más arroz a esta secadora» (antes «🤝 Mi
  arroz se echó…»). Guarda con `compartir_secadora: true`. En `createDryingBatch`, cada grupo cuyo dueño+tipo ya tiene un
  secado EN PROCESO en ese túnel se SUMA a él (`sumarTicketsASecado`); los demás quedan como registro compartido.
- `sumarTicketsASecado`: (desde 2026-11-24 también con el motor encendido o reabierto) solo EN PROCESO, sin hora final ni combustible, no tendal y con el
  llenado de la cuadrilla sin pagar (409 si no). Tickets → lote (y sus inventory_movements), drying_tunnel_report_lots,
  QQ/kg del túnel y del informe (`report_data.lots`), farmer del lote (NULL si son varios) y asignaciones LLENADO por QQ
  escaladas + `upsertCuadrillaSecadoraEntry` (en SACOS no se escalan). Respuesta del batch trae `sumados`.
- `assertTunnelCompartible` ya solo bloquea un túnel con hora final. Simulacro `sumar_peso_secado` (usa la secadora 1
  real de la copia con `liberarTuneles: false`); `secadora_compartida` aparta en la copia los secados reales sin combustible.
- Datos del 2026-10-29 (reales, vía API): caja del miércoles 28 (saldo $567.70; categorías nuevas de ingreso de la Matriz
  RETIRO_BANCO y DEVOLUCION_FOMENTO: el banco de CEYRO no se lleva en el ERP); préstamos: STALYN Pichincha 0628395400 y
  0610359600, CEYRO Banco Guayaquil 164306 (desde la cuota pendiente, «otros» = seguros); el combustible del secado de
  ROVINSON del 24/10 quedó completado con costo $0 a pedido del dueño.

## Cambio anterior: 🧮 Cuadre del día sin cerrar la caja (mejora 5 de la caja)

- Caja › Otros registros › «🧮 Cuadre del día» (no sale en cajas de BANCO): contador de billetes ($100…$1) y monedas
  ($1, 50¢…1¢; clave «1m» = moneda de $1), comparado con el EFECTIVO del sistema. La caja sigue abierta.
- POST /cash/registers/:id/cuadre {conteo, motivo}: guarda en `cash_cuadres` (migración 20261123) y, si no cuadra,
  registra FALTANTE_CAJA / SOBRANTE_CAJA (reference_type 'arqueo', reference_id = el cuadre); la caja queda igual a lo
  contado. Más de $1 exige motivo; los centavos no. Ese ajuste no se anula (se vuelve a contar).
  GET /cash/registers/:id/cuadres = historial (sale en la misma ventana).
- El cierre de caja también tiene «🧮 Contar billetes y monedas» (llena el efectivo contado).
- `cash_cuadres` entra al borrado de fábrica. Simulacro `cuadre_diario`.
- Mejoras de caja 1-5 HECHAS.

## Cambio anterior: Nómina del viernes con casillas y sueldo semanal por día (mejora 4 de la caja)

- «Pagar la semana» (Nómina › Pagos y botón «🗓️ Pagar nómina del viernes» en Caja › Otros registros) ahora tiene
  casillas: lo desmarcado queda pendiente. La bajada de carro va toda junta (`bajada`). POST /nomina-semanal/pagar
  acepta `excluir` (claves grupo|rol|nombre), `dias` {staff_id: n} y `confirmar_neto` = total de lo marcado.
- Migración 20261122: `admin_staff.periodicidad` (QUINCENA | SEMANAL) y `dias_semana`, y `admin_salary_payments.dias`.
  En un SEMANAL `base_salary` = PAGO POR DÍA. Sale en el viernes como grupo «sueldo» (pago por día × días, editable),
  período «Semana <lunes>» (`lunesDeSemana`, con prueba). No sale entre las quincenas de /admin-payroll/pending.
- `pagarSueldo()` (admin-payroll) la usan /admin-payroll/pay y el viernes. El egreso ahora lleva reference_id = su pago
  de sueldo; anular uno ya no anula los otros pagados en la misma operación (nomina-reabrir usa reference_id y deja la
  hora exacta solo para los pagos viejos). Simulacro `nomina_viernes`.
- Tras el borrado de fábrica no hay personal: hay que registrar a DANIELA (cocinera, semanal por día), LENIN, CECILIA…
  en Configuración › 💼 Personal administrativo.

## Cambio anterior: Caja › 🌾 Arroz en cáscara (mejora 3 de la caja)

- La pestaña Anticipos de Caja ahora se llama «🌾 Arroz en cáscara». Antes solo listaba agricultores con
  liquidación pendiente. Ahora busca en TODOS y crea uno nuevo desde el buscador (POST /farmers).
- Muestra «se le debe» (Por Pagar de esta caja) y «anticipos sin descontar», con chips de concepto (Anticipo por
  arroz en cáscara / Pago de cáscara / Abono por arroz) y un aviso de lo que pasará.
- Usa POST /advances con apply_to_payables: primero paga lo que se le debe y el resto queda de anticipo.
  El botón ⚡ «Arroz en cáscara» de «Salió dinero» lleva aquí.
- Arreglo: anular en Caja la entrega de un anticipo (reference_type farmer_advances) ahora lo CANCELA y devuelve la
  deuda que pagó (y el neto de su liquidación). Antes el dinero volvía y el anticipo seguía pendiente. Si ya se
  descontó en una liquidación → 409. La regla de consistencia de anticipos ignora los cancelados.
  Simulacro `arroz_en_cascara`.
- Mejoras 4 (nómina del viernes) y 5 (conteo de billetes al cerrar) EN ESPERA.

## Cambio anterior: Secado con la cuadrilla pagada por fuera

- Caso 2026-10-28: la cáscara de ROVINSON (7 tickets, 87.62 QQ) se secó el sábado 24/10 y se registra después. Su
  cuadrilla ya se pagó en el Excel.
- Migración 20261121: `drying_tunnel_reports.cuadrilla_pagada_fuera`. `autoGenerarPagosCuadrillaDeSecado` la respeta
  (no genera llenado ni botada, ni siquiera al completar el combustible o editar).
- POST /process-flow/drying/:id/cuadrilla-fuera {fuera} (solo administrador): quita los pagos pendientes de esa
  cuadrilla (409 si ya se pagó en el sistema); desmarcarlo los regenera. Botón «🧺 Cuadrilla ya pagada» en Secados
  guardados. Simulacro `secado_cuadrilla_fuera`.
- La guardia del secador solo cuenta corridas de lunes a viernes: un secado de sábado no la genera.

## Cambio anterior: Caja «Salió dinero» con atajos y «No es efectivo» (mejoras 1 y 2 de la caja)

- Del Excel PILADORA (memoria `cuadre-caja-adaptacion`): la cajera dejó de poner categoría y usa la columna FOMENTO
  para lo que no es efectivo. Mejoras 3 a 5 (cáscara al agricultor, nómina del viernes, conteo al cerrar) EN ESPERA.
- ⚡ Atajos (`cjAtajos`) al abrir un egreso: Comida, Agua, Gasolina montacarga, Diésel, Estibada, Limpieza, Flete
  (FLETE en socios / GASTO_OPERATIVO·Flete en la Matriz), Fiat, Arroz en cáscara (→ Anticipos), Fomento (→ Fomentos),
  Transporte (gasto de Transporte) y Repuesto. Solo salen los que existen para esa caja. El buscador sigue debajo.
- «¿De quién es el gasto?» ahora también ofrece los socios (`por_cuenta_de`, cruce de siempre), además de la Matriz y
  Transporte.
- 🧾 «No es efectivo» en «¿Cómo se pagó?»: A crédito (CxP de siempre) o «💳 Lo pagó X» (`pagado_por` en
  POST /cash/:id/movements). El egreso queda con su categoría real; al lado entra un COBRO_ENTRE_SOCIOS por lo mismo
  (la gaveta no cambia), enlazados por reference_type `pagado_por_socio`. Primero baja lo que X le debía a la caja
  (`bajarDeudasDe`) y el resto queda como deuda de la caja con X (`crearDeudaEntreSocios`). Anular una línea anula las
  dos y deshace el cruce. Simulacro `pagado_por_socio`.
- Arreglo: el «crédito a favor» de una piladora en Transporte ignoraba que las compensaciones (gasto de Transporte
  pagado por la Matriz, compensación manual) graban una salida con `cxp_id`; quedaba en negativo (-$40.50 de CEYRO).
  `CREDITO_DISPONIBLE_SQL`, convertir-y-aplicar y la regla de consistencia ahora excluyen `cxp_id`.
- Simulacros que fallan por datos reales (no por el código, igual en main): cuentas_entre_socios,
  gasto_transporte_matriz, gasto_transporte_general, caja_auditoria B5.

## Cambio anterior: Secadora compartida (dos dueños o propio + servicio en la misma secadora)

- Caso real 2026-10-28: secadora 2 con 26.69+55.59 QQ comprados de STALYN y un servicio completo de 21.10 QQ de
  CEYRO; se secan juntos y se separan antes de pilar.
- Secadoras › tarjeta roja «En uso» › «🤝 Mi arroz se echó en esta misma secadora»: con «Trabajando en» el otro
  dueño, se llena esa secadora y se manda `compartir_secadora: true` a POST /process-flow/drying/batch.
- `assertTunnelCompartible`: solo si el túnel sigue secando (sin hora final) y sin repetir dueño+tipo (ese se completa
  editando). Queda como su propio registro en el mismo túnel; terminar cierra juntos todos los del túnel, el
  combustible se reparte por QQ (motor_fuel_partes) y la nómina cuenta el túnel una vez (COUNT DISTINCT).
- /drying/tunnels-status ahora trae accionista_id, total_quintals, es_servicio y dry_end_at; la tarjeta lista todos
  los registros del túnel. Simulacro `secadora_compartida`.
- Simulacros `combustible` y `combustible_pendiente` fallan en la copia: necesitan secados previos y la base real no
  tiene ninguno tras el borrado de fábrica (no es por este cambio).

## Cambio anterior: Nota del taller con varios renglones (Transporte) y Configuración de Transporte con menú

- Transporte › Caja › Salió dinero › REPARACION_MANT › «🧾 Nota con varios renglones»: Cant, Descripción, Tipo
  (Repuesto / Mano de obra) y Valor por renglón; Contado (cuenta) o A crédito (CxP EGRESO_CREDITO al taller).
- POST /campo/mantenimientos/nota: un renglón = un campo_mantenimientos (+ equipment_maintenance) con `nota_id` y
  `clase`; de la cuenta sale UN movimiento por el total (varios mantenimientos comparten movimiento_id: migración
  20261120 quita el UNIQUE) o UNA CxP (`cxp_id`). Reversar el egreso anula todos; eliminar la CxP borra sus renglones;
  una CxP GASTO_PAGADO_MATRIZ no se elimina desde Transporte (409). Simulacro `nota_taller_transporte`.
- Configuración de Transporte con el mismo menú de secciones que la de la piladora (`CFG_CAMPO`, `configLayout--campo`).
- Borrado de fábrica: ahora vacía también `secador_guardias` y otras tablas de movimientos (simulacro `borrado_fabrica`).
- Simulacro `campo` falla en la copia porque la CAJA real de Transporte ya tiene saldo (supone que arranca en 0).

## Cambio anterior: Proceso guardado cuenta en inventario (Producción)

- «Guardar Proceso» (PUT /processing-batches/drafts/:id) ya suma al inventario de producto terminado lo pilado
  (blanco 0.11/corriente según el túnel + arrocillo 3/4, fino y polvillo del reporte), del socio dueño del lote.
- Movimientos PROCESS_OUTPUT con reference_type `milling_draft` (reference_id = túnel); cada guardado inserta solo
  la diferencia (`services/borrador-pilado-inventario.ts`, `sincronizarInventarioBorrador`). Lotes de servicio
  (maquila) no mueven nada.
- Descartar el borrador retira lo sumado; finalizar (finish-production y /finish) lo retira y entran las salidas
  reales. Un túnel ya cerrado no se puede volver a guardar (409). Kardex: «Proceso guardado (pilado en curso)».
- Simulacro `proceso_guardado_inventario`. Nota: en la base real ROVINSON ya tenía blanco negativo (-29.05 0.11,
  -6.83 corriente) antes de este cambio (hace fallar D4 de `produccion`).

## Cambio anterior: Pedidos sin conexión (apagón o PC hibernando)

- El personal toma pedidos en el celular aunque erp.ceyroerp.com no responda (Cloudflare 520–530 o sin red =
  `SIN_CONEXION`). El pedido queda en IndexedDB (`web-admin/src/offline/`, base `bascula-erp-offline`, stores
  `lecturas` y `pendientes`) y se envía solo cada 20 s / al volver la red (`useSincronizarPedidos`).
- Cada pedido lleva `client_key` (id del celular): `POST /orders` es idempotente (mismo pedido si se repite, candado
  `pg_advisory_xact_lock`); `tomado_sin_conexion_at` se anota y el aviso a bodega dice «📴 Se tomó sin conexión…».
  Migración 20261115 (índice único parcial).
- Cliente nuevo sin conexión: `offline:<uuid>` en el celular; al enviar se busca por nombre exacto o se crea.
- `apiGet` guarda las lecturas de la lista `SE_GUARDA_SIN_CONEXION` (clientes, productos, presentaciones, stock,
  pedidos, CxC, sacos…) por accionista y las usa sin conexión; en Ventas se precargan las de los otros socios.
- `sw-avisos.js` guarda la app (página + /assets) para que abra sin servidor; registrado en `main.tsx` solo en build.
  No se pudo probar en el panel del navegador: probar en el celular real (p. ej. después de las 00:00).
- Sin conexión NO se despacha, ni se cobra, ni se mueve caja; el stock mostrado es el último descargado.
- Simulacro `pedido_sin_conexion`.

## Cambio anterior: Cuentas entre socios (Matriz ↔ socios)

- Pantalla «🤝 Cuentas entre socios» (Caja › Otros registros, y Por Cobrar / Por Pagar): por pareja, lo que cada uno
  le debe al otro por concepto y un saldo único (`GET /entre-socios/cuentas`, `services/entre-socios.ts`).
- Tres movimientos que se anotan UNA vez: «Pagué algo de un socio» (deuda suya con un tercero → `pay-group` con
  `pagado_por`; o gasto suyo → `por_cuenta_de`), «Le di dinero a un socio» y «Un socio me dio dinero»
  (`POST /entre-socios/dinero`: sale de una caja y entra a la otra; tabla `dinero_entre_socios`, migración 20261112).
- Regla: lo que A paga o le da a B baja primero CUALQUIER deuda de A con B (`deudasDe` + `bajarDeudasDe`, la más
  vieja primero); lo que pase queda como `pago_por_socio` (préstamo). Las deudas por concepto (pilada, sacos, saldo
  inicial) se cruzan SOLO con el botón «Cruzar» (decisión del dueño).
- Caja: «¿De quién es este gasto?» ya no sale en los gastos comunes; el buscador ofrece los tres movimientos.
- Anular (solo admin) desde Caja o el historial deshace las dos cajas, lo descontado y el préstamo.
- Los simulacros aplican en la copia las migraciones pendientes (sim_base). Simulacro `cuentas_entre_socios`.

## Último cambio: Producción protegida y reapertura de lote accidental

- La sección `Subproductos` ya no muestra los tres campos manuales de
  `lb/saco`; conserva internamente el estándar existente de 100 lb para no
  alterar inventario, sacos ni cálculos históricos.
- Producción permite registrar `0 tulas`, pero exige una confirmación visible
  al pulsar `Añadir` o al guardar/finalizar una fila pendiente. La línea queda
  registrada con 0 y no genera pago de tulas al estibador.
- Finalizar con subproductos pero con `0 QQ` de arroz pilado muestra una
  advertencia bloqueante y requiere confirmación explícita, evitando cierres
  accidentales como el detectado.
- El proceso `PROC-20261014161029-FQAL` de SEBASTIAN BANCHON GALLO fue anulado
  mediante el servicio transaccional existente: se compensaron exactamente
  sus 4 movimientos de inventario, se eliminaron 3 pagos pendientes y el lote
  `00001-13-10-26` volvió a `WEIGHED`. La anulación conserva motivo y auditoría.
- Verificación: 226 pruebas backend y build frontend correctos.

## Último cambio: Nómina del secador desde el encendido

- El pago automático del rol `SECADOR` suma el valor por túnel desde que existe
  `dry_start_at`; ya no espera a finalizar el secado.
- Se conserva una sola guardianía por trabajador y día. La carga mixta no
  duplica pagos porque se cuentan túneles físicos distintos.
- `20261097_secador_pago_al_encender.sql` recalcula solo pagos `PENDING`; nunca
  modifica pagos ya realizados.
- Caso real auditado: MARGARO tenía tres túneles iniciados y figuraba con cero
  túneles / `$10.00`; con las tarifas actuales debe quedar en tres / `$25.00`.

## Inicio rapido

- Repositorio: `C:\Users\Usuario\OneDrive\Documentos\GitHub\BASCULA-ERP`
- Rama de trabajo: `main`
- Estado esperado: limpio.
- Ultimo cambio funcional: Producción advierte cierres sin arroz pilado, acepta 0 tulas con confirmación y reabrió de forma auditada el lote accidental de Sebastián Banchón.
- ERP local: `http://localhost:4000/`
- Backend: Node/Express/TypeScript/PostgreSQL en `backend/`.
- Frontend: React/TypeScript/Vite en `web-admin/`.
- Android Bascula: `android-app/` (el proyecto historico tambien existe en Android Studio fuera de este repo).

## Regla de trabajo

Antes de cualquier cambio:

```powershell
git status --short
git log -3 --oneline
```

- Trabajar sobre el estado actual; no borrar ni revertir cambios de otra sesion.
- No finalizar, cancelar ni alterar lotes/tickets reales durante pruebas.
- Las migraciones deben ser aditivas e idempotentes.
- Hacer cambios pequenos, compilar, probar y luego commitear.

## Verificacion habitual

```powershell
cd backend
npm run build
npm test
npm run db:migrate

cd ..\web-admin
npm run build
```

`npm run lint` del frontend ya no tiene errores; conserva numerosos warnings historicos (`any`, variables/componentes no usados). El ultimo cambio no agrego errores de compilacion.

Salud del servidor:

```powershell
Invoke-WebRequest -UseBasicParsing http://localhost:4000/health
```

## Estado funcional reciente

### 🤝 Caja fase 3b: «¿De quién es este gasto?» (2026-10-15, pedido del dueño)
- En la caja de la MATRIZ, al registrar un egreso común se elige «De CEYRO» o «De ROVINSON/STALYN». Si es de un socio: egreso `GASTO_POR_SOCIO` (no operativo para la Matriz) con `por_cuenta_de` + `categoria_por_cuenta` (migración 20261104).
- Se descuenta primero de lo que la Matriz le debía al socio (pares por referencia, queda en `cruces_entre_socios`) y el resto es deuda `pago_por_socio` (CxP socio ↔ CxC Matriz). Anular el egreso lo deshace (`anularPagoPorSocio`). Servicio `services/gasto-por-socio.ts`; GET `/cash/gasto-por-socio/:socioId`.
- El gasto sale en `/reports/expenses`, `/reports/summary` y estado de resultados (`finance.ts`) del socio con su categoría real. Solo contado (sin crédito, fondo, activo, sacos ni máquina). Simulacro `gasto_por_socio`.
- Caja fase 3a (2026-10-15): máquinas de Transporte en «Trabajo en un equipo» (`services/gasto-transporte.ts`, migración 20261103). Pendiente: fase 4 (alertas, duración de piezas, fondos visibles, arqueo por billetes, gastos fijos mensuales, precio de referencia) y fase 5 (foto opcional).

### 📤 CxP explicables y Liquidaciones responsive (2026-10-14)

- `GET /cash/payables` devuelve `detalle_humano` para cuentas actuales e historicas sin modificar datos: fomento indica agricultor y socio acreedor; flete/cosechadora indica agricultor y equipo/prestador; el pago normal indica a quien se compro el arroz.
- Las nuevas CxP de liquidacion ya guardan ese detalle humano desde su origen. La referencia tecnica a la liquidacion permanece en sus columnas para auditoria y reversa, pero deja de dominar el recibo.
- Verificacion real de solo lectura sobre STALYN: ROVINSON `$657.79` se interpreta como `Devolucion de fomento entregado a SEBASTIAN BANCHON GALLO · Acreedor: ROVINSON`; Transporte muestra cosechadora `$40.00` y flete `$22.59` con su agricultor/equipo.
- Liquidaciones en celular convierte cada ingreso en tarjeta con etiquetas QQ/Precio, acomoda flete y cosechadora a una columna, y permite desplazar resultados anchos. Auditoria a `390 px` sin desborde en Liquidaciones, Produccion, Caja, Ventas, Secadoras y Configuracion; tambien comprobado a `768 px` y `1366 px`.
- Verificacion: 226 pruebas backend, builds backend/frontend, lint sin errores (warnings historicos) y preflight sin errores criticos.

### 💵 Nomina de Campo con flujo semanal tipo Matriz (2026-10-14)

- `NominaOperadores` abre en `Pagar la semana`: agrupa las filas tecnicas por trabajador y muestra Ganó, Adicional/Bono, Vales/Descuentos y Neto, con selector de semana y cuenta de pago.
- `Revisar y pagar` abre una vista previa bloqueante con el desglose y total antes de ejecutar el mismo endpoint transaccional existente. No se cambio el calculo ni el guardado de pagos.
- La matriz anterior permanece completa en `Ajustes avanzados` (produccion, tarifas, descuentos y notas por maquina). El historial queda en una pestana propia con su anulacion existente.
- Verificacion sin pagar datos reales: vista semanal, Ajustes, Historial y modal revisados en el ERP local; frontend build, ESLint focalizado y 226 pruebas backend correctos; consola del navegador sin errores.

### 🚜 Nomina de Campo: sueldo semanal y adicionales (2026-10-13)

- Configuracion → Operadores agrega `Cargo / Funcion` y `Sueldo semanal ($)`. Un sueldo mayor a cero activa el pago fijo; vacio o cero mantiene intacto el calculo historico por QQ, viaje o dia.
- Nomina Operadores abre por defecto la semana de lunes a domingo y separa `Sueldo semanal / Base` de `Adicional / Bonos`. La produccion del trabajador con sueldo fijo sigue visible como referencia, pero no vuelve a multiplicar su pago.
- Seguridad: el backend exige un periodo completo lunes-domingo para el sueldo fijo, identifica al operador por ID y evita pagar dos veces al mismo trabajador en la misma semana, incluso ante doble clic o peticiones simultaneas. Los adicionales siguen disponibles aunque el sueldo semanal ya haya sido pagado.
- Migracion aditiva `20261096_campo_sueldo_semanal.sql`: cargo/sueldo en `campo_operadores` y trazabilidad del operador/sueldo semanal en `campo_nomina_pagos`. Aplicada correctamente.
- Verificacion: 226 pruebas, builds backend/frontend, preflight y revision visual en Configuracion/Nomina correctos; no se registraron pagos ni salarios reales durante las pruebas.

### 💰🌾 Caja: Fomentos visibles y movimientos por medio correcto (2026-10-13)

- Corregida la causa de «no aparece ningún agricultor» en Caja → Fomentos: esa vista dependía de haber abierto antes el módulo Fomentos. Ahora carga el catálogo del accionista al entrar o cambiar de socio, con estado de carga, error visible y botón Reintentar. Verificación real de solo lectura: CEYRO mostró 35 fomentos activos y 36 opciones en el selector contando «Seleccionar».
- El formulario rápido valida monto, fomento todavía activo y tope de deuda; bloquea doble envío, muestra el error del servidor y no permite crear saldo negativo por un pago superior a la deuda.
- Caja MIXTA muestra efectivo/banco en Fomentos. El backend ya conserva el medio elegido también en Anticipos y Compra de Sacos; antes el frontend lo enviaba pero esas rutas lo descartaban y el movimiento terminaba como efectivo.
- Auditoría visual de Caja sin registrar movimientos: Venta Detalle, Anticipos, Sacos, Mantenimiento y Nuevo movimiento cargaron correctamente; Anticipos muestra el vacío correcto cuando no hay liquidaciones pendientes. Backend/frontend compilan, ESLint de App sin errores, 221 pruebas y preflight sin errores críticos.

### 🛒 Venta al detalle por dólares y comprador enlazado (2026-10-13, pedido del dueño)

- Caja → Venta Detalle abre por defecto en `Por dólares`: el cajero escribe el monto pedido y el sistema calcula automáticamente libras y QQ usando la tarifa por libra. Se conservan los modos por libras y por QQ.
- El nombre del comprador es obligatorio y usa un directorio unificado de clientes, agricultores (incluidos los de Fomento) y trabajadores. También acepta un nombre nuevo. Las coincidencias se enlazan por identidad/nombre exacto, nunca por parecido parcial.
- Migración aditiva `20261095_venta_detalle_directorio.sql`: `customer_directory_links` vincula la persona original con `customers` sin duplicarla en su catálogo de origen. Respaldo previo: `BASCULA\Respaldos\bascula-erp_venta-detalle_20261013-121645.dump`.
- Nueva ruta transaccional `POST /sales/retail`: cliente, venta, salida FIFO de inventario e ingreso a Caja se guardan juntos; ante cualquier error se revierte todo. La venta queda en el historial comercial y conserva el medio efectivo/banco.
- Verificación visual sin registrar datos reales: 82 personas cargadas; $5 a $0.49/lb = 10.204 lb / 0.10204 QQ. Builds backend/frontend, 221 pruebas y preflight correctos.

### 💵 Caja: egreso corto y opciones progresivas (2026-10-13, pedido del dueño)

- «Registrar en caja» usa un selector compacto Egreso / Ingreso y guía el movimiento en pasos: categoría, detalle/valor y medio de pago. Las categorías frecuentes aparecen primero y mantenimiento, repuestos, activos, materiales y sacos quedan agrupados como procesos especiales.
- En un egreso común, proveedor, crédito, subcategoría y fondo provisional ya no alargan el formulario: están bajo «Más opciones» y reaparecen automáticamente si contienen información. Los flujos existentes de CxP, CxC, fondos, inventario, mantenimiento y sacos conservan los mismos estados, validaciones y endpoints.
- El botón final indica la acción real: «Registrar egreso», «Registrar ingreso», «Guardar en Por Pagar» o «Entregar fondo». Verificado con builds backend/frontend, ESLint sin errores nuevos y 221/221 pruebas backend.

### ⚖️ Ticket que la báscula cambió después de ingresarlo (2026-10-14, pedido del dueño)

- `services/cambio-bascula.ts`: `aplicarCambioBascula` (peso nuevo de raw_payload.cambioPosterior → weighing_tickets (net_weight es GENERADA), mobile ticket, IN de cáscara, PROCESS_INPUT del pilado ±, processing_batches.input_quantity, *_drying_lots, liquidación (qq/bruto/neto) y su CxP neta; rechaza si la liquidación tiene pagos o si es liquidación de lote) y `descartarCambioBascula` (cambioDescartado; la sincronización ya no lo re-marca). Rutas `/tickets/cambios-bascula`, `/:id/aplicar-cambio`, `/:id/descartar-cambio` (admin). UI `BasculaCambios` arriba de Báscula → Tickets. Simulacro `cambio_bascula.mjs` con el ticket real #000 387 (MARGARO): 9.29→16.72 QQ, neto $23.73→$320.93, TODO OK. En la base REAL lo aplica el dueño con el botón.

### 🔔 Pedido nuevo avisa a bodega (2026-10-14, pedido del dueño)

- `avisarPedidoNuevo` (orders.ts): cada pedido crea una notificación tipo PEDIDO (referencia sales_orders) para la MATRIZ («🧾 Pedido nuevo PED-… · N QQ», cliente, marcas, entrega; «STALYN vendió a …» si es de un socio). Campanita (`components/Notificaciones.tsx`): consulta cada 20 s y al volver; avisos NUEVOS suenan, vibran y salen como notificación del sistema si se activó «🔔 Activar avisos en este equipo» (`public/sw-avisos.js`: SW mínimo, sin caché ni fetch). Tocar el aviso abre Ventas → Cola de Despachos (`/?abrir=cola-despachos` o mensaje del SW). Con la app cerrada del todo no llega (eso sería Web Push). Simulacro `pedido_aviso.mjs` OK.

### 💸 Cobro recibido por otro socio + pagos con esa plata, en un paso (2026-10-14, pedido del dueño)

- Caso real: el cliente del socio que VENDIÓ le transfiere a OTRO socio (casi siempre CEYRO) y ese otro, con esa plata, paga deudas del que vendió (cáscara, cosecha/transporte, proveedores). Lo registra el que vendió desde su Por Cobrar.
- `cobrarCuentasEnGrupo` (receivable.ts) y `pagarCuentasEnGrupo` (cash.ts) son ahora funciones (las rutas /pay-group igual). `POST /receivable/cobro-y-pagos-por-socio` {receivable_ids, amount, recibido_por, medio_pago, pagos[{payable_ids, amount}]}: una transacción; responde el saldo total entre los dos (`resumenCruce`) y cuánto se puede cruzar. El pago por otro socio ahora acepta deudas con Transporte (`espejarPagoATransporte`); las deudas con otro socio siguen rechazadas (usar Cruzar cuentas).
- UI: CuentaDetalleModal (Por Cobrar) con «Le depositaron a X» muestra «💸 Con esa plata, X pagó deudas mías» (grupos de mi Por Pagar con monto). Por Pagar: «Lo pagó X» también en deudas con Transporte. Simulacro `cobro_y_pagos_por_socio.mjs` TODO OK.

### ⇄ Cruce de cuentas entre accionistas y Selección (2026-10-14, pedido del dueño)

- Cruce: migración 20261098 `cruces_cuentas_socios`; `services/cruce-socios.ts` (`resumenCruce`: mis CxC cuya hermana es CxP del otro y mis CxP cuya hermana es CxC del otro, sin campo_servicio; `aplicarCruce` FIFO baja por igual las dos caras sin caja, notifica; `anularCruce` devuelve saldos). Rutas `/receivable/cruce-socios` (GET lista, GET /resumen?contraparte_id, POST, POST /:id/anular). UI `components/CruceSocios.tsx`: botón «⇄ Cruzar cuentas con un socio» en Por Cobrar y Por Pagar. Simulacro `cruce_socios.mjs` OK (salvo el aviso de báscula de datos reales).
- Selección › informe: el principal solo ofrece lo ENVIADO (0.11 no muestra Corriente); subproductos: arrocillos, POLVILLO y rechazo (`salidasDeLinea`).
- Retiro del banco a caja: existe en Caja → ⚙️ Opciones → «Depositar / retirar del banco» solo en cajas MIXTO; la caja de CEYRO es EFECTIVO (banco no se lleva ahí).

### 🏦🔄 Transporte: cobro por transferencia/cheque, historial en pestaña y auto-actualización (2026-10-14, pedido del dueño)

- Migración 20261095: `campo_movimientos.medio_pago` (EFECTIVO|TRANSFERENCIA|CHEQUE) y `referencia`. `POST /campo/cxc/abono` acepta `medio_pago` y `referencia` (transferencia/cheque no pueden entrar a CAJA; el concepto agrega «· Transferencia N.º …»). Estado de cuenta → Registrar cobro: Efectivo (CAJA) / Transferencia / Cheque (BANCO u otra cuenta), N.º opcional.
- Partes Diarios en pestañas «＋ Nuevo parte» / «📋 Historial · N por cobrar». `campo/autoRefresh.ts` (`useAutoRefresh`: cada 30 s con la pestaña visible y al volver a la ventana) en Partes, Cuentas por Cobrar y Caja de Transporte: lo hecho en el celular aparece solo en la PC.

### 🚜 Parte con varios clientes el mismo día (2026-10-13, pedido del dueño)

- «Nuevo parte» (Transporte → Partes Diarios): fecha + máquina + operador una vez y filas «Cliente / QQ / observación» con «➕ Otro cliente del mismo día». Con 1 fila usa `POST /campo/partes` (igual que antes); con varias `POST /campo/partes/varios` (un parte por cliente, una sola transacción). Lógica compartida en `crearParte`. Cada parte se cobra aparte; la nómina por DÍA ya contaba fechas distintas (un día aunque haya varios partes). Simulacro `campo_varios_clientes.mjs` TODO OK. Mapeo de rubros: «+ Asignar» solo ofrece categorías/nómina libres.

### ⚖️ Báscula en pestañas (2026-10-13, pedido del dueño)

- Báscula: «📲 Tickets de báscula» (por defecto; ahí se ingresa la materia prima) · «🔁 Corregir accionista» (solo si hay ingresos y más de un accionista) · «🔗 Sincronización» (con punto de estado; ahí están «Contar desde el ticket #» y «Forzar sincronización completa»). `basculaVista` recordada en localStorage; desde Inicio abre Tickets. Solo cambia qué se muestra; la lógica es la misma.

### 🚚📂 Flete por viaje y cambio rápido de accionista (2026-10-13, pedido del dueño)

- Flete POR VIAJE (migración 20261094: `tarifa_flete_viaje` en `campo_clientes` y `campo_config`): cuando el carro no llevó los QQ que debía se cobra el viaje completo. `POST /campo/partes/:id/cobrar` acepta `valor_viaje` (solo fletes; guarda el precio equivalente por QQ y «por viaje» en notas) o `precio_unitario`. `tarifa-sugerida` devuelve `viaje`; PUT de tarifas acepta `viaje` (sin mandarlo no se toca). «Generar cobro»: Por QQ / Por viaje y aviso si por QQ sale menos que el viaje.
- Barra «📂 Trabajando en:» arriba de cada módulo (menos Ventas, que tiene «Vendiendo como», y Transporte): chips de los accionistas donde el usuario tiene ESE módulo (admin: todos; Cuadrilla/Servicio Pilado solo Matriz). Usa `irAOperacion` (recarga y vuelve al mismo módulo); en Configuración avisa si hay cambios sin guardar.

### 🚜 Transporte: tarifas a clientes y documentos de la flota (2026-10-13, pedido del dueño)

- Migración 20261093: `campo_clientes.tarifa_cosecha_qq/tarifa_flete_qq`, `campo_config.tarifa_cosecha_qq/tarifa_flete_qq` (general) y `campo_documentos` (activo, tipo matricula|soat|revision|seguro|permiso|otro, número, vence). Rutas `/campo/tarifas-cliente` (GET, PUT general, PUT :clienteId), `/campo/partes/:id/tarifa-sugerida` (la del cliente por tipo de servicio, si no la general) y `/campo/documentos` CRUD (renovar = PATCH vence). Permiso: sub «config». «Generar cobro» llena el precio sugerido (editable).
- Avisos: `documentosPorVencer` (campo-alertas.ts; ≤30 días, solo máquinas activas) en las alertas de Transporte y en Hoy de la Matriz (`documento-flota-vencido` urgente / `-proximo`, tab «Caja de Campo» sub «config»; `irADestino` abre Campo). Arroz base de una marca en ✎ Editar (`fijarCalidadMarca`). Simulacro `campo_tarifas_documentos.mjs` TODO OK.

### 💲🌾 Descuento por QQ por cliente y saldo inicial negativo (2026-10-13, pedido del dueño)

- Venta Detalle por QQ: el descuento ya no es $0.01 fijo. Migración 20261092: `venta_detalle_config.descuento_qq_defecto` (arranca en $1.00; `GET/PUT /products/venta-detalle-config`) y `customers.descuento_qq` (NULL = el por defecto; `PATCH /customers/:id/descuento-qq`, admin). `ventaDetalle.ts`: `precioAplicadoDetalle(…, descuentoQq)`. La tarjeta de Caja aplica el del cliente elegido y el cajero lo puede cambiar para esa venta. Configuración → Tarifas por libra: por defecto + tabla de clientes con su descuento.
- Saldos iniciales → Inventario: producto/subproducto puede empezar en NEGATIVO (casilla «Queda en negativo», Detalle obligatorio; caso: arroz de un cliente de servicio de pilada usado para un pedido). La cáscara no (es lote físico). Anular un negativo siempre se puede. Simulacro `descuento_qq_inventario_negativo.mjs` TODO OK.

### 🧺📦 Catálogo de productos y sacos: renombrar, borrar sin huérfanos y pestañas (2026-10-13, pedido del dueño)

- Renombrar: `PATCH /products/:id` acepta `name` (`renombrarProducto` en services/catalogo-productos.ts: nombre único sin importar mayúsculas; el CÓDIGO no cambia; en una marca renombra también `marca`/`tipo` de sus sacos y de sus «(Usado)»). `PATCH /sacks/:id/nombre`: saco de MARCA → renombra la marca entera; PROPIO del socio → todos sus pesos; genéricos / subproducto / usados → 400 (se buscan por nombre en cargo-empaque). Pedidos, presentaciones e inventario van por id.
- Eliminar el ÚLTIMO saco de una marca de la planta: si la marca NUNCA se usó se BORRA (producto + presentaciones + sacos sin kárdex; `eliminarProductoSinHistorial`/`usosDelProducto` recorren todas las llaves foráneas a products + `sales_order_items.presentation_id`); con historial se DESACTIVA, salvo stock ≠ 0 o pedidos pendientes (`aviso_marca`). Desactivar el saco (PATCH activo=false) solo desactiva. Volver a crear un saco con el mismo nombre crea la marca de nuevo enlazada. `DELETE /products/:id` (🗑 Eliminar producto en ✎ Editar): borra si no tiene historial; si tiene, desactiva y devuelve `usos`.
- Ventas: el selector «Marca / Producto» ya no tiene nombres fijos: agrupa por tipo (MARCAS / ARROCILLOS / OTROS), solo ACTIVOS, con el orden de siempre primero. `getInventoryProductForBrand` busca la calidad por el saco enlazado (product_id) antes que por nombre. Compras: selector de producto sin inactivos.
- UI: Catálogo de productos en pestañas (📦 Marcas / 🌾 Materia prima / ⚙️ Subproductos / 🍚 Granel; buscar busca en todas), columnas según la pestaña, chip «sin sacos»; ✎ Editar con campo Nombre. Catálogo de sacos: «✎ Nombre» en la fila. 2026-10-13, a pedido del dueño y con respaldo previo: se BORRARON de la base real «Extra», «Lira Verde» y «0.11 Selectado» (ninguna tenía historial; Selectado era solo un destino opcional de Selección, ese papel lo cumple «Producto 0.11»). Simulacro `catalogo_renombrar.mjs` TODO OK.

### 📋 Selección: reporte recibido sin llegada física (2026-10-12)

- Secadoras quedó dividida en dos vistas compactas: `🔥 Secado y túneles` y `🌙 Guardia semanal`; la programación de guardia ya no alarga la pantalla operativa.
- En Selección/Envejecimiento, «Registrar reporte / recepción» ahora pregunta primero por la ubicación real. La opción predeterminada y segura es «Solo recibí el reporte · sigue allá»: registra productos, subproductos y merma, pero asigna todo a la bodega externa del proveedor y no lo deja disponible en la piladora.
- Si el producto ya llegó se elige «El producto ya llegó a la piladora»; todavía se puede indicar una parte que permaneció donde el proveedor. Más adelante, el panel existente «Traer a piladora» mueve ese saldo externo al inventario físico sin duplicarlo.
- Inventario ya no mezcla ese saldo externo con el físico: las categorías normales y el Dashboard cuentan solo bodegas de planta; cuando exista saldo externo aparece una categoría naranja independiente «Fuera de piladora», detallada por producto y proveedor. Selección conserva además la comparación `Piladora / Allá / Total`.
- No se modificó la BD ni el endpoint de cierre: se aprovechó `qty_alla` y la bodega externa ya existentes. Backend/frontend compilan, 220 pruebas pasan y preflight no reporta errores críticos. La separación de la guardia se verificó visualmente; no se crearon lotes reales para probar la recepción.
- (2026-10-14) Lo que quedó ALLÁ con informe YA SE VENDE: el respaldo del pedido y la Cola de Despachos cuentan piladora + allá; al «Confirmar preparación» sale primero de la piladora y lo que falta se retira de «Allá: <proveedor>» (nota en el movimiento, aviso «🚚 el transportista retira allá» en la tarjeta y en `retiros_alla`); la cuadrilla no cobra lo retirado allá. Simulacro `venta_desde_alla.mjs`. Si ese arroz YA llegó (nadie registró el viaje), la tarjeta ofrece «🏭 Ya está en la piladora»: `alla_ya_llego` registra el viaje de regreso con `traerDesdeAlla` (services/traer-alla.ts, también lo usa /selection/traer) con flete opcional, y sale de la piladora (la cuadrilla sí cobra).
- (2026-10-14) Pedido: forma de pago al TOMARLO (`sales_orders.payment_method`, la Cola la trae puesta). Arroz Envejecido: en Ventas la «Presentación» es el SACO: los propios del socio que vende (Cecibel…, `sales_order_items.sack_id`, se descuentan UNA vez al Confirmar Preparación vía planSacosPedido) o «saco del proveedor» (no descuenta). Al recibir el informe del envejecido el saco solo se ANOTA (ya no descuenta). Simulacro `envejecido_saco_venta.mjs`.

### 🌙 Guardia semanal del secador sin túneles (2026-10-12)

- Nueva tabla aditiva `secador_guardias` (migración `20261091`): registra por día quién cubre la guardia de lunes a viernes. El detalle diario permite cambiar al responsable «desde» cualquier día por enfermedad/reemplazo sin reescribir los días anteriores; sábado y domingo están bloqueados por BD y no generan nómina.
- `GET/PUT /labor/secador-guardia`: consulta/asigna la semana. Al abrir Secadoras/Nómina materializa de forma idempotente la guardianía de cada día transcurrido aunque no haya túneles. Si después se seca, `autoGenerarPagoSecador` reutiliza esa misma fila y suma los túneles, sin duplicar guardianía. No permite reasignar un día ya pagado.
- Secadoras muestra una tarjeta compacta «Guardia del secador» con responsable, fecha desde la que aplica y estado de lunes a viernes (sin asignar/programada/pendiente/pagada). El secador de cada corrida se autocompleta con esta asignación.
- Antes de migrar se creó `BASCULA\Respaldos\bascula-erp_guardia-secador_20261012-202330.dump`. Migración aplicada sin asignar nombres reales: `guardias=0`, `pagos_guardia=0`. Backend/frontend compilan, 220 pruebas pasan y preflight no reporta errores críticos.

### ⚖️ Cuenta única CxC/CxP en Transporte y Cosechadora (2026-10-12)

- `campo_cxp.cliente_id` enlaza de forma opcional la deuda por pagar con la misma persona de `campo_clientes`; la migración `20261090` vinculó históricos solo por coincidencia exacta normalizada. Nueva CxP permite elegir expresamente una persona del directorio; egresos a crédito y saldos iniciales también enlazan cuando el nombre coincide exactamente.
- En Cuentas por Cobrar y Cuentas por Pagar aparece «Cuentas de la misma persona»: muestra bruto CxC, bruto CxP y un único saldo neto. `POST /campo/cuentas-consolidadas/:clienteId/compensar` aplica FIFO ambos lados dentro de una transacción usando `CRUCE PILADORA`; entradas y salidas son iguales, por lo que no mueve Caja ni cambia el saldo de la cuenta puente.
- `campo_compensaciones` y `campo_movimientos.compensacion_id` conservan auditoría. El comprobante detalla cada flete/cosecha aplicado y cada deuda CxP aplicada, explica el saldo restante y se puede imprimir/PDF; endpoint de reimpresión `/campo/cuentas-consolidadas/comprobantes/:id`.
- Seguridad concurrente: bloquea persona, servicios y CxP antes de releer saldos; no aproxima nombres ni mezcla personas parecidas. Pruebas: backend 218/218, builds backend/frontend, preflight sin errores críticos y simulacro `campo_cuentas_consolidadas.mjs` TODO OK (14 controles; $175 CxC - $90 CxP = $85; Caja y puente sin cambio).
- Corrección inmediata posterior: CxP agrupa todos los documentos del mismo acreedor en una sola fila (incluidos históricos no enlazados); «Ver detalle» conserva cada deuda y «Pagar cuenta» reparte FIFO dentro de una sola transacción. El recibo impreso enumera los documentos y montos aplicados. Se estabilizó la carga del panel consolidado con una referencia de error para impedir el bucle de peticiones/parpadeo si el backend no responde. Simulacro ampliado a 18 controles TODO OK.

### ⚖️📒 Báscula y Fomentos leen los mismos nombres (2026-10-12, pedido del dueño)

- Causa: el ticket solo se enlazaba al llegar y con nombre EXACTO; si el agricultor se registraba después (fomento) o había tildes («JESÚS» vs «JESUS») quedaba «Sin vincular» para siempre. `services/agricultor-nombres.ts`: `nombreNormalSql`/`nombreNormal` (sin tildes/ñ, mayúsculas, un espacio), `vincularTicketsPendientes` (enlaza pendientes cuyo nombre coincide con UN solo agricultor activo o alias; nunca adivina), `nombresSoloEnBascula`, `agricultorPorNombre`.
- Se llama al abrir la lista de tickets (`GET /tickets`) y al crear/editar un agricultor. La sincronización, «Vincular» en cascada, fomentos (crear e importar) y `/farmers/search` comparan normalizado. `/farmers/search?bascula=1` agrega los nombres que solo están en la báscula (id vacío, origen «bascula»); `ClienteSearchInput` (agricultores, con crear) los muestra y al elegirlos crea el agricultor. `/farmers` y la búsqueda traen `fomentos` (cuántos). Modal «Vincular» de la Báscula: sugeridos parecidos (`agricultoresParecidos` en format.ts, con fomento primero) y filtro sin tildes. Simulacro `nombres_bascula_fomento.mjs` TODO OK; verificado en celular sobre la copia.

### 🚜 Transporte › Configuración completa: estado, categorías y saldos de arranque (2026-10-12, pedido del dueño)

- Arriba, «✅ Estado de la configuración» (`GET /campo/config/estado`): nombre, flota, operadores, tarifas, categorías, clientes, caja (si nunca se abrió → «Ir a Caja») y saldos de arranque (si aplica). Nueva tarjeta «🏷️ Categorías de gasto» (ver/agregar).
- «📥 Saldos de arranque»: le deben (`POST /campo/saldos-iniciales/cobrar` → campo_servicios origen_tipo 'saldo_inicial'; cliente socio «piladora» con nombre de accionista → espejo campo_servicio en su Por Pagar), debe (`…/pagar` → campo_cxp origen 'SALDO_INICIAL', se paga en Cuentas por Pagar) y banco (`…/banco` → campo_movimientos naturaleza 'saldo_inicial' en BANCO; una sola vez). Quitar solo sin abonos. No cuentan como ingreso/gasto (exclusiones en `campo-resultados.ts` y reporte por máquina). Permiso: sección «config». Simulacro `campo_saldos_arranque.mjs` TODO OK; verificado en celular sobre la copia.

### 🏦 Préstamos del banco (2026-10-12, pedido del dueño: «tengo préstamos en el banco, unos cobran en distinta fecha»)

- Tablas `prestamos_bancarios` + `prestamo_cuotas` (migración `20261089`; categorías inactivas PAGO_PRESTAMO / PRESTAMO_RECIBIDO). Por accionista. Ruta `/prestamos` (escribe Por Pagar o Caja; lee también Estados Financieros): `POST /tabla` (vista previa), `POST /` (con `filas` corregidas a mano y `desembolso` opcional = el dinero entra a la caja), `PUT /:id/cuotas/:cuotaId` (corregir pendiente), `POST /:id/cuotas/:cuotaId/pagar` (UN egreso PAGO_PRESTAMO, por defecto del banco; interés y otros ajustables), `POST /:id/anular` (PERM:ANULAR, sin cuotas pagadas; anula la entrada del dinero).
- `services/prestamos.ts` (puro, con pruebas): sistema francés, tasa despejada de la cuota del banco (bisección), seguro por cuota, frecuencia 1/2/3/6/12 meses, día de cobro = día de la 1.ª fecha (último día si el mes es corto).
- Contabilidad: PAGO_PRESTAMO en `CATEGORIAS_NO_OPERATIVAS`; Estado de resultados `gastos_financieros` (interés + otros de cuotas pagadas, resta a la utilidad neta); Balance `pasivo.corriente.prestamos_bancarios` (vence ≤ 12 meses) y `pasivo.no_corriente`; Resultado mensual: «Intereses préstamo …» automático (origen auto, sin 🗑). Anular el pago en Caja deja la cuota pendiente; la entrada del dinero no se anula en Caja (409: se anula el préstamo).
- «Hoy»: cuota vencida = urgente; cobro en ≤ 5 días = aviso (tab Por Pagar, sub «prestamos» → lleva al panel). 2 reglas de integridad nuevas (53). UI `components/PrestamosBancarios.tsx` en Por Pagar. Simulacro `prestamos.mjs` TODO OK; verificado en celular sobre la copia.

### 💼 Sueldo administrativo: quincena y fin de mes distintos (2026-10-11, pedido del dueño: cobra $250 el 15 y $300 a fin de mes)

- `admin_staff.salario_fin_mes` (migración `20261088`; NULL = igual a la quincena, así que los de antes no cambian). `base_salary` sigue siendo lo de la quincena. `/admin-payroll/pending` devuelve en `base_salary` el sueldo de ESE corte (+ `sueldo_quincena`/`sueldo_fin_mes`); `/pay` elige el monto por el `periodo` («… Fin de mes» → fin de mes). Configuración › 💼 Personal administrativo pide «Sueldo de la quincena (día 15)» y «Sueldo de fin de mes» (vacío = igual) y muestra «al mes»; Nómina › Sueldo Administrativo muestra Quincena / Fin de mes / Al mes. Ojo zod: `z.union([z.null(), z.coerce.number()])` (al revés, null se volvía 0). Simulacro `sueldo_quincena_fin_mes.mjs` TODO OK; verificado en celular sobre la copia.

### 🚜 Permisos de Transporte y Cosechadora por sección (2026-10-09)

- Matriz de permisos: fila «🚜 Transporte / Cosechadora (en la Matriz)» con ↳ Caja, Clientes, Partes Diarios, Nómina Operadores, CxC, CxP, Vales, ¿Cuándo se hizo?, Estado de Resultados, Reportes, Configuración (👁️/✏️ cada una; claves `SUB:`/`RO:SUB:Transporte / Cosechadora:<sección>`). En columnas de socios sale «—» (es de la Matriz). `CampoWorkspace` muestra solo las secciones permitidas. Servidor: `SUB_DE_LECTURA_RUTAS` (lecturas propias de cada sección; catálogos/sesión/clientes/servicios/partes/alertas siguen abiertos a todo el módulo) y reglas `campo` en `SUB_DE_ESCRITURA` con `exigeVer` y `alt` (sin secciones marcadas = todas, como antes). Inicio simple: botón «Transporte y Cosechadora» (antes un operador con solo Transporte veía «no tienes pantallas»). Simulacro `permisos_transporte.mjs` TODO OK; `permisos.mjs` salta Resultado mensual en socios (es solo Matriz).

### 🤝 Pago que hace OTRO socio por uno (2026-10-09, pedido del dueño: la Matriz paga a los cosechadores de un socio con la plata que le depositaron)

- Por Pagar › «Ver detalle y pagar» › «¿Quién pagó?» (solo deudas con terceros: cosechadores, agricultores, proveedores). `POST /cash/payables/pay-group` con `pagado_por` (+ `medio_pago`, por defecto EFECTIVO): la deuda baja; sale de la caja ABIERTA del que pagó como `PAGO_POR_SOCIO` (no es gasto: está en `CATEGORIAS_NO_OPERATIVAS`); primero se DESCUENTA de lo que el que pagó le debía al socio por `cobro_por_socio` (sin mover caja; tabla `cruces_entre_socios`, migración `20261087`) y el resto queda como deuda `pago_por_socio` (CxP del socio ↔ CxC del que pagó). Anular el egreso en Caja devuelve todo (la deuda al tercero, lo descontado y anula la deuda nueva; 409 si ya tiene abonos). Un depósito usado así no se anula sin anular primero ese pago. Regla de integridad nueva (51). Simulacro `pago_por_socio.mjs` TODO OK; verificado en celular sobre la copia.

### 🤝 Cobro que recibió OTRO socio (2026-10-09, pedido del dueño)

- Caso: el cliente de un socio le deposita a la Matriz (u otro socio). Por Cobrar › «Ver detalle y cobrar» › «¿Quién recibió el dinero?» (solo cuentas de clientes/agricultores, no entre socios). `POST /receivable/pay-group` con `recibido_por` (+ `medio_pago`, por defecto BANCO): el cliente baja su deuda; el dinero entra a la caja ABIERTA del que lo recibió como `COBRO_POR_SOCIO` (no es venta ni ingreso suyo); nace la deuda espejo `cobro_por_socio` (CxC del socio ↔ CxP del que recibió, reference_id = el ingreso) que se salda como cualquier deuda entre socios (`PAGO_ENTRE_SOCIOS`). Sin caja abierta del que recibió → 409; operador sin acceso a ese accionista → 403. Anular el ingreso en Caja (desde el que recibió) devuelve la deuda al cliente y anula la deuda entre socios (409 si ya tiene abonos). Regla de integridad nueva (50). Simulacro `cobro_por_socio.mjs` TODO OK; verificado en celular sobre la copia.

### 🔐 Credencial individual por tablet BASCULA (2026-10-09)
- Migración `20261086`: tabla `bascula_devices`; el ERP conserva únicamente el hash SHA-256 del token, estado activo, modelo y último contacto.
- `POST /api/bascula/register-device`: alta/rotación autorizada con la clave de instalación. Las rutas directas aceptan token individual + `X-Device-Id`; durante la transición también aceptan la clave legada para no cortar APK anteriores.
- Android histórico externo actualizado a v11.44 (code 235): obtiene el token una vez, lo guarda en `bascula_device_auth.xml` (excluido del backup), y lo usa en sincronización, restauración, descubrimiento y eliminación/renumeración.
- Compatibilidad comprobada en API: token individual → `auth=device`, clave anterior → `auth=legacy`, token falso → HTTP 401. El dispositivo de prueba fue retirado.
- Respaldo DB previo: `bascula-erp_2026-10-09T13-51-54.dump`. Respaldo Android v11.43: `BASCULA\Respaldos\credencial-tablet-20261009134551`.
- Siguiente paso, solo después de instalar/probar v11.44 en la tablet real: mostrar/administrar dispositivos desde Configuración y luego retirar la clave compartida del uso rutinario. No retirarla antes.
- HECHO (2026-10-11): Configuración → Estado del sistema → «Tablets autorizadas» lista modelo, ID abreviado, último contacto y estado; un administrador puede bloquear/reactivar sin borrar tickets. API `GET/PATCH /api/bascula/devices`, sin exponer hashes. Prueba funcional: listado 200, bloqueo 200 y token bloqueado 401; registro temporal retirado.
- PENDIENTE REAL: instalar v11.44 y sincronizar desde la tablet física (no estaba conectada por ADB). Hasta confirmarlo, `DEVICE_SYNC_KEY` sigue aceptada como compatibilidad; no retirar aún.

### 🔄 Cola ERP confirmada por ticket BASCULA v11.46 (2026-10-11)
- Android histórico externo actualizado en `C:\Users\Usuario\AndroidStudioProjects\BASCULA`; APK de entrega en `C:\Users\Usuario\OneDrive\Documentos\BASCULA\Bascula-actualizada.apk`.
- Room sube a v6 de forma aditiva: `tickets.erpSincronizadoEn`. Un ticket principal queda pendiente mientras esa confirmación sea anterior a `actualizadoEn`; cada lote se marca solo después del HTTP 2xx + `{ok:true, skipped:0}` del ERP.
- La confirmación usa número canónico + modo + versión. Si el ticket cambia durante el envío, la actualización nueva permanece pendiente. Si falla un lote, los lotes anteriores ya confirmados no se reenvían; si un registro antiguo es rechazado, se aísla uno por uno y no bloquea a los válidos.
- La primera ejecución de v11.46 republicará el historial principal existente una sola vez; el `upsert` único de ERP es idempotente y no crea duplicados. La pantalla muestra pendientes y contadores del último envío confirmado/aplicado.
- Respaldo anterior: `BASCULA\Respaldos\sync-outbox-20261011-110846`. Verificación: build limpio + build final, 28 tests, lint y esquema Room v6 OK.
- PENDIENTE REAL: instalar v11.46 encima de la app (sin desinstalar) y comprobar en la tablet que el primer SYNC llega a `Pendientes: 0`.

### 🛡️ Protección local de datos BASCULA v11.47 (2026-10-11)
- Amplía el respaldo JSON existente sin cambiar su compatibilidad: formato 2 agrega negocio, dispositivo, cantidad de tickets y firma SHA-256 sobre los datos operativos. Respaldos viejos siguen aceptados; los nuevos dañados/modificados se rechazan antes de borrar nada.
- Automático al cargar cambios: copia rotativa `bascula_respaldo_automatico.json`, copia diaria fechada (retiene las 14 últimas) y copia especial en el primer arranque de cada versión. Todas quedan en `Descargas/Bascula`.
- Menú «Respaldo y restauración» incorpora «Ver estado de protección» y la restauración muestra vista previa (versión, fecha, negocio, tickets, integridad) antes de pedir clave administrativa.
- Corregido un riesgo previo: si se restaura otro negocio, Room se reinicia y abre la base correspondiente antes de importar los tickets; no escribe sobre la base que estaba activa.
- Respaldo previo: `BASCULA\Respaldos\proteccion-datos-20261011-133355`. APK de entrega actualizado a v11.47. Verificación: build limpio, lint y 31 tests OK.
- PENDIENTE REAL: instalar v11.47 encima de la app, abrirla con permiso de archivos y comprobar `Descargas/Bascula/bascula_respaldo_actualizacion_11_47_*.json`.

### 🩺 Diagnostico integral BASCULA v11.48 (2026-10-11)
- Nueva opcion `⋮ > Soporte y diagnostico > Diagnostico integral`: ejecuta verificaciones reales de solo lectura y deja claro al final que no sincronizo, no imprimio y no modifico tickets.
- Comprueba Room (conteos, numeracion, pendientes ERP, cola de impresion y coincidencia con la pantalla), conexion HTTPS/HTTP al endpoint protegido `/api/bascula/sync-state` con la credencial privada de la tablet, tiempo de respuesta y conteo local contra ERP.
- Valida en memoria la firma SHA-256 del respaldo y abre `Descargas/Bascula/bascula_respaldo_automatico.json` para confirmar que el archivo existe y no esta alterado.
- En impresoras WiFi/Epson abre unicamente el puerto configurado y lo cierra sin enviar bytes ni papel. Android Print/Bluetooth se marca como prueba fisica manual. Firebase no se consulta para no gastar cuota.
- APK de entrega actualizado a v11.48 (code 239). Verificacion: build limpio, lint y 34 tests OK; SHA-256 `41C155F12693553B64D2A4682F736EAC465B71F132F8C3428AD749399628D1AC`.
- Respaldo previo: `BASCULA\Respaldos\diagnostico-integral-20261011-145410`.
- PENDIENTE REAL: instalar v11.48 encima de la app, ejecutar el diagnostico integral con el ERP y la Epson encendidos y compartir el reporte si aparece `ERROR`.

### 🖨️ Cola de impresion segura BASCULA v11.49 (2026-10-11)
- La Cola de impresion muestra primero todos los trabajos PENDIENTE/ERROR, aunque sean mas antiguos que los 50 ultimos; los de mas de 24 horas se distinguen como `[ANTIGUO]` y advierten del riesgo antes de reintentar.
- Todo reintento exige una segunda confirmacion y aclara que no vuelve a guardar el ticket ni cambia la numeracion.
- `CANCELAR PENDIENTES` requiere clave de administrador y cancela solo trabajos de impresion; conserva tickets, ERP, Excel y conteos. Sirve para resolver de forma segura los 7 trabajos antiguos encontrados por el diagnostico real.
- Cuando una impresion se confirma, cualquier trabajo PENDIENTE/ERROR anterior del mismo ticket y modo se cancela automaticamente. Asi un fallo viejo no puede reintentarse despues de que el ticket ya fue impreso por otra via.
- APK de entrega actualizado a v11.49 (code 240). Verificacion: build limpio, lint y 36 tests OK; SHA-256 `A9E50BE887B70816DBD59B547C791340522F703B9C7F8A0C0FF93210CC96CA7D`.
- Respaldo previo: `BASCULA\Respaldos\cola-impresion-segura-20261011-153052`.
- PENDIENTE REAL: instalar v11.49 encima de la app. En `⋮ > Cola de impresion`, revisar los 7 trabajos: cancelar los ya entregados y reintentar individualmente solo los que realmente falten cuando la Epson este encendida.

### 🛟 Simulacro y restauracion protegida BASCULA v11.50 (2026-10-11)
- `⋮ > Respaldo y restauracion > Simulacro de recuperacion` abre y valida la copia automatica sin restaurar nada. Comprueba firma SHA-256, negocio, version/fecha, identidades unicas y contadores.
- Compara identidad por modo + numero canonico entre respaldo y Room (no solo cantidades) e informa cuantos faltarian localmente o existen solo en la tablet. Tambien compara los tickets principales de la copia contra `/api/bascula/sync-state` del ERP cuando esta accesible.
- Una restauracion real ahora se bloquea hasta crear `bascula_antes_restaurar_YYYYMMDD_HHMMSS.json`, volver a leer esa copia preventiva desde Descargas/Bascula y confirmar su firma. Si no puede crearla o verificarla, no aplica el respaldo elegido ni reemplaza datos.
- La copia preventiva queda registrada en bitacora administrativa y el mensaje final indica su nombre. No se cambio el formato de respaldo ni Room; copias anteriores siguen siendo compatibles.
- APK de entrega actualizado a v11.50 (code 241). Verificacion: build limpio, lint y 40 tests OK; SHA-256 `9F9509458B49DD34FCD077BEF820C684946E53E5BD78C8836514380086EAE4AF`.
- Respaldo previo: `BASCULA\Respaldos\simulacro-recuperacion-20261011-154523`.
- CONFIRMADO EN TABLET (2026-10-11): simulacro v11.50 sin cambios, 6 correctos / 0 atenciones / 0 errores. Copia y Room coincidieron en 380 tickets (379 principales + 1 particular), ERP coincidió en 379 principales y los contadores quedaron Principal 385 / Particular 2.

### 🛡️ Actualizacion segura BASCULA v11.51 (2026-10-11)
- Nuevo `⋮ > Preparar actualizacion`, protegido por clave administrativa: cuenta principal/particular, pendientes ERP y cola de impresion; consulta `/api/bascula/sync-state`; crea `bascula_antes_actualizar_11_51_YYYYMMDD_HHMMSS.json`; vuelve a leerlo y valida su firma antes de declarar la actualizacion preparada.
- Guarda una huella previa con negocio, conteos, proximos numeros y SHA-256. La instruccion visible exige instalar el APK ENCIMA de la app y cancelar si Android solo ofrece desinstalar.
- Tras abrir una version nueva, espera a que Room termine de cargar y compara automaticamente la tablet contra la huella preparada. En la primera instalacion de esta funcion usa como referencia el respaldo automatico de v11.50, antes de reemplazarlo por una copia de la version nueva.
- Si todo coincide muestra `Actualizacion correcta`; si faltan tickets/retroceden contadores muestra una alerta y manda al simulacro. Si se instala un APK con `versionCode` inferior, advierte que no se creen tickets y conserva el respaldo anterior.
- APK de entrega actualizado a v11.51 (code 242). Verificacion: build limpio, lint sin errores bloqueantes y 44 tests OK; SHA-256 `37ED42FF5496FFEBA640B9D1CAF13202885C5C240BE07DB4F547F454CBCDB088`.
- Firma de instalacion comprobada contra v11.50: mismo certificado Android Debug SHA-256 `92da81b8ad2ad149fdbd399dcceffb0099f5eb76f6edb24843bb5266663e9210`, por lo que Android puede actualizar encima conservando los datos.
- Respaldo previo de fuente y APK: `BASCULA\Respaldos\actualizacion-segura-20261011_160801`.
- CONFIRMADO EN TABLET (2026-10-12): v11.51 se instalo encima sin desinstalar y mostro el aviso de verificacion correcta. Para futuras versiones ya esta disponible `Preparar actualizacion`.

### 👁️ Vigilancia diaria BASCULA v11.52 (2026-10-12)
- Se ejecuta como maximo una vez cada 20 horas, 15 segundos despues de cargar Room para dar tiempo al respaldo y al SYNC inicial. Si todo esta correcto permanece silenciosa; solo abre un aviso cuando existe una accion concreta.
- Revisa en solo lectura: existencia/firma/conteo y antiguedad (maximo 48 h) de `bascula_respaldo_automatico.json`; siguiente numero contra el maximo real de Room; pendientes ERP; coincidencia principal local/ERP cuando el servidor responde; trabajos PENDIENTE/ERROR y cuantos tienen mas de 24 h.
- No prueba la impresora, no reintenta trabajos, no sincroniza por su cuenta y no consulta Firebase. Una Epson apagada no genera alerta en esta vigilancia.
- `⋮ > Soporte y diagnostico > Vigilancia diaria` muestra el ultimo resultado y permite `REVISAR AHORA`. Si encuentra problemas ofrece acceso a SYNC ERP o Diagnostico integral; el resultado queda registrado localmente.
- APK de entrega actualizado a v11.52 (code 243). Verificacion: build limpio, lint sin errores bloqueantes y 49 tests OK; SHA-256 `C2DFF6E6888040CF1CA971B766480C785727CE485607070C579361E531F84E20`.
- Firma compatible confirmada: certificado SHA-256 `92da81b8ad2ad149fdbd399dcceffb0099f5eb76f6edb24843bb5266663e9210`.
- Respaldo previo de fuente y APK: `BASCULA\Respaldos\vigilancia-diaria-20261012_120204`.
- ENTREGA SUPERADA: v11.52 queda incluida completa en v11.53; no hace falta instalar ambas consecutivamente.

### ✅ Cierre diario seguro BASCULA v11.53 (2026-10-12)
- `⋮ > Cierre del dia` conserva el resumen y las acciones anteriores, pero agrega `EJECUTAR CIERRE SEGURO`, protegido por clave administrativa. Muestra tambien estado y hora del ultimo cierre certificado.
- Cada ejecucion crea `Descargas/Bascula/bascula_cierre_YYYYMMDD_HHMMSS.json`, vuelve a leer el archivo y valida su firma SHA-256 antes de permitir el cierre. La copia queda aunque el cierre sea bloqueado, para proteger el estado encontrado.
- Bloqueos reales (`NO CERRADO`): copia no verificable, proximo numero que no supera al maximo Room, tickets ERP pendientes o conteo principal local/ERP distinto cuando el servidor responde.
- Avisos no destructivos (`CERRADO LOCAL CON AVISOS`): ERP temporalmente inaccesible/no configurado, tickets en espera, cola de impresion o Excel por revisar. No se fuerza red ni se reimprime nada.
- El comprobante incluye produccion del dia, Q.Q., conteos Room/ERP, proximos numeros, pendientes, Excel, cola, nombre de copia y acciones. Se puede compartir; el cierre no borra, renumera, sincroniza ni imprime tickets.
- Incluye completa la vigilancia diaria de v11.52. APK de entrega v11.53 (code 244), build limpio, lint sin errores bloqueantes y 54 tests OK; SHA-256 `E288876718AA835DD3107D6A3DD20FB0AF1FA5498051ED6C415DB985DAF0E3D3`.
- Firma compatible confirmada: certificado SHA-256 `92da81b8ad2ad149fdbd399dcceffb0099f5eb76f6edb24843bb5266663e9210`.
- Respaldo previo: `BASCULA\Respaldos\cierre-diario-seguro-20261012_121309`.
- PENDIENTE REAL: desde la version que este instalada (v11.51 o v11.52), ejecutar `⋮ > Preparar actualizacion`; solo con copia verificada instalar v11.53 ENCIMA, sin desinstalar. Confirmar `Actualizacion correcta`, probar `Vigilancia diaria > REVISAR AHORA` y al final de la jornada ejecutar un cierre seguro real.

### 💰 Caja auditada (2026-10-09)
- Migración `20261085`: `cash_movements.medio` (EFECTIVO/BANCO) con trigger por defecto (caja BANCO → BANCO; resto → EFECTIVO; un contra-asiento copia el medio del original) + backfill; columnas de arqueo en cash_registers; categorías FALTANTE_CAJA / SOBRANTE_CAJA inactivas (solo las usa el cierre).
- `services/caja.ts`: `saldosDeCaja` (efectivo/banco/total) y `medioParaCaja`. Summary devuelve saldo_efectivo, saldo_banco, fondos_por_liquidar.
- `POST /cash/registers/:id/close {efectivo_contado?, banco_contado?, notas?}`: ARQUEO (diferencia → movimiento FALTANTE/SOBRANTE con motivo obligatorio, reference_type 'arqueo', no se anula suelto); guarda closed_by, closing_balance, contado. Sin contar cierra como antes (sims viejos).
- `GET /cash/registers/previous-balance`: última caja cerrada de CUALQUIER tipo, con final_efectivo/final_banco (antes una caja MIXTA sugería $0 → se perdían los $25.000 de CEYRO al reabrir).
- `POST /cash/registers/:id/traspaso {DEPOSITO|RETIRO, monto}` (solo MIXTO): dos líneas TRASPASO_INTERNO (no operativa); anular una anula las dos.
- Anular un movimiento de una caja CERRADA → el contra-asiento va a la caja ABIERTA del accionista (409 si no hay); igual para el espejo entre socios.
- Movimientos manuales: categoría del catálogo, activa y del tipo correcto (o VENTA ingreso = venta al detalle); bloqueados PAGO_AGRICULTOR / FOMENTOS / PAGO_SERVICIO_PILADO sueltos; no aceptan reference_type. Front: «Pago a agricultor» exige elegir la liquidación; selector 💵/🏦 en caja MIXTA.
- `/expenses/labor-payments` → 410 (pagaba cuadrilla por fuera de Nómina; la pestaña «Gastos» que lo usaba ya no era accesible).
- Finanzas: `getCajaBancos` separa efectivo y bancos por medio.
- Integridad: 49 reglas (cierre con arqueo = apertura + movimientos; medio coherente; traspasos completos).
- Simulacros: `caja_auditoria.mjs` TODO OK; sims viejos actualizados (categoría «OTROS» → GASTO_OPERATIVO/VENTA; combustible y produccion_anular ya no dependen de los datos reales del día). Verificado en celular (saldo sugerido 15000/10000, gasto por banco, arqueo con faltante).
- HECHO (2026-10-09, pedido del dueño «efectivo, banco o crédito»): `http/medio-pago.ts` (AsyncLocalStorage) lee `medio_pago` del cuerpo (o `X-Medio-Pago`; en ventas `payment_method` TRANSFER/CARD/CHECK = BANCO) y `inTransaction` hace `set_config('app.medio_pago')`; el disparador (migración `20261086`) lo usa en cajas MIXTAS cuando el INSERT no trae medio → cubre los ~40 lugares que mueven dinero y el espejo del otro socio. UI: `MedioPagoSelector` (solo caja MIXTA) en Por Cobrar/Por Pagar (modal), anticipos, fomentos (entrega/pago), venta al detalle y pagos/cobros desde el formulario de Caja; ventas ya tenían Efectivo/Transferencia/Tarjeta/Cheque/Crédito (ahora las de banco entran al banco). Compras de sacos y repuestos y mantenimiento también (selector del formulario de Caja; Inventario › Repuestos ofrece «Pagar en efectivo» / «Pagar por el banco»). Solo la nómina sigue en efectivo por defecto. Simulacro `medio_pago.mjs` TODO OK; verificado en celular (cobro $570 por banco).

### 📸 «Cerrar mes» (2026-10-08, pedido del dueño)
- Migración `20261084` (tabla `cierres_mes`, única vigente por año/mes/accionista). En `routes/modules/finance.ts`: `POST /finance/cierres {anio, mes, notas?, confirmar_hallazgos?}` (admin; 409 si el mes no terminó, si ya está cerrado, o code HALLAZGOS si la integridad tiene avisos); guarda por accionista `getDashboardFinanciero` + activos + CxC/CxP abiertas + inventario a la fecha + resultado mensual (matriz) + meta (tomado_el, días después del corte). `GET /finance/cierres` (no admin: solo su accionista), `GET /:id`, `GET /:id/excel` (mismo libro que Exportar vía `construirExcelEstados` + hojas Por Cobrar/Por Pagar/Inventario), `POST /cierres/:anio/:mes/anular {motivo}` (admin).
- `hoy()` de finance ahora es fecha de Ecuador (antes UTC: después de las 19:00 era mañana).
- UI: `components/CierresMes.tsx` en Estados Financieros. Simulacro `cierres.mjs` TODO OK; verificado en celular (sesión de prueba firmada con clave propia de la copia → 401 en el real).
- Pendiente opcional: bloquear ediciones con fecha dentro de un mes cerrado (hoy solo se congela la foto).

### 🧹 Selección y envejecido auditado (2026-10-08)
- POST /selection/batches valida: bodega = FINISHED_GOODS (no «Allá»), productos = FINISHED_GOOD o arrocillos (no cáscara/empacados/polvillo); `rate_per_qq` distinto de la tarifa vigente exige admin o PERM:EDITAR_PRECIOS (403); en la UI el campo se bloquea sin ese permiso.
- Nuevo `POST /selection/traidas/:id/anular {motivo}` (PERM:ANULAR): saca de la piladora (409 si ya se vendió) y devuelve a «Allá», deshace el flete (propia: borra campo_servicio si sin cobros; tercero: anula la CxP si sin abonos). Nada se borra (anulado_at/motivo/by).
- Nuevo `POST /selection/batches/:id/reabrir {motivo}` (PERM:ANULAR): COMPLETED → IN_PROCESS, saca lo recibido de PT y de «Allá» (409 si ya se vendió o se trajo: anular el viaje primero), devuelve sacos propios, guarda el informe anterior en `selection_batch_reaperturas`. CxP y flete de ida no cambian. Migración `20261083`.
- Sub-pestaña «proceso» cubre finish/cancel/reabrir/traer/anular viaje. Integridad: 46 reglas (lotes: salió = enviado y entró = recibido; CxP = enviado × tarifa).
- Simulacro `seleccion_auditoria.mjs` TODO OK; verificado en el celular (anular viaje, reabrir lote).
- CONFIRMADO por el dueño (2026-10-08): tarifas selección $1.25/QQ y envejecido $3.50/QQ, iguales para todos los socios (selection_rates; sin tarifario por socio).

### 📍 Envejecido/selección: lo que QUEDÓ ALLÁ donde el proveedor (2026-10-08, pedido del dueño)
- Migración `20261081` (warehouses.external_provider_id + bodega tipo EXTERNO «Allá: <proveedor>» creada al vuelo; selection_batch_outputs.qty_alla; tabla selection_traidas).
- `POST /selection/batches/:id/finish` acepta `qty_alla` por línea: lo que llegó → bodega PT; lo que quedó → «Allá». `GET /selection/ubicacion` (por producto: piladora / allá por proveedor + viajes). `POST /selection/traer` (OUT de allá con FIFO → IN a PT; 409 si se trae más de lo que hay).
- Lo de allá es del socio (inventario/balance lo cuentan) pero Ventas NO lo ofrece (orders: stock_dueno y saldo excluyen EXTERNO). `/inventory/stock` trae `warehouse_type`.
- `buildDisplayStockRows` (App.tsx) ahora SUMA todas las filas OWNED del producto (antes tomaba la 1ª) y separa `alla`; InventarioExistencias muestra «🏭 en piladora · 📍 allá».
- Flete de REGRESO (2026-10-08): `POST /selection/traer` acepta `flete` {propia+activo_id | tercero+prestador, monto} (migración `20261082`, columnas flete_* en selection_traidas). Propia → campo_servicios origen `envejecido_regreso` + CxP campo_servicio del socio; tercero → CxP `flete_envejecido_tercero` (ref = id del viaje). Fletes de envejecido (ida/regreso, propia o tercero) cuentan como servicio recibido en el ER; pagar `flete_envejecido_tercero` → PAGO_SELECCION. Regla de integridad nueva (44).
- UI: en «Registrar lo que regresó» cada línea tiene «📍 De esto quedó allá» (+ «Todo quedó allá» / «Todo llegó»); En Proceso → tarjeta «📍 ¿Dónde está?» con «🚚 Traer a piladora desde X» (ventana con lo que hay allá precargado). Simulacro `envejecido_alla.mjs` TODO OK; verificado en celular.

### 📅 Ensayo del cierre de mes (2026-10-08)
- Guía para el dueño: `docs/cierre-de-mes.md`. Simulacro `cierre_mes.mjs` (montos conocidos → ER, Balance, Flujo y Resultado mensual cuadran) TODO OK.
- `services/finance.ts` arreglado: gastos y mano de obra desde egresos de Caja (antes tablas vacías `expenses`/`labor_payments` → $0); excluye anulados y CATEGORIAS_NO_OPERATIVAS (mismo criterio que Resultado mensual). Ventas + venta al detalle (INCOME VENTA sin ref 'sales'). Servicios = CxC de servicio devengadas (pilado/secado/sacos/empaque/service_charge). Costo de ventas solo salidas por venta (`SALIDA_POR_VENTA`; antes contaba la cáscara al molino y mermas) + servicios recibidos (CxP pilado/service_charge/packaging/selection + campo venta_flete/envejecido_flete; NO los fletes de liquidación).
- Balance: caja e inventario A LA FECHA (`hasta`): cajas abiertas al terminar ese día; si ninguna, la última cerrada (antes con la caja cerrada salía $0). CxC/CxP/anticipos siguen con saldo de hoy → flag `cuentas_al_dia_de_hoy` + aviso en pantalla.
- Pendiente del dueño para que el balance tenga sentido: precio de referencia por QQ (hoy 0 → cáscara vale $0), capital social y fecha de inicio contable de socios, saldos iniciales 30/09.

### 📥📤 Por Cobrar / Por Pagar auditados (2026-10-08)
- BUG GRAVE arreglado: `POST /cash/payables/pay-group` (lo usa SIEMPRE Por Pagar al pagar a un acreedor) dejaba UN movimiento apuntando solo a la 1ª cuenta → al anularlo volvía a deber solo esa y las demás quedaban pagadas. Ahora guarda el desglose en `cash_movement_cuentas` (migración `20261080`) y `revertirAbonoDeCuentaPorAnulacion` revierte TODAS (y sus espejos). La base real no tenía casos.
- Nuevo `POST /receivable/pay-group` (todo o nada, un ingreso, desglose, espejos). Antes el front cobraba cuenta por cuenta (si fallaba a la mitad quedaba a medias).
- «Comprar producto / Cruzar»: si el comprador es OTRO socio, se crea su deuda espejo `compra_producto_socio` (CxC del que cobraba ↔ CxP del comprador; en PARES_POR_REFERENCIA). Antes el otro socio recibía el producto gratis.
- `categoriaDePagoCxP` (cash.ts) unifica la categoría del egreso; service_charge y compra_producto_socio → PAGO_ENTRE_SOCIOS. Abono de CxC nunca deja saldo negativo.
- Integridad: 43 reglas (nuevas: espejos entre socios con mismo monto/saldo/estado; desglose = movimiento).
- Pantalla: tarjetas en el celular (`.cuentasTabla`), buscador por nombre, total en cada filtro (Por Cobrar abre en «Ventas» y escondía deudas de socios), antigüedad de la deuda más vieja (`AntiguedadDeuda`).
- Simulacro `cuentas.mjs` TODO OK; regresión (ventas×3, socio_empaque, liquidaciones, dinero, simulacro, modulos, permisos, fomento_intereses) TODO OK.

### 🔐 Permisos completos: LECTURA por módulo + permisos especiales (2026-10-08, pedido del dueño)
- `require-auth.ts`: `READ_MODULES_BY_PREFIX` (GET exige Ver/Editar en ALGUNA pestaña que use esos datos; `abiertas` = lecturas de apoyo: caja abierta, categorías, tarifas vigentes, cuentas bancarias, lista de carros…). Base compartida (agricultores, inventario, lotes, productos, catálogos, secadoras, sacos, repuestos, tablero, ajustes) sigue libre. `exigirLecturaEn` para /tickets. `SUB_DE_LECTURA`: Reportes respeta sub-pestañas marcadas.
- Buscador Ctrl+K filtra por pestañas permitidas. Reportes ya NO es solo admin: se abre con el permiso «Reportes» (antes el operador veía la pestaña vacía).
- `requirePermiso("ANULAR"|"EDITAR_PRECIOS")`: PERM:ANULAR / PERM:EDITAR_PRECIOS ahora valen en el servidor (antes solo ocultaban botones; y anular movimiento/egreso crédito/liquidación eran solo admin aunque el permiso se diera). Aplica a: cash reverse y creditos anular; liquidations anular y set-lock; fomentos DELETE (fomento, entrega, pago), PATCH renta, interés fijo; processing precio-venta (Gana). Anular venta despachada y producción siguen solo admin.
- Matriz de permisos: quitadas «Gestión de Cuadrilla» y «Bancos» (nunca hacían nada). Diagnóstico Firebase solo admin. Carga inicial no pide liquidaciones sin permiso.
- Simulacro `permisos.mjs` (operadores de prueba en la COPIA + cada operador REAL × accionista: sus pestañas cargan sin 403). Verificado además en navegador (copia :4001) con Richar, Angie (CEYRO y ROVINSON) y Cecilia: 0 bloqueos.
- Al agregar una pestaña nueva que lea datos de otro módulo: sumar esa pestaña en READ_MODULES_BY_PREFIX y en POR_PESTANA de permisos.mjs.

### 🔐 Permisos de Configuración auditados (2026-10-08)
- Antes un operador con EDIT del módulo podía cambiar tarifas/catálogos. Ahora `requireAdmin` en: selection PUT /rates; pilado POST/PATCH /tarifas; cash POST/PATCH/DELETE /categories; admin-payroll POST/PUT/DELETE /staff y /reactivar; cuadrilla POST/PUT /activities; sacks POST/PATCH/DELETE y /precio; products POST /. Botón «⚙️ Catálogo de Productos» oculto a no-admin.
- Siguen operativos (a propósito): categorías de equipos (se usan desde mantenimiento), Campo (permiso propio), clientes.
- Observación abierta: los GET no se filtran por módulo (cualquier usuario logueado lee por API); lo sensible (usuarios, accionistas, respaldos, auditoría, saldos iniciales, resumen diario) ya es solo admin.
- Tarifa empaque 25 lb corregida en la base real 22 → 0.22 (dueño: «22 ctv por saco»). Simulacro `operador.mjs` ampliado.

### 🧾 Auditoría de Ventas y Despachos — parte 2 (2026-10-08)
- Simulacro `ventas_auditoria.mjs` TODO OK: editar pedido (CxC sigue al total), validaciones (cantidad 0, precio negativo, sin respaldo de stock → 409), preparar 2× a la vez = 1 descuento (arroz y sacos), revertir devuelve exacto, preparado no se edita, cancelar con adelanto → 409, crédito con abonos (PENDING→PARTIAL→PAID), guía conserva su número, cuadrilla del despacho, pedido ajeno → 404.
- ARREGLOS: (1) `POST /receivable/:id/pay` ahora EXIGE caja abierta (antes, sin caja, bajaba la deuda y el dinero no entraba a ninguna caja). (2) `GET /sales` calcula `payment_status` desde su cuenta por cobrar (+ `saldo_pendiente`): una venta a crédito pasa a Parcial/Pagada con los abonos (antes quedaba «Pendiente» para siempre). (3) **Anular en Caja un cobro/pago de una cuenta** (`cash_movements.reference_type` accounts_receivable/payable) ahora devuelve el saldo a esa cuenta, y si es entre accionistas también a su hermana anulando el movimiento espejo de la otra caja (`revertirAbonoDeCuentaPorAnulacion` en `cuentas-vinculadas.ts`); la Por Pagar a Transporte (campo_servicio) se anula desde Transporte (409). Antes el cliente quedaba debiendo de menos. En la base real no había ninguna anulación (sin datos dañados).
- Simulacros: `sim_base` cierra las cajas abiertas SOLO en la copia (`cerrarCajas`), así no fallan cuando la base real tiene caja abierta; `dinero.mjs` mide inventario contra lo existente. Regresión: dinero, modulos, nomina, banco, sacos_equipos, liquidaciones, resumen_diario, simulacro, ventas_flete, socio_empaque → TODO OK. 206 pruebas; base real 41 reglas sin hallazgos.
- ⚠️ DATO A REVISAR por el dueño: tarifa de empaque del saco de **25 lb = $22.00** (10 lb $0.14, 50 lb $0.25) cambiada hoy 12:43 → parece $0.22. No se tocó.
- ✅ ANULAR VENTA DESPACHADA (aprobado por el dueño): `POST /orders/:id/anular-despacho {motivo, cash_register_id?}` (solo admin). En una transacción: arroz y sacos vuelven (`restaurarInventarioPreparacion`); contado → contra-asiento del ingreso en su caja si sigue ABIERTA, si no `DEVOLUCION_VENTA` en la caja abierta elegida (409 si no se manda); crédito → CxC anulada (409 si tiene abonos: anularlos antes en Caja); cargo de empaque (CxC/CxP CANCELLED, charge ANULADO; 409 si tiene pagos); flete (`quitarFleteVenta`, 409 con cobros); cuadrilla del despacho sin pagar se quita. Pedido CANCELLED + `anulado_at/motivo/by` (migración 20261079), venta `sale_status` CANCELLED. Reportes: Dashboard «ventas hoy» y Estado de Resultados ya excluyen anuladas; `DEVOLUCION_VENTA` no operativa en Resultado mensual. UI: «🚫 Anular» en Ventas realizadas (admin) con ventana de motivo; la venta se ve «🚫 Anulada». Simulacro `ventas_anular.mjs` TODO OK.

### 📈 Fomentos → «Intereses ganados» (2026-10-08, pedido del dueño)
- Interés POR ENTREGA (pedido del dueño): en el detalle del fomento «⚙️ Interés por entrega» → cada entrega «Por días» o 1–12 meses fijos (muestra el interés de cada opción y el total). `PATCH /fomentos/:id/entregas/:entregaId/interes-fijo {meses|null}` (409 si el fomento ya tiene la cuenta hecha). El viejo `PATCH /:id/interes-fijo` (todas iguales) sigue. Simulacro `fomento_intereses.mjs` D1–D9 OK.
- Agregado: bloque «📂 Cartera activa» (fomentos sin cuenta: prestado, interés acumulado a HOY, deuda) en `GET /fomentos/intereses` (`activos`). El dueño reimportó: 35 fomentos CEYRO = $34,188.84 (cuadra con el Excel); interés acumulado ≈ $31.7k porque hay entregas de 2019–2022 a 7 % mensual (WILLIAM PLUAS $10k de interés).
- Regla: el interés GANADO cuenta solo los fomentos a los que ya se les hizo la cuenta (`liquidado_at`, cierre en la liquidación), aunque queden con saldo en contra; se congela el día de la cuenta (misma fórmula de la deuda). El saldo en contra pasa a un fomento NUEVO (capital que ya incluye ese interés): allí no se vuelve a contar; solo su interés nuevo cuando a él se le haga la cuenta.
- `GET /fomentos/intereses?desde&hasta` (accionista activo): filas por cuenta (capital, saldo anterior, interés, cobrado con la cosecha, saldo en contra = pago «Traspaso a fomento nuevo…», nº de liquidación), totales y por mes. UI `components/FomentoIntereses.tsx`: pestaña en Fomentos (📋 Fomentos / 📈 Intereses ganados), período (este mes, mes pasado, año, todo, fechas), KPIs, barras por mes, tarjetas por cuenta. Simulacro `fomento_intereses.mjs` TODO OK (A con saldo en contra: interés 175; B completo: 10.50; C activo no cuenta).
- ✅ HECHO con autorización del dueño (2026-10-08 19:21, tras respaldo `bascula-erp_2026-10-08T19-21-00.dump`): borrados en una transacción con conteos exactos 26 fomentos, 68 entregas y 26 agricultores. Fomentos quedó en 0; 41 reglas sin hallazgos. El dueño debe reimportar con el lector nuevo. Antes: los 26 fomentos reales (CEYRO, notes «Importado (mosaico 2D)», 2026-10-08 13:34) se cargaron con el importador VIEJO y tienen los montos del cuadro VECINO (p. ej. JUAN SALTOS con lo de JHONNY ORTEGA; nombres «NOMBRE», «772.3333333333334»). 68 entregas = $28,928.54, sin pagos ni caja; sus 26 agricultores se crearon en esa importación y no se usan en nada más. Propuesto: respaldo + borrar esos 26 fomentos, 68 entregas y 26 agricultores en una transacción, y reimportar con el lector nuevo.

### 🧩 Fomentos: importar Excel en mosaico arreglado (2026-10-08)
- Error del dueño «❌ Sin bloques» con `G:\Mi unidad\PILADORA FOMENTO.xlsx`: el importador leía SOLO la primera hoja (`Hoja3`, oculta y vacía); los cuadros están en `FOMEN` (y otras ocultas: MAIZ, Hoja4). Además: buscaba «VALOR» hasta 14 columnas a la derecha → tomaba el VALOR del cuadro VECINO; y perdía cuadros sin el rótulo «NOMBRE:» (borrado/«0»/«q»).
- Nuevo lector puro `web-admin/src/components/fomentoMosaico.ts` (`leerCuadros`): el cuadro se reconoce por su encabezado («No» … «VALOR»), todo dentro del ancho del cuadro; nombre por «NOMBRE:» o el primer nombre de la fila 1; renta por «RENTA:» o el número de la fila 2; entregas hasta «TOTAL»; avisa «Suman» sin VALOR y entregas sin fecha. Lee TODAS las hojas y abre una VISTA PREVIA (hoja sugerida = la activa en Excel; selector de hoja; casillas por cuadro; avisos: fecha de HOY por fórmula =HOY(), sin fecha, entregas de hace >1 año, nombre con notas; cuadros sin nombre o solo «Suman» quedan fuera). Nada se guarda hasta «Importar N fomentos».
- Backend `/fomentos/bulk-import` acepta `renta` por cuadro (antes fijo 0.07; sin dato sigue 0.07).
- Con el archivo del dueño (hoja FOMEN): 77 cuadros con nombre, 35 con entregas = $34,188.84. Verificado en pantalla con un Excel de EJEMPLO inyectado (no se importó nada).

### 🚚 Flete de VENTA con carro de Transporte y Cosechadora (2026-10-08, regla del dueño)
- Regla: si un carro de Transporte y Cosechadora lleva un pedido, ese flete se le cobra al accionista que VENDE (socio o Matriz, igual que en liquidaciones): `campo_servicios` tipo flete, `origen_tipo='venta_flete'`, `origen_id`=pedido, cliente = el accionista (tipo piladora) = CxC de Transporte; + `accounts_payable reference_type='campo_servicio'` = Por Pagar espejo del vendedor (saldo por trigger; pagar desde el ERP registra el cobro en Transporte). La venta al cliente NO cambia (el flete va aparte).
- Al despachar: ventana nueva (reemplaza el `window.confirm`) con resumen y «¿Lo lleva un carro de Transporte y Cosechadora?» → carro + $/QQ ↔ valor total (sugiere la tarifa FLETE vigente del vendedor del Tarifario). `POST /orders/:id/deliver` acepta `flete {activo_id, monto}` (todo o nada). Después: botón «🚚 Flete» en Ventas realizadas → `PUT /orders/:id/flete` (poner/cambiar) y `DELETE /orders/:id/flete`; con cobros en Transporte o abonos → 409. La guía toma placa y chofer del carro si no tenía.
- Piezas: migración `20261078_flete_venta.sql` (sales_orders.flete_activo_id/flete_monto/flete_servicio_id), `services/campo-flete-venta.ts`, `orders.ts`, regla de integridad nueva «Fletes de venta…» (41 reglas) y huérfanos incluye `venta_flete`. Simulacro `ventas_flete.mjs` (≈45 comprobaciones de ventas: flete, validaciones todo-o-nada, poner/cambiar/quitar, espejo con cobros, Matriz, doble clic, contado/crédito, preparación) TODO OK. Base real: 41 reglas sin hallazgos.
- Hallazgo de la auditoría: una venta DESPACHADA no se puede anular (ni el pedido ni la venta tienen anulación). Pendiente decidir con el dueño.
- Pendiente opcional: flete con carro EXTERNO en ventas (hoy solo carro propio) y si el socio le cobra el flete al cliente dentro de la venta.
- Los simulacros viejos `simulacro.mjs` asumen que no hay caja abierta en la base real; hoy CEYRO tiene caja abierta → su paso 1 falla por eso (no es un error del código). `socio_empaque.mjs` ya usa la caja abierta.

### 🧾 Revisión de cada formulario de Configuración (2026-10-08)
- `confirmarCambiosCfg(titulo, cambios)` (App.tsx): antes de guardar tarifas/precios muestra «antes → después» y marca ⚠️ lo que queda en 0 o cambia ×3 o más (error de tecleo); sin cambios no guarda («No hay cambios que guardar»). Usado en: Tarifas de pago + Combustible + Secado como servicio (comparten `saveLaborRates`: el aviso lista TODO lo que cambia, `ETIQUETAS_TARIFAS`), Parámetros de planta, Tarifas de empaque, Tarifas de procesos, Tarifario (editar precio / nueva tarifa que reemplaza a la anterior / aviso si ya hay otra del mismo día), y —solo si parece error— Tarifas por libra, tarifas de cuadrilla y precios del catálogo de sacos (se guardan al salir de la casilla; al cancelar vuelve el valor).
- Tarifa de **Polvillo** ($ por QQ llenado, `polvillo_per_qq`) ahora editable en Tarifas de pago (se usaba en el pago pero no había pantalla; seguía en 0.25).
- Tarifario: cada fila dice ✅ Vigente / 🕓 Programada / Anterior (la que aplica hoy por cliente y servicio, fecha LOCAL).
- Datos del negocio: avisos suaves (no bloquean) de RUC (10 dígitos = parece cédula; RUC = 13) y teléfono. El RUC actual de CEYRO tiene 10 dígitos.
- Categorías de caja: el código se arma solo desde el nombre (`codigoDesdeNombre`), con aviso de nombre/código repetido. Accionistas: código repetido bloquea, nombre repetido pregunta. Cuentas bancarias: misma cuenta y banco repetidos bloquea. Actividades de cuadrilla: nombre activo repetido bloquea, tarifa 0 pregunta; la casilla de tarifa queda deshabilitada para no administradores.
- Guías de remisión: bajar el «próximo número» (mismo prefijo) pide confirmar (repetiría números).
- RESUELTO (el dueño aprobó, 2026-10-08): «Dar de baja» a un empleado administrativo ya NO borra su historial. `DELETE /admin-payroll/staff/:id`: con pagos (aunque anulados) → `is_active=false` (oculto de listas y pendientes; sus pagos siguen en el historial); sin pagos → se borra. Responde `{resultado: "OCULTO"|"ELIMINADO", pagos_conservados}`. Simulacro `personal_baja.mjs`: TODO OK. (Reemplaza el borrado total de `c441066`.)
- Reactivar: `GET /admin-payroll/staff/bajas` (ocultos con nº de pagos) y `POST /admin-payroll/staff/:id/reactivar` (409 si ya está activo o si hay OTRO activo con el mismo nombre: se pagaría doble). En Configuración → Mi negocio → Personal administrativo aparece «🗂️ Dados de baja (N)» con «↩️ Reactivar» (solo si hay alguno).

### ⚙️ Configuración reorganizada y rediseñada (2026-10-08, pedido del dueño: «más intuitiva, celular y PC»)
- Antes: 7 subpestañas, «Operación y Planta» era un cajón de 14 tarjetas mezcladas y «Secuenciales» una pestaña de 1 tarjeta. Ahora 9 secciones por tema (`type CfgSub`, `CFG_SECCIONES` en App.tsx):
  🩺 Estado del sistema (panel + ✅ Puesta en marcha + 🧭 Ajustes en otros módulos) · 🏢 Mi negocio (Datos del negocio, Personal administrativo, Secuenciales) · 🏭 Planta y productos (Parámetros de planta, Catálogo de productos, Catálogo de sacos, Combustible, Categorías de mantenimiento) · 👷 Nómina y mano de obra · 🧾 Tarifas a clientes · 💰 Contabilidad (Saldos iniciales, Parámetros contables, Categorías de caja) · 👥 Socios y bancos · 🔐 Usuarios y acceso · 🛡️ Respaldos y seguridad (Respaldos, Actividad del sistema, Zona de peligro al final).
- Socio: Mi negocio · Mis sacos (solo si envejece) · Tarifas por libra · Contabilidad · Mis cuentas bancarias (`SUBTABS_SOCIO`, `CFG_SOCIO`).
- PC: buscador arriba, menú a la izquierda con ícono de color + descripción, cabecera de sección en degradado. Celular: la Configuración abre en un MOSAICO de secciones (2 columnas); al tocar una se ve solo esa con «← Secciones» (`cfgMenuMovil`). Todas las tarjetas usan `cfgSum(ícono, título, descripción)` + clase `cfgCard` (mismo título, flecha a la derecha, compactas cerradas, borde de color abiertas). El orden dentro de cada sección es CSS `order` en cada `<section>`.
- Saltos: `irATarjeta(título)` (sección sale de `CONFIG_INDICE`) y `abrirSeccionCfg(sub)`; ya no hay `sub` fijo en los accesos. Arreglado de paso: el buscador no encontraba «👤 Crear usuario»; «Tarifas a clientes» desbordaba a 532 px en el celular (tabla del Tarifario estiraba la columna → `min-width: 0`).
- Solo vista: mismos formularios, estados, guardados y API. Verificado en el navegador a 391 px (las 9 secciones con todas las tarjetas abiertas: sin desborde), 1024 y 1366 px; buscador y acceso desde Inventario → Sacos abren la tarjeta correcta.

### 🔢 «Contar desde» por NÚMERO de ticket (Báscula y Bajada de carro) (2026-10-08, pedido del dueño)
- Antes el corte era una FECHA; ahora es el número de ticket de la báscula (`raw_payload->>'numeroTicket'`, «000 300» → 300; único y correlativo). Migración `20261077` agrega `desde_numero` a `bascula_config` y `bajada_carro_config` y lo llenó con el primer ticket desde la fecha vigente: Báscula 28/09 → **#300**, Bajada 26/09 → **#299** (verificado: mismos pendientes, mismos ocultos (294), mismas bajadas, mismos 44 sin nombre).
- Si `desde_numero` está vacío se usa la fecha `desde` como antes (el borrado de datos de prueba deja Bajada con fecha = hoy y número NULL). Un ticket sin número no se esconde por el corte numérico.
- Backend: `services/bascula-corte.ts` (`numeroTicketSql`, `leerCorteBascula` → `{desde, numero}`, `dentroDelCorteSql`), usado en `/tickets` (pendientes y `antes_del_corte`), `/tickets/corte` (devuelve `numero`, `fecha_numero`, `ultimo`, `ocultos`), `/tickets/por-ingresar`, `/api/bascula/status`. `PUT /tickets/corte {numero|null}`. Bajada (`cuadrilla.ts`): `CORTE_BAJADA` en sincronizar/contadores, `GET /bajadas` devuelve `desde_numero`, `ultimo_numero`, `desde` (= fecha del primer ticket que cuenta) y `antes_del_corte` por fila; `PUT /bajadas/desde {numero}`.
- UI: campo «Contar desde el ticket #» (con «último: N» de ayuda y la fecha de ese ticket) en Báscula y en Nómina → Bajada de carro; botón «📋 Todo desde el #N».
- Simulacro `contar_desde.mjs` (copia; aplica la migración en la copia si falta): TODO OK.

### 🛍️ Inventario: marcas/empacados en un MODAL (2026-10-08, pedido del dueño)
- La tarjeta de detalle «Marcas / empacados» ya no se muestra. En «Producto terminado», las filas Producto 0.11 / Producto Corriente son botones («🛍️ Empacado en N marcas · X QQ  Ver ›») que abren el modal `ModalEmpacados` (en `InventarioExistencias.tsx`): granel sin empacar, total empacado y una tarjeta por marca (QQ, barra, estado y presentaciones del catálogo de sacos con sacos vacíos en bodega). La tarjeta de resumen «Marcas» abre todas, agrupadas por 0.11 / Corriente. Si se busca una marca, aparece un atajo para abrirla. Esc / ✕ / clic fuera cierran; en el celular sube desde abajo como hoja.
- Calidad de cada marca = la misma regla que al vender (`getInventoryProductForBrand` → ARROZ-PILADO-011/CORRIENTE; si no, el nombre con «0.11»/«CORRIENTE»). Se arma en App.tsx (`marcasEmpacadas`, `calidadDeProductoTerminado`, declarados DESPUÉS de `sacosDelActivo` para no caer en TDZ). Solo presentación: no cambia stock ni ventas.

### 🧵 Inventario → pestaña propia «Sacos» + tarjetas sin huecos (2026-10-08, pedido del dueño; los jefes lo revisan en el CELULAR)
- Inventario tiene pestañas «📦 Existencias / 🧵 Sacos / 🔧 Repuestos de planta» (`invVista`; Sacos se ve si `manejaSacosPropios`, Repuestos solo Matriz). La sección `#inv-sacos` salió de Existencias; `irASacos()` (alertas del Dashboard) abre la pestaña Sacos.
- `SacosTablero` (SacosModule.tsx) rediseñado con clases `.sacx*`: 4 tarjetas de color (sacos en bodega, marcas, valor estimado, alertas), barra con «Solo alertas»/Kárdex, grupos con punto de color (`COLOR_GRUPO`), una tarjeta por marca (borde del color del grupo; rojo/naranja si faltante/bajo) con pastillas por presentación (LB, stock, mín). Mismas props: también se usa en Caja → Sacos. Nuevo `SacosMovimientosRecientes` (entradas verdes ⬇ / salidas rojas ⬆). El «Movimiento manual» de la pestaña usa el mismo `submitSackMovement` con selector Entrada/Salida.
- Separación de tarjetas: el resumen de Existencias va en UNA fila en PC (`--n` = n.º de tarjetas) y de a 2 en tablet/celular (si queda una impar ocupa todo el ancho); el detalle usa columnas tipo mosaico (`columns: 340px 3` + `break-inside: avoid`), así una tarjeta corta ya no deja un hueco al lado de una larga. En el celular las pestañas se reparten el ancho y los botones de cabecera (`.invAcciones`) van en 2 columnas.
- Probado en el navegador a 391 px (celular), 768 px (tablet) y 1366 px: sin desborde horizontal.

### 🎨 Inventario: panel de existencias colorido (2026-10-07, pedido del dueño)
- Nuevo `web-admin/src/components/InventarioExistencias.tsx` (+ estilos `.invx*` en `styles.css`): resumen de tarjetas con degradado e ícono por categoría (cáscara 🌾 ámbar, producto terminado 🍚 verde, marcas 🛍️ violeta, subproductos 🌿 azul, otros gris) con total, n.º de productos y barra de % del total (clic = ir al detalle); debajo, una tarjeta por categoría con cabecera de color, barras proporcionales y estados (Disponible / Sin existencias / En negativo), buscador de producto y casilla «Ocultar sin existencias». Solo presenta: los datos salen de `rawStockRows`, `finishedStockRows`, `packagedStockRows`, `byproductStockRows`, `otherStockRows` (App.tsx). Reemplazó las 4 tarjetas KPI y las 4 tablas simples; el Inventario de Sacos, Kardex, Cuadre y Catálogo siguen igual.

### 🔥 Túneles auditados (2026-10-07)
- Simulacro `tuneles.mjs` (lo que usa la pantalla de Secadoras): dos personas llenando el MISMO túnel a la vez → una entra y la otra recibe 409 (nunca 500); un túnel en uso no se llena con otro lote ajeno; al finalizar se libera solo si ya no queda nada en proceso. Todo bien.
- RETIRADO (2026-10-07, a pedido del dueño): `tunnel-reservations.ts` y `tunnel-occupancy.ts` eran API huérfana (el tab «Reserva de Túneles» ya no existía) y tenían fallos (reservas solapadas a la vez, 500 al completar, túnel «ocupado» sin secado). Se quitaron rutas, permisos y archivos; las TABLAS `tunnel_reservations`, `tunnel_status` y `gas_consumption_reports` se conservan (sin uso; nada se borra de la base). La ocupación real de un túnel sale de los informes de secado (`drying_tunnel_reports`). Si algún día se quiere una agenda de túneles por fechas, rehacerla completa (reservar/cancelar con candado, sin solapes, gas).

### 🧵 Sacos, repuestos y equipos auditados (2026-10-07)
- Simulacro `sacos_equipos.mjs`: compra de sacos con caja y anulación en Caja (devuelve el stock), salidas/ajustes con carreras, aislamiento (un socio no toca sacos ni repuestos de la Matriz), repuestos (alta, salida, entrada con caja y su anulación), mantenimiento por área consumiendo repuestos del stock (sin stock suficiente no queda nada a medias; dos a la vez no dejan negativo; anular el egreso en Caja anula el mantenimiento y devuelve los repuestos) y equipos (con mantenimientos pasan a «fuera de servicio» en vez de borrarse).
- Corregido: `PATCH /sacks/:id/adjust` cambiaba el stock SIN dejar movimiento en el kárdex y sin candado (stock y kárdex dejaban de cuadrar): ahora es una transacción con candado que registra ENTRADA/SALIDA «Ajuste manual: de X a Y».
- Ya estaba bien: candados de stock, 409 ante sobresalidas, anulación de compras desde Caja, permisos por accionista/Matriz.
- Pendiente por auditar: compras/proveedores (`purchases.ts`, `suppliers.ts`) y reservas/ocupación de túneles.

### ↩ Anular producción cerrada (2026-10-07, pedido del dueño)
- `POST /processing-batches/:id/anular {motivo}` (solo admin; `services/anular-produccion.ts`; migraciones `20261075` y `20261076`). En UNA transacción: contra-movimientos `REVERSAL` (`reference_type='produccion_anulada'`) de las salidas Y de la cáscara consumida (queda el kárdex), devuelve empaque (insumo) y sacos del servicio, cancela las cuentas del servicio (CxC cliente/socio, CxP del socio, sacos del servicio, maquila) con saldo 0, borra salidas/rendimiento/informes/custodia/pagos de nómina PENDIENTES y las partidas del secado, y devuelve el lote a `estado_lote_previo` (se guarda al abrir el proceso; los antiguos → WEIGHED). El proceso queda `CANCELLED` con `finished_at = NULL` (así el secado vuelve a estar disponible), `anulado_*` y `drying_report_id_anulado` (el índice único de `drying_report_id` obliga a soltar el enlace). Consultas que miraban «ya hay proceso» ahora ignoran los CANCELLED (borradores, `alreadyProcessed`, Hoy, reportes, reabrir túnel).
- FRENOS (409, no toca nada): parte del arroz producido ya se vendió/usó (la existencia quedaría negativa; con candado de inventario), el cobro del servicio/sacos ya tiene abonos, el CxP del socio ya tiene pagos, o algún pago de nómina del proceso ya está PAGADO (anular antes en Caja). Un proceso sin cerrar no se anula.
- Pantalla: botón «↩ Anular producción» (solo admin) en las tarjetas del historial (Gana → lotes propios y servicios de pilada). Prueba: `produccion_anular.mjs` (anular, doble clic, volver a pilar con stock correcto, frenos por uso de arroz y por abonos, servicio de pilada).
- Mensaje de «Reabrir túnel» («anula primero ese proceso») ya tiene a dónde llevar.

### 🏭 Producción (pilado) auditada (2026-10-07)
- Simulacro `produccion.mjs` (3 lotes completos ticket → secado → proceso → cierre, solo en la copia): cierre normal (4 salidas al inventario, rendimiento, merma ≥ 0), cierre repetido y con doble clic, lote equivocado, desglose que no suma, cierre a medias (empaque sin stock: no queda nada), cierre antiguo `/:id/finish`, ajustes de inventario (bodega equivocada, sobre-bajas simultáneas) y cuadre global.
- Corregido: (1) `finish-production` aceptaba el `lot_id` de OTRO proceso (las salidas iban al lote equivocado): ahora `exigirLoteDelProceso` (409; vale el lote del proceso o uno de los de su secado); (2) el cierre antiguo `POST /processing-batches/:id/finish` no tenía candado ni revisaba si el proceso ya estaba cerrado: un doble clic DUPLICABA las salidas del inventario; ahora bloquea el proceso, rechaza si ya se cerró/anuló y exige el lote.
- Ya estaba bien: candado `FOR UPDATE OF b, l` y 409 al recerrar, transacción atómica del cierre, ajustes con candado de existencias (`lockInventoryStock`), reabrir túnel (frenos si ya hay producción, botada/jornal pagados o abonos).
- (Hueco resuelto el mismo día: ver «Anular producción cerrada».)

### ⚖️ Báscula móvil auditada (2026-10-07)
- Simulacro `bascula_movil.mjs` (clave de dispositivo de mentira `DEVICE_SYNC_KEY` puesta antes de `montar()`): clave del dispositivo, idempotencia y carreras (mismo ticket dos veces/a la vez), ediciones (gana la más reciente; un envío atrasado no pisa), lote con tickets malos, modo «particular», tara > bruto, ticket editado en la tablet DESPUÉS de ingresarse, borrar+renumerar (y reenvío posterior sin duplicados), permisos web y ruta antigua `/tickets/sync`.
- Corregido: (1) `POST /tickets/import-bascula` y `/refresh-firebase` los podía usar CUALQUIER usuario con sesión (inyectar tickets falsos / forzar Firebase): ahora exigen permiso de Báscula; `/firebase-diagnostics` solo admin; (2) la ruta antigua `POST /tickets/sync` podía DESHACER una liquidación (`liquidated_at` → NULL) o cambiar pesos de un ticket ya ingresado: ahora no pisa tickets con `weighing_ticket_id` o `liquidated_at`; (3) si la tablet cambia peso/tara/calificación de un ticket YA ingresado o liquidado, el ERP conserva lo ya comprado/pagado (como antes) pero ahora lo MARCA en `raw_payload.cambioPosterior` y el control de integridad «Tickets ya ingresados que la báscula cambió después» lo muestra 7 días (reenviar el mismo cambio no reinicia el plazo). 40 controles en total.
- Ya estaba bien: clave de dispositivo, idempotencia por (negocio, modo, número) con índice único, lote tolerante, renumeración protegida (ticket usado/con anticipos → 409), ignorar «particular».
- NO simulado: la lectura real de Firebase (`integrations/bascula-firebase.ts`, depende de la nube) ni la app Android. Si el dueño ve «cambio posterior», decidir caso por caso: anular el ingreso y volver a ingresar, o dejarlo.

### 🩺 Control de integridad dentro de la app + incidente de simulacros (2026-10-07)
- NUEVO control de integridad: `services/consistencia.ts` = 39 reglas entre módulos (las 29 de los simulacros + Campo/nómina/cuadrilla/banco), SOLO lectura (`BEGIN READ ONLY`, tope 15 s, SAVEPOINT por regla). `GET /integridad[?forzar=1]` (solo admin, caché 10 min). Panel «🩺 Control de integridad» en Configuración → Estado del sistema (`ControlIntegridad.tsx`); tarea URGENTE en «Hoy» al administrador si algo falla (`sub: "integridad"`); bloque «🩺 Integridad entre módulos» en el resumen diario. Un control que no pudo correr no cuenta como falla. `consistencia.mjs` (CLI y simulacros) usa las MISMAS reglas desde `dist`. Prueba: `integridad.mjs` (provoca un descuadre en la copia) + `consistencia.test.ts`.
- ⚠️ INCIDENTE (2026-10-07 ~22:25): por un `import` estático de `consistencia.mjs` que cargaba `dist` antes de apuntar a la copia, 13 simulacros escribieron por la API en la base REAL (cajas falsas, sesión de Campo, empleados «SIMULACRO», clientes/partes/servicios/cxp de Campo, auditoría, y la config del resumen diario). Detectado por fallas «ya hay una caja abierta». Se tomó respaldo, se midió con un diff exacto contra el respaldo de las 20:00 y, con autorización del dueño, se borró SOLO lo creado desde las 22:24 (conteos exactos, una transacción) y se restauró `resumen_diario_config`. Verificado: la base real quedó igual al respaldo + uso legítimo. No se envió ningún correo.
- Defensas nuevas: `consistencia.mjs` carga las reglas de forma PEREZOSA; `sim_base.mjs` hace `SELECT current_database()` por el pool de la app y ABORTA si no es la copia. REGLA: ningún simulacro importa `dist` (ni nada que cree el pool) antes de llamar a `montar()`. Tras cambiar el arnés de simulacros, verificar con un diff contra el respaldo que la base real no cambió.
- Batería 2026-10-07: 206 pruebas + 20 simulacros «TODO OK».

### 🚜 Transporte y Cosechadora: auditoría 2 (vales, transferencias, partes, mantenedores) + alertas (2026-10-07)
- Simulacro `campo_vales.mjs` (vales por rendir, transferencias, partes, mantenimientos, mantenedores, caja cerrada, alertas). Con la auditoría 1 (`campo`, `campo_nomina`, `campo_cruce`, `flete_envejecido`) Campo queda cubierto casi por completo.
- Corregido: (1) rendir un vale con la caja CERRADA metía dinero a CAJA sin sesión (ahora `requireCajaAbierta` si hay devolución/reembolso); (2) la cuenta interna CRUCE PILADORA se podía usar como cuenta de cobro (`/cxc/abono`), pago (`/cxp/:id/abono`), movimiento manual y transferencia: ahora 400 (`CUENTA_INTERNA_CRUCE`); (3) «Por máquina» contaba un vale sin rendir como gasto mientras el Estado de Resultados no: ahora ambos lo excluyen hasta que se rinde; (4) se podían crear máquinas y operadores con el mismo nombre (`exigirNombreLibre`, 409; sin índice único para no chocar con datos viejos: la base real no tenía duplicados); (5) se podían registrar partes en una máquina dada de baja (409; el parte automático desde báscula NO se bloquea).
- Ya estaba bien: transferencias (par de movimientos, candado, nunca negativa), vales (doble clic, reembolso con saldo), partes (cobrar con doble clic, des-cobrar/tarifa solo sin abonos, ticket de báscula idempotente), mantenimientos (egreso + hoja de vida de Equipos + anulación al reversar), upsert de tarifas.
- Anular un vale mal entregado (2026-10-07, pedido del dueño): `POST /campo/movimientos/:id/anular-vale {motivo}` solo si sigue PENDIENTE_RENDICION; contra-movimiento `reversion_vale` (entrada, no cuenta como gasto/ingreso) que devuelve el dinero a la cuenta (exige caja abierta); el vale sale de «pendientes» (`VALE_SELECT` filtra `reversado_at`), de alertas y de nómina. Un vale anulado NO se puede rendir ni anular de nuevo; uno ya rendido no se anula. Botón «↩ Anular» en Vales por Rendir. Prueba: `campo_vales.mjs` A12–A18 (destapó que un vale anulado aún se podía rendir: corregido).
- Por diseño: un vale ya rendido no se anula; una transferencia no se reversa (se hace la contraria).
- NUEVO `GET /campo/alertas` (`services/campo-alertas.ts` + 5 pruebas): vales sin rendir (atención >7 días), mantenimientos vencidos/próximos 30 días (se ignoran los ya repetidos después), partes por cobrar y operadores sin pagar (atención >15 días), cartera (atención si hay saldo >30 días). Franja `AlertasCampo` arriba de la pantalla de Caja del módulo; cada alerta lleva a su sección. Candidatos a futuro: alertas de Campo en «Hoy»/resumen diario, antigüedad de cartera por cliente, recibo imprimible del pago al operador.

### 📋 Checklist de producción y guía (2026-10-07)
- Nuevo `docs/checklist-produccion.md` (orden del día del cambio, pendientes del dueño, reglas del dueño). PRUEBA DE RESTAURACIÓN HECHA: el respaldo de OneDrive del 2026-10-07 se restauró en una base temporal (128 tablas, mismos conteos que la real). La guía del operador (`docs/guia-operador.html`) ahora cubre cuadrilla/anticipos (solo matriz), pagar y anular nómina de operadores y el aviso «ya se pagó». SMTP de Gmail ya estaba configurado (2026-10-02): del resumen diario solo faltan los correos de destino.

### 📬 Resumen diario auditado (2026-10-07)
- Simulacro `backend/scripts/simulacro/resumen_diario.mjs`: pone SMTP de mentira (`SMTP_USER/PASS` falsos ANTES de cargar la app, que dotenv no pisa) e instala `__usarTransporteDePrueba` que solo guarda los mensajes: NUNCA envía correo real. Cubre: solo admin (403), validaciones (hora, correos, máx. 5, activar sin correos), contenido, HTML escapado, prueba manual (429 en 60 s, no cuenta como envío del día) y programador (dos tics a la vez = un solo correo; si falla el SMTP queda el ERROR y reintenta a los 30 min; tope 4 intentos/día; apagado; hora de Ecuador).
- Corregido: la caja del resumen sumaba movimientos anulados y sus contra-asientos (ingresos $110/egresos $50 en vez de $100/$40); ahora solo vigentes (`reversed_at IS NULL AND reversal_of IS NULL`).
- El programador ya estaba bien. El resumen NACE APAGADO: para activarlo el dueño debe darnos los correos y poner `SMTP_USER`/`SMTP_PASS` (contraseña de aplicación de Gmail) en `backend/.env`; luego Configuración → Resumen diario por correo → Enviar prueba. El resumen es solo de la Matriz.
- Auditoría de integración completa (módulos: caja, ventas, liquidaciones, fomentos, finanzas, banco, nómina, cuadrilla, Campo, resumen diario). Pendientes del dueño: correos/SMTP, saldos iniciales y capital al 30/09/2026, precio de la piladora externa, ¿botón «anular» en otros pagos?, pasar a producción.

### 🔁 Anular pago de nómina, anticipo de cuadrilla con caja y conciliación de Campo (2026-10-07)
- Anticipo de cuadrilla: la pantalla (3 sitios en App.tsx: adelanto en el registro de carga/descarga, formulario de anticipos y «anticipo» desde Nómina) ahora envía `cash_register_id` = la caja abierta del socio; el dinero SALE de la caja (con aviso de sobregiro). Sin caja abierta pide abrirla antes. El API sigue aceptando anticipos sin caja (compatibilidad).
- Anular pago de nómina de operador (Transporte y Cosechadora): migración `20261074_campo_nomina_anular.sql` (`anulado_at/por/motivo`, `vale_ids`). `GET /campo/nomina-operadores/pagos` (historial) y `POST /campo/nomina-operadores/pagos/:id/anular {motivo}`: contra-movimiento `reversion_nomina` (naturaleza ≤ 20 caracteres, varchar(20)) que devuelve el dinero a la cuenta, deja los partes «sin pagar» y devuelve los vales descontados a PENDIENTE_RENDICION. Pagos anteriores con vales descontados no se pueden anular solos (409). Pantalla: tabla «Pagos de nómina recientes» con botón Anular (NominaOperadores.tsx). `campo-resultados.ts` cuenta la reversión como NÓMINA negativa.
- Conciliación de Campo (`/campo/conciliacion/convertir-y-aplicar`): simulacro `campo_cruce.mjs`. Ya estaba bien la carrera (dos conversiones a la vez con $50 de crédito aplican $50 en total). Corregido: el crédito de una piladora podía pagar el parte de OTRA piladora; ahora 409 si el parte no es del cliente.
- Batería 2026-10-07: 197 pruebas + 13 simulacros (campo_cruce, campo_nomina, campo, nomina, banco, dinero, liquidaciones, finanzas, saldos, modulos, operador, carrera, …) y 29 reglas de consistencia.
- Pendiente: resumen diario por correo (esperan los correos del dueño).

### 🧑‍🌾 Cuadrilla solo matriz + nómina de operadores de Campo (2026-10-07)
- Regla del dueño: SOLO la matriz tiene cuadrilla. `cuadrilla.ts` → `exigirMatrizCuadrilla` (403 para socios) en `POST /cuadrilla/advances`, `/advances/:id/settle`, `/pay-worker` y `/bajadas/pagar`. Resuelve la observación anterior (un socio podía pagar entradas de cuadrilla con su caja). La lectura y el registro automático (Secadoras/Ventas) no se tocaron.
- Simulacro `campo_nomina.mjs` (pago por lote y «liquidar» de operadores de Transporte y Cosechadora: nota obligatoria si cambia la base, doble clic, partes de otro operador, saldo insuficiente en CAJA, parte repetido en dos filas, CRUCE PILADORA, pagos = movimientos).
- Corregido: un parte YA pagado al operador (`operador_pagado_at`) se podía borrar o editar (el pago quedaba sin respaldo): ahora 409 en `DELETE` y `PATCH /campo/partes/:id`.
- Ya estaba bien: candado `FOR UPDATE OF p` en el pago (doble clic = un solo pago), `requireSaldoCajaDisponible` (bloquea en CAJA con candado de cuenta).
- Observación (sin cambiar): un pago de nómina de operador NO tiene «anular» (su movimiento no se reversa a mano, por diseño); si se pagó mal hay que corregirlo con un movimiento manual. Preguntar al dueño si quiere un botón de anular pago de nómina.
- Sigue sin simular: resumen diario por correo (esperan los correos del dueño) y Campo → conciliación convertir-y-aplicar.

### 💵 Nómina auditada: sueldos, cuadrilla y cierre semanal (2026-10-07)
- Simulacro `backend/scripts/simulacro/nomina.mjs` (sueldo admin, cuadrilla por persona, anticipos, anulación en Caja, cierre semanal, otro socio).
- Corregido: (1) `POST /admin-payroll/pay` pagaba dos veces el mismo período al mismo empleado (doble clic o repetido): ahora 409 si ya cobró ese `periodo` (si se anula el pago en Caja, se puede repagar) y bloquea al empleado durante el pago; (2) ese pago no avisaba sobregiro (ahora `avisarSobregiro`); (3) un registro de cuadrilla YA PAGADO se podía editar/borrar (descuadraba la caja): ahora 409 en PUT/DELETE `/cuadrilla/entries/:id`; (4) `POST /cuadrilla/advances/:id/settle` sin candado perdía un abono si dos llegaban a la vez; (5) `POST /cuadrilla/advances` acepta `cash_register_id` OPCIONAL: si viene, el anticipo SALE de esa caja (con aviso de sobregiro). La pantalla todavía NO lo envía: hoy el anticipo de cuadrilla solo queda anotado y no mueve caja; decidir con el dueño si lo quiere (evitar registrarlo dos veces).
- Ya estaba bien: cierre semanal (`/nomina-semanal/pagar`: candado, `confirmar_neto`, solo matriz), pago por persona de cuadrilla (candado de filas), anular el pago en Caja devuelve anticipos y deja las entradas pendientes.
- Observación (no cambiada): `cuadrilla_entries` no tiene accionista; cualquier socio ve y puede pagar las entradas de cuadrilla de los demás con su propia caja. Corregir si algún día los socios usan cuadrilla propia.
- Sigue sin simular: resumen diario por correo, Campo → nómina de operadores y conciliación convertir-y-aplicar.

### 🏦 Conciliación bancaria auditada (2026-10-07)
- Simulacro `backend/scripts/simulacro/banco.mjs` (3 extractos sep/oct/nov, anulación, cruce manual, carreras, otro socio). Una cuenta de banco es una caja `tipo=BANCO` abierta; el extracto se pega como texto (`parsearExtracto`) y `conciliarAutomatico` cruza por importe ±0.01 y ±5 días.
- Corregido: (1) un movimiento ANULADO se quitaba de libros pero su contra-asiento no → libros ≠ saldo de la Caja (ahora cuentan ambos, `/bank/accounts` también); (2) lo cruzado en un extracto anterior reaparecía como «depósito en tránsito» en el siguiente (ahora se excluye lo cruzado en extractos con corte ≤ al actual); (3) se podía cargar el mismo extracto/períodos solapados (ahora 409, con candado por cuenta contra doble clic); (4) fecha inválida daba 500 y «desde» > «hasta» se aceptaba (ahora 400); (5) NUEVO `DELETE /finance/bank/statements/:id` para quitar un extracto mal cargado (no toca movimientos de caja); (6) el texto pegado puede confundir el saldo con el monto: si se envía `saldo_inicial` (campo opcional nuevo en pantalla) la respuesta trae `extracto_cuadra`/`diferencia_extracto` y la pantalla avisa.
- La anulación aparece en la conciliación como partida visible (contra-asiento en tránsito), no se oculta.
- Sigue sin simular: nómina administrativa, cuadrilla/tendal (pagos), resumen diario por correo, Campo nómina de operadores.

### 🔗 Auditoría de integración «que todo esté bien conectado» (2026-10-07)
- Método: simular el flujo real por HTTP sobre una COPIA de la base (`backend/scripts/simulacro/sim_base.mjs`; se ejecuta desde `backend/` del repo con `.env` y `dist` compilado), con doble clic/concurrencia, caja ajena, sobrepago y permisos, y luego un revisor global `consistencia.mjs` (29 reglas; por CLI es SOLO LECTURA sobre la base real).
- Simulacros: `simulacro`, `simulacro_servicio`, `carrera`, `operador`, `flete_envejecido`, `dinero`, `liquidaciones`, `finanzas`, `combustible`, `saldos`, `modulos`, `socio_empaque` (venta de socio con cargo de empaque, espejo CxC/CxP), `campo` (Transporte y Cosechadora: caja, CxC/CxP, cierre, espejo del flete del socio). Todos «TODO OK» + 197 pruebas + 29 reglas sobre la base real sin hallazgos.
- Hallazgos corregidos: (1) liquidar dos veces el mismo ticket pagaba doble; (2) `/tickets/*` se podía escribir sin permiso (ahora `exigirEscrituraEn`); (3) se aceptaba pagar con caja ajena o cerrada; (4) sobregiro sin aviso en sacos, repuestos, equipos, compras, pedidos, etc. (ahora `avisarSobregiro`); (5) borrar una entrega/pago de Fomento dejaba el movimiento de caja huérfano (409 hasta anularlo en Caja); (6) `apiFetch` mostraba éxito aunque el servidor rechazara (nuevo `apiOk`); (7) CARRERA en Campo: dos abonos de $120 a la vez sobre una deuda de $120 pasaban los dos (saldo −120). Igual en `espejarPagoATransporte` (pago desde Por Pagar del socio).
- Regla técnica (READ COMMITTED): `SELECT … FOR UPDATE OF tabla JOIN vista_de_saldo` deja el saldo con la foto vieja tras esperar el candado. Hacer el candado en una sentencia APARTE y leer el saldo después (`/campo/cxc/abono`, `cuentas-vinculadas.ts`). Ya revisado: `cash.ts` (pagos), `fomento-liquidacion.ts`, `cobros.ts` bloquean la fila de la tabla base, no una vista.
- Por diseño (no son errores): sacos en negativo = señal de «Sacos por comprar»; al cerrar la caja de Campo la cuenta CAJA queda en 0 y la próxima apertura sugiere el `saldo_real` (`/campo/caja/sesion-activa` → `saldo_sugerido`).
- Sin simular todavía: conciliación bancaria (extractos/líneas), nómina administrativa, cuadrilla/tendal (pagos), resumen diario por correo, Campo → nómina de operadores y conciliación convertir-y-aplicar. Siguen pendientes de datos del dueño: correos, saldos iniciales y capital al 30/09/2026. App en `APP_MODE=test` hasta que el dueño pida pasar a producción.

### 🔢 Sin redondear en TODA la pantalla (2026-10-07)
- Regla del dueño: ningún número se redondea «para presentar». `format.ts` define `numeroReal(v, min, max)` y `Number.prototype.enReal(min=2, max=4)` (declarado en `declare global`; `main.tsx` importa `./format` primero). En los ~460 sitios del frontend `x.toFixed(2)` → `x.enReal()`, `toFixed(1)` → `enReal(1, 3)`, `toFixed(0)` → `enReal(0, 3)`; `money()` también (hasta 4 decimales). Se dejaron `toFixed(3)/(4)` (ya muestran la precisión completa). NINGÚN sitio usaba el resultado de `toFixed` para calcular (se verificó con búsqueda de `Number(...toFixed)`), por eso el cambio es solo de presentación.
- Montos a centavos se ven igual ($112.45); precios/costos unitarios con más decimales se ven completos hasta 4 ($0.334, $0.3641); quintales hasta 3-4. El servidor SOLO redondea a centavos los montos en dólares que guarda (`round2`), a propósito. Los mensajes de error del backend con montos siguen a centavos.
- Al escribir código nuevo: usar `money()`, `cantidad()`, `kilos()` o `x.enReal()`; NO `toFixed(2)`.

### 🔢 Reportes con el valor real (2026-10-07)
- Regla del dueño: en los reportes NO se redondea para presentar. Reportes → Combustible: `GET /reports/fuel` ya no hace `round()` (costo por QQ de gas/diésel y horas de secado salen con todos sus decimales); la pantalla muestra el costo por QQ con 4 decimales (`$0.3641`) y las horas como «13 h 20 min»; la exportación (App.tsx, `kind === "combustible"`) también 4 decimales. Los montos en $ siguen a centavos porque así se guardan (el reparto cierra al centavo).
- «Gas consumo» del reporte ahora dice «30.00 % (300.00 kg) + 5.00 cil.» (antes sumaba % con cilindros). Registros anteriores a la fórmula nueva no guardaron los kg y muestran solo el %.
- (Hecho 2026-10-07, a pedido del dueño: «revisa los otros reportes también») Todos los reportes de Reportes muestran el valor real: `numeroReal/cantidad/kilos` en `web-admin/src/format.ts` (quintales hasta 3 decimales con mínimo 2, kilos exactos, rendimiento hasta 3 decimales, porcentajes calculados a 2), usados en pantalla (`ReportReadOnlyViews.tsx` y la vista de Servicios/Lotes guardados de App.tsx) y en la exportación PDF/Excel (`getReportExport`). El servidor ya devolvía los valores crudos (solo Combustible hacía `round()`, corregido). Los montos en $ siguen a centavos. NO se tocaron otras pantallas (Gana, Estados Financieros, Caja…), solo la pestaña Reportes.
- En la base real el Motor 1 ya tiene su combustible registrado con la fórmula nueva: 30 % × 10 kg × $0.334 + 5 cil × $2.45 = $112.45 (túnel 1 $45.01, túnel 2 $67.44, reparto TIEMPO). `combustible.mjs` desmarca ese registro EN LA COPIA antes de probar.

### 🏭 Tarifas de planta vs. tarifas de cada socio (2026-10-07)
- `labor_rates` tiene una fila general (socio_id NULL) y una por socio. Tarifas PROPIAS de cada socio (las usa el servidor según el dueño del lote): pilador, estibador, secador (guardianía/túnel), tendal, polvillo, 3 tulas. Tarifas de PLANTA (una sola; el servidor siempre usa la general): `TARIFAS_DE_PLANTA` en `labor.ts` = gas bombona ($/kg), kg por 1%, cilindro, diésel, secado como servicio (granel/saco); el pilado como servicio también se lee siempre de la general (`processing.ts`).
- Error corregido: en un socio, `getRates` devolvía las COPIAS viejas de la fila del socio (cilindro $2.20, bombona $0.90, secado $1.50) y Secadoras mostraba/validaba con ellas, aunque el servidor cobraba con las generales. Ahora `getRates` sobreescribe las de planta con la fila general; migración `20261073_tarifas_planta_socios.sql` alinea las copias. En Configuración esas tarjetas ya estaban ocultas para socios (solo se editan en la matriz). Prueba: `combustible.mjs` pasos 14–16.
- Observación (sin cambiar): la tarifa SECADO cargada para ROVINSON/STALYN en el tarifario no la usa ningún cálculo; hoy no existe cobro de secado de la matriz al socio por sus lotes propios (solo «Solo Servicio de Secado» a clientes, que siempre es de la matriz).

### ⛽ Gas: fórmula de la planta y reparto por túnel (2026-10-07)
- Fórmula del dueño: bombona = (inicio − fin, en %) × 10 kg por cada 1% × $0.334 por kg; cilindros × $2.45; suma ÷ QQ de los túneles = costo GLOBAL por QQ. Antes faltaba el ×10 (la bombona salía 10 veces más barata): el campo decía «$ por cada 1%» y tenía el precio por kg.
- Ahora: `labor_rates.precio_gas_bombona` = $ por KG (pantalla: «$ por kg de gas (bombona)») y `gas_bombona_kg_por_punto` (10, «kg por cada 1% del medidor»). `calcularCombustible` multiplica por el factor; la pantalla de Secadoras muestra «% × kg por 1% × $ por kg».
- Reparto por túnel = TIEMPO COMPARTIDO del quemador (`utils/reparto-combustible.ts` + 7 pruebas): horas en que secan juntos → por QQ; horas en que uno sigue solo → las paga él; si falta inicio/fin → por QQ. La humedad NO se usa (en la planta queda en 0). Lo de cada túnel se guarda en `motor_fuel_partes` (migración `20261072_gas_formula_reparto.sql`) y «reabrir» resta exactamente eso (registros viejos: por QQ). La respuesta trae `reparto_metodo`, y por túnel `tunel`, `horas`, `costo_por_qq`; el aviso muestra global y por túnel.
- Prueba: `node scripts/simulacro/combustible.mjs` (túneles reales del Motor 1: 115.55 QQ/13.3 h y 135.47 QQ/15.3 h; $105.10 → $42.07 y $63.03).
- Configuración real: el dueño había puesto $0.034 (pantalla vieja); confirmó y quedó en $0.334 por kg y 10 kg por cada 1% (2026-10-07). Cilindro $2.45.

### ✅ Avisos confirmables, liquidación en lote y Estados Financieros (2026-10-07)
- Avisos confirmables genéricos: `AvisoConfirmable` (409 + `code` + `confirmable: true`) en `http/error-handler.ts`, `confirmado(req, code)` en `http/confirmaciones.ts` (cabecera `X-Confirmar: COD1,COD2`; el sobregiro acepta también `X-Confirmar-Sobregiro: 1`). `api.ts` → `enviarJson` pregunta cada aviso (máx. 4 encadenados) y reenvía; si se cancela, no se registra nada.
- Liquidaciones: `POST /liquidations/lote {lineas:[…]}` guarda TODAS las líneas en una transacción (todas o ninguna); la pantalla ya lo usa (antes línea por línea). Lógica común en `registrarLiquidacion(client, data, accionistaId)`; la vista previa corre dentro de la transacción (el anticipo se descuenta una vez en el lote). Aviso `QQ_EXCEDE` si una línea liquida más QQ de los que pesó su ticket (`avisarQuintalesDeMas`). Pruebas L1–L5 y M1–M5 en `liquidaciones.mjs`.
- Corregido (lo causó cargar el inicio contable): `services/finance.ts` leía `fecha_inicio_contable` como Date y `String(Date).slice(0,10)` daba «Thu Oct 01» → 500 en balance, dashboard financiero, indicadores y Excel de CEYRO. Ahora `to_char(…, 'YYYY-MM-DD')`. Prueba HTTP real: `node scripts/simulacro/finanzas.mjs` (matriz y socio, incluye descarga del Excel). En la prueba de humo de GETs (`smoke_get.mjs`) el Excel sale «TIMEOUT» por el `res` simulado: no es un error real.
- Batería completa 2026-10-07: 190 pruebas, 8 simulacros (`simulacro`, `simulacro_servicio`, `carrera`, `operador`, `flete_envejecido`, `dinero`, `liquidaciones`, `finanzas`), humo de 175 GETs × matriz/socio sin 5xx, integridad de la base real sin hallazgos, eslint 0 errores (167 avisos de estilo previos).
- El dueño sigue en MODO PRUEBA con movimientos no reales (se atrasó con la caja del mes). No pasar a producción hasta que lo pida; al pasar, «Borrar datos de prueba» conserva parámetros contables y tarifas de socios.

### 🧾 Liquidaciones a agricultores: simulacro y arreglos (2026-10-07)
- `node scripts/simulacro/liquidaciones.mjs` (≈45 comprobaciones): cálculo y vista previa, doble clic, pago desde caja, anticipos al liquidar y después, flete propio/tercero, descuentos > bruto, pertenencia (agricultor/socio), edición, anulación (incl. doble clic) y coherencia final (neto = monto de la cuenta; monto − pagado = saldo; nunca pagado > monto). Lo pagado se mide con los egresos de caja `reference_type=accounts_payable` menos sus reversas (los pagos por caja NO usan `payments_made`).
- Corregido: `PUT /liquidations/:id` daba 500 SIEMPRE que cambiaba el neto (asignaba texto a `status` document_status). Ahora: monto = neto nuevo, saldo = neto − ya pagado, estado CONFIRMED/PARTIAL/PAID según lo pagado; 409 si el neto corregido queda por debajo de lo ya pagado; reutiliza la cuenta aunque haya quedado anulada en $0.
- Corregido: `POST /liquidations/:id/apply-advances` bajaba solo el SALDO de la cuenta por pagar y dejaba el monto viejo → parecía pagada y la anulación respondía «ya tiene pagos al agricultor». Ahora baja monto y saldo. En la base real no había liquidaciones (nada que reparar).
- Nota (no cambiado): los QQ de la liquidación los manda la pantalla (se pueden editar por línea) y no se validan contra los QQ del ingreso; una liquidación de varias líneas se envía línea por línea (si falla una a la mitad, las anteriores quedan hechas).

### 🔒 Caja: solo del mismo socio y abierta (2026-10-06)
- `node scripts/simulacro/dinero.mjs` probó doble clic, cajas ajenas/cerradas, sobrepago y exceso de stock. Estaban bien protegidos (candado por fila): cobrar/pagar dos veces, reversar dos veces, cerrar dos veces, preparar/despachar dos veces, pagar de más, pedido mayor al stock.
- Hueco real corregido: cobros de cuentas por cobrar, despacho de pedidos, venta directa, anticipos a agricultores, gastos, anticipos y pagos de nómina de planta, bajada de carro, fomentos y cobro de servicio de pilado aceptaban la caja de OTRO socio o una CERRADA (el dinero entraba/salía por la caja equivocada). Nuevo `services/caja.ts` → `exigirCajaAbiertaDelAccionista` (caja del accionista activo y OPEN), aplicado en esas rutas; responden 404/409.
- (Resuelto 2026-10-06, decisión del dueño: AVISAR) Aviso de sobregiro: un egreso que deje la caja en negativo responde 409 con `code: "SOBREGIRO"` (sin escribir nada); `api.ts` (`enviarJson`, usado por apiPost/Put/Patch) pregunta con `window.confirm` y reenvía con la cabecera `X-Confirmar-Sobregiro: 1`. Backend: `avisarSobregiro` en `services/caja.ts`, aplicado en movimientos de caja (EXPENSE), pago de cuentas por pagar (una y en grupo), compras al contado, anticipos y gastos, nómina semanal, anticipos/pagos de planta, bajada de carro y entregas de fomento. NO aplica a sacos/equipos/repuestos pagados de caja (pendiente si se quiere). Pruebas: `dinero.mjs` (CAJA1*) y la lógica de pantalla se probó con el `api.ts` real (esbuild + fetch simulado).

### 🚚 Flete de envejecido (2026-10-06)
- Solo ENVEJECIMIENTO (no selección). En Selección → Nuevo envío, bloque «🚚 Flete (opcional)»: Sin flete / Carro de Transporte y Cosechadora (PLATAFORMA, TOYOTA AZUL… no cosechadoras) / Carro externo + valor.
- Propio: `campo_servicios` (tipo flete, origen `envejecido_flete` = lote, cliente = el socio como «piladora», precio = valor/QQ) + Por Pagar espejo del socio (`campo_servicio`, igual que el flete de flota propia de una liquidación; su saldo lo sigue el trigger). Externo: Por Pagar del socio (`flete_envejecido_tercero`) al transportista. La cuenta por pagar a la piladora externa NO cambia.
- Cancelar un lote en proceso deshace el flete; con cobros en Transporte o abonos en Por Pagar responde 409. Un lote completado conserva su flete.
- Piezas: migración `20261071_flete_envejecido.sql` (columnas `flete_*` en `selection_batches`), `services/campo-flete-envejecido.ts` (+test), `routes/modules/selection.ts`, bloque en App.tsx. Prueba: `node scripts/simulacro/flete_envejecido.mjs` (34 comprobaciones). Pendiente opcional: imprimir el flete en la hoja de envío del lote.

### 🧪 Simulacro de un día completo (2026-10-06)
- `backend/scripts/simulacro/` (con el backend compilado: `npm run build`): `node scripts/simulacro/simulacro.mjs` (compra propia: caja → ticket → ingreso → secado + combustible → producción → venta contado y crédito → cobro → cierre → día siguiente → liquidar ticket → pagar la semana de nómina), `simulacro_servicio.mjs` (servicio de pilado: custodia, cuentas por cobrar de secado y pilado, cobro en caja), `carrera.mjs` (doble clic / dos pantallas sobre el mismo ticket), `operador.mjs` (permisos reales de Richar y Cecilia). Cada uno copia la base real (pg_dump → `bascula_erp_simulacro`), levanta el Express REAL en :4001 con un token firmado para el admin de la copia y NUNCA toca la base real ni Firebase. Al terminar quedan en la copia; se borra con `dropdb bascula_erp_simulacro`. Repetirlos antes de pasar a modo real y tras cambios grandes.
- Encontrado y corregido: **liquidar dos veces el mismo ticket pagaba dos veces** (`/tickets/:id/liquidate` no miraba `liquidated_at`) y un ticket liquidado podía ingresar como materia prima (y al revés). Ahora `exigirTicketSinPagar` rechaza con 409 (también en la vista previa) y el ingreso se re-comprueba con el ticket bloqueado (`FOR UPDATE`).
- Encontrado y corregido: las rutas `/tickets/*` se montan ANTES de `enforceModulePermissions`, así que cualquier usuario con sesión podía vincular/ingresar/liquidar tickets por API. Nuevo `exigirEscrituraEn(prefijo, módulos)` en `require-auth.ts`: link-farmer y create-lot exigen EDIT:Bascula; liquidar y su vista previa exigen EDIT:Liquidaciones (la pantalla que los abría ya no existe). `/tickets/sync` (Android) sigue público a propósito; `import-bascula` y `refresh-firebase` solo piden sesión (importan tickets, no mueven dinero).
- Verificado/NO es error: el medidor de gas cuenta hacia abajo (consumo = inicio − fin); el cobro de pilado se calcula sobre el arroz pilado producido (QQ de blanco × tarifa) y el de secado sobre los QQ del lote; la caja no guarda `closing_balance` (se calcula: apertura + ingresos − egresos; el siguiente día sugiere ese saldo).
- (Resuelto 2026-10-06, decisión del dueño) Transporte y Cosechadora tiene permiso PROPIO: fila «Transporte / Cosechadora» de la matriz (clave `Transporte / Cosechadora` + `EDIT:`). Sin ella no se ve «Caja de Campo» ni la opción del selector, y `/campo/*` escribe solo con `EDIT:Transporte / Cosechadora` (lecturas compartidas: la pantalla pide `/campo/config` y `/campo/activos` al entrar). `/resultado-mensual/*` exige `EDIT:Costos Operativos`. Al inicio solo el administrador entra a Campo; hay que dárselo a quien corresponda en Control de Usuarios.

### 🔒 Librerías con avisos de seguridad (2026-10-06)
- Se actualizaron SOLO paquetes de bajo riesgo (`npm update` puntual, sin `--force`): express 4.22.3, qs, proxy-addr (crítico de suplantación de IP), morgan, multer, @grpc/grpc-js, @fastify/busboy, brace-expansion, source-map-js. Servidor: 15 avisos → 6 moderados, 0 críticos; web-admin: 3 → 1 (xlsx).
- NO se tocó el árbol de Firebase (`google-gax`, `google-auth-library`, `@google-cloud/storage`): `npm audit fix` lo subiría de versión mayor y afectaría la sincronización de la báscula. Quedan 6 moderados de `uuid` (dentro de exceljs/firebase-admin; solo aplica si se llama con parámetro `buf`, aquí no) y `xlsx` (sin arreglo publicado; solo lee Excel que sube el administrador en su navegador).
- Verificado: tsc, 182 pruebas, reinicio oculto, `/health` local y por túnel, consultas autenticadas 200 y la importación automática de Firebase siguió trayendo tickets. Para volver atrás: `git revert` del commit de lockfiles y `npm install` en `backend/`.

### 🏠 Inicio simple por persona (2026-10-06)
- Quien NO es administrador entra al Dashboard con una pantalla de botones grandes: saludo, «📌 Hoy», **lo de todos los días** (💰 Caja → ⚖️ Ingresar materia prima → 🏭 Producción, el flujo que describió el dueño) y debajo «Otras pantallas» más pequeñas. Los botones salen de las pestañas que la persona YA tiene (`visibleTabs`): no cambia permisos ni datos. Si no tiene ninguna «diaria» (p. ej. Cecilia: Ventas/Por cobrar/Por pagar), sus primeras ≤4 pantallas pasan a ser las grandes. Botón «Ver panel completo» (el de siempre, con el Panel Integral para quien tiene permiso «Dashboard»); la elección se recuerda por usuario en localStorage (`bascula-erp:inicio-simple:<id>`). El ADMIN sigue entrando al panel completo de siempre y tiene «🏠 Ver inicio simple (vista previa)».
- Datos de cada botón: Caja (abierta/cerrada, de `dashboard.current_cash_register`), Báscula (`GET /tickets/por-ingresar` → n, misma definición que «Pendientes» de la lista; al abrir la pestaña se pone «Pendientes» y se limpia la búsqueda), Producción (`productionDryingReports.length`), y el resto con cuántas tareas de «Hoy» tiene.
- Código: `web-admin/src/inicio/tiles.ts` (lógica pura, probada con los permisos reales de Richar/Cecilia/Angie), `InicioSimple.tsx` (+ clases `ini-*`), wiring en App.tsx (`inicioPref`, `irAInicio`).
- **Dato a tener presente:** hoy NINGÚN operador tiene el permiso «Caja» en CEYRO (solo Angie en ROVINSON), por eso el botón de caja no sale para ellos; si deben abrir la caja hay que dárselo en Usuarios. Cecilia y Angie tienen permiso «Dashboard» = ven el Panel Integral de todo el negocio (decisión del dueño).

### 🧭 Asistente de puesta en marcha (2026-10-06)
- Arriba de la tarjeta «✅ Puesta en marcha» (Configuración → Operación y Planta, solo admin): guía paso a paso con barra de avance, el SIGUIENTE paso resaltado (qué es, por qué, qué falta y botón que lleva a la tarjeta exacta) y la lista de todos los pasos (clic = detalle). Marca solo lo que el servidor detecta; no cambia nada por sí mismo. Se actualiza al volver a la ventana y con «↻ Revisar de nuevo». La lista fija de 7 pasos de siempre queda debajo, sin tocar.
- Pasos (orden): Datos del negocio · Matriz y socios · Usuarios y claves (incluye correo de cada usuario) · Tarifas de servicios · Contabilidad y saldos iniciales · Báscula móvil · Transporte y cosechadora · Respaldos · Resumen diario (opcional) · Pasar a producción (solo informativo: hoy el modo prueba es a propósito; NO cuenta).
- Backend: `calcularPuestaEnMarcha()` (settings.ts) devuelve además `extra` = pasos RECOMENDADOS (`correos_usuarios`, `tarifas_servicios`, `saldos_iniciales`, `resumen_diario`) que NO afectan `ok`/`missing` ni «Hoy» ni el checklist de «Estado del sistema». No hay chequeo de «cuentas de banco»: en esta app un banco es una CAJA tipo BANCO/MIXTO que se abre en Caja (no una cuenta fija), no se puede detectar como configuración.
- Frontend: `web-admin/src/asistente/pasos.ts` (lógica pura: `PASOS`, `evaluarPasos`; probada con 17 casos con el estado real) + `AsistenteArranque.tsx` (+ clases `asist-*`); `irAPasoArranque()` en App.tsx traduce cada destino a su tarjeta con `irAAjuste`. Para añadir un paso: agregarlo en `PASOS` (y, si hace falta, un chequeo en `extra` del servidor).

### Ventanas emergentes fuera de la vista — arreglo global (2026-10-06)
- `.content > * { animation: contentIn … both }` dejaba un `transform` PERMANENTE (fill-mode forwards) en cada pantalla ⇒ todo `position: fixed` dentro (modales como «Pagar la semana», «Confirmar finalización», vista previa del resumen, y los de pagos/nómina existentes) se colocaba respecto a la pantalla completa y, en pantallas largas, quedaba fuera de la vista (detectado con la vista previa del resumen: modal en top −495 px). Se quitó `both`: la animación sigue (0.25 s) pero ya no deja transform. Regla: si un modal se ve mal, revisar si algún ancestro tiene `transform/filter` (crea contenedor para `fixed`).

### 📬 Resumen diario por correo (2026-10-06)
- Un correo al cierre del día (por defecto 20:30 Ecuador) con: báscula (tickets/QQ del día), secado (túneles terminados hoy / en proceso), caja de la Matriz (ingresos/egresos/neto), ventas y «Pendiente para mañana» (las mismas tareas de 📌 Hoy). **NACE APAGADO**: no sale nada hasta que el administrador lo active en Configuración → Control de usuarios → «📬 Resumen diario por correo» y escriba hasta 5 correos. Tiene «👁 Ver ejemplo de hoy» (no envía) y «✉️ Enviar prueba ahora» (no cuenta como el envío del día; pausa de 60 s).
- Migración `20261070_resumen_diario.sql` → tabla `resumen_diario_config` (1 fila: activo, hora, destinatarios, ultimo_envio_fecha, intentos…). Sobrevive al borrado de fábrica.
- Backend: `services/resumen-diario.ts` (`construirResumen` y `decidirEnvio` puras con 14 pruebas; `reunirDatos` SOLO SELECT, cada bloque falla por separado y el correo avisa «No se pudo leer este dato»; `ticResumenDiario` NUNCA lanza), programador `iniciarProgramadorResumenDiario()` en server.ts (cada 60 s, `unref`, en try/catch). Una vez por día con candado atómico (UPDATE … WHERE ultimo_envio_fecha IS DISTINCT FROM hoy): 3 tics simultáneos = 1 correo. Si falla el SMTP: reintenta cada 30 min, máx. 4 por día; anota `ultimo_resultado`. Si la PC estaba apagada a esa hora, sale al encenderla ese mismo día.
- Rutas (solo admin, `requireAdmin` en todo el router): GET/PUT `/resumen-diario/config`, GET `/resumen-diario/vista`, POST `/resumen-diario/prueba`. Usa `enviarCorreo` (SMTP de backend/.env); el HTML escapa todo lo que viene de la base.
- Frontend: `components/ResumenDiarioConfig.tsx` (+ clases `resDia-*`); ejemplo en `<iframe sandbox>`.
- Probado en una COPIA de la base con buzón falso (`resumen_test.mjs`): sin enviar correos reales. Para activarlo de verdad el usuario debe usar la pantalla (necesita SMTP_USER/SMTP_PASS en backend/.env, ya configurados).
- Pendiente/futuro: WhatsApp (requiere servicio externo de pago/API), resumen de socios, incluir cobros recibidos del día.

### 🔎 Buscador global (Ctrl+K) (2026-10-05)
- Botón «🔎 Buscar» en la barra superior y atajo Ctrl+K / ⌘K desde cualquier pantalla. Busca (sin distinguir mayúsculas ni tildes) tickets de báscula, ingresos, agricultores, clientes, proveedores, lotes, pedidos y trabajadores (Nómina, solo Matriz); placas y números de ticket también sin guiones/espacios («ghk553» = «GHK-553»). Además permite «Ir a» una pantalla por su nombre (Pagar la semana, Bajada de carro, Historial de pagos, Puesta en marcha, cada pestaña). Flechas ↑↓, Enter y Esc.
- SOLO LECTURA. Backend: GET `/busqueda?q=` (`routes/modules/busqueda.ts` + lógica pura `services/busqueda.ts`, 11 pruebas). Máx. 5 por grupo; cada grupo falla por separado; parámetros siempre enlazados (sin SQL inyectable; `%` y `_` se buscan literales). Lo propio de cada accionista (tickets, ingresos, agricultores, lotes, pedidos) se limita al accionista activo; clientes/proveedores son compartidos.
- Frontend: `components/BuscadorGlobal.tsx` (+ clases `busq-*`); en App.tsx `irADestino(tab, sub)` (lo comparten «Hoy» y el buscador) y los resultados de pestañas sin permiso se ocultan. Elegir un resultado abre su pestaña (no filtra todavía la lista).
- **Abrir el registro encontrado (2026-10-05):** cada resultado puede traer `buscar` (texto exacto para filtrar la pantalla de destino). App.tsx `irAResultado()` lo pone en la caja de búsqueda PROPIA de esa pantalla: ticket de báscula → `ticketSearch` (+ filtro «Todos»), agricultor → `farmerSearch`, trabajador → `pagoBuscar` (Pagos), y avisa «Mostrando solo «X»…». Cliente/proveedor/lote/pedido/ingreso solo abren la pestaña (sus pantallas no tienen caja de búsqueda). Solo llena filtros: no cambia datos. Los filtros quedan puestos al cambiar de pestaña (como siempre).
- Corregido: el directorio de AGRICULTORES es compartido (accionista_id NULL en los 17): la búsqueda ya no lo filtra por accionista (mobile_synced_tickets también tiene accionista NULL: se muestran a todos).

### Bajada de carro: nombres limpios y vigilados (2026-10-05)
- Hallazgo con datos reales (347 tickets): la PLACA no predice quién baja el carro (el mismo camión lo bajan hasta 14 personas) → NO se hizo «recordar por placa». Sí había nombres sucios de la báscula (~1 de cada 8): JOSÉ/JOSE, VARÓN/VARON (contaban como 2 personas), RPBERTO, VARO, «JOSE/ROBERTO», «SEMILLA JOSE»…
- `services/bajada-nombres.ts` (lógica pura + 10 pruebas con nombres reales): `canonico()` (mayúsculas, SIN tildes, espacios), `evaluarNombre()` → «varias personas» o «poco usual» + sugerencias (nombres habituales parecidos, tolerancia 1–2 letras), `armarRoster()` (conocido = ≥3 tickets o con un pago previo; los textos con varias personas no cuentan como personas).
- cuadrilla.ts: `normalizarTrabajador = canonico` (al sincronizar las bajadas NO pagadas se unifican solas; las pagadas no se tocan); GET `/cuadrilla/bajadas` devuelve por ticket `nombre_revisar` (solo si el nombre lo escribió la báscula, no está corregido a mano ni pagado) y `por_revisar`; `contarNombresPorRevisar()` lo usan «Hoy» (tarea «N tickets con un nombre por revisar») y el cierre semanal (aviso en la vista previa).
- Frontend (Bajada de carro): aviso arriba + bajo cada nombre dudoso botones «¿Es ROBERTO?» / «Solo JOSE» / «✓ Está bien» (asignan con `/bajadas/asignar` = nombre manual = confirmado, no vuelve a avisar). No cambia nada solo: la persona confirma. Sin migraciones.
- Posible mejora futura: repartir un ticket entre 2 personas (hoy hay 1 entrada por ticket por el índice único `referencia_id`).

### Secadoras: confirmación inteligente al finalizar un túnel (2026-10-05)
- La ventana «Confirmar finalización» ahora dice en grande QUÉ se cierra (TÚNEL N · Motor M, lotes, QQ, entró/terminó, duración) y revisa antes de cerrar (`web-admin/src/secadoras/revisarFinalizacion.ts`, lógica pura):
  - ⛔ bloquea: sin hora de inicio/fin, o fin ≤ inicio (el servidor ya lo rechazaba también);
  - ⚠️ exige marcar «confirmo»: hora final futura (+5 min), duración < 6 h o > 30 h, y sobre todo si OTRO túnel del mismo motor que se llenó ANTES sigue en proceso (el error real del Túnel 2, 02/10);
  - ℹ️ informa si es el último túnel (pedirá combustible) o cuántos quedan en el motor.
- Componente `secadoras/ConfirmarFinalizacion.tsx` (clases `finConf-*`); App.tsx solo calcula los datos (reutiliza `dryingReports` para ver los túneles hermanos). Sin cambios de backend ni de datos. Reabrir un túnel por error sigue siendo del administrador (↩ Reabrir túnel).

### Nómina: «🗓️ Pagar la semana» — cierre semanal en un clic (2026-10-05)
- Tarjeta arriba de Nómina → 💵 Pagos (solo Matriz): fecha de corte «Pagar hasta» (por defecto el último viernes, hoy si es viernes) → vista previa con personas, ganado, anticipos y neto → «Confirmar y pagar todo» → recibo con firmas (una tabla por grupo).
- Backend `routes/modules/nomina-semanal.ts`: GET `/nomina-semanal/vista?hasta=` (solo calcula, no marca nada) y POST `/nomina-semanal/pagar {hasta, cash_register_id, confirmar_neto}` en UNA transacción con `pg_advisory_xact_lock`: si el neto recalculado ≠ `confirmar_neto` (llegó un ticket, alguien pagó) responde 409 y NO paga nada.
- Sin reglas de dinero nuevas: reutiliza las funciones extraídas `pagarTrabajadorPlanta` (labor.ts), `pagarTrabajadorCuadrilla` y `pagarBajadasPendientes` (cuadrilla.ts), que ahora también usan las rutas individuales (`/labor/pay-worker`, `/cuadrilla/pay-worker`, `/cuadrilla/bajadas/pagar`) con `ejecutar=false` = solo calcular. Los egresos de caja son los mismos de siempre (uno por persona de planta/cuadrilla y uno para toda la bajada).
- Fuera del cierre: sueldos administrativos (se habilitan solo el 15 y fin de mes, módulo aparte). Lo trabajado después del corte queda pendiente.
- Permisos: prefijo `nomina-semanal` ⇒ módulos Caja/Nomina; sub-pestaña «pagos» (RO:SUB). Pruebas: `nomina-semanal.test.ts` + prueba en ROLLBACK con datos reales (`semanal_test.mjs`).
- Frontend: `components/PagarSemana.tsx` (+ clases `semana-*`); estado/funciones `loadSemana`/`pagarSemana` en App.tsx.
- `contarBajadasSinNombre` (cuadrilla.ts) lo comparten «Hoy» y el cierre.

### Dashboard: 📌 «Hoy» — lo que hay que hacer ahora (2026-10-05)
- Tarjeta arriba del Dashboard (para todos): lista corta de tareas con botón que lleva a la pantalla donde se resuelven. Se actualiza al entrar, cada minuto y al volver a la ventana. Solo muestra tareas de pestañas a las que el usuario tiene acceso.
- Backend: GET `/dashboard/hoy` (solo lectura) → `services/hoy.ts` (`construirTareas` pura + `reunirDatos` con consultas aisladas: si una falla, el resto sigue). Tareas: combustible del motor pendiente (urgente), túneles secando/largos (>18 h), bajadas sin nombre, pagos pendientes de Nómina (viernes/sábado = atención), caja cerrada o abierta desde ayer, CxC/CxP vencidas, pedidos por entregar, pasos de «Puesta en marcha» (solo admin). Nómina solo para la Matriz.
- `calcularPuestaEnMarcha()` (settings.ts) se extrajo de la ruta `/settings/company-readiness` para reutilizarla (la ruta responde igual).
- Frontend: `components/HoyPanel.tsx` + clases `hoy-*` en styles.css; `loadHoy`/`irAHoy` en App.tsx. Pruebas: `services/hoy.test.ts` (10) + prueba con filas en ROLLBACK.
- Para sumar una tarea nueva: agregar el dato en `DatosHoy`/`reunirDatos` y la regla en `construirTareas`.

### Vigilante del ERP: no se cae más (2026-10-05)
- Sin permisos de administrador no hay servicio de Windows; en su lugar, tarea «BASCULA-ERP Vigilante» (al iniciar sesión + cada 1 min) que ejecuta `backend/scripts/vigilante-erp.vbs` → `vigilante-erp.ps1`: si `/health` no responde (2 comprobaciones), cierra el proceso colgado y lanza `node dist/server.js` OCULTO con logs en `backend/logs`. Bitácora: `backend/logs/vigilante.log`. Reinstalar: `INSTALAR-VIGILANTE-ERP.bat`.
- `AUTOINICIO-ERP.bat` ahora arranca por el vigilante (ya no abre ventana minimizada).
- «Puesta en marcha» tiene el chequeo `respaldo_reciente` (avisa si el último respaldo pasa de 30 h).
- Pendiente del usuario: la PC en suspensión corta el ERP y el túnel (Configuración de energía → «Nunca» suspender con corriente).
- Plan de mejoras acordado, en este orden: 1) vigilante ✅, 2) pantalla «Hoy», 3) cierre semanal de Nómina en un clic, 4) confirmaciones en secadoras (y luego: resumen diario, recordar quién bajó cada carro, asistente de puesta en marcha, rol simple, buscador global).

### Auditoría general (2026-10-05)
- Revisado: tsc/lint/133 pruebas OK; integridad de BD sin hallazgos; humo de las 169 rutas GET sin parámetros (con matriz y socio) sin errores 5xx (las que exigen parámetros responden 400 como debe); respaldos diarios 20:00 en OneDrive\BASCULA-ERP-Backups (30 copias, el de 7 días local no se usa); Cloudflared y PostgreSQL como servicio; sin secretos versionados.
- Corregido: «Puesta en marcha» y `npm run preflight` decían «Falta archivo FIREBASE_KEY» (buscaban otra ruta); ahora usan la misma que la integración (`backend/scripts/firebase-key.json`).
- Pendiente (usuario): fecha de «Inicio contable» (Parámetros contables) y recrear cuentas de banco (el borrado las eliminó); correo de recuperación de 3 de 4 usuarios.
- (Resuelto 2026-10-06) `npm audit`: ver sección «Librerías con avisos de seguridad».

### Bajada de carro: «📋 Todo desde [Contar desde]» (2026-10-05)
- La tabla solo mostraba la semana (sáb→vie) y lo anterior iba resumido en «Pendiente de semanas anteriores»; ahora hay un selector «📅 Por semana / 📋 Todo desde dd/mm» que lista TODOS los tickets desde «Contar desde» hasta hoy (con nombre, monto y estado; se puede asignar quién bajó).
- Backend: GET `/cuadrilla/bajadas?todo=1` (opcional, aditivo; devuelve `modo`). Probado: semana = 10 tickets, todo = 49 (23 con monto).
- Reinicio del ERP: siempre `node dist/server.js` oculto (ver memoria despliegue-y-verificacion); una ventana minimizada se cerró y el ERP quedó caído.

### Nómina: «📅 Pagar hasta» (fecha de corte) (2026-10-05)
- El modal «Confirmar pago» (planta/secador, cuadrilla y bajada de carro) tiene «Pagar hasta (incluido)»; vacío = todo lo pendiente. Recalcula con `/labor/summary?to=`, `/cuadrilla/summary?to=` o `/cuadrilla/bajadas/pendiente?hasta=` y paga con ese `to`/`hasta`. Lo posterior queda pendiente.
- Backend: `hasta` OPCIONAL (aditivo) en GET `/cuadrilla/bajadas/pendiente` y POST `/cuadrilla/bajadas/pagar`. Probado en ROLLBACK (`pagar_hasta_test.mjs`: corte 30/09 → 16 tickets $66.46, quedan 6 de octubre).
- El usuario decidió dejar las bajadas desde 28/09 (son tickets reales).

### Borrado: Nómina queda en cero (bajada de carro) (2026-10-05)
- Tras «Borrar datos de prueba» Nómina mostraba bajadas de carro que nadie cargó: `sincronizarBajadas` (cuadrilla.ts) las arma SOLA con los tickets de báscula, que vuelven a bajar de Firebase, y `bajada_carro_config.desde` (26/09) sobrevivía al borrado.
- `vaciarDatosDePrueba` ahora pone `bajada_carro_config.desde` = día del borrado (hora Ecuador). El sync ya borra las bajadas NO pagadas fuera del rango, así que mover «Contar desde» en Nómina → Bajada de carro las quita o regenera (reversible). Probado en copia de BD (`wipe_copia.mjs`).
- Las entradas de SECADORA (recepción/botada) y el jornal del secador ANIBAL son de los secados reales cargados después del borrado.

### Secadoras: «↩ Reabrir túnel» (solo administrador) (2026-10-05)
- Pedido del usuario: como ADMIN poder corregir lo que otro cargo mal. `POST /process-flow/drying/:dryingId/reabrir {motivo}` (`requireAdmin`): reabre el TUNEL FISICO completo (partidas con mismo motor/tunel/dry_end_at/motor_fuel_id) → IN_PROGRESS, sin dry_end_at/drying_hours, `lot_process_reports` a IN_PROGRESS; borra la BOTADA (cuadrilla_entries VACIADO no pagada + drying_tunnel_cuadrilla VACIADO) y el cobro `secado_service` sin abonos; si el combustible del motor estaba cerrado, deshace ese `motor_fuel_records` completo restando el mismo reparto por QQ (`repartirPorPeso`, orden created_at) a todos sus tuneles y lo borra (se vuelve a pedir al finalizar). Jornal del secador se recalcula solo. Frenos 409: arroz ya en Produccion, botada pagada, jornal del secador PAID, cobro con abonos. Marca en `notes` + auditoria (body con motivo).
- UI: boton «↩ Reabrir» en Secados guardados (admin, tuneles finalizados no tendal) y «↩ Reabrir túnel (admin)» en el editor del tunel finalizado; pide motivo con prompt.
- Prueba ROLLBACK `reabrir_test.mjs` sobre el caso real del Motor 1: 22 OK (incluye reabrir con combustible cerrado: reparto deshecho exacto).
- CASO REAL corregido el 2026-10-05: se habia finalizado el Tunel 2 (lote 00002) en vez del Tunel 1. Correccion: T1 finalizado 02/10 07:00; T2 queda preparado con fin 02/10 09:30 esperando que el usuario registre el combustible del Motor 1 al finalizarlo.

### Transporte y Cosechadora: caja como la Caja Principal + 📈 Estado de Resultados (2026-10-05)
- Caja de Campo (`section === "caja"` en campo/CampoModule.tsx) con las clases `cj-*` de la Caja Principal: encabezado con estado de la sesion (punto verde/rojo), tarjetas Disponible (hero) / Ingresos / Egresos de la sesion (`arqueo`) / Saldo inicial + saldos por cuenta, barra «➕ Ingreso / ➖ Egreso / ⇄ Transferencia» + «📈 Estado de resultados» + «⚙️ Opciones» (Cierres de caja, Reportes, Abrir o Cerrar/arquear). Formularios y libro sin cambios. `CampoModule` recibe `onIrSeccion` (CampoWorkspace pasa `setSeccion`).
- Nueva seccion del menu «📈 Estado de Resultados» (`campo/EstadoResultadosCampo.tsx`, por mes): KPIs (ganancia/perdida con margen y variacion vs mes anterior, ingresos, costos, QQ con ingreso/costo por QQ), estado en formato contable (Ingresos → Costos de operacion con maquina → Utilidad bruta → Gastos generales sin maquina → GANANCIA/PERDIDA), «🧭 Lectura del mes» (notas automaticas) y rendimiento por maquina. Imprimible.
- Backend `GET /campo/reportes/estado-resultados?mes=YYYY-MM` (`services/campo-resultados.ts`, BASE DEVENGADA): ingresos = `campo_servicios` por fecha (cosecha / flete) + ingresos sueltos de caja (operativo entrada sin servicio/cliente/cxp/vale/par/sesion, − reversion_ingreso) + sobrantes (ajuste_caja entrada); gastos = egresos operativo/mantenimiento_flota SIN cxp_id y sin vales PENDIENTE_RENDICION + ajuste_vale + reversion_gasto (resta) + pago_nomina_operador y vales «Descontado en nomina» como «Nomina de operadores» + faltantes (ajuste_caja salida) + `campo_cxp` por fecha de compra (el pago del credito no se vuelve a contar). Con activo_id = costo directo; sin activo = gasto general. Info: cobrado, vales por rendir, compras a credito, QQ de partes. Sin depreciacion (no hay costo de maquinas). Pura `armarResultado`/`notasDelPeriodo`/`rangoMes` con 10 tests; prueba ROLLBACK `resultados_test.mjs` con 18 OK.

### Arranque real (2026-10-05): datos de ensayo borrados; sacos de subproducto a 100 LB
- El usuario borro los datos de ensayo (respaldo previo `bascula-erp_2026-10-02T23-28-37.dump` en OneDrive). Firebase volvio a bajar 332 tickets de bascula (historial 11/06–02/10) y 6 agricultores: normal; «Contar tickets desde» 01/10/2026 se conservo (solo 8 pendientes). OJO: el borrado tambien elimino las CUENTAS DE BANCO (viven en `cash_registers` tipo BANCO): el usuario debe recrearlas; pendiente ofrecer conservarlas en un proximo borrado.
- Modelo de negocio aclarado: los SOCIOS no aportan capital a la piladora; cada socio COMPRA su cascara y la Matriz le cobra servicios. Parametros contables: capital y resultados en 0, fecha de inicio 01/10/2026 en CADA accionista.
- Sacos «Saco Usado (Arrocillo)» y «Saco Negro (Polvillo)» son de 100 LB (usuario): migracion 20261069 les pone `peso_lb = 100` y el Inventario de Sacos ya no manda los SUBPRODUCTO a «Sin peso» si tienen peso. El descuento al vender sigue por nombre (`tipoSacoEspecial`).
- RODILLOS 20CM (repuesto) quedo en el catalogo con stock 0 y minimo 4: se pregunto si dejarlo o desactivarlo (sin respuesta).

### «Borrar datos de prueba» exige LLAVE MAESTRA (2026-10-02)
- Decision del usuario: trabajan con DATOS REALES pero SIGUEN en APP_MODE=test hasta confirmar que no hay fallas; NO pasar a production todavia. En vez de bloquear por modo, el borrado exige una llave maestra.
- `LLAVE_MAESTRA` (backend/.env, minimo 8; mas corta se ignora) → `env.llaveMaestra`. `POST /settings/reset-transactions` (admin): sin llave configurada → 403 SIEMPRE (prueba o produccion; `ALLOW_PRODUCTION_RESET` ya no tiene efecto); pide `llave_maestra` (comparacion en tiempo constante) + clave del admin + BORRAR; 5 llaves malas por IP en 15 min → 429. `company-readiness.reset_transactions_allowed` = llave configurada; nuevo `llave_maestra_configurada`. Zona de peligro con campo «Llave maestra».
- HOY la base real NO tiene LLAVE_MAESTRA → el borrado esta bloqueado (estado seguro). El usuario la pone el mismo en backend/.env si algun dia necesita borrar.
- Prueba HTTP sobre copias de la base (`llave_test.mjs con|sin`): 11 OK; datos reales intactos.
- Correo (SMTP): CONFIGURADO por el usuario en backend/.env (Gmail + contraseña de aplicacion); verificado el login SMTP con nodemailer.verify() (sin enviar). Falta que cada usuario tenga correo de recuperacion (ninguno lo tenia) y probar «Enviar correo de prueba».

### Entrar desde el celular con datos moviles (internet) — ACTIVO en https://erp.ceyroerp.com (2026-10-02)
- HECHO con el usuario: dominio `ceyroerp.com` (Cloudflare Registrar), Zero Trust plan Free (team `ceyro`), tunel cloudflared `bascula-erp` (Healthy), ruta publicada `erp.ceyroerp.com` → HTTP `localhost:4000`. cloudflared 2026.9.3 instalado con winget en `C:\Program Files (x86)\cloudflared\`, servicio de Windows «cloudflared» Automatic/Running (el token lo puso el usuario; no esta en el repo). `PUBLIC_URL=https://erp.ceyroerp.com` agregado a `backend/.env` del checkout base (copia previa: `backend/.env.bak-antes-public-url`). Verificado: /health y manifest por https, login carga.
- Decision del usuario: enlace web https con TUNEL DE CLOUDFLARE (no Tailscale, no abrir puertos). El ERP sigue en esta PC (0.0.0.0:4000, LAN `http://192.168.88.58:4000`, regla de firewall «BASCULA-ERP», autoinicio por tarea «BASCULA-ERP Autoinicio» al iniciar sesion de Windows): la PC debe quedar encendida y con sesion iniciada. El usuario pregunto por funcionar con la PC apagada (nube o mini PC): quedo sin decidir, eligio seguir con el tunel.
- Seguridad para internet: `app.set("trust proxy", "loopback")` (IP real del celular por X-Forwarded-For SOLO si la conexion viene de localhost = cloudflared; una PC de la red no puede falsearla; probado que un XFF falseado no engaña). Freno por USUARIO en /login (10 fallos/15 min por nombre escrito, exista o no; ademas del de IP). `password_weak` en la respuesta de /login (clave < 8) → el panel abre «🔑 Cambia tu clave» (`CambiarClaveModal`, marca en sessionStorage). Nuevo `PUT /auth/me/password` (clave actual + nueva ≥ 8, distinta; anula codigos de recuperacion). Rutas de maquinas ya protegidas (sync/discover exigen DEVICE_SYNC_KEY, external exige API key). JWT 12 h.
- `GET /settings/acceso-remoto` (public_url, lan_urls, via_internet por CF-Ray/CF-Connecting-IP, tu_ip) y `POST /settings/acceso-remoto/probar` (admin; GET `${PUBLIC_URL}/health` con timeout 12 s). `env.publicUrl` = PUBLIC_URL normalizado (solo https, sin credenciales; `utils/red.ts` + test). `lanAddresses` movido a `utils/red.ts`.
- Configuracion → Usuarios → «🌐 Acceso desde el celular (internet)» (`components/AccesoRemoto.tsx`): estado, enlace publico (Copiar / Compartir por WhatsApp / Probar), pasos de Cloudflare si falta, enlaces LAN, recordatorios. Boton 🔑 junto al nombre. Buscador actualizado.
- App instalable en el celular: `web-admin/public/manifest.webmanifest` + iconos (`icon-192/512`, `icon-maskable-512`, `apple-touch-icon`, `favicon`; generados con Pillow) y metas en index.html. Sin service worker (a proposito: evita versiones viejas en cache).
- Prueba HTTP real (`remoto_test.mjs`, servidor levantado sobre una COPIA de la base, borrada al final): 21 OK.

### Configuracion → 🧺 Catalogo de productos: crear productos ya enlazados (2026-10-02)
- OJO: antes se dijo que no habia pantalla de productos; SI existia el modal «⚙️ Catalogo de Productos» de Inventario, pero solo creaba el producto basico (codigo/nombre/tipo/unidad) sin presentaciones, sacos ni tarifa. Se deja intacto y ahora enlaza a la tarjeta nueva.
- Tarjeta nueva (Matriz, editar solo admin) `components/CatalogoProductos.tsx`: lista (presentaciones, sacos, arroz base, tarifa/lb, mostrador, stock; filtro por tipo/busqueda/desactivados) + «➕ Nuevo producto» por tipo + «✎ Editar».
  - 🏷️ Marca/Empacado (PACKAGED_GOOD): nombre, arroz base obligatorio (0.11/Corriente = `sack_inventory.calidad`, de ahi sale el stock al vender: `getInventoryProductForBrand`), pesos (100/50/25/10 + otros) → crea producto + `product_presentations` + UN saco por peso (mismo alta que «📦 Catalogo de sacos → Nueva marca»; la logica se movio SIN cambios a `altaMarcaOGenerico` en `services/catalogo-productos.ts` y `POST /sacks` de la Matriz la usa: probado igual) con stock minimo y precios.
  - 🍚 Terminado / 🌾 Subproducto: presentaciones opcionales (subproducto: 100lb por defecto), tarifa por libra y «Se vende al detalle» (exige tarifa). 🧺 Materia prima: solo el producto.
  - Codigo sugerido (ARROZ-<NOMBRE>, MP-…) editable; unico; NO se renombra ni se cambia el codigo despues (pedidos, kardex y marcas por nombre dependen de ello). Muestra «¿Donde se enlaza?» por tipo y, al crear, un resumen con atajos (Saldo inicial, Inventario, Tarifas por libra). Producto desactivado del mismo tipo se reactiva al «crearlo» de nuevo.
- Backend `routes/modules/products.ts`: `GET /products/catalogo` (ANTES de `/:id`), `POST /products/catalogo` (admin, una transaccion), `PATCH /products/:id` (admin: is_active / price_per_pound / venta_detalle; desactivar se bloquea con stock ≠ 0 o pedidos PENDING; venta al detalle exige tarifa y no aplica a materia prima), `POST /products/:id/presentaciones` (admin; en una marca crea tambien su saco heredando calidad/minimo/precios). Todas las lecturas de productos devuelven `venta_detalle`.
- Migracion 20261068: `products.venta_detalle` (DEFAULT false; en el momento de crearla marca los 5 de siempre → el mostrador queda igual). Caja → Venta Detalle y «🛒 Tarifas por libra» ahora listan `productosMostrador` (los marcados) en vez de 5 codigos fijos (`PRODUCTOS_DETALLE` queda a nivel de modulo solo para etiqueta y orden; sin la marca en los datos cae a esos 5).
- Lo que NO se enlaza solo: Produccion y Seleccion usan codigos de producto fijos (no aparece un producto nuevo ahi); la bascula reconoce solo cascara 0.11/Corriente. Dicho en la pantalla.
- Prueba ROLLBACK `catalogo_test.mjs` (scratchpad): 43 verificaciones OK incl. regresion de POST /sacks; datos reales intactos. NO verificada visualmente en el navegador (requiere iniciar sesion).

### Inicio de sesion: recuperar la clave por correo (2026-10-02)
- Migracion 20261067: `users.recovery_email` (NULL en los existentes) + `password_reset_tokens` (hash, vencimiento, intentos, un solo uso). Dependencia nueva: `nodemailer` (+ `@types/nodemailer`) en backend; hace falta `npm install` en backend tras el merge.
- Flujo: login → «¿Olvidaste tu clave?» → `POST /auth/forgot-password {username}` (respuesta SIEMPRE igual exista o no el usuario/correo; envia el codigo sin esperar al SMTP para no dar pistas por tiempo; 1 codigo cada 60 s por usuario, max 5/hora; 10 pedidos/15 min por IP) → `POST /auth/reset-password {username, code, password}` (codigo de 6 digitos, vence a los 15 min, max 5 intentos y luego se anula, un solo uso, clave minimo 8; error unico «Codigo incorrecto o vencido»; 10 fallos/15 min por IP). Codigo = `crypto.randomInt`, guardado como HMAC-SHA256(JWT secret, userId:codigo). Reglas puras + tests en `services/recuperacion-clave.ts`; SMTP en `services/correo.ts` (transporte inyectable para pruebas).
- SMTP SIN configurar por defecto → la opcion avisa «no esta configurado» y el admin sigue pudiendo cambiar claves en Configuracion → Usuarios → ✎ Editar → Clave nueva. Para activarla: en `backend/.env` poner `SMTP_USER` (cuenta Gmail del sistema) y `SMTP_PASS` («contrasena de aplicacion» de Google, 2 pasos activado; los espacios se quitan) y reiniciar. Opcionales `SMTP_HOST` (smtp.gmail.com), `SMTP_PORT` (465), `SMTP_FROM`. Documentado en `.env.example`. El usuario debe ponerlas el (no se pidieron ni se escribieron credenciales).
- Correo de cada usuario: admin lo pone en «Crear usuario» / «✎ Editar» (campo `recovery_email`; vacio = quitarlo; se muestra en la tabla). Cada usuario: boton ✉️ junto a su nombre (`CorreoRecuperacionModal`; `GET/PUT /auth/me/recovery-email`, exige la clave actual) + aviso «Agrega un correo…» con «Ahora no» (localStorage por usuario) mientras no tenga y el servidor pueda enviar. Primer admin (bootstrap) puede ponerlo opcionalmente. NO se verifica el correo con un codigo al guardarlo (pendiente si se quiere).
- Configuracion → Usuarios → «✉️ Correo para recuperar claves» (`ConfigCorreoClaves`): estado del SMTP, usuarios con correo, pasos para Gmail y `POST /auth/mail-test` (admin; manda a SU correo). Checklist «Empresa lista»: nuevo check `correo_recuperacion`. Buscador de Configuracion actualizado.
- Prueba ROLLBACK `recuperacion_test.mjs` (scratchpad, correo simulado en memoria): 45 verificaciones OK, datos reales intactos. NO se envio ningun correo real (no hay credenciales SMTP).

### Configuracion: revision completa y cabos sueltos (2026-10-02)
- «Borrar datos de prueba» corregido (`services/datos-prueba.ts`, `vaciarDatosDePrueba` + `planVaciado` puro con test): TRUNCATE … CASCADE vaciaba tambien `equipment` (FK `cash_movement_id` → caja), el catalogo `repuestos` (FK al equipo) y `tarifario_servicio` (FK al cliente) aunque el texto decia que se conservaban. Ahora `CATALOGOS_PRESERVADOS` suelta esas FK, trunca, deja `cash_movement_id` en NULL / borra solo las tarifas de CLIENTES (las de socios quedan) y recrea las FK identicas. Se agregaron a la lista `notificaciones`, `purchases`, `purchase_items`, `tunnel_reservations`, `gas_consumption_reports`; se quito `selection_services` (la borro la mig 20260727); los tuneles vuelven a DISPONIBLE. Probado sobre una COPIA de la base (pg_dump → `bascula_erp_wipetest`, borrada al final): 255 FK identicas, catalogos intactos. El usuario confirmo (2026-10-02) que las cifras manuales de septiembre (HIPOTECA 8250, GANANCIA ENVEJECIDO 6570, GANANCIA DE SELECTADO 5000) eran de ensayo: `resultado_mensual_manual` ahora SI se vacia (los rubros `costo_rubros` se conservan).
- 📊 Parametros contables (tarjeta nueva en Operacion, admin, por accionista activo, `components/ParametrosContables.tsx`): capital social, resultados acumulados, fecha de inicio contable (boton «dia siguiente al corte de Saldos iniciales») y precio de referencia por QQ → GET/PUT `/finance/settings` (ya existian, no tenian pantalla; alimentan Balance y Estado de Resultados). Cuenta en «cambios sin guardar». Checklist «Empresa lista»: nuevo check `contabilidad` (Inicio contable de la Matriz) en grupo Contabilidad.
- 🧭 Ajustes dentro de otros modulos (Matriz): accesos a Campo → ⚙️ Configuracion (flota, operadores, tarifas, cuentas, categorias; entra directo via `localStorage bascula-erp:campo-seccion` que lee `CampoWorkspace`), Bascula «Contar tickets desde», Nomina → Bajada «Contar desde», Costos Operativos → Resultado mensual (rubros), Inventario → Repuestos, Estados Financieros → Activos fijos.
- Bug: con un SOCIO activo, «🏢 Datos del negocio» (Mi negocio) guardaba en la fila de la MATRIZ. `PUT /settings` ahora guarda en la fila del accionista activo (`resolveSettingsSocioId`); `sync_matriz` solo para la Matriz. El socio ya no ve nombre de Transporte, bloque Matriz ni «Actualizar tambien la Matriz». Prueba ROLLBACK `settings_socio_test.mjs`: OK.
- Tarifas por libra: columna «Venta por QQ $» (tarifa × 100 − $0.01), texto al dia, aviso si falta un producto de mostrador en el catalogo; `PATCH /products/:id/tarifa-libra` ahora `requireAdmin` (la UI ya era solo admin). Ticket de Venta Detalle imprime subtitulo/RUC/direccion/telefono y el pie de comprobante.
- Puesta en marcha en 10 pasos (+ «Catalogos de operacion», limpieza → saldos iniciales → parametros contables → respaldo y produccion). Indice del buscador con claves de lo nuevo. «Parametros de planta» apuntaba a la tarjeta inexistente «Tarifario de Cuadrilla» → enlace a 💲 Tarifas de pago.
- Sin UI aun (no se construyo): catalogo de productos y presentaciones (sembrados por migracion).

### Caja · «Venta Detalle» por Libra o por QQ (2026-10-02)
- `components/VentaDetalleCard.tsx` reemplaza el cotizador bidireccional: selector pill «Venta por Libra / Venta por QQ» (radiogroup; flechas, o L/Q dentro de Cantidad; el modo se recuerda por equipo en localStorage `bascula-erp:venta-detalle-modo`). Total $ es de SOLO LECTURA (tabIndex -1) y se recalcula con producto/cantidad/modo: `Total = Cantidad × PrecioAplicado`. Flujo sin mouse: Producto → Tab → Cantidad → Enter registra (candado contra doble Enter); al registrar se limpia y vuelve el foco a Producto.
- `ventaDetalle.ts` (puro): `precioAplicadoDetalle` = tarifa/lb en modo Libra; en modo QQ = round2(tarifa/lb × 100) − `DESCUENTO_QQ` (0.01, un centavo por quintal). `calcularVentaDetalle` devuelve libras, qq (5 dec), base, aplicado y total; `redondear` sin ruido binario. INTERPRETACION a confirmar con el usuario: el centavo se resta al QQ (45.00 → 44.99), NO a cada libra.
- Mutacion SIN CAMBIOS (`registrarVentaDetalle` en App): POST /inventory/adjustments (quantity = −QQ, OWNED, bodega de terminado; 409 si no hay stock → no toca caja) y luego POST /cash/movements (INCOME/VENTA, amount = total). Son DOS llamadas, no una transaccion atomica; si falla la caja tras descontar inventario se avisa y se limpia la tarjeta para que no se repita el descuento. Notas por libra con el formato de siempre; por QQ: `X QQ (Y lb) @ $P/QQ`. Ticket 80mm imprime QQ y $/QQ (campos opcionales `unidad/cantidad/precioUnitario`).
- Se corrigio de paso: el Select de producto/cliente era no controlado y no se limpiaba tras registrar; la tarifa sin configurar heredaba el precio del producto anterior.

### Ventas · Sesion de venta por socio + Nuevo Pedido 2/3·1/3 + Cola de Despachos GLOBAL (2026-10-02)
- Sin Tailwind en el proyecto: layout con CSS equivalente (`.pedidoLayout` 1 col → 3 col ≥1024px, `.pedidoLayout__main` span 2, `.orderSummarySidebar` sticky top 16px, `.pedidoBloqueado` opacity .5 + pointer-events none). Guardado intacto (sales_orders/sales_order_items).
- `components/SalesSessionSwitcher.tsx` en la cabecera de Ventas (reemplaza los chips de socio de la tarjeta Cliente, que se quitaron): `ventaSocioId` = socio que vende, SIN recargar ni cambiar el accionista activo del resto de la app. `cambiarSocioVenta`: conserva el cliente, vacia `saleLineItems` y la fila de captura y llama `cargarSesionVenta` (stock /inventory/stock, /orders para lo comprometido y /receivable para la salud de credito, con header del socio). `stockVenta`/`pedidosVenta`/`ventaCxc` alimentan respaldo, sobreventa y credito; si el socio ES el activo se usan `stock`/`salesOrders`/`accountsReceivable` (comportamiento de siempre). POST/PUT /orders y suggest-price van con `ventaOpts`. Bloqueado mientras se edita un pedido.
- `api.ts`: `apiGet/apiPost/apiPut/apiPatch/apiFetch` aceptan `opts.accionistaId` (header X-Accionista-Id por llamada; el backend valida acceso en `resolveAccionista`).
- OrderItemsGrid (captura en la 1ª fila; Enter en Precio = `agregarLineaYVolver`, foco al producto) y OrderSummarySidebar (total, cliente, socio que vende, fecha, nota, TOMAR PEDIDO). Bloqueados hasta tener cliente y socio.
- Cola de Despachos GLOBAL: `GET /orders/cola-global` (PENDING de todos los accionistas + `accionista_name/tipo` + `stock_dueno` {inventory_product_id: QQ propios del dueño}); `colaPendientes` (fallback: los del activo) alimenta la cola, el badge y el modal «ver saldos». Cada tarjeta muestra el dueño; preparar/despachar/editar/cancelar/guia van con `optsPedido(o)` (header = dueño); el cobro de contado usa la caja abierta del dueño (`/cash/registers/current` con su header). Sin acceso al dueño → «👁️ Solo lectura».

### Transporte y Cosechadora · Nomina de Operadores en MATRIZ (entrada masiva) (2026-10-02)
- `campo/NominaOperadores.tsx` (export default): tabla tipo Excel a todo el ancho. Filtros: Periodo de pago (quincena/semana actual o anterior, mes, personalizado) + «Incluir pendientes anteriores» (por defecto: no envia `from`, entran los partes sin pagar de antes), Departamento/Area (cosechadora/transporte/sin maquina), «Pagar desde». Columnas editables Sueldo Base/Dias (sugerido = produccion × tarifa), Horas Extras/Bonos, Vales/Descuentos (prellenado con los vales por rendir del operador), Nota; Total = Base + Extras − Descuentos (solo lectura). Estado `edits` por `clave` + fila `memo` (solo se repinta la tocada); Enter/↓/↑ mueven el foco. Check por fila (incluida si total > 0 o modificada con partes). Nota obligatoria si la base cambia o los partes no tienen tarifa. Boton «💾 Procesar Nomina en Lote». `TarifasOperadorCatalogo` sin cambios.
- Backend SIN cambios de esquema: `gruposNominaPendiente()` (reusada por el GET de siempre); `GET /campo/nomina-operadores/matriz` (grupos con partes + operadores activos sin partes con su maquina habitual de `campo_activos.operador`/tarifa; vales `PENDIENTE_RENDICION` asignados por nombre en el concepto con `valeEsDeOperador` — palabra completa, sin tildes, nunca «OTROS»); `POST /campo/nomina-operadores/lote` en UNA transaccion: por fila valida partes (no pagados, mismo operador/maquina), nota, vales cubiertos por el descuento; inserta `campo_nomina_pagos` (desglose en `motivo`), egreso `pago_nomina_operador`, marca partes pagados y vales LIQUIDADO (monto_rendido = monto, concepto «· Descontado en nomina de X»). `totalFilaNomina` y `valeEsDeOperador` en utils/campo.ts con pruebas. El `/liquidar` individual sigue existiendo. Prueba ROLLBACK `nomina_lote_test.mjs`: todo OK.

### Transporte y Cosechadora · «Nuevo egreso» inteligente por tipo de maquina (2026-10-02)
- `EgresoForm` (campo/CampoModule.tsx) reordenado: 1) Asignar a Maquina/Vehiculo (con icono y familia), 2) Fecha + Categoria, 3) «Horometro / Kilometraje actual (Opcional)» con DIESEL, GASOLINA o REPARACION_MANT y una maquina elegida (unidad por familia: cosechadora HORAS, vehiculos KM; editable), muestra la ultima lectura y avisa si la nueva es menor, 4) REPARACION_MANT → fieldset «Detalle de Intervencion» (Tipo Preventivo/Correctivo, «Repuesto / Trabajo Realizado» con BuscadorCombo priorizado por familia y «Usar…» texto libre, Descripcion adicional) en vez del Concepto, 5) «💳 Detalles de Pago» (monto, proveedor, contado/credito, cuenta, rendir cuentas).
- Familia (`familiaDe`): por `tipo` y palabras clave del nombre → cosechadora / pesado / liviano / general. Catalogo local: `REPUESTOS_AFINES` (⭐ primero) + grupos de `PIEZAS_MANT` de la familia (`FAMILIAS_GRUPO`) + trabajos generales + el resto. Se quito `ACCIONES_MANT` (sin uso).
- Payload: `/campo/movimientos` acepta `lectura` + `unidad_lectura` (KM|HORAS; exige maquina y egreso) y los guarda en `campo_movimientos` o, a credito, en `campo_cxp` (mig 20261066, columnas NULL). Reparacion → `/campo/mantenimientos` con tipo (PREVENTIVO+aceite/filtro → CAMBIO_ACEITE), componente, detalle, lectura, proveedor, observaciones. Nuevo `GET /campo/lecturas/ultima?activo_id=` (egresos no revertidos, creditos y mantenimientos no anulados). Prueba ROLLBACK `lectura_test.mjs` (scratchpad de la sesion): todo OK.

### Costos Operativos ↔ Caja: categorias sincronizadas sin recargar (2026-10-01)
- `ResultadoMensual` recibe `categoriasVersion` (= `cashCategories` de App): cada vez que App recarga las categorias (creadas/renombradas/ocultadas en Configuracion o Caja) el mapeo vuelve a pedir `/resultado-mensual/categorias-caja`. Tambien al abrir «+ Asignar» (Caja) y al volver a la ventana (focus/visibilitychange).
- Cualquier cambio del mapeo (asignar/quitar enlace, «Asignar a rubro» desde Sin clasificar, crear/editar/quitar rubro, switch «Aparece en Caja») llama `sincronizarCaja()` = recarga propia + `onCategoriasCaja` (App `reloadCashCategories`). Asignar/quitar y el switch son optimistas (la tarjeta cambia al instante; si el servidor falla, vuelve atras).
- Caja: «➕ Nuevo movimiento» recarga las categorias al abrirse, y Caja/Costos Operativos al volver a la ventana. Sin cambios de BD.

### Nomina → Cuadrilla · «CAMBIO DE SACO» con saco recuperado (2026-10-01)
- Formulario «Registrar carga/descarga»: si la actividad contiene «CAMBIO DE SACO» (`esActividadCambioSaco`) aparece el bloque «♻️ Sacos recuperados» bajo el N.º de sacos: «Marca del Saco Recuperado» (select de sacos MARCA/GENERICO de la Matriz, agrupado) y «Destino / Estado» (BODEGA «Guardar en Bodega (Segunda/Usados)» / DESCARTE «Descarte / Basura»). Cantidad = N.º de sacos. Al cambiar a otra actividad se limpian. Lista: «♻️ Flor 100 LB → bodega (usados)/descarte».
- Payload `marca_saco_recuperado` (id del tipo en sack_inventory) y `destino_saco`. `/cuadrilla/entries` POST/PUT/DELETE en transaccion: guarda `saco_recuperado_id`, `marca_saco_recuperado` (nombre), `destino_saco` (mig 20261065, NULL en historicos). BODEGA → ENTRADA a un tipo APARTE «<tipo> (Usado)» categoria USADO, misma marca/calidad/peso y SIN product_id (`sacoUsadoDe`/`registrarSacosRecuperados` en services/sacos.ts; `sacosCandidatos` busca por product_id → las ventas nunca lo usan), con `sack_movements.ref_cuadrilla`. Editar revierte y reaplica (sin reenviar campos se conservan); eliminar revierte (`revertirSacosRecuperados`). Otras actividades ignoran los campos.
- SacosModule: grupo «Usados (segunda)» (fila «Flor (usado)» por peso); Caja → Compra de sacos los agrupa aparte. Prueba ROLLBACK `cambio_saco_test.mjs`: todo OK.

### Caja · Compra de repuestos con destino/maquina/ubicacion + «MATERIALES CONSUMIBLES» (2026-10-01)
- «Equipo / Maquina» = SECCION del catalogo de mantenimiento (`maintenance_categories` kind SECTION, con su area); `maquina_id` = su id. Backend `services/maquinas.ts` (`resolverMaquina`, `etiquetaMaquina`); frontend `components/MaquinaBuscador.tsx` + `maquinasPlanta` (App).
- Compra de Repuestos (Matriz, sin fondo): sin Subcategoria (`CATEGORIAS_SIN_SUBCATEGORIA`); bloque «Destino del repuesto» (`repDestino` 📦 INVENTARIO por defecto / 🔧 USO), Equipo/Maquina (`movMaquinaId`, obligatorio con USO, opcional con bodega = compatibilidad por su area) y «Ubicacion en Bodega» (`repUbicacion`, solo bodega). Cada linea del carrito guarda `uso/maquina_id/ubicacion` al agregarse (una factura puede mezclar); resumen A bodega / Uso inmediato / Total. Se quito el select de Compatibilidad de la fila (la da la maquina).
  - `/repuestos/compra`: items y cuerpo aceptan `uso_inmediato`, `maquina_id`, `ubicacion_bodega` (la linea manda; el cuerpo es el valor por defecto). Bodega: ENTRADA como siempre + `repuestos.ubicacion` (mig 20261064) + compatibilidad = area. USO: NO toca stock ni crea repuestos nuevos en el catalogo; una `equipment_maintenance` tipo REPUESTO por maquina (parts_cost = subtotal) enlazada por `cash_movement_id` / `payable_id` (columnas nuevas). Un solo egreso REPUESTOS por el total (o CxP a credito). Anular el egreso / el credito → esas hojas quedan ANULADO.
  - Repuesto USO sin lista (egreso comun) con maquina → hoja de vida tipo REPUESTO via el egreso generico.
- MATERIALES_CONSUMIBLES (categoria creada por el usuario): Equipo/Maquina OBLIGATORIO debajo de «Rendir cuentas» (boton deshabilitado sin maquina; backend 400), sin Subcategoria/tecnico/tipo/mano de obra; Proveedor, Descripcion (placeholder «Compra de soldadura y pernos»), un Monto. `POST /cash/:id/movements` acepta `maquina_id`: crea `equipment_maintenance` tipo MATERIALES (parts_cost = monto, labor 0) y el egreso queda `reference_type='equipment_maintenance'` (+ area/maq_activo); a credito, enlazada al `payable_id`. Fondo: al liquidar, la hoja toma el gasto real como materiales.
- RepuestosModule: muestra 📍 ubicacion y la edita. Prueba ROLLBACK `destino_test.mjs`: todo OK.

### Configuracion → 📥 Saldos iniciales: arranque con datos reales al corte de fin de mes (2026-10-01)
- El usuario confirmo: los cortes son a FIN DE MES y quiere cargar a mano lo del mes anterior. Tarjeta en Configuracion → Operacion y Planta (solo admin, tambien para socios: carga al accionista ACTIVO) + paso 7 de «Puesta en marcha». Componente `web-admin/src/components/SaldosIniciales.tsx` (se monta solo con la tarjeta abierta, `saldosInicialesAbierto`).
- Backend `/saldos-iniciales` (`routes/modules/saldos-iniciales.ts`, `requireAdmin`). Corte = ultimo dia del mes y no futuro (`utils/corte-mes.ts`, 400 si no); filas fechadas al mediodia de Ecuador del corte (o de la «fecha de la deuda»). NO mueven caja. Registro/auditoria en `saldos_iniciales` (mig 20261063, + `lots.saldo_inicial`).
  - CxC (cliente/agricultor/socio) y CxP (proveedor/agricultor/socio): `reference_type 'saldo_inicial'`, `reference_id` = id del registro. Con SOCIO se crea la cara espejo en el otro accionista con `'saldo_inicial_socio'` (agregado a `PARES_POR_REFERENCIA`, a los `par`/`entre_socios` de /receivable y /cash/payables). Contraparte por id o nombre (se reutiliza si existe sin importar mayusculas; si no, se crea; proveedores via `resolverProveedor`).
  - Pago de CxP inicial: categoria `PAGO_SALDO_INICIAL` (no operativa en Resultado mensual) salvo agricultor (`PAGO_AGRICULTOR`) y socio (`PAGO_ENTRE_SOCIOS`). CxC inicial de cliente cuenta en «CxC por Ventas».
  - Inventario: producto/subproducto → `ADJUSTMENT` en su bodega. Cascara (seca) → LOTE propio `SI-ddmmaa-NNN` (COMPRA, WEIGHED, sin tickets) + ingreso `IN` con lot_id: `/lots/dry-in-storage` lo incluye (QQ del ingreso, «Saldo inicial») y Produccion lo pila (probado). Cascara humeda o sin liquidar → ticket manual de Bascula.
  - Anticipos: `farmer_advances` sin egreso de caja.
  - Anular (`POST /:id/anular {motivo}`): CxC/CxP (ambas caras) solo sin abonos; anticipo solo sin aplicar; inventario con contra-asiento `saldo_inicial_anulado` si el stock alcanza; cascara bloqueada si el lote ya entro a Produccion (lote → CANCELLED).
  - «Borrar datos de prueba» incluye `saldos_iniciales`. Pestaña «Lo demas» enlaza lo que ya existia: caja (Editar saldo inicial), sacos, repuestos, fomentos (saldo anterior), Transporte (servicios/CxP con fecha) y Bascula.
- Prueba ROLLBACK `saldos_test.mjs` (scratchpad): 49 verificaciones OK, datos reales intactos.

### Nomina → Pagos: desglose de la bajada + preparacion para datos reales (2026-10-01)
- Fila «Bajada de carro» solo con resumen (personas, desde/antiguedad/reg.) y «👁️ Ver desglose» (title con la lista; clic → modal `bajadaDesgloseAbierto` con persona, tickets, QQ, monto y total).
- «Borrar datos de prueba» (`/settings/reset-transactions`): ahora incluye `repuesto_movimientos` y pone `repuestos.stock = 0` (antes quedaba stock sin kardex). Revisado: el resto de transaccionales cae por TRUNCATE CASCADE; `resultado_mensual_manual` (sin FK) ahora SI se borra (confirmado 2026-10-02: eran de ensayo).
- Para arrancar con datos reales FALTA herramienta de saldos iniciales de CxC y CxP (solo nacen de flujos). Cascara = lotes de bascula. Pendiente definir con el usuario: fecha de corte, formato de sus datos, borrar prueba y pasar APP_MODE=production al final.

### Mantenimiento Planta: mano de obra + materiales (2026-10-01)
- Costos con dos campos: «Mano de Obra / Servicios $» (`maintenanceForm.amount`) y «Materiales / Consumibles $» (`mantMateriales`) + recuadro «TOTAL A DESCONTAR DE CAJA» (`mantTotalCaja`). Con «Rendir cuentas» hay un solo «Monto entregado» (al marcarlo los materiales se suman a el).
- Payload: `amount` = total (como siempre) + opcionales `labor_cost` / `parts_cost`. `/equipment/maintenance` los guarda en `equipment_maintenance.labor_cost/parts_cost` (400 si no suman `amount`) y la descripcion del egreso de Caja agrega «mano de obra $X + materiales $Y». Historial y CSV muestran el desglose. Sin desglose o con fondo todo queda como antes.

### Revision de alertas de sacos del Dashboard (2026-10-01)
- Calculo verificado con los pedidos reales (J0PA 10 QQ/25lb → 40 Flor 25 LB; 21Z0 15 QQ/10lb → 150 Flor 10 LB; RH3W pendiente 10 QQ/50lb → 20 Flor 100 LB; IPKO anulado sin movimientos). `/sacks/por-comprar` correcto.
- Arreglos: «↻ Actualizar» del Dashboard ahora recarga sacos y repuestos; la alerta de repuestos se carga al abrir el Dashboard (antes solo tras pasar por Caja); «Ver inventario de sacos» va a Inventario → Existencias y baja a `#inv-sacos` (`irASacos`), respetando permiso de Inventario; chips «saldo -N, vendidos sin stock» en vez de «hay -N»; texto «Caja → ➕ Nuevo movimiento → Compra de sacos»; `SacosSinMinimosAviso` cuando ningun saco activo tiene stock minimo.
- DATO PENDIENTE DEL USUARIO: la compra del 24-09 (3.100 sacos: 2.000 × 100 LB, 1.000 × 25 LB, 100 × 10 LB, $970) entro a sacos GENERICOS que el usuario desactivo el 29-09; las marcas (Flor…) estan en 0/-40/-150. No se toco: preguntar si esos sacos son de alguna marca para trasladar el stock.

### Transporte y Cosechadora · Caja: ingreso sin «Ligar a un servicio» (2026-10-01)
- `IngresoForm` (campo/CampoModule.tsx) ya no recibe `pendientes` ni muestra el selector; envia siempre `servicio_id: null` (ingreso suelto; el backend ya lo aceptaba). Los servicios se cobran desde Cuentas por Cobrar (AbonoForm sigue usando `pendientes`, que salen de `servicios` cargados para todo el modulo: no habia fetch propio del ingreso).
- Conceptos: nuevo grupo Transporte primero con «Flete externo / Fuera de báscula» (`CONCEPTO_INGRESO_PRINCIPAL`), preseleccionado y al que vuelve el formulario tras guardar.

### Caja · «Mantenimiento Planta» solo registra dinero (2026-10-01)
- Categoria MANTENIMIENTO_EQUIPO renombrada «Mantenimiento Planta» (migracion 20261062, solo `nombre`; `format.ts` igual). El formulario ya NO tiene «Sacar repuesto de bodega» (se quitaron `mantRepUsados`, `mantBodegaAbierto` y el resumen de bodega): Equipo y trabajo (buscador, detalle, tecnico, tipo) + Costos («Monto total $» obligatorio = pago al tecnico/taller, Nº factura, comprobante, rendir cuentas). Repuestos comprados → categoria Repuestos; bajas de bodega → Inventario → 🔧 Repuestos → «Usar». El backend sigue aceptando `repuestos_usados` (no se envia).
- Liquidar un fondo de Mantenimiento Planta ya no registra repuestos (modal solo gasto real/vuelto; `/liquidar` responde 400 si llegan). Solo los fondos de categoria Repuestos registran piezas al liquidar (entran a bodega).

### Caja · Compra para bodega con entrada de cantidad/precio (2026-09-30)
- Elegir o escribir un repuesto en el BuscadorCombo llena `repSel` y muestra en fila: Cantidad (min 1), Precio Unitario $, Subtotal $ (solo lectura), Compatibilidad y «➕ Agregar a la lista» (Enter en el precio tambien agrega). La lista (`repCart`) muestra Repuesto | Cantidad | Precio unitario | Subtotal | 🗑️ Eliminar (sin edicion en linea). `repCartTotal` alimenta el resumen y el campo «Monto $» del formulario (solo lectura con lista). Si hay un repuesto elegido sin agregar, «Registrar movimiento» avisa. Envio igual a `/repuestos/compra`.

### Liquidaciones: pestañas y flujo vertical (2026-09-30)
- `liqVista` ("nueva" | "realizadas"). `.liqLayout` (flex columna) con `nav.cajaSubNav.liqTabs`; cada pestaña es `.liqVista` con `hidden` (NO se desmonta: lo escrito se conserva al cambiar de pestaña). Nueva: formulario y «Materia prima por liquidar» uno debajo del otro a todo el ancho; Realizadas: solo el historial.
- CSS acotado a `.liqLayout`: lineas Ingreso/QQ/Precio con QQ y Precio de 110–170px; historial con la columna de acciones `minmax(200px, 1fr)` y botones que bajan de linea (antes se cortaban). Calculos y guardado sin cambios.

### Fondos a rendir cuentas con repuestos + ajustes de Caja (2026-09-30)
- MOMENTO 1 (entrega): con «Rendir cuentas» la categoria Repuestos oculta la lista (solo responsable, detalle y monto) y Mantenimiento oculta «Sacar repuesto de bodega» (monto = entregado). Estado sigue siendo `fondo_estado = 'POR_LIQUIDAR'` (no se renombro).
- MOMENTO 2: boton «💸 Liquidar / Registrar vuelto» abre modal (`liquidarFondo` con `repuestos[]`, `repAbierto`): repuestos comprados opcionales (BuscadorCombo; fondo de Mantenimiento → maquina por linea «Esta reparación» u otra; fondo de Repuestos → compatibilidad), gasto real (boton «= repuestos»), Nº factura; resumen: entregado / repuestos / gasto real / vuelto o faltante.
- Backend `/cash/movements/:id/liquidar` acepta `repuestos[]` opcional: fondo con reference equipment_maintenance → parts_cost/repuestos_comprados del principal + hijos (parent_id) por otra maquina (antes del ajuste de amount); otro fondo → `registrarCompraRepuestos(..., cashMovementIdExistente: orig.id)` (ENTRADAS enlazadas al fondo, sin nuevo egreso; anular el fondo las revierte). Valida repuestos ≤ gasto real.
- Caja → Repuestos: campo «Nº de factura» (`repFactura`, va en la descripcion «Factura …»). Mantenimiento: boton renombrado «➕ Sacar repuesto de bodega».

### Permisos Ver / Editar por sub-pestaña (2026-09-30)
- Sin cambio de esquema: nueva clave `RO:SUB:<Módulo>:<sub>` en `allowed_modules[]` = «Solo ver» esa sub-pestaña aunque haya `EDIT:<Módulo>`. Sin claves RO:SUB: todo queda como antes (datos viejos intactos).
- web-admin: `permisoSub(mods, mod, sub)` → `{can_view, can_edit}` y `aplicarPermisoSub(...)` (re-serializa el modulo: editar implica ver; ninguna visible → quita el modulo; ninguna editable → modulo solo Ver; todas visibles → sin claves SUB:). Matriz «Accionistas y permisos»: cada fila ↳ tiene 👁️ y ✏️ por accionista, deshabilitados si el modulo no tiene Ver; el ✏️ del modulo queda indeterminado si hay sub-pestañas en solo ver. Aviso «👁️ Solo lectura» bajo las sub-pestañas (Ventas, Seleccion, Nomina, Costos) con `avisoSoloLectura`.
- Backend `require-auth.ts`: `SUB_DE_ESCRITURA` (orders → nuevo/despachos/guias, guias-remision → guias, selection batches → nuevo/proceso, labor → secadora/pagos, admin-payroll → sueldo-admin) y `moduloPermiteEscritura` (test `auth/permisos-sub.test.ts`). 403 «Tu acceso a Ventas › despachos … SOLO LECTURA».

### Caja: flujos separados Mantenimiento / Repuestos (2026-09-30)
- MANTENIMIENTO_EQUIPO: tarjeta unica (equipo con buscador, detalle, tecnico, tipo) + «➕ Añadir repuesto de bodega» (BuscadorCombo SOLO con repuestos activos con stock, primero los compatibles con el area elegida) → `repuestos_usados` (estado `mantRepUsados`, cantidad editable, bloquea si supera el stock). «Monto total $» = lo que cobra el tecnico = `amount`. Resumen a la derecha (`.resumenBox`): mano de obra · repuestos de bodega · costo de la reparacion · «Sale de caja». Boton bloqueado si no hay monto ni repuestos (`mantPuedeGuardar`). Ya NO se envia `repuestos_comprados` (el backend lo sigue aceptando).
- REPUESTOS (compra para bodega): BuscadorCombo del catalogo + «➕ Crear «X» como repuesto nuevo»; lista limpia editable (cant, costo c/u, subtotal, ✕) con «Compatibilidad / etiqueta» por linea (Uso general / Para <area>). Monto = suma; resumen a la derecha. `repCart` ahora `{key, repuesto_id?, nuevo?, etiqueta, unidad, cant, cost, compat}`; se elimino `repLinea`.
- `repuestos.compatibilidad` (migracion 20261061): en COLS, POST/PATCH `/repuestos` y en cada item de `/repuestos/compra` (`compatibilidad`, opcional). Modulo Repuestos muestra la etiqueta y la edita. `components/BuscadorCombo.tsx` (combobox reutilizable) y `etiquetaCompat` (RepuestosModule).

### Mantenimiento de Caja minimalista (2026-09-30)
- TARJETA UNICA (`.mantCard` / `.mantSec` con separadores tenues; ya no se usan `.mantBloque`). Bloques: Equipo y trabajo · Repuestos y materiales (oculto: boton punteado «➕ Añadir repuestos o materiales…», `mantCompraSi` = desplegado, «Ocultar» si la lista esta vacia) · Costos (subtotal repuestos solo si hay lista, mano de obra, TOTAL, factura + foto, rendir cuentas).
- Buscador unico (`mantBuscar*`, `mantBuscarRef`): combobox propio sobre Área · Sección del catalogo de mantenimiento (sin tildes, todas las palabras; «Recientes» del historial). Elegir rellena `maintenanceForm.area/section` y pone tipo CORRECTIVO; se muestra como ficha con «Cambiar». «＋ Nueva área / sección» abre el modal de siempre. No hay `maquina_id`: la maquina es la seccion.
- Técnico/Taller: datalist + 3 chips con los ultimos usados (de `maintenanceHistory`, que se carga al elegir la categoria). Payload sin cambios.

### Mantenimiento de Caja: total automatico + repuestos por maquina (2026-09-30)
- Montos: a) «Subtotal repuestos comprados» (solo lectura, suma de la lista) · b) «Costo de mano de obra / servicios $» (`maintenanceForm.amount`, por defecto 0) · c) «TOTAL A DESCONTAR DE CAJA» = a + b (derivados `mantSubtotalRep/mantManoObra/mantTotalCaja` en el cuerpo del componente). El boton «💾 Registrar movimiento» se bloquea si el total es $0.00. Cada linea muestra «2 × $15 c/u = $30».
- Payload: `amount` = TOTAL de caja (incluye lo que va a bodega). Backend: monto del mantenimiento = amount − repuestos INVENTARIO (esos van como compra REPUESTOS aparte). Cada linea «🔧 se usa ya» puede llevar `area`/`section` («Máquina a la que aplica», select agrupado por area; vacio = la de esta reparacion).
- Lineas de OTRA maquina → registro hijo en `equipment_maintenance` (`parent_id`, migracion 20261060; tipo REPUESTO, amount = su parte). El principal queda con mano de obra + repuestos generales; la suma principal+hijos = egreso MANTENIMIENTO_EQUIPO (un solo egreso). `/liquidar` ajusta solo el principal (amount = gasto real − hijos).
- Anular el egreso del mantenimiento marca `status = 'ANULADO'` el principal y sus hijos; `/maintenance/all`, `/:id/maintenance` y su resumen excluyen ANULADO (historial.ts ya lo hacia). La migracion marca ANULADO los ya anulados en Caja.

### Mantenimiento de Caja: «🛒 Compra de repuestos» (usar ya / al inventario) (2026-09-30)
- En el formulario de Mantenimiento (Caja → categoria MANTENIMIENTO_EQUIPO) el campo «Máquina / Activo» se reemplazo por «🛒 Compra de repuestos» (No / Sí). Con Sí se abre una lista: cada repuesto es «🔧 Se usa ya en esta reparación» o «📦 Se guarda de repuesto (inventario)» (este ultimo solo Matriz; datalist del catalogo, nuevo si no existe).
- Se QUITO del formulario el bloque «Repuestos del inventario» (usar stock desde Caja). Usar stock = Inventario → 🔧 Repuestos → «Usar». El backend aun acepta `repuestos_usados` (compatibilidad).
- Bloque 2 «Monto y comprobante»: el input es la mano de obra; resumen mano de obra + usados ya = costo de la reparacion; + al inventario = total que sale de Caja. Payload: `amount` = mano de obra + usados ya (igual que antes: lo pagado por la reparacion) + nuevo `repuestos_comprados[{repuesto_id?, nombre, cantidad, costo_unitario, destino USO|INVENTARIO}]`.
- Backend `/equipment/maintenance`: USO → `parts_cost` (y `labor_cost` = amount − parts_cost), detalle en `equipment_maintenance.repuestos_comprados` (migracion 20261059), NO entran a bodega. INVENTARIO → `registrarCompraRepuestos` (extraida de `/repuestos/compra`, misma logica): egreso REPUESTOS aparte 'repuesto_compra' + ENTRADAS; anularlo en Caja revierte el stock. Solo inventario sin reparacion → 400 «usa la categoria Repuestos». `/liquidar` recalcula labor_cost. Historial/CSV muestran «🛒 Comprados».

### Anular en Caja un pago de Nomina lo reabre en Nomina (2026-09-30)
- `services/nomina-reabrir.ts` → `reabrirPagoNomina(client, m)`, llamado en POST `/cash/movements/:id/reverse` (devuelve `nomina_reabierta`, texto que sale en el aviso). Los pagos de nomina no guardan el id del egreso: se enlazan porque se marcan pagados en la MISMA transaccion (paid_at/applied_at = created_at del egreso, al microsegundo, misma caja). Comparar SIEMPRE en SQL (un Date de JS pierde microsegundos).
- worker_payments → PENDING (+ worker_advances aplicados en ese pago → PENDING). cuadrilla_entries (cuadrilla por persona y bajada de carro) → no pagadas; lo descontado de cuadrilla_advances (bruto − neto) vuelve a su saldo. admin_salary_payments → `anulado_at` (migracion 20261058; el sueldo vuelve a «por pagar» y sale del historial). worker_advances (anticipo) → CANCELLED; si ya estaba APPLIED se bloquea con 409 («anula primero ese pago»).

### Caja sin panel lateral + rubros «Aparece en Caja» (2026-09-30)
- Caja → «➕ Nuevo movimiento» ya no muestra «Movimientos de la sesión» al lado (el formulario usa todo el ancho); la tabla queda solo en «📋 Ver movimientos» (`cajaSubTab === "resumen"`).
- Costos Operativos → Mapeo de rubros: interruptor por rubro «Aparece en Caja / Oculto en Caja». PATCH `/resultado-mensual/rubros/:id/caja` `{ mostrar }` pone `cash_categories.activo` de las categorias PROPIAS del rubro (enlazadas + la de su mismo nombre si no es de otro rubro; nunca PAGO_MANO_OBRA ni no-operativas). Oculta = no sale en el select de Caja (filtra `c.activo`); lo registrado sigue contando en el reporte (el calculo no mira `activo`). Rubros solo de nomina muestran «Sale de Nómina · no aparece en Caja». `/categorias-caja` ahora devuelve tambien las ocultas (`activo`, `aplicable_a`); badge tachado «oculta en Caja».
- «Nuevo rubro» → Categoría de Caja: opcion «Ninguna · no aparece en Caja» (crear_categoria false). ResultadoMensual ahora recibe `onCategoriasCaja` (recarga las categorias de Caja).
- Nuevo tipo de pago de nomina `BAJADA_CARRO` («🚚 Bajada de carro» en «+ Asignar»): `tipoNomina` lo detecta por ref 'cuadrilla_entries' + descripcion «Pago bajada de carro…» (POST /cuadrilla/bajadas/pagar). Si ningun rubro lo tiene, cae en el rubro con CUADRILLA (como antes) o por claves. Migracion 20261057 lo enlaza al rubro que tenga CUADRILLA (hoy ninguno: el usuario quito Cuadrilla/Polvillo del rubro «Cuadrilla (bajada de camión)»). «Cuadrilla» se muestra como «Cuadrilla (por persona)». Categoria enlazada que no existe en Caja se ve tachada «· no existe en Caja».

### Repuestos de planta conectados con Caja y Mantenimiento (2026-09-30)
- Caja → Nuevo movimiento → categoria «Repuestos» (Matriz): lista opcional de repuestos (del catalogo o «➕ Nuevo repuesto…») con cantidad y costo; el Monto = total de la lista. Guarda via POST `/repuestos/compra` (lote): CONTADO = un egreso REPUESTOS (reference_type 'repuesto_compra', supplier_id) + ENTRADAS con cash_movement_id; CREDITO = `accounts_payable` gasto_credito (categoria REPUESTOS) + ENTRADAS con `payable_id` (migracion 20261056). Anular el egreso o el credito retira del stock (`reversarEntradaRepuestosDeCaja` / `...DeCredito`). Sin lista = egreso normal como antes.
- Mantenimiento de Caja (POST `/equipment/maintenance`): seccion «🔩 Repuestos usados del inventario» → `repuestos_usados`; salen del stock (SALIDA con maintenance_id, `consumirRepuestosEnMantenimiento`) y su valor va a `equipment_maintenance.repuestos_stock_valor` / `repuestos_detalle` (NO a amount: ya se pagaron al comprarlos). amount puede ser 0 si solo hubo repuestos (sin movimiento de caja). Anular el pago del mantenimiento en Caja devuelve los repuestos (`devolverRepuestosDeMantenimiento`).
- Repuestos → «Usar» ahora deja amount 0 y el valor en repuestos_stock_valor (antes se contaba doble en el historial). Repuestos → «➕ Compra»: Pagar con caja / A credito / Solo entrada (caja y credito usan `/compra`).
- Historial de Mantenimiento: «Pagado en caja» + «Repuestos del stock» + costo total (pantalla, CSV, impresion). Pestaña Mantenimiento de Caja muestra los repuestos por terminarse y un acceso al inventario.
- `resolverProveedor` se movio a `services/proveedores.ts` (lo usan cash.ts y repuestos.ts). `exigirMatriz` exportado de repuestos.ts.
- Formulario de Mantenimiento en Caja rediseñado en 3 bloques (clases `.mantForm/.mantBloque/.mantCarrito` en styles.css): 1 Datos de la reparacion · 2 Repuestos del inventario (buscador que autoelige si queda uno, «➕ Usar» deshabilitado y aviso rojo «Cantidad supera el stock disponible (Máx: N)» si excede; una fila por repuesto con cantidad, «Queda en bodega» y «🗑️ Eliminar»; cantidad vuelve a 1) · 3 Monto y comprobante (ayuda 💡, foto, «Rendir cuentas»). Mismo payload (`repuestos_usados`).
- Bug corregido: «Rendir cuentas» se mostraba en Mantenimiento pero se ignoraba. Ahora `/equipment/maintenance` acepta `es_fondo` + `responsable` (egreso POR_LIQUIDAR) y al registrar el vuelto (`/liquidar`) el `equipment_maintenance.amount` queda con el gasto real.

### Egresos con proveedor y Contado / A credito (todas las cajas) (2026-09-29)
- Caja principal (Matriz y cada socio): egresos normales llevan «🏪 Proveedor» (datalist del catalogo `suppliers`; si se escribe uno nuevo el servidor lo crea, `resolverProveedor`) y modalidad «💵 Contado» (default) / «💳 A credito». Mantenimiento, sacos, pagos enlazados (agricultor/pilado/fomento) siguen con su flujo; activo fijo y fondos solo contado.
- A CREDITO NO es cash_movement (ningun saldo/cierre/reporte cambia): crea `accounts_payable` reference_type 'gasto_credito' con supplier_id, categoria, subcategoria, origen_cash_register_id (migracion 20261054). GET `/cash/registers/:id/creditos` los lista en la tabla de la sesion (badge «💳 A Credito / CxP», «$0.00 en caja»); POST `/cash/creditos/:id/anular` (admin, sin abonos). Al pagar en Por Pagar el egreso entra con la CATEGORIA original + proveedor (pay y pay-group). Por Pagar muestra al proveedor como acreedor.
- `cash_movements.supplier_id` (contado); historicos sin proveedor = contado. Excel de cierre: columnas Proveedor/Pago + seccion «Egresos a credito»; la impresion del cierre igual.
- Transporte y Cosechadora (migracion 20261055): `campo_movimientos.proveedor`; a credito crea `campo_cxp` (origen 'EGRESO_CREDITO', categoria_id, activo_id, vence) sin movimiento; el abono hereda categoria/maquina/proveedor. Reparacion (mantenimiento de flota) y anticipos solo contado.

### Repuestos de la planta (2026-09-29)
- Inventario → pestanas «📦 Existencias» / «🔧 Repuestos de planta» (solo con la Matriz activa). `components/RepuestosModule.tsx` + `RepuestosAlertaDashboard` en el Dashboard (en o bajo el minimo; agotados).
- Tablas `repuestos` (stock, stock_minimo, costo_unitario ultimo, equipment_id, activo) y `repuesto_movimientos` (ENTRADA/SALIDA/AJUSTE con signo, stock_resultante, cash_movement_id, maintenance_id). Migracion 20261053. Router `/repuestos` (solo Matriz, 403 a socios; permiso de escritura Inventario o Caja).
- Compra: opcional pagada con la caja abierta → egreso categoria REPUESTOS (reference_type 'repuesto_compra'); al ANULAR ese egreso en Caja, `reversarEntradaRepuestosDeCaja` retira lo que entro. Uso: no deja salir mas que el stock; con maquina crea `equipment_maintenance` tipo REPUESTO (costo = cantidad × costo) en su hoja de vida. Ajuste = conteo fisico.
- Insumos (tabla `insumos`) NO se toco: es de fomentos/agricultores.

### Caja: vuelto de fondos en una sola linea + anulaciones limpias + redondeo (2026-09-29)
- «💸 Registrar Vuelto» SOLO en fondos a rendir cuentas (es_fondo, POR_LIQUIDAR, no anulado ni contra-asiento); reemplaza el «⚙️ Liquidar». Se quito el boton que convertia cualquier egreso en fondo (el endpoint `/convertir-fondo` sigue, sin uso en la UI).
- POST `/cash/movements/:id/liquidar`: si el fondo es de la MISMA caja abierta y gasto real > 0 → UPDATE en linea: amount = gasto real, `monto_entregado` = entregado (columna nueva, migracion 20261052), LIQUIDADO, descripcion «X · Gasto real: $219.00 (Entregado: $220.00 | Vuelto devuelto a caja: $1.00)». Fondo de una sesion anterior (caja cerrada) o gasto real 0 (CHECK amount > 0) → ajuste aparte como antes (reference_type 'fondo_liquidacion'). Rechaza fondos anulados.
- `/reverse`: anular un fondo anula tambien sus ajustes vigentes (contra-asientos); anular solo el ajuste devuelve el fondo a POR_LIQUIDAR (limpia la descripcion). La migracion 20261052 reparo el fondo DIESEL 219.99 que quedo LIQUIDADO con su vuelto anulado.
- Montos: zod `.transform(round2)` al crear movimientos; frontend round2 al enviar; `main.tsx` suelta (blur) un input number al girar la rueda del mouse (causa del 220 → 219.99).
- Probado con BEGIN…ROLLBACK (10 casos: vuelto, faltante, gasto 0, doble liquidacion, anular fondo/ajuste, redondeo).

### Toda la app adaptable a celular / tablet / PC (2026-09-29)
- Bloque final de `styles.css` («TODA LA APP SE ADAPTA AL EQUIPO»): reglas por tamano sobre las grillas y filas con estilo en linea (`[style*="grid-template-columns"]`, `[style*="display: flex"]`) dentro de `.content` y `.modalOverlay`. Celular ≤600: grillas explicitas a 1 columna (menos auto-fit/fill y `.tableHead/.tableRow`), filas que bajan de linea, campos 16px/40px (sin zoom), botones ≥38px, modales casi a pantalla completa, subtabs deslizables. Tablet ≤1024: grillas de 4+ columnas a 2, hijos de grilla con min-width 0. ≤860: tablas fuera de un contenedor con scroll se deslizan de lado. `.rm-main/.rm-side` apilados ≤1180. `.cajaSubNav` con max-width 100% (Nomina se salia 6px incluso en PC).
- Verificado con barrido de todos los modulos + subpestanas (Matriz y Transporte) a 390, 768, 1024 y 1280 px: sin desborde horizontal. En PC >1024 no cambia nada mas.
- Si una pantalla nueva usa una grilla en linea que NO debe colapsar en celular, darle clase `tableRow` o usar auto-fit.

### Ventas: sacos no traban, compartir pedido, sin duplicados (2026-09-29)
- Faltar sacos nunca bloqueo (la regla ya lo permitia), pero el aviso rojo parecia un error: ahora es ambar y dice que se puede tomar igual. Dashboard (Matriz): `SacosPorComprarAlerta` con GET `/sacks/por-comprar` (`sacosPorComprar` en services/sacos.ts: plan de sacos de pedidos PENDING sin preparar vs stock + los negativos; `planSacosPedido` extraido de `descontarSacosPedido`, mismo calculo). La alerta vieja de minimos excluye los que ya salen ahi.
- Compartir pedido con el cliente: `components/PedidoCompartir.tsx` (WhatsApp con el telefono del cliente 09.. → 593.., imagen con html2canvas, copiar texto; TOTAL A PAGAR). Se abre solo al tomar el pedido y con «📤 Compartir con el cliente» en cada pedido de la Cola de Despachos.
- «Tomar pedido» bloqueado mientras guarda (ref + estado): hubo 2 pedidos identicos PED-...IPKO / RH3W creados a 0,1 s (doble toque). No se tocaron; decidir si anular uno.

### Bascula: «Contar tickets desde» (2026-09-29)
- Hay ~280 tickets de la app de bascula (junio-agosto, antes del ERP) que salian como «Pendientes». Fecha de corte en Bascula → Tickets (solo ADMINISTRADOR): los anteriores dejan de contar como pendientes (lista Pendientes y contador «Pendientes» del panel de sincronizacion); en «Todos» siguen visibles, atenuados, con chip «Anterior al corte». Es solo un filtro de vista: no toca tickets.
- Tabla `bascula_config` (id=1, desde DATE; migracion 20261051, default NULL = se cuentan todos, sin cambio). Helper `services/bascula-corte.ts` (`fechaTicketSql`, `leerCorteBascula`; misma fecha del ticket que la bajada de carro). Endpoints GET/PUT `/tickets/corte` (PUT requireAdmin; `desde:null` quita el corte). `/tickets` devuelve `antes_del_corte`; `/api/bascula/status` respeta el corte.
- Independiente del «Contar tickets desde» de la Bajada de carro (`bajada_carro_config`).

### Vista de celular (vendedora en el telefono) (2026-09-29)
- ≤860px: el menu lateral es un cajon (☰ en la barra superior, ✕ / fondo para cerrar, se cierra solo al elegir modulo); tambien en el shell de Transporte (CampoModule). Barra superior compacta (sin fecha ni pastilla API). Ventas → Nuevo pedido en una columna (`pedidoSplit`, `pedidoGrid`, `pedidoBuscaCliente`), pestanas de Ventas con scroll horizontal, tablas con scroll dentro de su tarjeta. En PC no cambia nada (botones ocultos por CSS).
- `index.html`: `translate="no"` + `meta google notranslate`: Chrome del celular traducia la app al ingles (y la traduccion automatica puede romper React).

### Se retiro el modulo «Servicio de Secado» del menu (2026-09-29)
- Pedido del usuario: innecesario porque el cobro del Solo secado (autoCobrarSecadoServicio al finalizar el secado) y del servicio completo/pilado (al finalizar en Produccion) ya van solos a Cuentas por Cobrar (verificado: los 2 lotes SECADO tienen su CxC).
- Quitado de navGroups (Finanzas) y de la lista de permisos. El codigo de la pestana (clave "Servicio Pilado") queda sin enlazar; si se vuelve a necesitar basta con devolverlo a navGroups.
- Lo unico propio del modulo, el informe del servicio de pilado (QQ, tarifa, desglose por presentacion, producto entregado), ahora se abre desde Por Cobrar → detalle del deudor → «📄 Ver informe del servicio» (`piladoReportModal`, `CuentaDetalleModal.onVerInforme`, `DetalleRow.informeId`).

### Cambio rapido de accionista / Transporte (2026-09-29)
- Menu lateral: el select de operacion paso a botones directos (🏭 Matriz, 🚜 Transporte y Cosechadora, 🤝 socios), activo resaltado; tambien dentro de CampoWorkspace (prop operationSelector). Logica unica `opcionesOperacion` / `valorOperacionActual` / `irAOperacion` (junto a switchAccionista).
- Atajos Alt+1…Alt+9 en el orden de los botones (se ignora Ctrl+Alt = AltGr).
- Al cambiar de accionista se vuelve al mismo modulo (`bascula-erp:tab-pending`); si no es visible para el nuevo, el guardia de visibleTabs manda al Dashboard.

### Reportes: revision y correcciones (2026-09-29)
- «Gastos» (informe y KPI del Resumen) leia la tabla `expenses` (vacia, ya no se usa): ahora sale de `cash_movements` EXPENSE vigentes, con categoria de Caja, detalle, socio y separacion operativos / no operativos (`CATEGORIAS_NO_OPERATIVAS` de resultado-mensual). KPI renombrado «Gastos operativos».
- Resumen: sumas de caja y desglose excluyen anulados y contra-asientos (`MOV_VIGENTE`), antes una anulacion inflaba ingresos y egresos; CxC/CxP excluyen CANCELLED.
- Informes INDIVIDUALES por accionista (pedido del usuario): `accionistaDelInforme` usa SOLO el accionista activo (header validado por resolveAccionista); ignora ?accionista=all/otro id; 400 si no hay. Sin selector «Socio»: la barra muestra «👤 Accionista» y al cambiarlo en el menu lateral se recarga el informe. Combustible y Servicios solo con la Matriz activa (403 en backend). El titulo impreso lleva el accionista.
- Produccion: columnas con unidades (cascara kg y QQ, pilado QQ, subproductos QQ, rendimiento %, tipo propio/servicio, socio, estado Finalizado/En proceso/Anulado) + totales. Antes «Entrada» (kg) vs «Salida» (QQ) sin decirlo.

### Nomina > 🚚 Bajada de carro (2026-09-29)
- Cada ticket de bascula (modo principal, sin espera, QQ>0, fecha >= `bajada_carro_config.desde`) paga QQ x tarifa de la actividad de cuadrilla «BAJADA DE CARRO» ($0.10, editable en Configuracion > Actividades y tarifas) a quien bajo el carro: `raw_payload.bajadaX` o `mobile_synced_tickets.bajada_manual` ('__NO__' = no se paga).
- Se guarda como `cuadrilla_entries` origen 'BASCULA' (uq por referencia_id = ticket). `sincronizarBajadas` (cuadrilla.ts) crea/actualiza/borra SOLO lo no pagado; se llama en GET /cuadrilla/bajadas, POST /bajadas/sync (refreshNomina) y al asignar. En Nomina > Pagos sale como UNA sola fila «🚚 Bajada de carro» (GET /cuadrilla/bajadas/pendiente) y se paga todo junto con POST /cuadrilla/bajadas/pagar (un egreso PAGO_MANO_OBRA ref 'cuadrilla_entries' → rubro Cuadrilla); recibo desglosado por trabajador (`imprimirReciboBajada`, se abre al pagar; reimpresion GET /bajadas/recibo?paid_at). Las entradas BASCULA se EXCLUYEN de /cuadrilla/summary, /pay-worker y /worker-receipt (no se mezclan con la cuadrilla por persona). Lo no pagado se arrastra solo.
- Semana de pago sabado→viernes (`inicioSemana`). Pestana: navegacion por semana, KPIs, tickets con input de trabajador (datalist), 🚫 no se paga, totales por trabajador y arrastre. `desde` inicial 2026-09-26 (admin lo cambia en la pestana). Migracion 20261050.

### Accesos directos «⚙️ … en Configuracion» en toda la app (2026-09-29)
- Helpers en App.tsx (junto a `irAAjuste`): `irAConfig(tarjeta)` (subpestana de CONFIG_INDICE + abre y desplaza a la tarjeta), `puedeIrAConfig(tarjeta)` (Configuracion visible y `tarjetaVisibleSocio` si el activo es socio), `cfgLink(tarjeta, texto)` (boton-texto discreto `.vdTarifaLink`). `buscarTarjeta` compara titulos sin mayusculas/acentos y cae al emoji inicial (arregla el salto a «🏦 Cuentas bancarias», que antes no abria).
- Lugares: Secadoras (precio combustible x2, tarifas del tendal), Bascula (humedad base de la merma), Inventario y Caja>Sacos (catalogo de sacos; SacosTablero/SacosAlertaDashboard con prop opcional `onConfig`), Dashboard (ajustar minimos), Gana (tarifario de pilado), Venta Detalle (tarifa por libra x2), Servicio de Secado (tarifa global), Seleccion (tarifas de procesos), Nomina (tarifas de pago en la barra, actividades de cuadrilla, personal administrativo), Caja (categorias de caja, categorias de mantenimiento), Ventas (numeracion de guias). Textos que decian «Configuracion → Tarifas» para el combustible corregidos (esta en Operacion y Planta).

### Caja Principal: rediseno "dashboard financiero" (2026-09-29)
- Solo JSX/CSS (clases `cj-*` al final de styles.css; el proyecto NO usa Tailwind). Sin cambios de estado/handlers/endpoints; unico estado nuevo de UI: `cajaMenu` (menu abierto) con cierre al clic fuera.
- Encabezado oscuro -> 4 tarjetas KPI (Saldo actual destacado, Ingresos, Egresos, Saldos iniciales con efectivo/banco). Fila de 8 pestanas -> toolbar: «➕ Nuevo movimiento», «⚡ Acciones rapidas» (Venta Detalle, Fomentos, Anticipos, Sacos, Mantenimiento, mismo filtro socio/matriz), «📋 Ver movimientos» y «⚙️ Opciones» (Editar saldo inicial, ¿Cuando se hizo?, Excel, PDF, Cerrar caja). Migas «← Movimientos / seccion».
- Con «Nuevo movimiento»: grid 12 col (formulario 5 · movimientos de la sesion 7, sticky); <1100px una columna. Inputs con focus ring azul.

### Secadoras: tunel con varias partidas en UN formulario + confirmacion y compartir costo (2026-09-29)
- Editor del motor: si el tunel tiene >1 partida en proceso (p. ej. propio COMPRA + servicio SECADO_PILADO, que `groupDryingEntries` separa en reportes distintos), se muestra UN formulario: cada partida con su badge, lotes, tipo de arroz (`rice_type__<id>`) y empaque de botada (`botada_empaque__<id>`/`botada_sacos__<id>`); datos comunes una vez. `guardarTunelAgrupado` hace PUT por partida y un solo `/drying/tunnel-finalize` (el backend ya cierra todos los reportes hermanos del tunel). Con 1 partida no cambia nada.
- Modal de combustible: «Confirmar y Finalizar Secado» valida (`validarFinalizarSecado`) y pide confirmacion (`fuelConfirmOpen`) antes de `confirmarFinalizarSecado`.
- Al cerrar el motor, `cerrarCombustibleMotor` devuelve el reparto del backend y se abre la tarjeta «Combustible por QQ» (gas/diesel por QQ, detalle por tunel/lote) con «📲 Compartir por WhatsApp» (`compartirCostoSecado`: share → portapapeles → descarga).

### Revision completa + sync de bascula con tickets renumerados (2026-09-28)
- Barrido: tsc/tests OK; 142 GET x 3 socios sin errores; 21 modulos en navegador (CEYRO/ROVINSON/STALYN) sin errores de consola; ~35 chequeos de integridad de datos OK (stock, cascara por lote, CxC/CxP y espejos, caja, ventas/pedidos, secado, cuadrilla, sacos).
- Bug: al borrar un ticket en la app y renumerar, el registro que nacio como #280 queda como #279 con el id estable de "#280"; el ticket NUEVO #280 chocaba en la PK y `importBasculaTickets` lo omitia en cada sync (#280 y #296). Arreglo: si el id estable esta ocupado por otro ticket (otra llave negocio/modo/numero), se usa `stableUuid(key#n)`. La identidad sigue siendo (negocio, modo, numero).

### Reportes > Servicios (solo Matriz) + impresion limpia del Resultado mensual (2026-09-28)
- `GET /reports/servicios?mes=YYYY-MM` (403 si el socio activo no es MATRIZ): servicios FINALIZADOS por lote, fechados al finalizar (SECADO: todos sus secados COMPLETED -> max dry_end_at; SECADO_PILADO/PILADO: processing_batches.finished_at). Socio = lote de otro accionista (COMPRA: completo si tuvo secado, si no solo pilado); externo = maquila. Arroz propio de la Matriz excluido. `totales[tipo] = {total, socios, externos}` con lotes/tickets/kg/qq/qq_pilado (pilado_services).
- App.tsx: ReportKind `servicios` (boton "🚜 Servicios" visible solo con la Matriz activa; con otro socio vuelve a Resumen), filtro solo por Mes (sin Socio ni Desde/Hasta), tarjetas-pestana Servicio completo / Solo secado / Solo pilado con split socios/externos y dos tablas (socios / clientes externos); Imprimir/Excel via `getReportExport` de la pestana elegida. SUB_TABS Reportes incluye `servicios` (permisos).
- ResultadoMensual `imprimir`: ya no clona la pantalla; arma HTML A4 propio (rubros con alerta roja, total, resultado y neto, ingresos, financieros, cascara comprada y por servicio).

### Configuracion: tarifas con hasta 3 decimales (2026-09-28)
- Casillas de tarifas (Configuracion, tarifa de secado y de seleccion) pasan a `step="0.001"`; helper `fmtTarifa` (App.tsx) muestra minimo 2 y hasta 3 decimales (actividades de cuadrilla, tarifario de servicio).
- Migracion 20261049: `app_settings.tarifa_pilado_qq` y `matriz_packaging_rates.precio_saco_*` a NUMERIC(x,4) (las demas tarifas ya eran de 4 decimales). Sueldo base sigue con 2.

### Resultado mensual: cascara recibida por servicio + Imprimir (2026-09-28)
- `calcularResultadoMensual` devuelve `recepcion` (aditivo): ingresos de bascula del mes (`weighing_tickets` no anulados, fecha Ecuador) por `operation_type`: Servicio completo (SECADO_PILADO), Solo secado (SECADO), Solo pilado (PILADO) y Compra; tickets, QQ, kg y totales. Informativo: la base del costo real sigue siendo la cascara liquidada.
- `ResultadoMensual.tsx`: tarjeta "🚜 Cascara recibida por servicio" en la columna lateral y boton "🖨️ Imprimir" (abre ventana con los estilos de la app y solo el reporte; oculta botones/formularios; A4).

### Secado: aviso al mezclar 0.11 y CORRIENTE + correccion ticket #298 (2026-09-28)
- Error humano en la app de bascula: #298 (CUCHO) salio CORRIENTE/cal. 230 siendo 0.11/225. El ERP copia el tipo y la calificacion del ticket.
- `confirmarMezclaTipos` (App.tsx, junto a `seleccionDe`): al guardar secadoras (batch), tunel individual o tendal, si el grupo junta 0.11 y CORRIENTE pide confirmar listando los tickets del tipo minoritario. Solo frontend; el backend sigue permitiendo la mezcla.
- Migracion 20261048 (puntual, con guardas e idempotente): #298 a 0.11 cal. 225 -> 24.053 QQ en ingreso, ticket, cascara (IN -> CASCARA-011), grupo de secado, total del tunel, labores de cuadrilla NO pagadas y foto del informe TUNEL (tambien refresca nombres de agricultor corregidos por 20261047). Lote 00004-28-09-26 queda 124.273 QQ todo 0.11.

### Produccion: Finalizar Lote con grupo de secado mixto 0.11 + CORRIENTE (2026-09-28)
- Bug: al abrir el proceso desde secadora, cada ingreso del grupo tomaba el producto del PRIMER movimiento IN del lote (todos comparten lot_id), asi que un ingreso CORRIENTE se descontaba como CASCARA-011 y el freno `assertStockNoNegativo` bloqueaba ("requiere 29.82, hay 6.29").
- Arreglo (`processing.ts` POST /): el producto/bodega se busca por el movimiento IN del propio ingreso (`reference_type='weighing_tickets' AND reference_id = weighing_ticket_id`); si no existe, cae a la busqueda anterior por lote. No habia lotes ya procesados con saldo residual.

### Bascula: ticket editado conserva el agricultor viejo (2026-09-28)
- Causa: `importBasculaTickets` hacia `farmer_id = COALESCE(viejo, nuevo)`; si en la app de bascula cambiaban el CLIENTE de un ticket ya sincronizado (edicion o renumeracion), se actualizaba `farmer_name` pero quedaba el agricultor anterior -> el ingreso/Secado salia con otro nombre (ej. #295 CUCHO como DON FORTA).
- Arreglo: si cambia el nombre (trim/lower), se re-homologa `farmer_id`/`accionista_id` con el nombre nuevo (o queda Sin vincular); si no cambia, se respeta el vinculo manual.
- Lista de tickets (Recepcion) devuelve `farmer_vinculado` y muestra "→ agricultor ERP" cuando no coincide con el nombre de bascula.
- Migracion 20261047 re-vincula los ya afectados no liquidados (tambien ingreso y `drying_tunnel_report_lots.farmer_name`): #281, #293, #295, #299. #294 "DON FORTA-SERVICIO P" (vinculo manual) no se toca.

### Resultado mensual: rediseno ejecutivo (2026-09-28)

- Solo maquetacion/UX en `web-admin/src/components/ResultadoMensual.tsx` + clases `rm-*` al final de `styles.css` (el proyecto NO usa Tailwind; se replicaron sus colores slate/blue/purple/red, rounded-xl, shadow-sm). Estado, endpoints y funciones de guardado/edicion/enlaces sin cambios de logica.
- Pestanas: "📊 Reporte de costos vs estimado" (grid 12 col: principal 8 = costos + resultado; lateral 4 = cascara, ingresos, gastos financieros; 1 columna < 1024px) y "⚙️ Mapeo y configuracion de rubros" (solo admin): tarjeta por rubro con badges azules (Caja) y morados (Nomina), boton "+ Asignar" con menu desplegable, Editar/Quitar y "＋ Nuevo rubro" colapsable. Costo real en rojo suave (#fef2f2/#dc2626) solo si supera el estimado.
- El costo estimado se edita con "✏️ Editar" (se quito el input suelto de la tabla del reporte).

### Resultado mensual: rubros enlazados a categorias de Caja y nomina por tipo (2026-09-28)

- Problemas reportados: "Pago semana polvillo" caia en Sueldos (la clave "sueldos" atrapaba el nombre de la categoria "Nómina planta / Sueldos"); editar rubros/claves no cambiaba Caja; "claves" confuso.
- Migracion `20261046_rubros_categoria_nomina.sql`: `costo_rubros.categorias` (codigos de Caja) y `costo_rubros.nomina` (SUELDO_ADMIN, CUADRILLA, PILADOR, ESTIBADOR, SECADOR, POLVILLO). Enlaces por defecto; POLVILLO va con Cuadrilla (pedido del usuario). Quita "sueldos" de las claves de Sueldos. Ajuste de datos: el usuario habia desactivado "Cocinera" y creado "Cocinera / Limpieza" -> se le enlaza COCINERA, se renombra la categoria en Caja y hereda el estimado 0.07 si tenia 0.
- `clasificarMovimiento` (services/resultado-mensual.ts): nomina (PAGO_MANO_OBRA) por `tipoNomina` (reference_type o rol en la descripcion; sueldo cuyo cargo nombra otro rubro va a ese rubro) -> categoria enlazada -> respaldo por claves. Tests con casos reales de septiembre.
- API: `GET /resultado-mensual/categorias-caja`, `POST /rubros` (crea su categoria EGRESO/MATRIZ con el mismo nombre si no se elige una; sin duplicar), `PATCH /rubros/:id` (categorias/nomina exclusivas por rubro; renombrar sincroniza la categoria si es solo suya y no protegida), `POST /rubros/:id/asignar` (categoria o tipo de nomina o clave).
- UI: "⚙️ Configurar rubros" con chips "Categoría de Caja" y "Pagos de nómina" (listas), nuevo rubro con "crear su categoria en Caja"; cada rubro muestra su enlace. Cada fila tiene "✏️ Editar" (nombre + costo estimado, Guardar/Cancelar, Enter/Escape; el nombre renombra su categoria de Caja) junto a "Quitar"; fuera de edicion el nombre es texto fijo. Caja recarga categorias (`onCategoriasCaja`). `cashCategoryAllowsSubcategory` ahora muestra Subcategoria en todo EGRESO salvo los de flujo propio.
- Verificado en BEGIN...ROLLBACK con los egresos reales de septiembre: todo clasificado (Sueldos 200, Cuadrilla 240.58, Pilador/Estibador 21.60, Secada 50, Cocinera/Limpieza 70...).

### Categorias de Caja = rubros del Resultado mensual (2026-09-28)

- Migracion `20261045_categorias_caja_costos.sql`: renombra (solo `nombre`, el `codigo` no cambia y solo si seguia el nombre original) PAGO_MANO_OBRA -> "Nómina planta / Sueldos", GASTO_OPERATIVO -> "Obra civil / Gastos generales" (conserva "Gastos generales": `cashCategoryAllowsSubcategory` lo busca por nombre), MANTENIMIENTO_EQUIPO -> "Mantenimiento piladora / selector", SERVICIOS_BASICOS -> "Servicios básicos", COMPRA_SACOS -> "Compra de sacos / saquillos" (conserva "saco" para `esCategoriaSacos`). Crea 11 EGRESO/MATRIZ sin duplicar por codigo ni nombre: GAS, DIESEL, CUADRILLA_BAJADA, REPUESTOS, GUARDIANIA, COCINERA, GASTOS_ADMINISTRATIVOS, ALIMENTACION, VEHICULO_GERENCIA, GASOLINA_MONTACARGA, CUADRILLA_GUAYAQUIL. Agrega claves a costo_rubros (codigos + "guardia").
- Sueldos, Pilador/Estibador y Secada NO tienen categoria nueva: se pagan por Nomina (PAGO_MANO_OBRA) y el reporte los separa por origen/descripcion ("Sueldo Cocinera X" -> Cocinera por la clave mas especifica).
- Frontend: `CATEGORIAS_RUBRO_COSTO` habilita Subcategoria en las 11 nuevas.
- Verificado en BEGIN...ROLLBACK: idempotente, sin nombres repetidos, 15/15 categorias caen en su rubro.

### Resultado mensual de CEYRO (hoja "COSTO <MES>") (2026-09-28)

- Nueva vista Costos Operativos -> "📊 Resultado mensual" (solo Matriz; subpestana `resultado` en SUB_TABS). No cambia el Consolidado Mensual existente.
- Backend: `services/resultado-mensual.ts` (`calcularResultadoMensual`, `clasificarEgreso`, `normalizar`, tests) y `routes/modules/resultado-mensual.ts` montado en `/resultado-mensual` (GET reporte ?year&month&qq; CRUD `/rubros`; `POST /rubros/:id/claves`; `POST/DELETE /manual`). Migracion `20261044_resultado_mensual.sql`: `costo_rubros` (17 rubros de la hoja con costo estimado, total $4.27/QQ, y claves) y `resultado_mensual_manual` (INGRESO / FINANCIERO por periodo YYYY-MM).
  - Base = QQ de liquidaciones no anuladas del mes de TODAS las operaciones (CEYRO+ROVINSON+STALYN); override manual `qq`.
  - Costos = egresos de las cajas de la Matriz del mes (sin anulados), clasificados por NIVELES: subcategoria > descripcion/maquina/area > reference_type (admin_salary_payments, cuadrilla_entries, worker_payments) > categoria; en cada nivel gana la clave mas larga como palabra completa. Excluidos (no operativos): `CATEGORIAS_NO_OPERATIVAS` (pago agricultor, fomentos, activo fijo, pagos entre socios/servicios, etc.). Sin clasificar se asigna desde el reporte (agrega la subcategoria como clave).
  - Costo real = gasto / QQ; alerta (rojo #FFCCCC) si > estimado.
  - Ingresos adicionales auto: bascula (CxC retencion_matriz + ingresos Caja "bascula"), tamo (ingresos Caja "tamo"), pilado_services por cliente (terceros y cada socio), matriz_service_charges por socio, CxC secado_service y sacos_servicio, interes de fomentos cerrados en el mes por operacion (misma formula de Fomentos) + manuales. La ganancia Gana por operacion la calcula el frontend con `ganaCalc` sobre `/processing-batches/history` de cada accionista (header X-Accionista-Id), solo lotes propios con precio de venta.
  - Neto = ingresos adicionales (+Gana) - costos - gastos financieros; tarjeta roja #CC0000 si < 0.
- Verificado en BEGIN...ROLLBACK con la base real (cascara 217.13 QQ, clasificacion, alerta, excluidos, ingresos, neto).

### Caja: activo fijo desde la compra + pestana renombrada (2026-09-28)

- Caja: la pestana "💳 Movimiento" (formulario) se llama ahora "➕ Nuevo movimiento" para no confundirse con "📋 Movimientos" (lista). Se actualizaron los textos que la mencionaban.
- Activo fijo desde Caja: SOLO con la categoria `COMPRA_ACTIVO_FIJO` ("Compra de activo fijo", AMBOS) aparece el bloque "🏭 Datos del activo fijo" (nombre + tipo). Sin casilla en otros egresos (pedido del usuario 2026-09-28). La vida util NO se escribe: la asigna el backend por tipo con `vidaUtilPorTipo` (`services/activos.ts`, tabla SRI: edificio 20, vehiculo 5, computo 3, resto 10). El backend rechaza `activo_fijo` si la categoria no es COMPRA_ACTIVO_FIJO. `POST /cash/:id/movements` acepta `activo_fijo` y crea `equipment` (accionista de la caja, costo = monto, fecha = hoy Guayaquil, depreciable) enlazado por `equipment.cash_movement_id` (migracion `20261043_activo_fijo_desde_caja.sql`). Anular ese egreso retira el activo (lo borra; si tiene mantenimientos queda FUERA_SERVICIO, costo 0, no depreciable).
- Verificado en BEGIN...ROLLBACK (alta, aparece en Activos fijos, retiro al anular) y el buscador «¿Cuando se hizo?» probado en el navegador con sesion.

### Buscador «¿Cuando se hizo?» (Matriz y Transporte, independientes) (2026-09-28)

- Pedido del usuario: responder rapido "¿que dia se arreglo/cambio/compro X?". Todo eso se registra en Caja (egresos con subcategoria, maquina y area) y en mantenimientos.
- API solo lectura `backend/src/routes/modules/historial.ts` (montada en `/historial`, exige contexto MATRIZ): `GET /historial/buscar?ambito=matriz|transporte&q=&desde=&hasta=` y `GET /historial/sugerencias?ambito=`. `buscarHistorial` exportada para pruebas.
  - matriz: egresos de las cajas de la Matriz (sin anulados/contra-asientos; sin los que nacieron de `equipment_maintenance`, que salen como MANTENIMIENTO) + `equipment_maintenance` no anulados.
  - transporte: `campo_mantenimientos` no anulados + egresos de `campo_movimientos` (sin transferencias par_id, reversiones, apertura de caja ni los ya ligados a un mantenimiento).
  - Busqueda por palabras (todas deben aparecer), sin distinguir mayusculas ni tildes, en descripcion/subcategoria/maquina/area/proveedor/factura/categoria.
- UI `web-admin/src/components/BuscadorHistorial.tsx`: tarjeta "Ultima vez" (fecha, hace N dias, que, maquina, proveedor, monto, veces registradas) + boton "Copiar respuesta" (para WhatsApp) + historial + chips de maquinas/rubros frecuentes. Matriz: Caja -> "🔎 ¿Cuando se hizo?" (solo Matriz). Transporte: menu propio -> "🔎 ¿Cuando se hizo?".
- Verificado en BEGIN...ROLLBACK con la base real (Matriz no ve Transporte y viceversa, sin duplicar mantenimiento y su egreso, filtros de fecha, sin tildes).

### Personal administrativo se gestiona en Configuracion (2026-09-27)

- Configuracion -> Operacion y Planta / "🏢 Mi negocio" (socios) -> "💼 Personal administrativo": agregar, editar y dar de baja empleados de oficina del accionista ACTIVO (Matriz o socio). Reutiliza `submitAdminStaff`, `editAdminStaff`, `removeAdminStaff` y `/admin-payroll/staff` (sin cambios de API). Visible tambien para socios (`tarjetaVisibleSocio`).
- Nomina -> Sueldo Administrativo queda como consulta (lista + historial) con boton "Agregar / editar empleados en Configuracion"; el pago sigue en Nomina -> 💵 Pagos.

### Mis cuentas bancarias: alta directa por socio (2026-09-27)

- Configuracion ya no exige crear una apertura tipo BANCO desde Caja: el administrador puede usar `+ Agregar cuenta bancaria` dentro de `Mis cuentas bancarias`, indicando nombre, banco/tipo y numero.
- La ficha se registra cerrada y con saldo cero, por lo que NO abre una jornada, NO altera saldos y NO bloquea la caja operativa abierta del socio.
- La lista vacia ahora se calcula para el socio activo (antes podia quedar una tabla vacia si otro socio tenia cuentas). Los usuarios no administradores cargan sus cuentas desde el endpoint filtrado, en vez de fallar silenciosamente contra la ruta global de administracion.
- Se bloquean numeros de cuenta duplicados dentro del mismo socio. Verificado: builds backend/frontend, 83/83 pruebas y alta transaccional con ROLLBACK (la cantidad de cajas abiertas no cambio).

### Configuracion por accionista: el socio solo ve lo que usa (2026-09-27)

- Con un SOCIO activo, Configuracion muestra solo: "🏢 Mi negocio" (Datos del negocio, ya independiente por socio en app_settings.socio_id), "🛒 Tarifas por libra", "🏦 Mis cuentas bancarias" (filtradas a su accionista_id) y "Mis sacos" si envejece. Ocultos para socios: Estado del sistema, Nomina/mano de obra y cuadrilla (los socios solo tienen sueldo administrativo), Parametros de planta, combustible, categorias de caja y mantenimiento, puesta en marcha, zona de peligro, respaldos, tarifas de planta/servicios/empaque/procesos, accionistas, secuenciales y usuarios. Se administran desde CEYRO.
- Implementacion solo visual en App.tsx: `esSocioActivoCfg`, `SUBTABS_SOCIO`, `tarjetaVisibleSocio` (tambien filtra el buscador de ajustes) y efecto que regresa a "operacion" si el socio estaba en otra subpestana. Sin cambios de API ni de datos.

### Sacos propios por socio (STALYN / envejecido) + Seleccion con Tula y productos por proceso (2026-09-27)

- `sack_inventory.accionista_id` (migracion `20261042_sacos_propios_socio.sql`): NULL = catalogo de la MATRIZ (todo lo existente; lo usan ventas y produccion, ahora filtrado con `accionista_id IS NULL` en `services/sacos.ts`). Filas con accionista = catalogo PROPIO del socio (categoria `PROPIO`, `marca` = nombre del saco).
- Quien maneja sacos: Matriz y el socio con `modulo_envejecido_habilitado` (STALYN). ROVINSON no (no ve la seccion; la API responde 403 al escribir).
- API `/sacks`: GET por defecto = Matriz (sin cambios para ventas/produccion); `?propio=1` = catalogo del accionista activo (tambien `/sacks/movements/recent?propio=1`). Escrituras (POST/PATCH/DELETE, movimientos, ajuste, precio, compras) validan que los sacos sean del accionista activo (`ambitoSacos` + `assertSacosDelAmbito`). La compra desde el movimiento de Caja (`registrarEntradaSacosDesdeCaja`) valida lo mismo.
- UI: `manejaSacosPropios` / `sacosDelActivo` en App.tsx. STALYN ve: Configuracion -> Operacion y Planta -> "Catalogo de sacos · Mis sacos (envejecido)" (`SacosCatalogoConfig modo="PROPIO"`), Caja -> subpestana Sacos + categoria Compra de sacos, Inventario y alerta de Dashboard con SUS sacos.
- Seleccion: productos por proceso (SELECCION: 0.11, Corriente, Arrocillo 3/4, Arrocillo fino; ENVEJECIDO: entra solo 0.11, regresa Arroz Envejecido + arrocillos/rechazo; lotes antiguos conservan sus productos). Empaque por salida: Tula por defecto; Saco 100/25/10 (informativo, el saco de la Matriz se descuenta al VENDER); en ENVEJECIDO de STALYN, sus sacos propios -> se descuentan al recibir (`selection_batch_outputs.empaque/sack_id`, `sack_movements.ref_selection`).
- Ventas: el Arroz Envejecido (ARROZ-ENVEJECIDO) NO descuenta sacos de la Matriz (ya va empacado en los sacos propios). Arrocillo y demas: saco de la Matriz al vender (sin cambios).
- Verificado en BEGIN...ROLLBACK con la base real (catalogos separados, ventas no toman sacos del socio, envejecido no descuenta doble, ROVINSON sin acceso).

### Recarga automatica tras un despliegue (2026-09-27)

- Problema: con la pestana abierta de una version anterior, abrir un modulo bajo demanda (Transporte y Cosechadora, Reportes de solo lectura, Finanzas) pedia un archivo `assets/*.js` que ya no existe y la pantalla quedaba en blanco.
- `web-admin/src/recargaVersion.ts`: `importarConRecarga` envuelve los `React.lazy` de `App.tsx`; si el import falla por version vieja recarga UNA vez (marca en sessionStorage, ventana 30 s, sin bucles). `main.tsx` escucha `vite:preloadError` con la misma regla.

### Cuentas espejo completas + notificaciones + diseno tabla en CxC/CxP (2026-09-27)

- `services/cuentas-vinculadas.ts`: `buscarCuentaHermana` unico (puentes pilado/traspaso/maquila/sacos + pares por `reference_type`+`reference_id` para `fomento_cruce` y `retencion_matriz`, que antes NO se espejaban). `espejarAbonoEnContraparte` ademas crea notificacion al otro accionista ("X registro tu pago" / "X te pago"). `bajarPayableHermanaSinCaja` (cruce con producto) usa el mismo buscador y avisa.
- Bug corregido: `POST /cash/payables/pay-group` no espejaba; ahora espeja cada cuenta abonada.
- Transporte y Cosechadora: cada cargo de flete/cosecha propia de una liquidacion crea la Por Pagar espejo del socio (`accounts_payable.reference_type='campo_servicio'`, reference_id = campo_servicios.id, SIN liquidation_id). Migracion `20261041_notificaciones_espejo_cuentas.sql`: tabla `notificaciones`, trigger `trg_campo_movimientos_espejo_cxp` (saldo Por Pagar = saldo pendiente del servicio; cobro nuevo en Transporte -> EGRESO en caja abierta del socio salvo cuenta CRUCE PILADORA + aviso), trigger `trg_campo_servicios_borrar_cxp` (anular servicio borra la Por Pagar) y backfill de las 4 existentes. Pagar esa Por Pagar desde el ERP registra el cobro en la CAJA de Transporte (`espejarPagoATransporte`, exige caja de Transporte abierta; marca `bascula.origen_pago='erp'` para no duplicar el egreso). Transporte no toca `cash_movements` en ningun otro lado.
- Listas: `/receivable` y `/cash/payables` devuelven `entre_socios` y el nombre de la contraparte (Transporte y Cosechadora / socio del fomento).
- API `GET /notificaciones`, `POST /notificaciones/:id/leer`, `POST /notificaciones/leer-todas` (accionista activo). UI: `web-admin/src/components/Notificaciones.tsx` (campanita en la barra superior, sondeo cada 60 s).
- UI Por Cobrar / Por Pagar: tabla estilo Transporte (Deudor/Acreedor, Movimientos, Debe, Haber/Pagado, Saldo, Acciones) + recuadros TOTAL/VENCIDO; filtros, detalle, abonar, imprimir y Cruzar sin cambios de logica.
- Verificado en BEGIN...ROLLBACK con la base real (backfill, cobro en Transporte baja la Por Pagar + egreso + aviso, pago desde ERP sin egreso doble, fomento y retencion espejados con aviso, anular servicio borra la Por Pagar).

### Cargo por empaque al socio: por bulto, no por QQ (2026-09-27)

- Bug corregido en `services/cargo-empaque.ts`: multiplicaba la tarifa por los QQ del pedido. Ahora `calcularCargoEmpaque` usa bultos = round(QQ x 100 / peso) por linea (igual que la Guia), agrupados por tramo: <=10 LB -> tarifa 10, <=25 -> 25, <=50 -> 50; >50 LB no se cobra. Pesos personalizados ("24 LB", sin presentation_id) usan su tramo (`pesoLineaEmpaque`, `tramoEmpaque`).
- No habia cargos historicos (`matriz_packaging_charges` vacia): nada que recalcular.
- Verificado: tests `cargo-empaque.test.ts` + BEGIN...ROLLBACK (ROVINSON 10 QQ en 10 LB + 22 QQ en 24 LB = 100 x $0.20 + 92 x $0.22 = $40.24, CxC/CxP en espejo; la Matriz no se cobra).

### Sacos: el cliente elige el saco del sobrante (2026-09-27)

- Nueva columna `sales_order_items.sobrante_saco_lb` (migracion `20261040_sobrante_saco_pedido.sql`; NULL = automatico). `orderItemSchema` la acepta en POST/PUT de pedidos y el listado la devuelve.
- `planDeSacos(qq, peso, tamanos, sobranteSacoLb?)`: si el cliente eligio un saco de la marca para el sobrante, se usan `ceil(sobrante / ese peso)` sacos; si ese saco ya no existe, vuelve a automatico. 6 QQ en 98 LB: auto 6x100 + 1x25; elige 10 LB -> 6x100 + 2x10; elige 100 -> 7x100.
- Ventas: al armar la linea, si hay sobrante aparece "Saco para el sobrante (N lb)" con Automatico o cada saco de la marca; el carrito muestra "Sobrante en saco de X LB". Editar pedido conserva la eleccion.
- Verificado en BEGIN...ROLLBACK con la base real + tests (sacos.test.ts 14).

### Sacos: empaque automatico (sin saco de 50 LB, pesos personalizados) (2026-09-27)

- La planta NO tiene sacos de 50 LB. Migracion `20261038_sacos_sin_50lb.sql` borra los sacos de marca de 50 LB sin stock ni movimientos (o los desactiva si tuvieran historial). La presentacion de venta `50lb` se conserva.
- Regla `planDeSacos(qq, pesoPresentacion, tamanos)` (backend `services/sacos.ts` y espejo en `web-admin/src/components/SacosModule.tsx`): cada bulto va en el saco MAS PEQUENO registrado de la marca donde cabe; el sobrante, en el mas pequeno que lo contiene. 10 QQ en 50 LB -> 20 x 100 LB; 100 QQ en 98 LB -> 102 x 100 LB + 1 x 10 LB. Sin reglas fijas por peso: si algun dia se registra un saco de 50 LB, se usa solo.
- `descontarSacosPedido` usa `sacosCandidatos` (marca -> todos sus sacos; subproducto -> saco especial 1 por bulto; arroz sin marca -> genericos). `resolverSaco` se elimino.
- Ventas: opcion "Otro peso (lb)" en Presentacion; la linea se guarda sin `presentation_id` y con nombre `"98 LB"` (Guia: bultos = QQ x 100 / 98). El aviso de la linea muestra "Sacos a usar: 102 x Flor 100 LB + 1 x Flor 10 LB". El cargo de empaque al socio (10/25/50 por presentation_id) no aplica a pesos personalizados.
- Verificado en BEGIN...ROLLBACK con la base real + 10 tests de `planDeSacos`/`sacosParaQq` (74 tests backend OK).

### Partes Diarios: cobro automatico visible y Servicios simplificado (2026-09-27)

- Se retiro `Servicios` del menu de Transporte y Cosechadora; el backend y los registros historicos se conservan para compatibilidad y para Cuentas por Cobrar.
- `Historial de partes` calcula el estado desde la liquidacion real: un parte de cosechadora enlazado en `liquidation_harvest_details`, o un flete de Bascula descontado en su liquidacion, aparece como `Cobrada en liquidacion`.
- El historial muestra el numero de liquidacion y el socio operativo que tomo el cobro; el filtro `Cobro generado` incluye estos casos automaticos.
- Un parte tomado por una liquidacion activa ya no puede cobrarse manualmente, editarse ni anularse; primero se debe anular la liquidacion. Esto evita dobles cobros.
- Los partes que ya tienen un servicio manual tampoco vuelven a sugerirse como cosechadora en una liquidacion.
- Validacion sobre datos reales, solo lectura: el parte de JUNIOR JIMENEZ / COS.10 queda reconocido como cobrado por `LIQ-20260924192804-UHWQ` de CEYRO.
- Sin migracion. Builds backend/frontend y 67/67 pruebas correctos.

### Inventario de sacos por marca y peso (2026-09-27)

- REGLA NUEVA: los sacos se descuentan al VENDER, en `PATCH /orders/:id/prepare` (Confirmar Preparacion), por marca (`sales_order_items.product_id`) + peso de la presentacion; `sacos = round(QQ x 100 / peso)`, minimo 1. Revertir preparacion o anular el pedido los devuelve (`restaurarInventarioPreparacion` -> `restaurarSacosPedido`). Idempotente por neto de `sack_movements.ref_order`.
- Si falta stock NO bloquea: queda negativo y el toast/Dashboard avisan. Marca sin saco propio (p. ej. Lira Verde) NO cae al generico: se avisa `sin_saco`. Arroz sin marca (FINISHED_GOOD) usa el generico `Saco N LB`; subproductos usan Saco Negro/Usado (`tipoSacoEspecial`).
- Produccion y Seleccion YA NO descuentan sacos. Produccion conserva `sacasArrozBlanco` solo para el pago del estibador. Excepcion: Servicio de Pilada (maquila) con `sacos_servicio[]` -> descuenta y crea CxC `reference_type='sacos_servicio'` (reference_id = processing_batch) por sacos x `precio_venta_cliente`.
- Servicio central: `backend/src/services/sacos.ts` (+ test). Migracion `20261037_sacos_por_marca.sql`: columnas `categoria/marca/calidad/peso_lb/product_id/stock_minimo/precio_venta_cliente/activo` en `sack_inventory`, `ref_order` en `sack_movements`, producto Extra con presentaciones y catalogo Flor/Oso/Extra/Lira Azul (0.11) + Conejo (Corriente) x 100/50/25/10 LB en stock 0. Los tipos antiguos quedan como GENERICO/SUBPRODUCTO con su stock.
- API catalogo (solo contexto Matriz): `POST /sacks` (marca + pesos; crea producto/presentaciones si la marca es nueva), `PATCH /sacks/:id` (minimo, precios, calidad, activo; el stock NO se edita aqui), `DELETE /sacks/:id` (borra si no tiene movimientos y stock 0; si no, desactiva).
- UI: `web-admin/src/components/SacosModule.tsx` (tablero marca x peso en Inventario y Caja, catalogo en Configuracion -> Operacion y Planta -> Catalogo de sacos, alerta en Dashboard si stock <= minimo). Ventas muestra los sacos de la marca/peso al armar la linea; Produccion de servicio tiene "Sacos de la planta para el cliente". `getInventoryProductForBrand` incluye Extra y marcas nuevas por su `calidad`.
- Verificado en BEGIN...ROLLBACK con la base real (15 comprobaciones): migracion idempotente, descuento/restauracion/idempotencia, negativo sin bloqueo, genérico solo para arroz sin marca, servicio $ correcto, kardex = stock.
- Pendiente del usuario: cargar stock real de sacos (compra en Caja), fijar minimos y precios al cliente en el Catalogo.

### Mantenimiento unificado, sin doble digitacion (2026-09-27)

- Se retiro del menu de Transporte/Cosechadora la nueva opcion duplicada de Mantenimiento.
- El usuario registra una sola vez desde `Transporte y Cosechadora > Caja > Egreso`, categoria `REPARACION_MANT`.
- Ese mismo guardado crea el egreso en Caja de Campo y alimenta automaticamente el historial oficial existente en `Caja principal > Mantenimiento`, sin crear un segundo movimiento contable.
- Los registros de Campo ya existentes se migran al historial oficial con el area `TRANSPORTE Y COSECHADORA`; el enlace unico impide duplicarlos.
- Reversar el egreso tambien marca como anulado el registro del historial oficial.
- Migracion aplicada: `20261036_unificar_mantenimiento_campo.sql`. Builds, 64/64 tests, migraciones y preflight correctos.

### Caja sin sobregiro y reversion auditada (2026-09-26)

- CAJA fisica ya no permite egresos superiores al saldo disponible. El control se ejecuta dentro de transacciones y cubre egresos manuales, mantenimiento, nomina, CxP, reembolsos de vales y transferencias.
- BANCO y OTROS no se bloquearon para evitar romper conciliaciones externas que aun no hayan sido cargadas en el ERP.
- El Libro permite reversar movimientos manuales y mantenimientos con motivo obligatorio. Nunca borra el original: crea el asiento opuesto, marca el original como reversado y conserva usuario/fecha para auditoria.
- Movimientos ligados a servicios, nomina, CxP, vales, transferencias, apertura/cierre y `CRUCE PILADORA` no se reversan desde el Libro; deben corregirse desde su modulo de origen.
- Reversar un mantenimiento tambien lo marca anulado en la hoja de vida. Los reportes por maquina incluyen mantenimiento y netean sus reversiones.
- Migracion aplicada: `20261035_campo_reversiones_y_saldo_caja.sql`. Verificacion: backend 64/64 tests, builds backend/frontend, preflight y health correctos; UI comprobada sin modificar datos reales.

### Hoja de vida y Caja de Transporte/Cosechadora (2026-09-26, unificada el 2026-09-27)

- La tabla tecnica interna conserva por maquina fecha, tipo de trabajo, pieza/sistema, detalle, horometro o kilometraje, proxima fecha/lectura, taller, factura, costo y observaciones; ya no se presenta como una seccion separada.
- Los mantenimientos con costo crean atomicamente el egreso de Caja y la ficha tecnica; los controles sin costo tambien pueden registrarse. `CRUCE PILADORA` no se acepta como cuenta de pago.
- Los egresos existentes con categoria `REPARACION_MANT` y maquina asignada se recuperan automaticamente como historial basico, sin duplicarlos.
- En el formulario de Egreso, la categoria `REPARACION_MANT` exige una maquina y alimenta la hoja de vida; no se puede confundir con un anticipo por rendir.
- Caja y Reportes muestran `DISPONIBLE` excluyendo `CRUCE PILADORA`, que sigue visible como cuenta interna pero ya no infla el efectivo utilizable.
- Migracion aplicada: `20261034_campo_mantenimiento_flota.sql`. Verificacion: backend 64/64 tests, builds backend/frontend, preflight y health correctos; UI revisada sin insertar datos de prueba.

### Transporte y Cosechadora: integridad operativa y contable (2026-09-26)

- Los Partes Diarios ahora derivan el servicio desde la maquina: una cosechadora genera `cosecha`; camion, vehiculo, transporte u otro generan `flete`. La UI usa textos dinamicos y sugiere el operador habitual de la maquina.
- La liquidacion de Nomina ya no confia en totales enviados por el navegador: bloquea los partes, valida operador/maquina, recalcula base y tarifa en backend y evita pagos simultaneos duplicados.
- Pagar Nomina registra tambien el egreso en CAJA/BANCO/OTROS; `CRUCE PILADORA` no se ofrece ni se acepta como cuenta de pago. CAJA exige una sesion abierta.
- Integracion Bascula→Campo protegida con `origen_uid` unico basado en el UUID del ingreso ERP; los reintentos concurrentes ya no pueden crear dos partes del mismo ingreso.
- El Libro muestra saldo corrido por cuenta aun al consultar `Todas`. El cierre de Caja genera un movimiento tecnico que reinicia el saldo contable de la jornada y evita duplicar el efectivo al abrir la siguiente.
- Se hicieron visibles las secciones existentes `Vales por Rendir` y `Reportes` en el menu de la operacion.
- Migracion aplicada: `20261033_campo_integridad_operativa.sql`. Verificacion: backend 64/64 tests, builds backend/frontend y preflight correctos.

### Auditoria integral y mapa de la aplicacion (2026-09-26)

- Nuevo mapa tecnico/funcional en `docs/MAPA_APLICACION.md`: arquitectura, modulos, flujos interconectados, seguridad, controles, estado verificado y deuda tecnica priorizada.
- Caja: consultas, cierre, exportacion y operaciones sobre movimientos ahora comprueban que la caja pertenezca al accionista activo. La apertura usa un candado transaccional por socio y rechaza cajas abiertas duplicadas, incluso con doble clic o dos equipos.
- Liquidaciones: editar/desbloquear/aplicar anticipos/anular/eliminar quedaron estrictamente filtrados por accionista activo. `apply-advances` bloquea liquidacion y CxP por separado para evitar locks invalidos sobre un `LEFT JOIN`.
- Permisos: se cubrieron prefijos que no estaban en el mapa de escrituras (`guias-remision`, `admin-payroll`, `productos` y `catalogs`).
- Frontend: se elimino la segunda llamada identica a `refreshNomina()` al entrar en Nomina.
- Preflight: nuevo control que falla si un socio tiene mas de una caja abierta.
- Verificacion: backend build y 61/61 tests; preflight y migraciones correctos; frontend build; lint 0 errores/166 warnings historicos; base real sin tickets duplicados ni stock negativo; health HTTP 200.

### Nomina de Secador solo de lunes a viernes (2026-09-25)

- Sabado y domingo se guardan y finalizan normalmente los secados, pero no generan guardiania ni pago por tunel para el rol `SECADOR`.
- La restriccion vive en backend y cubre los tres caminos: automatizacion de Secadoras, sugerencias detectadas y alta manual de dias del secador.
- Si una version anterior hubiera dejado un pago automatico pendiente de fin de semana, al reprocesar esa corrida se elimina; los pagos ya liquidados nunca se tocan.
- Revision de datos reales en solo lectura: no existen pagos historicos de Secador en sabado o domingo.
- Pruebas de calendario lunes-domingo agregadas; backend build correcto y 56/56 tests aprobados.

### Secador de turno semanal compartido por toda la planta (2026-09-25)

- La semana operativa y el periodo sugerido de Nomina empiezan el lunes.
- El nombre dejo de guardarse por separado para Motor 1 y Motor 2: ahora existe un unico secador de turno semanal compartido por los tres tuneles.
- Al guardar una corrida, todos sus tuneles reciben el mismo responsable. Al abrir el otro motor se reutiliza ese responsable, evitando nombres distintos por motor.
- El responsable se puede cambiar cualquier dia por enfermedad o reemplazo; las corridas siguientes usan el nuevo nombre y los secados ya finalizados conservan su responsable historico.
- Si la aplicacion permanece abierta del domingo al lunes, detecta la nueva semana en menos de un minuto y limpia el responsable anterior.
- Compatibilidad: si esta semana ya tenia un nombre almacenado por motor, se migra automaticamente al nuevo turno unico de planta.
- Verificacion: frontend build correcto y semana visible desde el lunes 2026-09-21.

### Secados guardados compactos (2026-09-25)

- Se reemplazo la cuadricula de diez minitarjetas por registro por una ficha operativa compacta de tres franjas: identidad/estado, datos principales y linea de tiempo.
- Conserva peso, responsable, secadora, variedad, lotes, agricultor, llenado, inicio, fin y duracion; las acciones Compartir/Corregir siguen intactas.
- Las fechas usan formato corto de 24 horas (`dd/mm/aaaa · HH:mm`) para reducir ruido visual.
- Responsive verificado: escritorio con tarjetas de baja altura y movil a dos columnas, sin overflow horizontal.
- Verificaciones: frontend build correcto; lint con 0 errores y 166 warnings historicos.

### Secador semanal, nomina visible y detalle de secados (2026-09-25)

- Diagnostico de solo lectura: el Tunel 3 real si genero pago pendiente para `MARGARO` por $15.00 (guardiania + 1 tunel); estaba oculto conceptualmente porque la subpestana `Secadora` habia sido retirada y solo aparecia mezclado en `Pagos`.
- Se restauro `Nomina > Secadora` como vista de revision por periodo. El pago sigue siendo automatico y se liquida unicamente desde `Pagos`.
- El responsable ya no se recuerda indefinidamente por tunel: se guarda por semana operativa y por motor. Una semana nueva inicia sin heredar el nombre anterior y exige confirmar el secador antes de crear la corrida.
- Los motores activos devuelven `operator_name`, para conservar el responsable correcto durante una corrida ya iniciada.
- `Secados guardados` muestra responsable, fecha de llenado, inicio, fin y duracion. Los finalizados incluyen `Corregir datos`; cambiar el responsable conserva el cierre y hace que la automatizacion reubique el pago pendiente.
- Verificacion visual sin escrituras: Tunel 3 mostro MARGARO, 24/09 20:11 a 25/09 07:12, 11.0 h; Nomina > Secadora mostro su pago pendiente de $15.00.
- Verificaciones: backend build + 48/48 tests y frontend build correctos.

### Servicio completo: herencia correcta al agregar a Secadoras (2026-09-25)

- Corregido el falso badge `PROPIO` que aparecia al pulsar `Agregar al lote`: el mapeo temporal de tickets ahora conserva `operation_type` e `is_maquila` tanto en tuneles como en Tendal.
- Produccion ya no muestra el checkbox deshabilitado `Es Servicio de Pilada (Maquila)`. En su lugar muestra un estado compacto de solo lectura (`Servicio completo` o `Lote propio`) detectado automaticamente desde Bascula.
- Al finalizar Produccion se envia directamente `millingEsServicio`, derivado del origen seleccionado, sin un estado React intermedio que pueda quedar atrasado.
- Dato real revisado solo en lectura: CUCHO tiene `operation_type = SECADO_PILADO` e `is_maquila = true`.
- Verificacion visual sin guardar datos: CUCHO se mostro `SERV. COMPLETO` antes y despues de agregarlo al lote. Frontend build correcto; lint 0 errores y 166 warnings historicos.

### Rediseno UX/UI de Produccion / Reporte de Pilado (2026-09-25)

- Cambio exclusivamente visual en `web-admin/src/App.tsx` y `styles.css`; no se modificaron estados, handlers, llamadas API ni funciones de guardado/finalizacion.
- Flujo dividido en cuatro pasos: origen de materia prima, personal de turno, rendimiento/subproductos y resumen/acciones.
- Origen usa control segmentado y conserva el indicador de maquila heredado/bloqueado; el reporte muestra `Pendiente de origen` u `Origen seleccionado`.
- Personal quedo en tres columnas; arroz pilado y subproductos estan separados en paneles; el total y su desglose se trasladaron a una tarjeta final con `Guardar Proceso` secundario y `Finalizar Lote` principal.
- CSS responsive nativo del proyecto (sin agregar Tailwind ni dependencias): escritorio a dos columnas y apilado en movil, sin desbordamiento horizontal.
- Revision visual solo de lectura con y sin origen seleccionado; no se guardo ni finalizo ningun lote real.
- Verificaciones: frontend build correcto, lint con 0 errores (166 warnings historicos), escritorio 1082 px y movil 433 px sin overflow horizontal.

### Produccion: "Es Servicio de Pilada (Maquila)" heredado de Bascula (2026-09-25)

- Regla unica `loteEsMaquila` (backend/src/utils/maquila.ts, con tests): `operation_type` != COMPRA -> maquila (SECADO_PILADO/PILADO/SECADO); sin tipo (legado) -> `is_maquila`.
- API: `GET /process-flow/drying/reports` devuelve `es_maquila` (del LOTE PRINCIPAL `d.lot_id`, el que se pila) y `es_maquila_mixto` (lotes del secado con tipos mezclados, solo aviso). `GET /lots/dry-in-storage` devuelve `es_maquila`.
- Cierre `cerrarProcesoProduccion`: si el lote tiene `operation_type`, `isMaquila` se DERIVA de el e ignora `body.is_maquila`/`ownership` (el operador ya no puede cambiar la naturaleza del lote). Lotes sin tipo conservan la regla anterior.
- Frontend Produccion: el checkbox se marca solo con `es_maquila` de la API, esta `disabled` y muestra "🔒 Heredado de Bascula"; aviso si `es_maquila_mixto`.
- Datos reales (solo lectura): COMPRA -> false, SECADO -> true; 0 lotes sin operation_type.
- Verificaciones: backend build, 48/48 tests, frontend build y lint 0 errores.

### Fix: nomina de Tendal ensacado SIEMPRE por QQ (2026-09-24)

- Bug: `calcularPagoCuadrillaTendal` en ensacado multiplicaba la tarifa "TENDAL POR SACO" por el numero de sacos entregados (ej. 15 sacos x $2 = $30). Regla correcta: nomina SIEMPRE por peso: granel -> "SECADO EN TENDAL" x QQ; ensacado -> "TENDAL POR SACO" x QQ. Los sacos quedan solo en la nota ("21.6 Quintales (15 sacos)"); `drying_tunnel_cuadrilla.quintals` ahora recibe QQ.
- CxC del Tendal ya era por QQ (sin cambios). Tuneles sin cambios.
- `audit:tendales` marca estos casos como "se habia calculado x sacos, no x QQ".
- Verificado en BEGIN...ROLLBACK con los 2 tendales reales: 00002 ensacado (15 sacos, 21.6 QQ) nomina $43.20 + CxC $48.60; 00001 granel $113.10 + $131.95; auditoria = cierre.

### Tendal: nomina por actividades de cuadrilla + auditoria (2026-09-24)

- REVIERTE parte de la entrada "Fix: tarifas del cierre de Tendal": el usuario pidio que la nomina del Tendal salga SIEMPRE de la tabla de actividades de Cuadrilla: A granel -> `SECADO EN TENDAL`; Ensacado -> `TENDAL POR SACO`. `labor_rates.tendal_per_qq` ya no se usa (columna y clave API intactas; se quito su input de la UI y se muestra un resumen de solo lectura de ambas actividades).
- Fuente unica: `calcularPagoCuadrillaTendal` (exportada) la usan el cierre (`registrarPagoCuadrillaTendal`) y la auditoria. CxC del Tendal sin cambios (granel/saco por Servicios); `calcularCobroTendal` es un espejo de la rama Tendal de `autoCobrarSecadoServicio` solo para auditar. `autoCobrarSecadoServicio` y todo lo de tuneles NO se toco (los tuneles siguen decidiendo por `botada_empaque`, como se pidio en b0f8019).
- Script `npm run audit:tendales` (backend/src/scripts/auditar-tendales.ts): SIMULACION por defecto (ROLLBACK); `-- --aplicar` hace COMMIT en una transaccion. No toca pagos con `paid_at` ni CxC cobradas; en cobro parcial conserva lo cobrado. Precarga `ensureLaborTables()` antes del BEGIN.
- Verificado en BEGIN...ROLLBACK: granel nomina $113.10 (1.50) + CxC $131.95 (1.75); ensacado $100 (2.00x50) + CxC $169.65 (2.25); la auditoria coincide con el cierre (0 diferencias).
- Simulacion sobre datos reales: nomina del tendal 00001-23-09-26-S correcta; su CxC $113.10 se emitio a $1.50 y la tarifa actual es $1.75 -> NO se aplico (re-cobrar con tarifa posterior es decision del usuario).
- Verificaciones: backend build, 44/44 tests, frontend build y lint 0 errores.

### Configuracion: Nomina (egresos) separada de Servicios (ingresos) (2026-09-24)

- Solo UI (App.tsx); sin cambios de backend ni de claves de BD. Los 14 campos de `labor_rates` siguen existiendo una sola vez y todos guardan con el mismo `saveLaborRates` (estado compartido `laborRatesForm`).
- Nueva subpestana `nomina` = "👷 Tarifas de Nomina y Mano de Obra": Pilador, Estibador, Secador, "☀️ Cuadrilla / Secado en Tendal" y las actividades de cuadrilla (alta + tabla de tarifas).
- La subpestana independiente "👷 Cuadrilla" de Configuracion YA NO EXISTE (se quito del tipo `configSubTab`); su contenido se renderiza con `configSubTab === "nomina"` y `refreshCuadrilla()` corre al entrar a Nomina. El modulo Nomina -> Cuadrilla -> Actividades sigue intacto.
- La clave `tarifas` se conserva (buscador y accesos la usan) y se muestra como "🧾 Tarifas de Servicios y Clientes": Secado como Servicio (granel/saco), Tarifario de Servicios, Empaque/sacos, Procesos (Seleccion/Envejecido) y Tarifas por libra.
- "⛽ Precio del combustible" paso a "⚙️ Operacion y Planta" como tarjeta propia.
- Buscador de ajustes actualizado (Tarifas de pago -> nomina; nuevas entradas Secado como Servicio y Combustible). Puesta en marcha tiene botones Nomina y Servicios.
- El cobro dinamico por empaque de botada ya estaba hecho en la entrada anterior (tarifa granel vs saco); la CxC sigue con `reference_type='secado_service'`.
- Verificaciones: frontend build y lint con 0 errores.

### Tarifa de secado como servicio: A granel vs En saco (2026-09-24)

- Nueva columna `labor_rates.secado_servicio_saco_per_qq` (migracion `20261032_secado_servicio_saco.sql`, aditiva e idempotente; tambien en `ensureLaborTables`). Arranca con el MISMO valor de granel en cada fila (maestro y socios), asi ningun cobro cambia hasta editarla.
- Configuracion -> Tarifas y Servicios de Planta -> Secado como Servicio: `Secado A Granel / Directo a Produccion ($ x QQ)` (= `secado_servicio_per_qq`, renombrado solo en UI) y nuevo `Secado En Saco ($ x QQ)`.
- `PUT /labor/rates`: el campo nuevo es OPCIONAL y se guarda con `COALESCE` (un cliente que no lo mande no lo borra). Se clona a los overrides por socio y `getRates` lo expone.
- `autoCobrarSecadoServicio`: tuneles deciden por `botada_empaque` (Empaque de botada/vaciado); Tendal por `recepcion_empaque` (su modo Granel/Ensacado; su botada siempre trae TULAS por defecto). SACOS -> tarifa saco (si es 0 usa granel); resto -> granel. La descripcion de la CxC dice `(a granel)` / `(en saco)`.
- El cobro automatico Secado+Pilado ya NO usa esta tarifa (`secadoRate = 0` en processing.ts); se corrigio la nota de la UI que decia lo contrario. El cobro manual de Solo Secado (cobros.ts) sigue sugiriendo la de granel.
- Verificado en BEGIN...ROLLBACK con el tendal real: backfill 1.5 en 3 filas; tendal granel $113.10, tendal saco $169.65 (2.25), tunel botada saco $169.65, tunel botada granel $113.10, saco en 0 usa granel.
- Verificaciones: backend build, 44/44 tests, frontend build.

### Fix: tarifas del cierre de Tendal (cuadrilla vs CxC) (2026-09-24)

- Causa: el campo de Configuracion "Secado en Tendal (Cuadrilla) $ x QQ" (`labor_rates.tendal_per_qq`, $2.00) se guardaba pero el backend lo IGNORABA; a granel pagaba con la actividad del catalogo "SECADO EN TENDAL" ($1.50), que coincidia con la tarifa de servicio y parecia un cruce.
- `registrarPagoCuadrillaTendal`: a granel usa `getRates(...).tendal_per_qq` (efectivo por socio) si es > 0; si esta en 0 conserva la tarifa del catalogo (compatibilidad). Ensacado sigue por saco con "TENDAL POR SACO".
- CxC (`autoCobrarSecadoServicio`) sigue con `secado_servicio_per_qq`. NO se cambio `reference_type='secado_service'` (lo usan la dedup del cobro manual en cobros.ts y el listado de lotes por cobrar en lots.ts); el origen se indica en la descripcion: "Servicio de Secado en Tendal - Lote ...".
- Invariante: un lote SOLO SECADO con tarifa de servicio en $0 ya no se finaliza (400) y todo se revierte; antes se pagaba al personal y se saltaba la CxC en silencio. Aplica a tuneles y tendal.
- Atomicidad: alta (`/drying-tendal`) y edicion (`PUT /drying/:id`) corren en `inTransaction`; CxC y nomina usan el mismo client.
- Verificado en BEGIN...ROLLBACK sobre el tendal real: granel cuadrilla $150.80 (2.00) + CxC $113.10 (1.50); ensacado $100 (2.00 x 50 sacos); sin tarifa de servicio rechaza y no deja pago. El pago YA registrado de ese tendal quedo en $1.50 ($113.10) por el bug.
- Verificaciones: backend build, 44/44 tests.

### Edicion segura e interes fijo de Fomentos (2026-09-24)

- La caja permanente de `Interes fijo del saldo arrastrado` salio de la vista principal; ahora se abre desde `Ajustar interes fijo` en un modal compacto, conservando el mismo endpoint y calculo.
- Editar `Fecha Inicio` actualiza dentro de la misma transaccion las entregas dinamicas vinculadas a la fecha inicial anterior; las entregas posteriores con fecha propia y los saldos de meses fijos no se alteran.
- El detalle devuelto por el PATCH vuelve a calcular inmediatamente dias, meses, interes y deuda mediante `SELECT_FOMENTO`.
- Un fomento `CERRADO_LIQUIDACION` conserva su estado al editar: el frontend lo muestra bloqueado y no envia un cambio de estado; el backend tambien descarta cualquier intento de reabrirlo.
- Revision visual sin escrituras sobre el fomento archivado de Junior Jimenez: boton/modal visibles y estado `ARCHIVADO (estado protegido)` deshabilitado.
- Verificaciones: backend/frontend build, 44/44 tests, lint con 0 errores y preflight sin errores criticos.

### Fix: finalizar Tendal atascado + CxC de servicio (2026-09-24)

- Causa: desde que Guardar/Finalizar se separaron con el flag `finalize`, el PUT de edicion del Tendal enviaba solo `dry_end_at` sin `finalize` -> el backend guardaba la hora pero dejaba el tendal `IN_PROGRESS`; por eso no corrian `autoCobrarSecadoServicio` (CxC) ni el pago de cuadrilla. El alta (`/drying-tendal`) si estaba adaptada.
- `submitTendal` (App.tsx) ahora envia `finalize`, exige hora de inicio, rechaza hora final anterior al inicio y verifica que la respuesta venga `COMPLETED` (si no, error y conserva la edicion).
- El cartel pegado era el mensaje GLOBAL de cabecera (`setMessage("Editando secado en Tendal ...")` en `editDryingReport`); `limpiarTendal` ahora lo devuelve a "Listo".
- Backend `updateDryingReport`: al finalizar rechaza hora final anterior a la de inicio (400).
- Rollback: el PUT corre en `inTransaction` y la CxC NO usa savepoint -> si falla, nada queda finalizado.
- `updateDryingReport` se exporta para verificacion transaccional.
- Verificado en BEGIN...ROLLBACK sobre el tendal real atascado `00001-23-09-26-S` (SOLO SECADO, CEYRO, 75.40 QQ): sin finalize reproduce el bug; con finalize queda COMPLETED y crea CxC $113.10; re-finalizar no duplica. Ese tendal sigue En proceso con hora fin 16/09 < inicio 23/09: el usuario debe corregir la hora y finalizarlo.
- Nota para pruebas con DB: precargar `ensureLaborTables()` antes de BEGIN (como server.ts) o el DDL perezoso se traba con los locks de la transaccion.
- Verificaciones: backend build, 44/44 tests, frontend build.

### Neto financiero y comprobante de Liquidaciones (2026-09-24)

- Corregida la causa del neto inflado: los descuentos generales ya no se pierden al superar el bruto del primer ticket; se reparten entre todas las filas del mismo lote.
- El backend aplica primero flete/cosechadora/fomento/otros y solo descuenta anticipos sobre el saldo restante, evitando doble consumo del bruto.
- Pruebas monetarias cubren el caso real `$2747.52 - $2163.22 = $584.30`, descuentos superiores al bruto y anticipos concurrentes.
- La agrupacion visual suma el `discount_breakdown` de todas las filas, por lo que el comprobante muestra el flete completo.
- El comprobante incluye filas claras `Descuento de Cosechadora`, `Total de Descuento de Flete`, `TOTAL DESCUENTOS` y `NETO A PAGAR`.
- Migracion `20261031_reparar_neto_liquidaciones_por_lote.sql`: solo repara lotes confirmados, sin anticipos ni pagos reales; no toca CxP auxiliares de flete/cosechadora.
- Caso real JUNIOR JIMENEZ reparado: bruto `$2747.52`, descuentos `$2163.22`, neto y pendiente `$584.30`.
- Verificaciones: backend/frontend build, 41/41 tests, lint con 0 errores, migraciones al dia, preflight sin errores y revision visual en `http://localhost:4000/`.

### Liquidaciones agiles + cosechadoras multiples (2026-09-24)

- `Nueva liquidacion` usa un desplegable compacto con casillas para marcar varios ingresos y agregarlos en bloque.
- Cada ingreso conserva su fila, QQ, precio y flete independiente; precio y tarifa de la primera fila siguen heredandose sin copiar los QQ.
- Nueva migracion `20261029_liquidacion_cosechadoras_multiples.sql` agrega `campo_partes.farmer_id` y `liquidation_harvest_details` sin alterar liquidaciones historicas.
- `20261030_backfill_partes_liquidacion_cosechadora.sql` concilia solo coincidencias historicas unicas; vinculo el Parte COS.10 (76 QQ, $2.25/QQ) con su descuento existente de $171, evitando que vuelva a sugerirse.
- Los Partes Diarios de cosecha se sugieren por agricultor y ventana operativa de los tickets seleccionados; un parte ya aplicado no puede repetirse.
- La seccion Cosechadora admite varias maquinas, cada una con QQ, precio/QQ, prestador y subtotal; tambien permite agregar un prestador externo manual.
- El total combinado alimenta el mismo `discount_breakdown.cosechadora`, por lo que se conserva la matematica de bruto, descuentos, fomentos y neto.
- Backend crea un cruce Campo por cada maquina propia o una CxP separada por cada tercero. El formato singular anterior sigue aceptado.
- Al anular se liberan los partes si no existe un pago real a un tercero; con pago real se conserva la traza para evitar doble cobro.
- Partes nuevos/editados guardan el `farmer_id` global y los tickets se validan contra el socio operativo activo.
- Revision visual sin escrituras: selector, contador, alta en bloque y fila de maquina externa verificados en una pestana separada.
- Verificaciones: migracion aplicada, backend/frontend build, 38/38 tests, lint con 0 errores y preflight sin errores criticos.

### Empaque unico de botada + confirmacion de cierre (2026-09-24)

- Los tuneles mecanicos ya no muestran ni envian `Empaque de recepcion`; usan unicamente `Empaque de botada (vaciado)` al crear y editar.
- El alta de informes guarda `botada_empaque` y `botada_sacos` desde el primer guardado, con TULAS/a granel como valor por defecto.
- Las columnas historicas de recepcion se conservan en base de datos y API por compatibilidad con Nomina y con el modelo interno del Tendal; no se hizo una migracion destructiva.
- `Finalizar este tunel` abre primero una confirmacion bloqueante que explica el efecto sobre inventario/facturacion; Cancelar no escribe datos.
- Tras confirmar se mantiene intacto el flujo existente: validacion de horas, cierre individual y solicitud de combustible solo si es el ultimo tunel activo del motor.
- Revision visual sin escrituras en una pestana separada: Motor 1 y Motor 2 muestran solo el empaque de botada y mantienen la multiseleccion de tickets.
- Verificaciones: backend build, 38/38 tests, frontend build y lint con 0 errores (warnings historicos).

### Secadoras aisladas al editar + Caja condicional (2026-09-24)

- Al editar un secado mecanico, la UI muestra solo el motor y el tunel fisico elegido; no renderiza Tendal ni otros motores/tuneles.
- Si el tunel contiene partidas internas PROPIO/SOLO SECADO, ambas permanecen juntas porque corresponden a la misma carga fisica.
- Al entrar a un tunel se limpia cualquier estado de edicion residual del Tendal.
- Apertura de Caja incorpora `MIXTO`: Efectivo muestra solo saldo en efectivo, Banco solo saldo bancario y Mixto ambos.
- Frontend y backend fuerzan a cero cualquier saldo oculto para impedir que se guarde un valor residual.
- El resumen financiero reconoce cajas mixtas sin duplicar el saldo inicial; movimientos historicos sin medio de pago se conservan en efectivo por compatibilidad.
- Subcategoria solo aparece para las categorias `Gastos Generales` y `Servicios Basicos`; cambiar de categoria limpia el valor oculto.
- Verificacion visual sin escrituras en una pestaña separada: Caja cambio correctamente entre los tres tipos y la edicion del Tunel 3 mostro solo Motor 2/Tunel 3.
- Verificaciones: backend build, 38/38 tests, frontend build y lint con 0 errores (warnings historicos).

### Nomina Secador al iniciar + multiseleccion en Tendal (2026-09-24)

- Regla #1: `autoGenerarPagoSecador` (process-flow.ts) registra la jornada del Secador desde que el secado INICIA (hay `dry_start_at`), no solo al finalizar.
- Un registro por secador y dia: al iniciar queda la guardiania; cada tunel finalizado suma su $/tunel; otra maquina el mismo dia no duplica.
- Reubicar: si se corrige la fecha o el secador de una corrida iniciada, la fila PENDING huerfana (sin tuneles que la respalden en su dia) se mueve al nuevo dia/secador conservando descuentos, o se fusiona. Nunca toca filas con respaldo ni PAID.
- `POST /drying/motor/:motor/sync-run` tambien llama al auto-pago para reubicar al corregir la corrida por motor.
- La funcion ahora se exporta (para verificacion transaccional).
- Verificado contra el esquema real en BEGIN...ROLLBACK: iniciar, 2a maquina, finalizar, corregir fecha, corregir secador, sin inicio; 0 filas residuales.
- Regla #5 completada: Secado en Tendal usa la misma multiseleccion que los tuneles (`dryingEntryMultiPick`/`dryingPickerOpen` con clave `TENDAL`).
- Con esto las 8 reglas del pilotaje de Secadoras quedan cubiertas (las demas ya estaban en las entradas del 2026-09-23).
- Verificaciones: backend build, 38/38 tests, frontend build.

### Secadoras: cierre por tunel y combustible solo al apagar motor (2026-09-23)

- El formulario de combustible permanece oculto durante el llenado y la edicion normal.
- `Finalizar este tunel` usa `POST /process-flow/drying/tunnel-finalize` y evalua todos los socios del motor, no solo el socio visible.
- Si queda otro tunel fisico activo, cierra el actual sin pedir combustible.
- Si es el ultimo tunel, conserva sus sublotes en proceso, abre el modal y exige combustible antes de apagar el motor.
- Los sublotes PROPIO/SOLO SECADO del mismo tunel comparten horas y se cierran juntos; el reparto de combustible sigue siendo proporcional.
- Cierres simultaneos del mismo motor usan bloqueo transaccional para evitar combustible duplicado.
- El selector multiple de tickets queda colapsado por defecto y mantiene badges PROPIO/SOLO SECADO.
- Verificacion visual sin escrituras: Motor 1 tenia Tunel 1 (CEYRO) y Tunel 2 (ROVINSON); ambos fueron detectados globalmente.
- Verificaciones: backend build, 38/38 tests, frontend build, lint sin errores y preflight sin errores criticos.

### Secadoras: hora de inicio compartida por motor (2026-09-23)

- Crear un tunel nuevo ya heredaba la hora inicial de la corrida activa.
- Ahora, al guardar o corregir `Hora secado inicio` en cualquier tunel mecanico, el backend la propaga automaticamente a todos los reportes pendientes del mismo motor, incluso si pertenecen a socios distintos.
- La operacion usa bloqueo transaccional por motor para evitar correcciones simultaneas inconsistentes.
- Cada `Hora secado final` permanece independiente; solo se recalcula la duracion de cada tunel contra su propia hora final.
- La trazabilidad JSON de los reportes enlazados conserva la hora inicial y duracion sincronizadas.

### Secadoras: guardado parcial, multiseleccion y carga mixta (2026-09-23)

- Se corrigio la causa real del "error inesperado": consultas de automatizacion de Cuadrilla/Secador usaban `created_at` ambiguo y abortaban la transaccion al guardar.
- El auto-pago de Cuadrilla usa savepoint; un fallo complementario ya no deja inutilizable la transaccion principal.
- Guardar y finalizar son intenciones separadas mediante `finalize`: el borrador acepta horas nulas/vacias; finalizar exige inicio y fin.
- El selector de ingresos de Secadoras permite marcar varios tickets con checkboxes y agregarlos en un clic.
- Nuevo `POST /process-flow/drying/batch`: una carga mixta se divide atomicamente por socio y tipo de operacion.
- `COMPRA` conserva su sublote propio y puede pasar a Produccion; `SECADO` conserva un sublote de servicio, queda fuera de inventario/Produccion y genera su cobro de secado al completar.
- El combustible sigue repartiendose proporcionalmente por los QQ de cada sublote.
- Prueba transaccional con datos reales y `ROLLBACK`: 4.62 QQ propios + 75.40 QQ solo secado crearon dos sublotes en el mismo tunel; despues del rollback quedaron 0 tickets vinculados.
- Verificaciones: backend build, 36/36 tests, frontend build y lint sin errores, preflight sin errores criticos.

### Secado parcial y agricultores globales (2026-09-23)

- Guardar el informe de secadora admite horas de inicio/fin vacias y nunca finaliza el secado accidentalmente.
- Las cadenas vacias de fechas/horas se normalizan a `NULL`; la base confirma que `dry_start_at` y `dry_end_at` son anulables.
- Finalizar un tunel o motor exige hora de inicio y hora final tanto en frontend como en backend; ya no se autocompleta la hora final.
- `/farmers` y `/farmers/search` siguen siendo un catalogo global, sin filtro por socio.
- Al crear o editar un Fomento se reutiliza el agricultor global existente; si no existe, se crea una sola persona global y el socio queda asociado en `fomentos`.
- Vincular Ticket conserva el socio del ticket y solo vincula el `farmer_id` global; ya no hereda el socio historico del agricultor.
- Verificaciones: backend build, 33/33 tests, frontend build y lint sin errores, preflight sin errores criticos.

### Eliminacion administrativa y renumeracion de tickets (2026-09-23)

- Android Bascula v11.38 agrega `Administracion -> Eliminar ticket duplicado`.
- La accion exige clave administrativa; no permite continuar sin configurarla.
- Antes de confirmar muestra el ticket, cliente, cantidad afectada y el cambio del ultimo numero.
- Room elimina y renumera dentro de una transaccion, actualiza el contador siguiente, reconstruye Excel y sincroniza ERP/Firebase.
- Firebase elimina solamente los documentos antiguos que realmente quedaron sobrando, distinguiendo historial y espera.
- Nuevo endpoint protegido `POST /api/bascula/delete-and-renumber`: elimina y renumera en una transaccion PostgreSQL.
- El ERP bloquea la eliminacion si el ticket ya esta convertido, liquidado o tiene anticipos aplicados; los tickets posteriores conservan sus UUID y enlaces internos.
- Verificaciones: Android `testDebugUnitTest assembleDebug`, backend build, 33/33 tests, `db:migrate` y `preflight` sin errores criticos.

### Blindaje cruzado contra tickets duplicados (2026-09-23)

- Android Bascula v11.37 migra Room a version 5.
- La identidad local de un ticket ahora es unica por `modo + numero canonico`, sin permitir una copia simultanea en `espera` y otra en `historial`.
- Al migrar, si existian ambas versiones se conserva primero `historial` y luego la version mas reciente.
- El ERP ya no usa el dispositivo/canal como parte de la identidad del ticket principal: WiFi directo, Firebase y reintentos convergen en el mismo registro.
- Nueva migracion `20261028_ticket_identity_cross_channel.sql`, aplicada y verificada en la base local.
- `importBasculaTickets` hace UPSERT por identidad de negocio/modo/numero, preservando el registro existente y sus enlaces contables.
- Verificaciones: Android `testDebugUnitTest assembleDebug`, backend build, 33/33 tests, `db:migrate` y `preflight` sin errores criticos.
- APK actualizado: `C:\Users\Usuario\OneDrive\Documentos\BASCULA\Bascula-actualizada.apk`.

### Permisos: alta de usuario por accionista (2026-09-22)

- El Paso 3 "Acceso del operador" del formulario Crear usuario se rehízo: de dos listas globales (Módulos + Accionistas) a un ACORDEÓN de pills por accionista.
- Al seleccionar/expandir un accionista (🏢 Matriz / 👤 Socio) aparecen los checkboxes de Módulos (VER+EDITAR) y Sub-pestañas (↳) SOLO de ese accionista.
- Estado: `newUserForm.accPerms: Record<accionista_id, string[]>` + `newUserAccExpanded`.
- Guardado: `POST /auth/users` (allowed_modules:[], accionista_ids) y luego `PUT /auth/users/:id/accionistas` con `{accionistas:[{accionista_id,modules}]}` (mismo endpoint del modal de edición). Solo frontend, sin migración.

### Permisos: sub-pestañas granulares por accionista (2026-09-22)

- El sistema YA era multi-tenant por accionista (`user_accionistas.allowed_modules[]`, guard `visibleTabs` por accionista activo + redirect a Dashboard). NO se rehízo el esquema.
- NUEVO (aditivo, sin migración): control de sub-pestañas. Se guardan como claves `SUB:<Módulo>:<sub>` en el MISMO `allowed_modules[]` (junto a `EDIT:`/`PERM:`), vía el `PUT /auth/users/:id/accionistas` existente.
- Frontend `App.tsx`: const `SUB_TABS` (Seleccion: nuevo/proceso/historial; Nomina: pagos/cuadrilla/historial/sueldo-admin), helper `subTabKey`, guard `puedeVerSubTab(mod,sub)`.
- REGLA DE COMPATIBILIDAD: si el usuario no tiene ninguna `SUB:<mod>:*` marcada, ve TODAS (histórico); admin ve todo. Solo se limita cuando el admin marca al menos una.
- Editor "🔐 Accionistas y permisos": sub-filas anidadas (↳) con checkbox por accionista (`toggleSub`).
- Build tsc+vite limpio. NO verificado con login E2E (faltan credenciales locales en el navegador de prueba).

### Seleccion y Envejecimiento

Implementado en `be4dff5`:

- UI separada en tabs: Nuevo Envio, En Proceso e Historial.
- Al completar un lote se elige el producto principal que reingresa.
- Se pueden agregar subproductos/rechazo con cantidades exactas.
- Cada salida crea un movimiento de inventario independiente.
- La merma es `QQ enviados - suma de productos recibidos`.
- Frontend y backend impiden recibir mas QQ de los enviados.
- Se validan productos activos, tipos permitidos y duplicados.
- Migracion aplicada: `20261022_producto_arroz_envejecido.sql`.
- Productos activos: `ARROZ-ENVEJECIDO` y `ARROZ-PILADO-011-SEL`.
- Al verificar habia 1 lote real `IN_PROCESS`; no fue modificado.
- Build backend/frontend correcto y 33/33 pruebas backend aprobadas.

### Catalogo de Productos / Inventario

Implementado el 2026-09-21:

- Modal `Inventario -> Catalogo de Productos` permite crear productos.
- Backend acepta `POST /api/v1/products` y alias `POST /api/v1/productos`.
- El formulario pide codigo, nombre, tipo (`FINISHED_GOOD`, `BYPRODUCT`, `RAW_MATERIAL`) y unidad.
- Codigos/unidades se normalizan en mayusculas.
- Si el producto existia inactivo, se reactiva; si ya existe activo, devuelve conflicto.
- El panel de Inventario clasifica por `product_type`, no por prefijo de codigo.
- `ARROZ-ENVEJECIDO` aparece en `Stock producto terminado` con `0.00 QQ` aunque aun no tenga movimientos.
- Migracion aplicada: `20261023_catalogo_productos_creacion.sql`, idempotente, asegura `ARROZ-ENVEJECIDO`.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build y `/health`.

### Envejecido por socio y tarifario

Implementado el 2026-09-21:

- Nueva migracion `20261024_envejecido_por_socio_y_tarifario.sql`.
- `accionistas.modulo_envejecido_habilitado` controla si un socio ve/usa Envejecido.
- Se mantiene sincronizado con `puede_envejecer` para compatibilidad.
- Stalyn queda habilitado automaticamente si el nombre o codigo contiene `stalyn`.
- El tarifario de servicios acepta `SELECCION` y `ENVEJECIMIENTO`.
- Seleccion usa primero tarifa personalizada del socio activo desde `tarifario_servicio`; si no existe, usa `selection_rates`.
- Inventario/Catalogo/Seleccion ocultan productos y textos de Envejecido cuando el socio activo no tiene el flag.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build y `/health`.

### Configuración Multi-Tenant Ligera

Implementado el 2026-09-21:

- Nueva migración `20261025_config_multi_tenant_ligera.sql`.
- `app_settings` y `labor_rates` ahora aceptan `socio_id` nullable.
- `socio_id IS NULL` queda como registro Maestro/Fallback, conservando la configuración existente.
- Al consultar configuración o tarifas se devuelve primero la fila del socio activo; si no existe, se usa Maestro.
- Al guardar Parámetros de Planta o Tarifas de Nómina/Cuadrilla para un socio, se clona Maestro y luego se guarda la fila propia del socio.
- Matriz sigue usando Maestro para evitar duplicar configuración global de empresa/secuenciales.
- Producción usa tarifas de nómina del socio del lote al generar pagos automáticos.
- Cobro automático/manual de secado intenta usar tarifa del socio correspondiente cuando el flujo identifica el socio.
- Frontend recarga configuración/tarifas al cambiar el Socio Operativo activo.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build y `/health`.

Blindaje posterior:

- Guardados de Parámetros de Planta y Tarifas de Nómina/Cuadrilla envían `accionista_id` explícito además del header.
- Backend prioriza ese `accionista_id` y no actualiza Maestro si la petición corresponde a un socio específico.
- Si no puede resolver el socio activo, rechaza el guardado en vez de caer al registro global.

### Inventario Granel vs Marcas

Implementado el 2026-09-21:

- Nueva migración `20261026_packaged_goods_inventory.sql`.
- `PACKAGED_GOOD` separa marcas/empacados de producto terminado a granel.
- Se agrega el tipo `PACKAGED_GOOD` para marcas/presentaciones comerciales.
- Productos como Conejo, Flor, Lira Azul, Lira Verde, Oso y `0.11 Selectado` pasan a `PACKAGED_GOOD`.
- `Stock producto terminado` muestra solo granel/base (`FINISHED_GOOD`).
- Nueva tarjeta/tabla `Stock marcas / empacados` muestra `PACKAGED_GOOD`.
- Ventas, selección/envejecimiento y compras a clientes siguen aceptando productos empacados donde corresponde.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build y `/health`.

### Cuadrilla Multi-Tenant por Socio

Implementado el 2026-09-21:

- Nueva migración `20260921_cuadrilla_activities_multi_tenant.sql`.
- `cuadrilla_activities.socio_id` permite tarifas propias por socio sin tocar el tarifario maestro.
- Las actividades existentes quedan como maestro (`socio_id IS NULL`).
- `GET /cuadrilla/activities` retorna maestro + overrides del socio activo.
- `POST/PUT /cuadrilla/activities` crea/actualiza override si el contexto es un socio; Matriz sigue editando maestro.
- Registros manuales de Nómina, pagos automáticos de Secadoras, Tendal y Ventas usan la tarifa efectiva del socio/lote.
- Frontend envía `accionista_id` explícito al crear/editar/ocultar actividades de Cuadrilla.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build.

### Inventario: consumo por lotes

Implementado el 2026-09-21:

- Se reforzó `backend/.env` local con una `JWT_SECRET` fuerte desde `.jwt-secret`; no se commitea por estar ignorado.
- Nuevo helper `backend/src/services/inventory-consume.ts`.
- Ventas directas, preparación de pedidos y envíos a Selección/Envejecimiento consumen inventario por lotes con saldo positivo antes de usar `lot_id = NULL`.
- Esto evita crear nuevos negativos visuales en `inventory_stock` cuando el stock existe en lotes específicos.
- Los negativos antiguos detectados en `ARROZ-PILADO-011` (`BASCULA ERP` y `STALYN`, `lot_id = NULL`) fueron limpiados con la migración `20260921_rebalance_inventory_null_lots.sql`.
- La reparación histórica insertó 4 movimientos con `reference_type='repair_lot_negative_20260921'`, neto total `0`, dejando `inventory_stock` sin saldos negativos.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build, `preflight` sin errores críticos y `/health`.

### Preflight con diagnóstico de datos

Implementado el 2026-09-21:

- `backend/src/scripts/preflight.ts` ahora revisa también la base de datos real, sin modificar información.
- Valida conexión PostgreSQL, existencia única de configuración maestra, existencia única de tarifario maestro, duplicados de actividades de Cuadrilla por socio, saldos negativos en `inventory_stock` y clasificación principal de marcas como `PACKAGED_GOOD`.
- También valida duplicados lógicos de tickets móviles de Báscula por negocio/modo/número y que ningún ingreso ERP quede enlazado a más de un ticket móvil.
- Valida que existan los índices críticos de blindaje para configuración multi-tenant, Cuadrilla por socio y tickets de Báscula; si faltan, indica ejecutar `npm run db:migrate`.
- Valida que no existan migraciones pendientes comparando `database/migrations/*.sql` contra `schema_migrations`.
- Si `schema_migrations` no existe todavía, `preflight` lo reporta como migraciones pendientes en vez de fallar con un error técnico.
- Si hay migraciones pendientes, muestra los primeros nombres y detiene los chequeos profundos para evitar errores secundarios por tablas/índices aún no creados.
- Nuevo acceso `VERIFICAR-ERP.bat` en la raíz del repo para ejecutar `npm run preflight` con doble clic, sin modificar datos.
- `VERIFICAR-ERP.bat` conserva el código de salida de `preflight`: si hay errores críticos muestra `ATENCION: NO OPERAR TODAVIA`.
- `iniciar-sistema.ps1` ejecuta `preflight` después de conectar PostgreSQL y antes de levantar backend/panel; si falla, no abre la app y guarda el detalle en `logs/preflight.log`.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build y `preflight` sin errores críticos.

### Blindaje de tickets Báscula

Implementado el 2026-09-21:

- Nueva migración `20261027_blindar_tickets_bascula_unicos.sql`.
- Agrega índice único parcial para impedir duplicados lógicos en `mobile_synced_tickets` por negocio Firebase/dispositivo, modo y número de ticket normalizado.
- Agrega índice único parcial para impedir que dos tickets móviles apunten al mismo `weighing_ticket_id`.
- `preflight` usa la misma normalización de número que el índice.
- Verificaciones pasadas: backend build, backend tests 33/33, `db:migrate`, frontend build y `preflight` sin errores críticos.

### Limpieza de lint frontend

Implementado el 2026-09-21:

- Corregidos los 2 errores `no-useless-escape` en `web-admin/src/App.tsx`.
- `npm run lint` pasa con 0 errores y 157 warnings historicos.
- `web-admin npm run build` pasa correctamente.

### Pulido visual operativo

Implementado el 2026-09-21:

- Cambio CSS-only en `web-admin/src/styles.css`; no modifica logica, endpoints ni datos.
- Se mejoro la lectura de paneles, formularios, tablas, acordeones y botones.
- Los encabezados de panel tienen acento visual discreto y separacion mas clara.
- Las filas de tablas tienen zebra sutil y hover para facilitar revision operativa.
- Los controles deshabilitados/solo lectura quedan visualmente diferenciados.
- En pantallas pequenas se ajustan topbar, paneles y botones para mantener la interfaz limpia.
- Verificaciones pasadas: frontend build, backend build, backend tests 33/33, `db:migrate`, `preflight` sin errores criticos y revision visual local en `http://localhost:4000/`.

### Cambios inmediatamente anteriores

- `1b85b26`: catalogo de productos editable en Inventario.
- `cb5096d`: saldo inicial de caja integrado en movimientos.
- `3d9f167`: clientes externos en Partes Diarios.
- `129b4ff`: proteccion contra tickets duplicados en Bascula.

Consultar detalles antiguos solo cuando sean necesarios:

```powershell
rg -n "PALABRA_CLAVE" PROJECT_CONTEXT.md
git show <commit>
```

### Estado de cuenta de Fomentos

Implementado el 2026-09-24:

- La vista web y el comprobante imprimible muestran N.º, Fecha Inicial, Fecha Final, Días, Meses, Valor, Interés y Suman.
- La fecha final usa la fecha de liquidación en fomentos cerrados y la fecha actual en cuentas abiertas.
- La presentación del saldo usa una sola fórmula: pedido + interés - pagos.
- La deuda visible nunca baja de $0.00; los pagos excedentes se muestran como `Saldo a favor del agricultor` y el estado queda `SALDADO`.
- No hubo cambios de base de datos ni de registros existentes.
- Verificaciones: frontend build, lint sin errores (advertencias históricas), backend tests 41/41 y revisión visual local en Fomentos.

Ampliado el 2026-09-24:

- Liquidaciones y Fomentos usan la misma fórmula híbrida de interés (días normales y meses fijos para saldos arrastrados).
- El descuento de Fomento se limita al abono que realmente pudo aplicarse; cualquier excedente vuelve al neto de la liquidación.
- Después de reconciliar el fomento se recalculan anticipos, neto y cuenta por pagar al agricultor dentro de la misma transacción.
- La distribución manual permite repartir entre otros fomentos del agricultor, pero se bloquea si supera el disponible del arroz.
- El comprobante de Fomento quedó simplificado: solo Estado de Cuenta y saldo; fletes, cosechadora y arroz permanecen en el comprobante de Liquidación.
- Sin migraciones ni cambios de esquema. Verificaciones: backend build, 44/44 tests, frontend build, lint sin errores y preflight sin errores críticos.

### Caja · Fomentos compactos y control de límite

Implementado el 2026-10-13:

- Se eliminó de Caja la lista extensa y repetida de todos los agricultores fomentados; el detalle completo permanece en el módulo Fomentos.
- Caja conserva únicamente el formulario operativo y un resumen compacto del agricultor seleccionado: límite, entregado y disponible.
- El selector ya no muestra disponibilidad negativa: identifica claramente los casos como `Límite superado`.
- Al seleccionar un fomento que alcanzó el límite, o al digitar una entrega que lo sobrepasa, la pantalla muestra una advertencia visible.
- El backend recalcula el cupo dentro de una transacción y bloquea la fila para evitar que entregas simultáneas omitan la validación.
- Si una entrega excede el límite, el servidor exige confirmación explícita antes de guardar; cancelar no modifica Fomentos ni Caja.
- Los saldos anteriores históricos no se consideran una nueva entrega operativa y conservan su flujo existente.
- Sin migraciones ni cambios de esquema o registros existentes.
- Verificaciones: backend build, frontend build, 225/225 tests, preflight sin errores críticos, ESLint sin errores y revisión visual local en Caja > Fomentos.

### Caja, categorías de mantenimiento y Resultado mensual

Implementado el 2026-10-13:

- Se auditó el circuito `Configuración → Categorías de mantenimiento/Caja → movimientos → Resultado mensual` sin alterar historiales ni saldos.
- El backend valida que una categoría manual de Caja sea activa, del tipo correcto y aplicable al accionista activo (Matriz/Socio); ya no basta con que el frontend la oculte.
- Una categoría de Caja enlazada a un rubro de Resultado mensual no puede eliminarse ni convertirse en Ingreso/Socio mientras mantenga ese enlace.
- Al crear un egreso para Matriz/Ambos, Configuración ofrece `Incluir en Resultado mensual`; si está marcado crea o reactiva el rubro y lo enlaza en la misma transacción.
- `GET /cash/categories` devuelve el rubro asociado. Configuración muestra `Resultado mensual: <rubro>`, `No requiere rubro operativo` o una advertencia `Sin rubro`.
- La pantalla de Categorías de mantenimiento explica la ruta contable: área/sección/tipo detallan la hoja de vida; el monto pasa por `MANTENIMIENTO_EQUIPO` hacia su rubro mensual.
- El Control de integridad incorpora tres reglas: enlaces a categorías inexistentes, una categoría en dos rubros activos y egresos operativos activos sin rubro.
- Auditoría real: 56 reglas y 0 hallazgos en `Caja / Resultado mensual`. El mes actual clasifica Mantenimiento y Alimentación sin egresos sin clasificar.
- Verificaciones: backend build, frontend build, 225/225 tests, preflight sin errores críticos y revisión visual en Configuración > Contabilidad > Categorías de caja.

### Limpieza de lint en comprobantes de Campo

Implementado el 2026-10-13:

- Se eliminaron dos escapes innecesarios en las expresiones regulares que sanitizan texto para los comprobantes impresos de compensación y pagos CxP de Transporte/Cosechadora.
- No cambia la lógica ni el resultado: continúan escapándose `&`, `<`, `>` y comillas para imprimir HTML de forma segura.
- Verificaciones: ESLint sin errores (177 advertencias históricas no bloqueantes), frontend build y `git diff --check` correctos.

### Ingreso manual de Bascula y correccion de unidad en Produccion

Implementado el 2026-10-16:

- El ingreso manual del ERP replica los campos operativos de la app BASCULA y registra primero un ticket canonico en `mobile_synced_tickets`; despues utiliza el flujo existente de `create-lot`.
- Repetir el mismo numero reutiliza el ticket y no crea una segunda entrada. Un numero existente con otro agricultor, pesos distintos o ya procesado se bloquea con un mensaje claro.
- La app Android v11.56 recibe incrementalmente los tickets `ERP_MANUAL`; si el mismo numero ya existe localmente con otros datos, conserva el pesaje de la tablet y reporta el conflicto.
- La sincronizacion de retorno no consulta Firebase ni descarga el historial completo en cada ciclo.
- Se corrigio el cierre de Produccion desde stock: `processing_batches.input_quantity` permanece en kg para rendimiento, pero antes de validar/descontar `inventory_movements` se convierte a QQ. El caso real `4.452,92 kg = 98,17 QQ` ya no intenta descontar 4.452,92 QQ.
- Consulta solo lectura del lote `SI-141026-002`: `98,170 QQ`, estado `WEIGHED`, cero procesos abiertos despues del intento fallido.
- Verificaciones: backend build, 232/232 tests, frontend build, ESLint sin errores y Android `testDebugUnitTest assembleDebug` exitoso.

## Servidor local

El backend compilado se inicia desde `backend/` con:

```powershell
node dist/server.js
```

Si se reinicia desde PowerShell, usar `Start-Process` oculto. Confirmar primero que puerto/PID esta escuchando para no levantar dos procesos.

## Frase recomendada para la proxima sesion

`Continua BASCULA-ERP. Lee AGENTS.md y NEXT_SESSION.md, revisa git status y el ultimo commit. Luego realiza este cambio: [DESCRIBIR CAMBIO]. No leas PROJECT_CONTEXT.md completo salvo que necesites buscar un antecedente concreto.`

## 03/12 tarde: pedidos a crédito, fomento con otro socio, cobro por transferencia a la Matriz
- **Pedidos nuevos entran a CRÉDITO por defecto** (`pedidoFormaPago` = "CREDIT"). «Efectivo» ya no se ofrece; solo aparece al editar un pedido viejo que lo tenía. Banco/transferencia/cheque siguen igual. El que despacha no cobra: lo que pague el cliente se registra en Caja › «6 · Cobro de deuda» o en Por Cobrar. Los pedidos viejos en efectivo se despachan como antes.
- **Venta detalle «🌱 Cargar a su fomento» con fomento de OTRO socio** (`ventaDetalleACuenta`): el arroz sale del dueño elegido (p. ej. STALYN), la entrega va al fomento del otro (ROVINSON) y nace el par `compra_producto_socio` (reference_id = venta): CxC del dueño ↔ CxP del socio del fomento. Caso VIENTO UFREDO BURGOS.
- **Cobro que recibió la Matriz por transferencia** (`cobrarCuentasEnGrupo` con `recibido_por` y caja EFECTIVO): ahora lleva su «💳 Llegó al banco» y no suma a la gaveta. El de KATTYA RIVAS del 02/12 ($120, registrado por ANGIE) quedó sumado a la gaveta de CEYRO: arreglar solo con orden del dueño.
- **Precio/QQ editable en Por Pagar mes a mes** (ea30813): con la clave para corregir, el precio de una liquidación con QQ se toca en la tabla y abre la ventana ✏️ con «💲 Precio por QQ». `rubrosSchema.precio_qq` recalcula bruto, neto y saldo, y no deja que el neto baje de lo ya abonado. Las filas del Excel no tienen precio editable.
- **Pendiente:** la cáscara de MELANY JUANAZO que está en STALYN es de ROVINSON. Es el lote 00002-02-12-26, liquidación LIQ-20261203191548-OIR0, 8.31 QQ × $35, sin pagar. El dueño dijo «peso 17.31» y no coincide, así que se le preguntó. Para moverla está `PUT /lots/:id/accionista`.
