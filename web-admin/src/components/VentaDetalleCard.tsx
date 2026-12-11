import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { money } from "../format";
import { apiGet } from "../api";
import { normalizarNombre, parecidos } from "./nombresParecidos";
import {
  calcularVentaDetalle, formatoCantidad, formatoPrecio, DESCUENTO_QQ_DEFECTO,
  type ModoVentaDetalle, type VentaDetalleCalculo
} from "../ventaDetalle";

// VENTA DETALLE (Caja → 🛒): el mostrador trabaja primero por monto en dólares,
// pero conserva Libra y QQ para casos especiales. El comprador se busca en el
// directorio unificado o se escribe una vez si todavía no existe.

export type ProductoDetalle = { id: string; label: string; precioLibra: number };

export type PersonaVentaDetalle = {
  key: string;
  full_name: string;
  phone?: string | null;
  customer_id?: string | null;
  farmer_id?: string | null;
  staff_id?: string | null;
  worker_key?: string | null;
  descuento_qq?: number | null;
  roles: string[];
};

/** 🛒 Una línea de la venta (el cliente puede llevar varios productos). */
export type LineaVD = VentaDetalleCalculo & { product_id: string; producto: string; modo: ModoVentaDetalle };

export type VentaDetalleRegistro = VentaDetalleCalculo & {
  modo: ModoVentaDetalle;
  product_id: string;
  comprador: {
    full_name: string;
    customer_id?: string;
    farmer_id?: string;
    staff_id?: string;
    worker_key?: string;
  };
  /** Nombre del producto como lo ve el cajero (para el ticket). */
  producto: string;
  /** 📝 Cuánto pagó ahora (sin dato = pagó todo). Menos que el total = fiado: el resto queda Por Cobrar. */
  pagado?: number;
  /** 🛒 Todas las líneas (la primera es la de arriba). `total` del registro = suma de todas. */
  lineas: LineaVD[];
  /** 🌾 A cuenta de la persona: AGRICULTOR (se descuenta de lo que se le debe) o FOMENTO (se suma a su fomento). */
  a_cuenta?: "AGRICULTOR" | "FOMENTO";
  /** 🤝 Socio con el que es el fomento (vacío = el servidor elige: primero el del dueño del arroz). */
  fomento_socio_id?: string;
  /** 💵🏦 Parte que pagó por transferencia (el resto de lo cobrado fue en efectivo). */
  pago_banco?: number;
  /** 📅 Día de la venta si no es hoy (YYYY-MM-DD; pedido del dueño 2026-12-03: ventas de ayer sin registrar). */
  fecha?: string;
  /** 💵 Arroz de otro socio y la plata la recibió ÉL (entra a su caja; nadie le debe a nadie). Solo de contado. */
  cobra_dueno?: boolean;
  /** 🧺 Quién lo embarcó (dueño 2026-12-04): la cuadrilla (bastante) o el estibador (poco); NADIE = se lo llevó él. */
  embarco?: "CUADRILLA" | "ESTIBADOR" | "NADIE";
  estibador?: string;
};

/** Dueño 2026-12-09: el estibador despacha a lo mucho 2 QQ y se le paga A MANO en la Caja (📦 Estibada, él cuenta cuánto
 *  despachó). Hasta 2 QQ la venta no anota estibada; más de 2 QQ la embarca la cuadrilla. Se puede cambiar en la venta. */
const QQ_ESTIBADOR_MAX = 2;

const diaEc = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
const diaCorto = (f: string) => f.split("-").reverse().slice(0, 2).join("/");

const MODOS: Array<{ modo: ModoVentaDetalle; label: string }> = [
  { modo: "DOLARES", label: "Por dólares" },
  { modo: "LIBRA", label: "Por libras" },
  { modo: "QQ", label: "Por QQ" }
];


type FormaPago = "todo" | "fiado" | "parte" | "cuenta" | "fomento";

