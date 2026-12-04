import { enRD } from './comun'

// Costo mensual en RD$ por empleado, departamento y área: licencias asignadas + líneas de flota.
// Todo cuadra con lo que se paga: departamentos + «sin asignar» + «asignadas sin persona en SIGI»
// + «dados de baja con licencia» = contratadas × precio de cada producto + flota.

export type PersonaCosto = { id: string; activo: boolean; departamento_id: string | null; area_id: string | null }
export type ProductoCosto = { id: string; contratadas: number; asignadas: number; precio_unitario: number | null; moneda: string }
export type AsignacionCosto = { persona_id: string; producto_id: string } // solo las activas
export type LineaCosto = { persona_id: string | null; departamento_id: string; area_id: string; costo_mensual: number } // sin canceladas

export const SIN = '' // clave de «Sin departamento» / «Sin área»

export function costos({ personas, productos, asignaciones, lineas, usd }: {
  personas: PersonaCosto[]; productos: ProductoCosto[]; asignaciones: AsignacionCosto[]; lineas: LineaCosto[]; usd: number | null
}) {
  const precio = new Map(productos.map((p) => [p.id, enRD(p.moneda, Number(p.precio_unitario ?? 0), usd) ?? 0])) // sin precio = 0
  const persona = new Map(personas.map((p) => [p.id, p]))
  const suma = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v)
  const porPersona = new Map<string, { licencias: number; flota: number }>()
  const dePersona = (id: string) => porPersona.get(id) ?? porPersona.set(id, { licencias: 0, flota: 0 }).get(id)!
  const porDepartamento = new Map<string, number>()
  const porArea = new Map<string, number>()
  const enSigi = new Map<string, number>() // asignaciones activas por producto
  let bajasConLicencia = 0

  for (const a of asignaciones) {
    const v = precio.get(a.producto_id) ?? 0
    suma(enSigi, a.producto_id, 1)
    dePersona(a.persona_id).licencias += v
    const p = persona.get(a.persona_id)
    if (!p?.activo) { bajasConLicencia += v; continue }
    suma(porDepartamento, p.departamento_id ?? SIN, v)
    suma(porArea, p.area_id ?? SIN, v)
  }
  // Cada línea una sola vez, por su propio departamento y área; en el empleado solo se muestra.
  for (const l of lineas) {
    const v = Number(l.costo_mensual)
    if (l.persona_id) dePersona(l.persona_id).flota += v
    suma(porDepartamento, l.departamento_id, v)
    suma(porArea, l.area_id, v)
  }

  let sinAsignar = 0
  let sinPersona = 0
  let total = lineas.reduce((t, l) => t + Number(l.costo_mensual), 0)
  for (const p of productos) {
    const v = precio.get(p.id)!
    sinAsignar += (Number(p.contratadas) - Number(p.asignadas)) * v
    // Asignadas según el producto (o Microsoft) que no tienen persona en SIGI: cuentas que no son empleados.
    sinPersona += (Number(p.asignadas) - (enSigi.get(p.id) ?? 0)) * v
    total += Number(p.contratadas) * v
  }
  return { porPersona, porDepartamento, porArea, sinAsignar, sinPersona, bajasConLicencia, total }
}
