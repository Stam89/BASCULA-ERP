-- 🔒 Clave para corregir (pedido del dueño 2026-12-01): solo el administrador corrige, anula o elimina.
-- Los botones de corregir no se ven hasta que alguien escribe la clave del administrador arriba de la pantalla;
-- se abren por unos minutos en ESE equipo. Aquí va solo el hash (bcrypt) de la clave, una sola fila.
CREATE TABLE IF NOT EXISTS clave_corregir (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  clave_hash TEXT NOT NULL,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
