import { cantidad } from "../format";

// 📋 PLAN DEL DÍA (paso 3 del arreglo de pedidos, dueño 2026-12-08). Para los pedidos pendientes SIN preparar, en el orden
// de la cola («el que llegue primero»), dice de una vez qué hay que hacer en la piladora: qué sacos ENSACAR, qué bultos
// abrir para REENSACAR, qué TRAER de allá y cuánto PILAR. Es el mismo orden que al preparar (servidor,
// descontarInventarioPreparacion + services/reensacado.ts), pero simulando todos los pedidos uno tras otro:
//   ✅ bultos listos de la marca y peso (piladora, luego allá) → suelto de la piladora → suelto de allá → 🔁 bultos de otra
//   marca u otro peso del mismo arroz (primero lo que no esperan los pedidos que siguen, los sacos más grandes, la misma
//   marca; bultos enteros: lo que sobra queda suelto) → 🌾 lo que falta hay que pilarlo.
// Solo pantalla: no guarda nada.

type ItemPlan = {
  product_id?: string | null;
  product_name: string;
  product_type?: string | null;
  inventory_product_id?: string | null;
  quantity: number | string;
  peso_saco?: number | null;
  presentation_name?: string | null;
};
export type PedidoPlan = {
  id: string;
  order_number?: string | null;
  customer_name?: string | null;
  delivery_date?: string | null;
  created_at?: string | null;
  prepared_at?: string | null;
  accionista_id?: string | null;
  accionista_name?: string | null;
  accionista_tipo?: string | null;
  items: ItemPlan[];
  stock_dueno?: Record<string, number> | null;
  alla_dueno?: Array<{ product_id: string; bodega: string; qq: number }> | null;
  llenos_dueno?: Array<{ product_id: string; peso: number; qq: number; externo?: boolean }> | null;
};
type SacoPlan = { product_id?: string | null; peso_lb?: number | string | null; stock: number | string; categoria?: string | null; activo?: boolean; tipo: string };

export type PlanBase = {
  baseId: string;
  nombre: string;
  listos: Array<{ marca: string; peso: number; qq: number; alla: boolean }>;
  ensacar: Array<{ brandId: string; marca: string; peso: number; qq: number; sacos: number }>;
  reensacar: Array<{ marca: string; peso: number; qq: number; bultos: number }>;
  traerAlla: Array<{ donde: string; qq: number }>;
  sueltoUsado: number;
  pilar: number;
  esperan: string[];
};
export type PlanDueno = { accionistaId: string; nombre: string; esMatriz: boolean; pedidos: number; bases: PlanBase[] };

const EPS = 0.001;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** Igual que el resto de la pantalla (`enReal`): 2 decimales y hasta 4 si los tiene. */
const fmt = (n: number) => cantidad(n);

