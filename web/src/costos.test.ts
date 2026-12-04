import { describe, expect, it } from 'vitest'
import { costos, SIN } from './costos'

const personas = [
  { id: 'ana', activo: true, departamento_id: 'conta', area_id: 'fin' },
  { id: 'luis', activo: true, departamento_id: null, area_id: 'fin' },
  { id: 'marta', activo: false, departamento_id: 'conta', area_id: 'fin' },
]
const productos = [
  { id: 'e3', contratadas: 10, asignadas: 4, precio_unitario: 20, moneda: 'US$' }, // 4 en Microsoft, 2 con persona en SIGI
  { id: 'auth', contratadas: 5, asignadas: 2, precio_unitario: 100, moneda: 'RD$' },
  { id: 'nuevo', contratadas: 3, asignadas: 1, precio_unitario: null, moneda: 'US$' }, // falta precio
]
const asignaciones = [
  { persona_id: 'ana', producto_id: 'e3' }, { persona_id: 'ana', producto_id: 'auth' },
  { persona_id: 'luis', producto_id: 'auth' }, { persona_id: 'marta', producto_id: 'e3' },
]
const lineas = [
  { persona_id: 'ana', departamento_id: 'conta', area_id: 'fin', costo_mensual: 500 },
  { persona_id: null, departamento_id: 'compras', area_id: 'ope', costo_mensual: 300 },
]
const r = costos({ personas, productos, asignaciones, lineas, usd: 60 })

describe('costos', () => {
  it('suma al empleado sus licencias en RD$ y sus líneas de flota', () => {
    expect(r.porPersona.get('ana')).toEqual({ licencias: 20 * 60 + 100, flota: 500 })
  })
  it('una línea con persona y departamento se suma una sola vez en el departamento', () => {
    expect(r.porDepartamento.get('conta')).toBe(20 * 60 + 100 + 500)
    expect(r.porArea.get('fin')).toBe(20 * 60 + 100 + 100 + 500)
  })
  it('quien no tiene departamento va aparte, y quien está de baja con licencia también', () => {
    expect(r.porDepartamento.get(SIN)).toBe(100)
    expect(r.bajasConLicencia).toBe(20 * 60)
  })
  it('separa lo que nadie usa y lo asignado a cuentas que no son empleados', () => {
    expect(r.sinAsignar).toBe(6 * 20 * 60 + 3 * 100)
    expect(r.sinPersona).toBe(2 * 20 * 60)
  })
  it('todo cuadra con contratadas × precio más la flota', () => {
    const departamentos = [...r.porDepartamento.values()].reduce((a, b) => a + b, 0)
    expect(departamentos + r.bajasConLicencia + r.sinAsignar + r.sinPersona).toBe(r.total)
    expect(r.total).toBe(10 * 20 * 60 + 5 * 100 + 800)
  })
  it('sin tasa US$ lo que está en dólares cuenta 0', () => {
    expect(costos({ personas, productos, asignaciones, lineas: [], usd: null }).porPersona.get('ana')?.licencias).toBe(100)
  })
})
