// Lee de Microsoft 365 (Microsoft Graph, solo lectura) los empleados que vienen del AD de cada empresa y sus
// licencias, y se los entrega a sincronizar_empleados y sincronizar_licencias. La base decide qué cambia.
// La llaman pg_cron cada hora (encabezado x-sigi-cron) o el Administrador con «Sincronizar ahora».
// Configuración en el .env de las funciones (nunca en la base ni en el repositorio):
//   SIGI_M365          {"<id de empresa>": {"tenant": "…", "cliente": "…", "secreto": "…", "ou": "OU=Empleados,DC=…"}}
//   SIGI_CRON_SECRETO  texto largo al azar; el mismo que lleva el trabajo de pg_cron
import { createClient } from "npm:@supabase/supabase-js@2";

type Config = { tenant: string; cliente: string; secreto: string; ou?: string };
type Usuario = {
  onPremisesImmutableId: string | null; onPremisesSyncEnabled: boolean | null; onPremisesDistinguishedName: string | null;
  onPremisesSamAccountName: string | null; displayName: string | null; mail: string | null; jobTitle: string | null;
  department: string | null; businessPhones: string[]; officeLocation: string | null; accountEnabled: boolean;
  assignedLicenses: { skuId: string }[]; manager?: { displayName?: string } | null;
};
type Sku = { skuId: string; skuPartNumber: string; prepaidUnits: { enabled: number }; consumedUnits: number };

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const GRAPH = "https://graph.microsoft.com/v1.0";
const CAMPOS = "onPremisesImmutableId,onPremisesSyncEnabled,onPremisesDistinguishedName,onPremisesSamAccountName,displayName,mail," +
  "jobTitle,department,businessPhones,officeLocation,accountEnabled,assignedLicenses";

async function token(c: Config): Promise<string> {
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({ client_id: c.cliente, client_secret: c.secreto, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
  });
  if (!r.ok) throw new Error(`Microsoft no entregó el acceso (${r.status}). Revise el tenant, la aplicación y su secreto (puede haber vencido).`);
  return (await r.json()).access_token;
}

// Todas las páginas de una consulta de Graph.
async function todo<T>(tk: string, url: string): Promise<T[]> {
  const filas: T[] = [];
  for (let siguiente: string | undefined = url; siguiente;) {
    const r = await fetch(siguiente, { headers: { Authorization: `Bearer ${tk}` } });
    if (!r.ok) throw new Error(`Microsoft Graph respondió ${r.status} en ${new URL(siguiente).pathname}.`);
    const j = await r.json();
    filas.push(...j.value);
    siguiente = j["@odata.nextLink"];
  }
  return filas;
}

// Lo que se envía a la base: solo usuarios que vienen de AD y, si hay OU configurada, dentro de ella.
export function preparar(usuarios: Usuario[], skus: Sku[], ou?: string) {
  const fin = ou?.trim().toLowerCase();
  const deAD = usuarios.filter((u) => u.onPremisesSyncEnabled && u.onPremisesImmutableId &&
    (!fin || (u.onPremisesDistinguishedName ?? "").toLowerCase().endsWith(fin)));
  return {
    empleados: deAD.map((u) => ({
      ad_id: u.onPremisesImmutableId, nombre: u.displayName, correo: u.mail, usuario_ad: u.onPremisesSamAccountName, cargo: u.jobTitle,
      departamento: u.department, telefono: u.businessPhones?.[0] ?? null, jefe: u.manager?.displayName ?? null, oficina: u.officeLocation,
      activo: u.accountEnabled,
    })),
    skus: skus.map((s) => ({ sku: s.skuId, nombre: s.skuPartNumber, contratadas: s.prepaidUnits?.enabled ?? 0, asignadas: s.consumedUnits ?? 0 })),
    licencias: deAD.map((u) => ({ ad_id: u.onPremisesImmutableId, skus: u.assignedLicenses.map((l) => l.skuId) })),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Método no permitido." }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const cron = Deno.env.get("SIGI_CRON_SECRETO");
  const porCron = !!cron && req.headers.get("x-sigi-cron") === cron;
  if (!porCron) {
    const authorization = req.headers.get("Authorization");
    if (!authorization) return json({ error: "No autorizado." }, 401);
    // Verifica con la sesión de quien llama, no con la clave de servicio.
    const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: authorization } } });
    const { data: esAdmin, error } = await caller.rpc("es_admin");
    if (error) return json({ error: "No autorizado." }, 401);
    if (esAdmin !== true) return json({ error: "Solo el Administrador puede sincronizar." }, 403);
  }

  let pedido: { empresa?: string; soloMostrar?: boolean; permitirBajas?: boolean } = {};
  try { pedido = await req.json(); } catch { /* sin cuerpo: todas las empresas */ }
  if (porCron) pedido = {}; // la corrida programada nunca muestra datos ni permite bajas masivas

  let config: Record<string, Config> = {};
  try { config = JSON.parse(Deno.env.get("SIGI_M365") ?? "{}"); } catch {
    return json({ error: "SIGI_M365 no es un JSON válido." }, 500);
  }
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });

  let q = admin.from("empresas").select("id, nombre, sincroniza_empleados, sincroniza_licencias").eq("activo", true);
  q = pedido.empresa ? q.eq("id", pedido.empresa) : q.or("sincroniza_empleados.eq.true,sincroniza_licencias.eq.true");
  const { data: empresas, error: errEmp } = await q;
  if (errEmp) return json({ error: errEmp.message }, 500);

  const resultado: Record<string, unknown> = {};
  for (const e of empresas ?? []) {
    const fuentes = [e.sincroniza_empleados && "Empleados", e.sincroniza_licencias && "Licencias"].filter(Boolean) as string[];
    const fallo = async (mensaje: string) => {
      if (!pedido.soloMostrar && fuentes.length) await admin.from("sincronizaciones").insert(fuentes.map((fuente) => ({ empresa_id: e.id, fuente, error: mensaje })));
      resultado[e.nombre] = { error: mensaje };
    };
    const c = config[e.id];
    if (!c) { await fallo("Falta la configuración de Microsoft 365 de esta empresa (SIGI_M365)."); continue; }
    try {
      const tk = await token(c);
      const [usuarios, skus] = await Promise.all([
        todo<Usuario>(tk, `${GRAPH}/users?$top=999&$select=${CAMPOS}&$expand=manager($select=displayName)`),
        todo<Sku>(tk, `${GRAPH}/subscribedSkus`),
      ]);
      const datos = preparar(usuarios, skus, c.ou);
      if (pedido.soloMostrar) { resultado[e.nombre] = datos; continue; }
      const bajas = pedido.permitirBajas === true;
      // Por separado: si falla una, la otra se aplica igual.
      const emp = await admin.rpc("sincronizar_empleados", { p_empresa: e.id, p_usuarios: datos.empleados, p_permitir_bajas: bajas });
      if (emp.error) await admin.from("sincronizaciones").insert({ empresa_id: e.id, fuente: "Empleados", error: emp.error.message });
      const lic = await admin.rpc("sincronizar_licencias", { p_empresa: e.id, p_skus: datos.skus, p_licencias: datos.licencias, p_permitir_bajas: bajas });
      if (lic.error) await admin.from("sincronizaciones").insert({ empresa_id: e.id, fuente: "Licencias", error: lic.error.message });
      resultado[e.nombre] = { empleados: emp.error?.message ?? emp.data, licencias: lic.error?.message ?? lic.data };
    } catch (err) {
      await fallo(err instanceof Error ? err.message : String(err));
    }
  }
  return json(resultado);
});