/** Lógica pura (sin React), para poder probarla. */
export function calcularPlanDelDia(pedidos: PedidoPlan[], h: {
  baseDe: (it: ItemPlan) => string | null;
  pesoDe: (it: ItemPlan) => number | null;
  baseDeMarca: (productId: string) => string | null;
  nombreDe: (productId: string) => string;
}): PlanDueno[] {
  const pendientes = pedidos.filter((o) => !o.prepared_at)
    .map((o, i) => ({ o, i }))
    .sort((a, b) => (a.o.delivery_date || "9999-12-31").slice(0, 10).localeCompare((b.o.delivery_date || "9999-12-31").slice(0, 10))
      || String(a.o.created_at ?? "").localeCompare(String(b.o.created_at ?? "")) || a.i - b.i)
    .map((x) => x.o);
  const porDueno = new Map<string, PedidoPlan[]>();
  for (const o of pendientes) {
    const k = o.accionista_id ?? "";
    porDueno.set(k, [...(porDueno.get(k) ?? []), o]);
  }
  const salida: PlanDueno[] = [];
  for (const [accionistaId, ordenes] of porDueno) {
    if (!ordenes.some((o) => o.stock_dueno)) continue; // sin datos del dueño (sin conexión): no se puede planear
    // Lo que tiene el dueño: suelto en la piladora y allá (por arroz base) y bultos llenos (por marca y peso).
    const suelto = new Map<string, number>();
    const alla = new Map<string, Array<{ donde: string; qq: number }>>();
    for (const o of ordenes) {
      for (const it of o.items) {
        const b = h.baseDe(it);
        if (!b || suelto.has(b) || !o.stock_dueno) continue;
        const lista = (o.alla_dueno ?? []).filter((x) => x.product_id === b && Number(x.qq) > EPS).map((x) => ({ donde: x.bodega.replace(/^Allá:\s*/i, ""), qq: r3(Number(x.qq)) }));
        const enAlla = lista.reduce((s, x) => s + x.qq, 0);
        suelto.set(b, Math.max(0, r3(Number(o.stock_dueno[b] ?? 0) - enAlla)));
        alla.set(b, lista);
      }
    }
    const bolsaPil = new Map<string, number>();
    const bolsaAlla = new Map<string, number>();
    for (const x of ordenes.find((o) => o.llenos_dueno)?.llenos_dueno ?? []) {
      const k = `${x.product_id}|${Number(x.peso)}`;
      const bolsa = x.externo ? bolsaAlla : bolsaPil;
      bolsa.set(k, r3((bolsa.get(k) ?? 0) + Math.max(0, Number(x.qq))));
    }
    // Renglones de todos los pedidos, y lo que piden los que siguen (para no dejarles faltante al reensacar).
    const lineas = ordenes.map((o) => o.items.map((it) => {
      const peso = h.pesoDe(it);
      const brandId = peso && it.product_id ? String(it.product_id) : null;
      return { it, base: h.baseDe(it), brandId, peso, k: brandId && peso ? `${brandId}|${peso}` : null, qq: r3(Number(it.quantity) || 0), marca: it.product_name };
    }));
    const demandaDespues = new Map<string, number>();
    for (const ls of lineas) for (const l of ls) if (l.k) demandaDespues.set(l.k, r3((demandaDespues.get(l.k) ?? 0) + l.qq));

    const bases = new Map<string, PlanBase>();
    const planDe = (baseId: string): PlanBase => {
      const p = bases.get(baseId) ?? { baseId, nombre: h.nombreDe(baseId), listos: [], ensacar: [], reensacar: [], traerAlla: [], sueltoUsado: 0, pilar: 0, esperan: [] };
      bases.set(baseId, p);
      return p;
    };
    const sumar = <T extends { qq: number }>(arr: T[], igual: (x: T) => boolean, nuevo: T, extra?: (x: T) => void) => {
      const x = arr.find(igual);
      if (x) { x.qq = r3(x.qq + nuevo.qq); extra?.(x); } else arr.push(nuevo);
    };

    ordenes.forEach((o, oi) => {
      const ls = lineas[oi];
      for (const l of ls) if (l.k) demandaDespues.set(l.k, r3((demandaDespues.get(l.k) ?? 0) - l.qq));
      const marcasDelPedido = new Set(ls.map((l) => l.brandId).filter((x): x is string => Boolean(x)));
      const resta = ls.map((l) => l.qq);
      // 1) Bultos listos de la marca y peso de cada renglón (piladora, luego allá).
      ls.forEach((l, i) => {
        if (!l.k || !l.base || !l.peso) return;
        for (const [bolsa, enAlla] of [[bolsaPil, false], [bolsaAlla, true]] as const) {
          const t = r3(Math.min(resta[i], bolsa.get(l.k) ?? 0));
          if (t <= EPS) continue;
          bolsa.set(l.k, r3((bolsa.get(l.k) ?? 0) - t));
          resta[i] = r3(resta[i] - t);
          sumar(planDe(l.base).listos, (x) => x.marca === l.marca && x.peso === l.peso && x.alla === enAlla, { marca: l.marca, peso: l.peso, qq: t, alla: enAlla });
          if (enAlla) sumar(planDe(l.base).traerAlla, (x) => x.donde === "bultos llenos", { donde: "bultos llenos", qq: t });
        }
      });
      // 2) El resto, renglón por renglón: suelto → allá → reensacar → pilar. Lo que no salió de bultos listos se ensaca.
      ls.forEach((l, i) => {
        if (!l.base) return;
        const p = planDe(l.base);
        if (l.brandId && l.peso && resta[i] > EPS) {
          sumar(p.ensacar, (x) => x.brandId === l.brandId && x.peso === l.peso,
            { brandId: l.brandId, marca: l.marca, peso: l.peso, qq: resta[i], sacos: Math.ceil((resta[i] * 100) / l.peso - 1e-6) },
            (x) => { x.sacos += Math.ceil((resta[i] * 100) / (l.peso ?? 1) - 1e-6); });
        }
        const s = r3(Math.min(resta[i], suelto.get(l.base) ?? 0));
        if (s > EPS) { suelto.set(l.base, r3((suelto.get(l.base) ?? 0) - s)); resta[i] = r3(resta[i] - s); p.sueltoUsado = r3(p.sueltoUsado + s); }
        for (const x of alla.get(l.base) ?? []) {
          if (resta[i] <= EPS) break;
          const t = r3(Math.min(resta[i], x.qq));
          if (t <= EPS) continue;
          x.qq = r3(x.qq - t); resta[i] = r3(resta[i] - t);
          sumar(p.traerAlla, (y) => y.donde === x.donde, { donde: x.donde, qq: t });
        }
        if (resta[i] > EPS) {
          const candidatos = [...bolsaPil.entries()]
            .map(([k, q]) => {
              const [pid, pesoTxt] = k.split("|");
              return { k, pid, peso: Number(pesoTxt), q, sobra: r3(Math.max(0, q - Math.max(0, demandaDespues.get(k) ?? 0))), preferida: marcasDelPedido.has(pid) };
            })
            .filter((c) => c.q > EPS && c.peso > 0 && h.baseDeMarca(c.pid) === l.base)
            .sort((a, b) => Number(b.sobra > EPS) - Number(a.sobra > EPS) || b.peso - a.peso || Number(b.preferida) - Number(a.preferida) || b.q - a.q);
          for (const vuelta of ["sobra", "resto"] as const) {
            for (const c of candidatos) {
              if (resta[i] <= EPS) break;
              const hay = bolsaPil.get(c.k) ?? 0;
              const tope = vuelta === "sobra" ? Math.min(hay, r3(c.sobra - (c.q - hay))) : hay;
              if (tope <= EPS) continue;
              const enteros = r3((Math.ceil((resta[i] * 100) / c.peso - 1e-6) * c.peso) / 100);
              const abre = r3(Math.min(tope, enteros));
              if (abre <= EPS) continue;
              bolsaPil.set(c.k, r3(hay - abre));
              const usa = r3(Math.min(resta[i], abre));
              resta[i] = r3(resta[i] - usa);
              // Lo que sobra del último bulto abierto queda suelto para los pedidos que siguen.
              if (abre - usa > EPS) suelto.set(l.base, r3((suelto.get(l.base) ?? 0) + abre - usa));
              const marca = h.nombreDe(c.pid);
              sumar(p.reensacar, (x) => x.marca === marca && x.peso === c.peso, { marca, peso: c.peso, qq: abre, bultos: 0 });
            }
          }
        }
        if (resta[i] > EPS) {
          p.pilar = r3(p.pilar + resta[i]);
          const quien = o.customer_name ?? o.order_number ?? "pedido";
          if (!p.esperan.includes(quien)) p.esperan.push(quien);
        }
      });
    });
    for (const p of bases.values()) {
      for (const x of p.reensacar) x.bultos = Math.ceil((x.qq * 100) / x.peso - 1e-6);
      p.ensacar.sort((a, b) => a.marca.localeCompare(b.marca) || b.peso - a.peso);
    }
    salida.push({
      accionistaId,
      nombre: ordenes[0].accionista_name ?? "Matriz",
      esMatriz: ordenes[0].accionista_tipo === "MATRIZ",
      pedidos: ordenes.length,
      bases: [...bases.values()].sort((a, b) => a.nombre.localeCompare(b.nombre))
    });
  }
  return salida;
}

