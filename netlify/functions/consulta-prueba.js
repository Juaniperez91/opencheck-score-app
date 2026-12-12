// netlify/functions/consulta-prueba.js
//
// Control de la "consulta gratis de prueba" que se puede hacer SIN registrarse
// (pantalla "Probá OpenCheck" de la app y de la web). La consulta en sí la
// corre el navegador/la app como siempre; esta función solo decide si a esa
// persona todavía le queda una prueba, para que sea un gancho y no un acceso
// libre e ilimitado.
//
// Acciones (GET):
//   ?accion=estado&d=<id dispositivo>          -> cuántas pruebas le quedan
//   ?accion=reservar&d=<id dispositivo>&o=app  -> descuenta una (si quedan)
//   ?accion=devolver&id=<id reserva>           -> la devuelve (si el BCRA falló)
//   ?accion=resumen&clave=<MONITOREO_CLAVE>    -> conteos para Juan (admin)
//
// Límites (se pueden cambiar con variables de entorno en Netlify, sin tocar código):
//   PRUEBA_MAX_POR_PERSONA  (por defecto 2)   pruebas por IP y por dispositivo
//   PRUEBA_VENTANA_DIAS     (por defecto 30)  ventana en la que se cuentan
//   PRUEBA_TOPE_DIARIO      (por defecto 300) pruebas totales por día (todo el sitio)
//   PRUEBA_APAGADA=1                          apaga la función (la app muestra "volvé más tarde")
//
// No se guarda la IP ni el CUIT: solo hashes SHA-256 con sal.

import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

const SUPABASE_URL = "https://wwkspzyodncjxevosvtm.supabase.co";
const num = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : def; };

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
});

function hash(valor){
  const sal = process.env.PRUEBA_SAL || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  return createHash("sha256").update(sal + "|" + valor).digest("hex");
}

function inicioDelDiaAR(){
  // "Hoy" en hora argentina (UTC-3), expresado en ISO UTC.
  const ahora = new Date();
  const ar = new Date(ahora.getTime() - 3 * 3600 * 1000);
  ar.setUTCHours(0, 0, 0, 0);
  return new Date(ar.getTime() + 3 * 3600 * 1000).toISOString();
}

const _handlerOriginal = async (req) => {
  if (req.method !== "GET") return json({ ok: false, error: "Método no permitido" }, 405);
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY){
    console.error("[consulta-prueba] Falta SUPABASE_SERVICE_ROLE_KEY en las env vars de Netlify.");
    return json({ ok: false, motivo: "config" }, 500);
  }
  if (process.env.PRUEBA_APAGADA === "1") return json({ ok: false, motivo: "apagada" });

  const MAX = num(process.env.PRUEBA_MAX_POR_PERSONA, 2);
  const DIAS = num(process.env.PRUEBA_VENTANA_DIAS, 30);
  const TOPE = num(process.env.PRUEBA_TOPE_DIARIO, 300);

  const url = new URL(req.url);
  const accion = url.searchParams.get("accion") || "";
  const supa = createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  // --- Resumen para el administrador (requiere la clave de monitoreo) ---
  if (accion === "resumen"){
    const clave = url.searchParams.get("clave") || "";
    if (!process.env.MONITOREO_CLAVE || clave !== process.env.MONITOREO_CLAVE) return json({ ok: false, error: "No autorizado" }, 401);
    const hoy = inicioDelDiaAR();
    const [h, t, u] = await Promise.all([
      supa.from("consultas_prueba").select("id", { count: "exact", head: true }).gte("creado_en", hoy),
      supa.from("consultas_prueba").select("id", { count: "exact", head: true }),
      supa.from("consultas_prueba").select("ip_hash").gte("creado_en", new Date(Date.now() - DIAS * 86400000).toISOString()).limit(5000)
    ]);
    const ips = new Set((u.data || []).map(r => r.ip_hash));
    return json({ ok: true, hoy: h.count || 0, total: t.count || 0, personas_distintas_ventana: ips.size, tope_diario: TOPE, max_por_persona: MAX });
  }

  // --- Devolver una reserva (el BCRA no respondió: no le gastamos la prueba) ---
  if (accion === "devolver"){
    const id = url.searchParams.get("id") || "";
    if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false }, 400);
    const ip = req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";
    await supa.from("consultas_prueba").delete().eq("id", id).eq("ip_hash", hash("ip:" + ip));
    return json({ ok: true });
  }

  if (accion !== "estado" && accion !== "reservar") return json({ ok: false, error: "Acción inválida" }, 400);

  const ip = req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";
  const dispositivo = (url.searchParams.get("d") || "").slice(0, 80);
  const origen = url.searchParams.get("o") === "app" ? "app" : "web";
  const ipH = hash("ip:" + ip);
  const dH = dispositivo ? hash("d:" + dispositivo) : null;
  const desde = new Date(Date.now() - DIAS * 86400000).toISOString();

  try {
    const [porIp, porDisp, hoy] = await Promise.all([
      supa.from("consultas_prueba").select("id", { count: "exact", head: true }).eq("ip_hash", ipH).gte("creado_en", desde),
      dH ? supa.from("consultas_prueba").select("id", { count: "exact", head: true }).eq("dispositivo_hash", dH).gte("creado_en", desde) : Promise.resolve({ count: 0 }),
      supa.from("consultas_prueba").select("id", { count: "exact", head: true }).gte("creado_en", inicioDelDiaAR())
    ]);
    if (porIp.error || porDisp.error || hoy.error) throw (porIp.error || porDisp.error || hoy.error);

    const usadas = Math.max(porIp.count || 0, porDisp.count || 0);
    const restantes = Math.max(0, MAX - usadas);
    if (restantes <= 0) return json({ ok: false, motivo: "limite", restantes: 0 });
    if ((hoy.count || 0) >= TOPE) return json({ ok: false, motivo: "tope", restantes });

    if (accion === "estado") return json({ ok: true, restantes });

    const { data, error } = await supa.from("consultas_prueba").insert({ ip_hash: ipH, dispositivo_hash: dH, origen }).select("id").single();
    if (error) throw error;
    return json({ ok: true, id: data.id, restantes: restantes - 1 });
  } catch (e){
    console.error("[consulta-prueba] error:", e && e.message);
    // Si el control falla NO dejamos pasar a todo el mundo: mejor "probá más tarde".
    return json({ ok: false, motivo: "error" }, 500);
  }
};

// CORS: la app Android (origen https://localhost) y la web llaman a esta función.
const _ORIGENES_OK = ["https://localhost", "http://localhost", "capacitor://localhost", "https://opencheck-app.netlify.app", "https://opencheck.pro", "https://www.opencheck.pro"];
export default async (req) => {
  const origen = req.headers.get("origin") || "";
  const cors = {
    "Access-Control-Allow-Origin": _ORIGENES_OK.includes(origen) ? origen : "https://opencheck-app.netlify.app",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const res = await _handlerOriginal(req);
  const h = new Headers(res.headers);
  for (const k in cors) h.set(k, cors[k]);
  return new Response(res.body, { status: res.status, headers: h });
};