export function VentaDetalleCard({ productos, personas, onRegistrar, onAviso, enlaceTarifas, descuentoQqDefecto = DESCUENTO_QQ_DEFECTO, duenos = [], dueno = "", onDueno, duenoPropio = "esta caja", permitirDespues = false, abiertaEl = null, medioPago }: {
  /** Apertura de la caja abierta: la venta no puede ser de antes de ese día. */
  abiertaEl?: string | null;
  /** «¿De quién es el arroz?» (caja de la Matriz): socios cuyo arroz se puede vender aquí. Vacío = no se pregunta. */
  duenos?: Array<{ id: string; name: string }>;
  dueno?: string;
  onDueno?: (id: string) => void;
  /** Nombre del dueño por defecto (la caja activa, p. ej. CEYRO). */
  duenoPropio?: string;
  /** 🕒 Ofrecer «Decidir después» (se cobra ahora y se asigna al cierre del día). Valor del dueño: "POR_ASIGNAR". */
  permitirDespues?: boolean;
  /** Descuento en $ por quintal para Consumidor Final y clientes sin el suyo. */
  descuentoQqDefecto?: number;
  /** Productos de mostrador con su tarifa por libra (0 = sin tarifa). */
  productos: ProductoDetalle[];
  /** Clientes, agricultores, fomentados y trabajadores, sin duplicar catálogos. */
  personas: PersonaVentaDetalle[];
  /** Registra la venta; true si quedó registrada (entonces se limpia la tarjeta). */
  onRegistrar: (venta: VentaDetalleRegistro) => Promise<boolean>;
  onAviso: (mensaje: string) => void;
  /** Enlace a Configuración → Tarifas por libra (null si el usuario no tiene acceso). */
  enlaceTarifas: (texto: string) => ReactNode;
  /** 💵/🏦 ¿Efectivo o transferencia? (cajas mixtas). Dueño 2026-12-09: va abajo, en «¿Cómo paga?», y solo cuando entra plata
   *  (no en fiado, a su cuenta ni a su fomento). */
  medioPago?: ReactNode;
}) {
  const [modo, setModo] = useState<ModoVentaDetalle>("DOLARES");
  const [productId, setProductId] = useState("");
  const [cantidad, setCantidad] = useState("");
  // Por dólares: libras que el cajero escribió a mano (null = las que calcula el sistema).
  const [pesoTxt, setPesoTxt] = useState<string | null>(null);
  const [compradorTexto, setCompradorTexto] = useState("");
  // Descuento por QQ de ESTA venta: vacío = el del cliente (o el por defecto); se puede cambiar.
  const [descuentoTxt, setDescuentoTxt] = useState("");
  const [enviando, setEnviando] = useState(false);
  // 📝 ¿Cómo paga? (pedido del dueño 2026-10-21): todo ahora, fiado, o una parte y el resto queda debiendo.
  const [formaPago, setFormaPago] = useState<FormaPago>("todo");
  const [faltaDueno, setFaltaDueno] = useState(false);
  // 🤝 ¿Con qué socio es el fomento? (dueño 2026-12-08: el fomento de CARLOS MOLINA es de ROVINSON pero el arroz de STALYN).
  const [fomentoCon, setFomentoCon] = useState("");
  const [pagadoTxt, setPagadoTxt] = useState("");
  // 💵🏦 Una parte en efectivo y otra por transferencia (pedido del dueño 2026-12-02).
  const [conTransferencia, setConTransferencia] = useState(false);
  const [bancoTxt, setBancoTxt] = useState("");
  // 🛒 Productos ya agregados a esta venta (el de arriba es el que se está escribiendo).
  const [lineas, setLineas] = useState<LineaVD[]>([]);
  // ✍️ Precio por unidad a mano (null = el de la tarifa). Antes era el total a mano (2026-12-03); el dueño pidió el
  // 2026-12-08 escribir el valor por QQ o por libra y que el total salga abajo.
  const [precioTxt, setPrecioTxt] = useState<string | null>(null);
  // 📅 Día de la venta (vacío = hoy). Se queda puesto para pasar varias ventas del mismo día.
  const [fecha, setFecha] = useState("");
  // 💵 ¿Quién recibió la plata? (arroz de otro socio): false = esta caja, true = el dueño del arroz.
  const [cobraDueno, setCobraDueno] = useState(false);
  useEffect(() => { setCobraDueno(false); }, [dueno]);
  // 🧺 ¿Quién lo embarcó? Se sugiere por la cantidad; el cajero lo puede cambiar.
  const [embarcoElegido, setEmbarcoElegido] = useState<"CUADRILLA" | "ESTIBADOR" | "NADIE" | null>(null);
  const [estibadores, setEstibadores] = useState<string[]>([]);
  // El estibador de turno se recuerda en el equipo (dueño 2026-12-09: quien vende no sabe quién embarcó).
  const [estibador, setEstibadorEstado] = useState(() => { try { return localStorage.getItem("bascula-erp:vd-estibador") ?? ""; } catch { return ""; } });
  const setEstibador = (v: string) => { setEstibadorEstado(v); try { localStorage.setItem("bascula-erp:vd-estibador", v); } catch { /* sin almacenamiento */ } };
  useEffect(() => {
    apiGet<Array<{ nombre: string; rol: string }>>("/labor/nombres-nomina")
      .then((r) => { const e = r.filter((x) => /ESTIBADOR/i.test(x.rol)).map((x) => x.nombre); setEstibadores(e); setEstibadorEstado((v) => v || e[0] || ""); })
      .catch(() => undefined);
  }, []);
  // 🧹 Dueño 2026-12-09: «¿De quién es el arroz?» y «¿Quién lo embarcó?» van cerrados (un renglón con «cambiar»):
  // en la caja de la Matriz siempre «Decidir después» y el embarque sale solo por la cantidad.
  const [verDueno, setVerDueno] = useState(false);
  const [verEmbarque, setVerEmbarque] = useState(false);
  const enviandoRef = useRef(false); // candado contra el doble Enter
  const productoRef = useRef<HTMLSelectElement>(null);
  const cantidadRef = useRef<HTMLInputElement>(null);
  const pillRefs = useRef<Partial<Record<ModoVentaDetalle, HTMLButtonElement | null>>>({});

  useEffect(() => { productoRef.current?.focus(); }, []);
  useEffect(() => { setPesoTxt(null); }, [cantidad, productId, modo]);
  // El precio escrito se queda al cambiar la cantidad; se borra al cambiar de producto o de modo.
  useEffect(() => { setPrecioTxt(null); }, [productId, modo]);
  const hoy = diaEc(new Date());
  const fechaMin = abiertaEl ? diaEc(new Date(abiertaEl)) : undefined;
  const otroDia = fecha !== "" && fecha !== hoy;

  const producto = productos.find((p) => p.id === productId) ?? null;
  const precioLibra = producto?.precioLibra ?? 0;
  const enQQ = modo === "QQ";
  const enDolares = modo === "DOLARES";
  const unidad = enQQ ? "QQ" : enDolares ? "$" : "lb";
  const persona = personas.find((p) => normalizarNombre(p.full_name) === normalizarNombre(compradorTexto)) ?? null;
  // 👥 Nombre que no está pero se parece a uno de la lista («LENI» → ¿Es LENIN?): dueño 2026-12-07.
  const similares = useMemo(() => (persona ? [] : parecidos(compradorTexto, personas)), [persona, compradorTexto, personas]);
  const descCliente = persona?.descuento_qq;
  const tieneFomento = Boolean(persona?.roles.some((r) => /fomento/i.test(r)));
  const puedeAbrirFomento = compradorTexto.trim().length >= 2 && !/consumidor\s*final/i.test(compradorTexto);
  const descSugerido = descCliente != null && Number.isFinite(Number(descCliente)) ? Number(descCliente) : descuentoQqDefecto;
  const descuentoQq = descuentoTxt.trim() !== "" && Number(descuentoTxt) >= 0 ? Number(descuentoTxt) : descSugerido;
  const origenDesc = descuentoTxt.trim() !== "" ? "cambiado en esta venta" : descCliente != null ? "de este cliente" : "por defecto";

  // Total reactivo: se recalcula al cambiar el producto (trae la tarifa), la
  // cantidad o el modo. Total = Cantidad × PrecioAplicado.
  const calculoTarifa = useMemo(
    () => calcularVentaDetalle({ cantidad: cantidad === "" ? 0 : Number(cantidad), precioLibra, modo, descuentoQq, librasEntregadas: pesoTxt ? Number(pesoTxt) : undefined }),
    [cantidad, precioLibra, modo, descuentoQq, pesoTxt]
  );
  // ✍️ Precio por QQ o por libra escrito a mano: manda sobre la tarifa y el total = cantidad × precio.
  const precioManual = !enDolares && precioTxt != null && precioTxt.trim() !== "" && Number(precioTxt) > 0 ? Math.round(Number(precioTxt) * 10000) / 10000 : null;
  const calculo = useMemo(() => {
    if (!calculoTarifa || precioManual == null || !(calculoTarifa.cantidad > 0)) return calculoTarifa;
    const total = Math.round(calculoTarifa.cantidad * precioManual * 100) / 100;
    return { ...calculoTarifa, total, precioAplicado: precioManual, descuento: enQQ ? Math.max(0, Math.round((calculoTarifa.precioBase - precioManual) * 100) / 100) : 0 };
  }, [calculoTarifa, precioManual, enQQ]);
  const aMano = precioManual != null && calculoTarifa != null && Math.abs(precioManual - calculoTarifa.precioAplicado) > 0.00005;
  const hayCantidad = cantidad !== "" && Number(cantidad) > 0;
  const qqEmbarque = Math.round(([...lineas.map((l) => Number(l.qq) || 0), calculo && hayCantidad ? Number(calculo.qq) || 0 : 0]).reduce((t, x) => t + x, 0) * 100) / 100;
  const embarco: "CUADRILLA" | "ESTIBADOR" | "NADIE" = embarcoElegido ?? (qqEmbarque > QQ_ESTIBADOR_MAX ? "CUADRILLA" : "NADIE");

  function cambiarModo(m: ModoVentaDetalle, enfocar: "pill" | "siguiente") {
    setModo(m);
    if (enfocar === "pill") pillRefs.current[m]?.focus();
    else (productId ? cantidadRef.current : productoRef.current)?.focus();
  }

  // Radiogroup: las flechas recorren los tres modos.
  function onKeyDownModo(e: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const actual = MODOS.findIndex((m) => m.modo === modo);
    const delta = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
    cambiarModo(MODOS[(actual + delta + MODOS.length) % MODOS.length].modo, "pill");
  }

  function onKeyDownCantidad(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") { e.preventDefault(); void registrar(); return; }
    const k = e.key.toLowerCase();
    if (!e.ctrlKey && !e.altKey && !e.metaKey && (k === "d" || k === "l" || k === "q")) {
      e.preventDefault();
      setModo(k === "q" ? "QQ" : k === "l" ? "LIBRA" : "DOLARES");
    }
  }

  // Línea que se está escribiendo (null si está vacía); avisa si está a medias.
  function lineaActual(avisar: boolean): LineaVD | null | false {
    if (!producto && !hayCantidad) return null;
    if (!producto) { if (avisar) { onAviso("Elige el producto"); productoRef.current?.focus(); } return false; }
    if (!(precioLibra > 0)) { if (avisar) onAviso("Este producto no tiene tarifa por libra configurada"); return false; }
    if (!hayCantidad) { if (avisar) { onAviso(`Digita ${enDolares ? "el monto en dólares" : enQQ ? "la cantidad en QQ" : "la cantidad en libras"}`); cantidadRef.current?.focus(); } return false; }
    if (!calculo || !(calculo.total > 0)) { if (avisar) { onAviso("El total debe ser mayor a 0"); cantidadRef.current?.focus(); } return false; }
    return { ...calculo, product_id: producto.id, producto: producto.label, modo };
  }
  function agregarLinea() {
    const l = lineaActual(true);
    if (!l) { if (l === null) onAviso("Elige el producto y la cantidad antes de agregar otro"); return; }
    setLineas((ls) => [...ls, l]);
    setProductId("");
    setCantidad("");
    setDescuentoTxt("");
    productoRef.current?.focus();
  }

  async function registrar() {
    if (enviandoRef.current) return;
    const actual = lineaActual(lineas.length === 0);
    if (actual === false) { if (lineas.length > 0) lineaActual(true); return; }
    const todas = [...lineas, ...(actual ? [actual] : [])];
    if (todas.length === 0) { onAviso("Elige el producto"); productoRef.current?.focus(); return; }
    // Cliente vacío = «Consumidor final» (pedido del dueño 2026-12-01); para fiar sí hace falta el nombre.
    const sinNombre = compradorTexto.trim().length < 2;
    if (sinNombre && formaPago !== "todo") { onAviso("Para fiar escribe el nombre de la persona que queda debiendo"); return; }
    const nombreCliente = sinNombre ? "Consumidor final" : compradorTexto.trim();
    const totalVenta = Math.round(todas.reduce((s, l) => s + l.total, 0) * 100) / 100;
    if (formaPago === "cuenta" && dueno === "POR_ASIGNAR") { setVerDueno(true); onAviso("Para cargar a su cuenta elige de quién es el arroz (no «Decidir después»)"); return; }
    if (formaPago !== "todo" && /consumidor\s*final/i.test(nombreCliente)) { onAviso("Para fiar escribe el nombre de la persona que queda debiendo"); return; }
    const pagadoAhora = formaPago === "fiado" ? 0 : formaPago === "parte" ? Math.round(Number(pagadoTxt) * 100) / 100 : undefined;
    if (formaPago === "parte" && !(Number(pagadoAhora) > 0 && Number(pagadoAhora) < totalVenta)) {
      onAviso(`Escribe cuánto pagó ahora (más de $0 y menos de ${money(totalVenta)})`); return;
    }
    const cobradoAhora = pagadoAhora ?? totalVenta;
    const pagoBanco = conTransferencia && (formaPago === "todo" || formaPago === "parte") ? Math.round(Number(bancoTxt) * 100) / 100 : 0;
    if (conTransferencia && (formaPago === "todo" || formaPago === "parte") && !(pagoBanco > 0 && pagoBanco <= cobradoAhora + 0.005)) {
      onAviso(`Escribe cuánto pagó por transferencia (más de $0 y hasta ${money(cobradoAhora)})`); return;
    }
    if (fecha !== "" && (fecha > hoy || (fechaMin && fecha < fechaMin))) {
      onAviso(fecha > hoy ? "La fecha de la venta no puede ser futura" : `La caja se abrió el ${diaCorto(fechaMin!)}: la venta no puede ser de antes`); return;
    }
    const primera = todas[0];
    if (embarco === "ESTIBADOR" && !estibador.trim()) { setVerEmbarque(true); onAviso("¿Qué estibador lo embarcó? Escribe su nombre"); return; }
    enviandoRef.current = true;
    setEnviando(true);
    try {
      const ok = await onRegistrar({
        ...primera,
        total: totalVenta,
        lineas: todas,
        ...(formaPago === "cuenta" ? { a_cuenta: "AGRICULTOR" as const } : formaPago === "fomento" ? { a_cuenta: "FOMENTO" as const, ...(fomentoCon ? { fomento_socio_id: fomentoCon } : {}) } : {}),
        ...(pagadoAhora !== undefined ? { pagado: pagadoAhora } : {}),
        ...(pagoBanco > 0 ? { pago_banco: pagoBanco } : {}),
        ...(otroDia ? { fecha } : {}),
        ...(cobraDueno && dueno && dueno !== "POR_ASIGNAR" && formaPago === "todo" ? { cobra_dueno: true } : {}),
        embarco, ...(embarco === "ESTIBADOR" ? { estibador: estibador.trim() } : {}),
        comprador: {
          full_name: persona?.full_name ?? nombreCliente,
          ...(persona?.customer_id ? { customer_id: persona.customer_id } : {}),
          ...(persona?.farmer_id ? { farmer_id: persona.farmer_id } : {}),
          ...(persona?.staff_id ? { staff_id: persona.staff_id } : {}),
          ...(persona?.worker_key ? { worker_key: persona.worker_key } : {})
        }
      });
      if (ok) {
        setEmbarcoElegido(null);
        setVerDueno(false);
        setVerEmbarque(false);
        setModo("DOLARES");
        setProductId("");
        setCantidad("");
        setCompradorTexto("");
        setDescuentoTxt("");
        setFormaPago("todo");
        setFomentoCon("");
        setPagadoTxt("");
        setConTransferencia(false);
        setBancoTxt("");
        setLineas([]);
        // La fecha y «quién recibió la plata» son de ESTA venta: la próxima empieza en hoy y en esta caja
        // (2026-12-03: una venta de hoy quedó con la fecha de ayer porque la fecha se quedaba puesta).
        setFecha("");
        setCobraDueno(false);
        productoRef.current?.focus();
      }
    } finally {
      enviandoRef.current = false;
      setEnviando(false);
    }
  }

  return (
    <form className="formPanel vdCard" noValidate onSubmit={(e) => { e.preventDefault(); void registrar(); }}>
      {/* 🏷️ Inicial de la caja que registra la venta (dueño 2026-12-10: «para saber de qué casa sale esa venta»). */}
      <h2 className="vdCard__titulo" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>🛒 Venta Detalle
        {!/^(esta caja|la Matriz|este accionista)$/.test(duenoPropio) && (
          <span title={`Esta venta se registra en la caja de ${duenoPropio}`} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 600, padding: "2px 10px 2px 2px", borderRadius: 999, background: "#ecfdf5", border: "1px solid #86efac", color: "#14532d" }}>
            <b style={{ display: "inline-grid", placeItems: "center", width: 26, height: 26, borderRadius: "50%", background: "#16a34a", color: "#fff", fontSize: 15 }}>{duenoPropio.trim().charAt(0).toUpperCase()}</b>
            Caja de {duenoPropio}
          </span>
        )}
      </h2>

      {/* 👤 El cliente va primero (pedido del dueño 2026-12-04). */}
      <label>
        <span>Cliente <small className="muted" style={{ fontWeight: 400 }}>(vacío = Consumidor final)</small></span>
        <input name="cliente" list="venta-detalle-personas" value={compradorTexto} autoComplete="off"
          placeholder="Consumidor final · o busque agricultor, fomentado o trabajador"
          onChange={(e) => { setCompradorTexto(e.target.value); setDescuentoTxt(""); }} />
        <datalist id="venta-detalle-personas">
          {personas.map((p) => <option key={p.key} value={p.full_name} label={p.roles.join(" · ")} />)}
        </datalist>
      </label>
      {persona && <p className="vdPersona">{persona.roles.join(" · ")}{persona.phone ? ` · ${persona.phone}` : ""}</p>}
      {!persona && compradorTexto.trim().length >= 2 && !/consumidor\s*final/i.test(compradorTexto) && (similares.length > 0 ? (
        <p className="vdCard__aviso">
          ⚠️ «{compradorTexto.trim().toUpperCase()}» no está en la lista. ¿Es {similares.map((p, i) => (
            <Fragment key={p.key}>{i ? " o " : ""}<button type="button" className="linkBtn"
              onClick={() => { setCompradorTexto(p.full_name); setDescuentoTxt(""); }}>{p.full_name}</button></Fragment>
          ))}? Si es otra persona, siga: se guardará como cliente nuevo.
        </p>
      ) : (
        <p className="vdCard__precio">Nombre nuevo: se guardará en el directorio al registrar la venta.</p>
      ))}


      <div className="vdModo" role="radiogroup" aria-label="Unidad de venta" onKeyDown={onKeyDownModo}>
        {MODOS.map((m) => (
          <button key={m.modo} type="button" role="radio" aria-checked={modo === m.modo}
            ref={(el) => { pillRefs.current[m.modo] = el; }}
            tabIndex={modo === m.modo ? 0 : -1}
            className={`vdModo__pill ${modo === m.modo ? "is-activo" : ""}`}
            onClick={() => cambiarModo(m.modo, "siguiente")}>
            {m.label}
          </button>
        ))}
      </div>
      <p className="vdCard__ayuda">
        La venta descuenta inventario y registra Caja en una sola operación. {enDolares
          ? <>Escriba cuánto dinero pide el cliente y el sistema calcula las libras enteras. Si entrega otra cantidad, cámbiela en el peso.</>
          : enQQ
          ? <>Por QQ se cobra el quintal a <strong>{money(descuentoQq)} menos</strong> del precio base ({origenDesc}).</>
          : <>Por libra se cobra la tarifa base.</>}
      </p>

      <label>
        <span>Producto</span>
        <select ref={productoRef} name="product_id" value={productId} onChange={(e) => setProductId(e.target.value)}>
          <option value="">Seleccione</option>
          {productos.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </label>

      <div className="vdCard__fila">
        <label>
          <span>{enDolares ? "Monto solicitado ($)" : `Cantidad (${enQQ ? "QQ" : "Libras"})`}</span>
          <input ref={cantidadRef} name="cantidad" type="number" inputMode="decimal" min="0" step="any"
            value={cantidad} placeholder="0" autoComplete="off"
            onChange={(e) => setCantidad(e.target.value)}
            onKeyDown={onKeyDownCantidad} />
        </label>
        <label>
          <span>{enDolares ? "Peso a entregar (libras)" : `Precio $ por ${enQQ ? "QQ" : "libra"}`}</span>
          {enDolares ? (
            <input name="peso_entregar" type="number" inputMode="decimal" min="0" step="any" autoComplete="off" placeholder="0"
              value={pesoTxt ?? (calculo && hayCantidad ? String(calculo.libras) : "")}
              onChange={(e) => setPesoTxt(e.target.value)}
              onBlur={() => { if (pesoTxt === "") setPesoTxt(null); }}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void registrar(); } }} />
          ) : (
            <input name="precio_unidad" className={`vdTotal ${aMano ? "is-amano" : ""}`} type="number" inputMode="decimal" min="0" step="any" autoComplete="off"
              title="El de la tarifa: puedes escribir otro valor"
              value={precioTxt ?? (calculoTarifa && calculoTarifa.precioAplicado > 0 ? String(calculoTarifa.precioAplicado) : "")} placeholder="0.00"
              onChange={(e) => setPrecioTxt(e.target.value)}
              onBlur={() => { if (precioTxt === "") setPrecioTxt(null); }}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void registrar(); } }} />
          )}
        </label>
      </div>

      {aMano && calculoTarifa && (
        <p className="vdCard__precio vdCard__amano">
          ✍️ Precio a mano: con la tarifa eran <b>{formatoPrecio(calculoTarifa.precioAplicado)}/{enQQ ? "QQ" : "lb"}</b> ({money(calculoTarifa.total)}).{" "}
          <button type="button" className="btnGhost" onClick={() => setPrecioTxt(null)}>Volver a la tarifa</button>
        </p>
      )}
      {!enDolares && calculo && hayCantidad && (
        <p className="vdCard__total" aria-live="polite">
          Total a cobrar: <strong>{money(calculo.total)}</strong>
          <small> = {formatoCantidad(calculo.cantidad, 3)} {enQQ ? "QQ" : "lb"} × {formatoPrecio(calculo.precioAplicado)}</small>
        </p>
      )}
      {producto && calculo && (
        <p className="vdCard__precio">
          Precio aplicado: <strong>{formatoPrecio(calculo.precioAplicado)}/{enQQ ? "QQ" : "lb"}</strong>
          {enQQ && !aMano && <> (base {formatoPrecio(calculo.precioBase)} − {money(calculo.descuento)} {origenDesc})</>}{aMano && <> (escrito a mano)</>} ·{" "}
          {enlaceTarifas("Editar tarifa en Configuración") ?? "tarifa configurada en Administración."}
        </p>
      )}
      {producto && !calculo && (
        <p className="vdCard__aviso">
          Este producto no tiene tarifa por libra configurada. Un administrador puede definirla en
          Configuración → Tarifas por libra. {enlaceTarifas("Definir tarifa")}
        </p>
      )}

      {lineas.length > 0 && (
        <div className="vdLineas">
          <span className="vdLineas__tit">🛒 Productos de esta venta</span>
          {lineas.map((l, i) => (
            <div key={i} className="vdLineas__fila">
              <span><b>{l.producto}</b> · {l.libras.toFixed(2)} lb ({formatoCantidad(l.qq)} QQ)</span>
              <b>{money(l.total)}</b>
              <button type="button" className="btnGhost" aria-label={`Quitar ${l.producto}`} onClick={() => setLineas(lineas.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
        </div>
      )}
      <button type="button" className="vdAgregar" onClick={agregarLinea}>➕ Agregar otro producto a esta venta</button>

      {enQQ && (
        <label>
          <span>Descuento por QQ $ <small className="muted" style={{ fontWeight: 400 }}>({origenDesc})</small></span>
          <input name="descuento_qq" type="number" inputMode="decimal" min="0" step="0.01" autoComplete="off"
            value={descuentoTxt} placeholder={descSugerido.enReal()}
            onChange={(e) => setDescuentoTxt(e.target.value)} />
        </label>
      )}

      {producto && calculo && hayCantidad && (
        <div className="vdResumen">
          <div className="vdResumen__titulo">💰 RESUMEN DE VENTA</div>
          <div className="vdResumen__grid">
            <div>
              <div className="vdResumen__k">Cantidad</div>
              <div className="vdResumen__v">{enDolares ? `${money(calculo.total)} solicitados` : enQQ ? `${formatoCantidad(calculo.qq)} QQ` : `${calculo.libras.toFixed(3)} libras`}</div>
            </div>
            <div>
              <div className="vdResumen__k">Equivalencia</div>
              <div className="vdResumen__v vdResumen__v--sec">
                {enQQ ? `${calculo.libras.toFixed(3)} libras` : `${enDolares ? formatoCantidad(calculo.libras, 3) : calculo.libras.toFixed(3)} lb · ${formatoCantidad(calculo.qq)} QQ`}
              </div>
            </div>
          </div>
          <div className="vdResumen__total">
            <div className="vdResumen__k">{enDolares
              ? `Se entregan ${formatoCantidad(calculo.libras, 3)} lb · tarifa ${formatoPrecio(calculo.precioAplicado)}/lb`
              : `Total a cobrar · ${formatoCantidad(calculo.cantidad)} ${unidad} × ${formatoPrecio(calculo.precioAplicado)}`}</div>
            <div className="vdResumen__monto">{money(calculo.total)}</div>
          </div>
        </div>
      )}

      {lineas.length > 0 && (() => {
        const total = Math.round(([...lineas.map((l) => l.total), calculo && hayCantidad && producto ? calculo.total : 0]).reduce((s, x) => s + x, 0) * 100) / 100;
        const n = lineas.length + (calculo && hayCantidad && producto ? 1 : 0);
        return <div className="vdTotalGeneral"><span>🛒 Total de la venta ({n} productos)</span><b>{money(total)}</b></div>;
      })()}

      {/* 🤝 ¿De quién es el arroz? Al final, antes de registrar (pedido del dueño 2026-10-21). */}
      {/* Dueño 2026-12-09: no se muestra. En CEYRO va a «asignar después»; en la caja de un socio, a ese socio.
         Solo se abre si se carga a cuenta/fomento (hace falta saber el dueño). */}
      {duenos.length > 0 && onDueno && (verDueno || dueno !== "POR_ASIGNAR") && (
        <div className={`cj-dequien ${dueno ? "is-socio" : ""}`}>
          <span className="cj-dequien__tit">¿De quién es el arroz?</span>
          <div className="cj-dequien__ops">
            <button type="button" className={`cj-dequien__op ${!dueno ? "is-on" : ""}`} onClick={() => onDueno("")}>🏭 De {duenoPropio}</button>
            {duenos.map((a) => (
              <button key={a.id} type="button" className={`cj-dequien__op ${dueno === a.id ? "is-on" : ""}`} onClick={() => onDueno(a.id)}>🤝 De {a.name}</button>
            ))}
            {permitirDespues && (
              <button type="button" className={`cj-dequien__op ${dueno === "POR_ASIGNAR" ? "is-on" : ""}`} onClick={() => { onDueno("POR_ASIGNAR"); if (formaPago === "cuenta") setFormaPago("todo"); }}>🕒 Decidir después</button>
            )}
          </div>
          {dueno === "POR_ASIGNAR" && (
            <small className="cj-dequien__info">
              Lo que pague entra ahora a esta caja y el arroz <b>todavía no sale de ningún inventario</b>. Al cierre del día (o cuando se sepa)
              lo asignas arriba en «🕒 Ventas por asignar»: si es de un socio, {duenoPropio} le debe lo cobrado y, si quedó debiendo, la deuda del
              cliente pasa a ese socio.
            </small>
          )}
          {dueno && dueno !== "POR_ASIGNAR" && (() => {
            const socio = duenos.find((a) => a.id === dueno)?.name ?? "el socio";
            const puede = formaPago === "todo";
            const suyo = cobraDueno && puede;
            // 📝 Fiado (dueño 2026-12-08): nadie recibió plata; el cliente le queda debiendo al dueño del arroz.
            const sinPlata = formaPago === "fiado" || formaPago === "cuenta" || formaPago === "fomento";
            return (
              <>
                <span className="cj-dequien__tit">¿Quién recibió la plata?</span>
                <div className="cj-dequien__ops">
                  <button type="button" className={`cj-dequien__op ${!suyo && !sinPlata ? "is-on" : ""}`}
                    onClick={() => { setCobraDueno(false); if (sinPlata) setFormaPago("todo"); }}>💵 Entró a esta caja ({duenoPropio})</button>
                  <button type="button" className={`cj-dequien__op ${suyo ? "is-on" : ""}`}
                    title={formaPago === "parte" ? "Solo cuando paga todo de contado" : undefined}
                    onClick={() => { if (formaPago === "parte") { onAviso("«La recibió el socio» es solo cuando paga todo de contado."); return; } setFormaPago("todo"); setCobraDueno(true); }}>💵 La recibió {socio}</button>
                  <button type="button" className={`cj-dequien__op ${sinPlata ? "is-on" : ""}`}
                    onClick={() => { setCobraDueno(false); if (!sinPlata) setFormaPago("fiado"); }}>📝 Nadie: quedó fiado</button>
                </div>
                <small className="cj-dequien__info">
                  {sinPlata
                    ? formaPago === "fiado"
                      ? <>No entra plata a ninguna caja. El arroz sale del inventario de <b>{socio}</b> y el cliente <b>le queda debiendo a {socio}</b> (Por Cobrar de {socio}). Escribe abajo el nombre de quien queda debiendo.</>
                      : <>No entra plata a ninguna caja. El arroz sale del inventario de <b>{socio}</b> y se carga {formaPago === "fomento" ? "a su fomento" : "a su cuenta de agricultor"}.</>
                    : suyo
                      ? <>El arroz sale del inventario de <b>{socio}</b>, como venta suya. La plata que recibió {socio} queda <b>⏳ por confirmar</b> en su Por Cobrar hasta que el encargado diga a qué caja entró.</>
                      : formaPago === "parte"
                        ? <>El arroz sale del inventario de <b>{socio}</b>. Lo que pagó queda <b>⏳ por confirmar</b> en Por Cobrar de {socio}; lo que falta, el cliente <b>le queda debiendo a {socio}</b>.</>
                        : <>El arroz sale del inventario de <b>{socio}</b> y la venta es suya. Lo que pague queda <b>⏳ por confirmar</b> en Por Cobrar de {socio}
                          {" "}hasta que el encargado diga a qué caja entró (no suma a esta gaveta).</>}
                </small>
              </>
            );
          })()}
        </div>
      )}

      {/* 🧺 ¿Quién lo embarcó? (dueño 2026-12-04): bastante → cuadrilla; poco, por unidades → estibador. Se le paga la estibada. */}
      {/* Dueño 2026-12-09: no se muestra. Hasta 2 QQ nada (el estibador se paga a mano); más de 2 QQ, la cuadrilla. */}
      {(verEmbarque || (qqEmbarque > 0 && embarco === "ESTIBADOR" && !estibador.trim())) && (
      <div className="vdPago">
        <span className="vdPago__tit">¿Quién lo embarcó?</span>
        <div className="vdPago__ops" role="radiogroup" aria-label="Quién lo embarcó">
          {([["CUADRILLA", "👷 Cuadrilla"], ["ESTIBADOR", "🧍 Estibador"], ["NADIE", "🚶 Se lo llevó él"]] as const).map(([k, t]) => (
            <button key={k} type="button" role="radio" aria-checked={embarco === k} className={embarco === k ? "is-on" : ""} onClick={() => setEmbarcoElegido(k)}>{t}</button>
          ))}
        </div>
        {embarco === "ESTIBADOR" && (
          <label className="vdPago__monto">
            <span>¿Qué estibador?</span>
            <input list="vd-estibadores" value={estibador} onChange={(e) => setEstibador(e.target.value.toUpperCase())} placeholder="Nombre del estibador" />
            <datalist id="vd-estibadores">{estibadores.map((n) => <option key={n} value={n} />)}</datalist>
          </label>
        )}
        {embarco !== "NADIE" && qqEmbarque > 0 && (
          <p className="vdPago__info">Se le paga la estibada a {embarco === "CUADRILLA" ? "la cuadrilla" : estibador || "el estibador"} por {qqEmbarque} QQ.{embarcoElegido ? "" : ` (Sugerido: más de ${QQ_ESTIBADOR_MAX} QQ la cuadrilla; menos, al estibador se le paga a mano en 📦 Estibada.)`}</p>
        )}
      </div>
      )}

      {/* 📝 ¿Cómo paga? Fiado o una parte: lo que falta queda Por Cobrar del dueño del arroz, a nombre del cliente. */}
      <div className="vdPago">
        <span className="vdPago__tit">¿Cómo paga?</span>
        <div className="vdPago__ops" role="radiogroup" aria-label="Cómo paga">
          {([["todo", "💵 Pagó todo"], ["fiado", "📝 Fiado (paga después)"], ["parte", "💵📝 Pagó una parte"],
            ...(persona?.farmer_id ? [["cuenta", "🌾 A su cuenta de agricultor"]] : []),
            // 🌱 Sin fomento todavía: se le abre uno solo al guardar (dueño 2026-12-04, FELIPE SALTO).
            ...(tieneFomento ? [["fomento", "🌱 Cargar a su fomento"]] : puedeAbrirFomento ? [["fomento", "🌱 Abrir fomento y cargar"]] : [])] as Array<[FormaPago, string]>).map(([k, t]) => (
            <button key={k} type="button" role="radio" aria-checked={formaPago === k} className={formaPago === k ? "is-on" : ""}
              style={k === "cuenta" && dueno === "POR_ASIGNAR" ? { opacity: 0.55 } : undefined}
              onClick={() => {
                // 2026-12-08 (VALENTIN BANCHON): apagado no decía nada en el celular. Ahora avisa a la vista.
                if (k === "cuenta" && dueno === "POR_ASIGNAR") { setFaltaDueno(true); setVerDueno(true); onAviso("Para cargarlo a su cuenta, primero elige de quién es el arroz (no «Decidir después»)."); return; }
                setFormaPago(k);
              }}>{t}</button>
          ))}
        </div>
        {dueno === "POR_ASIGNAR" && faltaDueno && persona?.farmer_id && formaPago !== "fomento" && (() => {
          // Con quién tiene el fomento (del directorio: «Agricultor · Fomento con X»).
          const con = (persona?.roles.find((r) => /fomento con/i.test(r)) ?? "").replace(/^.*fomento con\s*/i, "");
          const socios = duenos.filter((a) => con.split(" y ").some((n) => n.trim().toUpperCase() === a.name.trim().toUpperCase()));
          return (
            <p className="vdPago__info" style={{ color: "#b45309" }}>
              🌱 Para cargarlo a su {tieneFomento ? "fomento" : "cuenta"}, elige arriba <b>de quién es el arroz</b> (con «🕒 Decidir después» no se puede).
              {socios.map((a) => (
                <button key={a.id} type="button" style={{ marginLeft: 8 }} onClick={() => { onDueno?.(a.id); setFaltaDueno(false); if (tieneFomento) setFormaPago("fomento"); }}>
                  🤝 Es arroz de {a.name}
                </button>
              ))}
            </p>
          );
        })()}
        {formaPago === "parte" && (
          <label className="vdPago__monto">
            <span>¿Cuánto pagó ahora?</span>
            <input type="number" inputMode="decimal" min="0" step="0.01" value={pagadoTxt} placeholder="0.00" onChange={(e) => setPagadoTxt(e.target.value)} />
          </label>
        )}
        {medioPago && (formaPago === "todo" || formaPago === "parte") && <div style={{ marginTop: 8 }}>{medioPago}</div>}
        {(formaPago === "todo" || formaPago === "parte") && (() => {
          const totalVenta = Math.round(([...lineas.map((l) => l.total), calculo && hayCantidad ? calculo.total : 0]).reduce((s, x) => s + x, 0) * 100) / 100;
          const cobra = formaPago === "parte" ? Math.max(0, Math.min(Number(pagadoTxt) || 0, totalVenta)) : totalVenta;
          const banco = Math.max(0, Math.min(Number(bancoTxt) || 0, cobra));
          return (
            <div className="vdPago__mixto">
              <label className="vdPago__check">
                <input type="checkbox" checked={conTransferencia} onChange={(e) => { setConTransferencia(e.target.checked); if (!e.target.checked) setBancoTxt(""); }} />
                <span>💵🏦 Pagó una parte en efectivo y otra por transferencia</span>
              </label>
              {conTransferencia && (
                <>
                  <label className="vdPago__monto">
                    <span>¿Cuánto por transferencia?</span>
                    <input type="number" inputMode="decimal" min="0" step="0.01" value={bancoTxt} placeholder="0.00" onChange={(e) => setBancoTxt(e.target.value)} />
                  </label>
                  {cobra > 0 && (
                    <p className="vdPago__info">
                      💵 En efectivo <b>{money(Math.round((cobra - banco) * 100) / 100)}</b> · 🏦 Por transferencia <b>{money(banco)}</b>
                      {Number(bancoTxt) > cobra + 0.005 ? <> · <b style={{ color: "#b91c1c" }}>la transferencia pasa de {money(cobra)}</b></> : null}
                    </p>
                  )}
                </>
              )}
            </div>
          );
        })()}
        {(formaPago === "cuenta" || formaPago === "fomento") && (
          <p className="vdPago__info">
            {formaPago === "cuenta"
              ? <>No entra plata a la caja: se <b>descuenta de lo que se le debe</b> a {compradorTexto.trim() || "este agricultor"} (o de su próxima liquidación), en las cuentas de {dueno && dueno !== "POR_ASIGNAR" ? duenos.find((a) => a.id === dueno)?.name : duenoPropio}.</>
              : (() => {
                // 🌱 Con quién tiene el fomento (el servidor elige primero el del dueño del arroz y si no, el del otro socio).
                // 🕒 Asignar después: el arroz se decide al cierre; aquí solo se dice a qué fomento va.
                if (dueno === "POR_ASIGNAR") {
                  const socios0 = (persona?.roles.find((r) => /fomento con /i.test(r)) ?? "").replace(/^.*fomento con /i, "").split(" y ").map((x) => x.trim()).filter(Boolean);
                  const el = fomentoCon ? duenos.find((a) => a.id === fomentoCon)?.name : socios0[0];
                  return <>No entra plata a la caja: se <b>suma a su fomento</b>{el ? <> con {el}</> : tieneFomento ? null : <> (se le abre uno)</>}. De quién es el arroz se decide al cierre en «🕒 Por asignar».</>;
                }
                const nomDueno = (dueno && dueno !== "POR_ASIGNAR" ? duenos.find((a) => a.id === dueno)?.name : duenoPropio) ?? "";
                const socios = (persona?.roles.find((r) => /fomento con /i.test(r)) ?? "").replace(/^.*fomento con /i, "").split(" y ").map((x) => x.trim()).filter(Boolean);
                const elegido = fomentoCon ? duenos.find((a) => a.id === fomentoCon)?.name : undefined;
                const tieneCon = elegido ? socios.some((x) => x.toUpperCase() === elegido.toUpperCase()) : false;
                const con = elegido ?? socios.find((x) => x.toUpperCase() === nomDueno.toUpperCase()) ?? socios[0];
                const quien = compradorTexto.trim() || "esta persona";
                // 🤝 Elegir el socio del fomento (si no, el servidor busca primero el del dueño del arroz).
                const selector = duenos.length > 1 ? (
                  <span style={{ display: "block", marginBottom: 6 }}>
                    🤝 <b>¿Con qué socio es el fomento?</b>{" "}
                    <button type="button" className={`cj-dequien__op ${!fomentoCon ? "is-on" : ""}`} onClick={() => setFomentoCon("")}>Automático</button>
                    {duenos.map((a) => (
                      <button key={a.id} type="button" className={`cj-dequien__op ${fomentoCon === a.id ? "is-on" : ""}`} onClick={() => setFomentoCon(a.id)}>{a.name}</button>
                    ))}
                  </span>
                ) : null;
                const cruce = con && con.toUpperCase() !== nomDueno.toUpperCase()
                  ? <> El arroz sale de {nomDueno} y {con} le queda debiendo ese valor (Por Cobrar / Por Pagar entre socios).</> : null;
                if (elegido && !tieneCon) return <>{selector}{quien} <b>no tiene fomento con {elegido}</b>: al guardar se le <b>abre uno con {elegido}</b> y este arroz queda como su primera entrega. No entra plata a la caja.{cruce}</>;
                if (!tieneFomento) return <>{selector}{quien} <b>todavía no tiene fomento</b>: al guardar se le <b>abre uno con {nomDueno || "el dueño del arroz"}</b> y este arroz queda como su primera entrega. No entra plata a la caja. Después completa las cuadras en Fomentos.</>;
                if (!con) return <>{selector}No entra plata a la caja: se <b>suma a su fomento</b>.</>;
                return <>{selector}No entra plata a la caja: se <b>suma al fomento de {quien} con {con}</b>.{cruce}</>;
              })()}
          </p>
        )}
        {(formaPago === "fiado" || formaPago === "parte") && (calculo || lineas.length > 0) && (() => {
          const totalVenta = Math.round(([...lineas.map((l) => l.total), calculo && hayCantidad ? calculo.total : 0]).reduce((s, x) => s + x, 0) * 100) / 100;
          const pagaAhora = formaPago === "fiado" ? 0 : Math.max(0, Math.min(Number(pagadoTxt) || 0, totalVenta));
          const nombreDueno = dueno === "POR_ASIGNAR" ? "quien se le asigne el arroz" : dueno ? duenos.find((a) => a.id === dueno)?.name : duenoPropio;
          return (
            <p className="vdPago__info">
              {pagaAhora > 0 ? <>Paga ahora <b>{money(pagaAhora)}</b> · </> : null}
              <b>{compradorTexto.trim() || "El cliente"}</b> queda debiendo <b>{money(Math.round((totalVenta - pagaAhora) * 100) / 100)}</b> a {nombreDueno} (Por Cobrar).
            </p>
          );
        })()}
      </div>

      {/* 📅 Venta de otro día (pedido del dueño 2026-12-03): la caja, la venta y la salida de inventario quedan en ese día. */}
      <div className={`vdFecha ${otroDia ? "is-otro" : ""}`}>
        <label>
          <span>📅 Fecha de la venta</span>
          <input type="date" name="fecha_venta" value={fecha || hoy} max={hoy} min={fechaMin}
            onChange={(e) => setFecha(e.target.value === hoy ? "" : e.target.value)} />
        </label>
        {otroDia
          ? <small>Se registra con fecha <b>{diaCorto(fecha)}</b> (solo esta venta; la próxima vuelve a hoy). <button type="button" className="btnGhost" onClick={() => setFecha("")}>Volver a hoy</button></small>
          : <small>Hoy. Si la venta fue otro día, cámbiala aquí.</small>}
      </div>

      <button className="primary vdCard__boton" type="submit" disabled={enviando}>
        {enviando ? "Registrando…" : otroDia ? `✓ Registrar venta del ${diaCorto(fecha)}` : "✓ Registrar venta detalle"}
      </button>
      <p className="vdCard__atajos">Enter registra · D dólares · L libras · Q quintales</p>
    </form>
  );
}