export function PlanDelDia({ pedidos, sacos, baseDe, pesoDe, baseDeMarca, nombreDe }: {
  pedidos: PedidoPlan[];
  /** Sacos vacíos de la Matriz (los que se gastan al ensacar). */
  sacos: SacoPlan[];
  baseDe: (it: ItemPlan) => string | null;
  pesoDe: (it: ItemPlan) => number | null;
  baseDeMarca: (productId: string) => string | null;
  nombreDe: (productId: string) => string;
}) {
  // Sin memo: son pocos pedidos y así nunca queda viejo (nombres de productos que llegan después, etc.).
  const plan = calcularPlanDelDia(pedidos, { baseDe, pesoDe, baseDeMarca, nombreDe });
  const sinPreparar = plan.reduce((s, d) => s + d.pedidos, 0);
  if (sinPreparar === 0) return null;
  // Sacos vacíos que hacen falta para ensacar todo (de todos los dueños: son los sacos de la Matriz).
  const necesarios = new Map<string, { tipo: string; sacos: number; hay: number | null }>();
  for (const d of plan) for (const b of d.bases) for (const e of b.ensacar) {
    const k = `${e.brandId}|${e.peso}`;
    const saco = sacos.find((s) => s.activo !== false && s.categoria === "MARCA" && s.product_id === e.brandId && Number(s.peso_lb) === e.peso);
    const x = necesarios.get(k) ?? { tipo: saco?.tipo ?? `${e.marca} ${e.peso} lb`, sacos: 0, hay: saco ? Number(saco.stock) : null };
    x.sacos += e.sacos;
    necesarios.set(k, x);
  }
  const faltanSacos = [...necesarios.values()].filter((x) => x.hay != null && x.sacos > x.hay);
  const hayQuePilar = plan.some((d) => d.bases.some((b) => b.pilar > EPS));
  return (
    <details className="planDia" open>
      <summary>
        <span>📋 Plan del día</span>
        <small> qué ensacar, reensacar, traer y pilar para {sinPreparar === 1 ? "el pedido" : `los ${sinPreparar} pedidos`} sin preparar (en el orden de la cola)</small>
        {hayQuePilar && <b className="planDia__chip is-falta">🌾 hay que pilar</b>}
        {faltanSacos.length > 0 && <b className="planDia__chip is-falta">🧵 faltan sacos</b>}
      </summary>
      {plan.map((d) => (
        <div key={d.accionistaId} className="planDia__dueno">
          <h4>{d.esMatriz ? "🏭" : "🤝"} Arroz de {d.nombre} <small>· {d.pedidos} {d.pedidos === 1 ? "pedido" : "pedidos"}</small></h4>
          {d.bases.map((b) => {
            const nada = !b.ensacar.length && !b.reensacar.length && !b.traerAlla.length && b.pilar <= EPS;
            return (
              <div key={b.baseId} className="planDia__base">
                <strong>{b.nombre}</strong>
                {nada && <div className="planDia__fila is-ok">✅ No hay que ensacar, traer ni pilar</div>}
                {b.ensacar.length > 0 && (
                  <div className="planDia__fila">🧵 <b>Ensacar:</b> {b.ensacar.map((e) => `${e.sacos} sacos de ${e.marca} ${e.peso} lb`).join(" · ")}</div>
                )}
                {b.reensacar.length > 0 && (
                  <div className="planDia__fila is-azul">🔁 <b>Abrir para reensacar:</b> {b.reensacar.map((x) => `${x.bultos} bultos de ${x.marca} ${x.peso} lb (${fmt(x.qq)} QQ)`).join(" · ")}</div>
                )}
                {b.traerAlla.length > 0 && (
                  <div className="planDia__fila">🚚 <b>Traer de allá:</b> {b.traerAlla.map((x) => `${fmt(x.qq)} QQ ${x.donde === "bultos llenos" ? "en bultos llenos" : `de ${x.donde}`}`).join(" · ")}</div>
                )}
                {b.pilar > EPS && (
                  <div className="planDia__fila is-falta">🌾 <b>Pilar:</b> {fmt(b.pilar)} QQ de {b.nombre} · esperan: {b.esperan.join(", ")}</div>
                )}
                {(b.listos.length > 0 || b.sueltoUsado > EPS) && (
                  <div className="planDia__fila is-gris">
                    {b.listos.length > 0 && <>✅ Ya llenos: {b.listos.map((x) => `${Math.round((x.qq * 100) / x.peso)} × ${x.marca} ${x.peso} lb${x.alla ? " (allá)" : ""}`).join(" · ")}</>}
                    {b.listos.length > 0 && b.sueltoUsado > EPS && " · "}
                    {b.sueltoUsado > EPS && <>🍚 del suelto: {fmt(b.sueltoUsado)} QQ</>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
      {necesarios.size > 0 && (
        <div className={`planDia__sacos${faltanSacos.length ? " is-falta" : ""}`}>
          🧵 <b>Sacos vacíos para ensacar:</b>{" "}
          {[...necesarios.values()].map((x) => `${x.tipo}: ${x.sacos}${x.hay == null ? "" : x.sacos > x.hay ? ` (hay ${x.hay}: ⚠ faltan ${x.sacos - x.hay})` : ` (hay ${x.hay})`}`).join(" · ")}
        </div>
      )}
    </details>
  );
}
