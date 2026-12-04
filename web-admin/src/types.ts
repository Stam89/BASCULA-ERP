// Tipos de datos del dominio, extraídos de App.tsx (Fase 3, descomposición).
// Se mueven por tandas contiguas; esta es la primera. Sin cambios: solo se
// trasladaron aquí y App.tsx los importa.

export type Farmer = {
  id: string;
  identification: string | null;
  full_name: string;
  phone: string | null;
  accionista_id: string | null;
  pending_advance_balance: number;
  /** Cuántos fomentos tiene (para marcarlo al vincular un ticket de la báscula). */
  fomentos?: number;
};

export type Product = {
  id: string;
  code: string;
  name: string;
  product_type: string;
  unit: string;
  is_active?: boolean;
  /** Tarifa por libra para venta al detalle (0 = sin tarifa configurada). */
  price_per_pound?: string | number | null;
  /** Se vende al detalle en el mostrador (Caja → Venta Detalle); se elige en el catálogo de productos. */
  venta_detalle?: boolean;
};

export type Warehouse = {
  id: string;
  name: string;
  type: string;
};

export type Lot = {
  id: string;
  /** Herencia de Báscula (API /lots/dry-in-storage): ¿es Servicio de Pilada (maquila)? */
  es_maquila?: boolean;
  /** Tiene un proceso guardado a medias (se retoma desde Procesos guardados). */
  has_draft?: boolean;
  /** 🔥 Se está recalentando en un túnel o tendal: no sale para pilar hasta que termine. */
  en_recalentado?: boolean;
  farmer_id: string;
  lot_code: string;
  farmer_name: string | null;
  rice_type?: string | null;
  status: string;
  accionista_id?: string | null;
  /** Tipo de operación: COMPRA (propio) | SECADO | SECADO_PILADO | PILADO (servicio). */
  operation_type?: string | null;
  /** true = lote de servicio (maquila): el grano es del cliente. */
  is_maquila?: boolean | null;
  /** Suma de los pesos de materia prima del lote (no de un pesaje suelto). */
  quintals: string | number | null;
  net_weight?: string | number | null;
  /** Cuántos pesos de báscula agrupa el lote. */
  entries_count?: number;
  /** 📦 Desde Stock (lotes guardados): 'secado' entra como secadora (drying_report_id); 'lote' como lote sin secado. */
  stock_kind?: "secado" | "lote";
  drying_report_id?: string | null;
  tunnel_number?: number | null;
  ubicacion?: string | null;
  agricultores?: string | null;
  saldo_inicial?: boolean;
};

// Ingreso de materia prima: un pesaje de báscula que todavía no pertenece a un
// lote. El lote se forma agrupando varios de estos en un túnel de secado.
export type MateriaPrimaEntry = {
  id: string;
  ticket_number: string;
  /** Número del ticket en la app de báscula (ej: "000 074"): el que ve el usuario. */
  numero_bascula: string | null;
  farmer_name: string | null;
  rice_type: string | null;
  is_maquila: boolean;
  /** Tipo de operación del ingreso (COMPRA | SECADO | SECADO_PILADO | PILADO). */
  operation_type?: string | null;
  quintals: string | number | null;
  net_weight: string | number | null;
  qualification: string | number | null;
};

/** Ingreso de materia prima sin lote, de cualquier accionista: sirve para
 *  corregir el accionista cuando se registró con el equivocado. */
export type MateriaPrimaCorreccion = {
  id: string;
  ticket_number: string;
  numero_bascula: string | null;
  farmer_name: string | null;
  quintals: string | number | null;
  accionista_id: string | null;
  accionista_name: string | null;
  liquidado: boolean;
  created_at: string;
};

/** Ingreso de materia prima pendiente de pagarle al agricultor. */
export type PendingEntry = {
  id: string;
  ticket_number: string;
  numero_bascula: string | null;
  farmer_id: string;
  farmer_name: string | null;
  rice_type: string | null;
  quintals: string | number | null;
  net_weight: string | number | null;
  /** Lote al que ya entró (si está secándose); null si aún es materia prima suelta. */
  lot_code: string | null;
  /** Placa del vehículo que trajo el ingreso (del ticket de báscula), si se conoce. */
  placa?: string | null;
  /** Vehículo de la Flota Propia (campo_activos) auto-detectado por la placa; null = tercero/particular. */
  flota_activo_id?: string | null;
  flota_activo_nombre?: string | null;
  /** 💲 Precio/QQ escrito en la app de báscula (sugerido al liquidar; se puede cambiar). null = no se puso. */
  precio_bascula?: number | null;
};
