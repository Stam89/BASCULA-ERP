import { avisosSacosMiddleware } from "./http/avisos-sacos.js";
import cors from "cors";
import helmet from "helmet";
import express from "express";
import fs from "fs";
import morgan from "morgan";
import path from "path";
import { fileURLToPath } from "url";
import { errorHandler, notFound } from "./http/error-handler.js";
import { medioPagoMiddleware } from "./http/medio-pago.js";
import { cajaContextoMiddleware } from "./http/caja-contexto.js";
import { routes } from "./routes/index.js";
import { basculaSyncRouter } from "./routes/modules/bascula-sync.js";
import { sesionVigente } from "./auth/require-auth.js";
import { verifyUploadSignature } from "./auth/upload-sign.js";
import { env } from "./config/env.js";
import { origenPermitido } from "./services/acceso-seguro.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const app = express();

// IP REAL del visitante cuando entra por el túnel de Cloudflare (desde el celular
// con datos móviles). cloudflared corre en ESTE equipo y llega desde localhost con
// la IP del cliente en X-Forwarded-For. Solo se confía en ese encabezado si la
// conexión viene de localhost ("loopback"): una PC de la red no puede falsearlo.
// Sin esto todo internet se vería como 127.0.0.1 y el freno de intentos de
// inicio de sesión bloquearía a todos a la vez (o no frenaría a nadie).
app.set("trust proxy", "loopback");

// Cabeceras de seguridad (nosniff, anti-clickjacking, oculta X-Powered-By…).
// CSP y CORP se desactivan a propósito: el panel usa estilos en línea de React
// y una CSP estricta lo rompería; y CORP bloquearía a la app Android/otros PCs.
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }));

// CORS acotable por CORS_ORIGINS (ver config/env.ts). Sin esa variable, se
// permite cualquier origen como antes (no rompe la red local ni la app móvil).
// Sin CORS_ORIGINS: solo el dominio público (PUBLIC_URL / erp.ceyroerp.com), la misma PC y la red del local.
// Una página ajena no puede usar el ERP desde el navegador de alguien. La app Android y la báscula no son
// navegadores: no les afecta.
app.use(cors(env.corsOrigins.length > 0
  ? { origin: env.corsOrigins }
  : { origin: (origin, cb) => cb(null, origenPermitido(origin, env.publicUrl)) }));
app.use(express.json({ limit: "2mb" }));
// Efectivo o banco de la operación (cobros, pagos, ventas): ver http/medio-pago.ts.
app.use(medioPagoMiddleware);
// Renglón de la Caja del día que acompaña a un guardado: ver http/caja-contexto.ts.
app.use(cajaContextoMiddleware);
// Marcas de saco que quedaron en su mínimo al bajar sacos: ver http/avisos-sacos.ts.
app.use(avisosSacosMiddleware);
app.use(morgan("dev"));

// Asegurar charset UTF-8 solo en respuestas de la API (no en archivos estáticos)
app.use("/api", (_req, res, next) => {
  res.type("application/json; charset=utf-8");
  next();
});

// Archivos subidos (fotos de recibos de mantenimiento): son documentos del
// negocio, así que exigen sesión. El token puede venir en el header o, para que
// un <img src> pueda mostrarlos, como URL FIRMADA de corta duración
// (?exp=...&sig=..., ver auth/upload-sign.ts). Ya NO se acepta el JWT por
// query param: quedaba grabado en los logs y abría la sesión completa.
app.use("/uploads", async (req, res, next) => {
  const header = req.headers.authorization;
  const fromHeader = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
  try {
    if (fromHeader) {
      await sesionVigente(fromHeader);
      next();
      return;
    }
    if (verifyUploadSignature(req.path, req.query.exp, req.query.sig)) {
      next();
      return;
    }
    throw new Error("sin credencial válida");
  } catch {
    res.status(401).json({ error: "Sesión requerida para ver este archivo.", statusCode: 401 });
  }
});
app.use("/uploads", express.static(path.join(__dirname, "../uploads")));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "bascula-erp-backend" });
});

app.use("/api/v1", routes);

// Sincronización DIRECTA por WiFi de la tablet de báscula (arquitectura en
// paralelo / shadowing). Se monta APARTE de /api/v1 para exponer exactamente
// POST /api/bascula/sync. Convive con la importación desde Firebase: ambas
// escriben en la misma tabla con la misma lógica (ver bascula-sync.ts).
app.use("/api/bascula", basculaSyncRouter);

// ── Servir la app web compilada (acceso multi-PC por la red local) ──────────
// Tras `npm run build` en web-admin existe web-admin/dist. El backend la sirve
// para que cualquier equipo entre por http://IP-del-servidor:4000.
const webDist = path.join(__dirname, "../../web-admin/dist");
if (fs.existsSync(path.join(webDist, "index.html"))) {
  // Los archivos con hash en el nombre (index-XXXX.js) son inmutables: se
  // cachean fuerte. El index.html NO: debe revalidarse siempre para que, tras
  // cada actualización, el navegador cargue el bundle nuevo y no una copia
  // vieja. Sin esto, "no veo mis cambios" aunque el servidor ya esté al día.
  app.use(express.static(webDist, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith("index.html")) {
        res.setHeader("Cache-Control", "no-cache, must-revalidate");
      } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    }
  }));
  // SPA: cualquier GET que no sea API/uploads/health devuelve index.html.
  app.use((req, res, next) => {
    if (req.method !== "GET") return next();
    if (req.path.startsWith("/api/") || req.path.startsWith("/uploads/") || req.path === "/health") return next();
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.sendFile(path.join(webDist, "index.html"));
  });
}

app.use(notFound);
app.use(errorHandler);
